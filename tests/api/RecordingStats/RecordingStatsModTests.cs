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

    private static string ModMetadata(string? mod, string? modSource, bool untimed = false)
    {
        var row = new Dictionary<string, object?> { ["k"] = "e", ["e"] = "serverInfo" };
        if (mod is not null) row["mod"] = mod;
        if (modSource is not null) row["modSource"] = modSource;
        if (!untimed) row["t"] = 5;
        return JsonSerializer.Serialize(row);
    }

    private static string WithModMetadata(params string[] rows) => Sample(null).Replace("{\"k\":\"end\"",
        string.Join('\n', rows) + "\n{\"k\":\"end\"", StringComparison.Ordinal);

    [Theory]
    [InlineData("serverSetup", false, false)]
    [InlineData("serverSetup", true, false)]
    [InlineData("serverSetup", false, true)]
    [InlineData("serverSetup", true, true)]
    [InlineData("handshake", false, false)]
    [InlineData("handshake", true, false)]
    [InlineData("handshake", false, true)]
    [InlineData("handshake", true, true)]
    [InlineData(null, false, false)]
    [InlineData(null, true, false)]
    [InlineData(null, false, true)]
    [InlineData(null, true, true)]
    public async Task Authoritative_mod_overrides_provisional_campaignEntry_in_either_order_even_without_timestamps(
        string? authoritativeSource, bool authoritativeFirst, bool untimed)
    {
        var fallback = ModMetadata("infantry", "campaignEntry", untimed);
        var authoritative = ModMetadata(" BF1942 ", authoritativeSource, untimed);
        var source = authoritativeFirst ? WithModMetadata(authoritative, fallback) : WithModMetadata(fallback, authoritative);
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(source), new(), default);
        Assert.Equal("bf1942", parsed.Mod);
        Assert.Equal("No4", Assert.Single(parsed.Observations).Weapon);
        Assert.Equal("client-unverified", parsed.Trust);
    }

    [Theory]
    [InlineData("infantry", "dc", "infantry")]
    [InlineData("dc", "infantry", "dc")]
    [InlineData("../invalid", "infantry", "infantry")]
    [InlineData(null, "infantry", "infantry")]
    [InlineData("infantry", "../invalid", "infantry")]
    [InlineData("../invalid", null, null)]
    [InlineData(null, null, null)]
    public async Task Multiple_campaignEntry_records_retain_only_the_first_valid_fallback(string? first, string? second, string? expected)
    {
        var source = WithModMetadata(ModMetadata(first, "campaignEntry"), ModMetadata(second, "campaignEntry", untimed: true));
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(source), new(), default);
        Assert.Equal(expected, parsed.Mod);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("../invalid")]
    public async Task Missing_or_invalid_authoritative_metadata_does_not_erase_a_valid_fallback(string? mod)
    {
        var source = WithModMetadata(ModMetadata("infantry", "campaignEntry"), ModMetadata(mod, "serverSetup", untimed: true));
        Assert.Equal("infantry", (await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(source), new(), default)).Mod);
    }

    [Theory]
    [InlineData("serverSetup", "handshake")]
    [InlineData("handshake", null)]
    [InlineData(null, "serverSetup")]
    public async Task Distinct_authoritative_mods_still_reject_with_ignored_campaignEntry_between_them(string? firstSource, string? secondSource)
    {
        var source = WithModMetadata(ModMetadata("bf1942", firstSource), ModMetadata("infantry", "campaignEntry"),
            ModMetadata("dc", secondSource, untimed: true));
        var error = await Assert.ThrowsAsync<api.Recordings.RecordingRejectedException>(() =>
            RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(source), new(), default));
        Assert.Equal(400, error.StatusCode);
    }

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
