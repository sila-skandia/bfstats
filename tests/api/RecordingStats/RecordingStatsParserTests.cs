using System.Text;
using api.RecordingStats;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsParserTests
{
    internal const string Sample = """
        {"k":"h","v":6,"engine":"unreal","game":"bf1942","start":"2026-12-23T22:17:34"}
        {"k":"e","t":0,"e":"serverName","name":"Test server"}
        {"k":"e","t":0,"e":"setLevel","level":"bf1942/levels/wake/","mode":"conquest.con"}
        {"k":"roster","t":0,"p":[[1,1,0," skandia ",1],[2,2,0,"Other",0]]}
        {"k":"e","t":1,"e":"score","kind":3,"pid":1,"victim":2,"weaponName":"No4"}
        {"k":"tk","t":2,"v":[100,90]}
        {"k":"ps","t":3,"ps":[[1,2,1,0,30,0,0,0]]}
        {"k":"f","t":4,"pid":1,"local":1,"w":"No4"}
        {"k":"hm","t":5,"pid":1,"at":4.8}
        {"k":"end","t":6}
        """;

    internal static MemoryStream Stream(string text) => new(Encoding.UTF8.GetBytes(text));
    private static string BeforeEnd => Sample[..Sample.LastIndexOf("{\"k\":\"end\"", StringComparison.Ordinal)];
    private static string WithRecords(string records) => BeforeEnd + records + "\n{\"k\":\"end\",\"t\":13}\n";

    [Theory]
    [InlineData("{\"k\":\"e\",\"t\":7,\"e\":\"score\",\"kind\":3,\"pid\":1,\"victim\":2,\"weaponName\":\"No4\"}")]
    [InlineData("{\"k\":\"e\",\"t\":7,\"e\":\"gameStatus\",\"status\":2}")]
    [InlineData("{\"k\":\"e\",\"t\":7,\"e\":\"roundStats\",\"stat\":\"fired\",\"pid\":1,\"rows\":[{\"tid\":4,\"tmpl\":\"No4\",\"n\":12}]}")]
    [InlineData("{\"k\":\"h\",\"v\":6,\"startUtc\":\"2026-12-23T00:00:00Z\"}")]
    [InlineData("[]")]
    [InlineData("{broken")]
    public async Task Any_nonblank_content_after_end_is_rejected(string appended)
    {
        var error = await Assert.ThrowsAsync<api.Recordings.RecordingRejectedException>(() =>
            RecordingStatsParser.ParseAsync(Stream(Sample + "\n" + appended), new(), default));
        Assert.Equal(400, error.StatusCode);
    }

    [Fact]
    public async Task A_second_header_before_end_is_rejected()
    {
        var error = await Assert.ThrowsAsync<api.Recordings.RecordingRejectedException>(() =>
            RecordingStatsParser.ParseAsync(Stream(WithRecords("{\"k\":\"h\",\"v\":6}")), new(), default));
        Assert.Equal(400, error.StatusCode);
    }

    [Fact]
    public async Task Blank_lines_after_end_are_allowed_but_do_not_authenticate_client_evidence()
    {
        var parsed = await RecordingStatsParser.ParseAsync(Stream(Sample + "\n \t\r\n"), new(), default);
        Assert.Equal("client-unverified", parsed.Trust);
        Assert.Equal("closed-file-partial-round", parsed.Coverage);
    }

    [Fact]
    public async Task A_final_invalid_record_is_partial_evidence_not_an_unhandled_error()
    {
        var parsed = await RecordingStatsParser.ParseAsync(Stream(BeforeEnd + "[]"), new(), default);
        Assert.NotEmpty(parsed.Observations);
    }

    [Fact]
    public async Task Bounded_observations_reject_instead_of_truncating_silently()
    {
        var error = await Assert.ThrowsAsync<api.Recordings.RecordingRejectedException>(() => RecordingStatsParser.ParseAsync(Stream(Sample), new() { MaxObservations = 2 }, default));
        Assert.Equal(413, error.StatusCode);
    }

    [Fact]
    public async Task Duplicate_kill_events_are_retained_as_duplicates_not_extra_weapon_kills()
    {
        const string duplicate = """
            {"k":"e","t":1,"e":"score","kind":3,"pid":1,"victim":2,"weaponName":"No4"}
            """;
        var parsed = await RecordingStatsParser.ParseAsync(Stream(WithRecords(duplicate)), new(), default);
        Assert.Single(parsed.Observations, o => o.Kind == "kill");
        Assert.Single(parsed.Observations, o => o.Kind == "duplicate-kill");
    }

    [Fact]
    public async Task Restart_after_midround_end_is_quarantined_instead_of_merged()
    {
        const string events = """
            {"k":"e","t":7,"e":"gameStatus","status":2}
            {"k":"e","t":8,"e":"gameStatus","status":1}
            """;
        var parsed = await RecordingStatsParser.ParseAsync(Stream(WithRecords(events)), new(), default);
        Assert.True(parsed.MultipleRounds);
        Assert.Empty(parsed.FinalWeaponTallies);
    }

    [Fact]
    public async Task Final_hit_ratio_uses_explicit_round_end_counts_only_and_is_not_a_timeline()
    {
        const string tallies = """
            {"k":"e","t":7,"e":"gameStatus","status":2}
            {"k":"e","t":8,"e":"roundStats","stat":"fired","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":12}]}
            {"k":"e","t":8.1,"e":"roundStats","stat":"hit","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":3}]}
            {"k":"e","t":8.2,"e":"roundStats","stat":"destroyed","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":2}]}
            """;
        var parsed = await RecordingStatsParser.ParseAsync(Stream(WithRecords(tallies)), new(), default);
        var weapon = Assert.Single(parsed.FinalWeaponTallies);
        Assert.Equal(12, weapon.Fired);
        Assert.Equal(3, weapon.Hit);
        Assert.Equal(2, weapon.DestroyedVehicles);
        Assert.Equal(0.25, weapon.FinalHitRatio);
        Assert.Null(parsed.Accuracy);
    }

    [Fact]
    public async Task Round_end_tallies_survive_round_over_and_duplicate_chunks_do_not_sum()
    {
        const string tallies = """
            {"k":"e","t":7,"e":"gameStatus","status":2}
            {"k":"e","t":8,"e":"roundStats","stat":"fired","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":12}]}
            {"k":"e","t":8.1,"e":"roundStats","stat":"fired","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":12}]}
            {"k":"e","t":8.2,"e":"roundStats","stat":"hit","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":3}]}
            {"k":"e","t":8.3,"e":"roundStats","stat":"destroyed","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":1}]}
            {"k":"e","t":8.4,"e":"roundStats","stat":"hit","pid":1,"rows":[{"tid":4,"tmpl":"No4","n":4}]}
            """;
        var parsed = await RecordingStatsParser.ParseAsync(Stream(WithRecords(tallies)), new(), default);
        Assert.Equal(3, parsed.Observations.Count(o => o.Kind == "round-tally"));
        Assert.Single(parsed.Observations, o => o.Kind == "tally-conflict");
        Assert.Equal("round-end-observed-partial-coverage", parsed.Coverage);
        Assert.Null(parsed.Accuracy);
    }

    [Fact]
    public async Task Pid_reuse_is_separate_and_historical_or_postround_kills_are_not_weapon_kills()
    {
        const string events = """
            {"k":"e","t":7,"e":"destroyPlayer","pid":1}
            {"k":"e","t":8,"e":"createPlayer","pid":1,"name":"Replacement"}
            {"k":"e","t":9,"e":"score","kind":3,"pid":1,"victim":2,"weaponName":"K98"}
            {"k":"e","t":10,"e":"score","kind":3,"pid":1,"victim":2,"weaponName":"K98","ago":2}
            {"k":"e","t":11,"e":"gameStatus","status":2}
            {"k":"e","t":12,"e":"score","kind":3,"pid":1,"victim":2,"weaponName":"K98"}
            """;
        var parsed = await RecordingStatsParser.ParseAsync(Stream(WithRecords(events)), new(), default);
        var kills = parsed.Observations.Where(o => o.Kind == "kill").ToArray();
        Assert.Equal(2, kills.Length);
        Assert.Equal("Replacement", kills[1].PlayerName);
        Assert.NotEqual(kills[0].Generation, kills[1].Generation);
    }

    [Fact]
    public async Task Reads_actual_structured_events_without_normalizing_identity_or_inventing_accuracy()
    {
        var parsed = await RecordingStatsParser.ParseAsync(Stream(Sample), new(), default);
        Assert.Equal("wake", parsed.Level);
        Assert.Equal("closed-file-partial-round", parsed.Coverage);
        Assert.Equal("client-unverified", parsed.Trust);
        var kill = Assert.Single(parsed.Observations, o => o.Kind == "kill");
        Assert.Equal(" skandia ", kill.PlayerName);
        Assert.Equal("Other", kill.VictimName);
        Assert.Equal("No4", kill.Weapon);
        Assert.Equal(1, kill.TimeSeconds);
        Assert.Single(parsed.Observations, o => o.Kind == "scoreboard");
        Assert.Single(parsed.Observations, o => o.Kind == "tickets");
        Assert.Null(parsed.Accuracy);
        Assert.Contains("not", parsed.AccuracyUnavailableReason);
    }
}
