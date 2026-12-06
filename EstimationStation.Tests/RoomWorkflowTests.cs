using System.Text.Json;
using EstimationStation.Models;
using EstimationStation.Services;
using Microsoft.AspNetCore.SignalR;
using Microsoft.AspNetCore.SignalR.Client;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace EstimationStation.Tests;

public class RoomWorkflowTests(HubFixture app) : IClassFixture<HubFixture>
{
    [Fact]
    public async Task Absentee_vote_stays_out_of_the_roster_and_late_joiner_receives_the_revealed_round()
    {
        await using var host = await app.Join("ceremony-estimate", "Host", "host");
        await host.Conn.InvokeAsync("SetRoomPin", "1234");
        await host.Conn.InvokeAsync("AddStory", "Estimate this");
        var room = app.Services.GetRequiredService<RoomService>().GetRoom("ceremony-estimate")!;
        var id = Assert.Single(room.Stories).Id;
        await host.Conn.InvokeAsync("SetCurrentStory", id);
        await using var absentee = await app.Connect();
        var preview = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var subscription = absentee.Conn.On<JsonElement>("PrevoteState", state => preview.TrySetResult(state));
        await absentee.Conn.InvokeAsync("CastProxyVote", room.Name, "Absent", "1234", id, "5");
        await absentee.Conn.InvokeAsync("PrevoteJoin", room.Name, "Absent", "1234");
        Assert.Equal("5", (await preview.Task.WaitAsync(TimeSpan.FromSeconds(5))).GetProperty("myVotes").GetProperty(id).GetString());
        Assert.Single(room.Participants);

        await host.Conn.InvokeAsync("CastVote", "3");
        await host.Conn.InvokeAsync("RevealVotes");
        await using var late = await app.Join(room.Name, "Late", "late", "1234");
        Assert.True(late.State.GetProperty("votesRevealed").GetBoolean());
        Assert.Single(late.State.GetProperty("sessionRounds").EnumerateArray());
        Assert.Equal(2, late.State.GetProperty("participants").GetArrayLength());
    }

    [Fact]
    public async Task Retro_collect_visibility_and_standup_turns_sync_for_each_participant()
    {
        await using var host = await app.Join("ceremony-team", "Host", "host");
        await using var guest = await app.Join("ceremony-team", "Guest", "guest");
        var hidden = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        var shown = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        await host.Conn.InvokeAsync("RetroStart", "Sprint retro", "", "", "default", true, 3);
        using var retro = guest.Conn.On<JsonElement, JsonElement>("RetroUpdated", (board, _) =>
        {
            if (board.GetProperty("phase").GetString() == "collect") hidden.TrySetResult(board);
            else shown.TrySetResult(board);
        });
        var room = app.Services.GetRequiredService<RoomService>().GetRoom("ceremony-team")!;
        var column = Assert.Single(room.RetroBoards).Columns[0].Key;
        await host.Conn.InvokeAsync("RetroAddNote", column, "Keep pairing", (string?)null);
        Assert.Empty((await hidden.Task.WaitAsync(TimeSpan.FromSeconds(5))).GetProperty("notes").EnumerateArray());
        await host.Conn.InvokeAsync("RetroSetPhase", "vote");
        var note = Assert.Single((await shown.Task.WaitAsync(TimeSpan.FromSeconds(5))).GetProperty("notes").EnumerateArray());
        Assert.Equal("Keep pairing", note.GetProperty("text").GetString());
        Assert.Equal(JsonValueKind.Null, note.GetProperty("author").ValueKind);

        var firstTurn = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        var nextTurn = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var standup = guest.Conn.On<JsonElement>("StandupUpdated", state =>
        {
            if (state.GetProperty("currentIndex").GetInt32() == 0) firstTurn.TrySetResult(state);
            else nextTurn.TrySetResult(state);
        });
        await host.Conn.InvokeAsync("StandupStart", "seating", 75);
        var first = await firstTurn.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await host.Conn.InvokeAsync("StandupAdvance", 1, false);
        var next = await nextTurn.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal("Guest", first.GetProperty("current").GetString());
        Assert.Equal("Host", next.GetProperty("current").GetString());
        Assert.Equal(75, next.GetProperty("secondsPerPerson").GetInt32());
        Assert.True(next.GetProperty("turnStartedAtUtc").GetDateTime() >= first.GetProperty("turnStartedAtUtc").GetDateTime());
    }

    [Fact]
    public async Task A_room_pin_survives_the_last_participant_leaving()
    {
        await using (var host = await app.Join("locked-room", "Host", "original"))
        {
            await host.Conn.InvokeAsync("SetRoomPin", "1234");
            await host.Conn.InvokeAsync("LeaveRoom");
        }
        await using var browser = await app.Connect();
        var error = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var onError = browser.Conn.On<string>("Error", message => error.TrySetResult(message));
        await browser.Conn.InvokeAsync("JoinRoom", "locked-room", "Guest", false, null, "next");
        Assert.Equal("PIN_REQUIRED", await error.Task.WaitAsync(TimeSpan.FromSeconds(5)));
        await browser.Conn.InvokeAsync("JoinRoom", "locked-room", "Guest", false, "1234", "next");
        await browser.WaitFor("RoomState");
        Assert.True(browser.IsHost);
    }

    [Fact]
    public async Task Automatic_timer_resets_without_a_story_and_late_joiners_see_the_same_round()
    {
        await using var host = await app.Join("auto-timer", "Host", "host");
        var initial = host.State.GetProperty("roundStartedAtUtc").GetDateTime();
        Assert.Equal("auto", host.State.GetProperty("timerMode").GetString());
        Assert.Equal(JsonValueKind.Null, host.State.GetProperty("currentStoryId").ValueKind);
        await host.Conn.InvokeAsync("ResetVotes");
        await using var guest = await app.Join("auto-timer", "Guest", "guest");
        var afterReset = guest.State.GetProperty("roundStartedAtUtc").GetDateTime();
        Assert.True(afterReset > initial);
        Assert.Equal(JsonValueKind.Null, guest.State.GetProperty("currentStoryId").ValueKind);

        await host.Conn.InvokeAsync("AddStory", "Pick a story");
        var stories = (await host.Conn.InvokeAsync<RoomSetup>("ExportRoomSetup")).Stories!;
        Assert.Equal("Pick a story", Assert.Single(stories).Title);
        using var stateSubscription = TrackState(host, out var state);
        await host.Conn.InvokeAsync("JoinRoom", "auto-timer", "Host", false, null, "host");
        var storyId = Assert.Single((await state.Task.WaitAsync(TimeSpan.FromSeconds(5))).GetProperty("stories").EnumerateArray()).GetProperty("id").GetString();
        await host.Conn.InvokeAsync("SetCurrentStory", storyId);
        await using var late = await app.Join("auto-timer", "Late", "late");
        Assert.Equal(storyId, late.State.GetProperty("currentStoryId").GetString());
        Assert.True(late.State.GetProperty("roundStartedAtUtc").GetDateTime() > afterReset);
    }

    [Fact]
    public async Task Seat_is_exclusive_rekeys_on_rejoin_and_releases_on_removal()
    {
        await using var host = await app.Join("seat-takeover", "Host", "host-browser");
        await using var guest = await app.Join("seat-takeover", "Guest", "guest-browser");
        await guest.Conn.InvokeAsync("ClaimChair", 1, (string?)null);
        await host.Conn.InvokeAsync("ClaimChair", 1, (string?)null);
        await using var rejoined = await app.Join("seat-takeover", "Guest", "guest-browser");
        var seat = Assert.Single(rejoined.State.GetProperty("chairClaims").EnumerateArray());
        Assert.Equal(rejoined.ConnectionId, seat.GetProperty("connectionId").GetString());
        await host.Conn.InvokeAsync("RemoveParticipant", rejoined.ConnectionId);
        await using var next = await app.Join("seat-takeover", "Next", "next");
        Assert.Empty(next.State.GetProperty("chairClaims").EnumerateArray());
    }

    [Fact]
    public async Task Guest_cannot_replace_shared_scene_layout_when_the_room_is_locked()
    {
        await using var host = await app.Join("layout-lock", "Host", "host");
        await using var guest = await app.Join("layout-lock", "Guest", "guest");
        const string configuration = "{\"roomSize\":\"large\"}";
        const string layout = "[{\"id\":1,\"type\":\"plant\",\"x\":1,\"z\":2}]";
        const string chairs = "{\"1\":{\"x\":2,\"z\":3}}";
        const string decor = "{\"plant\":{\"x\":4,\"z\":5}}";
        await host.Conn.InvokeAsync("SetSettingsLock", "hostonly");
        await host.Conn.InvokeAsync("BroadcastSceneConfig", configuration);
        await host.Conn.InvokeAsync("SetRoomLayout", layout);
        await host.Conn.InvokeAsync("SetChairPositions", chairs);
        await host.Conn.InvokeAsync("SetDecorPositions", decor);
        await guest.Conn.InvokeAsync("BroadcastSceneConfig", "{\"roomSize\":\"small\"}");
        await guest.Conn.InvokeAsync("SetRoomLayout", "[]");
        await guest.Conn.InvokeAsync("SetChairPositions", "{}");
        await guest.Conn.InvokeAsync("SetDecorPositions", "{}");
        await using var late = await app.Join("layout-lock", "Late", "late");
        Assert.Equal(configuration, late.State.GetProperty("sceneConfig").GetString());
        Assert.Equal(layout, late.State.GetProperty("roomLayout").GetString());
        Assert.Equal(chairs, late.State.GetProperty("chairPositions").GetString());
        Assert.Equal(decor, late.State.GetProperty("decorPositions").GetString());
    }

    [Fact]
    public async Task Setup_import_is_host_only_preserves_existing_stories_and_deduplicates_retries()
    {
        await using var host = await app.Join("setup-import", "Host", "host");
        await using var guest = await app.Join("setup-import", "Guest", "guest");
        await host.Conn.InvokeAsync("AddStory", "Keep this story");
        var settings = await host.Conn.InvokeAsync<RoomSetupSettings>("GetRoomPresetSettings");
        var setup = new RoomSetup(1, settings with { TimerMode = "manual", EstimateSet = "t-shirt", PlanningOnly = true },
            [new("Keep this story", null, null, null, null, null), new("New story", "Description", "Note", null, null, null)]);
        await Assert.ThrowsAsync<HubException>(() => guest.Conn.InvokeAsync<int>("ImportRoomSetup", setup));
        await Assert.ThrowsAsync<HubException>(() => host.Conn.InvokeAsync<int>("ImportRoomSetup", setup with { Version = 2 }));
        Assert.Equal(1, await host.Conn.InvokeAsync<int>("ImportRoomSetup", setup));
        Assert.Equal(0, await host.Conn.InvokeAsync<int>("ImportRoomSetup", setup));
        var exported = await host.Conn.InvokeAsync<RoomSetup>("ExportRoomSetup");
        Assert.Equal(setup.Settings, exported.Settings);
        Assert.Equal(new[] { "Keep this story", "New story" }, exported.Stories!.Select(s => s.Title));
        Assert.Equal("Note", exported.Stories![1].Notes);
        await host.Conn.InvokeAsync("CastVote", "S");
        await Assert.ThrowsAsync<HubException>(() => host.Conn.InvokeAsync<int>("ImportRoomSetup", setup));
    }

    [Fact]
    public async Task Planning_mode_and_reflection_links_are_synced_and_host_controlled()
    {
        await using var host = await app.Join("ceremony-flags", "Host", "host");
        await using var guest = await app.Join("ceremony-flags", "Guest", "guest");
        await guest.Conn.InvokeAsync("SetPlanningOnly", true);
        await Assert.ThrowsAsync<HubException>(() => guest.Conn.InvokeAsync("SetReflectionBoard", "ABCD2345"));
        await Assert.ThrowsAsync<HubException>(() => host.Conn.InvokeAsync("SetReflectionBoard", "https://example.test/"));
        var planning = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var subscription = guest.Conn.On<bool>("PlanningOnlyUpdated", enabled => planning.TrySetResult(enabled));
        await host.Conn.InvokeAsync("SetPlanningOnly", true);
        Assert.True(await planning.Task.WaitAsync(TimeSpan.FromSeconds(5)));
        await host.Conn.InvokeAsync("SetReflectionBoard", "abcd2345");
        await using var late = await app.Join("ceremony-flags", "Late", "late");
        Assert.True(late.State.GetProperty("planningOnly").GetBoolean());
        Assert.Equal("ABCD2345", late.State.GetProperty("reflectionBoardCode").GetString());
    }

    [Fact]
    public async Task Collaborative_icon_strokes_validate_cells_persist_and_clear_for_the_host()
    {
        await using var host = await app.Join("icon-editor", "Host", "host");
        await using var guest = await app.Join("icon-editor", "Guest", "guest");
        await Assert.ThrowsAsync<HubException>(() => guest.Conn.InvokeAsync("DrawRoomIcon", 2, new[] { 256 }));
        await Assert.ThrowsAsync<HubException>(() => guest.Conn.InvokeAsync("DrawRoomIcon", 9, new[] { 1 }));
        var painted = new TaskCompletionSource<(int[]?, long)>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var stroke = host.Conn.On<int[]?, long>("RoomIconDesignUpdated", (pixels, version) => painted.TrySetResult((pixels, version)));
        await guest.Conn.InvokeAsync("DrawRoomIcon", 3, new[] { 0, 14, 255 });
        var (pixels, revision) = await painted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(3, pixels![14]);
        Assert.Equal(0, pixels[15]);
        Assert.Equal(1, revision);
        await Assert.ThrowsAsync<HubException>(() => guest.Conn.InvokeAsync("ClearRoomIconDesign"));
        var services = app.Services;
        services.GetRequiredService<RoomService>().FlushDirty();
        Assert.Equal(3, services.GetRequiredService<IRoomRepository>().GetRoom("icon-editor")!.RoomIconPixels![255]);
        await host.Conn.InvokeAsync("ClearRoomIconDesign");
        await using var next = await app.Join("icon-editor", "Next", "next");
        Assert.Equal(JsonValueKind.Null, next.State.GetProperty("roomIconPixels").ValueKind);
        Assert.Equal(2, next.State.GetProperty("roomIconDesignVersion").GetInt64());
    }

    private static IDisposable TrackState(TestClient browser, out TaskCompletionSource<JsonElement> state)
    {
        var captured = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        state = captured;
        return browser.Conn.On<JsonElement>("RoomState", snapshot => captured.TrySetResult(snapshot));
    }
}
