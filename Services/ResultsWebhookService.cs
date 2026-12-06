using System.Net.Http.Json;

namespace EstimationStation.Services;

public sealed class ResultsWebhookService
{
    private static readonly HttpClient Client = new(new HttpClientHandler { AllowAutoRedirect = false })
    {
        Timeout = TimeSpan.FromSeconds(12)
    };

    public async Task<int> PostAsync(string provider, string webhook, string roomName, string results, CancellationToken cancellationToken)
    {
        if (webhook.Length > 2_000 || !Uri.TryCreate(webhook, UriKind.Absolute, out var destination)
            || destination.Scheme != Uri.UriSchemeHttps || !destination.IsDefaultPort
            || destination.UserInfo.Length != 0 || destination.Fragment.Length != 0
            || !IsSupported(provider, destination))
            throw new ArgumentException("Enter a supported Slack incoming webhook or Teams Workflow webhook URL.");

        object body = provider == "slack"
            ? new { text = $"Estimation Station · {roomName}\n{results}", mrkdwn = false, unfurl_links = false, unfurl_media = false }
            : new
            {
                type = "message",
                attachments = new[]
                {
                    new
                    {
                        contentType = "application/vnd.microsoft.card.adaptive",
                        content = new Dictionary<string, object>
                        {
                            ["$schema"] = "https://adaptivecards.io/schemas/adaptive-card.json",
                            ["type"] = "AdaptiveCard",
                            ["version"] = "1.2",
                            ["body"] = new[]
                            {
                                new { type = "TextBlock", text = $"Estimation Station · {roomName}", weight = "Bolder", wrap = true },
                                new { type = "TextBlock", text = results, weight = "Default", wrap = true }
                            }
                        }
                    }
                }
            };

        using var request = new HttpRequestMessage(HttpMethod.Post, destination) { Content = JsonContent.Create(body) };
        using var response = await Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        return (int)response.StatusCode;
    }

    private static bool IsSupported(string provider, Uri url)
    {
        if (provider == "slack") return url.Host is ("hooks.slack.com" or "hooks.slack-gov.com")
            && url.AbsolutePath.StartsWith("/services/", StringComparison.Ordinal) && url.Query.Length == 0;
        if (provider != "teams") return false;
        if (url.Host.EndsWith(".webhook.office.com", StringComparison.Ordinal))
            return url.AbsolutePath.Contains("/IncomingWebhook/", StringComparison.OrdinalIgnoreCase);

        return (url.Host.EndsWith(".logic.azure.com", StringComparison.Ordinal)
                || url.Host.EndsWith(".api.powerplatform.com", StringComparison.Ordinal))
            && url.AbsolutePath.Contains("/workflows/", StringComparison.OrdinalIgnoreCase)
            && url.AbsolutePath.EndsWith("/paths/invoke", StringComparison.OrdinalIgnoreCase);
    }
}
