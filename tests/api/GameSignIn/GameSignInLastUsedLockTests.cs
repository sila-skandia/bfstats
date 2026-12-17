using System.Diagnostics;
using api.GameSignIn;
using api.GameSignIn.Models;
using api.PlayerTracking;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using NodaTime;

namespace api.tests.GameSignIn;

/// <summary>
/// Seq Slow 07:11Z 12-06: GET /stats/game/me sat 42.9s on UPDATE GameTokens.LastUsedAt
/// during the hourly writer, then HTTP 200. LastUsedAt is display-only.
/// </summary>
public sealed class GameSignInLastUsedLockTests
{
    [Fact]
    public async Task Authenticate_ReturnsTheToken_WhenLastUsedWriteIsLocked()
    {
        await using var harness = await Harness.CreateAsync();
        var (raw, created) = await harness.SeedLiveTokenAsync();
        harness.Clock.Advance(300);

        await harness.BeginExclusiveAsync();
        var started = Stopwatch.GetTimestamp();
        var row = await harness.Service.AuthenticateAsync(raw);
        var elapsed = Stopwatch.GetElapsedTime(started);
        await harness.RollbackAsync();

        Assert.NotNull(row);
        Assert.Equal(created, (await harness.Db.GameTokens.AsNoTracking().SingleAsync()).LastUsedAt);
        Assert.True(elapsed < TimeSpan.FromSeconds(3), $"waited {elapsed.TotalMilliseconds}ms under a lock");
    }

    [Fact]
    public async Task Authenticate_WritesLastUsed_WhenUnlocked()
    {
        await using var harness = await Harness.CreateAsync();
        var (raw, created) = await harness.SeedLiveTokenAsync();
        harness.Clock.Advance(300);

        var row = await harness.Service.AuthenticateAsync(raw);

        Assert.NotNull(row);
        Assert.True((await harness.Db.GameTokens.AsNoTracking().SingleAsync()).LastUsedAt > created);
    }

    private sealed class FixedClock : IClock
    {
        public Instant Now { get; set; } = SystemClock.Instance.GetCurrentInstant();
        public Instant GetCurrentInstant() => Now;
        public void Advance(int seconds) => Now += Duration.FromSeconds(seconds);
    }

    private sealed class Harness : IAsyncDisposable
    {
        private readonly string path;
        private readonly SqliteConnection connection;
        private SqliteConnection? locker;

        private Harness(string path, SqliteConnection connection, PlayerTrackerDbContext db, GameSignInService service, FixedClock clock)
        {
            this.path = path;
            this.connection = connection;
            Db = db;
            Service = service;
            Clock = clock;
        }

        public PlayerTrackerDbContext Db { get; }
        public GameSignInService Service { get; }
        public FixedClock Clock { get; }

        public static async Task<Harness> CreateAsync()
        {
            var path = Path.Combine(Path.GetTempPath(), $"game-me-lock-{Guid.NewGuid():N}.db");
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

            var clock = new FixedClock();
            var config = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["GameSignIn:VerificationUri"] = "http://localhost:5173/link",
                })
                .Build();
            var service = new GameSignInService(db, clock, config, NullLogger<GameSignInService>.Instance);
            return new Harness(path, connection, db, service, clock);
        }

        public async Task<(string Raw, Instant Created)> SeedLiveTokenAsync()
        {
            var user = new User
            {
                Email = "player@example.com",
                Username = "skandia",
                CreatedAt = DateTime.UtcNow,
                LastLoggedIn = DateTime.UtcNow,
            };
            Db.Users.Add(user);
            await Db.SaveChangesAsync();

            var raw = GameSignInRules.NewToken();
            var now = Clock.GetCurrentInstant();
            Db.GameTokens.Add(new GameToken
            {
                Id = Guid.NewGuid(),
                UserId = user.Id,
                TokenHash = GameSignInRules.Hash(raw),
                Device = "GAMING-PC",
                Scope = GameSignInRules.Scopes,
                CreatedAt = now,
                LastUsedAt = now,
            });
            await Db.SaveChangesAsync();
            return (raw, now);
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
