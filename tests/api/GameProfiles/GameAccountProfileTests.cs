using System.Security.Claims;
using api.GameProfiles;
using api.GameProfiles.Models;
using api.GameSignIn;
using api.PlayerTracking;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using NodaTime;

namespace api.tests.GameProfiles;

public sealed class GameAccountProfileTests : IDisposable
{
    private readonly SqliteConnection connection = new("Filename=:memory:");
    private readonly PlayerTrackerDbContext db;
    private readonly GameAccountProfileService service;
    private static readonly Instant Now = Instant.FromUtc(2026, 12, 1, 12, 0);
    private sealed class FixedClock : IClock { public Instant GetCurrentInstant() => Now; }

    public GameAccountProfileTests()
    {
        connection.Open();
        db = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(connection).Options);
        db.Database.EnsureCreated();
        db.Users.AddRange(new User { Id = 1, Email = "one@example.test", IsActive = true },
            new User { Id = 2, Email = "two@example.test", IsActive = true });
        db.SaveChanges();
        service = new GameAccountProfileService(db, new FixedClock());
    }

    private GameAccountProfileController Controller(int? userId = 1, string scopes = "profile:read", string scheme = "GameToken")
    {
        Claim[] claims = userId is { } id
            ? [new(ClaimTypes.NameIdentifier, id.ToString()), new(GameTokenAuthenticationHandler.TokenIdClaim, Guid.NewGuid().ToString()),
                .. scopes.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(s => new Claim("scope", s))]
            : [];
        return new GameAccountProfileController(service)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity(claims, userId is null ? null : scheme)) }
            }
        };
    }

    private void Link(int userId, string name)
    {
        db.UserPlayerNames.Add(new UserPlayerName { UserId = userId, PlayerName = name, CreatedAt = Now.ToDateTimeUtc() });
        db.SaveChanges();
    }

    [Fact]
    public async Task Aliases_ListUsesExistingAccountLinksAndBoundedPagination()
    {
        Link(1, " RawName ");
        Link(1, "rawname");
        Link(2, "OtherAccount");
        var response = Assert.IsType<GameProfilePage<GameLinkedAlias>>(
            Assert.IsType<OkObjectResult>(await Controller().Aliases(1, 1, default)).Value);
        var alias = Assert.Single(response.Items);
        Assert.Equal(" RawName ", alias.PlayerName);
        Assert.Equal(Now, alias.LinkedAt);
        Assert.True(response.HasMore);
        Assert.Equal(1, response.PageSize);
        var second = Assert.IsType<GameProfilePage<GameLinkedAlias>>(
            Assert.IsType<OkObjectResult>(await Controller().Aliases(2, 1, default)).Value);
        Assert.Equal("rawname", Assert.Single(second.Items).PlayerName);
        Assert.False(second.HasMore);
    }

    [Theory]
    [InlineData(null, "GameToken")]
    [InlineData(1, "Bearer")]
    [InlineData(99, "GameToken")]
    [InlineData(2, "GameToken")]
    public async Task Aliases_RejectsAnonymousWrongSchemeMissingOrInactiveAccount(int? id, string scheme)
    {
        db.Users.Single(u => u.Id == 2).IsActive = false;
        await db.SaveChangesAsync();
        Assert.IsType<UnauthorizedResult>(await Controller(id, scheme: scheme).Aliases(1, 10, default));
    }

    [Fact]
    public async Task Aliases_RequiresReadScopeEvenWhenInvokedDirectly()
    {
        Assert.IsType<ForbidResult>(await Controller(scopes: "recordings:upload").Aliases(1, 10, default));
    }

    [Fact]
    public async Task AddAlias_PersistsExactUnobservedNameInSharedStoreAndIsIdempotent()
    {
        const string raw = "  Íèê  ";
        Link(2, raw);
        var controller = Controller(scopes: "profile:read profile:write");
        var added = Assert.IsType<GameLinkedAlias>(Assert.IsType<OkObjectResult>(
            await controller.AddAlias(new LinkGameAliasRequest(raw), default)).Value);
        Assert.Equal(raw, added.PlayerName);
        Assert.Equal(Now, added.LinkedAt);
        Assert.NotEqual(raw, added.DisplayName);
        Assert.IsType<OkObjectResult>(await controller.AddAlias(new LinkGameAliasRequest(raw), default));
        Assert.Equal(2, await db.UserPlayerNames.CountAsync(n => n.PlayerName == raw));
        Assert.Empty(await db.Players.ToListAsync());
        db.ChangeTracker.Clear();
        var reinstalled = Assert.IsType<GameProfilePage<GameLinkedAlias>>(Assert.IsType<OkObjectResult>(
            await Controller().Aliases(1, 50, default)).Value);
        Assert.Equal(raw, Assert.Single(reinstalled.Items).PlayerName);
    }

    [Theory]
    [InlineData("profile:read")]
    [InlineData("recordings:upload profile:read")]
    [InlineData("profile:write")]
    public async Task AddAlias_RequiresExplicitReadAndWriteScopes(string scopes)
    {
        Assert.IsType<ForbidResult>(await Controller(scopes: scopes).AddAlias(new LinkGameAliasRequest("NewName"), default));
        Assert.Empty(await db.UserPlayerNames.ToListAsync());
    }

    [Fact]
    public async Task AddAlias_RejectsMalformedNamesWithoutWrites()
    {
        string?[] names = [null, "", "   ", "Name\n", "Name\u0080", new('x', 129)];
        foreach (var name in names)
            Assert.IsType<BadRequestObjectResult>(await Controller(scopes: "profile:read profile:write")
                .AddAlias(new LinkGameAliasRequest(name), default));
        Assert.Empty(await db.UserPlayerNames.ToListAsync());
    }

    [Fact]
    public async Task AddAlias_RefusesNewNamesAtAccountLimitButKeepsIdempotentLinks()
    {
        for (var i = 0; i < 100; i++)
            db.UserPlayerNames.Add(new UserPlayerName { UserId = 1, PlayerName = $"Name{i}", CreatedAt = Now.ToDateTimeUtc() });
        await db.SaveChangesAsync();
        var controller = Controller(scopes: "profile:read profile:write");
        Assert.IsType<ConflictObjectResult>(await controller.AddAlias(new LinkGameAliasRequest("TooMany"), default));
        Assert.IsType<OkObjectResult>(await controller.AddAlias(new LinkGameAliasRequest("Name0"), default));
        Assert.Equal(100, await db.UserPlayerNames.CountAsync(n => n.UserId == 1));
    }

    [Theory]
    [InlineData(0, 10)]
    [InlineData(1001, 10)]
    [InlineData(1, 0)]
    [InlineData(1, 101)]
    [InlineData(int.MaxValue, int.MaxValue)]
    public async Task Aliases_RejectsUnboundedPagination(int page, int pageSize)
    {
        Assert.IsType<BadRequestObjectResult>(await Controller().Aliases(page, pageSize, default));
    }

    [Fact]
    public async Task Stats_SumsAllMonthlyAggregatesForTheSelectedRawAlias()
    {
        Link(1, "RawName");
        db.PlayerStatsMonthly.AddRange(
            new api.Data.Entities.PlayerStatsMonthly { PlayerName = "RawName", Year = 2026, Month = 11, TotalKills = 10, TotalDeaths = 4, TotalRounds = 3 },
            new api.Data.Entities.PlayerStatsMonthly { PlayerName = "RawName", Year = 2026, Month = 12, TotalKills = 14, TotalDeaths = 2, TotalRounds = 2 },
            new api.Data.Entities.PlayerStatsMonthly { PlayerName = "rawname", Year = 2026, Month = 12, TotalKills = 999, TotalDeaths = 1, TotalRounds = 99 });
        await db.SaveChangesAsync();
        var stats = Assert.IsType<GameAccountStats>(Assert.IsType<OkObjectResult>(
            await Controller().Stats("RawName", 1, 10, default)).Value);
        Assert.Equal("RawName", stats.PlayerName);
        Assert.Equal(24, stats.Summary.Kills);
        Assert.Equal(6, stats.Summary.Deaths);
        Assert.Equal(4, stats.Summary.Kd);
        Assert.Equal(5, stats.Summary.Rounds);
        Assert.True(stats.Summary.HasStatistics);
        Assert.Equal("bfstats-monthly-aggregates", stats.Summary.Source);
        Assert.True(stats.Summary.MayLagRecentRounds);
        Assert.Empty(stats.RecentRounds.Items);
    }

    [Theory]
    [InlineData("rawname")]
    [InlineData("OtherAccount")]
    [InlineData("Missing")]
    [InlineData(" RawName ")]
    public async Task Stats_RequiresExactAliasLinkedToThisAccount(string requested)
    {
        Link(1, "RawName");
        Link(2, "OtherAccount");
        Assert.IsType<NotFoundObjectResult>(await Controller().Stats(requested, 1, 10, default));
    }

    private Round AddRound(string id, int minutesAgo = 0, bool active = false, bool deleted = false)
    {
        if (!db.Servers.Any())
            db.Servers.Add(new GameServer { Guid = "server", Name = "Current server name", Game = "bf1942" });
        var round = new Round { RoundId = id, ServerGuid = "server", ServerName = "Historical Íèê server",
            MapName = "Bocage", StartTime = Now.Minus(Duration.FromMinutes(minutesAgo)).ToDateTimeUtc(),
            EndTime = active ? null : Now.ToDateTimeUtc(), IsActive = active, IsDeleted = deleted };
        db.Rounds.Add(round);
        db.SaveChanges();
        return round;
    }

    private void Session(string name, string roundId, int score = 0, int kills = 0, int deaths = 0, bool deleted = false)
    {
        if (!db.Players.Any(p => p.Name == name)) db.Players.Add(new Player { Name = name });
        db.PlayerSessions.Add(new PlayerSession { PlayerName = name, RoundId = roundId, ServerGuid = "server", MapName = "Different session map",
            StartTime = Now.Minus(Duration.FromDays(10)).ToDateTimeUtc(), LastSeenTime = Now.ToDateTimeUtc(),
            TotalScore = score, TotalKills = kills, TotalDeaths = deaths, IsDeleted = deleted });
        db.SaveChanges();
    }

    [Fact]
    public async Task Stats_RecentRoundsUseRoundMetadataDeduplicateRejoinsAndExcludeDeleted()
    {
        Link(1, "RawName");
        AddRound("old", 120); Session("RawName", "old");
        AddRound("b", 60); Session("RawName", "b"); Session("RawName", "b");
        AddRound("c", 60, active: true); Session("RawName", "c");
        AddRound("deleted-round", deleted: true); Session("RawName", "deleted-round");
        AddRound("deleted-session"); Session("RawName", "deleted-session", deleted: true);
        AddRound("other"); Session("Other", "other");
        var stats = Assert.IsType<GameAccountStats>(Assert.IsType<OkObjectResult>(await Controller().Stats("RawName", 1, 2, default)).Value);
        Assert.Equal(["c", "b"], stats.RecentRounds.Items.Select(r => r.RoundId));
        Assert.True(stats.RecentRounds.HasMore);
        var round = stats.RecentRounds.Items[0];
        Assert.Equal(Now.Minus(Duration.FromHours(1)), round.StartTime);
        Assert.Null(round.EndTime);
        Assert.True(round.IsActive);
        Assert.Equal("Historical Íèê server", round.ServerName);
        Assert.Equal("server", round.ServerGuid);
        Assert.Equal("Bocage", round.MapName);
        Assert.Equal("master-observed-session-totals", round.LeaderboardSource);
        Assert.False(round.IsFinal);
        Assert.False(round.RecordingAvailable);
        var next = Assert.IsType<GameAccountStats>(Assert.IsType<OkObjectResult>(await Controller().Stats("RawName", 2, 2, default)).Value);
        Assert.Equal("old", Assert.Single(next.RecentRounds.Items).RoundId);
        Assert.False(next.RecentRounds.HasMore);
    }

    [Theory]
    [InlineData(0, 10, "RawName")]
    [InlineData(1001, 10, "RawName")]
    [InlineData(1, 21, "RawName")]
    [InlineData(1, 0, "RawName")]
    [InlineData(1, 10, "")]
    [InlineData(1, 10, null)]
    public async Task Stats_RejectsInvalidPaginationOrMissingAlias(int page, int pageSize, string? name)
    {
        Link(1, "RawName");
        Assert.IsType<BadRequestObjectResult>(await Controller().Stats(name!, page, pageSize, default));
    }

    [Fact]
    public async Task Stats_RecordingReferencesArePublishedBf1942MatchesOnlyAndBounded()
    {
        Link(1, "RawName"); AddRound("match"); Session("RawName", "match");
        AddRound("none", 20); Session("RawName", "none");
        void Recording(string slug, string round = "match", bool missing = false, bool unlisted = false, string game = "bf1942") =>
            db.Recordings.Add(new api.Recordings.Models.Recording { Slug = slug, ContentHash = slug, StatsRoundId = round,
                UploaderUserId = 2, Title = "Published replay " + slug, FileMissing = missing, Game = game,
                Visibility = unlisted ? api.Recordings.Models.RecordingVisibility.Unlisted : api.Recordings.Models.RecordingVisibility.Public });
        for (var i = 0; i < 7; i++) Recording($"public000{i}");
        Recording("missing000", missing: true); Recording("unlisted00", unlisted: true);
        Recording("vietnam000", game: "bfv"); Recording("different0", round: "another-round");
        await db.SaveChangesAsync();
        var stats = Assert.IsType<GameAccountStats>(Assert.IsType<OkObjectResult>(await Controller().Stats("RawName", 1, 10, default)).Value);
        var match = stats.RecentRounds.Items.Single(r => r.RoundId == "match");
        Assert.True(match.RecordingAvailable);
        Assert.Equal(5, match.Recordings.Count);
        Assert.Equal(["public0006", "public0005", "public0004", "public0003", "public0002"], match.Recordings.Select(r => r.Slug));
        Assert.All(match.Recordings, r => Assert.Equal($"https://replay.bfstats.io/{r.Slug}", r.Url));
        Assert.False(stats.RecentRounds.Items.Single(r => r.RoundId == "none").RecordingAvailable);
    }

    [Fact]
    public async Task Leaderboard_PagesObservedTotalsPerExactPlayerIncludingRejoinsNotGuaranteedFinal()
    {
        Link(1, "RawName"); AddRound("round"); AddRound("unrelated");
        Session("RawName", "round", 10, 5, 3); Session("RawName", "round", 20, 7, 4);
        Session("Other", "round", 40, 1, 2); Session("rawname", "round", 30, 12, 7);
        Session("Deleted", "round", 999, 999, 0, deleted: true);
        Session("RawName", "unrelated", 999);
        var board = Assert.IsType<GameObservedLeaderboard>(Assert.IsType<OkObjectResult>(
            await Controller().Leaderboard("round", "RawName", 1, 2, default)).Value);
        Assert.Equal("round", board.RoundId);
        Assert.Equal("master-observed-session-totals", board.Source);
        Assert.False(board.IsFinal);
        Assert.Equal(["Other", "RawName"], board.Players.Items.Select(p => p.PlayerName));
        Assert.True(board.Players.HasMore);
        var selected = board.Players.Items[1];
        Assert.Equal(2, selected.Rank); Assert.Equal(30, selected.Score); Assert.Equal(12, selected.Kills); Assert.Equal(7, selected.Deaths);
        var next = Assert.IsType<GameObservedLeaderboard>(Assert.IsType<OkObjectResult>(
            await Controller().Leaderboard("round", "RawName", 2, 2, default)).Value);
        Assert.Equal("rawname", Assert.Single(next.Players.Items).PlayerName);
        Assert.Equal(3, next.Players.Items[0].Rank);
        Assert.False(next.Players.HasMore);
    }

    [Theory]
    [InlineData("round", "OtherAccount")]
    [InlineData("round", "rawname")]
    [InlineData("unrelated", "RawName")]
    [InlineData("deleted", "RawName")]
    [InlineData("deleted-sessions", "RawName")]
    [InlineData("missing", "RawName")]
    public async Task Leaderboard_RequiresLinkedExactAliasObservedInAvailableRound(string roundId, string name)
    {
        Link(1, "RawName"); Link(2, "OtherAccount");
        AddRound("round"); Session("RawName", "round"); Session("OtherAccount", "round");
        AddRound("unrelated"); Session("OtherAccount", "unrelated");
        AddRound("deleted", deleted: true); Session("RawName", "deleted");
        AddRound("deleted-sessions"); Session("RawName", "deleted-sessions", deleted: true);
        Assert.IsType<NotFoundObjectResult>(await Controller().Leaderboard(roundId, name, 1, 50, default));
    }

    [Theory]
    [InlineData(0, 50, "RawName")]
    [InlineData(1001, 50, "RawName")]
    [InlineData(1, 101, "RawName")]
    [InlineData(1, 0, "RawName")]
    [InlineData(1, 50, null)]
    public async Task Leaderboard_RejectsUnboundedPaginationOrMissingAlias(int page, int size, string? name)
    {
        Link(1, "RawName"); AddRound("round"); Session("RawName", "round");
        Assert.IsType<BadRequestObjectResult>(await Controller().Leaderboard("round", name!, page, size, default));
    }

    [Fact]
    public async Task SwitchingAliases_RequeriesIndependentStatsAndZeroDeathsHasNoInventedKd()
    {
        Link(1, "First"); Link(1, "Second"); Link(1, "Unobserved");
        db.PlayerStatsMonthly.AddRange(
            new api.Data.Entities.PlayerStatsMonthly { PlayerName = "First", Year = 2026, Month = 12, TotalKills = 4, TotalDeaths = 2 },
            new api.Data.Entities.PlayerStatsMonthly { PlayerName = "Second", Year = 2026, Month = 12, TotalKills = 9, TotalDeaths = 0 });
        await db.SaveChangesAsync();
        var controller = Controller();
        var first = Assert.IsType<GameAccountStats>(Assert.IsType<OkObjectResult>(await controller.Stats("First", 1, 10, default)).Value);
        var second = Assert.IsType<GameAccountStats>(Assert.IsType<OkObjectResult>(await controller.Stats("Second", 1, 10, default)).Value);
        var unobserved = Assert.IsType<GameAccountStats>(Assert.IsType<OkObjectResult>(await controller.Stats("Unobserved", 1, 10, default)).Value);
        Assert.Equal(4, first.Summary.Kills); Assert.Equal(2, first.Summary.Kd);
        Assert.Equal("Second", second.PlayerName); Assert.Equal(9, second.Summary.Kills); Assert.Null(second.Summary.Kd);
        Assert.True(second.Summary.HasStatistics);
        Assert.False(unobserved.Summary.HasStatistics); Assert.Equal(0, unobserved.Summary.Kills); Assert.Null(unobserved.Summary.Kd);
    }

    [Fact]
    public async Task EveryAction_RefusesMissingAccountWrongSchemeAndMissingScope()
    {
        foreach (var controller in new[] { Controller(null), Controller(scheme: "Bearer"), Controller(99) })
        {
            Assert.IsType<UnauthorizedResult>(await controller.Stats("RawName", 1, 10, default));
            Assert.IsType<UnauthorizedResult>(await controller.Leaderboard("round", "RawName", 1, 50, default));
            Assert.IsType<UnauthorizedResult>(await controller.AddAlias(new("RawName"), default));
        }
        var uploadOnly = Controller(scopes: "recordings:upload");
        Assert.IsType<ForbidResult>(await uploadOnly.Stats("RawName", 1, 10, default));
        Assert.IsType<ForbidResult>(await uploadOnly.Leaderboard("round", "RawName", 1, 50, default));
        var user = await db.Users.SingleAsync(u => u.Id == 1);
        user.Email = "deleted-user-1@deleted.invalid";
        await db.SaveChangesAsync();
        Assert.IsType<UnauthorizedResult>(await Controller().Aliases(1, 50, default));
    }

    [Theory]
    [InlineData("inactive")]
    [InlineData("tombstoned")]
    [InlineData("missing")]
    public async Task AddAliasService_RejectsInvalidAccountBeforeReturningAnExistingAlias(string state)
    {
        Link(1, "ExistingName");
        var user = await db.Users.SingleAsync(u => u.Id == 1);
        switch (state)
        {
            case "inactive": user.IsActive = false; break;
            case "tombstoned": user.Email = "deleted-user-1@deleted.invalid"; break;
            case "missing": db.Users.Remove(user); break;
        }
        await db.SaveChangesAsync();
        var aliasesBefore = await db.UserPlayerNames.CountAsync();

        var result = await service.AddAliasAsync(1, "ExistingName", default);

        Assert.Equal(GameAliasLinkOutcome.Unauthorized, result.Outcome);
        Assert.Null(result.Alias);
        Assert.Equal(aliasesBefore, await db.UserPlayerNames.CountAsync());
    }

    public void Dispose() { db.Dispose(); connection.Dispose(); }
}
