using System.Runtime.ExceptionServices;
using System.Text.Json;
using api.Recordings;
using api.RecordingStats.Models;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using NodaTime;
using NodaTime.Serialization.SystemTextJson;

namespace api.RecordingStats;

/// <summary>A separate, private EF observations database; never participates in master aggregates.</summary>
public sealed class RecordingStatsStore(IOptions<RecordingStatsOptions> options)
{
    private static readonly SemaphoreSlim Gate = new(1, 1);
    private static readonly JsonSerializerOptions Json = new JsonSerializerOptions().ConfigureForNodaTime(DateTimeZoneProviders.Tzdb);
    public bool Enabled => !string.IsNullOrWhiteSpace(options.Value.Path);
    internal string DatabasePath => Enabled ? Path.GetFullPath(options.Value.Path)
        : throw new RecordingRejectedException("Recording stats storage is not configured.", 503);

    internal static async Task<T> RetryableAsync<T>(Func<Task<T>> operation)
    {
        try { return await operation(); }
        catch (Exception ex) when (ProviderError(ex) is not null)
        {
            var sqlite = ProviderError(ex)!;
            if (sqlite.SqliteErrorCode is 5 or 6)
                throw new RecordingRejectedException("Recording stats storage is busy. Retry later.", 429);
            if (sqlite.SqliteErrorCode == 13)
                throw new RecordingRejectedException("Recording stats storage is full.", 507);
            // Preserve the established provider failure contract, including trigger/rollback tests.
            ExceptionDispatchInfo.Capture(sqlite).Throw();
            throw;
        }
    }

    private static SqliteException? ProviderError(Exception ex) => ex switch
    {
        SqliteException sqlite => sqlite,
        DbUpdateException { InnerException: SqliteException sqlite } => sqlite,
        _ => null
    };

    internal async Task<RecordingStatsDbContext> OpenAsync(CancellationToken ct)
    {
        var path = DatabasePath;
        RecordingStatsTargetGuard.CheckFilePath(path);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
#pragma warning disable CA2000 // Ownership transfers only after successful initialization; finally disposes failures.
        RecordingStatsDbContext? context = new(new DbContextOptionsBuilder<RecordingStatsDbContext>()
            .UseSqlite(new SqliteConnectionStringBuilder
            {
                DataSource = path, Pooling = false, DefaultTimeout = 2, Cache = SqliteCacheMode.Private
            }.ToString()).Options);
#pragma warning restore CA2000
        try
        {
            // The context's target interceptor rejects primary/foreign/legacy files before any tuning or DDL.
            await context.Database.OpenConnectionAsync(ct);
            var connection = (SqliteConnection)context.Database.GetDbConnection();
            using var cmd = connection.CreateCommand();
            cmd.CommandText = "PRAGMA page_size";
            var pageSize = (long)(await cmd.ExecuteScalarAsync(ct))!;
            var pages = Math.Clamp(options.Value.MaxDatabaseBytes, 1024 * 1024, 512L * 1024 * 1024) / pageSize;
#pragma warning disable CA2100 // Clamped numeric server setting, never request text.
            cmd.CommandText = $"PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA max_page_count={pages};";
#pragma warning restore CA2100
            await cmd.ExecuteNonQueryAsync(ct);
            // Migrate owns all schema/history. Avoid EF's writer migration lock on steady-state reads.
            if ((await context.Database.GetPendingMigrationsAsync(ct)).Any())
            {
                // EF's logical migration lock retries beyond SQLite's native busy timeout; bound HTTP initialization too.
                using var migrationDeadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
                migrationDeadline.CancelAfter(TimeSpan.FromSeconds(2));
                try { await context.Database.MigrateAsync(migrationDeadline.Token); }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested && migrationDeadline.IsCancellationRequested)
                {
                    throw new RecordingRejectedException("Recording stats storage is busy. Retry later.", 429);
                }
            }
            var result = context;
            context = null;
            return result;
        }
        finally { if (context is not null) await context.DisposeAsync(); }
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
            await using var context = await OpenAsync(ct);
            var connection = (SqliteConnection)context.Database.GetDbConnection();
            // SQLite's RESERVED lock, not Gate, serializes tombstone/duplicate/quota admission across processes.
#pragma warning disable CA1849 // Sqlite has no async non-deferred overload.
            using var transaction = connection.BeginTransaction(deferred: false);
#pragma warning restore CA1849
            await using var owned = await context.Database.UseTransactionAsync(transaction, ct);
            await RejectDeletedAsync(context, userId, ct);
            var existing = await context.Imports.SingleOrDefaultAsync(x => x.UserId == userId && x.Hash == parsed.ContentHash, ct);
            var replacing = replace && existing is not null ? JsonSerializer.Deserialize<RecordingStatsReceipt>(existing.Receipt, Json)! : null;
            if (!replace && existing is not null)
            {
                var prior = JsonSerializer.Deserialize<RecordingStatsReceipt>(existing.Receipt, Json)!;
                if (parsed.ConflictingServerNames)
                {
                    prior = prior with { RoundMatch = RecordingStatsRoundMatch.ServerNameConflict };
                    existing.Receipt = JsonSerializer.Serialize(prior, Json);
                    await context.Observations.Where(x => x.ImportId == prior.Id)
                        .ExecuteUpdateAsync(s => s.SetProperty(x => x.ServerGuid, (string?)null).SetProperty(x => x.RoundId, (string?)null), ct);
                    await context.SaveChangesAsync(ct);
                    await transaction.CommitAsync(ct);
                    return prior with { Duplicate = true };
                }
                if (prior.RoundMatch.ServerGuid is null && match.ServerGuid is not null
                    && match.ServerResolution is "exact-server-name" or "matched-round"
                    && string.Equals(prior.ServerName, parsed.ServerName, StringComparison.Ordinal)
                    && (prior.RoundMatch.RoundId is null || prior.RoundMatch.RoundId == match.RoundId))
                {
                    prior = prior with { RoundMatch = prior.RoundMatch with { ServerGuid = match.ServerGuid, ServerResolution = match.ServerResolution } };
                    existing.Receipt = JsonSerializer.Serialize(prior, Json);
                    await context.Observations.Where(x => x.ImportId == prior.Id && x.ServerGuid == null)
                        .ExecuteUpdateAsync(s => s.SetProperty(x => x.ServerGuid, match.ServerGuid), ct);
                    await context.SaveChangesAsync(ct);
                    await transaction.CommitAsync(ct);
                }
                return prior with { Duplicate = true };
            }
            var count = await context.Imports.LongCountAsync(x => x.UserId == userId, ct);
            if (replacing is null && count >= Math.Clamp(options.Value.MaxImportsPerAccount, 1, 1000))
                throw new RecordingRejectedException("Private recording stats account limit reached.", 507);
            var rows = await context.Observations.LongCountAsync(ct);
            var oldRows = replacing is null ? 0 : await context.Observations.LongCountAsync(x => x.ImportId == replacing.Id, ct);
            if (rows - oldRows + parsed.Observations.Count > Math.Clamp(options.Value.MaxTotalObservations, 1, 1_000_000))
                throw new RecordingRejectedException("Recording stats lifetime observation limit reached.", 507);
            var receipt = new RecordingStatsReceipt(replacing?.Id ?? Guid.NewGuid().ToString("N"), false, now, parsed.ContentHash,
                parsed.Level, parsed.ServerName, parsed.DurationSeconds, parsed.Coverage, parsed.Trust, match,
                parsed.Observations.GroupBy(o => o.Kind).ToDictionary(g => g.Key, g => g.Count()),
                parsed.MultipleRounds ? [] : parsed.Observations.Where(o => o.Kind == "kill")
                    .GroupBy(o => (o.PlayerName, o.Weapon)).Select(g => new RecordedWeaponKills(g.Key.PlayerName, g.Key.Weapon, g.Count())).ToArray(),
                parsed.FinalWeaponTallies, parsed.AccuracyUnavailableReason, RetentionVersion: 2, Mod: parsed.Mod);
            if (existing is not null)
            {
                await context.Observations.Where(x => x.ImportId == existing.Id).ExecuteDeleteAsync(ct);
                existing.Receipt = JsonSerializer.Serialize(receipt, Json);
                existing.Mod = parsed.Mod;
            }
            else context.Imports.Add(new() { Id = receipt.Id, UserId = userId, Hash = parsed.ContentHash, Receipt = JsonSerializer.Serialize(receipt, Json), Mod = parsed.Mod });
            await context.SaveChangesAsync(ct);
            context.ChangeTracker.Clear();
            // Bounded tracking, still one atomic import/replacement transaction for up to 100,000 observations.
            foreach (var batch in parsed.Observations.Chunk(256))
            {
                ct.ThrowIfCancellationRequested();
                foreach (var row in batch)
                {
                    var scalars = RecordingObservationScalars.From(row);
                    context.Observations.Add(new()
                    {
                        ImportId = receipt.Id, Sequence = row.Sequence, Json = JsonSerializer.Serialize(row with { Mod = parsed.Mod }, Json), Mod = parsed.Mod,
                        PlayerName = scalars.PlayerName, VictimName = scalars.VictimName, Weapon = scalars.Weapon,
                        Type = scalars.Type, TimeSeconds = scalars.TimeSeconds, ServerGuid = match.ServerGuid,
                        RoundId = match.Status == "matched-inferred" ? match.RoundId : null
                    });
                }
                await context.SaveChangesAsync(ct);
                context.ChangeTracker.Clear();
            }
            await transaction.CommitAsync(ct);
            return receipt with { Duplicate = replacing is not null };
        }
        finally { Gate.Release(); }
    }

    /// <summary>Deletes only this side file's uploader data and atomically retains a durable tombstone.</summary>
    public Task<int> DeleteUploaderAsync(int userId, CancellationToken ct) => RetryableAsync(async () =>
    {
        if (!Enabled || userId <= 0) return 0;
        await Gate.WaitAsync(ct);
        try
        {
            await using var context = await OpenAsync(ct);
            var connection = (SqliteConnection)context.Database.GetDbConnection();
#pragma warning disable CA1849 // Serialize erasure with independent writers, before inspecting tombstones or imports.
            using var transaction = connection.BeginTransaction(deferred: false);
#pragma warning restore CA1849
            await using var owned = await context.Database.UseTransactionAsync(transaction, ct);
            var imports = context.Imports.Where(x => x.UserId == userId);
            await context.Observations.Where(o => imports.Select(i => i.Id).Contains(o.ImportId)).ExecuteDeleteAsync(ct);
            var count = await imports.ExecuteDeleteAsync(ct);
            // Deletion frees pages before tombstone allocation; FULL or a failed tombstone rolls everything back.
            if (!await context.DeletedUploaders.AnyAsync(x => x.UserId == userId, ct))
            {
                context.DeletedUploaders.Add(new() { UserId = userId });
                await context.SaveChangesAsync(ct);
            }
            await transaction.CommitAsync(ct);
            return count;
        }
        finally { Gate.Release(); }
    });

    private static async Task RejectDeletedAsync(RecordingStatsDbContext context, int userId, CancellationToken ct)
    {
        if (await context.DeletedUploaders.AnyAsync(x => x.UserId == userId, ct))
            throw new RecordingRejectedException("This account's recording stats have been erased.", 410);
    }

    internal Task<RecordingStatsReceipt?> FindByHashAsync(int userId, string hash, CancellationToken ct) => RetryableAsync(async () =>
    {
        await using var context = await OpenAsync(ct);
        await RejectDeletedAsync(context, userId, ct);
        var json = await context.Imports.Where(x => x.UserId == userId && x.Hash == hash).Select(x => x.Receipt).SingleOrDefaultAsync(ct);
        return json is null ? null : JsonSerializer.Deserialize<RecordingStatsReceipt>(json, Json);
    });

    public Task<RecordingStatsReceipt?> GetAsync(string id, int userId, CancellationToken ct) => RetryableAsync(async () =>
    {
        await using var context = await OpenAsync(ct);
        var json = await context.Imports.Where(x => x.Id == id && x.UserId == userId).Select(x => x.Receipt).SingleOrDefaultAsync(ct);
        return json is null ? null : JsonSerializer.Deserialize<RecordingStatsReceipt>(json, Json);
    });

    public Task<IReadOnlyList<RecordingStatsReceipt>> ListAsync(int userId, int take, CancellationToken ct) => RetryableAsync<IReadOnlyList<RecordingStatsReceipt>>(async () =>
    {
        await using var context = await OpenAsync(ct);
        // Keep the bounded JSON projection and rowid ordering: do not materialize large tally receipts just to discard them.
        using var cmd = context.Database.GetDbConnection().CreateCommand();
        cmd.CommandText = "SELECT json_set(Receipt,'$.WeaponKills',json('[]'),'$.FinalWeaponTallies',json('[]')) FROM Imports WHERE UserId=$user ORDER BY rowid DESC LIMIT $take";
        cmd.Parameters.Add(new SqliteParameter("$user", userId));
        cmd.Parameters.Add(new SqliteParameter("$take", Math.Clamp(take, 1, 50)));
        using var rows = await cmd.ExecuteReaderAsync(ct);
        var result = new List<RecordingStatsReceipt>();
        while (await rows.ReadAsync(ct)) result.Add(JsonSerializer.Deserialize<RecordingStatsReceipt>(rows.GetString(0), Json)!);
        return result;
    });

    public Task<IReadOnlyList<RecordingObservation>> ObservationsAsync(string id, int userId, int after, int take, CancellationToken ct) => RetryableAsync<IReadOnlyList<RecordingObservation>>(async () =>
    {
        await using var context = await OpenAsync(ct);
        var json = await (from observation in context.Observations
                          join import in context.Imports on observation.ImportId equals import.Id
                          where import.Id == id && import.UserId == userId && observation.Sequence > Math.Max(-1, after)
                          orderby observation.Sequence
                          select observation.Json).Take(Math.Clamp(take, 1, 500)).ToArrayAsync(ct);
        return json.Select(row => JsonSerializer.Deserialize<RecordingObservation>(row, Json)!).ToArray();
    });
}
