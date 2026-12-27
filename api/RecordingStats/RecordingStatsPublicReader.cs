using System.Security.Cryptography;
using System.Text.Json;
using api.Recordings;
using api.RecordingStats.Models;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using NodaTime;
using NodaTime.Text;

namespace api.RecordingStats;

public sealed class RecordingStatsPublicReader(RecordingStatsStore store, IOptions<RecordingStatsOptions> options)
{
    internal const string ValidRowSql = """
        CASE WHEN json_valid(a.Json) THEN
            json_type(a.Json,'$.Historical')='false'
            AND json_type(a.Json,'$.Sequence')='integer' AND json_extract(a.Json,'$.Sequence') IS a.Sequence
            AND json_extract(a.Json,'$.Kind') IS a.Type
            AND json_type(a.Json,'$.TimeSeconds') IN ('real','integer')
            AND json_extract(a.Json,'$.TimeSeconds') IS a.TimeSeconds
            AND a.TimeSeconds>=0 AND a.TimeSeconds<=86400
            AND json_type(a.Json,'$.PlayerName') IN ('text','null')
            AND json_extract(a.Json,'$.PlayerName') IS a.PlayerName
            AND json_type(a.Json,'$.VictimName') IN ('text','null')
            AND json_extract(a.Json,'$.VictimName') IS a.VictimName
            AND json_type(a.Json,'$.Weapon') IN ('text','null')
            AND json_extract(a.Json,'$.Weapon') IS a.Weapon
            AND (json_type(a.Json,'$.Mod') IS NULL OR json_type(a.Json,'$.Mod') IN ('text','null'))
            AND json_extract(a.Json,'$.Mod') IS a.Mod
            AND json_type(a.Json,'$.Pid')='integer' AND json_extract(a.Json,'$.Pid') BETWEEN 0 AND 255
            AND json_type(a.Json,'$.Generation')='integer' AND json_extract(a.Json,'$.Generation') BETWEEN 0 AND 1000000
            AND CASE a.Type
                WHEN 'kill' THEN json_type(a.Json,'$.VictimPid')='integer'
                    AND json_extract(a.Json,'$.VictimPid') BETWEEN 0 AND 255
                    AND json_extract(a.Json,'$.VictimPid')<>json_extract(a.Json,'$.Pid')
                WHEN 'teamkill' THEN (json_type(a.Json,'$.VictimPid')='null' AND a.VictimName IS NULL)
                    OR (json_type(a.Json,'$.VictimPid')='integer' AND json_extract(a.Json,'$.VictimPid') BETWEEN 0 AND 255
                        AND json_extract(a.Json,'$.VictimPid')<>json_extract(a.Json,'$.Pid'))
                WHEN 'capture' THEN json_type(a.Json,'$.VictimPid')='null' AND a.VictimName IS NULL AND a.Weapon IS NULL
                WHEN 'weapon-totals' THEN json_type(a.Json,'$.VictimPid')='null' AND a.VictimName IS NULL
                    AND a.Weapon IS NOT NULL AND length(a.Weapon)>0
                ELSE 0 END
        ELSE 0 END
        """;

    // Streaming DISTINCT with an outer cap: no receipt joins, JSON, grouping or sorting before overflow rejection.
    internal const string CandidateSql = """
        SELECT substr(ImportId,1,129),COALESCE(length(CAST(ImportId AS BLOB)),129) FROM (
            SELECT DISTINCT ImportId FROM (
                SELECT CASE WHEN length(CAST(ImportId AS BLOB))<=128 THEN ImportId END AS ImportId
                    FROM Observations INDEXED BY IX_Observations_Player_Type_Weapon WHERE PlayerName=$player
                UNION ALL
                SELECT CASE WHEN length(CAST(ImportId AS BLOB))<=128 THEN ImportId END AS ImportId
                    FROM Observations INDEXED BY IX_Observations_Victim_Type WHERE VictimName=$player
            ) LIMIT 10001
        )
        """;

    internal const string ReceiptSql = """
        SELECT length(CAST(Receipt AS BLOB)),
            CASE WHEN length(CAST(Receipt AS BLOB))>2097152 THEN '{}'
            WHEN json_valid(Receipt) THEN substr(json_object(
                'Status',json_extract(Receipt,'$.RoundMatch.Status'),
                'RoundId',json_extract(Receipt,'$.RoundMatch.RoundId'),
                'ServerGuid',json_extract(Receipt,'$.RoundMatch.ServerGuid'),
                'ServerResolution',json_extract(Receipt,'$.RoundMatch.ServerResolution'),
                'Duration',json_extract(Receipt,'$.DurationSeconds'),'Coverage',json_extract(Receipt,'$.Coverage'),
                'Trust',json_extract(Receipt,'$.Trust'),'Version',json_extract(Receipt,'$.RetentionVersion'),
                'ImportedAt',json_extract(Receipt,'$.ImportedAt'),'Mod',json_extract(Receipt,'$.Mod'),
                'ImportMod',CASE WHEN Mod IS NULL OR (typeof(Mod)='text' AND length(CAST(Mod AS BLOB))<=64)
                    THEN Mod ELSE '' END),1,4096) ELSE '{}' END
        FROM Imports WHERE Id=$id
        """;

    internal const string ValidationSql = """
        SELECT length(CAST(a.Json AS BLOB)),
            CASE WHEN length(CAST(a.Json AS BLOB))>32768 THEN 0
            WHEN a.RoundId IS NOT $round OR a.ServerGuid IS NOT $server OR a.Mod IS NOT $mod
                OR typeof(a.Sequence)<>'integer' OR a.Sequence<0 OR a.Sequence>2147483647
                OR typeof(a.TimeSeconds) NOT IN ('real','integer') OR a.TimeSeconds<0 OR a.TimeSeconds>86400
                OR length(a.PlayerName)>128 OR length(a.VictimName)>128 OR length(a.Weapon)>96
            THEN 0 ELSE (
        """ + ValidRowSql + """
            ) IS 1 END,
            CASE WHEN a.PlayerName=$player OR a.VictimName=$player THEN 1 ELSE 0 END
        FROM Observations a WHERE a.ImportId=$id ORDER BY a.Sequence LIMIT 100001
        """;

    internal const string EventSql = """
            SELECT Sequence,Type,TimeSeconds,PlayerName,VictimName,Weapon,
                CASE WHEN json_type(Json,'$.Pid')='integer' THEN json_extract(Json,'$.Pid') END,
                CASE WHEN json_type(Json,'$.VictimPid')='integer' THEN json_extract(Json,'$.VictimPid') END,
                json_extract(Json,'$.Generation'),length(CAST(Json AS BLOB))
            FROM Observations
            WHERE ImportId=$id AND (PlayerName=$player OR VictimName=$player)
                AND Type IN ('kill','teamkill','capture') ORDER BY Sequence LIMIT 50001
            """;

    internal const string FinalSql = """
            SELECT Weapon,substr(json_object('Pid',json_extract(Json,'$.Pid'),'Generation',json_extract(Json,'$.Generation'),
                'Evidence',CASE WHEN length(json_extract(Json,'$.EvidenceJson'))<=8192
                    THEN json_extract(Json,'$.EvidenceJson') ELSE NULL END),1,16384),length(CAST(Json AS BLOB))
            FROM Observations WHERE ImportId=$id AND PlayerName=$player AND Type='weapon-totals'
            ORDER BY Sequence LIMIT 4097
            """;

    public Task<RecordingPublicPlayer> PlayerAsync(string playerName, CancellationToken ct)
    {
        Identifier(playerName, 128);
        return SnapshotAsync(async (db, tx, budget) =>
        {
            var selection = await SelectAsync(db, tx, playerName, null, budget, ct);
            var total = new Reduction();
            foreach (var source in selection.Sources)
            {
                var reduction = await ReduceAsync(db, tx, source, playerName, budget, ct);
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
        return SnapshotAsync<RecordingPublicRound?>(async (db, tx, budget) =>
        {
            var selection = await SelectAsync(db, tx, playerName, roundId, budget, ct);
            if (selection.Sources.Count == 0) return null;
            var source = selection.Sources[0];
            var reduction = await ReduceAsync(db, tx, source, playerName, budget, ct);
            var page = reduction.Events.Where(e => e.Sequence > after).Take(take + 1).ToArray();
            var hasMore = page.Length > take;
            var events = page.Take(take).ToArray();
            var metrics = reduction.Metrics();
            var weapons = reduction.Weapons();
            // Only the allowlisted public projection is hashed. Never include source ID, account, receipt or file hash.
            var currentRevision = Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new
            { Version = 1, PlayerName = playerName, RoundId = roundId, source.Metadata.Mod, Metrics = metrics, Weapons = weapons,
                source.Metadata.Duration, source.EndObserved, reduction.Events })));
            if (revision is not null && revision != currentRevision)
                throw new RecordingRejectedException("Recording-derived projection changed; restart pagination.", 409);
            return new(playerName, roundId, metrics, weapons, selection.Coverage,
                source.Metadata.Duration!.Value, source.EndObserved, currentRevision, events,
                hasMore ? events[^1].Sequence : null, hasMore, Mod: source.Metadata.Mod);
        }, ct);
    }

    private static void Identifier(string value, int max)
    {
        if (string.IsNullOrEmpty(value) || value.Length > max || value.Any(char.IsControl))
            throw new RecordingRejectedException("Invalid bounded recording-derived identifier.", 400);
    }

    private async Task<T> SnapshotAsync<T>(Func<SqliteConnection, SqliteTransaction, RecordingPublicReadBudget, Task<T>> read, CancellationToken ct) =>
        await RecordingStatsStore.RetryableAsync(async () =>
        {
            await using var context = await store.OpenAsync(ct);
            var db = (SqliteConnection)context.Database.GetDbConnection();
            using var budget = new RecordingPublicReadBudget(db, options.Value, ct);
            try
            {
#pragma warning disable CA1849 // A deferred transaction gives one coherent read snapshot without taking a writer lock.
                using var tx = db.BeginTransaction(deferred: true);
#pragma warning restore CA1849
                await using var owned = await context.Database.UseTransactionAsync(tx, ct);
                var result = await read(db, tx, budget);
                budget.Check();
                return result;
            }
            catch (SqliteException ex) when (ex.SqliteErrorCode == 9)
            {
                budget.Check(); // Translates the native progress interrupt to cancellation or explicit 422.
                throw;
            }
        });

    private sealed record Metadata(string? Status, string? RoundId, string? ServerGuid, string? ServerResolution,
        double? Duration, string? Coverage, string? Trust, int? Version, string? ImportedAt, string? Mod, string? ImportMod);
    private sealed record Source(string Id, Metadata Metadata, int EvidenceRows, Instant ImportedAt)
    {
        public bool EndObserved => Metadata.Coverage == "round-end-observed-partial-coverage";
    }
    private sealed record Selection(List<Source> Sources, RecordingPublicCoverage Coverage);

    private static async Task<Selection> SelectAsync(SqliteConnection db, SqliteTransaction tx, string player,
        string? round, RecordingPublicReadBudget budget, CancellationToken ct)
    {
        var ids = new List<string>();
        using (var discover = db.CreateCommand())
        {
            discover.Transaction = tx;
            discover.CommandText = CandidateSql;
            discover.Parameters.AddWithValue("$player", player);
            using var found = await discover.ExecuteReaderAsync(ct);
            while (await found.ReadAsync(ct))
            {
                if (ids.Count >= 10000)
                    throw new RecordingRejectedException("Recording-derived candidate limit exceeded before evidence validation.", 422);
                var size = found.GetInt64(1);
                budget.Consume(1, size);
                if (size > 128) throw Bound();
                ids.Add(found.GetString(0));
            }
        }
        // No receipt or JSON query runs until bounded candidate discovery has completed without overflow.
        var eligible = new List<Source>();
        var candidates = 0;
        var excluded = 0;
        var unavailable = 0;
        foreach (var id in ids)
        {
            budget.Check();
            candidates++;
            Metadata? meta = null;
            using (var receipt = db.CreateCommand())
            {
                receipt.Transaction = tx;
                receipt.CommandText = ReceiptSql;
                receipt.Parameters.AddWithValue("$id", id);
                using var row = await receipt.ExecuteReaderAsync(ct);
                if (await row.ReadAsync(ct))
                {
                    var size = row.GetInt64(0);
                    budget.Consume(1, size);
                    if (size > 2097152) throw Bound();
                    try { meta = JsonSerializer.Deserialize<Metadata>(row.GetString(1)); }
                    catch (JsonException) { /* Bounded unknown receipt metadata is unavailable. */ }
                }
            }
            if (round is not null && meta is not null && meta.RoundId != round) { candidates--; continue; }
            if (meta?.Status is "unmatched" or "ambiguous" || meta?.Status?.StartsWith("quarantined", StringComparison.Ordinal) == true)
            { excluded++; continue; }
            var imported = InstantPattern.ExtendedIso.Parse(meta?.ImportedAt ?? "");
            if (meta is null || meta.Status != "matched-inferred" || string.IsNullOrEmpty(meta.RoundId)
                || meta.RoundId.Length > 200 || string.IsNullOrEmpty(meta.ServerGuid) || meta.ServerGuid.Length > 200
                || meta.ServerResolution is not ("matched-round" or "exact-server-name")
                || meta.Trust != "client-unverified" || meta.Version != 2
                || meta.Mod != meta.ImportMod || meta.Mod is not null && (meta.Mod.Length is 0 or > 64 || RecordingText.Id(meta.Mod) != meta.Mod)
                || meta.Coverage is not ("round-end-observed-partial-coverage" or "closed-file-partial-round" or "partial-file-partial-round")
                || meta.Duration is not (>= 0 and <= 86400) || !imported.Success)
            { unavailable++; continue; }
            var evidenceRows = await ValidateAsync(db, tx, id, player, meta, budget, ct);
            if (evidenceRows <= 0) { unavailable++; continue; }
            eligible.Add(new(id, meta, evidenceRows, imported.Value));
        }
        var sources = eligible.GroupBy(s => s.Metadata.RoundId, StringComparer.Ordinal)
            .Select(g => g.OrderByDescending(s => s.Metadata.Duration).ThenByDescending(s => s.EndObserved)
                .ThenByDescending(s => s.EvidenceRows).ThenBy(s => s.ImportedAt).ThenBy(s => s.Id, StringComparer.Ordinal).First())
            .OrderBy(s => s.Metadata.RoundId, StringComparer.Ordinal).ToList();
        if (sources.Count > 1000) throw Bound();
        return new(sources, new(candidates, excluded, unavailable, sources.Count, eligible.Count - sources.Count));
    }

    private static async Task<int> ValidateAsync(SqliteConnection db, SqliteTransaction tx, string id, string player,
        Metadata meta, RecordingPublicReadBudget budget, CancellationToken ct)
    {
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = ValidationSql;
        cmd.Parameters.AddWithValue("$id", id); cmd.Parameters.AddWithValue("$player", player);
        cmd.Parameters.AddWithValue("$round", meta.RoundId!); cmd.Parameters.AddWithValue("$server", meta.ServerGuid!);
        cmd.Parameters.AddWithValue("$mod", (object?)meta.Mod ?? DBNull.Value);
        var relevant = 0;
        using var rows = await cmd.ExecuteReaderAsync(ct);
        while (await rows.ReadAsync(ct))
        {
            var size = rows.GetInt64(0);
            budget.Consume(1, size);
            if (size > 32768) throw Bound();
            if (rows.GetInt64(1) != 1) return -1;
            relevant = checked(relevant + rows.GetInt32(2));
        }
        return relevant;
    }

    private static string? Text(SqliteDataReader rows, int ordinal) => rows.IsDBNull(ordinal) ? null : rows.GetString(ordinal);
    private static long? Pid(SqliteDataReader rows, int ordinal) => rows.GetValue(ordinal) is long id && id is >= 0 and <= 255 ? id : null;
    private static RecordingRejectedException Bound() => new("Recording-derived query exceeds its resource bound; totals are not truncated.", 422);

    private static async Task<Reduction> ReduceAsync(SqliteConnection db, SqliteTransaction tx, Source source,
        string player, RecordingPublicReadBudget budget, CancellationToken ct)
    {
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = EventSql;
        cmd.Parameters.AddWithValue("$id", source.Id);
        cmd.Parameters.AddWithValue("$player", player);
        var result = new Reduction(source.Metadata.Mod);
        var eventRows = 0;
        using var rows = await cmd.ExecuteReaderAsync(ct);
        while (await rows.ReadAsync(ct))
        {
            if (++eventRows > 50000) throw Bound();
            budget.Consume(1, rows.GetInt64(9));
            var type = rows.GetString(1);
            var actor = Text(rows, 3);
            var victim = Text(rows, 4);
            var actorPid = Pid(rows, 6);
            var victimPid = Pid(rows, 7);
            if (actor == player && actorPid is { } pid) result.Observe(Text(rows, 5), pid, rows.GetInt64(8));
            if (victim == player && victimPid is { } victimIdentity) result.Victims.Add(victimIdentity);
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
        await ReadFinalsAsync(db, tx, source, player, result, budget, ct);
        result.ValidateIdentityCoverage();
        return result;
    }

    private sealed record TallyIdentity(int? Pid, int? Generation, string? Evidence);
    private sealed record TallyEvidence(int? Fired, int? Hit, int? DestroyedVehicles, bool? Conflicting,
        string? Scope, string? Provenance, int? RoundSegment, Dictionary<string, int>? ConflictingCounts);
    private readonly record struct TallyKey(int Pid, int Generation, string? Weapon);

    private static async Task ReadFinalsAsync(SqliteConnection db, SqliteTransaction tx, Source source,
        string player, Reduction result, RecordingPublicReadBudget budget, CancellationToken ct)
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
            budget.Consume(1, rows.GetInt64(2));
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
            result.Observe(weapon, identity.Pid.Value, identity.Generation.Value);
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

    private readonly record struct WeaponKey(string? Mod, string? Value);
    private sealed class Combat
    {
        public RecordingPublicFinalAccumulator Final { get; } = new();
        public HashSet<(long Pid, long Generation)> Scopes { get; } = [];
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
    private sealed class Reduction(string? mod = null)
    {
        private readonly Dictionary<WeaponKey, Combat> weapons = [];
        private readonly HashSet<(long Pid, long Generation)> participants = [];
        public HashSet<long> Victims { get; } = [];
        public List<RecordingPublicEvent> Events { get; } = [];
        public void Observe(string? weapon, long pid, long generation)
        {
            participants.Add((pid, generation));
            For(weapon).Scopes.Add((pid, generation));
        }
        public void ValidateIdentityCoverage()
        {
            // A victim carries no generation in the retained format. Never choose among multiple possible identities.
            if (participants.Count > 1 || Victims.Any(pid => !participants.Any(p => p.Pid == pid)))
                foreach (var combat in weapons.Values) combat.Final.InvalidateIdentity();
        }
        public Combat For(string? weapon) => For(new WeaponKey(mod, weapon));
        private Combat For(WeaponKey key)
        {
            if (!weapons.TryGetValue(key, out var result))
            {
                if (weapons.Count >= 256) throw Bound();
                result = new(); weapons.Add(key, result);
            }
            return result;
        }
        public void Add(Reduction other)
        {
            foreach (var (key, value) in other.weapons) For(key).Add(value);
        }
        public RecordingPublicMetrics Metrics()
        {
            var total = new Combat();
            foreach (var combat in weapons.Values) total.Add(combat);
            return total.Metrics();
        }
        public RecordingPublicWeapon[] Weapons() => weapons.OrderBy(w => w.Key.Mod, StringComparer.Ordinal)
            .ThenBy(w => w.Key.Value, StringComparer.Ordinal)
            .Select(w => new RecordingPublicWeapon(w.Key.Value, w.Value.Metrics(), Mod: w.Key.Mod)).ToArray();
    }
}
