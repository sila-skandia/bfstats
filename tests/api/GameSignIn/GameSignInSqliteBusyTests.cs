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
/// Seq Slow 07:11Z 12-06: GET /stats/game/me sat 43s on UPDATE GameTokens.LastUsedAt
/// during the hourly writer, then HTTP 200.
/// </summary>
public sealed class GameSignInSqliteBusyTests
{
    [Fact]
    public async Task Authenticate_SkipsLastUsedWrite_WhenDatabaseIsLocked()
    {
        await using var harness = await Harness.CreateAsync();
        var (raw, previous) = await harness.SeedTokenPastResolutionAsync();

        await harness.BeginExclusiveAsync();
        var started = Stopwatch.GetTimestamp();
        var authenticated = await harness.Service.AuthenticateAsync(raw);
        var elapsed = Stopwatch.GetElapsedTime(started);
        await harness.RollbackAsync();

        Assert.NotNull(authenticated);
        Assert.Equal(previous, authenticated.LastUsedAt);
        Assert.True(elapsed < TimeSpan.FromSeconds(5), $"waited {elapsed.TotalMilliseconds}ms under a lock");
        Assert.Equal(previous, await harness.ReadLastUsedAsync());
    }

    [Fact]
    public async Task Authenticate_NotesLastUse_WhenUnlocked()
    {
        await using var harness = await Harness.CreateAsync();
        var (raw, previous) = await harness.SeedTokenPastResolutionAsync();

        var authenticated = await harness.Service.AuthenticateAsync(raw);

        Assert.NotNull(authenticated);
        Assert.True(authenticated.LastUsedAt > previous);
        Assert.Equal(authenticated.LastUsedAt, await harness.ReadLastUsedAsync());
    }

    private sealed class Harness : IAsyncDisposable
    {
        private readonly string path;
        private readonly SqliteConnection connection;
        private readonly FixedClock clock;
        private SqliteConnection? locker;

        private Harness(string path, SqliteConnection connection, PlayerTrackerDbContext db, GameSignInService service, FixedClock clock)
        {
            this.path = path;
            this.connection = connection;
            this.clock = clock;
            Db = db;
            Service = service;
        }

        public PlayerTrackerDbContext Db { get; }
        public GameSignInService Service { get; }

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

        public async Task<(string Raw, Instant Previous)> SeedTokenPastResolutionAsync()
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

            var previous = clock.Now;
            var raw = GameSignInRules.NewToken();
            Db.GameTokens.Add(new GameToken
            {
                Id = Guid.NewGuid(),
                UserId = user.Id,
                TokenHash = GameSignInRules.Hash(raw),
                Device = "test-pc",
                Scope = GameSignInRules.Scopes,
                CreatedAt = previous,
                LastUsedAt = previous,
            });
            await Db.SaveChangesAsync();
            clock.Advance(6 * 60);
            return (raw, previous);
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

        public async Task<Instant> ReadLastUsedAsync()
        {
            Db.ChangeTracker.Clear();
            return (await Db.GameTokens.AsNoTracking().SingleAsync()).LastUsedAt;
        }

        public async ValueTask DisposeAsync()
        {
            if (locker is not null) await locker.DisposeAsync();
            await Db.DisposeAsync();
            await connection.DisposeAsync();
            try { File.Delete(path); } catch (IOException) { /* leftover until reboot */ }
        }
    }

    private sealed class FixedClock : IClock
    {
        public Instant Now { get; set; } = Instant.FromUtc(2026, 12, 6, 7, 10);
        public Instant GetCurrentInstant() => Now;
        public void Advance(int seconds) => Now += Duration.FromSeconds(seconds);
    }
}
