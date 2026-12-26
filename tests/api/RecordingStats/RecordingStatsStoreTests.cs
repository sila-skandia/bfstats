using api.RecordingStats;
using Microsoft.Extensions.Options;
using NodaTime;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsStoreTests : IDisposable
{
    private readonly string folder = Path.Combine(Path.GetTempPath(), "recording-stats-" + Guid.NewGuid().ToString("N"));
    private RecordingStatsStore Store => new(Options.Create(new RecordingStatsOptions { Path = Path.Combine(folder, "stats.db") }));
    public void Dispose() { if (Directory.Exists(folder)) Directory.Delete(folder, true); }

    [Fact]
    public async Task Database_lifetime_observation_cap_is_atomic()
    {
        var limited = new RecordingStatsStore(Options.Create(new RecordingStatsOptions { Path = Path.Combine(folder, "stats.db"), MaxTotalObservations = 1 }));
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var error = await Assert.ThrowsAsync<api.Recordings.RecordingRejectedException>(() => limited.SaveAsync(parsed with { Observations = parsed.Observations.Concat(parsed.Observations).ToArray() }, 7, RecordingStatsRoundMatch.Unmatched, Instant.FromUtc(2026, 12, 24, 0, 0), default));
        Assert.Equal(507, error.StatusCode);
        Assert.Empty(await limited.ListAsync(7, 50, default));
    }

    [Fact]
    public async Task Account_quota_and_account_deletion_are_isolated_and_reclaim_observations()
    {
        var limited = new RecordingStatsStore(Options.Create(new RecordingStatsOptions { Path = Path.Combine(folder, "stats.db"), MaxImportsPerAccount = 1 }));
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var now = Instant.FromUtc(2026, 12, 24, 0, 0);
        var first = await limited.SaveAsync(parsed, 7, RecordingStatsRoundMatch.Unmatched, now, default);
        await limited.SaveAsync(parsed, 8, RecordingStatsRoundMatch.Unmatched, now, default);
        var changed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample + "\n"), new(), default);
        var error = await Assert.ThrowsAsync<api.Recordings.RecordingRejectedException>(() => limited.SaveAsync(changed, 7, RecordingStatsRoundMatch.Unmatched, now, default));
        Assert.Equal(507, error.StatusCode);
        Assert.Equal(1, await limited.DeleteUploaderAsync(7, default));
        Assert.Empty(await limited.ListAsync(7, 50, default));
        Assert.Empty(await limited.ObservationsAsync(first.Id, 7, -1, 500, default));
        Assert.Single(await limited.ListAsync(8, 50, default));
        var deleted = await Assert.ThrowsAsync<api.Recordings.RecordingRejectedException>(() => limited.SaveAsync(changed, 7, RecordingStatsRoundMatch.Unmatched, now, default));
        Assert.Equal(410, deleted.StatusCode);
    }

    [Fact]
    public async Task Private_import_is_durable_idempotent_and_not_corroboration()
    {
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var at = Instant.FromUtc(2026, 12, 24, 0, 0);
        var first = await Store.SaveAsync(parsed, 7, RecordingStatsRoundMatch.Unmatched, at, default);
        var duplicate = await Store.SaveAsync(parsed, 7, RecordingStatsRoundMatch.Unmatched, at, default);
        var other = await Store.SaveAsync(parsed, 8, RecordingStatsRoundMatch.Unmatched, at, default);
        Assert.False(first.Duplicate);
        Assert.True(duplicate.Duplicate);
        Assert.Equal(first.Id, duplicate.Id);
        Assert.NotEqual(first.Id, other.Id);
        Assert.Equal("client-unverified", other.Trust);
        Assert.Null(await Store.GetAsync(first.Id, 8, default));
        Assert.Equal(first.Id, (await Store.GetAsync(first.Id, 7, default))!.Id);
        var listed = Assert.Single(await Store.ListAsync(7, 10, default));
        Assert.Empty(listed.WeaponKills);
        Assert.Empty(listed.FinalWeaponTallies);
        var observations = await Store.ObservationsAsync(first.Id, 7, -1, 500, default);
        Assert.Equal(parsed.Observations.Count, observations.Count);
        var weapon = Assert.Single(first.WeaponKills);
        Assert.Equal(" skandia ", weapon.PlayerName);
        Assert.Equal(1, weapon.Kills);
    }
}
