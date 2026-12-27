using System.Text.Json;
using api.RecordingStats.Models;

namespace api.RecordingStats;

// A projection, not a second event parser: only retained, allowlisted observation fields.
internal sealed record RecordingObservationScalars(string? PlayerName, string? VictimName,
    string? Weapon, string Type, double? TimeSeconds)
{
    public static RecordingObservationScalars From(RecordingObservation row) => new(row.PlayerName, row.VictimName,
        WeaponFor(row.EventType, row.Weapon, row.EvidenceJson), row.EventType.Discriminator(),
        double.IsFinite(row.TimeSeconds) && row.TimeSeconds >= 0 ? row.TimeSeconds : null);

    private static string? WeaponFor(RecordingObservationEvent kind, string? weapon, string? evidence)
    {
        if (weapon is not null || evidence is null
            || kind is not (RecordingObservationEvent.Shot or RecordingObservationEvent.HitIndicator or RecordingObservationEvent.DamageCredit)) return weapon;
        try
        {
            using var doc = JsonDocument.Parse(evidence);
            return Text(doc.RootElement, "weapon");
        }
        catch (JsonException) { return null; }
    }

    internal static JsonElement Property(JsonElement root, string name) =>
        root.ValueKind == JsonValueKind.Object && root.TryGetProperty(name, out var value) ? value : default;
    internal static string? Text(JsonElement root, string name) =>
        Property(root, name) is { ValueKind: JsonValueKind.String } value ? value.GetString() : null;

}
