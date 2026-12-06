using System.Text.Json;
using EstimationStation.Models;

namespace EstimationStation.Services;

public class FileRoomRepository : IRoomRepository
{
    private readonly string _basePath;
    private readonly JsonSerializerOptions _jsonOpts = new() { WriteIndented = false };

    public FileRoomRepository(IConfiguration config)
    {
        _basePath = config["RoomStoragePath"]
            ?? Path.Combine(AppContext.BaseDirectory, "rooms");
        Directory.CreateDirectory(_basePath);
    }

    private string FilePath(string name) =>
        Path.Combine(_basePath, SanitizeName(name) + ".json");

    // Must stay in sync with RoomService.NormalizeName so the file name matches the in-memory key.
    private static string SanitizeName(string name) =>
        string.Concat(name.Where(c => char.IsLetterOrDigit(c) || c == '-' || c == '_')).ToLowerInvariant();

    public Room? GetRoom(string name)
    {
        var path = FilePath(name);
        if (!File.Exists(path)) return null;
        try
        {
            var json = File.ReadAllText(path);
            return PuzzleNamingCompatibility.ReadRoom(json);
        }
        catch { return null; }
    }

    public void SaveRoom(Room room, bool requireSuccess = false)
    {
        try
        {
            var path = FilePath(room.Name);
            // Serialize under the same monitor the hub uses (lock(room)) so we never
            // enumerate Participants/Stories while another connection is mutating them,
            // which would otherwise throw "Collection was modified" or persist a torn state.
            string json;
            lock (room)
            {
                json = JsonSerializer.Serialize(room, _jsonOpts);
            }
            // Write to a temp file then atomically rename, so concurrent readers
            // (GetRoom/GetAllRooms) never observe a partially written file.
            var tmpPath = path + ".tmp";
            try
            {
                File.WriteAllText(tmpPath, json);
                File.Move(tmpPath, path, overwrite: true);
            }
            catch
            {
                try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { /* best effort */ }
                throw;
            }
        }
        catch when (!requireSuccess) { /* the periodic persistence path is best effort */ }
    }

    public void DeleteRoom(string name)
    {
        var path = FilePath(name);
        if (File.Exists(path)) File.Delete(path);
    }

    public IEnumerable<Room> GetAllRooms()
    {
        if (!Directory.Exists(_basePath)) return [];
        return Directory.EnumerateFiles(_basePath, "*.json")
            .Select(f => {
                try { return PuzzleNamingCompatibility.ReadRoom(File.ReadAllText(f)); }
                catch { return null; }
            })
            .Where(r => r != null)!;
    }
}
