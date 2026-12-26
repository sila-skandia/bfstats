namespace api.RecordingStats;

public sealed record RecordingStatsRoundMatch(string Status, string? RoundId = null,
    int MatchedPlayers = 0, int CandidateCount = 0, int? InferredZoneMinutes = null)
{
    public static RecordingStatsRoundMatch Unmatched { get; } = new("unmatched");
}
