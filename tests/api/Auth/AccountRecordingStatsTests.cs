using api.Auth;
using api.PlayerTracking;
using api.Recordings;
using api.RecordingStats;
using api.tests.RecordingStats;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using NodaTime;

namespace api.tests.Auth;

[Collection("RecordingStats")]
public sealed class AccountRecordingStatsTests
{
    [Fact]
    public async Task AccountErasure_RemovesPrivateObservations_AndBlocksLateUploadCommits()
    {
        var folder = Path.Combine(Path.GetTempPath(), "account-recording-stats-" + Guid.NewGuid().ToString("N"));
        try
        {
            await using var connection = new SqliteConnection("Data Source=:memory:");
            await connection.OpenAsync();
            await using var db = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(connection).Options);
            await db.Database.EnsureCreatedAsync();
            var user = new User { Email = "erasure@example.invalid", IsActive = true };
            db.Users.Add(user);
            await db.SaveChangesAsync();
            var store = new RecordingStatsStore(Options.Create(new RecordingStatsOptions { Path = Path.Combine(folder, "stats.db") }));
            var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
            var receipt = await store.SaveAsync(parsed, user.Id, RecordingStatsRoundMatch.Unmatched, SystemClock.Instance.GetCurrentInstant(), default);
            using var provider = new ServiceCollection().AddSingleton(store).BuildServiceProvider();
            var service = ActivatorUtilities.CreateInstance<AccountService>(provider, db, NullLogger<AccountService>.Instance);

            Assert.NotNull(await service.DeleteAsync(user.Id));

            Assert.Null(await store.GetAsync(receipt.Id, user.Id, default));
            Assert.Empty(await store.ObservationsAsync(receipt.Id, user.Id, -1, 500, default));
            var refusal = await Assert.ThrowsAsync<RecordingRejectedException>(() => store.SaveAsync(parsed, user.Id, RecordingStatsRoundMatch.Unmatched, SystemClock.Instance.GetCurrentInstant(), default));
            Assert.Equal(410, refusal.StatusCode);
        }
        finally { if (Directory.Exists(folder)) Directory.Delete(folder, true); }
    }
}
