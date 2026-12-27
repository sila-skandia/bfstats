using System.Net;
using System.Diagnostics;
using api.RecordingStats;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using api.RecordingStats.Models;

namespace api.tests.RecordingStats;

public sealed partial class RecordingStatsPublicReadTests
{
    [Fact]
    public async Task Oversized_legacy_candidate_ID_is_bounded_before_materializing_private_identifier()
    {
        var id = await Save([Event(0, "capture", 1, PlayerName: "Raw")]);
        await Sql("UPDATE Observations SET ImportId=hex(zeroblob(1000)) WHERE ImportId=$id; UPDATE Imports SET Id=hex(zeroblob(1000)) WHERE Id=$id", id);
        using var response = await client.GetAsync(Player("Raw"));
        Assert.Equal(HttpStatusCode.UnprocessableEntity, response.StatusCode);
    }

    [Fact]
    public async Task Cumulative_read_row_budget_is_shared_across_distinct_selected_rounds()
    {
        RecordingObservation[] rows = [Event(0, "kill", 1, PlayerName: "Raw", VictimName: "Other", Weapon: "W"),
            Event(1, "kill", 2, PlayerName: "Raw", VictimName: "Other", Weapon: "W"),
            Event(2, "kill", 3, PlayerName: "Raw", VictimName: "Other", Weapon: "W")];
        await Save(rows); await Save(rows, "round-2");
        var settings = app.Services.GetRequiredService<IOptions<RecordingStatsOptions>>().Value;
        settings.PublicReadMaxInspectedRows = 10;
        Assert.Equal(3, (await Get(Round("Raw"))).GetProperty("metrics").GetProperty("kills").GetInt64());
        Assert.Equal(3, (await Get(Round("Raw", "round-2"))).GetProperty("metrics").GetProperty("kills").GetInt64());
        using var combined = await client.GetAsync(Player("Raw"));
        Assert.Equal(HttpStatusCode.UnprocessableEntity, combined.StatusCode);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Native_progress_interrupts_real_synchronous_SQLite_step_and_disposal_removes_hook(bool deadline)
    {
        await using var db = new SqliteConnection("Data Source=:memory:");
        await db.OpenAsync();
        var settings = new RecordingStatsOptions { PublicReadMaxVmSteps = deadline ? 20_000_000 : 1000,
            PublicReadTimeoutMilliseconds = deadline ? 1 : 2000 };
        using var cmd = db.CreateCommand();
        cmd.CommandText = "WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<10000000) SELECT SUM(v) FROM n";
        using (var budget = new RecordingPublicReadBudget(db, settings, default))
        {
            var interrupted = await Assert.ThrowsAsync<SqliteException>(async () => await cmd.ExecuteScalarAsync());
            Assert.Equal(9, interrupted.SqliteErrorCode);
            Assert.Equal(422, Assert.Throws<api.Recordings.RecordingRejectedException>(budget.Check).StatusCode);
        }
        cmd.CommandText = "SELECT 1";
        Assert.Equal(1L, await cmd.ExecuteScalarAsync());
    }

    [Theory]
    [InlineData("PublicReadMaxInspectedRows", 10)]
    [InlineData("PublicReadMaxInspectedBytes", 2048)]
    [InlineData("PublicReadMaxVmSteps", 1000)]
    [InlineData("PublicReadTimeoutMilliseconds", 1)]
    public async Task Dense_indexed_name_queries_enforce_actual_work_and_deadline_budgets(string setting, int limit)
    {
        var id = await Save([Event(0, "kill", 1, 1, "Raw", 2, "Other", "W")]);
        await Sql("""
            WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<20000)
            INSERT INTO Observations(ImportId,Sequence,Json,PlayerName,VictimName,Weapon,Type,ServerGuid,RoundId,TimeSeconds) SELECT ImportId,v,json_set(Json,'$.Sequence',v),PlayerName,VictimName,Weapon,Type,ServerGuid,RoundId,TimeSeconds
            FROM n CROSS JOIN Observations WHERE ImportId=$id AND Sequence=0
            """, id);
        var settings = app.Services.GetRequiredService<IOptions<RecordingStatsOptions>>().Value;
        settings.GetType().GetProperty(setting)?.SetValue(settings, limit);
        var started = Stopwatch.GetTimestamp();
        using var result = await client.GetAsync(Player("Raw"));
        Assert.Equal(HttpStatusCode.UnprocessableEntity, result.StatusCode);
        Assert.True(Stopwatch.GetElapsedTime(started) < TimeSpan.FromSeconds(6));
        Assert.True(result.Headers.CacheControl?.NoStore);
    }

    [Fact]
    public void Candidate_discovery_caps_distinct_indexed_IDs_before_any_receipt_or_observation_validation()
    {
        Assert.Contains("DISTINCT ImportId", RecordingStatsPublicReader.CandidateSql, StringComparison.Ordinal);
        Assert.Contains("LIMIT 10001", RecordingStatsPublicReader.CandidateSql, StringComparison.Ordinal);
        Assert.DoesNotContain("GROUP BY", RecordingStatsPublicReader.CandidateSql, StringComparison.Ordinal);
        Assert.DoesNotContain("ORDER BY", RecordingStatsPublicReader.CandidateSql, StringComparison.Ordinal);
        Assert.DoesNotContain("Receipt", RecordingStatsPublicReader.CandidateSql, StringComparison.Ordinal);
        Assert.DoesNotContain("json_", RecordingStatsPublicReader.CandidateSql, StringComparison.Ordinal);
        // Verify the installed SDK really exposes the native synchronous-step progress hook used for interruption.
        Assert.NotNull(typeof(SqliteConnection).GetProperty("Handle"));
        Assert.Contains(typeof(SQLitePCL.raw).GetMethods(), m => m.Name == "sqlite3_progress_handler");
    }

    [Theory]
    [InlineData("missing")]
    [InlineData("complete")]
    [InlineData("generation")]
    [InlineData("different-weapon")]
    public async Task Ambiguous_same_name_participant_scopes_never_union_accuracy(string variant)
    {
        await Save([Event(0, "kill", 1, 1, "Raw", 3, "Other", "W"), Tally(1, "Raw", "W", 1, 0, 10, 2)],
            coverage: "round-end-observed-partial-coverage");
        var control = (await Get(Round("Raw"))).GetProperty("metrics").GetProperty("finalCounts");
        Assert.Equal(10, control.GetProperty("fired").GetInt64());
        Assert.Equal(0.2, control.GetProperty("hitRatio").GetDouble());
        Assert.False(control.GetProperty("partial").GetBoolean());
        var secondPid = variant == "generation" ? 1 : 2;
        var secondGeneration = variant == "generation" ? 1 : 0;
        var secondWeapon = variant == "different-weapon" ? "W2" : "W";
        var rows = new List<RecordingObservation> {
            Event(0, "kill", 1, 1, "Raw", 3, "Other", "W"),
            Event(1, "kill", 2, secondPid, "Raw", 3, "Other", secondWeapon, Generation: secondGeneration),
            Tally(2, "Raw", "W", 1, 0, 10, 2) };
        if (variant != "missing") rows.Add(Tally(3, "Raw", secondWeapon, secondPid, secondGeneration, 20, 4));
        await Save(rows.ToArray(), duration: 200, coverage: "round-end-observed-partial-coverage");
        var detail = await Get(Round("Raw"));
        Assert.Equal(2, detail.GetProperty("metrics").GetProperty("kills").GetInt64());
        var summary = await Get(Player("Raw"));
        foreach (var projection in new[] { detail, summary })
        {
            var finals = projection.GetProperty("weapons").EnumerateArray()
                .Select(w => w.GetProperty("metrics").GetProperty("finalCounts"))
                .Append(projection.GetProperty("metrics").GetProperty("finalCounts"));
            foreach (var final in finals)
            {
                Assert.Equal(System.Text.Json.JsonValueKind.Null, final.GetProperty("fired").ValueKind);
                Assert.Equal(System.Text.Json.JsonValueKind.Null, final.GetProperty("hit").ValueKind);
                Assert.Equal(System.Text.Json.JsonValueKind.Null, final.GetProperty("hitRatio").ValueKind);
                Assert.Equal(0, final.GetProperty("pairedFired").GetInt64());
                Assert.Equal(0, final.GetProperty("pairedHit").GetInt64());
                Assert.Equal(0, final.GetProperty("pairedEvidenceCount").GetInt32());
                Assert.True(final.GetProperty("partial").GetBoolean());
            }
        }
    }

    [Theory]
    [InlineData("scalar-player")]
    [InlineData("scalar-victim")]
    [InlineData("scalar-weapon")]
    [InlineData("scalar-time")]
    [InlineData("json-player")]
    [InlineData("json-victim")]
    [InlineData("json-weapon")]
    [InlineData("json-time")]
    [InlineData("historical")]
    [InlineData("missing-actor-pid")]
    [InlineData("missing-victim-pid")]
    [InlineData("equal-pids")]
    [InlineData("capture-fields")]
    [InlineData("tally-player")]
    [InlineData("tally-weapon")]
    [InlineData("teamkill-unknown-victim-name")]
    public async Task Inconsistent_or_parser_impossible_evidence_is_unavailable(string mutation)
    {
        var row = mutation.StartsWith("tally", StringComparison.Ordinal) ? Tally(0, "Raw", "W", 1, 0, 10, 2)
            : mutation == "capture-fields" ? new RecordingObservation(0, "capture", 1, 1, "Raw")
            : new RecordingObservation(0, "kill", 1, 1, "Raw", 2, "Other", "W");
        var id = await Save([row], coverage: "round-end-observed-partial-coverage");
        var sql = mutation switch
        {
            "teamkill-unknown-victim-name" => "UPDATE Observations SET Type='teamkill',Json=json_set(Json,'$.Kind','teamkill','$.VictimPid',NULL) WHERE ImportId=$id",
            "scalar-player" or "tally-player" => "UPDATE Observations SET PlayerName='Forged' WHERE ImportId=$id",
            "scalar-victim" => "UPDATE Observations SET VictimName='Forged' WHERE ImportId=$id",
            "scalar-weapon" or "tally-weapon" => "UPDATE Observations SET Weapon='Forged' WHERE ImportId=$id",
            "scalar-time" => "UPDATE Observations SET TimeSeconds=2 WHERE ImportId=$id",
            "json-player" => "UPDATE Observations SET Json=json_set(Json,'$.PlayerName','Forged') WHERE ImportId=$id",
            "json-victim" => "UPDATE Observations SET Json=json_set(Json,'$.VictimName','Forged') WHERE ImportId=$id",
            "json-weapon" => "UPDATE Observations SET Json=json_set(Json,'$.Weapon','Forged') WHERE ImportId=$id",
            "json-time" => "UPDATE Observations SET Json=json_set(Json,'$.TimeSeconds',2) WHERE ImportId=$id",
            "historical" => "UPDATE Observations SET Json=json_set(Json,'$.Historical',json('true')) WHERE ImportId=$id",
            "missing-actor-pid" => "UPDATE Observations SET Json=json_remove(Json,'$.Pid') WHERE ImportId=$id",
            "missing-victim-pid" => "UPDATE Observations SET Json=json_remove(Json,'$.VictimPid') WHERE ImportId=$id",
            "equal-pids" => "UPDATE Observations SET Json=json_set(Json,'$.VictimPid',1) WHERE ImportId=$id",
            _ => "UPDATE Observations SET VictimName='Other',Weapon='W',Json=json_set(Json,'$.VictimPid',2,'$.VictimName','Other','$.Weapon','W') WHERE ImportId=$id"
        };
        await Sql(sql, id);
        var player = mutation is "scalar-player" or "scalar-victim" or "tally-player" ? "Forged" : "Raw";
        var summary = await Get(Player(player));
        Assert.Equal(0, summary.GetProperty("roundCount").GetInt32());
        Assert.Equal(1, summary.GetProperty("coverage").GetProperty("excludedUnavailable").GetInt32());
        using var detail = await client.GetAsync(Round(player));
        Assert.Equal(HttpStatusCode.NotFound, detail.StatusCode);
    }
}
