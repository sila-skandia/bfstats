using System.Diagnostics;
using System.Runtime.ExceptionServices;
using System.Text.Json;
using api.Recordings;
using api.RecordingStats.Models;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using NodaTime;
using NodaTime.Serialization.SystemTextJson;

namespace api.RecordingStats;

/// <summary>A separate, private EF observations database; never participates in master aggregates.</summary>
public sealed class RecordingStatsStore(IOptions<RecordingStatsOptions> options)
{
    private readonly IClock? mutationClock;
    private readonly ILogger<RecordingStatsStore> logger = NullLogger<RecordingStatsStore>.Instance;

    public RecordingStatsStore(IOptions<RecordingStatsOptions> options, IClock clock, ILogger<RecordingStatsStore> logger) : this(options)
    {
        mutationClock = clock;
        this.logger = logger;
    }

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
            now = mutationClock?.GetCurrentInstant() ?? now; // Recheck after acquiring the cross-process writer reservation.
            await RejectDeletedAsync(context, userId, ct);
            var existing = await context.Imports.SingleOrDefaultAsync(x => x.UserId == userId && x.Hash == parsed.ContentHash, ct);
            var priorReceipt = existing is null ? null : JsonSerializer.Deserialize<RecordingStatsReceipt>(existing.Receipt, Json)!;
            // Replacement re-extracts this source, not a grant to move it into another public round.
            // Deliberate late association/merging needs its own deduplicated projection and is out of scope.
            if (priorReceipt is not null && !parsed.ConflictingServerNames
                && !string.Equals(priorReceipt.RoundMatch.RoundId, match.RoundId, StringComparison.Ordinal))
                match = priorReceipt.RoundMatch;
            var masterId = priorReceipt?.RoundMatch is { Status: "matched-inferred", RoundId: { } priorMaster }
                ? priorMaster : match.Status == "matched-inferred" ? match.RoundId : null;
            var round = existing?.RecordedRoundId is { } identity
                ? await context.RecordedRounds.SingleAsync(x => x.Id == identity, ct)
                : masterId is not null
                    ? await context.RecordedRounds.SingleOrDefaultAsync(x => x.MasterRoundId == masterId, ct) : null;
            // Previous EF imports predate closure markers. Inspect receipts as well as observations:
            // a valid accepted import with zero selected events is still an existing stats round.
            Instant? oldestAdmission = priorReceipt?.ImportedAt;
            if (round is null && masterId is not null)
            {
                using var legacy = connection.CreateCommand();
                legacy.Transaction = transaction;
                legacy.CommandText = """
                    SELECT json_extract(Receipt,'$.ImportedAt') FROM Imports
                    WHERE json_valid(Receipt) AND json_extract(Receipt,'$.RoundMatch.Status')='matched-inferred'
                      AND json_extract(Receipt,'$.RoundMatch.RoundId')=$round
                      AND COALESCE(json_extract(Receipt,'$.Outcome'),'accepted')='accepted'
                    ORDER BY julianday(json_extract(Receipt,'$.ImportedAt')) LIMIT 1
                    """;
                legacy.Parameters.AddWithValue("$round", masterId);
                if (await legacy.ExecuteScalarAsync(ct) is string imported)
                    oldestAdmission = NodaTime.Text.InstantPattern.ExtendedIso.Parse(imported).Value;
            }
            var isNewRound = round is null && oldestAdmission is null;
            if (round is null)
            {
                var anchor = match.CanonicalEndUtc ?? priorReceipt?.RoundMatch.CanonicalEndUtc ?? oldestAdmission ?? now;
                round = new RecordingStatsRound
                {
                    Id = Guid.NewGuid().ToString("N"), MasterRoundId = masterId,
                    AnchorUtc = anchor, AnchorProvenance = match.CanonicalEndUtc is null ? "first-admission-unknown-round-end" : "primary-round-end",
                    MutationDeadline = anchor + Duration.FromDays(14)
                };
                context.RecordedRounds.Add(round);
            }
            // A newly established primary end may shorten an uncertain fallback, never extend or reopen it.
            if (!round.Closed && match.CanonicalEndUtc is { } canonicalEnd
                && round.MasterRoundId == match.RoundId && canonicalEnd + Duration.FromDays(14) < round.MutationDeadline)
            {
                round.AnchorUtc = canonicalEnd;
                round.AnchorProvenance = "primary-round-end";
                round.MutationDeadline = canonicalEnd + Duration.FromDays(14);
            }
            round.Closed |= now >= round.MutationDeadline;
            if (existing is not null) existing.RecordedRoundId ??= round.Id;
            // An exact accepted retry is never new evidence. Frozen receipts and observations stay byte-identical.
            if (round.Closed && existing is not null)
            {
                await context.SaveChangesAsync(ct);
                await transaction.CommitAsync(ct);
                if (replace) LogIgnored(round, priorReceipt!.Id);
                else logger.LogDebug(new EventId(4202, "RecordingStatsRetry"),
                    "Recording stats retry {RecordedRoundId} {ImportId}", round.Id, priorReceipt!.Id);
                return priorReceipt! with { Duplicate = true, Outcome = replace ? "ignored-too-late" : priorReceipt!.Outcome };
            }
            var ignored = round.Closed && !isNewRound;
            if (ignored)
            {
                // One owned acknowledgement per round suffices. Never return another uploader's receipt,
                // and never rewrite an accepted receipt merely to acknowledge a different late source.
                var own = await context.Imports.AsNoTracking().Where(x => x.UserId == userId && x.RecordedRoundId == round.Id)
                    .OrderBy(x => x.Id).Select(x => x.Receipt).FirstOrDefaultAsync(ct);
                if (own is not null)
                {
                    var acknowledgement = JsonSerializer.Deserialize<RecordingStatsReceipt>(own, Json)!;
                    await context.SaveChangesAsync(ct);
                    await transaction.CommitAsync(ct);
                    LogIgnored(round, acknowledgement.Id);
                    return acknowledgement with { Duplicate = true, Outcome = "ignored-too-late" };
                }
            }
            var replacing = replace ? priorReceipt : null;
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
                }
                await context.SaveChangesAsync(ct);
                await transaction.CommitAsync(ct);
                return prior with { Duplicate = true };
            }
            var count = await context.Imports.LongCountAsync(x => x.UserId == userId, ct);
            if (!ignored && replacing is null && count >= Math.Clamp(options.Value.MaxImportsPerAccount, 1, 1000))
                throw new RecordingRejectedException("Private recording stats account limit reached.", 507);
            if (ignored) parsed = parsed with { Observations = [] };
            var rows = await context.Observations.LongCountAsync(ct);
            var oldRows = replacing is null ? 0 : await context.Observations.LongCountAsync(x => x.ImportId == replacing.Id, ct);
            if (rows - oldRows + parsed.Observations.Count > Math.Clamp(options.Value.MaxTotalObservations, 1, 1_000_000))
                throw new RecordingRejectedException("Recording stats lifetime observation limit reached.", 507);
            var receipt = new RecordingStatsReceipt(replacing?.Id ?? Guid.NewGuid().ToString("N"), false, now, parsed.ContentHash,
                parsed.Level, parsed.ServerName, parsed.DurationSeconds, parsed.Coverage, parsed.Trust, match,
                parsed.Observations.GroupBy(o => o.Kind).ToDictionary(g => g.Key, g => g.Count()),
                parsed.MultipleRounds ? [] : parsed.Observations.Where(o => o.Kind == "kill")
                    .GroupBy(o => (o.PlayerName, o.Weapon)).Select(g => new RecordedWeaponKills(g.Key.PlayerName, g.Key.Weapon, g.Count())).ToArray(),
                parsed.FinalWeaponTallies, parsed.AccuracyUnavailableReason, RetentionVersion: 2, Mod: parsed.Mod,
                Outcome: ignored ? "ignored-too-late" : "accepted", RecordedRoundId: round.Id, MutationDeadline: round.MutationDeadline,
                Source: RecordingStatsSourceContext.From(parsed));
            if (existing is not null)
            {
                await context.Observations.Where(x => x.ImportId == existing.Id).ExecuteDeleteAsync(ct);
                existing.Receipt = JsonSerializer.Serialize(receipt, Json);
                existing.Mod = parsed.Mod;
                existing.RecordedRoundId = round.Id;
            }
            else context.Imports.Add(new() { Id = receipt.Id, UserId = userId, Hash = parsed.ContentHash, Receipt = JsonSerializer.Serialize(receipt, Json), Mod = parsed.Mod, RecordedRoundId = round.Id });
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
            if (ignored) LogIgnored(round, receipt.Id);
            else logger.LogInformation(new EventId(4200, "RecordingStatsAccepted"),
                "Recording stats accepted {RecordedRoundId} {MasterRoundId} {ImportId} {TraceId} {ObservationCount} {Coverage} {MutationDeadline}",
                round.Id, round.MasterRoundId, receipt.Id, Activity.Current?.TraceId.ToString(), parsed.Observations.Count, parsed.Coverage, round.MutationDeadline);
            return receipt with { Duplicate = replacing is not null };
        }
        finally { Gate.Release(); }
    }

    private void LogIgnored(RecordingStatsRound round, string importId) =>
        logger.LogInformation(new EventId(4201, "RecordingStatsTooLate"),
            "Recording stats ignored-too-late {RecordedRoundId} {MasterRoundId} {ImportId} {TraceId} {MutationDeadline}",
            round.Id, round.MasterRoundId, importId, Activity.Current?.TraceId.ToString(), round.MutationDeadline);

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
            var now = mutationClock?.GetCurrentInstant() ?? SystemClock.Instance.GetCurrentInstant();
            var legacyRounds = new Dictionary<string, (Instant Anchor, string Provenance)>(StringComparer.Ordinal);
            using (var legacy = connection.CreateCommand())
            {
                legacy.Transaction = transaction;
                // Collect affected identities once, then scan accepted evidence across all uploaders before erasing any.
                legacy.CommandText = """
                    WITH affected AS MATERIALIZED (
                        SELECT DISTINCT json_extract(Receipt,'$.RoundMatch.RoundId') AS RoundId
                        FROM Imports WHERE UserId=$user AND RecordedRoundId IS NULL AND json_valid(Receipt)
                          AND json_extract(Receipt,'$.RoundMatch.Status')='matched-inferred'
                          AND json_extract(Receipt,'$.RoundMatch.RoundId') IS NOT NULL
                          AND COALESCE(json_extract(Receipt,'$.Outcome'),'accepted')='accepted'
                    )
                    SELECT json_extract(Receipt,'$.RoundMatch.RoundId'), json_extract(Receipt,'$.RoundMatch.CanonicalEndUtc'),
                           json_extract(Receipt,'$.ImportedAt')
                    FROM Imports WHERE json_valid(Receipt)
                      AND json_extract(Receipt,'$.RoundMatch.Status')='matched-inferred'
                      AND json_extract(Receipt,'$.RoundMatch.RoundId') IN (SELECT RoundId FROM affected)
                      AND COALESCE(json_extract(Receipt,'$.Outcome'),'accepted')='accepted'
                    """;
                legacy.Parameters.AddWithValue("$user", userId);
                using var reader = await legacy.ExecuteReaderAsync(ct);
                while (await reader.ReadAsync(ct))
                {
                    var end = NodaTime.Text.InstantPattern.ExtendedIso.Parse(await reader.IsDBNullAsync(1) ? "" : reader.GetString(1));
                    var imported = NodaTime.Text.InstantPattern.ExtendedIso.Parse(await reader.IsDBNullAsync(2) ? "" : reader.GetString(2));
                    var anchor = end.Success ? end.Value : imported.Success ? imported.Value : now;
                    var id = reader.GetString(0);
                    if (!legacyRounds.TryGetValue(id, out var old) || anchor < old.Anchor)
                        legacyRounds[id] = (anchor, end.Success ? "primary-round-end" : "first-admission-unknown-round-end");
                }
            }
            var imports = context.Imports.Where(x => x.UserId == userId);
            await context.Observations.Where(o => imports.Select(i => i.Id).Contains(o.ImportId)).ExecuteDeleteAsync(ct);
            var count = await imports.ExecuteDeleteAsync(ct);
            foreach (var (id, source) in legacyRounds)
            {
                var round = await context.RecordedRounds.SingleOrDefaultAsync(x => x.MasterRoundId == id, ct);
                if (round is null)
                {
                    round = new()
                    {
                        Id = Guid.NewGuid().ToString("N"), MasterRoundId = id, AnchorUtc = source.Anchor,
                        AnchorProvenance = source.Provenance, MutationDeadline = source.Anchor + Duration.FromDays(14)
                    };
                    context.RecordedRounds.Add(round);
                }
                else if (source.Anchor + Duration.FromDays(14) < round.MutationDeadline)
                {
                    round.AnchorUtc = source.Anchor;
                    round.AnchorProvenance = source.Provenance;
                    round.MutationDeadline = source.Anchor + Duration.FromDays(14);
                }
                round.Closed |= now >= round.MutationDeadline;
            }
            // Deletion frees pages before marker/tombstone allocation; failure rolls everything back.
            if (!await context.DeletedUploaders.AnyAsync(x => x.UserId == userId, ct))
                context.DeletedUploaders.Add(new() { UserId = userId });
            await context.SaveChangesAsync(ct);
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
