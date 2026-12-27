using api.Recordings;
using api.Recordings.Models;
using api.RecordingStats;
using api.tests.Recordings;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace api.tests.RecordingStats;

public sealed partial class RecordingStatsBackfillTests
{
    [Fact]
    public async Task Only_public_retained_BF1942_active_owners_are_eligible_and_bad_sources_do_not_stop_later_rows()
    {
        using var fixture = new RecordingFixture();
        for (var i = 0; i < 10; i++)
            await fixture.UploadAsync(RecordingStatsParserTests.Sample.Replace("No4", "weapon" + i, StringComparison.Ordinal));
        var rows = await fixture.Db.Recordings.OrderBy(r => r.Id).ToListAsync();
        rows[0].Visibility = RecordingVisibility.Unlisted;
        rows[1].Game = RecordingGames.Bfv;
        rows[2].FileMissing = true;
        File.Delete(fixture.Storage.RecordingPath(rows[3].Slug));
        await File.WriteAllBytesAsync(fixture.Storage.RecordingPath(rows[4].Slug), RecordingFixture.Kept(RecordingStatsParserTests.Sample));
        rows[5].Slug = "../escape!";
        rows[6].UploaderUserId = fixture.Other.Id;
        fixture.Other.IsActive = false;
        rows[7].UploaderUserId = fixture.Unlinked.Id;
        var link = fixture.Storage.RecordingPath(rows[8].Slug);
        File.Delete(link);
        File.CreateSymbolicLink(link, fixture.Storage.RecordingPath(rows[9].Slug));
        await fixture.Db.SaveChangesAsync();
        await using var services = Services(fixture, new() { ["RecordingStats:Backfill:DelayMilliseconds"] = "10" });
        var store = services.GetRequiredService<RecordingStatsStore>();
        await store.DeleteUploaderAsync(fixture.Unlinked.Id, default);
        // Prove the complete sweep does not write any primary metadata or aggregates.
        await fixture.Db.Database.ExecuteSqlRawAsync("PRAGMA query_only=ON");
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0));
            await WaitForCompletion(worker);
            Assert.Equal(10, worker.Status.Scanned);
            Assert.Equal(10, worker.Status.Processed);
            Assert.Equal(1, worker.Status.Imported);
            Assert.Equal(3, worker.Status.Ineligible);
            Assert.Equal(3, worker.Status.Missing);
            Assert.Equal(3, worker.Status.Rejected);
            Assert.Equal(1, worker.Status.Unmatched);
            Assert.Single(await store.ListAsync(fixture.Uploader.Id, 20, default));
            Assert.Empty(await store.ListAsync(fixture.Other.Id, 20, default));
            Assert.Empty(await store.ListAsync(fixture.Unlinked.Id, 20, default));
            Assert.DoesNotContain(Directory.GetFiles(fixture.Directory), p => p.EndsWith(".backfill", StringComparison.Ordinal));
        }
        finally { await worker.StopAsync(default); }
    }

    [Fact]
    public async Task Primary_rows_arriving_during_a_run_wait_for_the_next_finite_sweep()
    {
        using var fixture = new RecordingFixture();
        await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        var race = new BeforeServerRead(async () =>
            await fixture.UploadAsync(RecordingStatsParserTests.Sample.Replace("No4", "K98", StringComparison.Ordinal)));
        await using var services = Services(fixture, interceptor: race);
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0));
            await WaitForCompletion(worker);
            Assert.Equal(1, worker.Status.Scanned);
            Assert.Equal(1, worker.Status.UpperBoundId);
            Assert.Equal(2, await fixture.Db.Recordings.CountAsync());
            Assert.True(worker.TryStart(0));
            await WaitForCompletion(worker);
            Assert.Equal(1, worker.Status.Imported);
            Assert.Equal(1, worker.Status.AlreadyPresent);
        }
        finally { await worker.StopAsync(default); }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Cancel_and_host_shutdown_join_the_single_worker_and_preserve_completed_progress(bool shutdown)
    {
        using var fixture = new RecordingFixture();
        await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        await fixture.UploadAsync(RecordingStatsParserTests.Sample.Replace("No4", "K98", StringComparison.Ordinal));
        await using var services = Services(fixture, new() { ["RecordingStats:Backfill:DelayMilliseconds"] = "10000" });
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        Assert.True(worker.TryStart(0));
        Assert.False(worker.TryStart(0)); // No unbounded queued tasks before the host starts, either.
        await worker.StartAsync(default);
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            while (worker.Status.Imported == 0) await Task.Delay(10, timeout.Token);
            if (shutdown) await worker.StopAsync(timeout.Token);
            else worker.Cancel();
            await WaitForFinished(worker);
            Assert.Equal("cancelled", worker.Status.State);
            Assert.Equal(shutdown ? "shutdown" : "cancelled", worker.Status.StopReason);
            Assert.Equal(1, worker.Status.Imported);
            Assert.Equal(1, worker.Status.LastRecordingId);
            Assert.True(worker.Status.HasMore);
            Assert.Single(await services.GetRequiredService<RecordingStatsStore>().ListAsync(fixture.Uploader.Id, 20, default));
            if (shutdown) Assert.False(worker.TryStart(0));
        }
        finally { await worker.StopAsync(default); }
    }

    [Fact]
    public async Task Keyset_pages_do_not_materialize_the_entire_library_and_limited_runs_resume_after_a_full_page()
    {
        using var fixture = new RecordingFixture();
        for (var i = 0; i < 70; i++) fixture.Db.Recordings.Add(new Recording
        {
            Slug = RecordingStorage.NewSlug(), ContentHash = "missing-" + i, UploaderUserId = fixture.Uploader.Id,
            FileMissing = true, CreatedAt = fixture.Clock.Now, UpdatedAt = fixture.Clock.Now
        });
        await fixture.Db.SaveChangesAsync();
        await using var services = Services(fixture, new()
        {
            ["RecordingStats:Backfill:MaxRecordings"] = "65", ["RecordingStats:Backfill:DelayMilliseconds"] = "10"
        });
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0));
            await WaitForFinished(worker);
            Assert.Equal("limited", worker.Status.State);
            Assert.Equal(65, worker.Status.Missing);
            Assert.Equal(65, worker.Status.LastRecordingId);
            Assert.Equal(70, worker.Status.UpperBoundId);
            Assert.True(worker.TryStart(worker.Status.LastRecordingId));
            await WaitForCompletion(worker);
            Assert.Equal(5, worker.Status.Missing);
            Assert.False(worker.Status.HasMore);
        }
        finally { await worker.StopAsync(default); }
    }

    [Fact]
    public async Task A_real_SQLite_busy_lookup_is_retried_a_bounded_number_then_skipped_without_false_rejection()
    {
        using var fixture = new RecordingFixture();
        await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        await using var services = Services(fixture, new()
        {
            ["RecordingStats:Backfill:MaxBusyRetries"] = "1", ["RecordingStats:Backfill:RetryMilliseconds"] = "25"
        });
        var store = services.GetRequiredService<RecordingStatsStore>();
        await store.ListAsync(fixture.Uploader.Id, 1, default);
        await using var blocker = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Path.Combine(fixture.Directory, "stats.db"), Pooling = false }.ToString());
        await blocker.OpenAsync();
        using var command = blocker.CreateCommand();
        command.CommandText = "BEGIN EXCLUSIVE";
        await command.ExecuteNonQueryAsync();
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0));
            await WaitForCompletion(worker);
            Assert.Equal(1, worker.Status.BusyRetries);
            Assert.Equal(1, worker.Status.BusySkipped);
            Assert.Equal(0, worker.Status.Rejected);
            Assert.Equal(1, worker.Status.Processed);
        }
        finally
        {
            command.CommandText = "ROLLBACK";
            await command.ExecuteNonQueryAsync();
            await worker.StopAsync(default);
        }
    }

    [Theory]
    [InlineData("mismatched-hash")]
    [InlineData("malformed")]
    public async Task Bad_replacement_source_keeps_the_previous_receipt_and_observations(string corruption)
    {
        using var fixture = new RecordingFixture();
        var shared = await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        await using var services = Services(fixture);
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        var store = services.GetRequiredService<RecordingStatsStore>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0));
            await WaitForCompletion(worker);
            var before = Assert.Single(await store.ListAsync(fixture.Uploader.Id, 20, default));
            await File.WriteAllBytesAsync(fixture.Storage.RecordingPath(shared.Slug), corruption == "malformed"
                ? "not a recording"u8.ToArray() : RecordingFixture.Kept(RecordingStatsParserTests.Sample.Replace("No4", "K98", StringComparison.Ordinal)));
            Assert.True(worker.TryStart(0, true));
            await WaitForCompletion(worker);
            Assert.Equal(1, worker.Status.Rejected);
            Assert.Equal(0, worker.Status.Replaced);
            var after = await store.GetAsync(before.Id, fixture.Uploader.Id, default);
            Assert.Equal(before.ImportedAt, after!.ImportedAt);
            Assert.Equal(1, after.ObservationCounts["kill"]);
            Assert.Equal("No4", Assert.Single(await store.ObservationsAsync(before.Id, fixture.Uploader.Id, -1, 20, default)).Weapon);
        }
        finally { await worker.StopAsync(default); }
    }

    [Fact]
    public async Task Replacement_at_account_and_global_limits_subtracts_previous_rows_instead_of_double_charging()
    {
        using var fixture = new RecordingFixture();
        await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        await using var services = Services(fixture, new()
        { ["RecordingStats:MaxImportsPerAccount"] = "1", ["RecordingStats:MaxTotalObservations"] = "1" });
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0));
            await WaitForCompletion(worker);
            Assert.True(worker.TryStart(0, true));
            await WaitForCompletion(worker);
            Assert.Equal(1, worker.Status.Replaced);
            Assert.Equal(0, worker.Status.Imported);
        }
        finally { await worker.StopAsync(default); }
    }

    [Fact]
    public async Task Replacement_quota_failure_is_fatal_without_deleting_old_or_unrelated_data()
    {
        using var fixture = new RecordingFixture();
        await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        await using var services = Services(fixture, new() { ["RecordingStats:MaxTotalObservations"] = "1" });
        var store = services.GetRequiredService<RecordingStatsStore>();
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var old = await store.SaveAsync(parsed with { Observations = [] }, fixture.Uploader.Id, new("unmatched"), fixture.Clock.Now, default);
        var other = await store.SaveAsync(parsed, fixture.Other.Id, new("unmatched"), fixture.Clock.Now, default);
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0, true));
            await WaitForFinished(worker);
            Assert.Equal("failed", worker.Status.State);
            Assert.Equal("quota-exhausted", worker.Status.StopReason);
            Assert.NotNull(await store.GetAsync(old.Id, fixture.Uploader.Id, default));
            Assert.Empty(await store.ObservationsAsync(old.Id, fixture.Uploader.Id, -1, 20, default));
            Assert.NotNull(await store.GetAsync(other.Id, fixture.Other.Id, default));
            Assert.Equal(0, worker.Status.LastRecordingId); // resume never skips a fatal unprocessed row
        }
        finally { await worker.StopAsync(default); }
    }
}
