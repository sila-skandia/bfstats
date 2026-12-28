using System.Security.Claims;
using api.Auth;
using api.Auth.Models;
using api.PlayerTracking;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using api.Caching;
using NSubstitute;

namespace api.tests.Controllers;

public class AuthControllerTests : IDisposable
{
    private readonly SqliteConnection _connection = new("Data Source=:memory:");
    private readonly PlayerTrackerDbContext _dbContext;
    private readonly AuthController _controller;
    private readonly User _user;
    private readonly IAccountService _accountService = Substitute.For<IAccountService>();
    private readonly IRefreshTokenService _refreshTokenService = Substitute.For<IRefreshTokenService>();

    public AuthControllerTests()
    {
        _connection.Open();
        var options = new DbContextOptionsBuilder<PlayerTrackerDbContext>()
            .UseSqlite(_connection)
            .Options;
        _dbContext = new PlayerTrackerDbContext(options);
        _dbContext.Database.EnsureCreated();

        _user = new User
        {
            Id = 1,
            Email = "recruit@example.com",
            CreatedAt = DateTime.UtcNow,
            LastLoggedIn = DateTime.UtcNow,
            IsActive = true
        };
        _dbContext.Users.Add(_user);
        _dbContext.SaveChanges();

        var discordAuthService = Substitute.For<IDiscordAuthService>();
        var logger = Substitute.For<ILogger<AuthController>>();
        var tokenService = Substitute.For<ITokenService>();
        var configuration = Substitute.For<IConfiguration>();

        _controller = new AuthController(
            _dbContext,
            discordAuthService,
            logger,
            tokenService,
            _refreshTokenService,
            _accountService,
            Substitute.For<IPasswordHashService>(),
            Substitute.For<IEmailHashService>(),
            Substitute.For<IPasswordResetService>(),
            Substitute.For<ICacheService>(),
            configuration)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = new ClaimsPrincipal(new ClaimsIdentity(
                    [
                        new Claim(ClaimTypes.NameIdentifier, _user.Id.ToString())
                    ], "TestAuth"))
                }
            }
        };
    }

    public void Dispose()
    {
        _dbContext.Dispose();
        _connection.Dispose();
    }

    private void SeedPlayer(string name) =>
        _dbContext.Players.Add(new Player { Name = name, FirstSeen = DateTime.UtcNow, LastSeen = DateTime.UtcNow });

    private static AccountDeletionSummary EmptySummary =>
        new(0, 0, 0, 0, 0, 0, 0, 0);

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("delete")]      // case matters
    [InlineData("DELETE ME")]
    [InlineData("yes")]
    public async Task DeleteAccount_RefusesWithoutTheExactConfirmationPhrase(string? confirm)
    {
        var result = await _controller.DeleteAccount(new DeleteAccountRequest { Confirm = confirm });

        Assert.IsType<BadRequestObjectResult>(result);
        await _accountService.DidNotReceiveWithAnyArgs().DeleteAsync(default);
    }

    [Fact]
    public async Task DeleteAccount_ErasesAndClearsTheRefreshCookie()
    {
        _accountService.DeleteAsync(_user.Id).Returns(EmptySummary);

        var result = await _controller.DeleteAccount(new DeleteAccountRequest { Confirm = "DELETE" });

        Assert.IsType<OkObjectResult>(result);
        await _accountService.Received(1).DeleteAsync(_user.Id);
        // Without this the browser keeps presenting a token that no longer
        // resolves to anything, which surfaces as a confusing 401 loop.
        _refreshTokenService.Received(1).ClearCookie(_controller.Response);
    }

    [Fact]
    public async Task DeleteAccount_Returns404WhenTheAccountIsAlreadyErased()
    {
        _accountService.DeleteAsync(_user.Id).Returns((AccountDeletionSummary?)null);

        var result = await _controller.DeleteAccount(new DeleteAccountRequest { Confirm = "DELETE" });

        Assert.IsType<NotFoundObjectResult>(result);
    }

    [Fact]
    public async Task ExportAccount_ReturnsTheExport()
    {
        var export = new AccountExport(
            "2026-09-10T00:00:00Z",
            new AccountExportProfile(_user.Id, _user.Email, null, DateTime.UtcNow, DateTime.UtcNow, true),
            [], [], [], [], [], [], []);
        _accountService.ExportAsync(_user.Id).Returns(export);

        var result = await _controller.ExportAccount();

        var ok = Assert.IsType<OkObjectResult>(result);
        Assert.Same(export, ok.Value);
    }

    [Fact]
    public async Task ExportAccount_Returns404WhenTheAccountIsErased()
    {
        _accountService.ExportAsync(_user.Id).Returns((AccountExport?)null);

        Assert.IsType<NotFoundObjectResult>(await _controller.ExportAccount());
    }

    [Fact]
    public async Task AddPlayerNamesBulk_AddsAllValidNames()
    {
        SeedPlayer("Latin66");
        SeedPlayer("Omen");
        await _dbContext.SaveChangesAsync();

        var result = await _controller.AddPlayerNamesBulk(new BulkAddPlayerNamesRequest
        {
            PlayerNames = ["Latin66", "Omen"]
        });

        var okResult = Assert.IsType<OkObjectResult>(result);
        var response = Assert.IsType<BulkAddPlayerNamesResponse>(okResult.Value);
        Assert.Equal(2, response.Added.Count);
        Assert.Empty(response.Warnings);
        Assert.Equal(2, await _dbContext.UserPlayerNames.CountAsync(upn => upn.UserId == _user.Id));
    }

    [Fact]
    public async Task AddPlayerNamesBulk_AddsUnknownPlayerNames_WithWarning()
    {
        SeedPlayer("Latin66");
        await _dbContext.SaveChangesAsync();

        var result = await _controller.AddPlayerNamesBulk(new BulkAddPlayerNamesRequest
        {
            PlayerNames = ["Latin66", "SomeoneWhoNeverPlayed"]
        });

        var okResult = Assert.IsType<OkObjectResult>(result);
        var response = Assert.IsType<BulkAddPlayerNamesResponse>(okResult.Value);

        // Both names are linked, regardless of whether a Player row matches.
        Assert.Equal(2, response.Added.Count);
        Assert.Contains(response.Added, a => a.PlayerName == "Latin66");
        Assert.Contains(response.Added, a => a.PlayerName == "SomeoneWhoNeverPlayed");
        Assert.Equal(2, await _dbContext.UserPlayerNames.CountAsync(upn => upn.UserId == _user.Id));

        // The one with no matching Player row is flagged, not rejected.
        Assert.Single(response.Warnings);
        Assert.Equal("SomeoneWhoNeverPlayed", response.Warnings[0].PlayerName);
    }

    [Fact]
    public async Task AddPlayerNamesBulk_TreatsExistingAliasAsSoftSuccess()
    {
        SeedPlayer("Latin66");
        await _dbContext.SaveChangesAsync();

        _dbContext.UserPlayerNames.Add(new UserPlayerName
        {
            UserId = _user.Id,
            PlayerName = "Latin66",
            CreatedAt = DateTime.UtcNow
        });
        await _dbContext.SaveChangesAsync();

        var result = await _controller.AddPlayerNamesBulk(new BulkAddPlayerNamesRequest
        {
            PlayerNames = ["Latin66"]
        });

        var okResult = Assert.IsType<OkObjectResult>(result);
        var response = Assert.IsType<BulkAddPlayerNamesResponse>(okResult.Value);
        Assert.Single(response.Added);
        Assert.Empty(response.Warnings);
        // No duplicate row was created for the already-linked alias.
        Assert.Equal(1, await _dbContext.UserPlayerNames.CountAsync(upn => upn.UserId == _user.Id));
    }

    [Fact]
    public async Task AddPlayerNamesBulk_DeduplicatesOnlyExactMatches()
    {
        SeedPlayer("Latin66");
        await _dbContext.SaveChangesAsync();

        var result = await _controller.AddPlayerNamesBulk(new BulkAddPlayerNamesRequest
        {
            PlayerNames = ["Latin66", "Latin66", "  Latin66  "]
        });

        var okResult = Assert.IsType<OkObjectResult>(result);
        var response = Assert.IsType<BulkAddPlayerNamesResponse>(okResult.Value);
        Assert.Equal(["Latin66", "  Latin66  "], response.Added.Select(link => link.PlayerName));
        Assert.Equal(2, await _dbContext.UserPlayerNames.CountAsync(upn => upn.UserId == _user.Id));
    }

    [Fact]
    public async Task AddPlayerNamesBulk_ReturnsBadRequest_WhenBatchExceedsLimit()
    {
        var names = Enumerable.Range(0, 1001).Select(i => $"Player{i}").ToList();

        var result = await _controller.AddPlayerNamesBulk(new BulkAddPlayerNamesRequest
        {
            PlayerNames = names
        });

        Assert.IsType<BadRequestObjectResult>(result);
        Assert.Equal(0, await _dbContext.UserPlayerNames.CountAsync());
    }

    [Fact]
    public async Task AddPlayerNamesBulk_ReturnsBadRequest_WhenListIsEmpty()
    {
        var result = await _controller.AddPlayerNamesBulk(new BulkAddPlayerNamesRequest
        {
            PlayerNames = []
        });

        Assert.IsType<BadRequestObjectResult>(result);
    }

    [Fact]
    public async Task AddPlayerNamesBulk_PreservesLeadingAndTrailingWhitespace()
    {
        SeedPlayer(" TargeT ");
        await _dbContext.SaveChangesAsync();

        var result = await _controller.AddPlayerNamesBulk(new BulkAddPlayerNamesRequest
        {
            PlayerNames = [" TargeT "]
        });

        var okResult = Assert.IsType<OkObjectResult>(result);
        var response = Assert.IsType<BulkAddPlayerNamesResponse>(okResult.Value);
        Assert.Single(response.Added);
        Assert.Equal(" TargeT ", response.Added[0].PlayerName);
        Assert.Empty(response.Warnings);
    }

    [Fact]
    public async Task AddPlayerNamesBulk_ReplaceExisting_RemovesPriorAliasesFirst()
    {
        SeedPlayer("Latin66");
        SeedPlayer("Omen");
        await _dbContext.SaveChangesAsync();

        _dbContext.UserPlayerNames.Add(new UserPlayerName
        {
            UserId = _user.Id,
            PlayerName = "Latin66",
            CreatedAt = DateTime.UtcNow
        });
        await _dbContext.SaveChangesAsync();

        var result = await _controller.AddPlayerNamesBulk(new BulkAddPlayerNamesRequest
        {
            PlayerNames = ["Omen"],
            ReplaceExisting = true
        });

        var okResult = Assert.IsType<OkObjectResult>(result);
        var response = Assert.IsType<BulkAddPlayerNamesResponse>(okResult.Value);
        Assert.Single(response.Added);
        Assert.Equal("Omen", response.Added[0].PlayerName);

        var remaining = await _dbContext.UserPlayerNames
            .Where(upn => upn.UserId == _user.Id)
            .ToListAsync();
        Assert.Single(remaining);
        Assert.Equal("Omen", remaining[0].PlayerName);
    }

    [Fact]
    public async Task AddPlayerNamesBulk_WithoutReplaceExisting_KeepsPriorAliases()
    {
        SeedPlayer("Latin66");
        SeedPlayer("Omen");
        await _dbContext.SaveChangesAsync();

        _dbContext.UserPlayerNames.Add(new UserPlayerName
        {
            UserId = _user.Id,
            PlayerName = "Latin66",
            CreatedAt = DateTime.UtcNow
        });
        await _dbContext.SaveChangesAsync();

        var result = await _controller.AddPlayerNamesBulk(new BulkAddPlayerNamesRequest
        {
            PlayerNames = ["Omen"]
        });

        Assert.IsType<OkObjectResult>(result);
        Assert.Equal(2, await _dbContext.UserPlayerNames.CountAsync(upn => upn.UserId == _user.Id));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AddPlayerNamesBulk_SavesAvailableNamesAndReportsClaimedNames(bool replace)
    {
        SeedPlayer("claimed");
        _dbContext.Users.Add(new User { Id = 2, Email = "other@example.test" });
        var retained = new UserPlayerName { UserId = _user.Id, PlayerName = "Keep" };
        _dbContext.UserPlayerNames.AddRange(retained,
            new UserPlayerName { UserId = _user.Id, PlayerName = "Previous" },
            new UserPlayerName { UserId = 2, PlayerName = "Claimed" });
        await _dbContext.SaveChangesAsync();

        var result = Assert.IsType<OkObjectResult>(await _controller.AddPlayerNamesBulk(
            new BulkAddPlayerNamesRequest { PlayerNames = ["Claimed", "claimed", "Keep", " Unknown "], ReplaceExisting = replace }));
        var response = Assert.IsType<BulkAddPlayerNamesResponse>(result.Value);
        Assert.Equal(["claimed", "Keep", " Unknown "], response.Added.Select(link => link.PlayerName));
        Assert.Equal(retained.Id, response.Added[1].Id);
        Assert.Collection(response.Warnings,
            warning =>
            {
                Assert.Equal("Claimed", warning.PlayerName);
                Assert.Equal("Alias already claimed", warning.Reason);
            },
            warning =>
            {
                Assert.Equal(" Unknown ", warning.PlayerName);
                Assert.Equal("No matching player found — added anyway", warning.Reason);
            });
        Assert.Equal(2, (await _dbContext.UserPlayerNames.SingleAsync(link => link.PlayerName == "Claimed")).UserId);
        Assert.Equal(!replace, await _dbContext.UserPlayerNames.AnyAsync(link => link.PlayerName == "Previous"));
    }

    [Fact]
    public async Task AddPlayerNamesBulk_ReplaceWithOnlyConflictsPreservesCurrentNames()
    {
        _dbContext.Users.Add(new User { Id = 2, Email = "other@example.test" });
        _dbContext.UserPlayerNames.AddRange(new UserPlayerName { UserId = _user.Id, PlayerName = "Keep" },
            new UserPlayerName { UserId = 2, PlayerName = "Claimed" });
        await _dbContext.SaveChangesAsync();

        var result = Assert.IsType<OkObjectResult>(await _controller.AddPlayerNamesBulk(
            new BulkAddPlayerNamesRequest { PlayerNames = ["Claimed"], ReplaceExisting = true }));
        var response = Assert.IsType<BulkAddPlayerNamesResponse>(result.Value);
        Assert.Empty(response.Added);
        Assert.Equal("Alias already claimed", Assert.Single(response.Warnings).Reason);
        Assert.True(await _dbContext.UserPlayerNames.AnyAsync(link => link.UserId == _user.Id && link.PlayerName == "Keep"));
    }

    [Fact]
    public async Task Register_WithClaimedAliasLeavesAccountUncreatedAndAcceptsDistinctRawName()
    {
        _dbContext.UserPlayerNames.Add(new UserPlayerName { UserId = _user.Id, PlayerName = "Claimed" });
        await _dbContext.SaveChangesAsync();
        var request = new RegisterRequest { Username = "new-recruit", Password = "test-password", PlayerName = "Claimed" };
        var conflict = Assert.IsType<ConflictObjectResult>(await _controller.Register(request));
        Assert.Equal("Alias already claimed", conflict.Value!.GetType().GetProperty("message")!.GetValue(conflict.Value));
        Assert.Single(await _dbContext.Users.ToListAsync());

        _refreshTokenService.CreateAsync(Arg.Any<User>(), Arg.Any<string>(), Arg.Any<string>())
            .Returns(("raw-refresh", new RefreshToken()));
        request.PlayerName = " Claimed ";
        var ok = Assert.IsType<OkObjectResult>(await _controller.Register(request));
        var response = Assert.IsType<LoginResponse>(ok.Value);
        Assert.Equal(" Claimed ", (await _dbContext.UserPlayerNames.SingleAsync(link => link.UserId == response.User.Id)).PlayerName);
    }

    [Fact]
    public async Task RemovePlayerNamesBulk_RemovesOnlyRequestedIds()
    {
        var keep = new UserPlayerName { UserId = _user.Id, PlayerName = "Keep", CreatedAt = DateTime.UtcNow };
        var removeA = new UserPlayerName { UserId = _user.Id, PlayerName = "RemoveA", CreatedAt = DateTime.UtcNow };
        var removeB = new UserPlayerName { UserId = _user.Id, PlayerName = "RemoveB", CreatedAt = DateTime.UtcNow };
        _dbContext.UserPlayerNames.AddRange(keep, removeA, removeB);
        await _dbContext.SaveChangesAsync();

        var result = await _controller.RemovePlayerNamesBulk(new BulkDeletePlayerNamesRequest
        {
            Ids = [removeA.Id, removeB.Id]
        });

        var okResult = Assert.IsType<OkObjectResult>(result);
        Assert.Equal(2, (int)okResult.Value!.GetType().GetProperty("deletedCount")!.GetValue(okResult.Value)!);

        var remaining = await _dbContext.UserPlayerNames.Where(upn => upn.UserId == _user.Id).ToListAsync();
        Assert.Single(remaining);
        Assert.Equal("Keep", remaining[0].PlayerName);
    }

    [Fact]
    public async Task RemovePlayerNamesBulk_IgnoresIdsBelongingToAnotherUser()
    {
        var otherUser = new User { Id = 2, Email = "other@example.com", CreatedAt = DateTime.UtcNow, LastLoggedIn = DateTime.UtcNow, IsActive = true };
        _dbContext.Users.Add(otherUser);
        var othersAlias = new UserPlayerName { UserId = otherUser.Id, PlayerName = "NotYours", CreatedAt = DateTime.UtcNow };
        _dbContext.UserPlayerNames.Add(othersAlias);
        await _dbContext.SaveChangesAsync();

        var result = await _controller.RemovePlayerNamesBulk(new BulkDeletePlayerNamesRequest
        {
            Ids = [othersAlias.Id]
        });

        var okResult = Assert.IsType<OkObjectResult>(result);
        Assert.Equal(0, (int)okResult.Value!.GetType().GetProperty("deletedCount")!.GetValue(okResult.Value)!);
        Assert.True(await _dbContext.UserPlayerNames.AnyAsync(upn => upn.Id == othersAlias.Id));
    }

    [Fact]
    public async Task RemovePlayerNamesBulk_ReturnsBadRequest_WhenIdsIsEmpty()
    {
        var result = await _controller.RemovePlayerNamesBulk(new BulkDeletePlayerNamesRequest { Ids = [] });

        Assert.IsType<BadRequestObjectResult>(result);
    }

    [Fact]
    public async Task Login_DevBypass_RejectsInProduction()
    {
        var config = Substitute.For<IConfiguration>();
        config["ASPNETCORE_ENVIRONMENT"].Returns("Production");
        var tokenService = Substitute.For<ITokenService>();
        var refreshTokenService = Substitute.For<IRefreshTokenService>();
        var logger = Substitute.For<ILogger<AuthController>>();
        var discordAuth = Substitute.For<IDiscordAuthService>();

        var controller = new AuthController(_dbContext, discordAuth, logger, tokenService, refreshTokenService, Substitute.For<IAccountService>(), Substitute.For<IPasswordHashService>(), Substitute.For<IEmailHashService>(), Substitute.For<IPasswordResetService>(), Substitute.For<ICacheService>(), config)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };

        var result = await controller.Login(new LoginRequest { DevBypass = true });

        Assert.IsType<BadRequestObjectResult>(result);
    }

    [Fact]
    public async Task Login_DevBypass_AllowsInDevelopment()
    {
        var config = Substitute.For<IConfiguration>();
        config["ASPNETCORE_ENVIRONMENT"].Returns("Development");
        var tokenService = Substitute.For<ITokenService>();
        tokenService.CreateAccessToken(Arg.Any<User>()).Returns(("test-token", DateTime.UtcNow.AddHours(1)));
        var refreshTokenService = Substitute.For<IRefreshTokenService>();
        refreshTokenService.CreateAsync(Arg.Any<User>(), Arg.Any<string>(), Arg.Any<string>())
            .Returns(Task.FromResult(("raw-refresh", new RefreshToken { ExpiresAt = DateTime.UtcNow.AddDays(7) })));
        var logger = Substitute.For<ILogger<AuthController>>();
        var discordAuth = Substitute.For<IDiscordAuthService>();

        var controller = new AuthController(_dbContext, discordAuth, logger, tokenService, refreshTokenService, Substitute.For<IAccountService>(), Substitute.For<IPasswordHashService>(), Substitute.For<IEmailHashService>(), Substitute.For<IPasswordResetService>(), Substitute.For<ICacheService>(), config)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };

        var result = await controller.Login(new LoginRequest { DevBypass = true });

        var okResult = Assert.IsType<OkObjectResult>(result);
        var response = Assert.IsType<LoginResponse>(okResult.Value);
        Assert.Equal("admin@bfstats.io", response.User.Email);
    }

    [Fact]
    public async Task Logout_MatchingOrigin_ClearsCookie()
    {
        var (controller, refreshTokenService) = CreateLogoutController(
            allowedOrigins: "https://bfstats.io",
            origin: "https://bfstats.io",
            host: "bfstats.io");

        var result = await controller.Logout();

        Assert.IsType<NoContentResult>(result);
        refreshTokenService.Received(1).ClearCookie(Arg.Any<HttpResponse>());
    }

    [Fact]
    public async Task Logout_MismatchedOrigin_ReturnsUnauthorized()
    {
        var (controller, refreshTokenService) = CreateLogoutController(
            allowedOrigins: "https://bfstats.io",
            origin: "https://evil.example",
            host: "bfstats.io");

        var result = await controller.Logout();

        Assert.IsType<UnauthorizedObjectResult>(result);
        refreshTokenService.DidNotReceive().ClearCookie(Arg.Any<HttpResponse>());
    }

    [Fact]
    public async Task Logout_SameOriginHost_AllowsWhenCorsConfigIsStale()
    {
        var (controller, refreshTokenService) = CreateLogoutController(
            allowedOrigins: "https://old-domain.example",
            origin: "https://bfstats.io",
            host: "bfstats.io");

        var result = await controller.Logout();

        Assert.IsType<NoContentResult>(result);
        refreshTokenService.Received(1).ClearCookie(Arg.Any<HttpResponse>());
    }

    private (AuthController Controller, IRefreshTokenService RefreshTokenService) CreateLogoutController(
        string allowedOrigins,
        string origin,
        string host)
    {
        var config = Substitute.For<IConfiguration>();
        config["Cors:AllowedOrigins"].Returns(allowedOrigins);
        var refreshTokenService = Substitute.For<IRefreshTokenService>();
        var controller = new AuthController(
            _dbContext,
            Substitute.For<IDiscordAuthService>(),
            Substitute.For<ILogger<AuthController>>(),
            Substitute.For<ITokenService>(),
            refreshTokenService,
            Substitute.For<IAccountService>(),
            Substitute.For<IPasswordHashService>(),
            Substitute.For<IEmailHashService>(),
            Substitute.For<IPasswordResetService>(),
            Substitute.For<ICacheService>(),
            config)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext()
            }
        };
        controller.HttpContext.Request.Headers.Origin = origin;
        controller.HttpContext.Request.Host = new HostString(host);
        return (controller, refreshTokenService);
    }
}
