using api.GameProfiles.Models;
using api.PlayerTracking;
using api.Utils;
using Microsoft.EntityFrameworkCore;
using NodaTime;

namespace api.GameProfiles;

/// <summary>Account aliases share the dashboard's store, not the retail control-file profiles.</summary>
public sealed class GameAccountProfileService(PlayerTrackerDbContext db, IClock clock)
{
    public async Task<GameProfilePage<GameLinkedAlias>> AliasesAsync(int userId, int page, int pageSize, CancellationToken ct)
    {
        var rows = await db.UserPlayerNames.AsNoTracking().Where(n => n.UserId == userId)
            .OrderBy(n => n.Id).Skip((page - 1) * pageSize).Take(pageSize + 1).ToListAsync(ct);
        return new(rows.Take(pageSize).Select(ToAlias).ToArray(), page, pageSize, rows.Count > pageSize);
    }

    public async Task<GameAliasLinkResult> AddAliasAsync(int userId, string playerName, CancellationToken ct)
    {
        // Serialize account validity + count + insert with erasure and competing alias writes.
        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        if (!await IsActiveAccountAsync(userId, ct)) return new(GameAliasLinkOutcome.Unauthorized);
        var row = await db.UserPlayerNames.SingleOrDefaultAsync(n => n.UserId == userId && n.PlayerName == playerName, ct);
        if (row is not null) return new(GameAliasLinkOutcome.Linked, ToAlias(row));
        if (await db.UserPlayerNames.CountAsync(n => n.UserId == userId, ct) >= 100) return new(GameAliasLinkOutcome.LimitReached);
        row = new UserPlayerName { UserId = userId, PlayerName = playerName, CreatedAt = clock.GetCurrentInstant().ToDateTimeUtc() };
        db.UserPlayerNames.Add(row);
        await db.SaveChangesAsync(ct);
        await transaction.CommitAsync(ct);
        return new(GameAliasLinkOutcome.Linked, ToAlias(row));
    }

    public Task<bool> HasAliasAsync(int userId, string playerName, CancellationToken ct) =>
        db.UserPlayerNames.AsNoTracking().AnyAsync(n => n.UserId == userId && n.PlayerName == playerName, ct);

    public async Task<GameAccountStats> StatsAsync(string playerName, int page, int pageSize, CancellationToken ct)
    {
        var totals = await db.PlayerStatsMonthly.AsNoTracking().Where(m => m.PlayerName == playerName)
            .GroupBy(m => m.PlayerName).Select(g => new
            {
                Kills = g.Sum(m => (long)m.TotalKills), Deaths = g.Sum(m => (long)m.TotalDeaths),
                Rounds = g.Sum(m => (long)m.TotalRounds)
            }).SingleOrDefaultAsync(ct);
        var summary = new GameProfileSummary(totals is not null, totals?.Kills ?? 0, totals?.Deaths ?? 0,
            totals is { Deaths: > 0 } ? (double)totals.Kills / totals.Deaths : null, totals?.Rounds ?? 0,
            "bfstats-monthly-aggregates", true);
        // IN starts from this player's indexed sessions, rather than walking every round with a correlated EXISTS.
        var playedIds = db.PlayerSessions.AsNoTracking()
            .Where(s => s.PlayerName == playerName && !s.IsDeleted && s.RoundId != null).Select(s => s.RoundId);
        var rounds = await db.Rounds.AsNoTracking().Where(r => !r.IsDeleted && playedIds.Contains(r.RoundId))
            .OrderByDescending(r => r.StartTime).ThenByDescending(r => r.RoundId)
            .Skip((page - 1) * pageSize).Take(pageSize + 1).ToListAsync(ct);
        var recent = rounds.Take(pageSize).Select(r => new GameRecentRound(r.RoundId, ToInstant(r.StartTime),
            r.EndTime is { } end ? ToInstant(end) : null, r.IsActive, r.ServerGuid, r.ServerName,
            PlayerNameDecoder.Decode(r.ServerName), r.MapName, "master-observed-session-totals", false, false, [])).ToArray();
        // Each lookup uses IX_Recordings_StatsRoundId and projects metadata only; at most 20 x 5 references.
        for (var i = 0; i < recent.Length; i++)
        {
            var roundId = recent[i].RoundId;
            var recordings = await db.Recordings.AsNoTracking().Where(r => r.StatsRoundId == roundId && !r.FileMissing
                    && r.Visibility == api.Recordings.Models.RecordingVisibility.Public && r.Game == api.Recordings.RecordingGames.Bf1942)
                .OrderByDescending(r => r.Id).Take(5).Select(r => new { r.Slug, r.Title }).ToListAsync(ct);
            recent[i] = recent[i] with
            {
                RecordingAvailable = recordings.Count > 0,
                Recordings = recordings.Select(r => new GamePublishedRecording(r.Slug, r.Title,
                    $"https://replay.bfstats.io/{Uri.EscapeDataString(r.Slug)}")).ToArray()
            };
        }
        return new(playerName, PlayerNameDecoder.Decode(playerName), summary, new(recent, page, pageSize, rounds.Count > pageSize));
    }

    public Task<bool> HasObservedRoundAsync(string roundId, string playerName, CancellationToken ct) =>
        db.Rounds.AsNoTracking().AnyAsync(r => r.RoundId == roundId && !r.IsDeleted
            && db.PlayerSessions.Any(s => s.RoundId == roundId && s.PlayerName == playerName && !s.IsDeleted), ct);

    public async Task<GameObservedLeaderboard> LeaderboardAsync(string roundId, int page, int pageSize, CancellationToken ct)
    {
        var rows = await db.PlayerSessions.AsNoTracking().Where(s => s.RoundId == roundId && !s.IsDeleted)
            .GroupBy(s => s.PlayerName).Select(g => new
            {
                PlayerName = g.Key, Score = g.Sum(s => (long)s.TotalScore),
                Kills = g.Sum(s => (long)s.TotalKills), Deaths = g.Sum(s => (long)s.TotalDeaths)
            }).OrderByDescending(p => p.Score).ThenByDescending(p => p.Kills).ThenBy(p => p.Deaths).ThenBy(p => p.PlayerName)
            .Skip((page - 1) * pageSize).Take(pageSize + 1).ToListAsync(ct);
        var players = rows.Take(pageSize).Select((p, index) => new GameLeaderboardPlayer((page - 1) * pageSize + index + 1,
            p.PlayerName, PlayerNameDecoder.Decode(p.PlayerName), p.Score, p.Kills, p.Deaths)).ToArray();
        return new(roundId, "master-observed-session-totals", false, new(players, page, pageSize, rows.Count > pageSize));
    }

    public async Task<bool> IsActiveAccountAsync(int userId, CancellationToken ct)
    {
        var user = await db.Users.AsNoTracking().SingleOrDefaultAsync(u => u.Id == userId && u.IsActive, ct);
        return user is not null && !api.Auth.AccountService.IsTombstoned(user);
    }

    private static Instant ToInstant(DateTime value) => Instant.FromDateTimeUtc(DateTime.SpecifyKind(value, DateTimeKind.Utc));

    private static GameLinkedAlias ToAlias(UserPlayerName row) =>
        new(row.PlayerName, PlayerNameDecoder.Decode(row.PlayerName), ToInstant(row.CreatedAt));
}
