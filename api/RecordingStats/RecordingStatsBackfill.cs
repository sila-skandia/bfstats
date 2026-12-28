using api.Auth;
using api.PlayerTracking;
using api.Recordings;
using api.Recordings.Models;
using api.RecordingStats.Models;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using NodaTime;

namespace api.RecordingStats;

/// <summary>One manually admitted, finite keyset sweep. No startup or recurring imports.</summary>
public sealed class RecordingStatsBackfill(IServiceScopeFactory scopes,
    RecordingStatsStore store, ILogger<RecordingStatsBackfill> logger,
    IOptions<RecordingStatsOptions> options, IOptions<RecordingStatsBackfillOptions> budgets) : BackgroundService
{
    private readonly object sync = new();
    private readonly SemaphoreSlim signal = new(0, 1);
    private RecordingStatsBackfillStatus status = new();
    private CancellationTokenSource? runCancellation;
    private bool stopping;
    public RecordingStatsBackfillStatus Status { get { lock (sync) return status; } }
    public bool Available { get { lock (sync) return !stopping && store.Enabled; } }

    public bool TryStart(int afterId, bool replace = false)
    {
        lock (sync)
        {
            if (afterId < 0 || stopping || !store.Enabled || runCancellation is not null) return false;
            runCancellation = new CancellationTokenSource();
            status = new() { RunId = Guid.NewGuid().ToString("N"), State = "queued", Replace = replace, AfterId = afterId, LastRecordingId = afterId };
            signal.Release();
            return true;
        }
    }

    public void Cancel() { lock (sync) runCancellation?.Cancel(); }
    private void Update(Func<RecordingStatsBackfillStatus, RecordingStatsBackfillStatus> update)
    { lock (sync) status = update(status); }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            while (true)
            {
                await signal.WaitAsync(stoppingToken);
                CancellationToken runToken;
                lock (sync) runToken = runCancellation!.Token;
                using var linked = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken, runToken);
                linked.CancelAfter(budgets.Value.RunTimeout);
                Update(s => s with { State = "running", StartedAt = SystemClock.Instance.GetCurrentInstant() });
                try
                {
                    await RunAsync(linked.Token);
                    Update(s => s with { State = s.HasMore ? "limited" : "completed" });
                }
                catch (OperationCanceledException) when (linked.IsCancellationRequested)
                {
                    Update(s => s with { State = "cancelled", StopReason = stoppingToken.IsCancellationRequested ? "shutdown"
                        : runToken.IsCancellationRequested ? "cancelled" : "run-time-limit", HasMore = true });
                }
                catch (RecordingRejectedException ex)
                {
                    Update(s => s with { State = "failed", StopReason = ex.StatusCode == 507 ? "quota-exhausted" : "storage-unavailable", HasMore = true });
                }
                catch (Exception ex)
                {
                    logger.LogWarning("Recording stats backfill stopped ({ErrorType})", ex.GetType().Name);
                    Update(s => s with { State = "failed", StopReason = "job-failed", HasMore = true });
                }
                finally
                {
                    lock (sync)
                    {
                        status = status with { FinishedAt = SystemClock.Instance.GetCurrentInstant() };
                        runCancellation!.Dispose();
                        runCancellation = null;
                    }
                }
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { }
    }

    private async Task RunAsync(CancellationToken ct)
    {
        IRecordingStorage storage;
        await using (var scope = scopes.CreateAsyncScope())
        {
            storage = scope.ServiceProvider.GetService<IRecordingStorage>()
                ?? throw new RecordingRejectedException("Storage unavailable.", 503);
            if (!storage.Available) throw new RecordingRejectedException("Storage unavailable.", 503);
            var db = scope.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();
            var upper = await db.Recordings.MaxAsync(r => (int?)r.Id, ct) ?? 0;
            Update(s => s with { UpperBoundId = upper });
        }
        while (Status.LastRecordingId < Status.UpperBoundId)
        {
            ct.ThrowIfCancellationRequested();
            List<Source> page;
            await using (var scope = scopes.CreateAsyncScope())
            {
                var db = scope.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();
                var cursor = Status.LastRecordingId;
                var upper = Status.UpperBoundId;
                page = await db.Recordings.AsNoTracking().Where(r => r.Id > cursor && r.Id <= upper)
                    .OrderBy(r => r.Id).Select(r => new Source(r.Id, r.Slug, r.ContentHash, r.UploaderUserId,
                        r.Game, r.Visibility, r.FileMissing, r.UpdatedAt)).Take(64).ToListAsync(ct);
            }
            if (page.Count == 0) break;
            foreach (var row in page)
            {
                ct.ThrowIfCancellationRequested();
                Update(s => s with { Scanned = s.Scanned + 1 });
                var outcome = await ProcessAsync(row, storage, ct);
                Update(s => outcome.Kind switch
                {
                    "imported" => s with { Imported = s.Imported + 1, Unmatched = s.Unmatched + (outcome.Unmatched ? 1 : 0) },
                    "replaced" => s with { Replaced = s.Replaced + 1, Unmatched = s.Unmatched + (outcome.Unmatched ? 1 : 0) },
                    "duplicate" => s with { AlreadyPresent = s.AlreadyPresent + 1, Unmatched = s.Unmatched + (outcome.Unmatched ? 1 : 0) },
                    "ignored-too-late" => s with { IgnoredTooLate = s.IgnoredTooLate + 1 },
                    "missing" => s with { Missing = s.Missing + 1 },
                    "ineligible" => s with { Ineligible = s.Ineligible + 1 },
                    "changed" => s with { Changed = s.Changed + 1 },
                    "busy" => s with { BusySkipped = s.BusySkipped + 1 },
                    _ => s with { Rejected = s.Rejected + 1 }
                });
                Update(s => s with { LastRecordingId = row.Id });
                if (Status.Scanned >= budgets.Value.RecordingLimit)
                {
                    Update(s => s with { HasMore = row.Id < s.UpperBoundId, StopReason = "recording-limit" });
                    return;
                }
                // Release the import gate and yield between sources; never monopolize new uploads.
                await Task.Delay(budgets.Value.Delay, ct);
            }
        }
    }

    private async Task<Outcome> ProcessAsync(Source row, IRecordingStorage storage, CancellationToken ct)
    {
        if (row.Game != RecordingGames.Bf1942 || row.Visibility != RecordingVisibility.Public) return new("ineligible");
        if (row.Missing) return new("missing");
        if (RecordingStorage.CleanSlug(row.Slug) is null) return new("rejected");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(budgets.Value.FileTimeout);
        var token = timeout.Token;
        try
        {
            await using var scope = scopes.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();
            if (!await CurrentAsync(db, row, token)) return new("changed");
            var owner = await db.Users.AsNoTracking().SingleOrDefaultAsync(u => u.Id == row.Owner, token);
            if (owner is null || !owner.IsActive || AccountService.IsTombstoned(owner)) return new("ineligible");
            if (!Status.Replace && await RetryBusyAsync(() => store.FindByHashAsync(row.Owner, row.Hash, token), token) is { } existing)
                return new("duplicate", existing.RoundMatch.RoundId is null);
            var path = storage.RecordingPath(row.Slug);
            if (!storage.IsPlainFile(path)) return new("missing");
            Directory.CreateDirectory(Path.GetDirectoryName(store.DatabasePath)!);
            var temporary = Path.Combine(Path.GetDirectoryName(store.DatabasePath)!, Guid.NewGuid().ToString("N") + ".backfill");
            await using var snapshot = new FileStream(temporary, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None,
                64 * 1024, FileOptions.Asynchronous | FileOptions.DeleteOnClose);
            await using (var source = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 64 * 1024, FileOptions.Asynchronous))
            {
                var buffer = new byte[64 * 1024];
                long total = 0;
                int read;
                while ((read = await source.ReadAsync(buffer, token)) != 0)
                {
                    total += read;
                    if (total > options.Value.UploadLimit) return new("rejected");
                    await snapshot.WriteAsync(buffer.AsMemory(0, read), token);
                }
            }
            // ImportStoredAsync checks the hash of these immutable snapshot bytes before its store write.
            // Reuse the existing parser once rather than adding a separate library importer/inspection pass.
            var importer = scope.ServiceProvider.GetRequiredService<RecordingStatsService>();
            for (var attempt = 0; ; attempt++)
            {
                if (!await CurrentAsync(db, row, token)) return new("changed");
                owner = await db.Users.AsNoTracking().SingleOrDefaultAsync(u => u.Id == row.Owner, token);
                if (owner is null || !owner.IsActive || AccountService.IsTombstoned(owner)) return new("ineligible");
                try
                {
                    var receipt = await importer.ImportStoredAsync(snapshot, row.Owner, row.Hash, Status.Replace, async validateCt =>
                    {
                        if (!await CurrentAsync(db, row, validateCt))
                            throw new RecordingRejectedException("Recording metadata changed.", 409);
                        var currentOwner = await db.Users.AsNoTracking().SingleOrDefaultAsync(u => u.Id == row.Owner, validateCt);
                        if (currentOwner is null || !currentOwner.IsActive || AccountService.IsTombstoned(currentOwner))
                            throw new RecordingRejectedException("Recording owner unavailable.", 401);
                    }, token);
                    return new(receipt.Outcome == "ignored-too-late" ? "ignored-too-late"
                        : receipt.Duplicate ? Status.Replace ? "replaced" : "duplicate" : "imported", receipt.RoundMatch.RoundId is null);
                }
                catch (RecordingRejectedException ex) when (ex.StatusCode == 429)
                {
                    if (attempt == budgets.Value.Retries) return new("busy");
                    Update(s => s with { BusyRetries = s.BusyRetries + 1 });
                    await Task.Delay(budgets.Value.RetryDelay * (attempt + 1), token);
                }
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return new("rejected"); }
        catch (RecordingRejectedException ex) when (ex.StatusCode is not (503 or 507))
        { return new(ex.StatusCode == 429 ? "busy" : ex.StatusCode == 409 ? "changed" : ex.StatusCode == 401 ? "ineligible" : "rejected"); }
        catch (FileNotFoundException) { return new("missing"); }
        catch (DirectoryNotFoundException) { return new("missing"); }
        catch (Exception ex) when (ex is IOException or InvalidDataException or UnauthorizedAccessException) { return new("rejected"); }
    }

    private async Task<T> RetryBusyAsync<T>(Func<Task<T>> action, CancellationToken ct)
    {
        for (var attempt = 0; ; attempt++)
        {
            try { return await action(); }
            catch (RecordingRejectedException ex) when (ex.StatusCode == 429 && attempt < budgets.Value.Retries)
            {
                Update(s => s with { BusyRetries = s.BusyRetries + 1 });
                await Task.Delay(budgets.Value.RetryDelay * (attempt + 1), ct);
            }
        }
    }

    private static Task<bool> CurrentAsync(PlayerTrackerDbContext db, Source row, CancellationToken ct) =>
        db.Recordings.AsNoTracking().AnyAsync(r => r.Id == row.Id && r.Slug == row.Slug && r.ContentHash == row.Hash
            && r.UploaderUserId == row.Owner && r.Game == RecordingGames.Bf1942 && r.Visibility == RecordingVisibility.Public
            && !r.FileMissing && r.UpdatedAt == row.Updated, ct);

    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        lock (sync) stopping = true;
        await base.StopAsync(cancellationToken);
    }

    public override void Dispose()
    {
        base.Dispose();
        signal.Dispose();
        lock (sync) { runCancellation?.Dispose(); runCancellation = null; }
    }

    private sealed record Source(int Id, string Slug, string Hash, int Owner, string Game, RecordingVisibility Visibility, bool Missing, Instant Updated);
    private sealed record Outcome(string Kind, bool Unmatched = false);
}
