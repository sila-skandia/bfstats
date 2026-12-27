namespace api.RecordingStats.Models;

public sealed record ParsedRecordingStats(
    string ContentHash, string Level, string ServerName, string Mode, string StartLocal,
    string? StartUtc, double DurationSeconds, string Coverage, string Trust,
    IReadOnlyList<string> Players, IReadOnlyList<RecordingObservation> Observations,
    bool MultipleRounds, bool ConflictingServerNames = false, string? Mod = null)
{
    public IReadOnlyList<FinalWeaponTally> FinalWeaponTallies => RecordingFinalTallies.Build(this);
    public double? Accuracy => null;
    public string AccuracyUnavailableReason => "Recorded shots and hit indicators do not establish complete, attributable projectile hits or an accuracy denominator.";
}
