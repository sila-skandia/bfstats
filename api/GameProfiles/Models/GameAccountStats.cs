namespace api.GameProfiles.Models;

public sealed record GameAccountStats(string PlayerName, string DisplayName, GameProfileSummary Summary,
    GameProfilePage<GameRecentRound> RecentRounds);
