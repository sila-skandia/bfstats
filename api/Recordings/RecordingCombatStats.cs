using System.Text.Json;
using api.Recordings.Models;

namespace api.Recordings;

/// <summary>Counts the structured BF1942 score events that supply the kill feed.</summary>
internal sealed class RecordingCombatStats
{
    private const int Kill = 3;
    private const int Playing = 1;
    private const int RoundOver = 2;
    private const int Pregame = 3;
    private const int MapOver = 5;
    private const int MaxWeaponName = 96;
    private const int MaxWeapons = 256;
    private const int MaxPlayerWeapons = 4096;

    private readonly Dictionary<int, string> names = [];
    private readonly Dictionary<string, int> weapons = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, Dictionary<string, int>> players = new(StringComparer.Ordinal);
    private int playerWeaponCount;
    private bool sawScore;
    private bool tooManyRows;
    // A client recording can start in play without an opening status.
    private bool playing = true;

    public void Name(int pid, string name)
    {
        if (name.Length == 0) names.Remove(pid);
        else names[pid] = name;
    }

    public void Event(string eventName, double time, JsonElement root)
    {
        switch (eventName)
        {
            case "destroyPlayer":
                if (Int(root, "pid") is { } left) names.Remove(left);
                return;
            case "gameStatus" when !root.TryGetProperty("ago", out _):
                switch (Int(root, "status"))
                {
                    case Playing:
                        playing = true;
                        break;
                    case RoundOver or Pregame or MapOver:
                        playing = false;
                        break;
                }
                return;
            case "score":
                Score(time, root);
                return;
        }
    }

    private void Score(double time, JsonElement root)
    {
        var kind = Int(root, "kind");
        if (tooManyRows || !double.IsFinite(time) || time < 0 || time > RecordingInspector.MaxDurationSeconds
            || root.TryGetProperty("ago", out _) || kind is not (>= 0 and <= 9)) return;

        sawScore = true;
        if (!playing || kind != Kill || Int(root, "pid") is not int killer || killer is < 0 or > 255
            || Int(root, "victim") is not int victim || victim is < 0 or > 255 || killer == victim) return;

        var weapon = root.TryGetProperty("weaponName", out var label) && label.ValueKind == JsonValueKind.String
            ? RecordingText.Line(label.GetString(), MaxWeaponName)
            : "";
        if (weapons.TryAdd(weapon, 1))
        {
            tooManyRows = weapons.Count > MaxWeapons;
        }
        else
        {
            weapons[weapon]++;
        }

        if (!names.TryGetValue(killer, out var player)) return;
        if (!players.TryGetValue(player, out var counts))
            players[player] = counts = new(StringComparer.OrdinalIgnoreCase);
        if (counts.TryAdd(weapon, 1))
        {
            tooManyRows |= ++playerWeaponCount > MaxPlayerWeapons;
        }
        else
        {
            counts[weapon]++;
        }
    }

    public RecordingCombatStatsDto? Build() => sawScore && !tooManyRows
        ? new(Rows(weapons), players.OrderBy(pair => pair.Key, StringComparer.Ordinal)
            .Select(pair => new RecordingPlayerWeaponKillsDto(pair.Key, Rows(pair.Value))).ToList())
        : null;

    private static List<RecordingWeaponKillsDto> Rows(Dictionary<string, int> counts) => counts
        .OrderByDescending(pair => pair.Value)
        .ThenBy(pair => pair.Key, StringComparer.OrdinalIgnoreCase)
        .Select(pair => new RecordingWeaponKillsDto(pair.Key.Length > 0 ? pair.Key : null, pair.Value))
        .ToList();

    internal static string ToStorage(RecordingCombatStatsDto? stats) => JsonSerializer.Serialize(stats);

    internal static RecordingCombatStatsDto? FromStorage(string? json) =>
        json is null ? null : JsonSerializer.Deserialize<RecordingCombatStatsDto>(json);

    private static int? Int(JsonElement root, string property) =>
        root.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.Number
        && value.TryGetInt32(out var number) ? number : null;
}
