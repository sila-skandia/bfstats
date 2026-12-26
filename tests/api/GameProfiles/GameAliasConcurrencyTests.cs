using System.Data.Common;
using api.GameProfiles;
using api.PlayerTracking;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using NodaTime;

namespace api.tests.GameProfiles;

public sealed class GameAliasConcurrencyTests
{
    // Align unprotected count reads to exercise the actual check/insert race. A transaction
    // serializes these reads, so it must not wait for another writer at this barrier.
    private sealed class CountBarrier : DbCommandInterceptor
    {
        private int arrivals;
        private readonly TaskCompletionSource ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public override async ValueTask<DbDataReader> ReaderExecutedAsync(DbCommand command, CommandExecutedEventData eventData,
            DbDataReader result, CancellationToken cancellationToken = default)
        {
            if (command.Transaction is null && command.CommandText.Contains("COUNT(*)", StringComparison.Ordinal))
            {
                if (Interlocked.Increment(ref arrivals) == 2) ready.TrySetResult();
                await ready.Task.WaitAsync(TimeSpan.FromSeconds(5), cancellationToken);
            }
            return result;
        }
    }

    private sealed class BeforeAliasTransaction(Func<Task> eraseAccount) : DbTransactionInterceptor
    {
        public bool ErasureCommitted { get; private set; }

        public override async ValueTask<InterceptionResult<DbTransaction>> TransactionStartingAsync(DbConnection connection,
            TransactionStartingEventData eventData, InterceptionResult<DbTransaction> result, CancellationToken cancellationToken = default)
        {
            await eraseAccount();
            ErasureCommitted = true;
            return result;
        }
    }

    [Fact]
    public async Task AddAlias_WhenErasureCommitsAfterControllerCheckReturnsUnauthorizedAndCannotRecreateAlias()
    {
        var address = $"Data Source=erased-alias-{Guid.NewGuid():N};Mode=Memory;Cache=Shared;Default Timeout=2";
        await using var keeper = new SqliteConnection(address);
        await keeper.OpenAsync();
        await using var erasureDb = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(keeper).Options);
        await erasureDb.Database.EnsureCreatedAsync();
        erasureDb.Users.Add(new User { Id = 1, Email = "one@example.test", IsActive = true });
        erasureDb.UserPlayerNames.Add(new UserPlayerName { UserId = 1, PlayerName = "BeforeErasure" });
        await erasureDb.SaveChangesAsync();
        var barrier = new BeforeAliasTransaction(async () =>
        {
            var erased = await new api.Auth.AccountService(erasureDb,
                Microsoft.Extensions.Logging.Abstractions.NullLogger<api.Auth.AccountService>.Instance).DeleteAsync(1);
            Assert.NotNull(erased);
            Assert.Equal(1, erased.AliasesRemoved);
        });
        await using var requestDb = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>()
            .UseSqlite(address).AddInterceptors(barrier).Options);
        var principal = new System.Security.Claims.ClaimsPrincipal(new System.Security.Claims.ClaimsIdentity([
            new(System.Security.Claims.ClaimTypes.NameIdentifier, "1"), new("game_token", Guid.NewGuid().ToString()),
            new("scope", "profile:read"), new("scope", "profile:write")], "GameToken"));
        var controller = new GameAccountProfileController(new GameAccountProfileService(requestDb, SystemClock.Instance))
        {
            ControllerContext = new Microsoft.AspNetCore.Mvc.ControllerContext
            {
                HttpContext = new Microsoft.AspNetCore.Http.DefaultHttpContext { User = principal }
            }
        };

        var result = await controller.AddAlias(new("AfterErasure"), default);

        Assert.True(barrier.ErasureCommitted);
        Assert.IsType<Microsoft.AspNetCore.Mvc.UnauthorizedResult>(result);
        Assert.Empty(await erasureDb.UserPlayerNames.AsNoTracking().ToListAsync());
        var retained = await erasureDb.Users.AsNoTracking().SingleAsync();
        Assert.Equal("deleted-user-1@deleted.invalid", retained.Email);
        Assert.False(retained.IsActive);
    }

    [Fact]
    public async Task AddAlias_WhenSqliteWriterIsBusyReturnsConflictWithoutWriting()
    {
        var address = $"Data Source=busy-alias-{Guid.NewGuid():N};Mode=Memory;Cache=Shared;Default Timeout=1";
        await using var keeper = new SqliteConnection(address);
        await keeper.OpenAsync();
        await using var setup = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(keeper).Options);
        await setup.Database.EnsureCreatedAsync();
        setup.Users.Add(new User { Id = 1, Email = "one@example.test", IsActive = true });
        await setup.SaveChangesAsync();
        await using var held = await keeper.BeginTransactionAsync();
        await using var db = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(address).Options);
        var principal = new System.Security.Claims.ClaimsPrincipal(new System.Security.Claims.ClaimsIdentity([
            new(System.Security.Claims.ClaimTypes.NameIdentifier, "1"), new("game_token", Guid.NewGuid().ToString()),
            new("scope", "profile:read"), new("scope", "profile:write")], "GameToken"));
        var controller = new GameAccountProfileController(new GameAccountProfileService(db, SystemClock.Instance))
        {
            ControllerContext = new Microsoft.AspNetCore.Mvc.ControllerContext
            {
                HttpContext = new Microsoft.AspNetCore.Http.DefaultHttpContext { User = principal }
            }
        };
        Assert.IsType<Microsoft.AspNetCore.Mvc.ConflictObjectResult>(await controller.AddAlias(new("NewName"), default));
        await held.RollbackAsync();
        Assert.Empty(await setup.UserPlayerNames.ToListAsync());
    }

    [Fact]
    public async Task ConcurrentAliasAdds_CannotExceedTheAccountLimit()
    {
        var address = $"Data Source=game-alias-{Guid.NewGuid():N};Mode=Memory;Cache=Shared;Default Timeout=2";
        await using var keeper = new SqliteConnection(address);
        await keeper.OpenAsync();
        await using var setup = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(keeper).Options);
        await setup.Database.EnsureCreatedAsync();
        setup.Users.Add(new User { Id = 1, Email = "one@example.test", IsActive = true });
        for (var i = 0; i < 99; i++) setup.UserPlayerNames.Add(new UserPlayerName { UserId = 1, PlayerName = $"Name{i}" });
        await setup.SaveChangesAsync();
        var barrier = new CountBarrier();
        async Task Add(string name)
        {
            await using var db = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>()
                .UseSqlite(address).AddInterceptors(barrier).Options);
            await new GameAccountProfileService(db, SystemClock.Instance).AddAliasAsync(1, name, default);
        }
        await Task.WhenAll(Task.Run(() => Add("First")), Task.Run(() => Add("Second")));
        Assert.Equal(100, await setup.UserPlayerNames.CountAsync(n => n.UserId == 1));
    }
}
