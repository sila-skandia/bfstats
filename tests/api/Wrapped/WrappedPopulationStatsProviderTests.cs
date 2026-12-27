using api.Data.Entities;
using api.PlayerTracking;
using api.Wrapped;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NSubstitute;

namespace api.tests.Wrapped;

/// <summary>
/// The on-demand Wrapped endpoint used to rebuild the population snapshot on the request path
/// every time the 1-hour TTL expired (~28s in production). These pin the cache behaviour that
/// keeps that build off requests: single-flight, serve-stale-refresh-behind, invalidate.
/// </summary>
public class WrappedPopulationStatsProviderTests : IDisposable
{
    private readonly SqliteConnection _connection;
    private readonly ServiceProvider _services;
    private readonly WrappedPopulationStatsProvider _provider;
    private int _builds;

    public WrappedPopulationStatsProviderTests()
    {
        _connection = new SqliteConnection("Filename=:memory:");
        _connection.Open();

        var services = new ServiceCollection();
        services.AddDbContext<PlayerTrackerDbContext>(o => o.UseSqlite(_connection));
        _services = services.BuildServiceProvider();

        using (var seed = _services.CreateScope())
        {
            var db = seed.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();
            db.Database.EnsureCreated();
            db.PlayerStatsMonthly.Add(new PlayerStatsMonthly
            {
                PlayerName = "Ace",
                Year = 2026,
                Month = 6,
                TotalRounds = 10,
                TotalKills = 40,
                TotalDeaths = 10,
                TotalScore = 400,
                TotalPlayTimeMinutes = 120
            });
            db.SaveChanges();
        }

        _provider = new WrappedPopulationStatsProvider(
            _services.GetRequiredService<IServiceScopeFactory>(),
            Substitute.For<ILogger<WrappedPopulationStatsProvider>>())
        {
            Build = async (db, year, logger, ct) =>
            {
                Interlocked.Increment(ref _builds);
                return await WrappedPopulationStatsBuilder.BuildAsync(db, year, logger, ct);
            }
        };
    }

    public void Dispose()
    {
        _services.Dispose();
        _connection.Dispose();
    }

    [Fact]
    public async Task GetAsync_BuildsOnceAndReusesTheSnapshot()
    {
        var first = await _provider.GetAsync(2026);
        var second = await _provider.GetAsync(2026);

        Assert.Same(first, second);
        Assert.Equal(1, _builds);
        Assert.True(_provider.IsFresh(2026));
        Assert.Equal([40], first.GlobalKillsAsc);
    }

    [Fact]
    public async Task GetAsync_SharesOneBuildAcrossConcurrentCallers()
    {
        var started = new TaskCompletionSource();
        var release = new TaskCompletionSource();
        _provider.Build = async (db, year, logger, ct) =>
        {
            Interlocked.Increment(ref _builds);
            started.TrySetResult();
            await release.Task;
            return await WrappedPopulationStatsBuilder.BuildAsync(db, year, logger, ct);
        };

        var first = _provider.GetAsync(2026);
        var second = _provider.GetAsync(2026);
        await started.Task;
        release.TrySetResult();

        var results = await Task.WhenAll(first, second);

        Assert.Same(results[0], results[1]);
        Assert.Equal(1, _builds);
    }

    [Fact]
    public async Task GetAsync_ServesStaleAndRefreshesBehind()
    {
        var now = DateTimeOffset.UtcNow;
        _provider.UtcNow = () => now;
        _provider.FreshForDuration = TimeSpan.FromMinutes(1);
        _provider.RetainForDuration = TimeSpan.FromHours(12);

        var first = await _provider.GetAsync(2026);
        Assert.Equal(1, _builds);

        var refreshStarted = new TaskCompletionSource();
        var refreshRelease = new TaskCompletionSource();
        _provider.Build = async (db, year, logger, ct) =>
        {
            Interlocked.Increment(ref _builds);
            refreshStarted.TrySetResult();
            await refreshRelease.Task.WaitAsync(ct);
            return await WrappedPopulationStatsBuilder.BuildAsync(db, year, logger, ct);
        };

        _provider.UtcNow = () => now + TimeSpan.FromMinutes(2);
        var stale = await _provider.GetAsync(2026);

        Assert.Same(first, stale);
        Assert.Equal(1, _builds);
        await refreshStarted.Task;
        Assert.False(_provider.IsFresh(2026));

        refreshRelease.TrySetResult();
        await _provider.RefreshInFlight;

        Assert.Equal(2, _builds);
        Assert.True(_provider.IsFresh(2026));
        var refreshed = await _provider.GetAsync(2026);
        Assert.NotSame(first, refreshed);
        Assert.Equal([40], refreshed.GlobalKillsAsc);
    }

    [Fact]
    public async Task Invalidate_ForcesTheNextCallerToRebuild()
    {
        var first = await _provider.GetAsync(2026);
        _provider.Invalidate(2026);
        Assert.False(_provider.IsFresh(2026));

        var second = await _provider.GetAsync(2026);

        Assert.NotSame(first, second);
        Assert.Equal(2, _builds);
    }

    [Fact]
    public async Task FailedBuild_IsNotCached()
    {
        _provider.Build = (_, _, _, _) => throw new InvalidOperationException("boom");

        await Assert.ThrowsAsync<InvalidOperationException>(() => _provider.GetAsync(2026));
        Assert.False(_provider.IsFresh(2026));

        _provider.Build = async (db, year, logger, ct) =>
        {
            Interlocked.Increment(ref _builds);
            return await WrappedPopulationStatsBuilder.BuildAsync(db, year, logger, ct);
        };

        var recovered = await _provider.GetAsync(2026);
        Assert.Equal(1, _builds);
        Assert.Equal([40], recovered.GlobalKillsAsc);
    }

    [Fact]
    public async Task RefreshAsync_ReplacesTheCachedSnapshot()
    {
        var first = await _provider.GetAsync(2026);
        await _provider.RefreshAsync(2026, CancellationToken.None);
        var second = await _provider.GetAsync(2026);

        Assert.NotSame(first, second);
        Assert.Equal(2, _builds);
        Assert.True(_provider.IsFresh(2026));
    }
}
