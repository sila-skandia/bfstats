using System.Reflection;
using System.Runtime.Serialization;

namespace api.RecordingStats;

// Explicit strings are the storage/wire contract; enum ordinals are never persisted.
public enum RecordingObservationEvent
{
    [EnumMember(Value = "unknown")] Unknown,
    [EnumMember(Value = "identity")] Identity,
    [EnumMember(Value = "game-status")] GameStatus,
    [EnumMember(Value = "kill")] Kill,
    [EnumMember(Value = "teamkill")] Teamkill,
    [EnumMember(Value = "score-event")] ScoreEvent,
    [EnumMember(Value = "duplicate-kill")] DuplicateKill,
    [EnumMember(Value = "tickets")] Tickets,
    [EnumMember(Value = "scoreboard")] Scoreboard,
    [EnumMember(Value = "shot")] Shot,
    [EnumMember(Value = "hit-indicator")] HitIndicator,
    [EnumMember(Value = "damage-credit")] DamageCredit,
    [EnumMember(Value = "tally-conflict")] TallyConflict,
    [EnumMember(Value = "round-tally")] RoundTally,
    [EnumMember(Value = "capture")] Capture,
    [EnumMember(Value = "weapon-totals")] WeaponTotals
}

public static class RecordingObservationEvents
{
    private static readonly IReadOnlyDictionary<RecordingObservationEvent, string> Names =
        Enum.GetValues<RecordingObservationEvent>().ToDictionary(value => value, value =>
            typeof(RecordingObservationEvent).GetField(value.ToString())!.GetCustomAttribute<EnumMemberAttribute>()!.Value!);
    private static readonly IReadOnlyDictionary<string, RecordingObservationEvent> Values =
        Names.ToDictionary(pair => pair.Value, pair => pair.Key, StringComparer.Ordinal);

    public static string Discriminator(this RecordingObservationEvent value) =>
        Names.GetValueOrDefault(value, Names[RecordingObservationEvent.Unknown]);

    // Do not Enum.Parse: names, ordinals, case variants and unknown legacy strings are NOT kills.
    public static RecordingObservationEvent FromKind(string? kind) =>
        kind is not null && Values.TryGetValue(kind, out var value) ? value : RecordingObservationEvent.Unknown;
}
