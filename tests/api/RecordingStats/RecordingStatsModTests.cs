using System.Text.Json;
using api.RecordingStats;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsModTests
{
    internal static string Sample(string? mod) => RecordingStatsParserTests.Sample.Replace(
        "{\"k\":\"e\",\"t\":0,\"e\":\"serverName\"",
        (mod is null ? "" : "{\"k\":\"e\",\"t\":0,\"e\":\"serverInfo\",\"mod\":" + JsonSerializer.Serialize(mod) + "}\n")
            + "{\"k\":\"e\",\"t\":0,\"e\":\"serverName\"", StringComparison.Ordinal);

    [Theory]
    [InlineData("dc", true)]
    [InlineData(" BF1942 ", false)]
    [InlineData("../invalid", false)]
    public async Task Changed_valid_serverInfo_mod_is_rejected_not_stamped_over_earlier_combat(string secondMod, bool reject)
    {
        var source = Sample("bf1942").Replace("{\"k\":\"end\"",
            "{\"k\":\"e\",\"e\":\"serverInfo\",\"t\":5,\"mod\":" + JsonSerializer.Serialize(secondMod) + "}\n{\"k\":\"end\"", StringComparison.Ordinal);
        var task = RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(source), new(), default);
        if (reject)
        {
            var error = await Assert.ThrowsAsync<api.Recordings.RecordingRejectedException>(() => task);
            Assert.Equal(400, error.StatusCode);
        }
        else Assert.Equal("bf1942", (await task).Mod);
    }

    [Fact]
    public async Task Conflicting_metadata_without_a_combat_timestamp_is_still_structurally_rejected()
    {
        var source = Sample("bf1942").Replace("{\"k\":\"end\"",
            "{\"k\":\"e\",\"e\":\"serverInfo\",\"mod\":\"dc\"}\n{\"k\":\"end\"", StringComparison.Ordinal);
        await Assert.ThrowsAsync<api.Recordings.RecordingRejectedException>(() =>
            RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(source), new(), default));
    }

    [Fact]
    public async Task Header_only_mod_is_not_format_metadata()
    {
        var source = Sample(null).Replace("\"k\":\"h\"", "\"k\":\"h\",\"mod\":\"bf1942\"", StringComparison.Ordinal);
        Assert.Null((await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(source), new(), default)).Mod);
    }

    [Theory]
    [InlineData(" BF1942 ", "bf1942")]
    [InlineData("DesertCombat", "desertcombat")]
    [InlineData("xpack_2-test", "xpack_2-test")]
    [InlineData(null, null)]
    [InlineData("", null)]
    [InlineData("../bf1942", null)]
    [InlineData("bad mod", null)]
    [InlineData("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", null)]
    public async Task Parser_preserves_only_canonical_recorded_mod_never_infers_vanilla_from_No4_or_level(string? mod, string? expected)
    {
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(Sample(mod)), new(), default);
        var json = JsonSerializer.SerializeToElement(parsed);
        Assert.True(json.TryGetProperty("Mod", out var actual), "Parsed recording must expose nullable recording Mod.");
        Assert.Equal(expected, actual.GetString());
        Assert.Equal("client-unverified", parsed.Trust);
        Assert.Equal("No4", Assert.Single(parsed.Observations).Weapon);
    }
}
