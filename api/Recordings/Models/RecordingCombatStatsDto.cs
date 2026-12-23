namespace api.Recordings.Models;

/// <summary>Weapon kill counts for one recording, with a breakdown by recorded killer name.</summary>
public sealed record RecordingCombatStatsDto(
    IReadOnlyList<RecordingWeaponKillsDto> Weapons,
    IReadOnlyList<RecordingPlayerWeaponKillsDto> Players);

public sealed record RecordingWeaponKillsDto(string? Weapon, int Kills);

public sealed record RecordingPlayerWeaponKillsDto(string Player, IReadOnlyList<RecordingWeaponKillsDto> Weapons);
