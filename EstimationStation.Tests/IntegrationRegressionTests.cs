using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using EstimationStation.Models;
using EstimationStation.Services;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.SignalR;
using Microsoft.AspNetCore.SignalR.Client;
using Microsoft.AspNetCore.TestHost;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;
using WebPush;
using Xunit;

namespace EstimationStation.Tests;

public sealed class IntegrationFixture : HubFixture
{
    public ConcurrentQueue<OutboundRequest> Requests { get; } = new();
    private readonly VapidDetails _keys = VapidHelper.GenerateVapidKeys();

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        base.ConfigureWebHost(builder);
        builder.UseSetting("WebPush:Subject", "mailto:integration@example.test");
        builder.UseSetting("WebPush:PublicKey", _keys.PublicKey);
        builder.UseSetting("WebPush:PrivateKey", _keys.PrivateKey);
        builder.ConfigureTestServices(services =>
        {
            foreach (var name in new[] { "github-issues", "results-webhooks", "room-push" })
                services.AddHttpClient(name).ConfigurePrimaryHttpMessageHandler(() => new InterceptedTransport(Requests));
        });
    }

    public sealed record OutboundRequest(Uri Uri, string? Authorization, string? Payload, string? ContentType);

    private sealed class InterceptedTransport(ConcurrentQueue<OutboundRequest> requests) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var uri = request.RequestUri!;
            requests.Enqueue(new(uri, request.Headers.Authorization?.ToString(),
                request.Content == null ? null : await request.Content.ReadAsStringAsync(cancellationToken),
                request.Content?.Headers.ContentType?.MediaType));
            return uri.Host switch
            {
                "api.github.com" => new(HttpStatusCode.OK)
                {
                    Content = new StringContent("""
                        [{"number":12,"title":"Estimate this","body":"Details"},
                         {"number":13,"title":"Skip pull request","body":null,"pull_request":{}}]
                        """, Encoding.UTF8, "application/json")
                },
                "hooks.slack.com" or "example.webhook.office.com" => new(HttpStatusCode.OK),
                "fcm.googleapis.com" => new(uri.AbsolutePath.EndsWith("expired") ? HttpStatusCode.Gone : HttpStatusCode.Created)
                { Content = new StringContent("") },
                _ => throw new InvalidOperationException("The test transport received an unrecognized destination.")
            };
        }
    }
}

public class IntegrationRegressionTests(IntegrationFixture app) : IClassFixture<IntegrationFixture>
{
    [Fact]
    public async Task GitHub_import_accepts_issues_deduplicates_and_does_not_save_the_token()
    {
        await using var host = await app.Join("github-import", "Host", "host");
        await using var guest = await app.Join("github-import", "Guest", "guest");
        await Assert.ThrowsAsync<HubException>(() => guest.Conn.InvokeAsync<int>("ImportFromGitHub", "sample/project", null));
        const string fixtureToken = "fixture-token";
        Assert.Equal(1, await host.Conn.InvokeAsync<int>("ImportFromGitHub", "sample/project", fixtureToken));
        var request = Assert.Single(app.Requests, r => r.Uri.Host == "api.github.com");
        Assert.Equal("Bearer " + fixtureToken, request.Authorization);
        Assert.Equal("/repos/sample/project/issues", request.Uri.AbsolutePath);
        Assert.Contains("state=open", request.Uri.Query);
        var story = Assert.Single((await host.Conn.InvokeAsync<RoomSetup>("ExportRoomSetup")).Stories!);
        Assert.Equal("https://github.com/sample/project/issues/12", story.GitHubIssueUrl);
        Assert.Null(story.JiraKey);
        await using var next = await app.Join("github-import", "Next", "next");
        Assert.Single(next.State.GetProperty("stories").EnumerateArray());
        var rooms = app.Services.GetRequiredService<RoomService>();
        rooms.FlushDirty();
        Assert.DoesNotContain(fixtureToken, File.ReadAllText(Path.Combine(app.RoomsPath, "github-import.json")));
        // Another host connection avoids waiting for the per-connection import throttle.
        await using var rejoined = await app.Join("github-import", "Host", "host");
        Assert.Equal(0, await rejoined.Conn.InvokeAsync<int>("ImportFromGitHub", "sample/project", null));
    }

    [Theory]
    [InlineData("slack", "https://hooks.slack.com/services/fixture/test", "hooks.slack.com")]
    [InlineData("teams", "https://example.webhook.office.com/IncomingWebhook/fixture", "example.webhook.office.com")]
    public async Task Webhooks_send_completed_estimates_as_provider_payloads(string provider, string url, string domain)
    {
        await using var host = await app.Join("post-" + provider, "Host", "host");
        await using var guest = await app.Join("post-" + provider, "Guest", "guest");
        await host.Conn.InvokeAsync("AddStory", "Finished estimate");
        await host.Conn.InvokeAsync("AddStory", "Still open");
        await using var late = await app.Join("post-" + provider, "Late", "late");
        var storyId = late.State.GetProperty("stories").EnumerateArray().First().GetProperty("id").GetString();
        await host.Conn.InvokeAsync("CompleteStory", storyId, "5");
        await Assert.ThrowsAsync<HubException>(() => guest.Conn.InvokeAsync<int>("PostRoomResults", provider, url));
        Assert.Equal(1, await host.Conn.InvokeAsync<int>("PostRoomResults", provider, url));
        var request = Assert.Single(app.Requests, r => r.Uri.Host == domain);
        using var json = JsonDocument.Parse(request.Payload!);
        Assert.Contains("Finished estimate", request.Payload);
        Assert.DoesNotContain("Still open", request.Payload);
        if (provider == "slack") Assert.False(json.RootElement.GetProperty("mrkdwn").GetBoolean());
        else Assert.Equal("application/vnd.microsoft.card.adaptive", json.RootElement.GetProperty("attachments")[0].GetProperty("contentType").GetString());
    }

    [Theory]
    [InlineData("slack", "https://example.test/services/fixture")]
    [InlineData("slack", "http://hooks.slack.com/services/fixture")]
    [InlineData("teams", "https://example.test/workflows/a/paths/invoke")]
    public async Task Unapproved_webhook_destinations_are_rejected(string provider, string url)
    {
        var service = app.Services.GetRequiredService<ResultsWebhookService>();
        await Assert.ThrowsAsync<ArgumentException>(() => service.PostAsync(provider, url, "room", "fixture", CancellationToken.None));
        Assert.DoesNotContain(app.Requests, r => r.Uri.AbsoluteUri == url);
    }

    [Fact]
    public async Task Browser_push_is_opt_in_host_only_encrypted_and_removes_expired_endpoints()
    {
        await using var host = await app.Join("push-room", "Host", "host");
        await using var guest = await app.Join("push-room", "Guest", "guest");
        const string active = "https://fcm.googleapis.com/fcm/send/regression-active";
        const string expired = "https://fcm.googleapis.com/fcm/send/regression-expired";
        var recipient = VapidHelper.GenerateVapidKeys();
        var auth = WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(16));
        await Assert.ThrowsAsync<HubException>(() => guest.Conn.InvokeAsync("UpdateRoomPush", "https://example.test/bad", recipient.PublicKey, auth));
        await guest.Conn.InvokeAsync("UpdateRoomPush", active, recipient.PublicKey, auth);
        await host.Conn.InvokeAsync("UpdateRoomPush", expired, recipient.PublicKey, auth);
        await Assert.ThrowsAsync<HubException>(() => guest.Conn.InvokeAsync<int>("NotifyRoomStarting"));
        Assert.Equal(1, await host.Conn.InvokeAsync<int>("NotifyRoomStarting"));
        var requests = app.Requests.Where(r => r.Uri.Host == "fcm.googleapis.com").ToArray();
        Assert.Equal(2, requests.Length);
        Assert.All(requests, r =>
        {
            Assert.Equal("application/octet-stream", r.ContentType);
            Assert.False(string.IsNullOrEmpty(r.Authorization));
            Assert.DoesNotContain("push-room", r.Payload);
        });
        var room = app.Services.GetRequiredService<RoomService>().GetRoom("push-room")!;
        Assert.Equal(active, Assert.Single(room.PushSubscriptions).Endpoint);
        await guest.Conn.InvokeAsync("UpdateRoomPush", null, null, null);
        Assert.Empty(room.PushSubscriptions);
    }
}
