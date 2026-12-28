using System.Diagnostics;
using System.Security.Claims;
using api.GameSignIn;
using api.Recordings;
using api.RecordingStats;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Options;
using NodaTime;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsLockTests : IDisposable
{
    private readonly string directory = Path.Combine(Path.GetTempPath(), "recording-stats-lock-" + Guid.NewGuid().ToString("N"));
    public void Dispose() { if (Directory.Exists(directory)) Directory.Delete(directory, true); }

    [Fact]
    public async Task Failed_COMMIT_rolls_back_historical_closure_and_evidence_together_then_retry_can_establish_once()
    {
        var path = Path.Combine(directory, "stats.db");
        var store = new RecordingStatsStore(Options.Create(new RecordingStatsOptions { Path = path }));
        await store.ListAsync(7, 1, default);
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var end = Instant.FromUtc(2026, 11, 1, 0, 0);
        var now = Instant.FromUtc(2026, 12, 24, 0, 0);
        var match = new RecordingStatsRoundMatch("matched-inferred", "historical", CanonicalEndUtc: end);
        await using var reader = new SqliteConnection($"Data Source={path};Pooling=False");
        await reader.OpenAsync();
#pragma warning disable CA1849
        using var held = reader.BeginTransaction(deferred: true);
#pragma warning restore CA1849
        using var command = reader.CreateCommand();
        command.Transaction = held;
        command.CommandText = "SELECT COUNT(*) FROM RecordedRounds";
        Assert.Equal(0L, await command.ExecuteScalarAsync());
        var attempt = Task.Run(() => store.SaveAsync(parsed, 7, match, now, default));
        try
        {
            await Task.Delay(500);
            Assert.True(File.Exists(path + "-journal"));
            var error = await Assert.ThrowsAsync<RecordingRejectedException>(() => attempt);
            Assert.Equal(429, error.StatusCode);
        }
        finally
        {
            await held.DisposeAsync();
            try { await attempt; } catch (RecordingRejectedException) { }
        }
        command.Transaction = null;
        command.CommandText = "SELECT (SELECT COUNT(*) FROM RecordedRounds)+(SELECT COUNT(*) FROM Imports)+(SELECT COUNT(*) FROM Observations)";
        Assert.Equal(0L, await command.ExecuteScalarAsync());
        var accepted = await store.SaveAsync(parsed, 7, match, now, default);
        Assert.Equal("accepted", accepted.Outcome);
        command.CommandText = "SELECT COUNT(*) FROM RecordedRounds WHERE Closed=1";
        Assert.Equal(1L, await command.ExecuteScalarAsync());
        var late = await store.SaveAsync(parsed with { ContentHash = new string('d', 64) }, 8, match, now, default);
        Assert.Equal("ignored-too-late", late.Outcome);
    }

    [Fact]
    public async Task Busy_commit_rolls_back_receipt_and_observation_rows_already_written()
    {
        var path = Path.Combine(directory, "stats.db");
        var store = new RecordingStatsStore(Options.Create(new RecordingStatsOptions { Path = path }));
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var now = Instant.FromUtc(2026, 12, 24, 0, 0);
        var seed = await store.SaveAsync(parsed, 7, RecordingStatsRoundMatch.Unmatched, now, default);
        await using var readerConnection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString());
        await readerConnection.OpenAsync();
#pragma warning disable CA1849 // Explicit deferred read transaction must retain its SHARED lock.
        using var readTransaction = readerConnection.BeginTransaction(deferred: true);
#pragma warning restore CA1849
        using var read = readerConnection.CreateCommand();
        read.Transaction = readTransaction;
        read.CommandText = "SELECT COUNT(*) FROM Imports";
        Assert.Equal(1L, await read.ExecuteScalarAsync());
        var attempt = Task.Run(() => store.SaveAsync(parsed with { ContentHash = new string('c', 64) }, 7, RecordingStatsRoundMatch.Unmatched, now, default));
        try
        {
            await Task.Delay(500);
            Assert.True(File.Exists(path + "-journal"), "Rollback journal proves writes occurred before the blocked COMMIT.");
            var error = await Assert.ThrowsAsync<RecordingRejectedException>(() => attempt);
            Assert.Equal(429, error.StatusCode);
        }
        finally
        {
            await readTransaction.DisposeAsync();
            // Observe completion before disposing dependencies even if the journal assertion fails.
            try { await attempt; }
            catch (RecordingRejectedException) { }
        }
        Assert.Single(await store.ListAsync(7, 20, default));
        Assert.Equal(parsed.Observations.Count, (await store.ObservationsAsync(seed.Id, 7, -1, 500, default)).Count);
        await using var check = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString());
        await check.OpenAsync();
        using var count = check.CreateCommand();
        count.CommandText = "SELECT COUNT(*) FROM Observations";
        Assert.Equal((long)parsed.Observations.Count, await count.ExecuteScalarAsync());
    }

    [Theory]
    [InlineData("save")]
    [InlineData("delete")]
    [InlineData("get")]
    [InlineData("list")]
    [InlineData("observations")]
    [InlineData("http-get")]
    [InlineData("http-list")]
    [InlineData("http-observations")]
    public async Task External_exclusive_lock_returns_bounded_429_without_partial_writes_or_deletion(string operation)
    {
        var path = Path.Combine(directory, "stats.db");
        var store = new RecordingStatsStore(Options.Create(new RecordingStatsOptions { Path = path }));
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var now = Instant.FromUtc(2026, 12, 24, 0, 0);
        var seed = await store.SaveAsync(parsed, 7, RecordingStatsRoundMatch.Unmatched, now, default);
        await using var external = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false, DefaultTimeout = 2 }.ToString());
        await external.OpenAsync();
        using var command = external.CreateCommand();
        command.CommandText = "BEGIN EXCLUSIVE";
        await command.ExecuteNonQueryAsync();
        var started = Stopwatch.GetTimestamp();
        try
        {
            if (operation.StartsWith("http-", StringComparison.Ordinal))
            {
                // These are real store reads; the unused upload dependency is deliberately absent.
                var controller = new RecordingStatsController(null!, store)
                {
                    ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext
                    {
                        User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "7")], GameTokenAuthenticationHandler.SchemeName))
                    } }
                };
                var response = operation switch
                {
                    "http-get" => await controller.Get(Guid.Parse(seed.Id), default),
                    "http-list" => await controller.List(20, default),
                    _ => await controller.Observations(Guid.Parse(seed.Id), -1, 200, default)
                };
                Assert.Equal(429, Assert.IsType<ObjectResult>(response).StatusCode);
            }
            else
            {
                var error = await Assert.ThrowsAsync<RecordingRejectedException>(async () =>
                {
                    switch (operation)
                    {
                        case "save": await store.SaveAsync(parsed with { ContentHash = new string('b', 64) }, 7, RecordingStatsRoundMatch.Unmatched, now, default); break;
                        case "delete": await store.DeleteUploaderAsync(7, default); break;
                        case "get": await store.GetAsync(seed.Id, 7, default); break;
                        case "list": await store.ListAsync(7, 20, default); break;
                        case "observations": await store.ObservationsAsync(seed.Id, 7, -1, 200, default); break;
                    }
                });
                Assert.Equal(429, error.StatusCode);
            }
            Assert.True(Stopwatch.GetElapsedTime(started) < TimeSpan.FromSeconds(6), "Driver busy timeout must remain bounded.");
        }
        finally
        {
            command.CommandText = "ROLLBACK";
            await command.ExecuteNonQueryAsync();
        }
        Assert.Single(await store.ListAsync(7, 20, default));
        Assert.Equal(parsed.Observations.Count, (await store.ObservationsAsync(seed.Id, 7, -1, 500, default)).Count);
        Assert.True((await store.SaveAsync(parsed, 7, RecordingStatsRoundMatch.Unmatched, now, default)).Duplicate);
    }
}
