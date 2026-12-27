using api.PlayerTracking;
using api.Recordings;
using api.RecordingStats;
using api.tests.Recordings;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using NodaTime;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed partial class RecordingStatsBackfillTests
{
    [Fact]
    public async Task Registration_starts_an_idle_hosted_worker_without_importing_stored_recordings()
    {
        using var fixture = new RecordingFixture();
        await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        await using var services = Services(fixture);
        var worker = Assert.Single(services.GetServices<IHostedService>(), x => x.GetType().Name == "RecordingStatsBackfill");
        await worker.StartAsync(default);
        try
        {
            await Task.Delay(50);
            Assert.Empty(await services.GetRequiredService<RecordingStatsStore>().ListAsync(fixture.Uploader.Id, 20, default));
        }
        finally { await worker.StopAsync(default); }
    }

    [Fact]
    public async Task Manual_launch_imports_as_the_original_uploader_and_reruns_are_hash_duplicates()
    {
        using var fixture = new RecordingFixture();
        var shared = await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        var rowBefore = await fixture.Db.Recordings.AsNoTracking().SingleAsync();
        var bytesBefore = await File.ReadAllBytesAsync(fixture.Storage.RecordingPath(shared.Slug));
        await using var services = Services(fixture);
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0));
            await WaitForCompletion(worker);
            var store = services.GetRequiredService<RecordingStatsStore>();
            var receipt = Assert.Single(await store.ListAsync(fixture.Uploader.Id, 20, default));
            Assert.Empty(await store.ListAsync(fixture.Admin.Id, 20, default));
            Assert.Equal(rowBefore.ContentHash, receipt.ContentHash);
            Assert.Null(receipt.RoundMatch.RoundId);
            Assert.Equal(1, worker.Status.Imported);
            Assert.True(worker.TryStart(0));
            await WaitForCompletion(worker);
            Assert.Equal(1, worker.Status.AlreadyPresent);
            Assert.Equal(0, worker.Status.Imported);
            Assert.Single(await store.ListAsync(fixture.Uploader.Id, 20, default));
            Assert.Equal(bytesBefore, await File.ReadAllBytesAsync(fixture.Storage.RecordingPath(shared.Slug)));
            Assert.Equal(rowBefore.UpdatedAt, (await fixture.Db.Recordings.AsNoTracking().SingleAsync()).UpdatedAt);
        }
        finally { await worker.StopAsync(default); }
    }

    [Fact]
    public async Task Normal_rerun_skips_existing_owner_hash_before_opening_or_parsing_the_source()
    {
        using var fixture = new RecordingFixture();
        var shared = await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        await using var services = Services(fixture);
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0));
            await WaitForCompletion(worker);
            await File.WriteAllTextAsync(fixture.Storage.RecordingPath(shared.Slug), "malformed, must not parse on skip");
            Assert.True(worker.TryStart(0));
            await WaitForCompletion(worker);
            Assert.Equal(1, worker.Status.AlreadyPresent);
            Assert.Equal(0, worker.Status.Rejected);
            Assert.Single(await services.GetRequiredService<RecordingStatsStore>().ListAsync(fixture.Uploader.Id, 20, default));
        }
        finally { await worker.StopAsync(default); }
    }

    [Fact]
    public async Task Replace_reextracts_the_source_atomically_preserving_id_and_unrelated_imports()
    {
        using var fixture = new RecordingFixture();
        await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        await using var services = Services(fixture);
        var store = services.GetRequiredService<RecordingStatsStore>();
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var old = await store.SaveAsync(parsed with { Observations = [] }, fixture.Uploader.Id,
            new("unmatched"), fixture.Clock.Now, default);
        var other = await store.SaveAsync(parsed, fixture.Other.Id, new("unmatched"), fixture.Clock.Now, default);
        var native = await store.SaveAsync(parsed with { ContentHash = new string('a', 64) }, fixture.Uploader.Id,
            new("unmatched"), fixture.Clock.Now, default);
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0, true));
            await WaitForCompletion(worker);
            var updated = await store.GetAsync(old.Id, fixture.Uploader.Id, default);
            Assert.NotNull(updated);
            Assert.Equal(1, updated.ObservationCounts["kill"]);
            Assert.Single(await store.ObservationsAsync(old.Id, fixture.Uploader.Id, -1, 50, default));
            Assert.NotNull(await store.GetAsync(other.Id, fixture.Other.Id, default));
            Assert.NotNull(await store.GetAsync(native.Id, fixture.Uploader.Id, default));
            Assert.Equal(1, worker.Status.Replaced);
            Assert.Equal(0, worker.Status.AlreadyPresent);
        }
        finally { await worker.StopAsync(default); }
    }

    [Fact]
    public async Task A_bounded_run_can_continue_by_keyset_cursor_without_starving_later_sources()
    {
        using var fixture = new RecordingFixture();
        await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        await fixture.UploadAsync(RecordingStatsParserTests.Sample.Replace("No4", "K98", StringComparison.Ordinal));
        await using var services = Services(fixture, new() { ["RecordingStats:Backfill:MaxRecordings"] = "1" });
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0));
            await WaitForFinished(worker);
            Assert.Equal("limited", worker.Status.State);
            Assert.Equal(1, worker.Status.Processed);
            Assert.True(worker.Status.HasMore);
            var cursor = worker.Status.LastRecordingId;
            Assert.True(worker.TryStart(cursor));
            await WaitForCompletion(worker);
            Assert.Equal(1, worker.Status.Imported);
            Assert.Equal(2, (await services.GetRequiredService<RecordingStatsStore>().ListAsync(fixture.Uploader.Id, 20, default)).Count);
        }
        finally { await worker.StopAsync(default); }
    }

    private static async Task WaitForCompletion(RecordingStatsBackfill worker)
    {
        await WaitForFinished(worker);
        Assert.Equal("completed", worker.Status.State);
    }
    private static async Task WaitForFinished(RecordingStatsBackfill worker)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        while (worker.Status.State is "queued" or "running" || worker.Status.FinishedAt is null)
            await Task.Delay(10, timeout.Token);
    }

    private static ServiceProvider Services(RecordingFixture fixture, Dictionary<string, string?>? overrides = null,
        Microsoft.EntityFrameworkCore.Diagnostics.DbCommandInterceptor? interceptor = null)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddScoped(_ =>
        {
            var settings = new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(fixture.Connection);
            if (interceptor is not null) settings.AddInterceptors(interceptor);
            return new PlayerTrackerDbContext(settings.Options);
        });
        services.AddSingleton<IClock>(fixture.Clock);
        services.AddSingleton<IRecordingStorage>(fixture.Storage);
        services.AddRecordingStats(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["RecordingStats:Path"] = Path.Combine(fixture.Directory, "stats.db")
        }).AddInMemoryCollection(overrides ?? []).Build());
        return services.BuildServiceProvider(new ServiceProviderOptions { ValidateScopes = true });
    }
}
