namespace api.GameProfiles.Models;

public sealed record GameLeaderboardPlayer(int Rank, string PlayerName, string DisplayName, long Score, long Kills, long Deaths);
