using System.Reflection;
using System.Runtime.Loader;
using System.Text.Json;
using api.RecordingStats;
using api.RecordingStats.Models;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Options;
using NodaTime;
using NodaTime.Serialization.SystemTextJson;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsIndependentConnectionTests : IDisposable
{
    private readonly string directory = Path.Combine(Path.GetTempPath(), "recording-stats-independent-" + Guid.NewGuid().ToString("N"));
    public void Dispose() { if (Directory.Exists(directory)) Directory.Delete(directory, true); }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Independent_gates_cannot_race_account_or_global_observation_quota(bool accountQuota)
    {
        var path = Path.Combine(directory, "stats.db");
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var settings = new RecordingStatsOptions
        {
            Path = path,
            MaxImportsPerAccount = accountQuota ? 1 : 1000,
            MaxTotalObservations = accountQuota ? 1_000_000 : parsed.Observations.Count
        };
        var store = new RecordingStatsStore(Options.Create(settings));
        await store.ListAsync(7, 1, default); // Initialize before taking the external reservation.
        using var first = new IndependentStore(settings, parsed);
        using var second = new IndependentStore(settings, parsed with { ContentHash = new string('b', 64) });
        Assert.NotSame(first.StoreType, second.StoreType); // Independent api copies => independent static Gates.
        await using var external = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false, DefaultTimeout = 2 }.ToString());
        await external.OpenAsync();
#pragma warning disable CA1849 // Need SQLite's explicit non-deferred overload, not DbConnection's default.
        using var reservation = external.BeginTransaction(deferred: false);
#pragma warning restore CA1849
        using var entered = new CountdownEvent(2);
        Task<int> Start(IndependentStore candidate) => Task.Factory.StartNew(async () =>
        {
            entered.Signal();
            return await candidate.SaveAsync(accountQuota ? 7 : candidate == first ? 7 : 8);
        }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default).Unwrap();
#pragma warning disable CA2025 // Both independent-context tasks are joined in finally before their stores are disposed.
        var attempt1 = Start(first);
        var attempt2 = Start(second);
#pragma warning restore CA2025
        int[] statuses;
        try
        {
            Assert.True(entered.Wait(TimeSpan.FromSeconds(5)));
            // The external RESERVED lock admits old quota reads but blocks late writes.
            // BEGIN IMMEDIATE before reads prevents either quota check getting ahead.
            await Task.Delay(600);
            await reservation.CommitAsync();
            statuses = await Task.WhenAll(attempt1, attempt2);
        }
        finally
        {
            await reservation.DisposeAsync();
            await Task.WhenAll(attempt1, attempt2);
        }
        Assert.Equal([200, 507], statuses.Order().ToArray());
        var receipts = (await store.ListAsync(7, 50, default)).Concat(await store.ListAsync(8, 50, default)).ToArray();
        Assert.Single(receipts);
        await using var check = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString());
        await check.OpenAsync();
        using var count = check.CreateCommand();
        count.CommandText = "SELECT COUNT(*) FROM Observations";
        Assert.Equal((long)parsed.Observations.Count, await count.ExecuteScalarAsync());
    }

    [Fact]
    public async Task Competing_historical_first_imports_have_independent_gates_but_only_one_adds_evidence()
    {
        var path = Path.Combine(directory, "stats.db");
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var settings = new RecordingStatsOptions { Path = path };
        var store = new RecordingStatsStore(Options.Create(settings));
        await store.ListAsync(7, 1, default);
        var match = new RecordingStatsRoundMatch("matched-inferred", "old-round", CanonicalEndUtc: Instant.FromUtc(2026, 11, 1, 0, 0));
        using var first = new IndependentStore(settings, parsed, match);
        using var second = new IndependentStore(settings, parsed with { ContentHash = new string('e', 64) }, match);
        Assert.NotSame(first.StoreType, second.StoreType);
        await using var external = new SqliteConnection($"Data Source={path};Pooling=False;Default Timeout=2");
        await external.OpenAsync();
#pragma warning disable CA1849
        using var reservation = external.BeginTransaction(deferred: false);
#pragma warning restore CA1849
        using var entered = new CountdownEvent(2);
        Task<int> Start(IndependentStore candidate, int user) => Task.Factory.StartNew(async () =>
        {
            entered.Signal();
            return await candidate.SaveAsync(user);
        }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default).Unwrap();
#pragma warning disable CA2025 // Both contenders joined before independent contexts and lock are disposed.
        var one = Start(first, 7);
        var two = Start(second, 8);
#pragma warning restore CA2025
        try
        {
            Assert.True(entered.Wait(TimeSpan.FromSeconds(5)));
            await Task.Delay(600);
            await reservation.CommitAsync();
            var statuses = await Task.WhenAll(one, two);
            Assert.Equal([200, 200], statuses);
        }
        finally
        {
            await reservation.DisposeAsync();
            await Task.WhenAll(one, two);
        }
        Assert.Equal(new[] { "accepted", "ignored-too-late" }, new[] { first.Outcome, second.Outcome }.Order().ToArray());
        using var count = external.CreateCommand();
        count.CommandText = "SELECT COUNT(*) FROM Observations";
        Assert.Equal((long)parsed.Observations.Count, await count.ExecuteScalarAsync());
        count.CommandText = "SELECT COUNT(*) FROM RecordedRounds WHERE Closed=1";
        Assert.Equal(1L, await count.ExecuteScalarAsync());
    }

    // Assembly-load contexts share Microsoft.Data.Sqlite but deliberately load api twice.
    // This exercises the real SaveAsync implementation with independent static admission gates,
    // not a hand-written equivalent SQL algorithm and not same-gate sequential calls.
    private sealed class IndependentStore : IDisposable
    {
        private readonly AssemblyLoadContext context = new("recording-stats-" + Guid.NewGuid().ToString("N"), isCollectible: true);
        private readonly object store;
        private readonly object parsed;
        private readonly object match;
        public Type StoreType { get; }
        public string? Outcome { get; private set; }

        public IndependentStore(RecordingStatsOptions settings, ParsedRecordingStats source, RecordingStatsRoundMatch? sourceMatch = null)
        {
            var assembly = context.LoadFromAssemblyPath(typeof(RecordingStatsStore).Assembly.Location);
            StoreType = assembly.GetType(typeof(RecordingStatsStore).FullName!, throwOnError: true)!;
            var optionsType = assembly.GetType(typeof(RecordingStatsOptions).FullName!, throwOnError: true)!;
            var copiedOptions = JsonSerializer.Deserialize(JsonSerializer.Serialize(settings), optionsType)!;
            var options = typeof(Options).GetMethod(nameof(Options.Create))!.MakeGenericMethod(optionsType).Invoke(null, [copiedOptions])!;
            store = Activator.CreateInstance(StoreType, options)!;
            parsed = JsonSerializer.Deserialize(JsonSerializer.Serialize(source), assembly.GetType(typeof(ParsedRecordingStats).FullName!, true)!)!;
            var json = new JsonSerializerOptions().ConfigureForNodaTime(DateTimeZoneProviders.Tzdb);
            match = JsonSerializer.Deserialize(JsonSerializer.Serialize(sourceMatch ?? RecordingStatsRoundMatch.Unmatched, json),
                assembly.GetType(typeof(RecordingStatsRoundMatch).FullName!, true)!, json)!;
        }

        public async Task<int> SaveAsync(int user)
        {
            try
            {
                var task = (Task)StoreType.GetMethod(nameof(RecordingStatsStore.SaveAsync))!.Invoke(store,
                    [parsed, user, match, Instant.FromUtc(2026, 12, 24, 0, 0), CancellationToken.None])!;
                await task;
                var receipt = task.GetType().GetProperty("Result")!.GetValue(task)!;
                Outcome = (string)receipt.GetType().GetProperty("Outcome")!.GetValue(receipt)!;
                return 200;
            }
            catch (Exception ex)
            {
                var actual = ex is TargetInvocationException { InnerException: { } inner } ? inner : ex;
                if (actual.GetType().FullName == "api.Recordings.RecordingRejectedException")
                    return (int)actual.GetType().GetProperty("StatusCode")!.GetValue(actual)!;
                throw;
            }
        }
        public void Dispose() => context.Unload();
    }
}
