namespace api.RecordingStats.Models;

// Only allowlisted evidence is retained; never chat, addresses, auth data or raw packets.
public sealed record RecordingObservation(
    int Sequence, string Kind, double TimeSeconds, int? Pid = null,
    string? PlayerName = null, int? VictimPid = null, string? VictimName = null,
    string? Weapon = null, string EvidenceJson = "{}", bool Historical = false, int Generation = 0, string? Mod = null)
{
    [System.Text.Json.Serialization.JsonIgnore]
    public RecordingObservationEvent EventType => RecordingObservationEvents.FromKind(Kind);
}
