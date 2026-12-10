using System.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace api.Arcade;

/// <summary>
/// Keeps the global arcade trivia pool built, so no visitor ever pays to build it.
///
/// The pool build is inherently expensive — it aggregates the whole of PlayerStatsMonthly and
/// PlayerMapStats to rank the top 150 players, and a full GROUP BY cannot be indexed away.
/// The fix is therefore not to make the build cheap enough to sit on a request, it is to keep
/// the build off requests entirely. <see cref="ArcadeTriviaPoolCache"/> serves a stale pool
/// while refreshing behind, which leaves exactly one gap: a pod that has just started has no
/// pool at all, and whoever arrives first would build it synchronously. This service closes
/// that gap by building it during startup.
///
/// Server-scoped pools are what the UI actually requests (a server is required before any
/// minigame loads). Warming every tracked server would be a burst of full-table work against
/// a volume that serves ~691 IOPS. This service warms the first
/// <see cref="WarmServerCount"/> servers of the arcade picker — the same playtime ranking
/// as the Popular pills — and only when the cache has nothing servable for that key.
/// Long-tail servers rely on the cheaper roster load (rankings + top-40 map snapshots)
/// plus serve-stale after the first visitor.
/// </summary>
public class ArcadeTriviaWarmupBackgroundService(
    ArcadeTriviaPoolCache poolCache,
    IServiceScopeFactory scopeFactory,
    ILogger<ArcadeTriviaWarmupBackgroundService> logger
) : BackgroundService
{
    /// <summary>
    /// Long enough to stay clear of startup migrations — which may be building indexes — and
    /// the initial burst of traffic, short enough that a freshly rolled pod is serving trivia
    /// from cache within a minute.
    /// </summary>
    private static readonly TimeSpan InitialDelay = TimeSpan.FromSeconds(45);

    /// <summary>
    /// Comfortably inside <see cref="ArcadeTriviaPoolCache.RetainFor"/>, so the cached pool is
    /// replaced long before it could expire and force a request to build one.
    /// </summary>
    private static readonly TimeSpan Interval = TimeSpan.FromMinutes(30);

    /// <summary>
    /// Arcade picker's Popular pills show four; eight covers those plus the next few in the
    /// searchable list without walking the whole 60-server picker on a 691-IOPS volume.
    /// </summary>
    public const int WarmServerCount = 8;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Clear any inherited activity context from hosting startup to prevent
        // background job traces from being correlated with unrelated HTTP requests.
        Activity.Current = null;

        logger.LogInformation("ArcadeTriviaWarmupBackgroundService started");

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

    internal async Task WarmAsync(CancellationToken stoppingToken)
    {
        await WarmGlobalPoolAsync(stoppingToken);
        await WarmPopularServerPoolsAsync(stoppingToken);
    }

    private async Task WarmPopularServerPoolsAsync(CancellationToken stoppingToken)
    {
        IReadOnlyList<Models.ArcadeServerDto> servers;
        try
        {
            using var scope = scopeFactory.CreateScope();
            var arcade = scope.ServiceProvider.GetRequiredService<IArcadeService>();
            servers = await arcade.GetArcadeServersAsync(stoppingToken);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            return;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Arcade trivia server pool warm skipped: could not list arcade servers.");
            return;
        }

        foreach (var server in servers.Take(WarmServerCount))
        {
            if (stoppingToken.IsCancellationRequested)
            {
                return;
            }

            if (poolCache.HasUsablePool(server.Guid))
            {
                continue;
            }

            await WarmServerPoolAsync(server.Guid, stoppingToken);
        }
    }

    private async Task WarmGlobalPoolAsync(CancellationToken stoppingToken)
    {
        var timer = Stopwatch.StartNew();
        try
        {
            await poolCache.RefreshAsync(null, stoppingToken);
            logger.LogInformation(
                "Arcade trivia global pool warmed in {ElapsedMs}ms", timer.ElapsedMilliseconds);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            // Shutting down.
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex,
                "Arcade trivia pool warm failed after {ElapsedMs}ms", timer.ElapsedMilliseconds);
        }
    }

    private async Task WarmServerPoolAsync(string serverGuid, CancellationToken stoppingToken)
    {
        var timer = Stopwatch.StartNew();
        try
        {
            await poolCache.RefreshAsync(serverGuid, stoppingToken);
            logger.LogInformation(
                "Arcade trivia server pool {ServerGuid} warmed in {ElapsedMs}ms",
                serverGuid,
                timer.ElapsedMilliseconds);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            // Shutting down.
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex,
                "Arcade trivia server pool {ServerGuid} warm failed after {ElapsedMs}ms",
                serverGuid,
                timer.ElapsedMilliseconds);
        }
    }
}
