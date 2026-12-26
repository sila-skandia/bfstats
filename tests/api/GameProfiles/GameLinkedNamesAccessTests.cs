using api.Auth.Models;
using api.PlayerTracking;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;

namespace api.tests.GameProfiles;

public sealed class GameLinkedNamesAccessTests : IDisposable
{
    private readonly SqliteConnection connection = new("Filename=:memory:");
    private readonly PlayerTrackerDbContext db;

    public GameLinkedNamesAccessTests()
    {
        connection.Open();
        db = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(connection).Options);
        db.Database.EnsureCreated();
        db.Users.Add(new User { Id = 1, Email = "one@example.test", IsActive = true });
        db.SaveChanges();
    }

    [Theory]
    [InlineData("profile:read")]
    [InlineData("profile:write")]
    [InlineData("recordings:upload")]
    public async Task NativeAliasWriteRequiresBothExplicitScopes(string scopes)
    {
        Assert.IsType<ForbidResult>(await GameLinkedNamesTestHarness.LinkAsync(db, "Alias", scopes));
        Assert.Empty(await db.UserPlayerNames.ToListAsync());
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("Name\n")]
    [InlineData("Name\u0080")]
    public async Task NativeAliasWriteRejectsMalformedNames(string? name)
    {
        Assert.IsType<BadRequestObjectResult>(await GameLinkedNamesTestHarness.LinkAsync(db, name));
        Assert.Empty(await db.UserPlayerNames.ToListAsync());
    }

    [Fact]
    public async Task NativeAliasWriteRejectsOverlongName()
    {
        Assert.IsType<BadRequestObjectResult>(await GameLinkedNamesTestHarness.LinkAsync(db, new string('x', 129)));
        Assert.Empty(await db.UserPlayerNames.ToListAsync());
    }

    [Fact]
    public async Task NativeWriteUsesExistingActionResponseAndPreservesExactUnobservedName()
    {
        const string name = "  Íèê+/#%  ";
        var created = Assert.IsType<UserPlayerNameResponse>(Assert.IsType<CreatedAtActionResult>(
            await GameLinkedNamesTestHarness.LinkAsync(db, name)).Value);
        var existing = Assert.IsType<UserPlayerNameResponse>(Assert.IsType<OkObjectResult>(
            await GameLinkedNamesTestHarness.LinkAsync(db, name)).Value);
        Assert.Equal(name, created.PlayerName);
        Assert.Equal(created.Id, existing.Id);
        Assert.Equal(name, Assert.Single(await db.UserPlayerNames.ToListAsync()).PlayerName);
        Assert.Empty(await db.Players.ToListAsync());
    }

    [Fact]
    public async Task NativeAliasLimitStillAllowsExistingIdempotentLink()
    {
        for (var i = 0; i < 100; i++) db.UserPlayerNames.Add(new UserPlayerName { UserId = 1, PlayerName = $"Name{i}" });
        await db.SaveChangesAsync();
        Assert.IsType<ConflictObjectResult>(await GameLinkedNamesTestHarness.LinkAsync(db, "TooMany"));
        Assert.IsType<OkObjectResult>(await GameLinkedNamesTestHarness.LinkAsync(db, "Name0"));
        Assert.Equal(100, await db.UserPlayerNames.CountAsync());
    }

    [Theory]
    [InlineData("inactive")]
    [InlineData("tombstoned")]
    [InlineData("missing")]
    public async Task NativeAliasWriteRevalidatesAccountBeforeEvenAnIdempotentResponse(string state)
    {
        db.UserPlayerNames.Add(new UserPlayerName { UserId = 1, PlayerName = "Existing" });
        await db.SaveChangesAsync();
        var user = await db.Users.SingleAsync();
        switch (state)
        {
            case "inactive": user.IsActive = false; break;
            case "tombstoned": user.Email = "deleted-user-1@deleted.invalid"; break;
            case "missing": db.Users.Remove(user); break;
        }
        await db.SaveChangesAsync();
        var before = await db.UserPlayerNames.CountAsync();
        Assert.IsType<UnauthorizedResult>(await GameLinkedNamesTestHarness.LinkAsync(db, "Existing"));
        Assert.Equal(before, await db.UserPlayerNames.CountAsync());
    }

    public void Dispose() { db.Dispose(); connection.Dispose(); }
}
