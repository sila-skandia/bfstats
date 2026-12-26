namespace api.GameProfiles.Models;

public sealed record GameProfileSummary(bool HasStatistics, long Kills, long Deaths, double? Kd, long Rounds,
    string Source, bool MayLagRecentRounds);
