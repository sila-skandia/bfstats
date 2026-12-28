using api.Recordings;
using api.RecordingStats;
using api.tests.Recordings;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;

namespace api.tests.RecordingStats;

public sealed partial class RecordingStatsBackfillTests
{
    [Fact]
    public async Task Late_backfill_replace_is_expected_ignored_not_reported_as_replaced_and_playback_still_publishes()
    {
        using var fixture = new RecordingFixture();
        await using var services = Services(fixture);
        var store = services.GetRequiredService<RecordingStatsStore>();
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var first = await store.SaveAsync(parsed, fixture.Uploader.Id, new("unmatched"), fixture.Clock.Now, default);
        fixture.Clock.Now += NodaTime.Duration.FromDays(14);
        // Sharing stays independent: no cutoff in the public replay uploader, and no new extraction consent implied.
        var shared = await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        Assert.True(File.Exists(fixture.Storage.RecordingPath(shared.Slug)));
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0, true));
            await WaitForCompletion(worker);
            Assert.Equal(0, worker.Status.Replaced);
            Assert.Equal(1, System.Text.Json.JsonSerializer.SerializeToElement(worker.Status).GetProperty("IgnoredTooLate").GetInt32());
            Assert.Equal(1, worker.Status.Processed);
            Assert.Equal(first.ImportedAt, (await store.GetAsync(first.Id, fixture.Uploader.Id, default))!.ImportedAt);
            Assert.Single(await store.ObservationsAsync(first.Id, fixture.Uploader.Id, -1, 20, default));
            Assert.True(File.Exists(fixture.Storage.RecordingPath(shared.Slug)));
            Assert.Single(fixture.Db.Recordings);
        }
        finally { await worker.StopAsync(default); }
    }

    [Theory]
    [InlineData(null)]
    [InlineData("bf1942")]
    public async Task Replacement_rolls_back_mod_receipt_and_deleted_rows_when_a_real_SQLite_insert_fails(string? oldMod)
    {
        using var fixture = new RecordingFixture();
        await using var services = Services(fixture);
        var store = services.GetRequiredService<RecordingStatsStore>();
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var old = await store.SaveAsync(parsed with { Mod = oldMod }, fixture.Uploader.Id, new("unmatched"), fixture.Clock.Now, default);
        await using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Path.Combine(fixture.Directory, "stats.db"), Pooling = false }.ToString());
        await connection.OpenAsync();
        using var trigger = connection.CreateCommand();
        trigger.CommandText = """
            CREATE TRIGGER fail_replacement_insert BEFORE INSERT ON Observations WHEN NEW.Weapon='Replacement'
            BEGIN SELECT RAISE(ABORT,'synthetic insert failure'); END
            """;
        await trigger.ExecuteNonQueryAsync();
        var changed = parsed with { Mod = "dc", Observations = [parsed.Observations[0] with { Weapon = "Replacement" }] };
        await Assert.ThrowsAsync<SqliteException>(() => store.SaveStoredAsync(changed, fixture.Uploader.Id,
            new("unmatched"), fixture.Clock.Now + NodaTime.Duration.FromSeconds(1), true, default));
        var receipt = await store.GetAsync(old.Id, fixture.Uploader.Id, default);
        Assert.Equal(old.ImportedAt, receipt!.ImportedAt);
        Assert.Equal(oldMod, receipt.Mod);
        using var verify = connection.CreateCommand();
        verify.CommandText = "SELECT (SELECT COUNT(*) FROM Imports WHERE Mod IS $mod)+(SELECT COUNT(*) FROM Observations WHERE Mod IS $mod)";
        verify.Parameters.AddWithValue("$mod", (object?)oldMod ?? DBNull.Value);
        Assert.Equal(2L, await verify.ExecuteScalarAsync());
        Assert.Equal("No4", Assert.Single(await store.ObservationsAsync(old.Id, fixture.Uploader.Id, -1, 20, default)).Weapon);
        Assert.Single(await store.ListAsync(fixture.Uploader.Id, 20, default));
    }

    [Fact]
    public async Task Explicit_replace_rereads_original_mod_while_default_skip_retains_unknown_and_preserves_other_rows_and_tombstones()
    {
        using var fixture = new RecordingFixture();
        var source = RecordingStatsModTests.Sample(" DC ");
        var shared = await fixture.UploadAsync(source);
        await using var services = Services(fixture);
        var store = services.GetRequiredService<RecordingStatsStore>();
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(source), new(), default);
        var old = await store.SaveAsync(parsed with { Mod = null }, fixture.Uploader.Id, new("unmatched"), fixture.Clock.Now, default);
        var other = await store.SaveAsync(parsed with { Mod = "xpack2" }, fixture.Other.Id, new("unmatched"), fixture.Clock.Now, default);
        await store.DeleteUploaderAsync(999, default);
        var original = await File.ReadAllBytesAsync(fixture.Storage.RecordingPath(shared.Slug));
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            await File.WriteAllTextAsync(fixture.Storage.RecordingPath(shared.Slug), "must fast skip without parsing");
            Assert.True(worker.TryStart(0));
            await WaitForCompletion(worker);
            Assert.Equal(1, worker.Status.AlreadyPresent);
            Assert.Null((await store.GetAsync(old.Id, fixture.Uploader.Id, default))!.Mod);
            await File.WriteAllBytesAsync(fixture.Storage.RecordingPath(shared.Slug), original);
            Assert.True(worker.TryStart(0, true));
            await WaitForCompletion(worker);
            Assert.Equal(1, worker.Status.Replaced);
            var updated = (await store.GetAsync(old.Id, fixture.Uploader.Id, default))!;
            Assert.Equal(old.Id, updated.Id);
            Assert.Equal(old.ContentHash, updated.ContentHash);
            Assert.Equal("dc", updated.Mod);
            Assert.Equal("dc", Assert.Single(await store.ObservationsAsync(old.Id, fixture.Uploader.Id, -1, 50, default)).Mod);
            Assert.Equal(other.Mod, (await store.GetAsync(other.Id, fixture.Other.Id, default))!.Mod);
            Assert.Equal(other.ImportedAt, (await store.GetAsync(other.Id, fixture.Other.Id, default))!.ImportedAt);
            await using var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Path.Combine(fixture.Directory, "stats.db"), Pooling = false }.ToString());
            await db.OpenAsync();
            using var verify = db.CreateCommand();
            verify.CommandText = "SELECT Mod FROM Imports WHERE Id=$id";
            verify.Parameters.AddWithValue("$id", old.Id);
            Assert.Equal("dc", await verify.ExecuteScalarAsync());
            verify.CommandText = "SELECT Mod FROM Observations WHERE ImportId=$id";
            Assert.Equal("dc", await verify.ExecuteScalarAsync());
            verify.CommandText = "SELECT UserId FROM DeletedUploaders";
            Assert.Equal(999L, await verify.ExecuteScalarAsync());
        }
        finally { await worker.StopAsync(default); }
    }

    [Fact]
    public async Task Importer_rejects_expected_hash_mismatch_and_cancellation_without_replacing_previous_stats()
    {
        using var fixture = new RecordingFixture();
        await using var services = Services(fixture);
        var store = services.GetRequiredService<RecordingStatsStore>();
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var old = await store.SaveAsync(parsed, fixture.Uploader.Id, new("unmatched"), fixture.Clock.Now, default);
        await using var scope = services.CreateAsyncScope();
        var importer = scope.ServiceProvider.GetRequiredService<RecordingStatsService>();
        var error = await Assert.ThrowsAsync<RecordingRejectedException>(() => importer.ImportStoredAsync(
            RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), fixture.Uploader.Id, new string('a', 64), true, _ => Task.CompletedTask, default));
        Assert.Equal(400, error.StatusCode);
        using var cancellation = new CancellationTokenSource();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => importer.ImportStoredAsync(
            RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), fixture.Uploader.Id, parsed.ContentHash, true,
            _ => cancellation.CancelAsync(), cancellation.Token));
        Assert.Equal(old.ImportedAt, (await store.GetAsync(old.Id, fixture.Uploader.Id, default))!.ImportedAt);
        Assert.Equal("No4", Assert.Single(await store.ObservationsAsync(old.Id, fixture.Uploader.Id, -1, 20, default)).Weapon);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Erased_uploader_tombstone_wins_over_existing_hash_even_when_primary_owner_is_still_active(bool replace)
    {
        using var fixture = new RecordingFixture();
        await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        await using var services = Services(fixture);
        var store = services.GetRequiredService<RecordingStatsStore>();
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        await store.SaveAsync(parsed, fixture.Uploader.Id, new("unmatched"), fixture.Clock.Now, default);
        await store.DeleteUploaderAsync(fixture.Uploader.Id, default);
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0, replace));
            await WaitForCompletion(worker);
            Assert.True(fixture.Uploader.IsActive);
            Assert.Equal(1, worker.Status.Rejected);
            Assert.Equal(0, worker.Status.Imported + worker.Status.Replaced + worker.Status.AlreadyPresent);
            Assert.Empty(await store.ListAsync(fixture.Uploader.Id, 20, default));
        }
        finally { await worker.StopAsync(default); }
    }
}
