using System.Diagnostics;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace api.Wrapped;

/// <summary>
/// Keeps the current year's Wrapped population snapshot built, so no visitor ever pays to
/// build it.
///
/// The snapshot is inherently expensive — a handful of whole-table GROUP BYs over an 18 GB
/// SQLite on a network-attached volume, ~28s for the 2026 cohort. No index removes that, and
/// the mmap/cache_size pragmas that used to hide the I/O took the node down (see
/// deploy/PRODUCTION_ISSUES.md #3). The fix is therefore not to make the build cheap enough
/// to sit on a request, it is to keep the build off requests entirely.
/// <see cref="WrappedPopulationStatsProvider"/> serves a stale snapshot while refreshing
/// behind, which leaves exactly one gap: a pod that has just started has no snapshot at all,
/// and whoever arrives first would build it synchronously. This service closes that gap by
/// building it during startup and again whenever it goes stale.
/// </summary>
public class WrappedPopulationWarmupBackgroundService(
    IWrappedPopulationStatsProvider population,
    ILogger<WrappedPopulationWarmupBackgroundService> logger
) : BackgroundService
{
    /// <summary>
    /// Long enough to stay clear of startup migrations — which may be building indexes — and
    /// the initial burst of traffic, short enough that a freshly rolled pod is serving Wrapped
    /// from cache within a minute of the snapshot finishing.
    /// </summary>
    private static readonly TimeSpan InitialDelay = TimeSpan.FromSeconds(45);

    /// <summary>
    /// Comfortably inside <see cref="WrappedPopulationStatsProvider.RetainFor"/>, so the
    /// snapshot is replaced long before it could expire and force a request to build one.
    /// Skips the rebuild when the snapshot is still fresh, so we do not spend 28s of volume
    /// I/O every interval on a year-in-review that barely moves.
    /// </summary>
    private static readonly TimeSpan Interval = TimeSpan.FromMinutes(45);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Clear any inherited activity context from hosting startup to prevent
        // background job traces from being correlated with unrelated HTTP requests.
        Activity.Current = null;

        logger.LogInformation("WrappedPopulationWarmupBackgroundService started");

        try
        {
            await Task.Delay(InitialDelay, stoppingToken);
        }
        catch (OperationCanceledException)
        {
            return;
        }

        while (!stoppingToken.IsCancellationRequested)
        {
            await WarmAsync(stoppingToken);

            try
            {
                await Task.Delay(Interval, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                return;
            }
        }
    }

    private async Task WarmAsync(CancellationToken stoppingToken)
    {
        var year = DateTime.UtcNow.Year;
        if (population.IsFresh(year))
        {
            return;
        }

        var timer = Stopwatch.StartNew();
        try
        {
            await population.RefreshAsync(year, stoppingToken);
            logger.LogInformation(
                "Wrapped population stats for {Year} warmed in {ElapsedMs}ms",
                year, timer.ElapsedMilliseconds);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            // Shutting down.
        }
        catch (Exception ex)
        {
            // A failed warm is not fatal — the request path can still build the snapshot
            // itself, and the next interval will try again.
            logger.LogWarning(ex,
                "Wrapped population stats warm for {Year} failed after {ElapsedMs}ms",
                year, timer.ElapsedMilliseconds);
        }
    }
}
