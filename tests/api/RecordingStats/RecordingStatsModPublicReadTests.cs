using api.RecordingStats;
using api.RecordingStats.Models;
using NodaTime;

namespace api.tests.RecordingStats;

public sealed partial class RecordingStatsPublicReadTests
{
    private async Task<string> SaveMod(string? mod, string round = "round-1", double duration = 100, int user = 7,
        RecordingObservation[]? rows = null)
    {
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsModTests.Sample(mod)), new(), default);
        var receipt = await store.SaveAsync(parsed with { ContentHash = Guid.NewGuid().ToString("N"), DurationSeconds = duration,
            Coverage = "round-end-observed-partial-coverage", Observations = rows ?? [Event(0, "kill", 1, PlayerName: "Raw", VictimName: "Other", Weapon: "No4"),
                Tally(1, "Raw", "No4", 1, 0, mod == "dc" ? 20 : 10, mod == "dc" ? 8 : 2),
                Tally(2, "Raw", "allweapons", 1, 0, mod == "dc" ? 40 : 30, mod == "dc" ? 16 : 6)] },
            user, new("matched-inferred", round, ServerGuid: "canonical", ServerResolution: "matched-round"),
            Instant.FromUtc(2026, 12, 26, 0, 0), default);
        return receipt.Id;
    }

    [Theory]
    [InlineData("import")]
    [InlineData("receipt")]
    [InlineData("observation")]
    [InlineData("observation-json")]
    [InlineData("receipt-missing")]
    [InlineData("invalid-canonical")]
    [InlineData("empty")]
    [InlineData("oversized")]
    [InlineData("wrong-type")]
    public async Task Conflicting_or_invalid_mod_projections_exclude_only_that_source_and_reselect_safe_evidence(string corruption)
    {
        await SaveMod(null, duration: 10, rows: [Event(0, "capture", 1, PlayerName: "Raw")]);
        var bad = await SaveMod("dc", duration: 1000);
        await Sql(corruption switch
        {
            "import" => "UPDATE Imports SET Mod='bf1942' WHERE Id=$id",
            "receipt" => "UPDATE Imports SET Receipt=json_set(Receipt,'$.Mod','bf1942') WHERE Id=$id",
            "observation" => "UPDATE Observations SET Mod='bf1942' WHERE ImportId=$id AND Sequence=2",
            "observation-json" => "UPDATE Observations SET Json=json_set(Json,'$.Mod','bf1942') WHERE ImportId=$id AND Sequence=2",
            "receipt-missing" => "UPDATE Imports SET Receipt=json_remove(Receipt,'$.Mod') WHERE Id=$id",
            "invalid-canonical" => "UPDATE Imports SET Mod=' DC ',Receipt=json_set(Receipt,'$.Mod',' DC ') WHERE Id=$id; UPDATE Observations SET Mod=' DC ',Json=json_set(Json,'$.Mod',' DC ') WHERE ImportId=$id",
            "empty" => "UPDATE Imports SET Mod='',Receipt=json_set(Receipt,'$.Mod','') WHERE Id=$id; UPDATE Observations SET Mod='',Json=json_set(Json,'$.Mod','') WHERE ImportId=$id",
            "oversized" => "UPDATE Imports SET Mod=hex(zeroblob(65)),Receipt=json_set(Receipt,'$.Mod',hex(zeroblob(65))) WHERE Id=$id",
            _ => "UPDATE Imports SET Receipt=json_set(Receipt,'$.Mod',42) WHERE Id=$id"
        }, bad);
        var detail = await Get(Round("Raw"));
        Assert.Equal(1, detail.GetProperty("metrics").GetProperty("captures").GetInt64());
        Assert.Equal(0, detail.GetProperty("metrics").GetProperty("kills").GetInt64());
        Assert.Equal(1, detail.GetProperty("coverage").GetProperty("excludedUnavailable").GetInt32());
    }

    [Fact]
    public async Task Migrated_unknown_mod_and_expansion_IDs_remain_separate_from_vanilla_and_each_other()
    {
        var old = await SaveMod(null);
        await Sql("UPDATE Imports SET Receipt=json_remove(Receipt,'$.Mod') WHERE Id=$id; UPDATE Observations SET Json=json_remove(Json,'$.Mod') WHERE ImportId=$id", old);
        await SaveMod("bf1942", "round-2");
        await SaveMod("xpack1", "round-3");
        await SaveMod("xpack2", "round-4");
        var summary = await Get(Player("Raw"));
        Assert.Equal(4, summary.GetProperty("roundCount").GetInt32());
        var no4 = summary.GetProperty("weapons").EnumerateArray().Where(w => w.GetProperty("weapon").GetString() == "No4").ToArray();
        Assert.Equal(new string?[] { null, "bf1942", "xpack1", "xpack2" }, no4.Select(w => w.GetProperty("mod").GetString()));
        Assert.All(no4, w => Assert.Equal(1, w.GetProperty("metrics").GetProperty("kills").GetInt64()));
        Assert.Equal(System.Text.Json.JsonValueKind.Null, (await Get(Round("Raw"))).GetProperty("mod").ValueKind);
    }

    [Fact]
    public async Task Same_canonical_round_with_conflicting_source_mods_still_selects_ONE_source_for_mod_combat_and_finals()
    {
        await SaveMod("bf1942");
        await SaveMod("dc", duration: 200, user: 8, rows: [Event(0, "capture", 1, PlayerName: "Raw")]);
        var summary = await Get(Player("Raw"));
        Assert.Equal(1, summary.GetProperty("roundCount").GetInt32());
        Assert.Equal(0, summary.GetProperty("metrics").GetProperty("kills").GetInt64());
        Assert.Equal(1, summary.GetProperty("metrics").GetProperty("captures").GetInt64());
        Assert.Equal(1, summary.GetProperty("coverage").GetProperty("additionalRecordingsNotCombined").GetInt32());
        var detail = await Get(Round("Raw"));
        Assert.Equal("dc", detail.GetProperty("mod").GetString());
        Assert.Equal(System.Text.Json.JsonValueKind.Null, detail.GetProperty("metrics").GetProperty("finalCounts").GetProperty("fired").ValueKind);
        var revision = detail.GetProperty("revision").GetString();
        await Sql("UPDATE Imports SET Mod='bf1942',Receipt=json_set(Receipt,'$.Mod','bf1942') WHERE UserId=8; UPDATE Observations SET Mod='bf1942',Json=json_set(Json,'$.Mod','bf1942') WHERE ImportId IN (SELECT Id FROM Imports WHERE UserId=8)");
        Assert.NotEqual(revision, (await Get(Round("Raw"))).GetProperty("revision").GetString());
    }

    [Fact]
    public async Task Player_weapon_and_tally_rows_are_keyed_by_recorded_mod_without_changing_overall_metrics_or_round_selection()
    {
        await SaveMod("bf1942");
        await SaveMod("dc", "round-2");
        var summary = await Get(Player("Raw"));
        var weapons = summary.GetProperty("weapons").EnumerateArray().ToArray();
        Assert.Equal(4, weapons.Length);
        foreach (var weapon in weapons)
        {
            var mod = weapon.GetProperty("mod").GetString();
            Assert.Contains(mod, new[] { "bf1942", "dc" });
            var no4 = weapon.GetProperty("weapon").GetString() == "No4";
            var metrics = weapon.GetProperty("metrics");
            Assert.Equal(no4 ? 1 : 0, metrics.GetProperty("kills").GetInt64());
            Assert.Equal(no4 ? mod == "dc" ? 20 : 10 : mod == "dc" ? 40 : 30,
                metrics.GetProperty("finalCounts").GetProperty("fired").GetInt64());
        }
        Assert.Equal(2, summary.GetProperty("roundCount").GetInt32());
        Assert.Equal(2, summary.GetProperty("metrics").GetProperty("kills").GetInt64());
        Assert.Equal(100, summary.GetProperty("metrics").GetProperty("finalCounts").GetProperty("pairedFired").GetInt64());
        Assert.Equal(32, summary.GetProperty("metrics").GetProperty("finalCounts").GetProperty("pairedHit").GetInt64());
        var detail = await Get(Round("Raw"));
        Assert.Equal("bf1942", detail.GetProperty("mod").GetString());
        Assert.All(detail.GetProperty("weapons").EnumerateArray(), w => Assert.Equal("bf1942", w.GetProperty("mod").GetString()));
        Assert.Equal("client-unverified", detail.GetProperty("provenance").GetString());
    }
}
