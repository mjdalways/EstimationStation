using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;
using EstimationStation.Models;
using WebPush;

namespace EstimationStation.Services;

public sealed partial class RoomPushService(IConfiguration configuration, IHttpClientFactory clients)
{
    [GeneratedRegex("^[A-Za-z0-9_-]+$", RegexOptions.CultureInvariant)]
    private static partial Regex Base64UrlCharacters();

    public string? PublicKey => Vapid()?.PublicKey;

    private VapidDetails? Vapid()
    {
        var subject = configuration["WebPush:Subject"];
        var publicKey = configuration["WebPush:PublicKey"];
        var privateKey = configuration["WebPush:PrivateKey"];
        return Uri.TryCreate(subject, UriKind.Absolute, out var uri) && uri.Scheme is "mailto" or "https"
            && IsKey(publicKey, 87) && IsKey(privateKey, 43)
            ? new VapidDetails(subject!, publicKey!, privateKey!) : null;
    }

    private static bool IsKey(string? value, int size) => value?.Length == size && Base64UrlCharacters().IsMatch(value);

    public static bool IsValid(string? endpoint, string? publicKey, string? auth) =>
        endpoint is { Length: <= 2048 } && Uri.TryCreate(endpoint, UriKind.Absolute, out var uri)
        && uri.Scheme == Uri.UriSchemeHttps && uri.IsDefaultPort && uri.UserInfo.Length == 0 && uri.Fragment.Length == 0
        && (uri.Host is "fcm.googleapis.com" or "updates.push.services.mozilla.com"
            || uri.Host.EndsWith(".notify.windows.com", StringComparison.Ordinal)
            || uri.Host.EndsWith(".push.apple.com", StringComparison.Ordinal))
        && IsKey(publicKey, 87) && IsKey(auth, 22);

    public async Task<(int Sent, string[] Expired)> NotifyAsync(string room, RoomPushSubscription[] subscribers, CancellationToken cancellationToken)
    {
        var vapid = Vapid() ?? throw new InvalidOperationException("Browser push is not configured.");
        using var transport = clients.CreateClient("room-push");
        using var client = new WebPushClient(transport);
        int sent = 0;
        var expired = new System.Collections.Concurrent.ConcurrentBag<string>();
        var message = JsonSerializer.Serialize(new { room });
        await Parallel.ForEachAsync(subscribers, new ParallelOptions { MaxDegreeOfParallelism = 6, CancellationToken = cancellationToken }, async (subscriber, token) =>
        {
            if (!IsValid(subscriber.Endpoint, subscriber.PublicKey, subscriber.Auth)) return;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(8));
            var subscription = new PushSubscription(subscriber.Endpoint, subscriber.PublicKey, subscriber.Auth);
            var options = new Dictionary<string, object> { ["vapidDetails"] = vapid, ["TTL"] = 300 };
            try
            {
                await client.SendNotificationAsync(subscription, message, options, timeout.Token);
                Interlocked.Increment(ref sent);
            }
            catch (WebPushException error) when (error.StatusCode is HttpStatusCode.Gone or HttpStatusCode.NotFound)
            { expired.Add(subscriber.Endpoint); }
            catch (Exception error) when (error is WebPushException or HttpRequestException or TaskCanceledException or ArgumentException) { }
        });
        return (sent, expired.ToArray());
    }
}
