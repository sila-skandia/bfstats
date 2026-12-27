namespace api.RecordingStats.Models;

// Explicit public allowlist. Never serialize a receipt, private observation or internal selection row.
public sealed record RecordingPublicFinalCounts(long? Fired, long? Hit, long? DestroyedVehicles,
    long PairedFired, long PairedHit, double? HitRatio, int EvidenceCount, int PairedEvidenceCount, bool Partial)
{
    public static RecordingPublicFinalCounts Unavailable { get; } = new(null, null, null, 0, 0, null, 0, 0, true);
}
public sealed record RecordingPublicMetrics(long Kills, long Deaths, double KillDeathRatio,
    long Teamkills, long TeamkillDeaths, long Captures, RecordingPublicFinalCounts FinalCounts)
{
    public static RecordingPublicMetrics Empty { get; } = new(0, 0, 0, 0, 0, 0, RecordingPublicFinalCounts.Unavailable);
}
public sealed record RecordingPublicWeapon(string? Weapon, RecordingPublicMetrics Metrics, string? Mod = null);
public sealed record RecordingPublicCoverage(int CandidateRecordings, int ExcludedUnmatchedOrQuarantined,
    int ExcludedUnavailable, int SelectedRounds, int AdditionalRecordingsNotCombined);
public sealed record RecordingPublicEvent(int Sequence, string Type, double? TimeSeconds,
    string? PlayerName, string? VictimName, string? Weapon);
public abstract record RecordingPublicProvenance
{
    public string Provenance => "client-unverified";
    public string AggregationMethod => "single-recording-per-player-round";
    public string StatisticsScope => "partial-recording-derived-not-lifetime";
    public bool PartialCoverage => true;
}
public sealed record RecordingPublicPlayer(string PlayerName, int RoundCount, RecordingPublicMetrics Metrics,
    IReadOnlyList<RecordingPublicWeapon> Weapons, RecordingPublicCoverage Coverage) : RecordingPublicProvenance;
public sealed record RecordingPublicRound(string PlayerName, string RoundId, RecordingPublicMetrics Metrics,
    IReadOnlyList<RecordingPublicWeapon> Weapons, RecordingPublicCoverage Coverage, double ObservedDurationSeconds,
    bool RoundEndObserved, string Revision, IReadOnlyList<RecordingPublicEvent> Events, int? NextAfter,
    bool HasMore, string? Mod = null) : RecordingPublicProvenance;
