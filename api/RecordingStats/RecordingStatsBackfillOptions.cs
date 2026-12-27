namespace api.RecordingStats;

/// <summary>Server-controlled budgets; requests cannot choose files, identities or quotas.</summary>
public sealed class RecordingStatsBackfillOptions
{
    public int MaxRecordings { get; set; } = 10_000;
    public int DelayMilliseconds { get; set; } = 250;
    public int RetryMilliseconds { get; set; } = 1000;
    public int MaxBusyRetries { get; set; } = 3;
    public int FileTimeoutMilliseconds { get; set; } = 120_000;
    public int RunTimeoutMilliseconds { get; set; } = 1_800_000;
    internal int RecordingLimit => Math.Clamp(MaxRecordings, 1, 50_000);
    internal int Delay => Math.Clamp(DelayMilliseconds, 10, 10_000);
    internal int RetryDelay => Math.Clamp(RetryMilliseconds, 25, 10_000);
    internal int Retries => Math.Clamp(MaxBusyRetries, 0, 5);
    internal int FileTimeout => Math.Clamp(FileTimeoutMilliseconds, 100, 120_000);
    internal int RunTimeout => Math.Clamp(RunTimeoutMilliseconds, 100, 1_800_000);
}
