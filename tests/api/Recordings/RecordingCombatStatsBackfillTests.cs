using System.Data.Common;
using System.Text.Json;
using api.PlayerTracking;
using api.Recordings;
using api.Recordings.Models;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace api.tests.Recordings;

public sealed class RecordingCombatStatsBackfillTests : IDisposable
{
    private readonly RecordingFixture fixture = new();

    public void Dispose() => fixture.Dispose();

    [Fact]
    public async Task Backfill_resumes_at_its_cursor_and_retries_bad_files_next_sweep()
    {
        var corruptText = RecordingFixture.Midway("corrupt");
        var corrupt = await fixture.UploadAsync(corruptText);
        var mismatch = await fixture.UploadAsync(RecordingFixture.Midway("mismatch"));
        for (var i = 0; i < RecordingCombatStatsBackfill.MaxFilesPerBatch; i++)
            await fixture.UploadAsync(RecordingFixture.Midway($"batch-{i}"));
        await ResetStatsAsync();
        var corruptPath = fixture.Storage.RecordingPath(corrupt.Slug);
        await File.WriteAllTextAsync(corruptPath, "not a recording");
        await File.WriteAllBytesAsync(fixture.Storage.RecordingPath(mismatch.Slug), RecordingFixture.Kept(corruptText));

        var plan = new BatchQueryPlan();
        using var services = TestServices(plan);
        using var backfill = Service(services);
        var cursor = await backfill.BackfillBatchAsync(0, default);

        Assert.NotNull(cursor);
        Assert.Contains("USING INDEX IX_Recordings_Game_FileMissing_Id (Game=? AND FileMissing=? AND Id>?)",
            Assert.Single(plan.Steps), StringComparison.Ordinal);
        Assert.Equal(RecordingCombatStatsBackfill.MaxFilesPerBatch - 2,
            await fixture.Db.Recordings.CountAsync(r => r.CombatStatsJson != null));
        Assert.Null(await backfill.BackfillBatchAsync(cursor.Value, default));
        Assert.Equal(RecordingCombatStatsBackfill.MaxFilesPerBatch,
            await fixture.Db.Recordings.CountAsync(r => r.CombatStatsJson != null));
        Assert.Null((await RowAsync(corrupt.Slug)).CombatStatsJson);
        Assert.Null((await RowAsync(mismatch.Slug)).CombatStatsJson);

        await File.WriteAllBytesAsync(corruptPath, RecordingFixture.Kept(corruptText));
        Assert.Null(await backfill.BackfillBatchAsync(0, default));
        Assert.NotNull((await RowAsync(corrupt.Slug)).CombatStatsJson);
        Assert.Null((await RowAsync(mismatch.Slug)).CombatStatsJson);
    }

    [Fact]
    public async Task Backfill_leaves_other_games_and_missing_rows_alone_and_preserves_unlisted_access()
    {
        var unlistedText = RecordingFixture.Midway("unlisted").Replace(
            """{"k":"end","t":883.029}""",
            """
            {"k":"e","t":300,"e":"score","kind":3,"pid":8,"victim":9,"weaponName":"M1 Garand"}
            {"k":"end","t":883.029}
            """, StringComparison.Ordinal);
        var unlisted = await fixture.UploadAsync(unlistedText,
            RecordingFixture.Meta() with { Visibility = "unlisted" });
        var legacy = await fixture.UploadAsync(RecordingFixture.Midway("legacy")
            .Replace("\"v\":5", "\"v\":2", StringComparison.Ordinal));
        var bfv = await fixture.UploadAsync(RecordingFixture.HueCity());
        var missing = await fixture.UploadAsync(RecordingFixture.Midway("marked missing"));
        var already = await fixture.UploadAsync(RecordingFixture.Midway("already checked"));
        await ResetStatsAsync();
        await fixture.Db.Recordings.Where(r => r.Slug == missing.Slug)
            .ExecuteUpdateAsync(set => set.SetProperty(r => r.FileMissing, true));
        await fixture.Db.Recordings.Where(r => r.Slug == already.Slug)
            .ExecuteUpdateAsync(set => set.SetProperty(r => r.CombatStatsJson, "null"));

        using var services = TestServices();
        using var backfill = Service(services);
        Assert.Null(await backfill.BackfillBatchAsync(0, default));

        var after = await RowAsync(unlisted.Slug);
        Assert.Equal(RecordingVisibility.Unlisted, after.Visibility);
        var json = Assert.IsType<string>(after.CombatStatsJson);
        Assert.Equal("null", (await RowAsync(legacy.Slug)).CombatStatsJson);
        Assert.Equal("null", (await RowAsync(already.Slug)).CombatStatsJson);
        Assert.Null((await RowAsync(bfv.Slug)).CombatStatsJson);
        Assert.Null((await RowAsync(missing.Slug)).CombatStatsJson);
        var feed = await fixture.Service.ListAsync(null, 1, 24, RecordingFilter.None, null, default);
        Assert.DoesNotContain(feed.Items, card => card.Slug == unlisted.Slug);
        Assert.NotNull(await fixture.Service.GetAsync(unlisted.Slug, null, default));
        var stats = Assert.IsType<RecordingCombatStatsDto>(JsonSerializer.Deserialize<RecordingCombatStatsDto>(json));
        Assert.Equal(new RecordingWeaponKillsDto("M1 Garand", 1), Assert.Single(stats.Weapons));
        Assert.Equal("skandia", Assert.Single(stats.Players).Player);
    }

    private Task<int> ResetStatsAsync() =>
        fixture.Db.Recordings.ExecuteUpdateAsync(set => set.SetProperty(r => r.CombatStatsJson, (string?)null));

    private Task<Recording> RowAsync(string slug) =>
        fixture.Db.Recordings.AsNoTracking().SingleAsync(r => r.Slug == slug);

    private ServiceProvider TestServices(params IInterceptor[] interceptors) => new ServiceCollection()
        .AddDbContext<PlayerTrackerDbContext>(options => options.UseSqlite(fixture.Connection).AddInterceptors(interceptors))
        .BuildServiceProvider();

    private RecordingCombatStatsBackfill Service(ServiceProvider services) =>
        new(services.GetRequiredService<IServiceScopeFactory>(), fixture.Storage, fixture.Options,
            NullLogger<RecordingCombatStatsBackfill>.Instance);

    private sealed class BatchQueryPlan : DbCommandInterceptor
    {
        public List<string> Steps { get; } = [];

        public override async ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(
            DbCommand command, CommandEventData eventData, InterceptionResult<DbDataReader> result, CancellationToken ct = default)
        {
            if (!command.CommandText.StartsWith("SELECT", StringComparison.Ordinal)) return result;
            // Plan EF's exact parameterized SELECT using the same SQLite connection.
            await using var explain = command.Connection!.CreateCommand();
#pragma warning disable CA2100
            explain.CommandText = "EXPLAIN QUERY PLAN " + command.CommandText;
#pragma warning restore CA2100
            foreach (DbParameter parameter in command.Parameters)
            {
                var copy = explain.CreateParameter();
                copy.ParameterName = parameter.ParameterName;
                copy.Value = parameter.Value;
                explain.Parameters.Add(copy);
            }
            await using var reader = await explain.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct)) Steps.Add(reader.GetString(3));
            return result;
        }
    }
}
