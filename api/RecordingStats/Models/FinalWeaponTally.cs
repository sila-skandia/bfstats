namespace api.RecordingStats.Models;

public sealed record FinalWeaponTally(int Pid, int Generation, string? PlayerName, int TemplateId, string Weapon,
    int? Fired, int? Hit, int? DestroyedVehicles, double? FinalHitRatio, bool Conflicting, string Scope, string? Provenance = null);
