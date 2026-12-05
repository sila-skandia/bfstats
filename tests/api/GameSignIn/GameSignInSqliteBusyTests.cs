using System.Diagnostics;
using api.GameSignIn;
using api.PlayerTracking;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using NodaTime;

namespace api.tests.GameSignIn;

/// <summary>
/// Seq Slow 15:48Z 12-05: POST /stats/game/link sat 27s on INSERT GameDeviceCodes
/// during the hourly writer, then HTTP 200.
/// </summary>
public sealed class GameSignInSqliteBusyTests
{
    [Fact]
    public async Task Start_Returns503_WhenDatabaseIsLocked()
    {
        await using var harness = await Harness.CreateAsync();

        await harness.BeginExclusiveAsync();
        var started = Stopwatch.GetTimestamp();
        var result = await harness.Service.StartAsync("GAMING-PC");
        var elapsed = Stopwatch.GetElapsedTime(started);
        await harness.RollbackAsync();

        Assert.False(result.Ok);
        Assert.Equal(StatusCodes.Status503ServiceUnavailable, result.Status);
        Assert.Equal("temporarily_unavailable", result.Error);
        Assert.True(elapsed < TimeSpan.FromSeconds(10), $"waited {elapsed.TotalMilliseconds}ms under a lock");
        Assert.Empty(await harness.Db.GameDeviceCodes.AsNoTracking().ToListAsync());
    }

    [Fact]
    public async Task Start_InsertsACode_WhenUnlocked()
    {
        await using var harness = await Harness.CreateAsync();

        var result = await harness.Service.StartAsync("GAMING-PC");

        Assert.True(result.Ok);
        Assert.Single(await harness.Db.GameDeviceCodes.AsNoTracking().ToListAsync());
    }

    private sealed class Harness : IAsyncDisposable
    {
        private readonly string path;
        private readonly SqliteConnection connection;
        private SqliteConnection? locker;

        private Harness(string path, SqliteConnection connection, PlayerTrackerDbContext db, GameSignInService service)
        {
            this.path = path;
            this.connection = connection;
            Db = db;
            Service = service;
        }

        public PlayerTrackerDbContext Db { get; }
        public GameSignInService Service { get; }

        public static async Task<Harness> CreateAsync()
        {
            var path = Path.Combine(Path.GetTempPath(), $"game-link-lock-{Guid.NewGuid():N}.db");
            var connection = new SqliteConnection($"Data Source={path}");
            await connection.OpenAsync();
            await using (var pragma = connection.CreateCommand())
            {
                pragma.CommandText = "PRAGMA journal_mode=WAL";
                await pragma.ExecuteNonQueryAsync();
            }

            var db = new PlayerTrackerDbContext(
                new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(connection).Options);
            await db.Database.EnsureCreatedAsync();

            var config = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["GameSignIn:VerificationUri"] = "http://localhost:5173/link",
                })
                .Build();
            var service = new GameSignInService(db, SystemClock.Instance, config, NullLogger<GameSignInService>.Instance);
            return new Harness(path, connection, db, service);
        }

        public async Task BeginExclusiveAsync()
        {
            locker = new SqliteConnection($"Data Source={path}");
            await locker.OpenAsync();
            await using var begin = locker.CreateCommand();
            begin.CommandText = "BEGIN EXCLUSIVE";
            await begin.ExecuteNonQueryAsync();
        }

        public async Task RollbackAsync()
        {
            if (locker is null) return;
            await using var rollback = locker.CreateCommand();
            rollback.CommandText = "ROLLBACK";
            await rollback.ExecuteNonQueryAsync();
        }

        public async ValueTask DisposeAsync()
        {
            if (locker is not null) await locker.DisposeAsync();
            await Db.DisposeAsync();
            await connection.DisposeAsync();
            try { File.Delete(path); } catch (IOException) { /* leftover until reboot */ }
        }
    }
}
