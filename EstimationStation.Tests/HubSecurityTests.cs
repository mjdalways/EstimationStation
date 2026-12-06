using System.Collections.Concurrent;
using System.Text.Json;
using EstimationStation.Hubs;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http.Connections;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.AspNetCore.SignalR.Client;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace EstimationStation.Tests;

public class RoomIconRuleTests
{
    [Theory]
    [InlineData(null, true)]
    [InlineData("", true)]
    [InlineData("🎯", true)]
    [InlineData("data:image/png;base64,iVBORw0KGgo=", true)]
    [InlineData("data:image/jpeg;base64,/9j/4AAQ", true)]
    [InlineData("data:x\" onerror=\"alert(1)", false)]
    [InlineData("data:image/svg+xml;base64,PHN2Zz4=", false)]
    [InlineData("data:image/png;base64,AAAA\" onerror=\"x", false)]
    [InlineData("data:text/html;base64,PHNjcmlwdD4=", false)]
    [InlineData("<b>", false)]
    [InlineData("a\"b", false)]
    [InlineData("this is far too long for a glyph", false)]
    public void Icon_validation(string? icon, bool expected) =>
        Assert.Equal(expected, PokerHub.IsValidRoomIcon(icon));
}

/// <summary>Starts the real app in memory with rooms stored in a temp folder.</summary>
public class HubFixture : WebApplicationFactory<Program>
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "es-tests-" + Guid.NewGuid().ToString("N"));
    public string RoomsPath => Path.Combine(_root, "rooms");

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        Directory.CreateDirectory(_root);
        builder.UseSetting("RoomStoragePath", RoomsPath);
        builder.UseSetting("SiteStats:DatabasePath", Path.Combine(_root, "stats.db"));
        builder.UseSetting("Limits:NewRoomsPerIpPerHour", "1000");
        builder.ConfigureTestServices(services => services.AddDataProtection().PersistKeysToFileSystem(new DirectoryInfo(Path.Combine(_root, "keys"))));
    }

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);
        if (!disposing || !Directory.Exists(_root)) return;
        var database = new SqliteConnectionStringBuilder
        {
            DataSource = Path.Combine(_root, "stats.db"),
            DefaultTimeout = 15,
            Pooling = true
        };
        using var connection = new SqliteConnection(database.ToString());
        SqliteConnection.ClearPool(connection);
        Directory.Delete(_root, recursive: true);
    }

    public async Task<TestClient> Connect()
    {
        var c = new TestClient(this);
        await c.Conn.StartAsync();
        c.ConnectionId = c.Conn.ConnectionId!;
        return c;
    }

    public async Task<TestClient> Join(string room, string name, string? key, string? pin = null)
    {
        var client = await Connect();
        try
        {
            await client.Conn.InvokeAsync("JoinRoom", room, name, false, pin, key);
            await client.WaitFor("RoomState");
            return client;
        }
        catch
        {
            await client.DisposeAsync();
            throw;
        }
    }
}

public class TestClient : IAsyncDisposable
{
    private readonly ConcurrentQueue<string> _events = new();
    public HubConnection Conn { get; }
    public string ConnectionId = "";
    public JsonElement State { get; private set; }
    public string? Icon { get; private set; }
    public string? TimerMode { get; private set; }
    public JsonElement ManualTimer { get; private set; }

    public TestClient(HubFixture f)
    {
        Conn = new HubConnectionBuilder()
            .WithUrl(new Uri(f.Server.BaseAddress, "/pokerhub"), o =>
            {
                o.HttpMessageHandlerFactory = _ => f.Server.CreateHandler();
                o.Transports = HttpTransportType.WebSockets;
                o.WebSocketFactory = (context, cancellationToken) =>
                    new(f.Server.CreateWebSocketClient().ConnectAsync(context.Uri, cancellationToken));
            })
            .Build();
        Conn.On<JsonElement>("RoomState", s => { State = s; _events.Enqueue("RoomState"); });
        Conn.On<string?>("RoomIconChanged", i => { Icon = i; _events.Enqueue("RoomIconChanged"); });
        Conn.On("WhiteboardCleared", () => _events.Enqueue("WhiteboardCleared"));
        Conn.On<string, JsonElement>("TimerModeChanged", (m, t) => { TimerMode = m; ManualTimer = t; _events.Enqueue("TimerModeChanged"); });
        Conn.On<JsonElement>("ManualTimerChanged", t => { ManualTimer = t; _events.Enqueue("ManualTimerChanged"); });
        Conn.On<string>("RemovedFromRoom", _ => _events.Enqueue("RemovedFromRoom"));
    }

    public bool IsHost => State.GetProperty("isHost").GetBoolean();
    public string MyName => State.GetProperty("participants").EnumerateArray()
        .First(p => p.GetProperty("connectionId").GetString() == ConnectionId).GetProperty("name").GetString()!;

    public async Task WaitFor(string evt, int ms = 3000)
    {
        if (!await SeesWithin(evt, ms)) throw new TimeoutException("No " + evt);
    }

    public async Task<bool> SeesWithin(string evt, int ms)
    {
        var end = DateTime.UtcNow.AddMilliseconds(ms);
        while (DateTime.UtcNow < end)
        {
            if (_events.Contains(evt)) return true;
            await Task.Delay(25);
        }
        return false;
    }

    public ValueTask DisposeAsync() => Conn.DisposeAsync();
}

public class HubSecurityTests : IClassFixture<HubFixture>
{
    private readonly HubFixture _f;
    public HubSecurityTests(HubFixture f) => _f = f;

    [Fact]
    public async Task Same_name_different_browser_does_not_take_host()
    {
        await using var host = await _f.Join("take-over", "Alice", "key-alice");
        Assert.True(host.IsHost);

        await using var intruder = await _f.Join("take-over", "Alice", "key-someone-else");

        Assert.False(intruder.IsHost);
        Assert.Equal("Alice (2)", intruder.MyName);
        Assert.False(await host.SeesWithin("RemovedFromRoom", 500)); // host session untouched
    }

    [Fact]
    public async Task Same_browser_rejoining_keeps_host()
    {
        await using var first = await _f.Join("rejoin", "Bob", "key-bob");
        await using var second = await _f.Join("rejoin", "Bob", "key-bob");

        Assert.True(second.IsHost);
        Assert.Equal("Bob", second.MyName);
        await first.WaitFor("RemovedFromRoom");
    }

    [Fact]
    public async Task Room_icon_rejects_markup_and_accepts_emoji()
    {
        await using var host = await _f.Join("icon", "Host", "k1");

        await host.Conn.InvokeAsync("SetRoomIcon", "data:x\" onerror=\"alert(1)");
        Assert.False(await host.SeesWithin("RoomIconChanged", 600));

        await host.Conn.InvokeAsync("SetRoomIcon", "🎯");
        await host.WaitFor("RoomIconChanged");
        Assert.Equal("🎯", host.Icon);
    }

    [Fact]
    public async Task Manual_timer_mode_is_locked_but_the_buttons_work_for_everyone()
    {
        await using var host = await _f.Join("timer", "Host", "k1");
        await using var guest = await _f.Join("timer", "Guest", "k2");

        // Buttons do nothing while the room is in automatic mode.
        await guest.Conn.InvokeAsync("ManualTimerAction", "start");
        Assert.False(await host.SeesWithin("ManualTimerChanged", 500));

        await host.Conn.InvokeAsync("SetSettingsLock", "hostonly");
        await guest.Conn.InvokeAsync("SetTimerMode", "manual");           // guest may not change the mode
        Assert.False(await host.SeesWithin("TimerModeChanged", 500));

        await host.Conn.InvokeAsync("SetTimerMode", "manual");
        await guest.WaitFor("TimerModeChanged");
        Assert.Equal("manual", guest.TimerMode);

        await guest.Conn.InvokeAsync("ManualTimerAction", "start");        // ...but may work the timer
        await host.WaitFor("ManualTimerChanged");
        Assert.True(host.ManualTimer.GetProperty("running").GetBoolean());

        await guest.Conn.InvokeAsync("ManualTimerAction", "bogus");        // unknown actions are ignored
        await Task.Delay(300);
        await host.Conn.InvokeAsync("ManualTimerAction", "reset");
        await Task.Delay(300);
        Assert.False(host.ManualTimer.GetProperty("running").GetBoolean());
        Assert.Equal(0, host.ManualTimer.GetProperty("elapsedMs").GetInt64());
    }

    [Fact]
    public async Task Whiteboard_clear_respects_host_only_lock()
    {
        await using var host = await _f.Join("lock", "Host", "k1");
        await using var guest = await _f.Join("lock", "Guest", "k2");
        await host.Conn.InvokeAsync("SetSettingsLock", "hostonly");

        await guest.Conn.InvokeAsync("WhiteboardClear");
        Assert.False(await host.SeesWithin("WhiteboardCleared", 600));

        await host.Conn.InvokeAsync("WhiteboardClear");
        await guest.WaitFor("WhiteboardCleared");
    }
}
