using System.Reflection;
using api.RecordingStats;
using api.RecordingStats.Migrations;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsMigrationProviderTests : IDisposable
{
    private readonly string directory = Path.Combine(Path.GetTempPath(), "recording-stats-migration-" + Guid.NewGuid().ToString("N"));
    private string Database => Path.Combine(directory, "stats.db");
    public void Dispose() { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    private RecordingStatsDbContext Context(bool second = false)
    {
        Directory.CreateDirectory(directory);
        var builder = new DbContextOptionsBuilder<RecordingStatsDbContext>().UseSqlite($"Data Source={Database};Pooling=False;Default Timeout=2");
        if (second) builder.ReplaceService<IMigrationsAssembly, SecondMigrationAssembly>();
        return new(builder.Options);
    }

    [Fact]
    public async Task Nontrivial_second_provider_migration_rolls_back_DDL_data_and_history_then_retries()
    {
        await using (var initial = Context())
        {
            await initial.Database.MigrateAsync();
            initial.Imports.Add(new() { Id = "stable", UserId = 7, Hash = "hash", Receipt = "raw bytes" });
            initial.Observations.Add(new() { ImportId = "orphan", Sequence = 8, Json = "{bad", PlayerName = " Raw ", Type = "unknown" });
            initial.DeletedUploaders.Add(new() { UserId = 88 });
            await initial.SaveChangesAsync();
            await initial.Database.ExecuteSqlRawAsync("CREATE TRIGGER reject_backfill BEFORE UPDATE ON Imports BEGIN SELECT RAISE(ABORT,'injected migration failure'); END");
        }
        await using (var failed = Context(second: true))
            await Assert.ThrowsAsync<SqliteException>(() => failed.Database.MigrateAsync());
        await using (var raw = new SqliteConnection($"Data Source={Database};Pooling=False"))
        {
            await raw.OpenAsync();
            using var cmd = raw.CreateCommand();
            cmd.CommandText = "SELECT COUNT(*) FROM pragma_table_info('Imports') WHERE name='ReceiptSize'";
            Assert.Equal(0L, await cmd.ExecuteScalarAsync());
            cmd.CommandText = "SELECT COUNT(*) FROM __EFMigrationsHistory";
            Assert.Equal(3L, await cmd.ExecuteScalarAsync());
            cmd.CommandText = "SELECT COUNT(*) FROM __EFMigrationsLock";
            Assert.Equal(0L, await cmd.ExecuteScalarAsync());
            cmd.CommandText = "DROP TRIGGER reject_backfill";
            await cmd.ExecuteNonQueryAsync();
        }
        await using var upgraded = Context(second: true);
        await upgraded.Database.MigrateAsync();
        await upgraded.Database.MigrateAsync();
        Assert.Equal(4, (await upgraded.Database.GetAppliedMigrationsAsync()).Count());
        Assert.Empty(await upgraded.Database.GetPendingMigrationsAsync());
        await upgraded.Database.OpenConnectionAsync();
        using var verify = upgraded.Database.GetDbConnection().CreateCommand();
        verify.CommandText = "SELECT rowid||':'||ReceiptSize||':'||Receipt FROM Imports";
        Assert.Equal("1:9:raw bytes", await verify.ExecuteScalarAsync());
        verify.CommandText = "SELECT rowid||':'||Json||':'||PlayerName FROM Observations";
        Assert.Equal("1:{bad: Raw ", await verify.ExecuteScalarAsync());
        verify.CommandText = "SELECT UserId FROM DeletedUploaders";
        Assert.Equal(88L, await verify.ExecuteScalarAsync());
        verify.CommandText = "PRAGMA integrity_check";
        Assert.Equal("ok", await verify.ExecuteScalarAsync());
    }

    [Fact]
    public async Task Concurrent_independent_contexts_migrate_fresh_file_once_with_provider_lock()
    {
        var contexts = Enumerable.Range(0, 3).Select(_ => Context()).ToArray();
        try
        {
            await Task.WhenAll(contexts.Select(context => Task.Run(() => context.Database.MigrateAsync())));
            Assert.Equal(3, (await contexts[0].Database.GetAppliedMigrationsAsync()).Count());
            await contexts[0].Database.OpenConnectionAsync();
            using var cmd = contexts[0].Database.GetDbConnection().CreateCommand();
            cmd.CommandText = "SELECT COUNT(*) FROM __EFMigrationsLock";
            Assert.Equal(0L, await cmd.ExecuteScalarAsync());
        }
        finally { foreach (var context in contexts) await context.DisposeAsync(); }
    }

    // Test-only future release: real SQLite provider executes add-column + backfill + index, not a mock migrator.
    public sealed class SecondMigrationAssembly : IMigrationsAssembly
    {
        public IReadOnlyDictionary<string, TypeInfo> Migrations { get; } = new Dictionary<string, TypeInfo>(StringComparer.Ordinal)
        {
            ["20261227043811_InitialRecordingStats"] = typeof(InitialRecordingStats).GetTypeInfo(),
            ["20261227060905_AddRecordingMod"] = typeof(AddRecordingMod).GetTypeInfo(),
            ["20261228124305_AddRecordingStatsMutationWindow"] = typeof(AddRecordingStatsMutationWindow).GetTypeInfo(),
            ["20990101000000_TestReceiptSize"] = typeof(ReceiptSizeMigration).GetTypeInfo()
        };
        public ModelSnapshot ModelSnapshot => new RecordingStatsDbContextModelSnapshot();
        public Assembly Assembly => typeof(InitialRecordingStats).Assembly;
        public string? FindMigrationId(string nameOrId) => Migrations.Keys.SingleOrDefault(x => x == nameOrId || x.EndsWith("_" + nameOrId, StringComparison.Ordinal));
        public Migration CreateMigration(TypeInfo migrationClass, string activeProvider)
        {
            var migration = (Migration)Activator.CreateInstance(migrationClass.AsType())!;
            migration.ActiveProvider = activeProvider;
            return migration;
        }
    }

    [DbContext(typeof(RecordingStatsDbContext))]
    [Migration("20990101000000_TestReceiptSize")]
    public sealed class ReceiptSizeMigration : Migration
    {
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<int>("ReceiptSize", "Imports", type: "INTEGER", nullable: true);
            migrationBuilder.Sql("UPDATE Imports SET ReceiptSize=length(CAST(Receipt AS BLOB))");
            migrationBuilder.CreateIndex("IX_Imports_ReceiptSize", "Imports", "ReceiptSize");
        }
        protected override void Down(MigrationBuilder migrationBuilder) => throw new NotSupportedException("Test-only forward migration.");
    }
}
