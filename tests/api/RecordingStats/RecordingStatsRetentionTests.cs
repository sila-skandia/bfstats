using System.Text.Json;
using api.Recordings;
using api.RecordingStats;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsRetentionTests
{
    private static string Recording(string events) => RecordingStatsParserTests.Sample[..RecordingStatsParserTests.Sample.LastIndexOf("{\"k\":\"end\"", StringComparison.Ordinal)]
        + events + "\n{\"k\":\"end\",\"t\":30}\n";

    [Fact]
    public async Task Only_kills_teamkills_attributed_captures_and_consolidated_weapon_totals_are_retained()
    {
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(Recording("""
            {"k":"e","t":7,"e":"score","kind":6,"pid":1,"victim":2,"weaponName":"Mp40"}
            {"k":"e","t":8,"e":"score","kind":0,"pid":1,"victim":2,"weaponName":"stale-No4"}
            {"k":"e","t":9,"e":"score","kind":0,"pid":1,"victim":2,"weaponName":"stale-No4","ago":2}
            {"k":"e","t":10,"e":"score","kind":3,"pid":1,"victim":1,"weaponName":"self"}
            {"k":"e","t":11,"e":"score","kind":1,"pid":1}
            {"k":"e","t":12,"e":"cp","team":1,"pid":1}
            {"k":"x","t":13,"pid":1,"p":[1,2,3]}
            {"k":"p","t":14,"pid":1,"x":1,"y":2,"z":3}
            {"k":"hg","t":15,"pid":1,"w":"No4","at":14}
            {"k":"e","t":16,"e":"gameStatus","status":2}
            {"k":"e","t":17,"e":"score","kind":0,"pid":1,"victim":2,"weaponName":"stale"}
            {"k":"e","t":18,"e":"roundStats","stat":"fired","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":12}]}
            {"k":"e","t":19,"e":"roundStats","stat":"hit","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":3}]}
            {"k":"e","t":20,"e":"roundStats","stat":"fired","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":12}]}
            """)), new(), default);
        Assert.Equal(new[] { "capture", "kill", "teamkill", "weapon-totals" }, parsed.Observations.Select(o => o.Kind).Order(StringComparer.Ordinal));
        var capture = Assert.Single(parsed.Observations, o => o.Kind == "capture");
        Assert.Equal(" skandia ", capture.PlayerName);
        Assert.Null(capture.VictimName);
        Assert.Null(capture.VictimPid);
        Assert.Null(capture.Weapon);
        Assert.DoesNotContain("stale", capture.EvidenceJson, StringComparison.Ordinal);
        var tally = Assert.Single(parsed.FinalWeaponTallies);
        Assert.Equal(12, tally.Fired);
        Assert.Equal(3, tally.Hit);
        Assert.Null(tally.DestroyedVehicles);
        Assert.Equal(0.25, tally.FinalHitRatio);
        Assert.Equal("round-end", tally.Scope);
        var weapon = Assert.Single(parsed.Observations, o => o.Kind == "weapon-totals");
        using var detail = JsonDocument.Parse(weapon.EvidenceJson);
        Assert.Equal("client-roundStats", detail.RootElement.GetProperty("Provenance").GetString());
        Assert.Equal(0.25, detail.RootElement.GetProperty("FinalHitRatio").GetDouble());
        Assert.Equal("client-roundStats", JsonSerializer.SerializeToElement(tally).GetProperty("Provenance").GetString());
        Assert.Equal("client-unverified", parsed.Trust);
        Assert.Null(parsed.Accuracy);
    }

    [Fact]
    public async Task Repeated_same_weapon_templates_do_not_sum_conflicts_and_PID_generations_stay_separate()
    {
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(Recording("""
            {"k":"e","t":7,"e":"gameStatus","status":2}
            {"k":"e","t":8,"e":"roundStats","stat":"fired","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":12},{"tid":5,"tmpl":"No4","n":12}]}
            {"k":"e","t":9,"e":"roundStats","stat":"hit","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":3}]}
            {"k":"e","t":10,"e":"roundStats","stat":"hit","pid":1,"rows":[{"tid":5,"tmpl":"No4","n":4}]}
            {"k":"e","t":11,"e":"destroyPlayer","pid":1}
            {"k":"e","t":12,"e":"createPlayer","pid":1,"name":"New Name"}
            {"k":"e","t":13,"e":"roundStats","stat":"hit","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":1}]}
            """)), new(), default);
        Assert.Equal(2, parsed.Observations.Count(o => o.Kind == "weapon-totals"));
        Assert.DoesNotContain(parsed.Observations, o => o.Kind is "round-tally" or "tally-conflict");
        Assert.Equal(2, parsed.FinalWeaponTallies.Count);
        var old = Assert.Single(parsed.FinalWeaponTallies, t => t.PlayerName == " skandia ");
        Assert.True(old.Conflicting);
        Assert.Equal(12, old.Fired);
        Assert.Equal(3, old.Hit);
        Assert.Null(old.FinalHitRatio);
        var replacement = Assert.Single(parsed.FinalWeaponTallies, t => t.PlayerName == "New Name");
        Assert.NotEqual(old.Generation, replacement.Generation);
        Assert.Null(replacement.Fired);
        Assert.Equal(1, replacement.Hit);
        Assert.Null(replacement.FinalHitRatio);
    }

    [Fact]
    public async Task Missing_actor_or_weapon_stays_unknown_and_finality_is_not_invented()
    {
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(Recording("""
            {"k":"e","t":7,"e":"score","kind":3,"pid":9,"victim":2}
            {"k":"e","t":8,"e":"score","kind":0,"pid":9,"victim":2,"weaponName":"stale"}
            {"k":"e","t":9,"e":"roundStats","stat":"fired","pid":9,"rows":[{"tid":4,"tmpl":" Raw Weapon ","n":12}]}
            {"k":"e","t":10,"e":"roundStats","stat":"hit","pid":9,"rows":[{"tid":4,"tmpl":" Raw Weapon ","n":3}]}
            """)), new(), default);
        var unknown = Assert.Single(parsed.Observations, o => o.Kind == "kill" && o.Pid == 9);
        Assert.Null(unknown.PlayerName);
        Assert.Null(unknown.Weapon);
        Assert.Equal("Other", unknown.VictimName);
        var capture = Assert.Single(parsed.Observations, o => o.Kind == "capture");
        Assert.Null(capture.PlayerName);
        Assert.Null(capture.VictimName);
        Assert.Null(capture.Weapon);
        Assert.Empty(parsed.FinalWeaponTallies);
        Assert.DoesNotContain(parsed.Observations, o => o.Kind == "weapon-totals");
    }

    [Fact]
    public async Task Different_round_segments_never_merge_weapon_totals_or_claim_final_summaries()
    {
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(Recording("""
            {"k":"e","t":7,"e":"gameStatus","status":2}
            {"k":"e","t":8,"e":"roundStats","stat":"fired","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":12}]}
            {"k":"e","t":9,"e":"gameStatus","status":1}
            {"k":"e","t":9.5,"e":"gameStatus","status":2}
            {"k":"e","t":10,"e":"roundStats","stat":"fired","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":7}]}
            """)), new(), default);
        Assert.True(parsed.MultipleRounds);
        Assert.Empty(parsed.FinalWeaponTallies);
        var totals = parsed.Observations.Where(o => o.Kind == "weapon-totals").ToArray();
        Assert.Equal(2, totals.Length);
        foreach (var row in totals)
        {
            using var detail = JsonDocument.Parse(row.EvidenceJson);
            Assert.Equal("quarantined-multi-round", detail.RootElement.GetProperty("Scope").GetString());
            Assert.False(detail.RootElement.GetProperty("Conflicting").GetBoolean());
        }
    }

    [Fact]
    public async Task Early_exit_without_explicit_final_tallies_keeps_combat_but_metrics_are_unavailable()
    {
        var source = Recording("""
            {"k":"e","t":7,"e":"score","kind":0,"pid":1,"victim":2,"weaponName":"stale"}
            {"k":"e","t":8,"e":"roundStats","stat":"fired","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":12}]}
            {"k":"e","t":9,"e":"roundStats","stat":"hit","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":3}]}
            """);
        source = source[..source.LastIndexOf("{\"k\":\"end\"", StringComparison.Ordinal)];
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(source), new(), default);
        Assert.Equal("partial-file-partial-round", parsed.Coverage);
        Assert.Single(parsed.Observations, o => o.Kind == "kill");
        Assert.Single(parsed.Observations, o => o.Kind == "capture");
        Assert.DoesNotContain(parsed.Observations, o => o.Kind == "weapon-totals");
        Assert.Empty(parsed.FinalWeaponTallies);
        Assert.Null(parsed.Accuracy);
    }

    [Fact]
    public async Task Transient_tally_maps_remain_bounded_when_packets_no_longer_become_rows()
    {
        var error = await Assert.ThrowsAsync<RecordingRejectedException>(() => RecordingStatsParser.ParseAsync(
            RecordingStatsParserTests.Stream(Recording("""
                {"k":"e","t":6,"e":"gameStatus","status":2}
                {"k":"e","t":7,"e":"roundStats","stat":"fired","pid":1,"rows":[{"tid":1,"tmpl":"A","n":1},{"tid":2,"tmpl":"B","n":1}]}
                """)), new() { MaxObservations = 2 }, default));
        Assert.Equal(413, error.StatusCode);
    }
}
