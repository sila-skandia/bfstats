using System.Data.Common;
using api.Recordings.Models;
using api.RecordingStats;
using api.tests.Recordings;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;

namespace api.tests.RecordingStats;

public sealed partial class RecordingStatsBackfillTests
{
    [Theory]
    [InlineData("deactivate")]
    [InlineData("unlist")]
    [InlineData("erase")]
    public async Task Mutable_owner_and_public_scope_are_revalidated_after_parse_before_the_side_store_commit(string change)
    {
        using var fixture = new RecordingFixture();
        await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        ServiceProvider? services = null;
        var race = new BeforeServerRead(async () =>
        {
            if (change == "erase")
                await services!.GetRequiredService<RecordingStatsStore>().DeleteUploaderAsync(fixture.Uploader.Id, default);
            if (change == "deactivate")
                await fixture.Db.Users.Where(u => u.Id == fixture.Uploader.Id).ExecuteUpdateAsync(s => s.SetProperty(u => u.IsActive, false));
            if (change == "unlist")
                await fixture.Db.Recordings.ExecuteUpdateAsync(s => s.SetProperty(r => r.Visibility, RecordingVisibility.Unlisted));
        });
        await using var provider = Services(fixture, interceptor: race);
        services = provider;
        var worker = services.GetRequiredService<RecordingStatsBackfill>();
        await worker.StartAsync(default);
        try
        {
            Assert.True(worker.TryStart(0, true));
            await WaitForCompletion(worker);
            Assert.True(race.Fired);
            Assert.Equal(0, worker.Status.Imported);
            Assert.Empty(await services.GetRequiredService<RecordingStatsStore>().ListAsync(fixture.Uploader.Id, 20, default));
        }
        finally { await worker.StopAsync(default); }
    }
}

internal sealed class BeforeServerRead(Func<Task> action) : DbCommandInterceptor
{
    public bool Fired { get; private set; }
    public override async ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(DbCommand command,
        CommandEventData eventData, InterceptionResult<DbDataReader> result, CancellationToken cancellationToken = default)
    {
        if (!Fired && command.CommandText.Contains("FROM \"Servers\"", StringComparison.Ordinal))
        {
            Fired = true;
            await action();
        }
        return result;
    }
}
