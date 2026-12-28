using NodaTime;

namespace api.RecordingStats.Models;

public sealed record RecordingStatsReceipt(
    string Id, bool Duplicate, Instant ImportedAt, string ContentHash,
    string Level, string ServerName, double DurationSeconds, string Coverage, string Trust,
    RecordingStatsRoundMatch RoundMatch, IReadOnlyDictionary<string, int> ObservationCounts,
    IReadOnlyList<RecordedWeaponKills> WeaponKills,
    IReadOnlyList<FinalWeaponTally> FinalWeaponTallies,
    string AccuracyUnavailableReason, int RetentionVersion = 0, string? Mod = null,
    string Outcome = "accepted", string? RecordedRoundId = null, Instant? MutationDeadline = null,
    RecordingStatsSourceContext? Source = null);

public sealed record RecordedWeaponKills(string? PlayerName, string? Weapon, int Kills);
