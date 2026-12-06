using System.Text.Json;
using System.Text.Json.Nodes;
using EstimationStation.Models;

namespace EstimationStation.Services;

// Read pre-rename room files and keep the same deterministic puzzle seeds across the upgrade.
internal static class PuzzleNamingCompatibility
{
    public const string LetterHiveSeedKey = "spellingbee";
    public const string FourGroupsSeedKey = "connections";

    public static Room? ReadRoom(string json)
    {
        if (JsonNode.Parse(json) is not JsonObject data) return null;
        foreach (var (oldName, value) in data.ToArray())
        {
            var newName = RenameProperty(oldName);
            if (newName == oldName) continue;
            data.Remove(oldName);
            if (!data.ContainsKey(newName)) data.Add(newName, value);
        }

        var room = data.Deserialize<Room>();
        if (room == null) return null;
        foreach (var record in room.LeaderboardLog)
        {
            record.Game = record.Game switch
            {
                "wordle" => "fiveletters",
                LetterHiveSeedKey => "letterhive",
                FourGroupsSeedKey => "fourgroups",
                _ => record.Game
            };
        }
        return room;
    }

    private static string RenameProperty(string name)
    {
        if (name.StartsWith("Wordle", StringComparison.Ordinal)) return "FiveLetters" + name["Wordle".Length..];
        if (name.StartsWith("SpellingBee", StringComparison.Ordinal)) return "LetterHive" + name["SpellingBee".Length..];
        if (name.StartsWith("Connections", StringComparison.Ordinal)) return "FourGroups" + name["Connections".Length..];
        return name;
    }
}
