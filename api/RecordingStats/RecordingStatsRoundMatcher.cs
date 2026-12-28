using api.PlayerTracking;
using api.Recordings;
using api.Recordings.Models;
using api.RecordingStats.Models;
using Microsoft.EntityFrameworkCore;
using NodaTime;
using NodaTime.Text;

namespace api.RecordingStats;

/// <summary>Read-only, conservative master-round association. A match is inference, not verification.</summary>
public sealed class RecordingStatsRoundMatcher(PlayerTrackerDbContext db, IClock clock)
{
    internal async Task<Instant?> KnownRoundEndAsync(string roundId, CancellationToken ct)
    {
        var end = await db.Rounds.AsNoTracking().Where(r => r.RoundId == roundId && !r.IsDeleted)
            .Select(r => r.EndTime).SingleOrDefaultAsync(ct);
        return end is { } value ? Instant.FromDateTimeUtc(DateTime.SpecifyKind(value, DateTimeKind.Utc)) : null;
    }

    public async Task<RecordingStatsRoundMatch> MatchAsync(ParsedRecordingStats parsed, CancellationToken ct)
    {
        if (parsed.ConflictingServerNames) return RecordingStatsRoundMatch.ServerNameConflict;
        // Resolve server identity independently of round evidence. Neither fact authenticates events.
        var servers = parsed.ServerName.Length == 0 ? [] : await db.Servers.AsNoTracking()
            .Where(s => EF.Functions.Collate(s.Name, "BINARY") == parsed.ServerName && s.Game == "bf1942")
            .Select(s => s.Guid).Take(257).ToListAsync(ct);
        var serverGuid = servers.Count == 1 ? servers[0] : null;
        var serverResolution = parsed.ServerName.Length == 0 ? "missing-server-name"
            : servers.Count == 0 ? "server-not-found" : servers.Count == 1 ? "exact-server-name" : "ambiguous-server-name";
        RecordingStatsRoundMatch Result(string status, int candidateCount = 0) =>
            new(status, CandidateCount: candidateCount, ServerGuid: serverGuid, ServerResolution: serverResolution);
        if (parsed.MultipleRounds) return Result("quarantined-multi-round");
        var local = StatsRoundMatcher.ParseLocal(parsed.StartLocal);
        var utc = InstantPattern.ExtendedIso.Parse(parsed.StartUtc ?? "");
        if (local is null && !utc.Success || parsed.ServerName.Length == 0 || parsed.Level.Length == 0)
            return Result("missing-evidence");
        var names = parsed.Players.ToHashSet(StringComparer.Ordinal);
        if (names.Count < 3) return Result("unmatched");
        if (servers.Count == 0) return Result("unmatched");
        if (servers.Count > 256) return Result("candidate-limit");
        var shared = clock.GetCurrentInstant().ToDateTimeUtc();
        var window = StatsRoundMatcher.Window(local, shared);
        if (utc.Success) window = (utc.Value.ToDateTimeUtc().Subtract(StatsRoundMatcher.LongestRound), utc.Value.ToDateTimeUtc().Add(StatsRoundMatcher.Slack));
        var rounds = await db.Rounds.AsNoTracking().Where(r => servers.Contains(r.ServerGuid) && !r.IsDeleted
                && r.StartTime >= window.From && r.StartTime <= window.To)
            .OrderBy(r => r.StartTime).Select(r => new { r.RoundId, r.ServerGuid, r.MapName, r.GameType, r.StartTime, r.EndTime })
            .Take(257).ToListAsync(ct);
        if (rounds.Count > 256) return Result("candidate-limit");
        rounds = rounds.Where(r => StatsRoundMatcher.LevelKey(r.MapName) == StatsRoundMatcher.LevelKey(parsed.Level)
            && string.Equals(r.GameType, parsed.Mode, StringComparison.OrdinalIgnoreCase)).ToList();
        var ids = rounds.Select(r => r.RoundId).ToArray();
        var sessions = await db.PlayerSessions.AsNoTracking().Where(s => s.RoundId != null && ids.Contains(s.RoundId) && !s.IsDeleted)
            .Select(s => new { s.RoundId, s.PlayerName }).Distinct().Take(4097).ToListAsync(ct);
        if (sessions.Count > 4096) return Result("candidate-limit");
        var candidates = new List<(StatsRoundCandidate Round, List<int> Zones)>();
        foreach (var r in rounds)
        {
            var players = sessions.Where(s => s.RoundId == r.RoundId).Select(s => s.PlayerName).ToHashSet(StringComparer.Ordinal);
            var matched = players.Count(names.Contains);
            if (matched < 3 || matched < 0.6 * Math.Min(players.Count, names.Count)) continue;
            var candidate = new StatsRoundCandidate(r.RoundId, DateTime.SpecifyKind(r.StartTime, DateTimeKind.Utc),
                r.EndTime is { } end ? DateTime.SpecifyKind(end, DateTimeKind.Utc) : null, players.Count, matched);
            if (utc.Success)
            {
                var start = utc.Value.ToDateTimeUtc();
                if (start < candidate.StartUtc - StatsRoundMatcher.Slack
                    || start.AddSeconds(parsed.DurationSeconds) > (candidate.EndUtc ?? shared) + StatsRoundMatcher.Slack
                    || start > shared + StatsRoundMatcher.Slack) continue;
                candidates.Add((candidate, []));
            }
            else
            {
                var zones = StatsRoundMatcher.Zones(local!.Value, parsed.DurationSeconds, shared, candidate);
                if (zones.Count > 0) candidates.Add((candidate, zones));
            }
        }
        candidates = candidates.OrderByDescending(c => c.Round.Matched).ToList();
        if (candidates.Count == 0) return Result(servers.Count == 1 ? "unmatched" : "ambiguous", rounds.Count);
        if (candidates.Count > 1 && candidates[1].Round.Matched >= StatsRoundMatcher.CloseCall * candidates[0].Round.Matched)
            return Result("ambiguous", candidates.Count);
        var best = candidates[0];
        return new("matched-inferred", best.Round.RoundId, best.Round.Matched, candidates.Count,
            best.Zones.Count == 1 ? best.Zones[0] : null,
            rounds.Single(r => r.RoundId == best.Round.RoundId).ServerGuid, "matched-round",
            best.Round.EndUtc is { } endUtc ? Instant.FromDateTimeUtc(endUtc) : null);
    }
}
