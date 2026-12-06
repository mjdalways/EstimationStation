using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.RegularExpressions;
using EstimationStation.Services;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.SignalR.Client;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace EstimationStation.Tests;

public class HttpRegressionTests(HubFixture app) : IClassFixture<HubFixture>
{
    private const string Png = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAAJUlEQVR4nGOQTJlGU8QwasGoBaMWjFowasGoBaMWjFogOSQsAACZ0jkuBK3RtgAAAABJRU5ErkJggg==";
    private HttpClient Client(bool cookies = true) => app.CreateClient(new WebApplicationFactoryClientOptions
    {
        BaseAddress = new Uri("https://localhost"),
        HandleCookies = cookies,
        AllowAutoRedirect = false
    });

    [Theory]
    [InlineData("192.0.2.10", "198.51.100.8")]
    [InlineData("192.0.2.55", "192.0.2.55")]
    [InlineData("203.0.113.12", "198.51.100.8")]
    public async Task Forwarded_client_ip_is_applied_only_for_trusted_proxy_peers(string peer, string expected)
    {
        await using var factory = app.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("ForwardedHeaders:KnownProxies:0", "192.0.2.10");
            builder.UseSetting("ForwardedHeaders:KnownNetworks:0", "203.0.113.0/24");
        });
        var context = await factory.Server.SendAsync(ctx =>
        {
            ctx.Connection.RemoteIpAddress = IPAddress.Parse(peer);
            ctx.Request.Method = "GET";
            ctx.Request.Scheme = "https";
            ctx.Request.Path = "/";
            ctx.Request.Headers["X-Forwarded-For"] = "198.51.100.8";
        });
        Assert.Equal(200, context.Response.StatusCode);
        Assert.Equal(IPAddress.Parse(expected), context.Connection.RemoteIpAddress);
    }

    [Fact]
    public async Task Exhausting_api_writes_does_not_consume_the_signalr_connection_allowance()
    {
        await using var factory = app.WithWebHostBuilder(_ => { });
        using var client = factory.CreateClient(new WebApplicationFactoryClientOptions { BaseAddress = new Uri("https://localhost") });
        for (var attempt = 0; attempt < 20; attempt++)
        {
            using var request = await client.PostAsync("/api/rooms/rate-limit/window-media/session", null);
            Assert.Equal(HttpStatusCode.NotFound, request.StatusCode);
        }
        using var limited = await client.PostAsync("/api/rooms/rate-limit/window-media/session", null);
        using var liveRoom = await client.PostAsync("/pokerhub/negotiate?negotiateVersion=1", null);
        Assert.Equal(HttpStatusCode.TooManyRequests, limited.StatusCode);
        Assert.Equal(HttpStatusCode.OK, liveRoom.StatusCode);
    }

    [Fact]
    public async Task Uploaded_image_is_reencoded_and_invalid_image_bytes_are_rejected()
    {
        const string path = "/api/rooms/reencoded/window-media";
        using var http = Client();
        await using var host = await app.Join("reencoded", "Host", "image-browser");
        using var session = await OpenMedia(http, path, host.ConnectionId, "image-browser");
        session.EnsureSuccessStatusCode();
        var source = Convert.FromBase64String(Png);
        using var corrupt = await Upload(http, path, host.ConnectionId, source[..16]);
        Assert.Equal(HttpStatusCode.BadRequest, corrupt.StatusCode);

        var marker = System.Text.Encoding.ASCII.GetBytes("remove-trailing-upload-data");
        var padded = source.Concat(marker).ToArray();
        using var uploaded = await Upload(http, path, host.ConnectionId, padded);
        uploaded.EnsureSuccessStatusCode();
        var media = (await uploaded.Content.ReadFromJsonAsync<EstimationStation.Models.MediaEntry>())!;
        var stored = await http.GetByteArrayAsync(path + "/" + media.Id);
        Assert.Equal(stored.Length, media.Size);
        Assert.Equal(source[..8], stored[..8]);
        Assert.False(stored.AsSpan().IndexOf(marker) >= 0);
    }

    [Fact]
    public async Task Reencoded_gif_preserves_animation()
    {
        using var frames = new ImageMagick.MagickImageCollection();
        frames.Add(new ImageMagick.MagickImage(ImageMagick.MagickColors.Red, 16, 16) { AnimationDelay = 12 });
        frames.Add(new ImageMagick.MagickImage(ImageMagick.MagickColors.Blue, 16, 16) { AnimationDelay = 24 });
        using var input = new MemoryStream();
        await frames.WriteAsync(input, ImageMagick.MagickFormat.Gif);
        input.Position = 0;
        var upload = new Microsoft.AspNetCore.Http.FormFile(input, 0, input.Length, "file", "animation.gif")
            { Headers = new Microsoft.AspNetCore.Http.HeaderDictionary(), ContentType = "image/gif" };
        var store = app.Services.GetRequiredService<RoomMediaStore>();
        var media = await store.SaveAsync("animated-image", upload);
        Assert.NotNull(media);
        using var saved = store.Open("animated-image", media.Id)!.Value.stream;
        using var decoded = new ImageMagick.MagickImageCollection(saved);
        Assert.Equal(new uint[] { 12, 24 }, decoded.Select(frame => frame.AnimationDelay));
    }

    [Fact]
    public async Task Protected_media_requires_a_live_room_session_and_writes_respect_the_lock()
    {
        const string path = "/api/rooms/media-room/window-media";
        using var outsider = Client(false);
        using var hostHttp = Client();
        using var guestHttp = Client();
        await using var host = await app.Join("media-room", "Host", "host-browser");
        await host.Conn.InvokeAsync("SetRoomPin", "1234");
        await using var guest = await app.Join("media-room", "Guest", "guest-browser", "1234");

        Assert.Equal(HttpStatusCode.Forbidden, (await outsider.GetAsync(path)).StatusCode);
        using var rejected = await OpenMedia(outsider, path, host.ConnectionId, "different-browser");
        Assert.Equal(HttpStatusCode.Forbidden, rejected.StatusCode);
        using var session = await OpenMedia(hostHttp, path, host.ConnectionId, "host-browser");
        Assert.Equal(HttpStatusCode.NoContent, session.StatusCode);
        var cookie = Assert.Single(session.Headers.GetValues("Set-Cookie"));
        Assert.Contains("httponly", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("secure", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=strict", cookie, StringComparison.OrdinalIgnoreCase);
        using var guestSession = await OpenMedia(guestHttp, path, guest.ConnectionId, "guest-browser");
        guestSession.EnsureSuccessStatusCode();

        await host.Conn.InvokeAsync("SetSettingsLock", "hostonly");
        using var upload = await Upload(hostHttp, path, host.ConnectionId, Convert.FromBase64String(Png));
        upload.EnsureSuccessStatusCode();
        var entry = await upload.Content.ReadFromJsonAsync<JsonElement>();
        var url = path + "/" + entry.GetProperty("id").GetString();
        using var range = new HttpRequestMessage(HttpMethod.Get, url);
        range.Headers.Range = new RangeHeaderValue(0, 7);
        using var partial = await guestHttp.SendAsync(range);
        Assert.Equal(HttpStatusCode.PartialContent, partial.StatusCode);
        Assert.Equal(Convert.FromBase64String(Png)[..8], await partial.Content.ReadAsByteArrayAsync());
        Assert.True(partial.Headers.CacheControl!.NoStore);

        using var guestDelete = new HttpRequestMessage(HttpMethod.Delete, url);
        guestDelete.Headers.Add("X-Room-Connection", guest.ConnectionId);
        Assert.Equal(HttpStatusCode.Forbidden, (await guestHttp.SendAsync(guestDelete)).StatusCode);
        using var hostDelete = new HttpRequestMessage(HttpMethod.Delete, url);
        hostDelete.Headers.Add("X-Room-Connection", host.ConnectionId);
        Assert.Equal(HttpStatusCode.NoContent, (await hostHttp.SendAsync(hostDelete)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await guestHttp.GetAsync(url)).StatusCode);
        await host.Conn.InvokeAsync("LeaveRoom");
        Assert.Equal(HttpStatusCode.Forbidden, (await hostHttp.GetAsync(path)).StatusCode);
    }

    [Fact]
    public async Task Http_limit_keeps_the_larger_media_upload_allowance()
    {
        const string path = "/api/rooms/body-limits/window-media";
        using var http = Client();
        await using var host = await app.Join("body-limits", "Host", "limit-browser");
        using var overGlobalLimit = new ByteArrayContent(new byte[1_048_577]);
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, (await http.PostAsync(path + "/session", overGlobalLimit)).StatusCode);
        using var session = await OpenMedia(http, path, host.ConnectionId, "limit-browser");
        session.EnsureSuccessStatusCode();
        var uploadBytes = new byte[1_100_000];
        Convert.FromBase64String(Png).CopyTo(uploadBytes, 0);
        using var allowed = await Upload(http, path, host.ConnectionId, uploadBytes);
        allowed.EnsureSuccessStatusCode();
        using var oversized = new ByteArrayContent(new byte[15_728_641]);
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, (await http.PostAsync(path, oversized)).StatusCode);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Rendered_layout_and_room_use_the_response_script_nonce(bool enforce)
    {
        using var factory = app.WithWebHostBuilder(builder => builder.UseSetting("Security:EnforceScriptPolicy", enforce.ToString()));
        using var http = factory.CreateClient();
        var nonces = new HashSet<string>();
        foreach (var path in new[] { "/", "/room/documented?name=Guest", "/room/documented/prevote" })
        {
            using var response = await http.GetAsync(path);
            response.EnsureSuccessStatusCode();
            var html = await response.Content.ReadAsStringAsync();
            var enforced = Assert.Single(response.Headers.GetValues("Content-Security-Policy"));
            Assert.Contains("script-src-attr 'none'", enforced);
            var policy = enforce ? enforced : Assert.Single(response.Headers.GetValues("Content-Security-Policy-Report-Only"));
            var nonce = Regex.Match(policy, "'nonce-([^']+)'").Groups[1].Value;
            Assert.NotEmpty(nonce);
            Assert.True(nonces.Add(nonce));
            Assert.Contains("id=\"settingsModal\"", html);
            Assert.Contains("id=\"roomDesignerOffcanvas\"", html);
            Assert.Contains("id=\"soundConfirmModal\"", html);
            Assert.Contains("12/6/2026 (244)", html);
            Assert.DoesNotMatch(@"<[^>]+\s(onclick|onchange|oninput)=", html);
            var inline = Regex.Matches(html, @"<script\b(?![^>]*\bsrc=)[^>]*>");
            Assert.NotEmpty(inline);
            Assert.All(inline.Cast<Match>(), tag => Assert.Contains($"nonce=\"{nonce}\"", WebUtility.HtmlDecode(tag.Value)));
        }
    }

    [Theory]
    [InlineData("/room/CON?name=Guest")]
    [InlineData("/room/LPT1/prevote")]
    [InlineData("/room/NUL?name=Guest")]
    public async Task Device_names_redirect_to_the_lobby(string path)
    {
        using var http = Client();
        using var response = await http.GetAsync(path);
        Assert.Equal(HttpStatusCode.Redirect, response.StatusCode);
        Assert.Equal("/", response.Headers.Location?.OriginalString);
    }

    [Fact]
    public async Task Qr_card_is_printable_and_does_not_expose_the_pin()
    {
        await using var host = await app.Join("print-card", "Host", "card-browser");
        await host.Conn.InvokeAsync("SetRoomPin", "61234578");
        using var http = Client();
        var html = await http.GetStringAsync("/room/print-card/qr");
        Assert.Contains("Join print-card", html);
        Assert.Contains("Print card", html);
        Assert.Contains("https://localhost/?room=print-card", html);
        Assert.DoesNotContain("61234578", html);
        var bytes = Convert.FromBase64String(Regex.Match(html, "data:image/png;base64,([A-Za-z0-9+/=]+)").Groups[1].Value);
        Assert.Equal(Convert.FromBase64String(Png)[..8], bytes[..8]);
        Assert.Equal(HttpStatusCode.NotFound, (await http.GetAsync("/room/unknown/qr")).StatusCode);
    }

    [Fact]
    public async Task Daily_pack_is_stable_and_exposes_all_eight_games_to_the_companion_origin()
    {
        using var http = Client();
        const string origin = "https://alwayspuzzled.mjdalways.com";
        using var request = new HttpRequestMessage(HttpMethod.Get, "/api/daily-puzzles");
        request.Headers.Add("Origin", origin);
        using var response = await http.SendAsync(request);
        response.EnsureSuccessStatusCode();
        Assert.Equal(origin, Assert.Single(response.Headers.GetValues("Access-Control-Allow-Origin")));
        var serialized = await response.Content.ReadAsStringAsync();
        Assert.Equal(serialized, await http.GetStringAsync("/api/daily-puzzles"));
        using var doc = JsonDocument.Parse(serialized);
        var today = doc.RootElement;
        Assert.Equal(1, today.GetProperty("version").GetInt32());
        Assert.Equal(5, today.GetProperty("fiveLetters").GetString()!.Length);
        Assert.True(today.GetProperty("hangman").GetString()!.Length >= 5);
        foreach (var (game, property) in new[] { ("crossword", "rows"), ("wordSearch", "words"), ("jumble", "scrambled"),
            ("letterHive", "validWords"), ("fourGroups", "categories"), ("acrostic", "clueAnswers") })
            Assert.True(today.GetProperty(game).GetProperty(property).GetArrayLength() > 0, game);
        using var other = new HttpRequestMessage(HttpMethod.Get, "/api/daily-puzzles");
        other.Headers.Add("Origin", "https://example.test");
        using var excluded = await http.SendAsync(other);
        Assert.False(excluded.Headers.Contains("Access-Control-Allow-Origin"));
    }

    private static async Task<HttpResponseMessage> OpenMedia(HttpClient http, string path, string connection, string key)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, path + "/session");
        request.Headers.Add("X-Room-Connection", connection);
        request.Headers.Add("X-Room-Browser", key);
        return await http.SendAsync(request);
    }

    private static async Task<HttpResponseMessage> Upload(HttpClient http, string path, string connection, byte[] bytes)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, path);
        request.Headers.Add("X-Room-Connection", connection);
        using var multipart = new MultipartFormDataContent();
        var image = new ByteArrayContent(bytes);
        image.Headers.ContentType = new MediaTypeHeaderValue("image/png");
        multipart.Add(image, "file", "window.png");
        request.Content = multipart;
        return await http.SendAsync(request);
    }
}
