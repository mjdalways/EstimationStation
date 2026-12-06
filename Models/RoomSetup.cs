namespace EstimationStation.Models;

public sealed record RoomSetup(int Version, RoomSetupSettings? Settings, List<RoomSetupStory>? Stories);

public sealed record RoomSetupSettings(string EstimateSet, string? CustomEstimates, string TimerMode,
    bool AutoReveal, bool RevealMajorityFirst, bool GhostMode, bool CountProxyVotes, bool PetEnabled, bool PlanningOnly);

public sealed record RoomSetupStory(string? Title, string? Description, string? Notes, string? JiraKey, string? JiraUrl, string? IssueType, string? GitHubIssueUrl = null);
