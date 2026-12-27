namespace api.RecordingStats;

public sealed class RecordingStatsOptions
{
    // Opt-in: an explicit dedicated path avoids accidentally writing to the master DB.
    public string Path { get; set; } = "";
    public long MaxUploadBytes { get; set; } = 64L * 1024 * 1024;
    public long MaxRawBytes { get; set; } = 256L * 1024 * 1024;
    public int MaxObservations { get; set; } = 50_000;
    public int MaxProcessedEvents { get; set; } = 1_000_000;
    public long MaxDatabaseBytes { get; set; } = 512L * 1024 * 1024;
    public int MaxImportsPerAccount { get; set; } = 1000;
    public int MaxTotalObservations { get; set; } = 1_000_000;
    public int PublicReadMaxInspectedRows { get; set; } = 100_000;
    public int PublicReadMaxInspectedBytes { get; set; } = 64 * 1024 * 1024;
    public int PublicReadMaxVmSteps { get; set; } = 20_000_000;
    public int PublicReadTimeoutMilliseconds { get; set; } = 2000;
    internal long UploadLimit => Math.Clamp(MaxUploadBytes, 1024, 64L * 1024 * 1024);
    internal long RawLimit => Math.Clamp(MaxRawBytes, 1024, 256L * 1024 * 1024);
    internal int ProcessedEventLimit => Math.Clamp(MaxProcessedEvents, 1, 1_000_000);
    internal int ObservationLimit => Math.Clamp(MaxObservations, 1, 50_000);
}
