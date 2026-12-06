using EstimationStation.Models;
using EstimationStation.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Xunit;

namespace EstimationStation.Tests;

public class PersistenceRegressionTests(HubFixture app) : IClassFixture<HubFixture>
{
    [Fact]
    public async Task Thirty_day_sweep_removes_room_and_media_but_preserves_live_recent_and_unsaved_rooms()
    {
        var rooms = app.Services.GetRequiredService<RoomService>();
        var repo = app.Services.GetRequiredService<IRoomRepository>();
        var media = app.Services.GetRequiredService<RoomMediaStore>();
        var cleanup = app.Services.GetServices<IHostedService>().OfType<RoomCleanupService>().Single();
        var now = DateTime.UtcNow;

        var expired = Seed("expired-room", 31);
        var boundary = Seed("exactly-thirty", 30);
        var active = Seed("active-room", 31);
        active.Participants.Add(new Participant { ConnectionId = "live" });
        var dirty = Seed("unsaved-room", 31);
        rooms.SaveRoom(dirty);

        var png = Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAAJUlEQVR4nGOQTJlGU8QwasGoBaMWjFowasGoBaMWjFogOSQsAACZ0jkuBK3RtgAAAABJRU5ErkJggg==");
        using var image = new MemoryStream(png);
        var file = new FormFile(image, 0, png.Length, "image", "window.png")
            { Headers = new HeaderDictionary(), ContentType = "image/png" };
        Assert.NotNull(await media.SaveAsync(expired.Name, file));
        Assert.Single(media.List(expired.Name));

        cleanup.Sweep(now);
        rooms.FlushDirty();

        Assert.False(rooms.Exists(expired.Name));
        Assert.Empty(media.List(expired.Name));
        Assert.False(Directory.Exists(Path.Combine(Path.GetDirectoryName(app.RoomsPath)!, "_assets", expired.Name)));
        Assert.NotNull(repo.GetRoom(boundary.Name));
        Assert.NotNull(repo.GetRoom(active.Name));
        Assert.True(repo.GetRoom(dirty.Name)!.LastActivity > now.AddDays(-30));

        Room Seed(string name, int daysAgo)
        {
            var room = rooms.GetOrCreateRoom(name);
            room.LastActivity = now.AddDays(-daysAgo);
            repo.SaveRoom(room);
            return room;
        }
    }

    [Fact]
    public void Restart_preserves_scene_stories_and_retros_and_discards_old_connections()
    {
        var repo = app.Services.GetRequiredService<IRoomRepository>();
        var original = new RoomService(repo);
        var room = original.GetOrCreateRoom("restart-room");
        room.Pin = "2345";
        room.SceneConfigJson = """{"chairType":"gaming"}""";
        room.Stories.Add(new Story { Title = "Ship this" });
        room.RetroBoards.Add(new RetroBoard { Id = "history-board" });
        room.Participants.Add(new Participant { ConnectionId = "stale-host", Name = "Previous host" });
        room.HostConnectionId = "stale-host";
        room.ChairClaims[1] = new ChairClaim { ConnectionId = "stale-host" };
        original.SaveRoom(room);
        original.FlushDirty();

        var restored = new RoomService(repo).GetOrCreateRoom(room.Name);
        Assert.Equal(room.Pin, restored.Pin);
        Assert.Equal(room.SceneConfigJson, restored.SceneConfigJson);
        Assert.Equal("Ship this", Assert.Single(restored.Stories).Title);
        Assert.Equal("history-board", Assert.Single(restored.RetroBoards).Id);
        Assert.Empty(restored.Participants);
        Assert.Empty(restored.ChairClaims);
        Assert.Null(restored.HostConnectionId);
    }
}
