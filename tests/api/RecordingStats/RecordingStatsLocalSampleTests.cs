using System.Text.Json;
using api.RecordingStats;
using api.PlayerTracking;
using Microsoft.Data.Sqlite;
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
            var parsed = await RecordingStatsParser.ParseAsync(input, options.Value, default);
            if (!string.IsNullOrEmpty(parsed.ServerName))
            {
                // Synthetic local primary identity only: never read a deployed stats database.
                fixture.Db.Servers.Add(new GameServer { Guid = "local-sample-canonical", Name = parsed.ServerName,
                    Game = "bf1942", GameId = "bf1942", Ip = "127.0.0.1", Port = 14567 });
                await fixture.Db.SaveChangesAsync();
            }
            var sourceScoreKinds = new Dictionary<int, int>();
            input.Position = 0;
            using (var lines = new StreamReader(input, leaveOpen: true))
            {
                while (await lines.ReadLineAsync() is { } line)
                {
                    try
                    {
                        using var sourceRow = JsonDocument.Parse(line);
                        var root = sourceRow.RootElement;
                        if (root.TryGetProperty("e", out var ev) && ev.GetString() == "score"
                            && root.TryGetProperty("kind", out var kind) && kind.TryGetInt32(out var code))
                            sourceScoreKinds[code] = sourceScoreKinds.GetValueOrDefault(code) + 1;
                    }
                    catch (JsonException) { /* Existing parser/inspector handles crash-cut final lines. */ }
                }
            }
            var receipt = await service.ImportAsync(input, 7, default);
            var duplicate = await service.ImportAsync(input, 7, default);
            Assert.True(duplicate.Duplicate);
            Assert.Equal(receipt.Id, duplicate.Id);
            Assert.Equal("client-unverified", receipt.Trust);
            Assert.Empty(fixture.Db.Recordings);
            Assert.Equal(2, receipt.RetentionVersion);
            if (Path.GetFileName(source) == "replay_20261224-004143_bocage.ndjson")
            {
                Assert.Equal("bf1942", parsed.Mod);
                Assert.Equal("bf1942", receipt.Mod);
                Assert.Equal("bf1942", duplicate.Mod);
                Assert.Equal(697, receipt.ObservationCounts["kill"]);
                // This actual sample has NO kind-0 source scores: do not manufacture captures from cp.
                Assert.Equal(0, sourceScoreKinds.GetValueOrDefault(0));
                Assert.Equal(0, receipt.ObservationCounts.GetValueOrDefault("capture"));
                Assert.Equal(309, receipt.ObservationCounts["weapon-totals"]);
                Assert.Equal(11, receipt.FinalWeaponTallies.Count(t => t.Pid == 0 && t.Fired is not null));
                Assert.Equal("round-end-observed-partial-coverage", receipt.Coverage);
                Assert.Equal("local-sample-canonical", receipt.RoundMatch.ServerGuid);
                Assert.Null(receipt.RoundMatch.RoundId);
            }
            await using var sql = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = options.Value.Path, Pooling = false }.ToString());
            await sql.OpenAsync();
            using var query = sql.CreateCommand();
            query.CommandText = "SELECT Type,COUNT(*) FROM Observations GROUP BY Type ORDER BY Type";
            var storedCounts = new Dictionary<string, long>(StringComparer.Ordinal);
            using (var rows = await query.ExecuteReaderAsync())
                while (await rows.ReadAsync()) storedCounts.Add(rows.GetString(0), rows.GetInt64(1));
            Assert.All(storedCounts.Keys, type => Assert.Contains(type, new[] { "kill", "teamkill", "capture", "weapon-totals" }));
            foreach (var (kind, count) in receipt.ObservationCounts) Assert.Equal(count, storedCounts[kind]);
            query.CommandText = "SELECT COUNT(*) FROM Observations WHERE Mod IS NOT $mod OR json_extract(Json,'$.Mod') IS NOT $mod";
            query.Parameters.AddWithValue("$mod", (object?)receipt.Mod ?? DBNull.Value);
            Assert.Equal(0L, await query.ExecuteScalarAsync());
            query.CommandText = "SELECT COUNT(*) FROM Imports WHERE Mod IS NOT $mod OR json_extract(Receipt,'$.Mod') IS NOT $mod";
            Assert.Equal(0L, await query.ExecuteScalarAsync());
            query.CommandText = "SELECT COUNT(*) FROM Observations WHERE PlayerName='skandia' AND Type='kill' AND Weapon='Mp40'";
            var exactMp40Kills = (long)(await query.ExecuteScalarAsync())!;
            query.CommandText = "SELECT COUNT(*) FROM Observations WHERE VictimName='skandia' AND Type IN ('kill','teamkill')";
            var observedDeaths = (long)(await query.ExecuteScalarAsync())!;
            query.CommandText = "SELECT Weapon,COUNT(*) FROM Observations WHERE PlayerName='skandia' AND Type='kill' GROUP BY Weapon ORDER BY COUNT(*) DESC";
            var skandiaWeapons = new List<object>();
            using (var rows = await query.ExecuteReaderAsync())
                while (await rows.ReadAsync()) skandiaWeapons.Add(new { Weapon = await rows.IsDBNullAsync(0) ? null : rows.GetString(0), Kills = rows.GetInt64(1) });
            query.CommandText = """
                SELECT Weapon,
                    json_extract(json_extract(Json,'$.EvidenceJson'),'$.Fired'),
                    json_extract(json_extract(Json,'$.EvidenceJson'),'$.Hit'),
                    json_extract(json_extract(Json,'$.EvidenceJson'),'$.FinalHitRatio'),
                    json_extract(json_extract(Json,'$.EvidenceJson'),'$.Provenance')
                FROM Observations WHERE PlayerName='skandia' AND Type='weapon-totals' ORDER BY Weapon
                """;
            var sqlFinalWeapons = new List<object>();
            using (var rows = await query.ExecuteReaderAsync())
                while (await rows.ReadAsync())
                {
                    Assert.Equal("client-roundStats", rows.GetString(4));
                    sqlFinalWeapons.Add(new { Weapon = rows.GetString(0),
                        Fired = await rows.IsDBNullAsync(1) ? (int?)null : rows.GetInt32(1),
                        Hit = await rows.IsDBNullAsync(2) ? (int?)null : rows.GetInt32(2),
                        FinalHitRatio = await rows.IsDBNullAsync(3) ? (double?)null : rows.GetDouble(3), Provenance = rows.GetString(4) });
                }
            Assert.Equal(receipt.FinalWeaponTallies.Count(t => t.PlayerName == "skandia"), sqlFinalWeapons.Count);
            query.CommandText = "SELECT COUNT(*) FROM Observations WHERE Type='capture' AND (VictimName IS NOT NULL OR Weapon IS NOT NULL)";
            Assert.Equal(0L, await query.ExecuteScalarAsync());
            query.CommandText = "EXPLAIN QUERY PLAN SELECT Sequence FROM Observations WHERE PlayerName='skandia' AND Type='kill' AND Weapon='Mp40'";
            string plan;
            using (var rows = await query.ExecuteReaderAsync())
            {
                Assert.True(await rows.ReadAsync());
                plan = rows.GetString(3);
                Assert.Contains("IX_Observations_Player_Type_Weapon", plan);
                Assert.Contains("SEARCH", plan);
            }
            var report = JsonSerializer.Serialize(new
            {
                source = Path.GetFileName(source), receipt.Id, receipt.ContentHash, receipt.Level, receipt.Mod, receipt.Coverage, receipt.Trust,
                receipt.RoundMatch, receipt.ObservationCounts, receipt.RetentionVersion, StoredCounts = storedCounts,
                SourceScoreKinds = sourceScoreKinds, SkandiaWeaponKills = skandiaWeapons, ExactSkandiaMp40Kills = exactMp40Kills, ObservedSkandiaDeaths = observedDeaths, QueryPlan = plan,
                SkandiaFinalWeaponTotals = receipt.FinalWeaponTallies.Where(t => t.PlayerName == "skandia").ToArray(),
                SqlSkandiaFinalWeaponTotals = sqlFinalWeapons,
                WeaponKillGroups = receipt.WeaponKills.Count,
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
