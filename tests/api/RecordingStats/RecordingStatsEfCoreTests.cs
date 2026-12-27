using api.RecordingStats;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsEfCoreTests : IDisposable
{
    private readonly string directory = Path.Combine(Path.GetTempPath(), "recording-stats-ef-" + Guid.NewGuid().ToString("N"));
    private string Database => Path.Combine(directory, "stats.db");
    public void Dispose() { if (Directory.Exists(directory)) Directory.Delete(directory, true); }

    [Theory]
    [InlineData("Players", false)]
    [InlineData("PlayerSessions", true)]
    [InlineData("Rounds", false)]
    [InlineData("Servers", true)]
    [InlineData("Users", false)]
    [InlineData("Recordings", true)]
    [InlineData("foreign-history", false)]
    [InlineData("foreign-history", true)]
    [InlineData("legacy", false)]
    [InlineData("legacy", true)]
    [InlineData("primary-name", false)]
    [InlineData("primary-name", true)]
    public async Task Wrong_target_is_rejected_before_any_write_by_store_and_direct_migrate(string shape, bool direct)
    {
        Directory.CreateDirectory(directory);
        var path = Path.Combine(directory, shape == "primary-name" ? "playertracker.db" : "looks-like-side.db");
        await using (var seed = new SqliteConnection($"Data Source={path};Pooling=False"))
        {
            await seed.OpenAsync();
            using var cmd = seed.CreateCommand();
#pragma warning disable CA2100 // Whitelisted synthetic test schema, not external input.
            cmd.CommandText = shape switch
            {
                "foreign-history" => "CREATE TABLE __EFMigrationsHistory(MigrationId TEXT PRIMARY KEY,ProductVersion TEXT NOT NULL); INSERT INTO __EFMigrationsHistory VALUES('20260101_Primary','10.0.11');",
                "legacy" => "CREATE TABLE Imports(Id TEXT PRIMARY KEY,UserId INTEGER NOT NULL,Hash TEXT NOT NULL,Receipt TEXT NOT NULL,UNIQUE(UserId,Hash)); PRAGMA user_version=1;",
                _ => "CREATE TABLE \"" + (shape == "primary-name" ? "Sentinel" : shape) + "\"(Id INTEGER PRIMARY KEY,Value TEXT); INSERT INTO \"" + (shape == "primary-name" ? "Sentinel" : shape) + "\" VALUES(1,'do-not-touch');"
            };
#pragma warning restore CA2100
            await cmd.ExecuteNonQueryAsync();
        }
        var before = await File.ReadAllBytesAsync(path);
        Exception? error;
        if (direct)
        {
            await using var context = new RecordingStatsDbContext(new Microsoft.EntityFrameworkCore.DbContextOptionsBuilder<RecordingStatsDbContext>().UseSqlite($"Data Source={path};Pooling=False").Options);
            error = await Record.ExceptionAsync(() => context.Database.MigrateAsync());
        }
        else
        {
            var store = new RecordingStatsStore(Options.Create(new RecordingStatsOptions { Path = path }));
            error = await Record.ExceptionAsync(() => store.ListAsync(7, 1, default));
        }
        Assert.IsType<InvalidOperationException>(error);
        Assert.Contains("recording-stats", error.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(before, await File.ReadAllBytesAsync(path));
        Assert.False(File.Exists(path + "-wal"));
        Assert.False(File.Exists(path + "-journal"));
    }

    [Fact]
    public async Task Externally_opened_primary_connection_cannot_bypass_context_target_guard()
    {
        Directory.CreateDirectory(directory);
        await using var connection = new SqliteConnection($"Data Source={Database};Pooling=False");
        await connection.OpenAsync();
        using var seed = connection.CreateCommand();
        seed.CommandText = "CREATE TABLE Players(Id INTEGER PRIMARY KEY,Name TEXT); INSERT INTO Players VALUES(1,'sentinel')";
        await seed.ExecuteNonQueryAsync();
        var before = await File.ReadAllBytesAsync(Database);
        await using var context = new RecordingStatsDbContext(new DbContextOptionsBuilder<RecordingStatsDbContext>().UseSqlite(connection).Options);
        var error = await Record.ExceptionAsync(() => context.Database.ExecuteSqlRawAsync("CREATE TABLE must_not_be_created(Id INTEGER)"));
        Assert.IsType<InvalidOperationException>(error);
        Assert.Contains("recording-stats", error.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(before, await File.ReadAllBytesAsync(Database));
    }

    [Fact]
    public async Task Model_has_only_side_entities_no_pending_changes_and_generated_migration_reruns_are_noops()
    {
        Directory.CreateDirectory(directory);
        await using var context = new RecordingStatsDbContext(new DbContextOptionsBuilder<RecordingStatsDbContext>().UseSqlite($"Data Source={Database};Pooling=False").Options);
        Assert.False(context.Database.HasPendingModelChanges());
        Assert.Equal(new[] { "DeletedUploaders", "Imports", "Observations" }, context.Model.GetEntityTypes().Select(x => x.GetTableName()).Order().ToArray());
        Assert.Empty(context.Model.GetEntityTypes().SelectMany(x => x.GetForeignKeys()));
        await context.Database.MigrateAsync();
        context.Imports.Add(new() { Id = "stable", UserId = 7, Hash = "hash", Receipt = "{raw}" });
        context.Observations.Add(new() { ImportId = "stable", Sequence = 13, Json = "{bad", PlayerName = " Raw ", Type = "kill", TimeSeconds = 1.25 });
        context.DeletedUploaders.Add(new() { UserId = 88 });
        await context.SaveChangesAsync();
        await context.Database.MigrateAsync();
        Assert.Empty(await context.Database.GetPendingMigrationsAsync());
        Assert.Single(await context.Database.GetAppliedMigrationsAsync());
        Assert.Equal("{raw}", (await context.Imports.AsNoTracking().SingleAsync()).Receipt);
        Assert.Equal(" Raw ", (await context.Observations.AsNoTracking().SingleAsync()).PlayerName);
        Assert.Equal(88, (await context.DeletedUploaders.AsNoTracking().SingleAsync()).UserId);
        await context.Database.OpenConnectionAsync();
        using var cmd = context.Database.GetDbConnection().CreateCommand();
        cmd.CommandText = "PRAGMA integrity_check";
        Assert.Equal("ok", await cmd.ExecuteScalarAsync());
    }

    [Fact]
    public async Task Held_EF_provider_migration_lock_returns_bounded_429_instead_of_waiting_forever()
    {
        Directory.CreateDirectory(directory);
        await using (var seed = new SqliteConnection($"Data Source={Database};Pooling=False"))
        {
            await seed.OpenAsync();
            using var command = seed.CreateCommand();
            command.CommandText = "CREATE TABLE __EFMigrationsLock(Id INTEGER NOT NULL PRIMARY KEY,Timestamp TEXT NOT NULL); INSERT INTO __EFMigrationsLock VALUES(1,'held by another initializer')";
            await command.ExecuteNonQueryAsync();
        }
        var store = new RecordingStatsStore(Options.Create(new RecordingStatsOptions { Path = Database }));
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var error = await Record.ExceptionAsync(() => store.ListAsync(7, 1, deadline.Token));
        var rejected = Assert.IsType<api.Recordings.RecordingRejectedException>(error);
        Assert.Equal(429, rejected.StatusCode);
        Assert.False(deadline.IsCancellationRequested); // Our storage bound, not the caller's timeout, ended the wait.
    }

    [Fact]
    public async Task Steady_state_read_does_not_request_a_migration_writer_lock()
    {
        var store = new RecordingStatsStore(Options.Create(new RecordingStatsOptions { Path = Database }));
        await store.ListAsync(7, 1, default);
        await using var blocker = new SqliteConnection($"Data Source={Database};Pooling=False;Default Timeout=2");
        await blocker.OpenAsync();
#pragma warning disable CA1849 // Keep a real RESERVED writer lock; readers must remain available.
        using var reservation = blocker.BeginTransaction(deferred: false);
#pragma warning restore CA1849
        Assert.Empty(await store.ListAsync(7, 1, default));
        Assert.Null(await store.GetAsync("missing", 7, default));
    }

    [Fact]
    public async Task Fresh_store_is_owned_by_one_real_EF_migration_not_user_version()
    {
        var store = new RecordingStatsStore(Options.Create(new RecordingStatsOptions { Path = Database }));
        await store.ListAsync(7, 1, default);
        await using var db = new SqliteConnection($"Data Source={Database};Pooling=False");
        await db.OpenAsync();
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT COUNT(*) FROM sqlite_master WHERE name='__EFMigrationsHistory'";
        Assert.Equal(1L, await cmd.ExecuteScalarAsync());
        cmd.CommandText = "SELECT COUNT(*) FROM __EFMigrationsHistory";
        Assert.Equal(1L, await cmd.ExecuteScalarAsync());
        cmd.CommandText = "PRAGMA user_version";
        Assert.Equal(0L, await cmd.ExecuteScalarAsync());
    }
}