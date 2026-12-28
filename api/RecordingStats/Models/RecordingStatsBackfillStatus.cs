using NodaTime;

namespace api.RecordingStats.Models;

/// <summary>Bounded process-local progress. Never includes replay JSON, paths or exception messages.</summary>
public sealed record RecordingStatsBackfillStatus
{
    public string? RunId { get; init; }
    public string State { get; init; } = "idle";
    public bool Replace { get; init; }
    public string Message => StopReason ?? State;
    public Instant? StartedAt { get; init; }
    public Instant? FinishedAt { get; init; }
    public int AfterId { get; init; }
    public int LastRecordingId { get; init; }
    public int UpperBoundId { get; init; }
    public int Scanned { get; init; }
    public int Discovered => Scanned;
    public int Processed => Imported + Replaced + AlreadyPresent + IgnoredTooLate + Missing + Rejected + Ineligible + Changed + BusySkipped;
    public int Imported { get; init; }
    public int AlreadyPresent { get; init; }
    public int Replaced { get; init; }
    public int IgnoredTooLate { get; init; }
    public int Missing { get; init; }
    public int Rejected { get; init; }
    public int Unmatched { get; init; }
    public int Ineligible { get; init; }
    public int Changed { get; init; }
    public int BusyRetries { get; init; }
    public int BusySkipped { get; init; }
    public string? StopReason { get; init; }
    public bool HasMore { get; init; }
}
