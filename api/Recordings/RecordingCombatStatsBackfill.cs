using System.Diagnostics;
using api.PlayerTracking;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace api.Recordings;

/// <summary>
/// Adds combat stats to stored BF1942 recordings in the background. The file and
/// database share a volume, so each pass reads a small page and opens one file at a time.
/// </summary>
public sealed class RecordingCombatStatsBackfill(
    IServiceScopeFactory scopes,
    IRecordingStorage storage,
    IOptions<RecordingsOptions> options,
    ILogger<RecordingCombatStatsBackfill> logger) : BackgroundService
{
    private const int PageSize = 64;
    internal const int MaxFilesPerBatch = 4;
    private static readonly TimeSpan BetweenBatches = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan BetweenSweeps = TimeSpan.FromHours(6);
    private static readonly TimeSpan BatchBudget = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan FileBudget = TimeSpan.FromSeconds(20);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            await Task.Delay(TimeSpan.FromMinutes(2), stoppingToken);
            var cursor = 0;
            while (!stoppingToken.IsCancellationRequested)
            {
                var delay = BetweenBatches;
                try
                {
                    var next = await BackfillBatchAsync(cursor, stoppingToken);
                    cursor = next ?? 0;
                    if (next is null) delay = BetweenSweeps;
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogWarning(ex, "Recording combat stats: background batch failed and will be retried");
                }
                await Task.Delay(delay, stoppingToken);
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
    }

    /// <summary>The next cursor, or null at the end of this sweep. A failed file stays pending
    /// for the next sweep, allowing later recordings to make progress.</summary>
    internal async Task<int?> BackfillBatchAsync(int afterId, CancellationToken ct)
    {
        if (!storage.Available) return null;

        var started = Stopwatch.GetTimestamp();
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();
        // Limit the index walk even when most rows already have stats. Filtering for
        // pending stats before Take would have to read past all completed rows.
        // Bind this value so SQLite sees an equality on the index's second column.
        var missing = false;
        var recordings = db.Recordings.Where(r => r.Game == RecordingGames.Bf1942 && r.FileMissing == missing);
        var page = await recordings.AsNoTracking()
            .Where(r => r.Id > afterId)
            .OrderBy(r => r.Id)
            .Select(r => new { r.Id, r.Slug, r.ContentHash, Pending = r.CombatStatsJson == null })
            .Take(PageSize)
            .ToListAsync(ct);

        var cursor = afterId;
        var attempted = 0;
        foreach (var row in page)
        {
            ct.ThrowIfCancellationRequested();
            // Always give the first pending file a full attempt even if the database was slow.
            if (attempted >= MaxFilesPerBatch || (attempted > 0 && Stopwatch.GetElapsedTime(started) >= BatchBudget))
                return cursor;

            cursor = row.Id;
            if (!row.Pending) continue;
            attempted++;
            var json = await ReadAsync(row.Id, row.Slug, row.ContentHash, ct);
            if (json is null) continue;

            await recordings.Where(r => r.Id == row.Id && r.Slug == row.Slug
                    && r.ContentHash == row.ContentHash && r.CombatStatsJson == null)
                .ExecuteUpdateAsync(set => set.SetProperty(r => r.CombatStatsJson, json), ct);
        }

        return page.Count == PageSize ? cursor : null;
    }

    private async Task<string?> ReadAsync(int id, string slug, string hash, CancellationToken ct)
    {
        using var fileTimeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        fileTimeout.CancelAfter(FileBudget);
        try
        {
            if (RecordingStorage.CleanSlug(slug) is null) return null;
            var path = storage.RecordingPath(slug);
            if (!storage.IsPlainFile(path)) return null;
            await using var file = new FileStream(
                path, FileMode.Open, FileAccess.Read, FileShare.Read, bufferSize: 64 * 1024, useAsync: true);

            var inspection = await RecordingInspector.InspectAsync(
                file, stored: null, options.Value.MaxRecordingRawBytes, fileTimeout.Token, combatOnly: true);
            if (inspection.Game != RecordingGames.Bf1942 || !string.Equals(inspection.ContentHash, hash, StringComparison.Ordinal))
            {
                logger.LogWarning("Recording combat stats: the file no longer matches recording {RecordingId}", id);
                return null;
            }

            return RecordingCombatStats.ToStorage(inspection.CombatStats);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && fileTimeout.IsCancellationRequested)
        {
            logger.LogWarning("Recording combat stats: reading recording {RecordingId} timed out", id);
            return null;
        }
        catch (Exception ex) when (ex is RecordingRejectedException or IOException or InvalidDataException or UnauthorizedAccessException)
        {
            logger.LogWarning("Recording combat stats: could not read recording {RecordingId} ({ErrorType})", id, ex.GetType().Name);
            return null;
        }
    }
}
