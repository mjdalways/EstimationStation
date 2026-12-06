using Mjdalways.SiteStats;
using EstimationStation.Controllers;
using EstimationStation.Hubs;
using EstimationStation.Services;
using System.Net;
using System.Security.Cryptography;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.SignalR;

var builder = WebApplication.CreateBuilder(args);
builder.WebHost.ConfigureKestrel(o => o.AddServerHeader = false);
builder.AddSiteStats(); // anonymous usage stats, report at /admin/stats

// Add services to the container.
builder.Services.AddControllersWithViews();
if (Uri.TryCreate(builder.Configuration["CompanionSites:AlwaysPuzzled"], UriKind.Absolute, out var puzzleSite)
    && puzzleSite.Scheme == Uri.UriSchemeHttps && puzzleSite.UserInfo.Length == 0)
    builder.Services.AddCors(options => options.AddPolicy("AlwaysPuzzled", policy =>
        policy.WithOrigins(puzzleSite.GetLeftPart(UriPartial.Authority)).WithMethods("GET")));
else
    builder.Services.AddCors(options => options.AddPolicy("AlwaysPuzzled", policy => policy.WithMethods("GET")));
builder.Services.AddSingleton<ActivityHubFilter>();
builder.Services.AddSignalR(o =>
{
    o.MaximumReceiveMessageSize = 1_048_576; // 1 MB for custom audio broadcast
    o.AddSiteStats();                          // count live calls for /admin/stats
    o.AddFilter<ActivityHubFilter>();          // stamp participant activity for idle sweep
});
builder.Services.AddSingleton<IRoomRepository, FileRoomRepository>();
builder.Services.AddSingleton<RoomService>();
builder.Services.AddSingleton<RoomMediaStore>();
builder.Services.AddSingleton<RoomCreationGuard>();
builder.Services.AddRateLimiter(o =>
{
    o.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    // Per client IP. Uploads and deletes are the expensive calls, so they get a much lower limit than reads.
    o.GlobalLimiter = System.Threading.RateLimiting.PartitionedRateLimiter.Create<HttpContext, string>(ctx =>
    {
        var path = ctx.Request.Path;
        var write = !HttpMethods.IsGet(ctx.Request.Method) && !HttpMethods.IsHead(ctx.Request.Method);
        int? limit =
            path.StartsWithSegments("/api") ? (write ? 20 : 600) :
            path.StartsWithSegments("/pokerhub") && write ? 120 : null;
        if (limit is null) return System.Threading.RateLimiting.RateLimitPartition.GetNoLimiter("none");
        var client = ctx.Connection.RemoteIpAddress?.ToString() ?? "unknown";
        var bucket = path.StartsWithSegments("/pokerhub") ? "hub" : write ? "api-write" : "api-read";
        return System.Threading.RateLimiting.RateLimitPartition.GetFixedWindowLimiter(
            client + ":" + bucket,
            _ => new System.Threading.RateLimiting.FixedWindowRateLimiterOptions { PermitLimit = limit.Value, Window = TimeSpan.FromMinutes(1), QueueLimit = 0 });
    });
});
builder.Services.AddSingleton<LeaveRequestStore>();
builder.Services.AddHostedService<RoomCleanupService>();
builder.Services.AddHostedService<RoomPersistenceService>();
builder.Services.AddHostedService<ParticipantSweepService>();
builder.Services.AddHttpClient("jira", client => client.MaxResponseContentBufferSize = 8 * 1024 * 1024)
    .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
builder.Services.AddHttpClient("reflection-boards", client =>
{
    client.Timeout = TimeSpan.FromSeconds(12);
    client.MaxResponseContentBufferSize = 16 * 1024;
}).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false })
    .RemoveAllLoggers();
builder.Services.AddSingleton<ReflectionBoardClient>();
builder.Services.AddHttpClient("github-issues", client =>
{
    client.Timeout = TimeSpan.FromSeconds(15);
    client.MaxResponseContentBufferSize = 8 * 1024 * 1024;
}).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
// The path and query are credentials. Keep request logging off for this client.
builder.Services.AddHttpClient("results-webhooks", client => client.Timeout = TimeSpan.FromSeconds(12))
    .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false })
    .RemoveAllLoggers();
builder.Services.AddHttpClient("room-push")
    .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false })
    .RemoveAllLoggers();
builder.Services.AddTransient<GitHubIssueService>();
builder.Services.AddSingleton<ResultsWebhookService>();
builder.Services.AddSingleton<RoomPushService>();
builder.Services.AddTransient<JiraService>();
builder.Services.AddSingleton<WordListService>();
builder.Services.AddSingleton<CrosswordGenerator>();
builder.Services.AddSingleton<WordSearchGenerator>();
builder.Services.AddSingleton<SpellingBeeGenerator>();
builder.Services.AddSingleton<JumbleGenerator>();
builder.Services.AddSingleton<ConnectionsGenerator>();
builder.Services.AddSingleton<DailyPuzzleService>();

var app = builder.Build();

// Configure the HTTP request pipeline.
if (!app.Environment.IsDevelopment())
{
    app.UseExceptionHandler("/Home/Error");
    // The default HSTS value is 30 days. You may want to change this for production scenarios, see https://aka.ms/aspnetcore-hsts.
    app.UseHsts();
}

var forwardedOptions = new ForwardedHeadersOptions
{
    ForwardedHeaders = ForwardedHeaders.XForwardedProto | ForwardedHeaders.XForwardedFor
};
foreach (var address in app.Configuration.GetSection("ForwardedHeaders:KnownProxies").Get<string[]>() ?? [])
    forwardedOptions.KnownProxies.Add(IPAddress.Parse(address));
foreach (var network in app.Configuration.GetSection("ForwardedHeaders:KnownNetworks").Get<string[]>() ?? [])
    forwardedOptions.KnownIPNetworks.Add(System.Net.IPNetwork.Parse(network));
app.UseForwardedHeaders(forwardedOptions);
// The IONOS proxy does not always send X-Forwarded-Proto (seen on phones); every production request is HTTPS.
if (!app.Environment.IsDevelopment())
    app.Use((ctx, next) => { ctx.Request.Scheme = "https"; return next(ctx); });

// On IONOS shared Windows hosting (and similar reverse-proxy environments), SSL is terminated
// at the proxy layer and requests arrive at the app as plain HTTP.  Calling UseHttpsRedirection()
// unconditionally causes an infinite redirect loop because the browser keeps sending HTTPS
// requests that the proxy strips back to HTTP before forwarding.
// In production the hosting provider's IIS/proxy handles the HTTPS upgrade.
if (app.Environment.IsDevelopment()) app.UseHttpsRedirection();
// Anonymous usage stats and the /admin/stats report (Shared\Mjdalways.SiteStats).
// After forwarded headers so the real client is seen, before everything else so every request is counted.
app.UseSiteStats();
app.UseRouting();
app.UseCors();
app.UseRateLimiter();
app.Use(async (ctx, next) =>
{
    const long maxRequestBytes = 1_048_576;
    if (ctx.GetEndpoint()?.Metadata.GetMetadata<MaxBodySizeAttribute>() == null)
    {
        if (ctx.Request.ContentLength > maxRequestBytes)
        {
            ctx.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
            return;
        }

        var requestSize = ctx.Features.Get<IHttpMaxRequestBodySizeFeature>();
        if (requestSize is { IsReadOnly: false }
            && (requestSize.MaxRequestBodySize is null || requestSize.MaxRequestBodySize > maxRequestBytes))
            requestSize.MaxRequestBodySize = maxRequestBytes;
    }

    await next(ctx);
});
app.Use((ctx, next) =>
{
    ctx.Response.Headers["X-Content-Type-Options"] = "nosniff";
    ctx.Response.Headers["Referrer-Policy"] = "strict-origin-when-cross-origin";
    ctx.Response.Headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()";
    var nonce = Convert.ToBase64String(RandomNumberGenerator.GetBytes(18));
    ctx.Items["ScriptNonce"] = nonce;
    const string baseline = "base-uri 'self'; object-src 'none'; frame-ancestors 'self'; form-action 'self'; script-src-attr 'none'";
    var scriptPolicy = $"{baseline}; script-src 'self' 'nonce-{nonce}'; worker-src 'self'";
    var enforceScripts = app.Configuration.GetValue<bool>("Security:EnforceScriptPolicy");
    ctx.Response.Headers["Content-Security-Policy"] = enforceScripts ? scriptPolicy : baseline;
    if (!enforceScripts) ctx.Response.Headers["Content-Security-Policy-Report-Only"] = scriptPolicy;
    return next(ctx);
});
app.UseAuthorization();

app.MapStaticAssets();

// Attribute-routed API controllers (e.g. MediaController) aren't reached by the
// conventional MapControllerRoute calls below.
app.MapControllers();

app.MapControllerRoute(
    name: "sitemap",
    pattern: "sitemap.xml",
    defaults: new { controller = "Home", action = "Sitemap" });

app.MapControllerRoute(
    name: "room",
    pattern: "room/{roomName}",
    defaults: new { controller = "Room", action = "Index" });

// F11/P3 — the absentee pre-vote page: a standalone, PIN-gated page that leaves estimates
// in advance WITHOUT joining the room (see PokerHub.PrevoteJoin for why that matters).
app.MapControllerRoute(
    name: "prevote",
    pattern: "room/{roomName}/prevote",
    defaults: new { controller = "Room", action = "Prevote" });

app.MapControllerRoute(
    name: "default",
    pattern: "{controller=Home}/{action=Index}/{id?}")
    .WithStaticAssets();

app.MapHub<PokerHub>("/pokerhub");

app.Run();

public partial class Program { } // lets EstimationStation.Tests start the app
