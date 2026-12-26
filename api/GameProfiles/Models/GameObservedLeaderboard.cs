namespace api.GameProfiles.Models;

public sealed record GameObservedLeaderboard(string RoundId, string Source, bool IsFinal,
    GameProfilePage<GameLeaderboardPlayer> Players);
