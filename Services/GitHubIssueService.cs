using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace EstimationStation.Services;

public sealed partial class GitHubIssueService(IHttpClientFactory httpClientFactory)
{
    [GeneratedRegex(@"^(?<owner>[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)/(?<repo>(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100})$", RegexOptions.CultureInvariant)]
    private static partial Regex RepositoryName();

    public async Task<List<GitHubIssue>> ListOpenAsync(string? repository, string? token, CancellationToken cancellationToken)
    {
        var match = RepositoryName().Match(repository?.Trim() ?? "");
        if (!match.Success) throw new ArgumentException("Enter the repository as owner/name.");
        if (token?.Length > 255 || (token != null && token.Any(char.IsWhiteSpace)))
            throw new ArgumentException("Enter a valid GitHub token or leave it empty for a public repository.");

        var owner = match.Groups["owner"].Value;
        var repo = match.Groups["repo"].Value;
        using var request = new HttpRequestMessage(HttpMethod.Get, $"https://api.github.com/repos/{owner}/{repo}/issues?state=open&per_page=100");
        request.Headers.UserAgent.ParseAdd("EstimationStation/1.0");
        request.Headers.Accept.ParseAdd("application/vnd.github+json");
        request.Headers.Add("X-GitHub-Api-Version", "2026-03-10");
        if (!string.IsNullOrEmpty(token)) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);

        using var response = await httpClientFactory.CreateClient("github-issues").SendAsync(request, cancellationToken);
        if (!response.IsSuccessStatusCode) throw new InvalidOperationException($"GitHub returned HTTP {(int)response.StatusCode}. Check the repository and token permissions.");

        using var document = await JsonDocument.ParseAsync(await response.Content.ReadAsStreamAsync(cancellationToken), cancellationToken: cancellationToken);
        return document.RootElement.EnumerateArray()
            .Where(item => !item.TryGetProperty("pull_request", out _))
            .Take(50)
            .Select(item => new GitHubIssue(item.GetProperty("number").GetInt32(), item.GetProperty("title").GetString() ?? "Untitled",
                item.GetProperty("body").GetString(), owner, repo))
            .ToList();
    }

    public sealed record GitHubIssue(int Number, string Title, string? Description, string Owner, string Repository)
    {
        public string Url => $"https://github.com/{Owner}/{Repository}/issues/{Number}";
    }
}
