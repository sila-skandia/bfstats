using System.Text.Json;
using api.RecordingStats;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.Extensions.Options;
using NodaTime;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsModStorageTests : IDisposable
{
    private readonly string directory = Path.Combine(Path.GetTempPath(), "recording-mod-" + Guid.NewGuid().ToString("N"));
    private string Database => Path.Combine(directory, "stats.db");
    private RecordingStatsStore Store => new(Options.Create(new RecordingStatsOptions { Path = Database }));
    private RecordingStatsDbContext Context()
    {
        Directory.CreateDirectory(directory);
        return new(new DbContextOptionsBuilder<RecordingStatsDbContext>().UseSqlite($"Data Source={Database};Pooling=False").Options);
    }
    public void Dispose() { if (Directory.Exists(directory)) Directory.Delete(directory, true); }

    [Fact]
    public async Task New_import_stamps_receipt_import_and_every_observation_with_canonical_recorded_mod()
    {
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsModTests.Sample(" DC ")), new(), default);
        var receipt = await Store.SaveAsync(parsed, 7, new("unmatched"), Instant.FromUtc(2026, 12, 26, 0, 0), default);
        var json = JsonSerializer.SerializeToElement(receipt);
        Assert.True(json.TryGetProperty("Mod", out var mod), "Receipt must expose recorded Mod.");
        Assert.Equal("dc", mod.GetString());
        await using var context = Context();
        await context.Database.OpenConnectionAsync();
        using var cmd = context.Database.GetDbConnection().CreateCommand();
        cmd.CommandText = "SELECT i.Mod||':'||o.Mod FROM Imports i JOIN Observations o ON i.Id=o.ImportId";
        Assert.Equal("dc:dc", await cmd.ExecuteScalarAsync());
        Assert.Equal("dc", JsonSerializer.SerializeToElement(await Store.GetAsync(receipt.Id, 7, default)).GetProperty("Mod").GetString());
        Assert.Equal("dc", JsonSerializer.SerializeToElement(Assert.Single(await Store.ListAsync(7, 20, default))).GetProperty("Mod").GetString());
        Assert.Equal("dc", JsonSerializer.SerializeToElement(Assert.Single(await Store.ObservationsAsync(receipt.Id, 7, -1, 20, default))).GetProperty("Mod").GetString());
    }

    [Fact]
    public async Task Populated_initial_EF_schema_upgrades_additively_retaining_unknown_mod_and_all_bytes_keys_and_tombstones()
    {
        await using (var old = Context())
        {
            await old.GetService<IMigrator>().MigrateAsync("20261227043811_InitialRecordingStats");
            await old.Database.OpenConnectionAsync();
            using var seed = old.Database.GetDbConnection().CreateCommand();
            seed.CommandText = """
                INSERT INTO Imports(Id,UserId,Hash,Receipt) VALUES('stable',7,'hash','{raw receipt}'),('other',8,'hash','other raw');
                INSERT INTO Observations(ImportId,Sequence,Json,PlayerName,VictimName,Weapon,Type,ServerGuid,RoundId,TimeSeconds)
                VALUES('stable',13,'{bad raw JSON',' Raw ','victim','No4','kill','server','round',1.25),
                    ('orphan',8,'{}',NULL,NULL,NULL,'unknown',NULL,NULL,NULL);
                INSERT INTO DeletedUploaders VALUES(88);
                """;
            await seed.ExecuteNonQueryAsync();
        }
        await using var upgraded = Context();
        await upgraded.Database.MigrateAsync();
        Assert.Equal(3, (await upgraded.Database.GetAppliedMigrationsAsync()).Count());
        await upgraded.Database.OpenConnectionAsync();
        using var cmd = upgraded.Database.GetDbConnection().CreateCommand();
        cmd.CommandText = "SELECT group_concat(Id||':'||UserId||':'||Hash||':'||Receipt,'|') FROM (SELECT * FROM Imports ORDER BY rowid)";
        Assert.Equal("stable:7:hash:{raw receipt}|other:8:hash:other raw", await cmd.ExecuteScalarAsync());
        cmd.CommandText = "SELECT rowid||':'||ImportId||':'||Sequence||':'||Json||':'||PlayerName||':'||VictimName||':'||Weapon||':'||Type||':'||ServerGuid||':'||RoundId||':'||TimeSeconds FROM Observations WHERE ImportId='stable'";
        Assert.Equal("1:stable:13:{bad raw JSON: Raw :victim:No4:kill:server:round:1.25", await cmd.ExecuteScalarAsync());
        cmd.CommandText = "SELECT COUNT(*) FROM Observations";
        Assert.Equal(2L, await cmd.ExecuteScalarAsync());
        cmd.CommandText = "SELECT (SELECT COUNT(*) FROM Imports WHERE Mod IS NOT NULL)+(SELECT COUNT(*) FROM Observations WHERE Mod IS NOT NULL)";
        Assert.Equal(0L, await cmd.ExecuteScalarAsync());
        cmd.CommandText = "SELECT UserId FROM DeletedUploaders";
        Assert.Equal(88L, await cmd.ExecuteScalarAsync());
        cmd.CommandText = "PRAGMA integrity_check";
        Assert.Equal("ok", await cmd.ExecuteScalarAsync());
        await upgraded.Database.MigrateAsync();
        Assert.Empty(await upgraded.Database.GetPendingMigrationsAsync());
        Assert.False(upgraded.Database.HasPendingModelChanges());
    }
}
