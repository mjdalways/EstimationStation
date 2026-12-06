using EstimationStation.Services;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Playwright;
using System.Text.Json;
using Xunit;
using static Microsoft.Playwright.Assertions;

namespace EstimationStation.Tests;

public sealed class BrowserFixture : HubFixture, IAsyncLifetime
{
    private IPlaywright? _playwright;
    private IBrowser? _browser;
    public Uri Address { get; private set; } = null!;

    protected override void ConfigureWebHost(Microsoft.AspNetCore.Hosting.IWebHostBuilder builder)
    {
        base.ConfigureWebHost(builder);
        builder.UseSetting("Security:EnforceScriptPolicy", "true");
    }

    public async Task InitializeAsync()
    {
        UseKestrel(0);
        using var client = CreateClient();
        Address = client.BaseAddress!;
        _playwright = await Playwright.CreateAsync();
        var edgeInstalled = OperatingSystem.IsWindows() && File.Exists(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft", "Edge", "Application", "msedge.exe"));
        _browser = await _playwright.Chromium.LaunchAsync(new()
        {
            Channel = Environment.GetEnvironmentVariable("ESTIMATION_TEST_BROWSER_CHANNEL") ?? (edgeInstalled ? "msedge" : null),
            Headless = true,
            Args = ["--enable-unsafe-swiftshader"]
        });
    }

    public async Task<IBrowserContext> NewBrowser(int width = 1200, int height = 850, bool touch = false)
    {
        var context = await _browser!.NewContextAsync(new()
        {
            BaseURL = Address.AbsoluteUri.TrimEnd('/'),
            ViewportSize = new() { Width = width, Height = height },
            HasTouch = touch,
            ServiceWorkers = ServiceWorkerPolicy.Block
        });
        context.SetDefaultTimeout(8_000);
        context.Page += (_, page) =>
        {
            page.PageError += (_, message) => Console.WriteLine($"Browser error at {page.Url}: {message}");
            page.RequestFailed += (_, request) =>
            {
                if (request.Url.Contains("/pokerhub")) Console.WriteLine($"SignalR request: {request.Failure} {request.Url}");
            };
        };
        await context.RouteAsync("**/*", route => new Uri(route.Request.Url).Authority == Address.Authority
            ? route.ContinueAsync() : route.AbortAsync());
        await context.AddInitScriptAsync("if (location.protocol.startsWith('http')) localStorage.setItem('es_soundDefaultChoice', 'none');");
        return context;
    }

    public void PrepareRoom(string name, string? pin = null)
    {
        var room = Services.GetRequiredService<RoomService>().GetOrCreateRoom(name);
        lock (room) { room.SetupPromptShown = true; room.Pin = pin; }
    }

    async Task IAsyncLifetime.DisposeAsync()
    {
        if (_browser != null) await _browser.CloseAsync();
        _playwright?.Dispose();
        await base.DisposeAsync();
    }
}

public class BrowserRegressionTests(BrowserFixture app) : IClassFixture<BrowserFixture>
{
    private const string ImageData = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAAJUlEQVR4nGOQTJlGU8QwasGoBaMWjFowasGoBaMWjFogOSQsAACZ0jkuBK3RtgAAAABJRU5ErkJggg==";

    [Fact]
    public async Task Phone_invite_prefills_the_room_and_joins_with_a_pin()
    {
        app.PrepareRoom("mobile-invite", "1234");
        await using var context = await app.NewBrowser(375, 812, touch: true);
        var page = await context.NewPageAsync();
        await page.GotoAsync("/?room=mobile-invite");
        await Expect(page.GetByLabel("Join", new() { Exact = true })).ToBeCheckedAsync();
        await Expect(page.GetByLabel("Room name", new() { Exact = true })).ToHaveValueAsync("mobile-invite");
        await Expect(page.GetByLabel("Room PIN")).ToBeVisibleAsync();
        await page.Locator("#playerName").FillAsync("Phone user");
        await page.GetByLabel("Room PIN").FillAsync("1234");
        await page.GetByRole(AriaRole.Button, new() { Name = "Join room" }).ClickAsync();
        await Expect(page.Locator("#displayName")).ToHaveTextAsync("Phone user");
        await page.WaitForFunctionAsync("() => window.roomState?.hasPin === true && window.roomState?.isHost === true");
        await Expect(page.Locator("#pinModal")).ToBeHiddenAsync();
    }

    [Fact]
    public async Task Lobby_create_preserves_the_room_name_when_switching_modes_and_recent_rooms_work()
    {
        app.PrepareRoom("new-room");
        await using var context = await app.NewBrowser(412, 915, touch: true);
        var page = await context.NewPageAsync();
        await page.GotoAsync("/");
        await Expect(page.GetByLabel("Create", new() { Exact = true })).ToBeCheckedAsync();
        await Expect(page.GetByLabel("Room PIN")).ToBeHiddenAsync();
        await page.Locator("#playerName").FillAsync("Creator");
        await page.GetByLabel("Room name", new() { Exact = true }).FillAsync("new-room");
        await page.Locator("label[for='join-mode']").ClickAsync();
        await Expect(page.GetByLabel("Room PIN")).ToBeVisibleAsync();
        await page.Locator("label[for='create-mode']").ClickAsync();
        await Expect(page.GetByLabel("Room name", new() { Exact = true })).ToHaveValueAsync("new-room");
        await page.GetByLabel("Room name", new() { Exact = true }).PressAsync("Enter");
        await page.WaitForFunctionAsync("() => window.roomState?.isHost === true");
        await page.GotoAsync("/");
        await Expect(page.Locator("#playerName")).ToHaveValueAsync("Creator");
        await page.GetByRole(AriaRole.Button, new() { Name = "new-room", Exact = true }).ClickAsync();
        await Expect(page.Locator("#displayName")).ToHaveTextAsync("Creator");
    }

    [Fact]
    public async Task Settings_partials_work_with_enforced_csp_and_keep_the_original_tab_bindings()
    {
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        await page.AddInitScriptAsync("window.scriptViolations = []; document.addEventListener('securitypolicyviolation', e => { if (e.effectiveDirective.startsWith('script-src')) scriptViolations.push(e.effectiveDirective); });");
        await page.GotoAsync("/");
        await page.Locator(".lobby-settings").ClickAsync();
        await Expect(page.Locator("#settingsModal")).ToBeVisibleAsync();
        await page.Locator("#tab-about-btn").ClickAsync();
        await Expect(page.Locator("#tab-about")).ToContainTextAsync("12/6/2026 (244)");
        await page.Locator("#tab-visual-btn").ClickAsync();
        await page.Locator("#mobile-lite-toggle").CheckAsync();
        Assert.Equal("1", await page.EvaluateAsync<string>("localStorage.getItem('es_liteMode')"));
        Assert.Empty(await page.EvaluateAsync<string[]>("window.scriptViolations"));
    }

    [Fact]
    public async Task Mobile_stories_drawer_dismisses_and_cards_keep_their_touch_height()
    {
        app.PrepareRoom("touch-room");
        await using var context = await app.NewBrowser(375, 812, touch: true);
        var page = await context.NewPageAsync();
        await OpenRoom(page, "touch-room", "Host");
        var card = page.Locator("#cardContainer .poker-card").First;
        await Expect(card).ToBeVisibleAsync();
        Assert.True((await card.BoundingBoxAsync())!.Height >= 52);
        await page.Locator("#mobileStoriesBtn").ClickAsync();
        await Expect(page.Locator("#storiesPanel")).ToHaveClassAsync(new System.Text.RegularExpressions.Regex("mobile-visible"));
        var handle = page.Locator("#stories-sheet-handle");
        var bounds = (await handle.BoundingBoxAsync())!;
        await page.Mouse.MoveAsync(bounds.X + bounds.Width / 2, bounds.Y + bounds.Height / 2);
        await page.Mouse.DownAsync();
        await page.Mouse.MoveAsync(bounds.X + bounds.Width / 2, bounds.Y + bounds.Height / 2 + 65);
        await page.Mouse.UpAsync();
        await Expect(page.Locator("#storiesPanel")).ToBeHiddenAsync();
    }

    [Fact]
    public async Task Mirrored_timer_control_updates_a_second_browser_and_survives_rejoin()
    {
        app.PrepareRoom("shared-timer");
        await using var first = await app.NewBrowser();
        await using var second = await app.NewBrowser();
        var host = await first.NewPageAsync();
        var guest = await second.NewPageAsync();
        await OpenRoom(host, "shared-timer", "Host");
        await OpenRoom(guest, "shared-timer", "Guest");
        await host.Locator("#mainNavbar [data-action-click='open-settings-modal']").ClickAsync();
        await host.Locator("#tab-other-btn").ClickAsync();
        await host.Locator("#tab-other #timerModeSelect-m").SelectOptionAsync("manual");
        await Expect(guest.Locator("#timerModeSelect")).ToHaveValueAsync("manual");
        await guest.Locator("#stc-timer-toggle").ClickAsync();
        await host.WaitForFunctionAsync("() => _acManual.running");
        await guest.ReloadAsync();
        await Expect(guest.Locator("#timerModeSelect")).ToHaveValueAsync("manual");
        await Expect(guest.Locator("#stc-timer-controls")).ToBeVisibleAsync();
        await guest.WaitForFunctionAsync("() => _acManual.running");
        await guest.Locator("#stc-timer-toggle").ClickAsync();
        await host.WaitForFunctionAsync("() => !_acManual.running && _acManual.baseMs > 0");
        await host.Keyboard.PressAsync("Escape");
        await host.Locator("#stc-timer-reset").ClickAsync();
        await host.WaitForFunctionAsync("() => !_acManual.running && _acManual.baseMs === 0");
    }

    [Fact]
    public async Task Saved_ambient_audio_waits_for_the_first_lobby_interaction()
    {
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        await page.AddInitScriptAsync("localStorage.setItem('es_ambientAudio', JSON.stringify({source:'lofi', volume:0.1}));");
        var requested = false;
        page.Request += (_, request) => { if (request.Url.EndsWith("/audio/lofi.mp3")) requested = true; };
        await page.GotoAsync("/");
        Assert.False(requested);
        await page.RunAndWaitForRequestAsync(() => page.Locator("label[for='join-mode']").ClickAsync(),
            request => request.Url.EndsWith("/audio/lofi.mp3"));
        Assert.True(requested);
    }

    [Fact]
    public async Task Avatar_crop_applies_a_jpeg_and_can_be_cancelled()
    {
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        await page.GotoAsync("/");
        await page.Locator(".lobby-settings").ClickAsync();
        await page.Locator("#tab-profile-btn").ClickAsync();
        var picker = page.Locator("#avatar-upload-input");
        var image = new FilePayload { Name = "avatar.png", MimeType = "image/png", Buffer = Convert.FromBase64String(ImageData) };
        await picker.SetInputFilesAsync(image);
        await page.Locator(".image-crop-dialog").GetByRole(AriaRole.Button, new() { Name = "Cancel", Exact = true }).ClickAsync();
        await Expect(page.Locator(".image-crop-dialog")).ToHaveCountAsync(0);
        await picker.SetInputFilesAsync(image);
        await page.Locator(".image-crop-dialog").GetByRole(AriaRole.Button, new() { Name = "Use crop", Exact = true }).ClickAsync();
        await page.WaitForFunctionAsync("() => getAvatarSettings().uploadDataUri?.startsWith('data:image/jpeg;base64,')");
    }

    [Fact]
    public async Task A_seasonal_background_can_be_cropped_previewed_reloaded_and_cleared()
    {
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        await page.GotoAsync("/");
        await page.EvaluateAsync("() => openSeasonConfig('christmas', 'Christmas')");
        var config = page.Locator("#seaConfigModalBody");
        await config.GetByLabel("Background image").SetInputFilesAsync(new FilePayload
        {
            Name = "season.png", MimeType = "image/png", Buffer = Convert.FromBase64String(ImageData)
        });
        await page.Locator(".image-crop-dialog [data-use]").ClickAsync();
        var clear = config.GetByRole(AriaRole.Button, new() { Name = "Clear image" });
        await Expect(clear).ToBeEnabledAsync();
        await page.ReloadAsync();
        await page.EvaluateAsync("() => openSeasonConfig('christmas', 'Christmas')");
        await Expect(clear).ToBeEnabledAsync();
        await config.GetByRole(AriaRole.Button, new() { Name = "Preview theme" }).ClickAsync();
        await Expect(page.Locator("body > div[style*='data:image/jpeg']").Last).ToBeVisibleAsync();
        await clear.ClickAsync();
        await Expect(clear).ToBeDisabledAsync();
    }

    [Fact]
    public async Task Story_titles_render_as_text_and_game_and_audio_labels_use_the_new_names()
    {
        app.PrepareRoom("safe-text");
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        await OpenRoom(page, "safe-text", "Host");
        const string note = "<strong title=\"quoted\">Sample</strong>";
        await page.Locator("#newStoryInput").FillAsync(note);
        await page.Locator("#newStoryInput").PressAsync("Enter");
        var story = page.Locator(".story-item-title");
        await Expect(story).ToHaveTextAsync(note);
        await Expect(story.Locator("strong")).ToHaveCountAsync(0);
        var download = await page.RunAndWaitForDownloadAsync(() => page.EvaluateAsync("() => exportCSV()"));
        Assert.Equal("safe-text-estimates.csv", download.SuggestedFilename);
        var csv = await File.ReadAllTextAsync(await download.PathAsync());
        Assert.Contains("\"<strong title=\"\"quoted\"\">Sample</strong>\"", csv);
        foreach (var label in new[] { "Five Letters", "Letter Hive", "Four Groups" })
            await Expect(page.Locator("#games-menu-section").GetByRole(AriaRole.Button, new() { Name = label })).ToHaveCountAsync(1);
        await page.Locator("#mainNavbar [data-action-click='open-settings-modal']").ClickAsync();
        await page.Locator("#tab-audio-btn").ClickAsync();
        await Expect(page.Locator("#timer-audio-theme")).ToContainTextAsync("Quiz Countdown");
        await Expect(page.Locator("#timer-audio-theme")).ToContainTextAsync("Shark Approach");
    }

    [Theory]
    [InlineData("Five Letters", "fiveletters", "#fiveletters-new")]
    [InlineData("Letter Hive", "letterhive", "#letterhive-new")]
    [InlineData("Four Groups", "fourgroups", ".fourgroups-word")]
    public async Task Renamed_puzzles_configure_and_open_through_the_games_menu(string name, string id, string playingSelector)
    {
        app.PrepareRoom("puzzle-" + id);
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        await OpenRoom(page, "puzzle-" + id, "Host");
        var menu = page.Locator("#games-menu-section");
        var game = menu.GetByRole(AriaRole.Button, new() { Name = name });
        if (!await game.IsVisibleAsync()) await menu.Locator(".games-menu-header").ClickAsync();
        await game.ClickAsync();
        var overlay = page.Locator($"#{id}-overlay");
        var start = overlay.GetByRole(AriaRole.Button, new() { Name = "Start today’s game" });
        await Expect(start).ToBeVisibleAsync();
        await start.ClickAsync();
        await Expect(start).ToBeHiddenAsync();
        await Expect(overlay.Locator(playingSelector).First).ToBeVisibleAsync();
        await page.WaitForFunctionAsync("id => window.roomState.gameNeedsSetup[id] === false", id);
    }

    [Fact]
    public async Task Saved_room_preset_survives_reload_and_can_be_applied_and_deleted()
    {
        app.PrepareRoom("preset-test");
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        await OpenRoom(page, "preset-test", "Host");
        await page.EvaluateAsync("() => connection.invoke('SetTimerMode', 'manual')");
        await page.WaitForFunctionAsync("() => roomState.timerMode === 'manual'");
        await page.Locator("#roomPresetsButton").ClickAsync();
        var form = page.GetByRole(AriaRole.Dialog).Filter(new() { HasText = "Room presets" });
        await form.GetByLabel("Name for current settings").FillAsync("Weekly planning");
        await form.GetByRole(AriaRole.Button, new() { Name = "Save current" }).ClickAsync();
        await Expect(form.Locator("[data-setup-status]")).ToHaveTextAsync("Saved Weekly planning.");

        await page.ReloadAsync();
        await page.WaitForFunctionAsync("() => roomState.isHost");
        await page.EvaluateAsync("() => connection.invoke('SetTimerMode', 'auto')");
        await page.WaitForFunctionAsync("() => roomState.timerMode === 'auto'");
        await page.Locator("#roomPresetsButton").ClickAsync();
        await form.GetByLabel("Saved preset").SelectOptionAsync("Weekly planning");
        await form.GetByRole(AriaRole.Button, new() { Name = "Apply" }).ClickAsync();
        await page.WaitForFunctionAsync("() => roomState.timerMode === 'manual'");
        await form.GetByRole(AriaRole.Button, new() { Name = "Delete" }).ClickAsync();
        await Expect(form.GetByLabel("Saved preset").Locator("option")).ToHaveCountAsync(1);
    }

    [Fact]
    public async Task Dropped_websocket_reconnects_and_restores_the_current_voting_round()
    {
        app.PrepareRoom("recover-room");
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        await page.AddInitScriptAsync("""
            window.WebSocket = class extends WebSocket {
                constructor(...args) {
                    super(...args);
                    if (this.url.includes('/pokerhub?')) window.testRoomSocket = this;
                }
            };
            """);
        await OpenRoom(page, "recover-room", "Host");
        await page.Locator("#newStoryInput").FillAsync("Keep the current round");
        await page.Locator("#newStoryInput").PressAsync("Enter");
        await Expect(page.Locator(".story-item-title")).ToHaveTextAsync("Keep the current round");
        var originalConnection = await page.EvaluateAsync<string>("() => connection.connectionId");
        await page.EvaluateAsync("() => window.testRoomSocket.close()");
        await page.WaitForFunctionAsync("(oldId) => connection.state === 'Connected' && connection.connectionId !== oldId && roomState.hostConnectionId === connection.connectionId",
            originalConnection, new() { Timeout = 15_000 });
        await Expect(page.Locator(".story-item-title")).ToHaveTextAsync("Keep the current round");
    }

    [Fact]
    public async Task Vote_battles_flip_equal_cases_and_favor_the_underdog_on_either_side()
    {
        app.PrepareRoom("fair-battle");
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        await OpenRoom(page, "fair-battle", "Host");
        var results = await page.EvaluateAsync<string[]>("""
            async () => {
                const results = [];
                const left = { name: 'Left', vote: '5', isMajority: false };
                const right = { name: 'Right', vote: '5', isMajority: true };
                const originalDelay = _baDelay;
                const originalDelayRaw = _baDelayRaw;
                const originalShowWinner = _baShowWinner;
                const originalSettings = getBattleSettings;
                const originalRandom = Math.random;
                const originalSequence = _baRunSequence;
                const originalParticipants = roomState.participants;
                try {
                    _baDelay = () => Promise.resolve();
                    _baDelayRaw = _baDelay;
                    _baShowWinner = name => results.push(name);
                    getBattleSettings = () => ({ enabled: true, outcome: 'higher', rounds: 1 });
                    Math.random = () => 0.25;
                    await originalSequence(left, right, 0, 1);
                    Math.random = () => 0.75;
                    await originalSequence(left, right, 0, 1);
                    getBattleSettings = () => ({ enabled: true, outcome: 'chaos', rounds: 1 });
                    await originalSequence(left, right, 0, 1);
                    await originalSequence(right, left, 1, 0);

                    _baRunSequence = (a, b) => results.push((a.isMajority ? a : b).name);
                    roomState.participants = [
                        { ...left, vote: '3', connectionId: 'left' },
                        { ...right, vote: '7', connectionId: 'right' }
                    ];
                    Math.random = () => 0.25;
                    triggerBattle({ left: '3', right: '7' }, { average: 5 });
                    Math.random = () => 0.75;
                    triggerBattle({ left: '3', right: '7' }, { average: 5 });
                    return results;
                } finally {
                    _baDelay = originalDelay;
                    _baDelayRaw = originalDelayRaw;
                    _baShowWinner = originalShowWinner;
                    getBattleSettings = originalSettings;
                    Math.random = originalRandom;
                    _baRunSequence = originalSequence;
                    roomState.participants = originalParticipants;
                    skipBattle();
                }
            }
            """);
        Assert.Equal(new[] { "Right", "Left", "Left", "Left", "Left", "Right" }, results);
    }

    [Fact]
    public async Task Reduced_textures_are_requested_by_the_real_renderer_and_standard_uses_originals()
    {
        app.PrepareRoom("material-room");
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        await OpenRoom(page, "material-room", "Host");
        await page.EvaluateAsync("() => { RoomScene.updateConfig({ floorMaterial: 'wood', renderQuality: 'reduced' }); _widgetShow('roomScenePanel'); }");
        await Expect(page.Locator("#roomSceneStage canvas").First).ToBeVisibleAsync();
        await page.WaitForFunctionAsync("() => performance.getEntriesByType('resource').some(e => e.name.endsWith('/wood/color-reduced.webp'))");
        var dimensions = await page.EvaluateAsync<int[]>("async () => { const image = new Image(); image.src = '/textures/wood/color-reduced.webp'; await image.decode(); return [image.width, image.height]; }");
        Assert.Equal(new[] { 256, 256 }, dimensions);
        await page.RunAndWaitForResponseAsync(() => page.EvaluateAsync("RoomScene.updateConfig({ renderQuality: 'standard' })"),
            response => response.Url.EndsWith("/wood/color.jpg") && response.Ok);
    }

    [Fact]
    public async Task Three_dimensional_room_loads_the_new_chairs_and_humanoid_model()
    {
        app.PrepareRoom("scene-models");
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        await OpenRoom(page, "scene-models", "Model reviewer");
        await page.RunAndWaitForResponseAsync(
            () => page.EvaluateAsync("() => { RoomScene.updateConfig({ chairType: 'gaming' }); _widgetShow('roomScenePanel'); }"),
            response => response.Url.EndsWith("/models/chairs/gaming.gltf") && response.Ok);

        foreach (var type in new[] { "beanbag", "throne" })
            await page.RunAndWaitForResponseAsync(
                () => page.EvaluateAsync("(chairType) => RoomScene.updateConfig({ chairType })", type),
                response => response.Url.EndsWith($"/models/chairs/{type}.gltf") && response.Ok);

        await page.RunAndWaitForResponseAsync(
            () => page.EvaluateAsync("() => connection.invoke('UpdateAvatar', 'initials||s3d:character=humanoid')"),
            response => response.Url.EndsWith("/models/avatars/humanoid.gltf") && response.Ok);
    }

    [Theory]
    [InlineData("2d")]
    [InlineData("3d-gl")]
    public async Task Room_designer_enables_layout_editing_only_while_open(string mode)
    {
        app.PrepareRoom("designer-" + mode);
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        var mediaErrors = new System.Collections.Concurrent.ConcurrentQueue<string>();
        page.Console += (_, message) =>
        {
            if (message.Text.Contains("Error loading window video", StringComparison.Ordinal)) mediaErrors.Enqueue(message.Text);
        };
        await OpenRoom(page, "designer-" + mode, "Host");
        await page.EvaluateAsync("mode => { RoomScene.setMode(mode); _widgetShow('roomScenePanel'); }", mode);
        var chip = page.Locator("#rs3d-edit-chip");
        await Expect(page.Locator("#rs3d-edit-btn")).ToBeVisibleAsync();
        await Expect(chip).ToBeHiddenAsync();
        await page.GetByRole(AriaRole.Button, new() { Name = "Setup Room" }).ClickAsync();
        await Expect(chip).ToBeVisibleAsync();
        await page.Locator("#roomDesignerOffcanvas").GetByRole(AriaRole.Button, new() { Name = "Close" }).ClickAsync();
        await Expect(chip).ToBeHiddenAsync();
        Assert.Empty(mediaErrors);
    }

    [Fact]
    public async Task Contact_shading_draws_only_when_enabled_in_high_perspective_mode()
    {
        app.PrepareRoom("contact-shading");
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        var errors = new System.Collections.Concurrent.ConcurrentQueue<string>();
        page.Console += (_, message) =>
        {
            if (message.Type == "error" && message.Text.Contains("WebGL", StringComparison.OrdinalIgnoreCase))
                errors.Enqueue(message.Text);
        };
        await OpenRoom(page, "contact-shading", "Host");
        await page.EvaluateAsync("() => { RoomScene.setMode('3d-gl'); _widgetShow('roomScenePanel'); }");
        await page.WaitForFunctionAsync("() => Boolean(window.RS3D?.__debug.chairScreenXY(0))");
        await page.EvaluateAsync("() => RoomScene.updateConfig({ renderQuality: 'high', contactShading: true })");
        await page.WaitForFunctionAsync("() => RS3D.__debug.contactShading()");
        await page.EvaluateAsync("() => RoomScene.setMode('2d')");
        await page.WaitForFunctionAsync("() => !RS3D.__debug.contactShading()");
        await page.EvaluateAsync("() => { RoomScene.setMode('3d-gl'); RoomScene.updateConfig({ renderQuality: 'reduced' }); }");
        await page.WaitForFunctionAsync("() => !RS3D.__debug.contactShading()");
        Assert.Empty(errors);
    }

    [Fact]
    public async Task New_avatar_styles_render_for_other_participants_and_keep_their_seat()
    {
        app.PrepareRoom("avatar-styles");
        await using var first = await app.NewBrowser();
        await using var second = await app.NewBrowser();
        var host = await first.NewPageAsync();
        var guest = await second.NewPageAsync();
        await OpenRoom(host, "avatar-styles", "Host");
        await OpenRoom(guest, "avatar-styles", "Guest");
        await guest.EvaluateAsync("() => { RoomScene.setMode('3d-gl'); _widgetShow('roomScenePanel'); }");
        await guest.WaitForFunctionAsync("() => Boolean(window.RS3D?.__debug.chairScreenXY(1))");
        var hostId = await host.EvaluateAsync<string>("() => connection.connectionId");
        await host.EvaluateAsync("() => connection.invoke('ClaimChair', 1, null)");
        await guest.WaitForFunctionAsync("id => RS3D.__debug.robotMap().some(a => a.key === id && a.seated)", hostId);
        foreach (var character in new[] { "astronaut", "fox", "robot" })
        {
            await host.EvaluateAsync("""
                character => {
                    const field = document.getElementById('rs-avatar-character');
                    field.value = character;
                    field.dispatchEvent(new Event('change', { bubbles: true }));
                }
                """, character);
            await guest.WaitForFunctionAsync("([id, character]) => RS3D.__debug.robotMap().some(a => a.key === id && a.character === character && a.seated && a.inScene)",
                new[] { hostId, character });
        }
    }

    [Fact]
    public async Task Stationary_walk_limits_network_updates_and_escape_restores_orbit()
    {
        app.PrepareRoom("walk-regression");
        await using var context = await app.NewBrowser();
        var page = await context.NewPageAsync();
        await OpenRoom(page, "walk-regression", "Host");
        await page.EvaluateAsync("() => { RoomScene.setMode('3d-gl'); RoomScene.updateConfig({ walkCameraMode: 'third' }); _widgetShow('roomScenePanel'); }");
        var walk = page.Locator("#rs3d-walk-btn");
        await Expect(walk).ToBeVisibleAsync();
        var before = await page.EvaluateAsync<double[]>("() => RS3D.__debug.orbitFrame()");
        await page.EvaluateAsync("""
            () => {
                window.testRoomMoves = 0;
                const send = RoomSceneNet.avatarMove;
                RoomSceneNet.avatarMove = (...args) => {
                    window.testRoomMoves++;
                    return send.apply(RoomSceneNet, args);
                };
            }
            """);
        await walk.ClickAsync();
        await page.WaitForFunctionAsync("() => RS3D.__debug.input().walk");
        // Sample several frames and at least one idle keepalive period.
        var messages = await page.EvaluateAsync<int>("() => new Promise(resolve => setTimeout(() => resolve(window.testRoomMoves), 1_600))");
        Assert.InRange(messages, 0, 4);
        await page.Keyboard.PressAsync("Escape");
        await page.WaitForFunctionAsync("() => !RS3D.__debug.input().walk");
        var after = await page.EvaluateAsync<double[]>("() => RS3D.__debug.orbitFrame()");
        Assert.Equal(before.Select(value => Math.Round(value, 3)), after.Select(value => Math.Round(value, 3)));
    }

    [Fact]
    public async Task Sibling_companion_reads_the_real_daily_feed_and_keeps_progress_after_reload()
    {
        var root = app.Services.GetRequiredService<IWebHostEnvironment>().ContentRootPath;
        var companion = Path.Combine(root, "..", "AlwaysPuzzled", "wwwroot");
        await using var context = await app.NewBrowser();
        using var server = new HttpClient { BaseAddress = app.Address };
        var payload = await server.GetStringAsync("/api/daily-puzzles");
        using var pack = JsonDocument.Parse(payload);
        await context.RouteAsync("https://estimation.mjdalways.com/api/daily-puzzles", route => route.FulfillAsync(new()
        {
            ContentType = "application/json",
            Headers = new Dictionary<string, string> { ["Access-Control-Allow-Origin"] = "https://alwayspuzzled.mjdalways.com" },
            Body = payload
        }));
        await context.RouteAsync("https://alwayspuzzled.mjdalways.com/**", async route =>
        {
            var pageAsset = new Uri(route.Request.Url).AbsolutePath switch
            {
                "/" => "index.html",
                "/app.js" => "app.js",
                "/daily-pack.js" => "daily-pack.js",
                "/js/kit.js" => Path.Combine("js", "kit.js"),
                _ => null
            };
            if (pageAsset is null) await route.AbortAsync();
            else await route.FulfillAsync(new() { Path = Path.Combine(companion, pageAsset) });
        });

        var page = await context.NewPageAsync();
        await page.GotoAsync("https://alwayspuzzled.mjdalways.com/");
        await Expect(page.Locator("#app")).Not.ToBeEmptyAsync();
        var daily = page.Locator("#estimation-daily-pack");
        await daily.GetByRole(AriaRole.Button, new() { Name = "Open today’s pack" }).ClickAsync();
        foreach (var (index, game) in new[] { "Five Letters", "Word Search", "Jumble", "Mini Crossword", "Hangman", "Letter Hive", "Four Groups", "Acrostic" }.Index())
        {
            await daily.GetByLabel("Choose a puzzle").SelectOptionAsync(index.ToString());
            await Expect(daily.GetByRole(AriaRole.Heading, new() { Name = game, Exact = true })).ToBeVisibleAsync();
        }
        await daily.GetByLabel("Choose a puzzle").SelectOptionAsync("0");
        await daily.GetByLabel("Five-letter guess").FillAsync(pack.RootElement.GetProperty("fiveLetters").GetString()!);
        await daily.GetByRole(AriaRole.Button, new() { Name = "Submit" }).ClickAsync();
        await Expect(daily.GetByText("Solved!", new() { Exact = true })).ToBeVisibleAsync();
        await page.ReloadAsync();
        await Expect(daily.GetByText("Solved!", new() { Exact = true })).ToBeVisibleAsync();
        var nextDay = DateOnly.ParseExact(pack.RootElement.GetProperty("date").GetString()!, "yyyy-MM-dd")
            .AddDays(1).ToDateTime(TimeOnly.MinValue, DateTimeKind.Utc);
        await page.Clock.SetFixedTimeAsync(nextDay);
        await page.ReloadAsync();
        await Expect(daily.GetByRole(AriaRole.Button, new() { Name = "Open today’s pack" })).ToBeVisibleAsync();
        await Expect(daily.GetByText("Solved!", new() { Exact = true })).ToBeHiddenAsync();
    }

    private static async Task OpenRoom(IPage page, string room, string name)
    {
        await page.GotoAsync($"/room/{room}?name={Uri.EscapeDataString(name)}");
        await page.WaitForFunctionAsync("() => window.roomState?.participants?.length > 0");
    }
}
