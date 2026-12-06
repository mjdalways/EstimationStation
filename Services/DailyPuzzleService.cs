using EstimationStation.Data;

namespace EstimationStation.Services;

public sealed class DailyPuzzleService(WordListService words, CrosswordGenerator crossword, WordSearchGenerator wordSearch,
    SpellingBeeGenerator letterHive, JumbleGenerator jumble, ConnectionsGenerator connections)
{
    private readonly object _gate = new();
    private DailyPuzzlePack? _current;

    public DailyPuzzlePack Today()
    {
        var day = DateOnly.FromDateTime(DateTime.UtcNow);
        lock (_gate)
        {
            if (_current?.Date == day) return _current;
            var random = new Random(day.DayNumber ^ 0x46cb9a10);
            var guess = Pick(words.CommonByLength[5], random);
            var eligible = words.Definitions.Keys.Where(word => word.Length is >= 5 and <= 8)
                .Order(StringComparer.Ordinal).ToArray();
            var hangman = eligible.Length == 0 ? guess : Pick(eligible, random);
            words.Definitions.TryGetValue(hangman, out var hint);
            _current = new DailyPuzzlePack(1, day, guess, hangman, hint,
                crossword.Generate(random.Next()), wordSearch.Generate(random.Next()), letterHive.Generate(random.Next()),
                jumble.Generate(random.Next()), connections.Generate(random.Next()), Pick(AcrosticPuzzles.Puzzles, random));
            return _current;
        }
    }

    private static T Pick<T>(T[] items, Random random) => items[random.Next(items.Length)];
}

public sealed record DailyPuzzlePack(int Version, DateOnly Date, string FiveLetters, string Hangman, string? HangmanHint,
    CrosswordPuzzle Crossword, WordSearchPuzzle WordSearch, SpellingBeePuzzle LetterHive, JumblePuzzle Jumble,
    ConnectionsPuzzle FourGroups, AcrosticPuzzle Acrostic);
