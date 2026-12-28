using NodaTime;

namespace api.RecordingStats;

public sealed record RecordingStatsRoundMatch(string Status, string? RoundId = null,
    int MatchedPlayers = 0, int CandidateCount = 0, int? InferredZoneMinutes = null,
    string? ServerGuid = null, string? ServerResolution = null, Instant? CanonicalEndUtc = null)
{
    public static RecordingStatsRoundMatch Unmatched { get; } = new("unmatched");
    public static RecordingStatsRoundMatch ServerNameConflict { get; } =
        new("quarantined-server-name-conflict", ServerResolution: "conflicting-server-names");
}
