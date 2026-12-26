using System.Reflection;
using System.Runtime.Serialization;
using System.Text.Json;
using api.PlayerTracking;
using api.RecordingStats;
using api.RecordingStats.Models;
using api.tests.Recordings;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Options;
using NodaTime;
using Xunit.Abstractions;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsQueryableTests(ITestOutputHelper output) : IDisposable
{
    private readonly string directory = Path.Combine(Path.GetTempPath(), "recording-stats-query-" + Guid.NewGuid().ToString("N"));
    private string Database => Path.Combine(directory, "stats.db");
    private RecordingStatsStore Store => new(Settings);
    private IOptions<RecordingStatsOptions> Settings => Options.Create(new RecordingStatsOptions { Path = Database });
    public void Dispose() { if (Directory.Exists(directory)) Directory.Delete(directory, true); }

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
#pragma warning disable CA2100 // Only constant test SQL is supplied.
        cmd.CommandText = sql;
#pragma warning restore CA2100
        return await cmd.ExecuteScalarAsync();
    }
    private static string? Field(RecordingStatsRoundMatch match, string field) =>
        JsonSerializer.SerializeToElement(match).TryGetProperty(field, out var value) ? value.GetString() : null;
    private static GameServer Server(string guid, string name = "Test server", string game = "bf1942") =>
        new() { Guid = guid, Name = name, Ip = "127.0.0.1", Port = 14567, GameId = game, Game = game };

    [Fact]
    public void Enum_is_the_unique_complete_stable_discriminator_catalog_and_Kind_wire_is_unchanged()
    {
        var type = typeof(RecordingStatsStore).Assembly.GetType("api.RecordingStats.RecordingObservationEvent");
        Assert.NotNull(type);
        Assert.True(type.IsEnum);
        var mapping = type.GetFields(BindingFlags.Public | BindingFlags.Static)
            .ToDictionary(f => f.Name, f => f.GetCustomAttribute<EnumMemberAttribute>()?.Value);
        Assert.Equal(new[] { "capture", "damage-credit", "duplicate-kill", "game-status", "hit-indicator", "identity", "kill", "round-tally", "score-event", "scoreboard", "shot", "tally-conflict", "teamkill", "tickets", "unknown", "weapon-totals" }, mapping.Values.Order(StringComparer.Ordinal));
        foreach (var value in Enum.GetValues<RecordingObservationEvent>())
            Assert.Equal(value, RecordingObservationEvents.FromKind(value.Discriminator()));
        foreach (var unknown in new string?[] { null, "Kill", "KILL", " kill", "kill ", "3", "999", "future-kill" })
            Assert.Equal(RecordingObservationEvent.Unknown, RecordingObservationEvents.FromKind(unknown));
        Assert.Equal("unknown", ((RecordingObservationEvent)999).Discriminator());
        var row = new RecordingObservation(0, "future-kill", 1);
        Assert.Equal("future-kill", JsonSerializer.SerializeToElement(row).GetProperty("Kind").GetString());
    }

    [Fact]
    public async Task Exact_SQL_predicates_and_indexes_cover_player_server_victim_round_and_raw_identifiers()
    {
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        RecordingObservation[] rows = [
            new(0, "kill", 1.25, PlayerName: "skandia", VictimName: " Other ", Weapon: "Mp40"),
            new(1, "kill", 2, PlayerName: " skandia ", Weapon: "Mp40"),
            new(2, "kill", 3, PlayerName: "Skandia", Weapon: "Mp40"),
            new(3, "teamkill", 4, PlayerName: "skandia", Weapon: "Mp40"),
            new(4, "duplicate-kill", 5, PlayerName: "skandia", Weapon: "Mp40"),
            new(5, "kill", 6, PlayerName: "skandia"),
            new(6, "future-kill", 7, PlayerName: "skandia", Weapon: "Mp40"),
            new(7, "kill", 8, PlayerName: "skandia", Weapon: "mp40")];
        await Store.SaveAsync(parsed with { Observations = rows }, 7, RecordingStatsRoundMatch.Unmatched, Instant.FromUtc(2026, 12, 26, 0, 0), default);
        await using var db = await OpenAsync();
        Assert.Equal(1L, await Sql(db, "SELECT COUNT(*) FROM Observations WHERE PlayerName='skandia' AND Type='kill' AND Weapon='Mp40'"));
        Assert.Equal(1L, await Sql(db, "SELECT COUNT(*) FROM Observations WHERE Type='unknown' AND json_extract(Json,'$.Kind')='future-kill'"));
        Assert.Equal(1L, await Sql(db, "SELECT COUNT(*) FROM Observations WHERE Type='kill' AND Weapon IS NULL"));
        Assert.Equal(1.25, await Sql(db, "SELECT TimeSeconds FROM Observations WHERE Sequence=0"));
        foreach (var (predicate, index) in new[] {
            ("PlayerName='skandia' AND Type='kill' AND Weapon='Mp40'", "IX_Observations_Player_Type_Weapon"),
            ("ServerGuid='canonical' AND PlayerName='skandia' AND Type='kill' AND Weapon='Mp40'", "IX_Observations_Server_Player_Type_Weapon"),
            ("VictimName=' Other ' AND Type='kill'", "IX_Observations_Victim_Type"),
            ("RoundId='round' AND TimeSeconds>=1 AND TimeSeconds<2", "IX_Observations_Round_Time") })
        {
            using var cmd = db.CreateCommand();
#pragma warning disable CA2100 // Fixed predicates above, not external input.
            cmd.CommandText = "EXPLAIN QUERY PLAN SELECT Sequence FROM Observations WHERE " + predicate;
#pragma warning restore CA2100
            using var plan = await cmd.ExecuteReaderAsync();
            Assert.True(await plan.ReadAsync());
            var detail = plan.GetString(3);
            output.WriteLine(detail);
            Assert.Contains("SEARCH", detail);
            Assert.Contains(index, detail);
        }
    }

    [Theory]
    [InlineData(0, null, "server-not-found")]
    [InlineData(1, "canonical", "exact-server-name")]
    [InlineData(2, null, "ambiguous-server-name")]
    public async Task Upload_resolves_primary_identity_even_without_round_and_ignores_claimed_GUID(int matches, string? guid, string reason)
    {
        using var fixture = new RecordingFixture();
        if (matches > 0) fixture.Db.Servers.Add(Server("canonical"));
        if (matches > 1) fixture.Db.Servers.Add(Server("duplicate"));
        fixture.Db.Servers.Add(Server("other-game", game: "bfv"));
        await fixture.Db.SaveChangesAsync();
        var service = new RecordingStatsService(Store, new RecordingStatsRoundMatcher(fixture.Db, fixture.Clock), fixture.Clock, Settings);
        var text = RecordingStatsParserTests.Sample.Replace("\"v\":6", "\"v\":6,\"serverGuid\":\"forged\"", StringComparison.Ordinal);
        var receipt = await service.ImportAsync(RecordingStatsParserTests.Stream(text), 7, default);
        Assert.Equal(guid, Field(receipt.RoundMatch, "ServerGuid"));
        Assert.Equal(reason, Field(receipt.RoundMatch, "ServerResolution"));
        Assert.Null(receipt.RoundMatch.RoundId);
        Assert.Equal("client-unverified", receipt.Trust);
        await using var db = await OpenAsync();
        Assert.Equal(guid is null ? DBNull.Value : guid, await Sql(db, "SELECT ServerGuid FROM Observations LIMIT 1"));
        Assert.False(fixture.Db.ChangeTracker.HasChanges());
    }

    [Fact]
    public async Task Unique_server_identity_survives_missing_level_time_roster_and_quarantined_round()
    {
        using var fixture = new RecordingFixture();
        fixture.Db.Servers.Add(Server("canonical"));
        await fixture.Db.SaveChangesAsync();
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        foreach (var candidate in new[] { parsed with { Level = "", StartLocal = "", Players = [] }, parsed with { MultipleRounds = true } })
        {
            var match = await new RecordingStatsRoundMatcher(fixture.Db, fixture.Clock).MatchAsync(candidate, default);
            Assert.Equal("canonical", Field(match, "ServerGuid"));
            Assert.Null(match.RoundId);
        }
        var wrong = await new RecordingStatsRoundMatcher(fixture.Db, fixture.Clock).MatchAsync(parsed with { ServerName = " Test server " }, default);
        Assert.Null(Field(wrong, "ServerGuid"));
    }

    [Fact]
    public async Task Old_schema_upgrade_is_idempotent_preserves_bad_rows_and_backfills_only_known_receipt_identity()
    {
        await SeedLegacyAsync();
        await Store.ListAsync(99, 1, default);
        await new RecordingStatsStore(Settings).ListAsync(99, 1, default);
        await using var db = await OpenAsync();
        Assert.Equal(1L, await Sql(db, "PRAGMA user_version"));
        Assert.Equal(5L, await Sql(db, "SELECT COUNT(*) FROM Observations"));
        Assert.Equal("{bad", await Sql(db, "SELECT Json FROM Observations WHERE Sequence=1"));
        Assert.Equal("skandia", await Sql(db, "SELECT PlayerName FROM Observations WHERE Sequence=0"));
        Assert.Equal(" Other ", await Sql(db, "SELECT VictimName FROM Observations WHERE Sequence=0"));
        Assert.Equal("Mp40", await Sql(db, "SELECT Weapon FROM Observations WHERE Sequence=0"));
        Assert.Equal("kill", await Sql(db, "SELECT Type FROM Observations WHERE Sequence=0"));
        Assert.Equal(1.5, await Sql(db, "SELECT TimeSeconds FROM Observations WHERE Sequence=0"));
        Assert.Equal("round-old", await Sql(db, "SELECT RoundId FROM Observations WHERE Sequence=0"));
        Assert.Equal(3L, await Sql(db, "SELECT COUNT(*) FROM Observations WHERE TimeSeconds IS NULL AND Type='unknown'"));
        Assert.Equal(5L, await Sql(db, "SELECT COUNT(*) FROM Observations WHERE ServerGuid IS NULL"));
        Assert.Equal(" StG44 ", await Sql(db, "SELECT Weapon FROM Observations WHERE Sequence=4"));
        Assert.Equal(1L, await Sql(db, "SELECT COUNT(*) FROM DeletedUploaders WHERE UserId=88"));
    }

    [Fact]
    public async Task Failed_migration_rolls_back_DDL_backfill_and_version_then_retries_on_new_connection()
    {
        await SeedLegacyAsync();
        await using (var db = await OpenAsync())
            await Sql(db, "CREATE TRIGGER fail_upgrade BEFORE UPDATE ON Observations WHEN OLD.Sequence=2 BEGIN SELECT RAISE(ABORT,'injected backfill failure'); END");
        await Assert.ThrowsAsync<SqliteException>(() => Store.ListAsync(99, 1, default));
        await using (var db = await OpenAsync())
        {
            Assert.Equal(0L, await Sql(db, "PRAGMA user_version"));
            Assert.Equal(3L, await Sql(db, "SELECT COUNT(*) FROM pragma_table_info('Observations')"));
            Assert.Equal(5L, await Sql(db, "SELECT COUNT(*) FROM Observations"));
            Assert.Equal(0L, await Sql(db, "SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'IX_Observations_%'"));
            await Sql(db, "DROP TRIGGER fail_upgrade");
        }
        await Store.ListAsync(99, 1, default);
        await using var check = await OpenAsync();
        Assert.Equal(1L, await Sql(check, "PRAGMA user_version"));
    }

    [Fact]
    public async Task Reimport_can_fill_previously_unknown_server_but_does_not_retarget_a_different_matched_round()
    {
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var now = Instant.FromUtc(2026, 12, 26, 0, 0);
        var original = await Store.SaveAsync(parsed, 7, new("matched-inferred", "old-round"), now, default);
        var rejected = await Store.SaveAsync(parsed, 7, new("matched-inferred", "different-round", ServerGuid: "wrong", ServerResolution: "matched-round"), now, default);
        Assert.True(rejected.Duplicate);
        Assert.Null(rejected.RoundMatch.ServerGuid);
        var upgraded = await Store.SaveAsync(parsed, 7, new("matched-inferred", "old-round", ServerGuid: "canonical", ServerResolution: "matched-round"), now, default);
        Assert.Equal("canonical", upgraded.RoundMatch.ServerGuid);
        Assert.True(upgraded.Duplicate);
        Assert.Equal(original.Id, upgraded.Id);
        Assert.Equal(original.ImportedAt, upgraded.ImportedAt);
        var readback = await Store.GetAsync(original.Id, 7, default);
        Assert.Equal("canonical", readback!.RoundMatch.ServerGuid);
        await using var db = await OpenAsync();
        Assert.Equal((long)parsed.Observations.Count, await Sql(db, "SELECT COUNT(*) FROM Observations WHERE ServerGuid='canonical' AND RoundId='old-round'"));
        Assert.Equal(1L, await Sql(db, "SELECT COUNT(*) FROM Imports"));
    }

    [Fact]
    public async Task Concurrent_independent_connections_upgrade_legacy_schema_once()
    {
        await SeedLegacyAsync();
        await Task.WhenAll(Task.Run(() => Store.ListAsync(99, 1, default)), Task.Run(() => new RecordingStatsStore(Settings).ListAsync(99, 1, default)));
        await using var db = await OpenAsync();
        Assert.Equal(1L, await Sql(db, "PRAGMA user_version"));
        Assert.Equal(5L, await Sql(db, "SELECT COUNT(*) FROM Observations"));
        Assert.Equal(4L, await Sql(db, "SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'IX_Observations_%'"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Canonical_round_can_disambiguate_duplicate_server_names_but_a_round_tie_cannot(bool tied)
    {
        using var fixture = new RecordingFixture();
        fixture.Clock.Now = Instant.FromUtc(2026, 12, 24, 0, 0);
        fixture.Db.Servers.AddRange(Server("first-guid"), Server("second-guid"));
        var start = new DateTime(2026, 12, 23, 12, 17, 34, DateTimeKind.Utc);
        var names = new[] { " skandia ", "Other", "Third" };
        foreach (var name in names) fixture.Db.Players.Add(new Player { Name = name, FirstSeen = start, LastSeen = start });
        foreach (var guid in tied ? new[] { "first-guid", "second-guid" } : new[] { "first-guid" })
        {
            fixture.Db.Rounds.Add(new Round { RoundId = guid + "-round", ServerGuid = guid, ServerName = "Test server",
                MapName = "wake", GameType = "conquest", StartTime = start, EndTime = start.AddMinutes(10) });
            foreach (var name in names) fixture.Db.PlayerSessions.Add(new PlayerSession { PlayerName = name,
                ServerGuid = guid, RoundId = guid + "-round", MapName = "wake", GameType = "conquest",
                StartTime = start, LastSeenTime = start.AddMinutes(10) });
        }
        await fixture.Db.SaveChangesAsync();
        using (var readOnly = fixture.Connection.CreateCommand())
        {
            readOnly.CommandText = "PRAGMA query_only=ON";
            await readOnly.ExecuteNonQueryAsync();
        }
        var sample = RecordingStatsParserTests.Sample.Replace("[2,2,0,\"Other\",0]", "[2,2,0,\"Other\",0],[3,1,0,\"Third\",0]", StringComparison.Ordinal);
        var service = new RecordingStatsService(Store, new RecordingStatsRoundMatcher(fixture.Db, fixture.Clock), fixture.Clock, Settings);
        var receipt = await service.ImportAsync(RecordingStatsParserTests.Stream(sample), 7, default);
        Assert.Equal(tied ? "ambiguous" : "matched-inferred", receipt.RoundMatch.Status);
        Assert.Equal(tied ? null : "first-guid", receipt.RoundMatch.ServerGuid);
        Assert.Equal(tied ? "ambiguous-server-name" : "matched-round", receipt.RoundMatch.ServerResolution);
        Assert.Equal(tied ? null : "first-guid-round", receipt.RoundMatch.RoundId);
        Assert.Equal("client-unverified", receipt.Trust);
        await using var db = await OpenAsync();
        Assert.Equal(tied ? DBNull.Value : "first-guid", await Sql(db, "SELECT ServerGuid FROM Observations LIMIT 1"));
        Assert.Equal(tied ? DBNull.Value : "first-guid-round", await Sql(db, "SELECT RoundId FROM Observations LIMIT 1"));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Legacy_receipts_backfill_only_provable_GUID_and_canonical_round(bool known)
    {
        await SeedLegacyAsync();
        await using (var db = await OpenAsync())
        {
            using var receipt = db.CreateCommand();
            receipt.CommandText = "UPDATE Imports SET Receipt=$receipt";
            receipt.Parameters.AddWithValue("$receipt", JsonSerializer.Serialize(new { RoundMatch = new {
                Status = known ? "matched-inferred" : "ambiguous", RoundId = "legacy-claimed-round",
                ServerGuid = "canonical", ServerResolution = known ? "matched-round" : "unrecognized-legacy-claim" } }));
            await receipt.ExecuteNonQueryAsync();
        }
        await Store.ListAsync(99, 1, default);
        await using var check = await OpenAsync();
        Assert.Equal(known ? "canonical" : DBNull.Value, await Sql(check, "SELECT ServerGuid FROM Observations LIMIT 1"));
        Assert.Equal(known ? "legacy-claimed-round" : DBNull.Value, await Sql(check, "SELECT RoundId FROM Observations LIMIT 1"));
    }

    [Fact]
    public async Task Backfill_crosses_batch_boundaries_and_preserves_orphan_and_malformed_receipt_rows()
    {
        await SeedLegacyAsync();
        await using (var db = await OpenAsync())
            await Sql(db, """
                WITH RECURSIVE n(v) AS (VALUES(5) UNION ALL SELECT v+1 FROM n WHERE v<605)
                INSERT INTO Observations SELECT 'old',v,'{"Kind":"kill","PlayerName":" raw ","Weapon":" Raw "}' FROM n;
                INSERT INTO Imports VALUES('malformed',8,'bad-hash','{bad');
                INSERT INTO Observations VALUES('malformed',0,'{"Kind":"capture","TimeSeconds":4}');
                INSERT INTO Observations VALUES('orphan',0,'{"Kind":"kill","TimeSeconds":5}');
                """);
        await Store.ListAsync(99, 1, default);
        await using var check = await OpenAsync();
        Assert.Equal(608L, await Sql(check, "SELECT COUNT(*) FROM Observations"));
        Assert.Equal(601L, await Sql(check, "SELECT COUNT(*) FROM Observations WHERE PlayerName=' raw ' AND Weapon=' Raw ' AND Type='kill' AND TimeSeconds IS NULL AND RoundId='round-old'"));
        Assert.Equal(2L, await Sql(check, "SELECT COUNT(*) FROM Observations WHERE ImportId IN ('malformed','orphan') AND RoundId IS NULL AND ServerGuid IS NULL"));
        Assert.Equal("{bad", await Sql(check, "SELECT Receipt FROM Imports WHERE Id='malformed'"));
    }

    private async Task SeedLegacyAsync()
    {
        await using var db = await OpenAsync();
        await Sql(db, """
            CREATE TABLE DeletedUploaders(UserId INTEGER PRIMARY KEY);
            INSERT INTO DeletedUploaders VALUES(88);
            CREATE TABLE Imports(Id TEXT PRIMARY KEY,UserId INTEGER NOT NULL,Hash TEXT NOT NULL,Receipt TEXT NOT NULL,UNIQUE(UserId,Hash));
            INSERT INTO Imports VALUES('old',7,'hash','{"RoundMatch":{"Status":"matched-inferred","RoundId":"round-old"}}');
            CREATE TABLE Observations(ImportId TEXT NOT NULL,Sequence INTEGER NOT NULL,Json TEXT NOT NULL,PRIMARY KEY(ImportId,Sequence));
            INSERT INTO Observations VALUES('old',0,'{"Kind":"kill","PlayerName":"skandia","VictimName":" Other ","Weapon":"Mp40","TimeSeconds":1.5}');
            INSERT INTO Observations VALUES('old',1,'{bad');
            INSERT INTO Observations VALUES('old',2,'{"Kind":"Kill","TimeSeconds":"bad"}');
            INSERT INTO Observations VALUES('old',3,'{}');
            INSERT INTO Observations VALUES('old',4,'{"Kind":"shot","TimeSeconds":4,"EvidenceJson":"{\"weapon\":\" StG44 \"}"}');
            """);
    }
}
