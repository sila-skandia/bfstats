using System.Text.Json;
using api.Recordings;
using api.RecordingStats.Models;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Options;
using NodaTime;
using NodaTime.Serialization.SystemTextJson;

namespace api.RecordingStats;

/// <summary>A separate, private observations database; never participates in master aggregates.</summary>
public sealed class RecordingStatsStore(IOptions<RecordingStatsOptions> options)
{
    private static readonly SemaphoreSlim Gate = new(1, 1);
    private static readonly JsonSerializerOptions Json = new JsonSerializerOptions().ConfigureForNodaTime(DateTimeZoneProviders.Tzdb);
    public bool Enabled => !string.IsNullOrWhiteSpace(options.Value.Path);
    internal string DatabasePath => Enabled ? System.IO.Path.GetFullPath(options.Value.Path)
        : throw new RecordingRejectedException("Recording stats storage is not configured.", 503);

    internal static async Task<T> RetryableAsync<T>(Func<Task<T>> operation)
    {
        try { return await operation(); }
        catch (SqliteException ex) when (ex.SqliteErrorCode is 5 or 6)
        {
            // DefaultTimeout bounds SQLite's native retry loop. No additional retry loop here.
            throw new RecordingRejectedException("Recording stats storage is busy. Retry later.", 429);
        }
        catch (SqliteException ex) when (ex.SqliteErrorCode is 13)
        {
            throw new RecordingRejectedException("Recording stats storage is full.", 507);
        }
    }

    internal async Task<SqliteConnection> OpenAsync(CancellationToken ct, bool upgrade = true, int? userId = null)
    {
        var path = DatabasePath;
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path)!);
#pragma warning disable CA2000 // Ownership transfers on return; finally disposes every initialization failure (covered by migration rollback tests).
        SqliteConnection? connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path, Pooling = false, DefaultTimeout = 2, Cache = SqliteCacheMode.Private
        }.ToString());
#pragma warning restore CA2000
        try
        {
            await connection.OpenAsync(ct);
            using var cmd = connection.CreateCommand();
            // Small per-connection budget, no mmap/shared cache; no primary DB interceptor.
            cmd.CommandText = "PRAGMA page_size";
            var pageSize = (long)(await cmd.ExecuteScalarAsync(ct))!;
            var pages = Math.Clamp(options.Value.MaxDatabaseBytes, 1024 * 1024, 512L * 1024 * 1024) / pageSize;
            // pages is a clamped numeric server setting, never request text.
#pragma warning disable CA2100
            cmd.CommandText = $"PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA max_page_count={pages};";
            await cmd.ExecuteNonQueryAsync(ct);
#pragma warning restore CA2100
            if (upgrade) await RecordingStatsSchema.EnsureAsync(connection, ct, userId);
            var result = connection;
            connection = null; // Ownership transfers to the caller only after initialization succeeds.
            return result;
        }
        finally { if (connection is not null) await connection.DisposeAsync(); }
    }

    public Task<RecordingStatsReceipt> SaveAsync(ParsedRecordingStats parsed, int userId,
        RecordingStatsRoundMatch match, Instant now, CancellationToken ct) =>
        RetryableAsync(() => SaveCoreAsync(parsed, userId, match, now, ct));

    internal Task<RecordingStatsReceipt> SaveStoredAsync(ParsedRecordingStats parsed, int userId,
        RecordingStatsRoundMatch match, Instant now, bool replace, CancellationToken ct) =>
        RetryableAsync(() => SaveCoreAsync(parsed, userId, match, now, ct, replace));

    private async Task<RecordingStatsReceipt> SaveCoreAsync(ParsedRecordingStats parsed, int userId,
        RecordingStatsRoundMatch match, Instant now, CancellationToken ct, bool replace = false)
    {
        if (userId <= 0) throw new RecordingRejectedException("Not signed in.", 401);
        if (!await Gate.WaitAsync(0, ct)) throw new RecordingRejectedException("Recording stats storage is busy. Retry later.", 429);
        try
        {
            if (parsed.ConflictingServerNames) match = RecordingStatsRoundMatch.ServerNameConflict;
            await using var db = await OpenAsync(ct, userId: userId);
            // Cross-process correctness comes from SQLite's RESERVED writer lock, not Gate.
            // Acquire it before any tombstone, duplicate or quota read; deferred transactions
            // would let independent instances both admit the last available quota slot.
#pragma warning disable CA1849 // Microsoft.Data.Sqlite has no async non-deferred overload.
            using var transaction = db.BeginTransaction(deferred: false);
#pragma warning restore CA1849
            using var lookup = db.CreateCommand();
            lookup.Transaction = transaction;
            lookup.Parameters.AddWithValue("$user", userId);
            lookup.CommandText = "SELECT 1 FROM DeletedUploaders WHERE UserId=$user";
            if (await lookup.ExecuteScalarAsync(ct) is not null)
                throw new RecordingRejectedException("This account's recording stats have been erased.", 410);
            lookup.CommandText = "SELECT Receipt FROM Imports WHERE UserId=$user AND Hash=$hash";
            lookup.Parameters.AddWithValue("$hash", parsed.ContentHash);
            var existingReceipt = await lookup.ExecuteScalarAsync(ct) as string;
            var replacing = replace && existingReceipt is not null ? JsonSerializer.Deserialize<RecordingStatsReceipt>(existingReceipt, Json)! : null;
            if (!replace && existingReceipt is not null)
            {
                var prior = JsonSerializer.Deserialize<RecordingStatsReceipt>(existingReceipt, Json)!;
                if (parsed.ConflictingServerNames)
                {
                    // Correct a prior last-name-only association on this exact recording, without changing its events.
                    prior = prior with { RoundMatch = RecordingStatsRoundMatch.ServerNameConflict };
                    using var clear = db.CreateCommand();
                    clear.Transaction = transaction;
                    clear.CommandText = "UPDATE Imports SET Receipt=$receipt WHERE Id=$id; UPDATE Observations SET ServerGuid=NULL,RoundId=NULL WHERE ImportId=$id";
                    clear.Parameters.AddWithValue("$receipt", JsonSerializer.Serialize(prior, Json));
                    clear.Parameters.AddWithValue("$id", prior.Id);
                    await clear.ExecuteNonQueryAsync(ct);
                    await transaction.CommitAsync(ct);
                    return prior with { Duplicate = true };
                }
                // Reimport may fill absent canonical identity, never rewrite a previously resolved identity
                // or bind an old canonical round to a different current match. Retention stays unchanged.
                if (prior.RoundMatch.ServerGuid is null && match.ServerGuid is not null
                    && match.ServerResolution is "exact-server-name" or "matched-round"
                    && string.Equals(prior.ServerName, parsed.ServerName, StringComparison.Ordinal)
                    && (prior.RoundMatch.RoundId is null || prior.RoundMatch.RoundId == match.RoundId))
                {
                    prior = prior with { RoundMatch = prior.RoundMatch with
                        { ServerGuid = match.ServerGuid, ServerResolution = match.ServerResolution } };
                    using var enrich = db.CreateCommand();
                    enrich.Transaction = transaction;
                    enrich.CommandText = "UPDATE Imports SET Receipt=$receipt WHERE Id=$id; UPDATE Observations SET ServerGuid=$server WHERE ImportId=$id AND ServerGuid IS NULL";
                    enrich.Parameters.AddWithValue("$receipt", JsonSerializer.Serialize(prior, Json));
                    enrich.Parameters.AddWithValue("$id", prior.Id);
                    enrich.Parameters.AddWithValue("$server", match.ServerGuid);
                    await enrich.ExecuteNonQueryAsync(ct);
                    await transaction.CommitAsync(ct);
                }
                return prior with { Duplicate = true };
            }
            lookup.CommandText = "SELECT COUNT(*) FROM Imports WHERE UserId=$user";
            var count = (long)(await lookup.ExecuteScalarAsync(ct))!;
            if (replacing is null && count >= Math.Clamp(options.Value.MaxImportsPerAccount, 1, 1000))
                throw new RecordingRejectedException("Private recording stats account limit reached.", 507);
            lookup.CommandText = "SELECT COUNT(*) FROM Observations";
            var rows = (long)(await lookup.ExecuteScalarAsync(ct))!;
            long oldRows = 0;
            if (replacing is not null)
            {
                lookup.CommandText = "SELECT COUNT(*) FROM Observations WHERE ImportId=$id";
                lookup.Parameters.AddWithValue("$id", replacing.Id);
                oldRows = (long)(await lookup.ExecuteScalarAsync(ct))!;
            }
            if (rows - oldRows + parsed.Observations.Count > Math.Clamp(options.Value.MaxTotalObservations, 1, 1_000_000))
                throw new RecordingRejectedException("Recording stats lifetime observation limit reached.", 507);
            var receipt = new RecordingStatsReceipt(replacing?.Id ?? Guid.NewGuid().ToString("N"), false, now, parsed.ContentHash,
                parsed.Level, parsed.ServerName, parsed.DurationSeconds, parsed.Coverage, parsed.Trust, match,
                parsed.Observations.GroupBy(o => o.Kind).ToDictionary(g => g.Key, g => g.Count()),
                parsed.MultipleRounds ? [] : parsed.Observations.Where(o => o.Kind == "kill")
                    .GroupBy(o => (o.PlayerName, o.Weapon)).Select(g => new RecordedWeaponKills(g.Key.PlayerName, g.Key.Weapon, g.Count())).ToArray(),
                parsed.FinalWeaponTallies, parsed.AccuracyUnavailableReason, RetentionVersion: 2);
            using var insert = db.CreateCommand();
            insert.Transaction = transaction;
            insert.CommandText = "INSERT INTO Imports(Id,UserId,Hash,Receipt) SELECT $id,$user,$hash,$receipt WHERE NOT EXISTS(SELECT 1 FROM DeletedUploaders WHERE UserId=$user)";
            insert.Parameters.AddWithValue("$id", receipt.Id);
            insert.Parameters.AddWithValue("$user", userId);
            insert.Parameters.AddWithValue("$hash", parsed.ContentHash);
            insert.Parameters.AddWithValue("$receipt", JsonSerializer.Serialize(receipt, Json));
            if (replacing is not null)
            {
                // Delete and rebuild only this owner/hash source under the same writer transaction.
                // Parse/match completed before entry; any error/cancellation rolls all old data back.
                insert.CommandText = "DELETE FROM Observations WHERE ImportId=$id";
                await insert.ExecuteNonQueryAsync(ct);
                insert.CommandText = "UPDATE Imports SET Receipt=$receipt WHERE Id=$id AND UserId=$user AND Hash=$hash";
            }
            if (await insert.ExecuteNonQueryAsync(ct) != 1)
                throw new RecordingRejectedException("This account's recording stats have been erased.", 410);
            insert.Parameters.Clear();
            insert.CommandText = """
                INSERT INTO Observations(ImportId,Sequence,Json,PlayerName,VictimName,Weapon,Type,ServerGuid,RoundId,TimeSeconds)
                VALUES($id,$sequence,$json,$player,$victim,$weapon,$type,$server,$round,$time)
                """;
            insert.Parameters.AddWithValue("$id", receipt.Id);
            insert.Parameters.AddWithValue("$server", (object?)match.ServerGuid ?? DBNull.Value);
            insert.Parameters.AddWithValue("$round", match.Status == "matched-inferred" ? (object?)match.RoundId ?? DBNull.Value : DBNull.Value);
            RecordingObservationScalars.AddParameters(insert.Parameters);
            var sequence = insert.Parameters.Add("$sequence", SqliteType.Integer);
            var json = insert.Parameters.Add("$json", SqliteType.Text);
            foreach (var row in parsed.Observations)
            {
                ct.ThrowIfCancellationRequested();
                sequence.Value = row.Sequence;
                json.Value = JsonSerializer.Serialize(row, Json);
                RecordingObservationScalars.From(row).Bind(insert.Parameters);
                await insert.ExecuteNonQueryAsync(ct);
            }
            await transaction.CommitAsync(ct);
            // Internal replace callers use Duplicate to distinguish replacement from a new source.
            // The persisted receipt remains a normal non-duplicate receipt.
            return receipt with { Duplicate = replacing is not null };
        }
        finally { Gate.Release(); }
    }

    /// <summary>Account-erasure hook. No cross-database FK; the account service calls this before deleting its user.</summary>
    public Task<int> DeleteUploaderAsync(int userId, CancellationToken ct) =>
        RetryableAsync(() => DeleteUploaderCoreAsync(userId, ct));

    private async Task<int> DeleteUploaderCoreAsync(int userId, CancellationToken ct)
    {
        if (!Enabled || userId <= 0) return 0;
        await Gate.WaitAsync(ct);
        try
        {
            // Erasure must not depend on an expanding schema/index/JSON migration fitting the quota.
            await using var db = await OpenAsync(ct, upgrade: false);
#pragma warning disable CA1849 // Serialize erasure with independent writers before inspecting legacy tables.
            using var tx = db.BeginTransaction(deferred: false);
#pragma warning restore CA1849
            using var cmd = db.CreateCommand();
            cmd.Transaction = tx;
            cmd.Parameters.AddWithValue("$user", userId);
            var count = 0;
            cmd.CommandText = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='Imports'";
            if (await cmd.ExecuteScalarAsync(ct) is not null)
            {
                cmd.CommandText = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='Observations'";
                if (await cmd.ExecuteScalarAsync(ct) is not null)
                {
                    cmd.CommandText = "DELETE FROM Observations WHERE ImportId IN (SELECT Id FROM Imports WHERE UserId=$user)";
                    await cmd.ExecuteNonQueryAsync(ct);
                }
                cmd.CommandText = "DELETE FROM Imports WHERE UserId=$user";
                count = await cmd.ExecuteNonQueryAsync(ct);
            }
            // Reuse freed pages before allocating a missing tombstone table or its next page.
            // All deletes + the durable tombstone commit atomically; failed tombstones restore private rows.
            cmd.CommandText = "CREATE TABLE IF NOT EXISTS DeletedUploaders(UserId INTEGER PRIMARY KEY); INSERT OR IGNORE INTO DeletedUploaders(UserId) VALUES($user)";
            await cmd.ExecuteNonQueryAsync(ct);
            await tx.CommitAsync(ct);
            return count;
        }
        finally { Gate.Release(); }
    }

    /// <summary>Manual backfill's bounded owner/hash lookup; erasure wins even over a duplicate.</summary>
    internal Task<RecordingStatsReceipt?> FindByHashAsync(int userId, string hash, CancellationToken ct) => RetryableAsync(async () =>
    {
        await using var db = await OpenAsync(ct);
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT 1 FROM DeletedUploaders WHERE UserId=$user";
        cmd.Parameters.AddWithValue("$user", userId);
        if (await cmd.ExecuteScalarAsync(ct) is not null)
            throw new RecordingRejectedException("This account's recording stats have been erased.", 410);
        cmd.CommandText = "SELECT Receipt FROM Imports WHERE UserId=$user AND Hash=$hash";
        cmd.Parameters.AddWithValue("$hash", hash);
        return await cmd.ExecuteScalarAsync(ct) is string json ? JsonSerializer.Deserialize<RecordingStatsReceipt>(json, Json) : null;
    });

    public Task<RecordingStatsReceipt?> GetAsync(string id, int userId, CancellationToken ct) =>
        RetryableAsync(() => GetCoreAsync(id, userId, ct));

    private async Task<RecordingStatsReceipt?> GetCoreAsync(string id, int userId, CancellationToken ct)
    {
        await using var db = await OpenAsync(ct);
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT Receipt FROM Imports WHERE Id=$id AND UserId=$user";
        cmd.Parameters.AddWithValue("$id", id);
        cmd.Parameters.AddWithValue("$user", userId);
        return await cmd.ExecuteScalarAsync(ct) is string json ? JsonSerializer.Deserialize<RecordingStatsReceipt>(json, Json) : null;
    }

    public Task<IReadOnlyList<RecordingStatsReceipt>> ListAsync(int userId, int take, CancellationToken ct) =>
        RetryableAsync(() => ListCoreAsync(userId, take, ct));

    private async Task<IReadOnlyList<RecordingStatsReceipt>> ListCoreAsync(int userId, int take, CancellationToken ct)
    {
        await using var db = await OpenAsync(ct);
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT json_set(Receipt,'$.WeaponKills',json('[]'),'$.FinalWeaponTallies',json('[]')) FROM Imports WHERE UserId=$user ORDER BY rowid DESC LIMIT $take";
        cmd.Parameters.AddWithValue("$user", userId);
        cmd.Parameters.AddWithValue("$take", Math.Clamp(take, 1, 50));
        using var rows = await cmd.ExecuteReaderAsync(ct);
        var result = new List<RecordingStatsReceipt>();
        while (await rows.ReadAsync(ct)) result.Add(JsonSerializer.Deserialize<RecordingStatsReceipt>(rows.GetString(0), Json)!);
        return result;
    }

    public Task<IReadOnlyList<RecordingObservation>> ObservationsAsync(string id, int userId, int after, int take, CancellationToken ct) =>
        RetryableAsync(() => ObservationsCoreAsync(id, userId, after, take, ct));

    private async Task<IReadOnlyList<RecordingObservation>> ObservationsCoreAsync(string id, int userId, int after, int take, CancellationToken ct)
    {
        await using var db = await OpenAsync(ct);
        using var cmd = db.CreateCommand();
        cmd.CommandText = """
            SELECT o.Json FROM Observations o JOIN Imports i ON i.Id=o.ImportId
            WHERE i.Id=$id AND i.UserId=$user AND o.Sequence>$after ORDER BY o.Sequence LIMIT $take
            """;
        cmd.Parameters.AddWithValue("$id", id);
        cmd.Parameters.AddWithValue("$user", userId);
        cmd.Parameters.AddWithValue("$after", Math.Max(-1, after));
        cmd.Parameters.AddWithValue("$take", Math.Clamp(take, 1, 500));
        using var rows = await cmd.ExecuteReaderAsync(ct);
        var result = new List<RecordingObservation>();
        while (await rows.ReadAsync(ct)) result.Add(JsonSerializer.Deserialize<RecordingObservation>(rows.GetString(0), Json)!);
        return result;
    }
}
