using System.Collections.Concurrent;
using api.PlayerTracking;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace api.Wrapped;

public interface IWrappedPopulationStatsProvider
{
    /// <summary>
    /// Returns the population-wide leaderboards for <paramref name="year"/>, building them on
    /// first use and reusing them for every subsequent caller until the entry expires.
    /// </summary>
    Task<WrappedPopulationStats> GetAsync(int year, CancellationToken ct = default);

    /// <summary>Drops any cached snapshot so the next caller rebuilds it.</summary>
    void Invalidate(int? year = null);

    /// <summary>
    /// Rebuilds the snapshot in a fresh DI scope and replaces the cached entry. Used by the
    /// background refresh and by <see cref="WrappedPopulationWarmupBackgroundService"/>.
    /// </summary>
    Task RefreshAsync(int year, CancellationToken ct = default);

    /// <summary>True when <paramref name="year"/> has a snapshot still within <see cref="WrappedPopulationStatsProvider.FreshFor"/>.</summary>
    bool IsFresh(int year);
}

/// <summary>
/// Singleton cache in front of <see cref="WrappedPopulationStatsBuilder"/>.
///
/// Building the snapshot is a handful of whole-table GROUP BYs over PlayerStatsMonthly,
/// PlayerServerStats, PlayerAchievements and ServerPlayerRankings. On the network-attached
/// volume that is ~28s for the 2026 cohort (~50k players, ~174k kill streaks) — no index
/// removes it, and the mmap/cache_size pragmas that used to hide the I/O are gone because
/// they took the node down. The previous 1-hour TTL then evicted the snapshot and made the
/// next visitor pay that 28s again. Five Seq Slow pages in three days were exactly that.
///
/// Two properties fix it, matching <c>ArcadeTriviaPoolCache</c>:
///
///   <b>Single flight.</b> One build per year at a time. Everyone else waits on the same
///   build. Duplicate builds are the worst possible behaviour on a volume that serves ~691 IOPS.
///
///   <b>Serve stale, refresh behind.</b> Entries stay usable for <see cref="RetainFor"/> but
///   are considered stale after <see cref="FreshFor"/>. A stale hit returns immediately and
///   kicks off a refresh in the background, so a request pays the build cost only when
///   nothing is cached at all — a cold pod, which
///   <c>WrappedPopulationWarmupBackgroundService</c> then covers.
///
/// Wrapped covers a year that is over (or nearly), so the population barely moves. Ranks
/// being up to <see cref="RetainFor"/> behind is acceptable for a year-in-review.
/// <c>?refresh=true</c> still drops the snapshot and rebuilds synchronously.
/// </summary>
public sealed class WrappedPopulationStatsProvider(
    IServiceScopeFactory scopeFactory,
    ILogger<WrappedPopulationStatsProvider> logger) : IWrappedPopulationStatsProvider
{
    /// <summary>How long a snapshot is served without triggering a background refresh.</summary>
    public static readonly TimeSpan FreshFor = TimeSpan.FromHours(1);

    /// <summary>
    /// How long a snapshot stays servable. Comfortably longer than both <see cref="FreshFor"/>
    /// and the warmup service's interval, so a snapshot never expires out from under the
    /// request path while a refresh is in flight.
    /// </summary>
    public static readonly TimeSpan RetainFor = TimeSpan.FromHours(12);

    private sealed record Entry(WrappedPopulationStats Stats, DateTimeOffset BuiltAt);

    private readonly ConcurrentDictionary<int, Entry> _entries = new();
    private readonly ConcurrentDictionary<int, SemaphoreSlim> _gates = new();
    private readonly ConcurrentDictionary<int, byte> _refreshing = new();

    internal TimeSpan FreshForDuration { get; set; } = FreshFor;
    internal TimeSpan RetainForDuration { get; set; } = RetainFor;
    internal Func<DateTimeOffset> UtcNow { get; set; } = static () => DateTimeOffset.UtcNow;
    internal Func<PlayerTrackerDbContext, int, ILogger?, CancellationToken, Task<WrappedPopulationStats>> Build { get; set; }
        = WrappedPopulationStatsBuilder.BuildAsync;
    internal Task RefreshInFlight { get; private set; } = Task.CompletedTask;

    public async Task<WrappedPopulationStats> GetAsync(int year, CancellationToken ct = default)
    {
        var now = UtcNow();

        if (_entries.TryGetValue(year, out var entry))
        {
            if (now - entry.BuiltAt <= RetainForDuration)
            {
                if (now - entry.BuiltAt > FreshForDuration)
                {
                    ScheduleRefresh(year);
                }

                return entry.Stats;
            }

            _entries.TryRemove(year, out _);
        }

        // A cancelled HTTP request must not abort a shared build other callers are waiting on.
        return await BuildExclusiveAsync(year, CancellationToken.None);
    }

    public void Invalidate(int? year = null)
    {
        if (year.HasValue) _entries.TryRemove(year.Value, out _);
        else _entries.Clear();
    }

    public async Task RefreshAsync(int year, CancellationToken ct = default)
    {
        using var scope = scopeFactory.CreateScope();
        var dbContext = scope.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();
        await BuildExclusiveAsync(year, ct, dbContext, force: true);
    }

    public bool IsFresh(int year) =>
        _entries.TryGetValue(year, out var entry)
        && UtcNow() - entry.BuiltAt <= FreshForDuration;

    private async Task<WrappedPopulationStats> BuildExclusiveAsync(
        int year,
        CancellationToken ct,
        PlayerTrackerDbContext? dbContext = null,
        bool force = false)
    {
        var gate = _gates.GetOrAdd(year, _ => new SemaphoreSlim(1, 1));

        await gate.WaitAsync(ct);
        try
        {
            if (!force
                && _entries.TryGetValue(year, out var fresh)
                && UtcNow() - fresh.BuiltAt <= FreshForDuration)
            {
                return fresh.Stats;
            }

            WrappedPopulationStats stats;
            if (dbContext != null)
            {
                stats = await Build(dbContext, year, logger, ct);
            }
            else
            {
                using var scope = scopeFactory.CreateScope();
                var scoped = scope.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();
                stats = await Build(scoped, year, logger, ct);
            }

            _entries[year] = new Entry(stats, UtcNow());
            return stats;
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>
    /// Rebuilds a snapshot off the request path, in its own DI scope. Failures are logged and
    /// swallowed: the stale snapshot we just served is still a valid year-in-review.
    /// </summary>
    private void ScheduleRefresh(int year)
    {
        if (!_refreshing.TryAdd(year, 0))
        {
            return;
        }

        var refresh = Task.Run(async () =>
        {
            try
            {
                await RefreshAsync(year, CancellationToken.None);
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Background refresh of Wrapped population stats for {Year} failed.", year);
            }
            finally
            {
                _refreshing.TryRemove(year, out _);
            }
        });
        RefreshInFlight = refresh;
    }
}
