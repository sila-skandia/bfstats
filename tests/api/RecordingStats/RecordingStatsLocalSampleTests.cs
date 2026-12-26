using System.Text.Json;
using api.RecordingStats;
using api.tests.Recordings;
using Microsoft.Extensions.Options;
using Xunit.Abstractions;

namespace api.tests.RecordingStats;

// Environment-gated local acceptance test: never silently count a missing sample as a pass.
public sealed class LocalRecordingSampleFactAttribute : FactAttribute
{
    public LocalRecordingSampleFactAttribute()
    {
        if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("BFSTATS_RECORDING_STATS_SAMPLE")))
            Skip = "Set BFSTATS_RECORDING_STATS_SAMPLE to a real local NDJSON file.";
    }
}

[Collection("RecordingStats")]
public sealed class RecordingStatsLocalSampleTests(ITestOutputHelper output)
{
    private static readonly JsonSerializerOptions ReportJson = new() { WriteIndented = true };
    [LocalRecordingSampleFact]
    public async Task Real_local_NDJSON_is_imported_idempotently_into_private_SQLite()
    {
        var source = Environment.GetEnvironmentVariable("BFSTATS_RECORDING_STATS_SAMPLE")!;
        var receiptPath = Environment.GetEnvironmentVariable("BFSTATS_RECORDING_STATS_RECEIPT");
        var directory = Path.Combine(Path.GetTempPath(), "recording-stats-sample-" + Guid.NewGuid().ToString("N"));
        using var fixture = new RecordingFixture();
        fixture.Clock.Now = NodaTime.Instant.FromUtc(2026, 12, 26, 0, 0);
        var options = Options.Create(new RecordingStatsOptions { Path = Path.Combine(directory, "observations.db") });
        var store = new RecordingStatsStore(options);
        var service = new RecordingStatsService(store, new RecordingStatsRoundMatcher(fixture.Db, fixture.Clock), fixture.Clock, options);
        try
        {
            await using var input = File.OpenRead(source);
            var receipt = await service.ImportAsync(input, 7, default);
            var duplicate = await service.ImportAsync(input, 7, default);
            Assert.True(duplicate.Duplicate);
            Assert.Equal(receipt.Id, duplicate.Id);
            Assert.Equal("client-unverified", receipt.Trust);
            Assert.Empty(fixture.Db.Recordings);
            if (Path.GetFileName(source) == "replay_20261224-004143_bocage.ndjson")
            {
                Assert.Equal(485, receipt.ObservationCounts["round-tally"]);
                Assert.Equal(11, receipt.FinalWeaponTallies.Count(t => t.Pid == 0 && t.Fired is not null));
                Assert.Equal("round-end-observed-partial-coverage", receipt.Coverage);
            }
            var report = JsonSerializer.Serialize(new
            {
                source = Path.GetFileName(source), receipt.Id, receipt.ContentHash, receipt.Level, receipt.Coverage, receipt.Trust,
                receipt.RoundMatch, receipt.ObservationCounts, WeaponKillGroups = receipt.WeaponKills.Count,
                WeaponKills = receipt.WeaponKills.Sum(k => k.Kills), FinalWeaponGroups = receipt.FinalWeaponTallies.Count,
                ExplicitFinalHitRatios = receipt.FinalWeaponTallies.Count(t => t.FinalHitRatio is not null),
                DatabaseBytes = new FileInfo(options.Value.Path).Length, DuplicateId = duplicate.Id
            }, ReportJson);
            output.WriteLine(report);
            if (!string.IsNullOrEmpty(receiptPath)) await File.WriteAllTextAsync(receiptPath, report);
        }
        finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }
}
