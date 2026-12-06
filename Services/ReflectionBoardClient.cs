using System.Net.Http.Json;
using System.Text.RegularExpressions;

namespace EstimationStation.Services;

public sealed partial class ReflectionBoardClient(IConfiguration configuration, IHttpClientFactory clients)
{
    public bool Enabled => IsConfigured(configuration);

    public static bool IsConfigured(IConfiguration configuration) =>
        GetBaseUri(configuration) != null && configuration["ReflectionIntegration:SharedKey"] is { Length: >= 32 };

    private static Uri? GetBaseUri(IConfiguration configuration) =>
        Uri.TryCreate(configuration["CompanionSites:ReflectionStation"], UriKind.Absolute, out var uri)
        && uri.Scheme == Uri.UriSchemeHttps && uri.UserInfo.Length == 0 && uri.Query.Length == 0 && uri.Fragment.Length == 0
            ? new Uri(uri.AbsoluteUri.TrimEnd('/') + "/") : null;

    [GeneratedRegex("^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$")]
    internal static partial Regex BoardCode();

    [GeneratedRegex("^[A-Za-z0-9_-]{43}$")]
    private static partial Regex HandoffTicket();

    public async Task<(string Code, string FacilitatorUrl)> CreateAsync(Guid requestId, string title, string host,
        CancellationToken cancellationToken)
    {
        if (!Enabled)
            throw new InvalidOperationException("Reflection Station board creation is unavailable.");
        var origin = GetBaseUri(configuration)!;
        using var client = clients.CreateClient("reflection-boards");
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(origin, "integration/estimation/boards"));
        request.Headers.Add("X-Requested-With", "ReflectionStation");
        request.Headers.Add("X-Reflection-Integration", configuration["ReflectionIntegration:SharedKey"]);
        request.Content = JsonContent.Create(new { requestId, title, facilitatorName = host });
        using var response = await client.SendAsync(request, cancellationToken);
        response.EnsureSuccessStatusCode();
        var board = await response.Content.ReadFromJsonAsync<CreatedBoard>(cancellationToken);
        if (board?.Code == null || !BoardCode().IsMatch(board.Code)
            || board.Ticket == null || !HandoffTicket().IsMatch(board.Ticket))
            throw new InvalidOperationException("Reflection Station returned an invalid board response.");
        return (board.Code, new Uri(origin, "integration/estimation/open#" + board.Ticket).AbsoluteUri);
    }

    private sealed record CreatedBoard(string? Code, string? Ticket);
}
