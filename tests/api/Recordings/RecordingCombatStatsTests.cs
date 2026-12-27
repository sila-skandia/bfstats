using System.Text.Json;
using api.Recordings;
using api.Recordings.Models;
using Microsoft.EntityFrameworkCore;

namespace api.tests.Recordings;

public sealed class RecordingCombatStatsTests
{
    [Theory]
    [InlineData("2.0", null)]
    [InlineData("server-replay-recorder/3", null)]
    [InlineData("unreal/1", "unreal")]
    public async Task Upload_StoresWeaponKillsInternallyAndKeepsThemOutOfRecordingResponses(string plus, string? engine)
    {
        using var fixture = new RecordingFixture();
        var header = JsonSerializer.Serialize(new { k = "h", v = 5, plus, engine });
        var text = header + "\n" + """
            {"k":"e","t":0,"e":"setLevel","level":"bf1942/levels/bocage/","mode":"conquest.con"}
            {"k":"roster","t":0,"p":[[1,1,0,"skandia",1],[2,2,0,"Rut",0]]}
            {"k":"e","t":1,"e":"score","kind":3,"pid":1,"victim":2,"weaponName":"Thompson"}
            {"k":"e","t":2,"e":"score","kind":3,"pid":1,"victim":2,"weaponName":"thompson"}
            {"k":"e","t":3,"e":"score","kind":6,"pid":1,"victim":3,"weaponName":"Thompson"}
            {"k":"e","t":4,"e":"score","kind":4,"pid":1,"victim":2,"weaponName":"Thompson"}
            {"k":"e","t":5,"e":"score","kind":3,"pid":1,"victim":1,"weaponName":"Thompson"}
            {"k":"e","t":6,"e":"score","kind":3,"pid":1,"victim":-1,"weaponName":"Thompson"}
            {"k":"e","t":7,"e":"score","kind":3,"pid":1,"victim":2,"weaponName":"Thompson","ago":2}
            {"k":"e","t":8,"e":"destroyPlayer","pid":1}
            {"k":"e","t":9,"e":"score","kind":3,"pid":1,"victim":2,"weaponName":"MP40"}
            {"k":"e","t":10,"e":"createPlayer","pid":1,"team":1,"ai":0,"name":"New player"}
            {"k":"e","t":11,"e":"score","kind":3,"pid":1,"victim":2,"weapon":42}
            {"k":"e","t":12,"e":"gameStatus","status":2}
            {"k":"e","t":13,"e":"score","kind":3,"pid":1,"victim":2,"weaponName":"MP40"}
            {"k":"e","t":14,"e":"gameStatus","status":3}
            {"k":"e","t":15,"e":"score","kind":3,"pid":1,"victim":2,"weaponName":"MP40"}
            {"k":"e","t":16,"e":"gameStatus","status":1}
            {"k":"e","t":17,"e":"score","kind":3,"pid":2,"victim":1,"weaponName":"MP40"}
            {"k":"end","t":18}
            """;
        // The fixture's server variant has no join metadata, so the uploader
        // confirms its mod before combat stats are stored.
        var upload = await fixture.UploadAsync(text, new RecordingUploadMeta(
            null, null, null, "bf1942", null, null, null, null, null, null));
        var detail = Assert.IsType<RecordingDetailDto>(await fixture.Service.GetAsync(upload.Slug, actor: null, default));
        Assert.Equal(engine, detail.Engine);
        foreach (var response in (RecordingDetailDto[])[upload, detail])
        {
            using var publicDetail = JsonSerializer.SerializeToDocument(response, JsonSerializerOptions.Web);
            Assert.False(publicDetail.RootElement.TryGetProperty("combatStats", out _));
        }

        var json = await fixture.Db.Recordings.AsNoTracking().Where(row => row.Slug == upload.Slug)
            .Select(row => row.CombatStatsJson).SingleAsync();
        var stats = Assert.IsType<RecordingCombatStatsDto>(
            JsonSerializer.Deserialize<RecordingCombatStatsDto>(Assert.IsType<string>(json)));
        Assert.Equal([new("MP40", 2), new("Thompson", 2), new(null, 1)], stats.Weapons);
        Assert.Equal(["New player", "Rut", "skandia"], stats.Players.Select(player => player.Player));
        Assert.Equal(new(null, 1), Assert.Single(stats.Players[0].Weapons));
        Assert.Equal(new("MP40", 1), Assert.Single(stats.Players[1].Weapons));
        Assert.Equal(new("Thompson", 2), Assert.Single(stats.Players[2].Weapons));
    }

    [Theory]
    [InlineData("{\"k\":\"h\",\"v\":5}", "{\"k\":\"end\",\"t\":2}", false)]
    [InlineData("{\"k\":\"h\",\"v\":5}", "{\"k\":\"e\",\"e\":\"score\",\"t\":1,\"kind\":6,\"pid\":1,\"victim\":2}", true)]
    [InlineData("{\"k\":\"h\",\"v\":5,\"game\":\"bfv\",\"plus\":\"bfvplus/2\"}", "{\"k\":\"e\",\"e\":\"score\",\"t\":1,\"kind\":3,\"pid\":1,\"victim\":2}", false)]
    public async Task Inspect_DistinguishesEmptyTalliesFromUnavailableStats(string header, string row, bool covered)
    {
        using var file = new MemoryStream(RecordingFixture.Gzip(header + "\n" + row));
        var inspection = await RecordingInspector.InspectAsync(file, null, 1024, default);
        if (covered)
        {
            var stats = Assert.IsType<RecordingCombatStatsDto>(inspection.CombatStats);
            Assert.Empty(stats.Weapons);
            Assert.Empty(stats.Players);
        }
        else
        {
            Assert.Null(inspection.CombatStats);
        }
    }

    [Fact]
    public async Task Inspect_TalliesTheRealBocageFixture()
    {
        var path = Path.Combine(RecordingInspectorTests.RepositoryRoot(), "tests", "api", "Recordings",
            "Fixtures", "rounds", "bocage-a.ndjson.gz");
        await using var file = File.OpenRead(path);
        var inspection = await RecordingInspector.InspectAsync(file, null, 512 * 1024 * 1024, default, combatOnly: true);
        var stats = Assert.IsType<RecordingCombatStatsDto>(inspection.CombatStats);
        Assert.Equal(155, stats.Weapons.Sum(weapon => weapon.Kills));
        Assert.Equal(new("Thompson", 17), stats.Weapons[0]);
        Assert.Equal(15, Assert.Single(stats.Weapons, weapon => weapon.Weapon is null).Kills);
        Assert.NotEmpty(stats.Players);
    }
}
