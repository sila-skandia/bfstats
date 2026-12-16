using api.PlayerTracking;
using api.Recordings.Models;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace api.Recordings;

/// <summary>
/// Keeps the feed to what is on disk (features/replay-feed). The recordings live on the
/// node's root disk, which nothing backs up: a rebuilt node comes back with the database
/// (on its own volume) and none of the files. At start-up and every few hours this marks a
/// recording whose file has gone as missing, which takes it out of the feed, and one whose
/// file is back as present; it also clears out uploads that never finished. Then it reads which
/// recorder wrote each recording shared before that was kept (features/recording-source): the
/// first line of each file, a few KB however large the file is.
/// </summary>
public sealed class RecordingFileReconciler(
    IServiceScopeFactory scopes,
    IRecordingStorage storage,
    ILogger<RecordingFileReconciler> logger,
    IRecordingStores? stores = null) : BackgroundService
{
    /// <summary>Each game's folder; BF1942's alone where none are given (the tests).</summary>
    private readonly IRecordingStores games = stores ?? new RecordingStores(storage, bfv: null);

    private static readonly TimeSpan Every = TimeSpan.FromHours(6);
    private static readonly TimeSpan StaleUpload = TimeSpan.FromHours(2);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            // Out of the way of start-up's own work.
            await Task.Delay(TimeSpan.FromSeconds(30), stoppingToken);
            while (!stoppingToken.IsCancellationRequested)
            {
                try
                {
                    await ReconcileAsync(stoppingToken);
                    await BackfillSourcesAsync(stoppingToken);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogWarning(ex, "Recording file check failed; trying again in {Hours} hours", Every.TotalHours);
                }
                await Task.Delay(Every, stoppingToken);
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
    }

    /// <summary>Each game's recordings against its own folder (features/bfv-through-bfstats). A
    /// game with no folder set, or whose folder is not there, keeps its rows as they are.</summary>
    internal async Task ReconcileAsync(CancellationToken ct)
    {
        foreach (var (game, folder) in games.All)
        {
            await ReconcileAsync(game, folder, ct);
        }
    }

    private async Task ReconcileAsync(string game, IRecordingStorage folder, CancellationToken ct)
    {
        // No directory at all is a volume not mounted, not every file gone: the
        // recordings stay as they are until it is back.
        if (!folder.Available)
        {
            logger.LogWarning("The {Game} recordings directory {Root} is not there; the file check waits for it", game, folder.Root);
            return;
        }
        var swept = folder.SweepIncoming(StaleUpload);
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();
        var rows = await db.Recordings.Where(r => r.Game == game).Select(r => new { r.Id, r.Slug, r.FileMissing }).ToListAsync(ct);
        var gone = rows.Where(r => !r.FileMissing && !folder.Exists(r.Slug)).Select(r => r.Id).ToList();
        var back = rows.Where(r => r.FileMissing && folder.Exists(r.Slug)).Select(r => r.Id).ToList();
        if (gone.Count > 0)
        {
            await db.Recordings.Where(r => gone.Contains(r.Id))
                .ExecuteUpdateAsync(set => set.SetProperty(r => r.FileMissing, true), ct);
        }
        if (back.Count > 0)
        {
            await db.Recordings.Where(r => back.Contains(r.Id))
                .ExecuteUpdateAsync(set => set.SetProperty(r => r.FileMissing, false), ct);
        }
        if (gone.Count + back.Count + swept > 0)
        {
            logger.LogWarning(
                "Recordings ({Game}): {Gone} files missing, {Back} back, {Swept} unfinished uploads removed",
                game, gone.Count, back.Count, swept);
        }
    }

    /// <summary>
    /// Read each missing recorder source or engine from the recording header
    /// (features/recording-source). One file at a time, its first line only; a file that cannot
    /// be read stays unknown and is tried again next pass. The number of rows given a source.
    /// </summary>
    internal async Task<int> BackfillSourcesAsync(CancellationToken ct)
    {
        if (!storage.Available) return 0;
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();
        var unread = await db.Recordings.AsNoTracking()
            .Where(r => r.Game == RecordingGames.Bf1942 && !r.FileMissing
                && (r.Source == RecordingSource.Unknown || r.Engine == null))
            .Select(r => new { r.Id, r.Slug })
            .ToListAsync(ct);
        if (unread.Count == 0) return 0;
        var found = new Dictionary<(RecordingSource Source, string Engine), List<int>>();
        foreach (var row in unread)
        {
            var recorder = await RecordingInspector.ReadSourceAsync(storage.RecordingPath(row.Slug), ct);
            if (recorder.Source == RecordingSource.Unknown) continue;
            (found.TryGetValue(recorder, out var ids) ? ids : found[recorder] = []).Add(row.Id);
        }
        foreach (var (recorder, ids) in found)
        {
            await db.Recordings.Where(r => ids.Contains(r.Id))
                .ExecuteUpdateAsync(set => set
                    .SetProperty(r => r.Source, recorder.Source)
                    .SetProperty(r => r.Engine, recorder.Engine), ct);
        }
        var given = found.Values.Sum(ids => ids.Count);
        logger.LogInformation(
            "Recordings: read the source of {Given} of {Unread} recordings ({Servers} server)",
            given, unread.Count, found.GetValueOrDefault((RecordingSource.Server, ""))?.Count ?? 0);
        return given;
    }
}
