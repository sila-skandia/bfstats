using System.Security.Cryptography;
using System.Text.Json;
using api.Recordings;
using api.RecordingStats.Models;
using Microsoft.Data.Sqlite;
using NodaTime;
using NodaTime.Text;

namespace api.RecordingStats;

public sealed class RecordingStatsPublicReader(RecordingStatsStore store)
{
    // Discover by indexed exact scalar predicates, not roster JSON or an in-memory receipt scan.
    internal const string CandidateSql = """
        WITH relevant AS (
            SELECT ImportId,Sequence FROM Observations WHERE PlayerName=$player
            UNION SELECT ImportId,Sequence FROM Observations WHERE VictimName=$player
        ), grouped AS (
            SELECT o.ImportId,COUNT(*) AS EvidenceRows,
                MIN(o.RoundId) AS MinRound,MAX(o.RoundId) AS MaxRound,
                MIN(o.ServerGuid) AS MinServer,MAX(o.ServerGuid) AS MaxServer,
                SUM(CASE WHEN o.RoundId IS NULL OR o.ServerGuid IS NULL OR NOT json_valid(o.Json)
                    OR o.Type NOT IN ('kill','teamkill','capture','weapon-totals') THEN 1 ELSE 0 END) AS BadRows
            FROM relevant r JOIN Observations o ON o.ImportId=r.ImportId AND o.Sequence=r.Sequence GROUP BY o.ImportId
        ), safe AS (
            SELECT g.*,i.Id,CASE WHEN json_valid(i.Receipt) THEN i.Receipt ELSE '{}' END AS Receipt
            FROM grouped g JOIN Imports i ON i.Id=g.ImportId
        )
        SELECT Id,substr(json_object('Status',json_extract(Receipt,'$.RoundMatch.Status'),
            'RoundId',json_extract(Receipt,'$.RoundMatch.RoundId'),
            'ServerGuid',json_extract(Receipt,'$.RoundMatch.ServerGuid'),
            'ServerResolution',json_extract(Receipt,'$.RoundMatch.ServerResolution'),
            'Duration',json_extract(Receipt,'$.DurationSeconds'),'Coverage',json_extract(Receipt,'$.Coverage'),
            'Trust',json_extract(Receipt,'$.Trust'),'Version',json_extract(Receipt,'$.RetentionVersion'),
            'ImportedAt',json_extract(Receipt,'$.ImportedAt')),1,4096),
            EvidenceRows,MinRound,MaxRound,MinServer,MaxServer,
            BadRows + CASE WHEN EXISTS (
                SELECT 1 FROM Observations a WHERE a.ImportId=safe.Id AND (
                    a.RoundId IS NOT json_extract(Receipt,'$.RoundMatch.RoundId')
                    OR a.ServerGuid IS NOT json_extract(Receipt,'$.RoundMatch.ServerGuid')
                    OR NOT json_valid(a.Json) OR a.Type NOT IN ('kill','teamkill','capture','weapon-totals')
                    OR typeof(a.Sequence)<>'integer' OR a.Sequence<0 OR a.Sequence>2147483647
                    OR typeof(a.TimeSeconds) NOT IN ('real','integer') OR a.TimeSeconds<0 OR a.TimeSeconds>86400
                    OR length(a.PlayerName)>128 OR length(a.VictimName)>128 OR length(a.Weapon)>96
                    OR CASE WHEN json_valid(a.Json) THEN json_extract(a.Json,'$.Kind') IS NOT a.Type ELSE 1 END)
            ) THEN 1 ELSE 0 END
        FROM safe ORDER BY Id LIMIT 10001
        """;

    internal const string EventSql = """
            SELECT Sequence,Type,TimeSeconds,PlayerName,VictimName,Weapon,
                CASE WHEN json_type(Json,'$.Pid')='integer' THEN json_extract(Json,'$.Pid') END,
                CASE WHEN json_type(Json,'$.VictimPid')='integer' THEN json_extract(Json,'$.VictimPid') END
            FROM Observations
            WHERE ImportId=$id AND (PlayerName=$player OR VictimName=$player)
                AND Type IN ('kill','teamkill','capture') ORDER BY Sequence LIMIT 50001
            """;

    internal const string FinalSql = """
            SELECT Weapon,substr(json_object('Pid',json_extract(Json,'$.Pid'),'Generation',json_extract(Json,'$.Generation'),
                'Evidence',CASE WHEN length(json_extract(Json,'$.EvidenceJson'))<=8192
                    THEN json_extract(Json,'$.EvidenceJson') ELSE NULL END),1,16384)
            FROM Observations WHERE ImportId=$id AND PlayerName=$player AND Type='weapon-totals'
            ORDER BY Sequence LIMIT 4097
            """;

    public Task<RecordingPublicPlayer> PlayerAsync(string playerName, CancellationToken ct)
    {
        Identifier(playerName, 128);
        return SnapshotAsync(async (db, tx) =>
        {
            var selection = await SelectAsync(db, tx, playerName, null, ct);
            var total = new Reduction();
            foreach (var source in selection.Sources)
            {
                var reduction = await ReduceAsync(db, tx, source, playerName, ct);
                total.Add(reduction);
            }
            return new RecordingPublicPlayer(playerName, selection.Sources.Count, total.Metrics(), total.Weapons(), selection.Coverage);
        }, ct);
    }

    public Task<RecordingPublicRound?> RoundAsync(string roundId, string playerName, int after, int take,
        string? revision, CancellationToken ct)
    {
        Identifier(playerName, 128); Identifier(roundId, 200);
        if (after < -1 || take is < 1 or > 100 || after >= 0 && revision is null
            || revision is not null && (revision.Length != 64 || revision.Any(c => c is not (>= '0' and <= '9' or >= 'a' and <= 'f'))))
            throw new RecordingRejectedException("Invalid event pagination or revision.", 400);
        return SnapshotAsync<RecordingPublicRound?>(async (db, tx) =>
        {
            var selection = await SelectAsync(db, tx, playerName, roundId, ct);
            if (selection.Sources.Count == 0) return null;
            var source = selection.Sources[0];
            var reduction = await ReduceAsync(db, tx, source, playerName, ct);
            var page = reduction.Events.Where(e => e.Sequence > after).Take(take + 1).ToArray();
            var hasMore = page.Length > take;
            var events = page.Take(take).ToArray();
            var metrics = reduction.Metrics();
            var weapons = reduction.Weapons();
            // Only the allowlisted public projection is hashed. Never include source ID, account, receipt or file hash.
            var currentRevision = Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new
            { Version = 1, PlayerName = playerName, RoundId = roundId, Metrics = metrics, Weapons = weapons,
                source.Metadata.Duration, source.EndObserved, reduction.Events })));
            if (revision is not null && revision != currentRevision)
                throw new RecordingRejectedException("Recording-derived projection changed; restart pagination.", 409);
            return new(playerName, roundId, metrics, weapons, selection.Coverage,
                source.Metadata.Duration!.Value, source.EndObserved, currentRevision, events,
                hasMore ? events[^1].Sequence : null, hasMore);
        }, ct);
    }

    private static void Identifier(string value, int max)
    {
        if (string.IsNullOrEmpty(value) || value.Length > max || value.Any(char.IsControl))
            throw new RecordingRejectedException("Invalid bounded recording-derived identifier.", 400);
    }

    private async Task<T> SnapshotAsync<T>(Func<SqliteConnection, SqliteTransaction, Task<T>> read, CancellationToken ct) =>
        await RecordingStatsStore.RetryableAsync(async () =>
        {
            await using var db = await store.OpenAsync(ct);
#pragma warning disable CA1849 // A deferred transaction gives one coherent read snapshot without taking a writer lock.
            using var tx = db.BeginTransaction(deferred: true);
#pragma warning restore CA1849
            return await read(db, tx);
        });

    private sealed record Metadata(string? Status, string? RoundId, string? ServerGuid, string? ServerResolution,
        double? Duration, string? Coverage, string? Trust, int? Version, string? ImportedAt);
    private sealed record Source(string Id, Metadata Metadata, int EvidenceRows, Instant ImportedAt)
    {
        public bool EndObserved => Metadata.Coverage == "round-end-observed-partial-coverage";
    }
    private sealed record Selection(List<Source> Sources, RecordingPublicCoverage Coverage);

    private static async Task<Selection> SelectAsync(SqliteConnection db, SqliteTransaction tx, string player,
        string? round, CancellationToken ct)
    {
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = CandidateSql;
        cmd.Parameters.AddWithValue("$player", player);
        var eligible = new List<Source>();
        var candidates = 0;
        var scanned = 0;
        var excluded = 0;
        var unavailable = 0;
        using var rows = await cmd.ExecuteReaderAsync(ct);
        while (await rows.ReadAsync(ct))
        {
            ct.ThrowIfCancellationRequested();
            if (++scanned > 10000) throw Bound();
            candidates++;
            Metadata? meta;
            try { meta = JsonSerializer.Deserialize<Metadata>(rows.GetString(1)); }
            catch (JsonException) { unavailable++; continue; }
            if (round is not null && meta?.RoundId != round) { candidates--; continue; }
            if (meta?.Status is "unmatched" or "ambiguous" || meta?.Status?.StartsWith("quarantined", StringComparison.Ordinal) == true)
            { excluded++; continue; }
            var imported = InstantPattern.ExtendedIso.Parse(meta?.ImportedAt ?? "");
            if (meta is null || meta.Status != "matched-inferred" || string.IsNullOrEmpty(meta.RoundId)
                || meta.RoundId.Length > 200 || string.IsNullOrEmpty(meta.ServerGuid)
                || meta.ServerResolution is not ("matched-round" or "exact-server-name")
                || meta.Trust != "client-unverified" || meta.Version != 2
                || meta.Coverage is not ("round-end-observed-partial-coverage" or "closed-file-partial-round" or "partial-file-partial-round")
                || meta.Duration is not (>= 0 and <= 86400) || !imported.Success || rows.GetInt64(7) != 0
                || Text(rows, 3) != meta.RoundId || Text(rows, 4) != meta.RoundId
                || Text(rows, 5) != meta.ServerGuid || Text(rows, 6) != meta.ServerGuid)
            { unavailable++; continue; }
            eligible.Add(new(rows.GetString(0), meta, checked((int)rows.GetInt64(2)), imported.Value));
        }
        var sources = eligible.GroupBy(s => s.Metadata.RoundId, StringComparer.Ordinal)
            .Select(g => g.OrderByDescending(s => s.Metadata.Duration).ThenByDescending(s => s.EndObserved)
                .ThenByDescending(s => s.EvidenceRows).ThenBy(s => s.ImportedAt).ThenBy(s => s.Id, StringComparer.Ordinal).First())
            .OrderBy(s => s.Metadata.RoundId, StringComparer.Ordinal).ToList();
        if (sources.Count > 1000) throw Bound();
        return new(sources, new(candidates, excluded, unavailable, sources.Count, eligible.Count - sources.Count));
    }

    private static string? Text(SqliteDataReader rows, int ordinal) => rows.IsDBNull(ordinal) ? null : rows.GetString(ordinal);
    private static long? Pid(SqliteDataReader rows, int ordinal) => rows.GetValue(ordinal) is long id && id is >= 0 and <= 255 ? id : null;
    private static RecordingRejectedException Bound() => new("Recording-derived query exceeds its resource bound; totals are not truncated.", 422);

    private static async Task<Reduction> ReduceAsync(SqliteConnection db, SqliteTransaction tx, Source source,
        string player, CancellationToken ct)
    {
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = EventSql;
        cmd.Parameters.AddWithValue("$id", source.Id);
        cmd.Parameters.AddWithValue("$player", player);
        var result = new Reduction();
        var eventRows = 0;
        using var rows = await cmd.ExecuteReaderAsync(ct);
        while (await rows.ReadAsync(ct))
        {
            if (++eventRows > 50000) throw Bound();
            var type = rows.GetString(1);
            var actor = Text(rows, 3);
            var victim = Text(rows, 4);
            var actorPid = Pid(rows, 6);
            var victimPid = Pid(rows, 7);
            if (type != "capture" && actorPid is not null && actorPid == victimPid) continue;
            if (type == "capture" && actor != player) continue;
            if (type != "capture" && actor != player && (actor is null || actor == victim)) continue;
            var role = actor == player ? type : type == "kill" ? "death" : "teamkill-death";
            var ev = new RecordingPublicEvent(checked((int)rows.GetInt64(0)), role,
                await rows.IsDBNullAsync(2, ct) ? null : rows.GetDouble(2), actor, type == "capture" ? null : victim,
                type == "capture" ? null : Text(rows, 5));
            result.Events.Add(ev);
            var combat = result.For(ev.Weapon);
            combat.Count(role);
            // An exact name can label two distinct players; keep one public event but count both evidenced roles.
            if (type != "capture" && actor == player && victim == player && actorPid is not null && victimPid is not null)
                combat.Count(type == "kill" ? "death" : "teamkill-death");
        }
        await ReadFinalsAsync(db, tx, source, player, result, ct);
        return result;
    }

    private sealed record TallyIdentity(int? Pid, int? Generation, string? Evidence);
    private sealed record TallyEvidence(int? Fired, int? Hit, int? DestroyedVehicles, bool? Conflicting,
        string? Scope, string? Provenance, int? RoundSegment, Dictionary<string, int>? ConflictingCounts);
    private readonly record struct TallyKey(int Pid, int Generation, string? Weapon);

    private static async Task ReadFinalsAsync(SqliteConnection db, SqliteTransaction tx, Source source,
        string player, Reduction result, CancellationToken ct)
    {
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = FinalSql;
        cmd.Parameters.AddWithValue("$id", source.Id);
        cmd.Parameters.AddWithValue("$player", player);
        var groups = new Dictionary<TallyKey, TallyEvidence?>();
        var count = 0;
        using var rows = await cmd.ExecuteReaderAsync(ct);
        while (await rows.ReadAsync(ct))
        {
            if (++count > 4096) throw Bound();
            var weapon = Text(rows, 0);
            TallyIdentity? identity = null;
            TallyEvidence? tally = null;
            try
            {
                identity = JsonSerializer.Deserialize<TallyIdentity>(rows.GetString(1));
                if (identity?.Evidence is { } json) tally = JsonSerializer.Deserialize<TallyEvidence>(json);
            }
            catch (JsonException) { /* Unknown retained evidence is unavailable, never a fabricated zero. */ }
            if (identity?.Pid is not (>= 0 and <= 255) || identity.Generation is not (>= 0 and <= 1000000))
            { result.For(weapon).Final.Evidence(null, null, null, false, weapon is not null); continue; }
            var key = new TallyKey(identity.Pid.Value, identity.Generation.Value, weapon);
            if (groups.TryGetValue(key, out var prior))
            {
                // Identical duplicate rows confirm a group; contradictory copies invalidate it rather than sum it.
                if (prior is null || tally is null || prior.Fired != tally.Fired || prior.Hit != tally.Hit
                    || prior.DestroyedVehicles != tally.DestroyedVehicles || prior.Scope != tally.Scope
                    || prior.Provenance != tally.Provenance || prior.RoundSegment != tally.RoundSegment
                    || tally.Conflicting != false || tally.ConflictingCounts is not { Count: 0 }) groups[key] = null;
            }
            else groups.Add(key, tally);
        }
        foreach (var (key, tally) in groups)
        {
            var usable = source.EndObserved && tally is { Scope: "round-end", Provenance: "client-roundStats",
                RoundSegment: 0, Conflicting: false, ConflictingCounts.Count: 0 };
            result.For(key.Weapon).Final.Evidence(tally?.Fired, tally?.Hit, tally?.DestroyedVehicles, usable, key.Weapon is not null);
        }
    }

    private readonly record struct WeaponKey(string? Value);
    private sealed class Combat
    {
        public RecordingPublicFinalAccumulator Final { get; } = new();
        private long kills, deaths, teamkills, teamkillDeaths, captures;
        public void Count(string type)
        {
            checked
            {
                switch (type)
                {
                    case "kill": kills++; break;
                    case "death": deaths++; break;
                    case "teamkill": teamkills++; break;
                    case "teamkill-death": teamkillDeaths++; break;
                    case "capture": captures++; break;
                }
            }
        }
        public void Add(Combat other)
        {
            checked { kills += other.kills; deaths += other.deaths; teamkills += other.teamkills;
                teamkillDeaths += other.teamkillDeaths; captures += other.captures; }
            Final.Add(other.Final);
        }
        public RecordingPublicMetrics Metrics() => new(kills, deaths, deaths == 0 ? kills : (double)kills / deaths,
            teamkills, teamkillDeaths, captures, Final.Build());
    }
    private sealed class Reduction
    {
        private readonly Dictionary<WeaponKey, Combat> weapons = [];
        public List<RecordingPublicEvent> Events { get; } = [];
        public Combat For(string? weapon)
        {
            var key = new WeaponKey(weapon);
            if (!weapons.TryGetValue(key, out var result))
            {
                if (weapons.Count >= 256) throw Bound();
                result = new(); weapons.Add(key, result);
            }
            return result;
        }
        public void Add(Reduction other)
        {
            foreach (var (key, value) in other.weapons) For(key.Value).Add(value);
        }
        public RecordingPublicMetrics Metrics()
        {
            var total = new Combat();
            foreach (var combat in weapons.Values) total.Add(combat);
            return total.Metrics();
        }
        public RecordingPublicWeapon[] Weapons() => weapons.OrderBy(w => w.Key.Value, StringComparer.Ordinal)
            .Select(w => new RecordingPublicWeapon(w.Key.Value, w.Value.Metrics())).ToArray();
    }
}
