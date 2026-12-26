using System.Text.Json;
using System.Text.Json.Nodes;
using api.PlayerTracking;
using api.Recordings;
using api.RecordingStats;
using api.RecordingStats.Models;
using api.tests.Recordings;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Options;
using NodaTime;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsReviewRegressionTests : IDisposable
{
    private readonly string directory = Path.Combine(Path.GetTempPath(), "recording-review-" + Guid.NewGuid().ToString("N"));
    private string Database => Path.Combine(directory, "stats.db");
    private IOptions<RecordingStatsOptions> Settings => Options.Create(new RecordingStatsOptions { Path = Database, MaxDatabaseBytes = 1024 * 1024 });
    private RecordingStatsStore Store => new(Settings);
    private static Instant Now => Instant.FromUtc(2026, 12, 24, 0, 0);
    public void Dispose() { if (Directory.Exists(directory)) Directory.Delete(directory, true); }

    private static string Append(string records) => RecordingStatsParserTests.Sample[..RecordingStatsParserTests.Sample.LastIndexOf("{\"k\":\"end\"", StringComparison.Ordinal)]
        + records + "\n{\"k\":\"end\",\"t\":10}\n";
    private const string ChangedName = """{"k":"e","t":5,"e":"serverName","name":"Other server"}""";
    private static async Task<ParsedRecordingStats> Parse(string text) => await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(text), new(), default);
    private async Task<SqliteConnection> OpenAsync()
    {
        Directory.CreateDirectory(directory);
        var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Database, Pooling = false }.ToString());
        await db.OpenAsync();
        return db;
    }
    private static async Task<object?> Sql(SqliteConnection db, string sql)
    {
        using var cmd = db.CreateCommand();
#pragma warning disable CA2100 // Only fixed test SQL, never user input.
        cmd.CommandText = sql;
#pragma warning restore CA2100
        return await cmd.ExecuteScalarAsync();
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Server_name_changes_cannot_assign_one_GUID_even_if_final_name_matches_a_canonical_round(bool round)
    {
        using var fixture = new RecordingFixture();
        fixture.Clock.Now = Now;
        fixture.Db.Servers.Add(new GameServer { Guid = "last-server-guid", Name = "Other server", Game = "bf1942", GameId = "bf1942", Ip = "127.0.0.1", Port = 14567 });
        var text = Append(ChangedName).Replace("[2,2,0,\"Other\",0]", "[2,2,0,\"Other\",0],[3,1,0,\"Third\",0]", StringComparison.Ordinal);
        if (round)
        {
            var start = new DateTime(2026, 12, 23, 12, 17, 34, DateTimeKind.Utc);
            fixture.Db.Rounds.Add(new Round { RoundId = "canonical", ServerGuid = "last-server-guid", ServerName = "Other server", MapName = "wake", GameType = "conquest", StartTime = start, EndTime = start.AddMinutes(10) });
            foreach (var name in new[] { " skandia ", "Other", "Third" })
            {
                fixture.Db.Players.Add(new Player { Name = name, FirstSeen = start, LastSeen = start });
                fixture.Db.PlayerSessions.Add(new PlayerSession { PlayerName = name, ServerGuid = "last-server-guid", RoundId = "canonical", MapName = "wake", GameType = "conquest", StartTime = start, LastSeenTime = start.AddMinutes(10) });
            }
        }
        await fixture.Db.SaveChangesAsync();
        var service = new RecordingStatsService(Store, new RecordingStatsRoundMatcher(fixture.Db, fixture.Clock), fixture.Clock, Settings);
        var receipt = await service.ImportAsync(RecordingStatsParserTests.Stream(text), 7, default);
        Assert.Equal("Other server", receipt.ServerName); // Compatibility display field, not identity proof.
        Assert.Null(receipt.RoundMatch.ServerGuid);
        Assert.Null(receipt.RoundMatch.RoundId);
        Assert.Equal("conflicting-server-names", receipt.RoundMatch.ServerResolution);
        await using var check = await OpenAsync();
        Assert.Equal(0L, await Sql(check, "SELECT COUNT(*) FROM Observations WHERE ServerGuid IS NOT NULL OR RoundId IS NOT NULL"));
    }

    [Theory]
    [InlineData("Test server", false)]
    [InlineData(" Test server", true)]
    [InlineData("test server", true)]
    [InlineData("", false)]
    public async Task Server_conflict_detection_is_exact_and_ignores_empty_names(string next, bool conflict)
    {
        var change = JsonSerializer.Serialize(new { k = "e", t = 5, e = "serverName", name = next });
        var parsed = await Parse(Append(change));
        using var fixture = new RecordingFixture();
        var match = await new RecordingStatsRoundMatcher(fixture.Db, fixture.Clock).MatchAsync(parsed, default);
        Assert.Equal(conflict, match.ServerResolution == "conflicting-server-names");
    }

    [Fact]
    public async Task Conflicted_reimport_clears_old_buggy_identity_atomically_without_replacing_events_or_receipt_ID()
    {
        var parsed = await Parse(Append(ChangedName));
        var oldJson = JsonNode.Parse(JsonSerializer.Serialize(parsed))!;
        oldJson["ConflictingServerNames"] = false; // Simulate the old parser's last-name-only result.
        var oldParsed = oldJson.Deserialize<ParsedRecordingStats>()!;
        var prior = await Store.SaveAsync(oldParsed, 7, new("matched-inferred", "old-round", ServerGuid: "old-guid", ServerResolution: "matched-round"), Now, default);
        var duplicate = await Store.SaveAsync(parsed, 7, new("matched-inferred", "new-round", ServerGuid: "new-guid", ServerResolution: "matched-round"), Now, default);
        Assert.True(duplicate.Duplicate);
        Assert.Equal(prior.Id, duplicate.Id);
        Assert.Equal(prior.ImportedAt, duplicate.ImportedAt);
        Assert.Null(duplicate.RoundMatch.ServerGuid);
        Assert.Null(duplicate.RoundMatch.RoundId);
        Assert.Equal("conflicting-server-names", duplicate.RoundMatch.ServerResolution);
        Assert.Null((await Store.GetAsync(prior.Id, 7, default))!.RoundMatch.ServerGuid);
        await using var check = await OpenAsync();
        Assert.Equal((long)parsed.Observations.Count, await Sql(check, "SELECT COUNT(*) FROM Observations WHERE ServerGuid IS NULL AND RoundId IS NULL"));
        Assert.Equal(1L, await Sql(check, "SELECT COUNT(*) FROM Imports"));
        Assert.Equal(JsonSerializer.Serialize(parsed.Observations[0]), await Sql(check, "SELECT Json FROM Observations WHERE Sequence=0"));
    }

    [Fact]
    public async Task Store_cannot_stamp_conflicted_import_even_when_given_a_resolved_match()
    {
        var parsed = await Parse(Append(ChangedName));
        var receipt = await Store.SaveAsync(parsed, 7, new("matched-inferred", "round", ServerGuid: "guid", ServerResolution: "matched-round"), Now, default);
        Assert.Null(receipt.RoundMatch.ServerGuid);
        Assert.Null(receipt.RoundMatch.RoundId);
        Assert.Equal("conflicting-server-names", receipt.RoundMatch.ServerResolution);
    }

    [Fact]
    public async Task Teamkill_without_victim_keeps_actor_weapon_and_nullable_deduplication_but_not_self_or_unattributed_type3()
    {
        var parsed = await Parse(Append("""
            {"k":"e","t":7,"e":"score","kind":6,"pid":1,"weaponName":" Raw Mp40 "}
            {"k":"e","t":7,"e":"score","kind":6,"pid":1,"weaponName":" Raw Mp40 "}
            {"k":"e","t":8,"e":"score","kind":6,"pid":1,"victim":1,"weaponName":"self"}
            {"k":"e","t":9,"e":"score","kind":3,"pid":1,"weaponName":"unknown-victim"}
            """));
        var teamkill = Assert.Single(parsed.Observations, o => o.Kind == "teamkill");
        Assert.Equal(" skandia ", teamkill.PlayerName);
        Assert.Equal(" Raw Mp40 ", teamkill.Weapon);
        Assert.Null(teamkill.VictimPid);
        Assert.Null(teamkill.VictimName);
        Assert.Single(parsed.Observations, o => o.Kind == "kill");
        var receipt = await Store.SaveAsync(parsed, 7, RecordingStatsRoundMatch.Unmatched, Now, default);
        await using var check = await OpenAsync();
        Assert.Equal(1L, await Sql(check, "SELECT COUNT(*) FROM Observations WHERE Type='teamkill' AND PlayerName=' skandia ' AND Weapon=' Raw Mp40 ' AND VictimName IS NULL"));
        Assert.Equal(1, receipt.ObservationCounts["teamkill"]);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Legacy_near_ceiling_upgrade_fails_bounded_but_erasure_succeeds_without_migration_or_repopulation(bool noTombstoneTable)
    {
        await SeedLegacyAsync(noTombstoneTable, nearCeiling: true);
        var upgradeError = await Record.ExceptionAsync(() => Store.ListAsync(99, 1, default));
        Assert.NotNull(upgradeError);
        await using (var before = await OpenAsync())
        {
            Assert.Equal(0L, await Sql(before, "PRAGMA user_version"));
            Assert.Equal(3L, await Sql(before, "SELECT COUNT(*) FROM pragma_table_info('Observations')"));
        }
        Assert.Equal(1, await Store.DeleteUploaderAsync(7, default));
        await using (var after = await OpenAsync())
        {
            Assert.Equal(0L, await Sql(after, "PRAGMA user_version"));
            Assert.Equal(3L, await Sql(after, "SELECT COUNT(*) FROM pragma_table_info('Observations')"));
            Assert.Equal(0L, await Sql(after, "SELECT COUNT(*) FROM Imports WHERE UserId=7"));
            Assert.Equal(0L, await Sql(after, "SELECT COUNT(*) FROM Observations WHERE ImportId='private'"));
            Assert.Equal(1L, await Sql(after, "SELECT COUNT(*) FROM Imports WHERE UserId=8"));
            Assert.Equal(1L, await Sql(after, "SELECT COUNT(*) FROM Observations WHERE ImportId='other'"));
            Assert.Equal(1L, await Sql(after, "SELECT COUNT(*) FROM DeletedUploaders WHERE UserId=7"));
        }
        Assert.IsType<RecordingRejectedException>(upgradeError);
        Assert.Equal(507, ((RecordingRejectedException)upgradeError).StatusCode);
        Assert.True(new FileInfo(Database).Length <= Settings.Value.MaxDatabaseBytes);
        var parsed = await Parse(RecordingStatsParserTests.Sample);
        var rejected = await Assert.ThrowsAsync<RecordingRejectedException>(() => Store.SaveAsync(parsed, 7, RecordingStatsRoundMatch.Unmatched, Now, default));
        Assert.Equal(410, rejected.StatusCode);
        Assert.Equal(0, await Store.DeleteUploaderAsync(7, default));
    }

    [Fact]
    public async Task Upgrade_that_passes_minimum_headroom_but_hits_SQLite_FULL_rolls_back_and_still_allows_erasure()
    {
        await SeedLegacyAsync(noTombstoneTable: false, nearCeiling: true, targetPages: 220);
        var rejected = await Assert.ThrowsAsync<RecordingRejectedException>(() => Store.ListAsync(99, 1, default));
        Assert.Equal(507, rejected.StatusCode);
        Assert.Equal("Recording stats storage is full.", rejected.Message); // Actual FULL, not the 64-KiB preflight.
        await using (var check = await OpenAsync())
        {
            Assert.Equal(0L, await Sql(check, "PRAGMA user_version"));
            Assert.Equal(3L, await Sql(check, "SELECT COUNT(*) FROM pragma_table_info('Observations')"));
            Assert.Equal(0L, await Sql(check, "SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'IX_Observations_%'"));
            Assert.Equal(1L, await Sql(check, "SELECT COUNT(*) FROM Imports WHERE UserId=7"));
        }
        Assert.Equal(1, await Store.DeleteUploaderAsync(7, default));
    }

    [Fact]
    public async Task Legacy_erasure_rolls_back_deletions_if_tombstone_write_fails_and_never_upgrades_schema()
    {
        await SeedLegacyAsync(noTombstoneTable: false, nearCeiling: false);
        await using (var db = await OpenAsync())
            await Sql(db, "CREATE TRIGGER reject_tombstone BEFORE INSERT ON DeletedUploaders BEGIN SELECT RAISE(ABORT,'injected erasure failure'); END");
        await Assert.ThrowsAsync<SqliteException>(() => Store.DeleteUploaderAsync(7, default));
        await using var check = await OpenAsync();
        Assert.Equal(1L, await Sql(check, "SELECT COUNT(*) FROM Imports WHERE UserId=7"));
        Assert.Equal(1L, await Sql(check, "SELECT COUNT(*) FROM Observations WHERE ImportId='private'"));
        Assert.Equal(0L, await Sql(check, "SELECT COUNT(*) FROM DeletedUploaders WHERE UserId=7"));
        Assert.Equal(0L, await Sql(check, "PRAGMA user_version"));
        Assert.Equal(3L, await Sql(check, "SELECT COUNT(*) FROM pragma_table_info('Observations')"));
    }

    private async Task SeedLegacyAsync(bool noTombstoneTable, bool nearCeiling, int targetPages = 244)
    {
        await using var db = await OpenAsync();
        await Sql(db, """
            PRAGMA max_page_count=256;
            CREATE TABLE Imports(Id TEXT PRIMARY KEY,UserId INTEGER NOT NULL,Hash TEXT NOT NULL,Receipt TEXT NOT NULL,UNIQUE(UserId,Hash));
            CREATE TABLE Observations(ImportId TEXT NOT NULL,Sequence INTEGER NOT NULL,Json TEXT NOT NULL,PRIMARY KEY(ImportId,Sequence));
            INSERT INTO Imports VALUES('private',7,'hash','{}');
            INSERT INTO Imports VALUES('other',8,'other-hash','{}');
            INSERT INTO Observations VALUES('other',0,'{"Kind":"kill","PlayerName":"other"}');
            """);
        if (!noTombstoneTable) await Sql(db, "CREATE TABLE DeletedUploaders(UserId INTEGER PRIMARY KEY)");
        using var insert = db.CreateCommand();
        insert.CommandText = "INSERT INTO Observations VALUES('private',$sequence,$json)";
        var sequence = insert.Parameters.AddWithValue("$sequence", 0);
        insert.Parameters.AddWithValue("$json", JsonSerializer.Serialize(new RecordingObservation(0, "kill", 1,
            PlayerName: new string('p', 128), VictimName: new string('v', 128), Weapon: new string('w', 96))));
        var ordinal = 0;
        do
        {
            sequence.Value = ordinal++;
            await insert.ExecuteNonQueryAsync();
        } while (nearCeiling && (long)(await Sql(db, "PRAGMA page_count"))! < targetPages);
        Assert.True(new FileInfo(Database).Length <= Settings.Value.MaxDatabaseBytes);
    }
}
