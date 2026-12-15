using System.Security.Claims;
using api.Auth;
using api.Auth.Models;
using api.PlayerTracking;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using api.Caching;
using NSubstitute;
using NSubstitute.ExceptionExtensions;

namespace api.tests.Controllers;

public class AuthControllerTests
{
    private readonly PlayerTrackerDbContext _dbContext;
    private readonly AuthController _controller;
    private readonly User _user;
    private readonly IAccountService _accountService = Substitute.For<IAccountService>();
    private readonly IRefreshTokenService _refreshTokenService = Substitute.For<IRefreshTokenService>();

    public AuthControllerTests()
    {
        var options = new DbContextOptionsBuilder<PlayerTrackerDbContext>()
            .UseInMemoryDatabase(Guid.NewGuid().ToString())
            .Options;
        _dbContext = new PlayerTrackerDbContext(options);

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
    public async Task AddPlayerNamesBulk_DeduplicatesRequestedNames()
    {
        SeedPlayer("Latin66");
        await _dbContext.SaveChangesAsync();

        var result = await _controller.AddPlayerNamesBulk(new BulkAddPlayerNamesRequest
        {
            PlayerNames = ["Latin66", "Latin66", "  Latin66  "]
        });

        var okResult = Assert.IsType<OkObjectResult>(result);
        var response = Assert.IsType<BulkAddPlayerNamesResponse>(okResult.Value);
        Assert.Single(response.Added);
        Assert.Equal(1, await _dbContext.UserPlayerNames.CountAsync(upn => upn.UserId == _user.Id));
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
    public async Task AddPlayerNamesBulk_TrimsLeadingAndTrailingWhitespace()
    {
        SeedPlayer("TargeT");
        await _dbContext.SaveChangesAsync();

        var result = await _controller.AddPlayerNamesBulk(new BulkAddPlayerNamesRequest
        {
            PlayerNames = ["                 TargeT"]
        });

        var okResult = Assert.IsType<OkObjectResult>(result);
        var response = Assert.IsType<BulkAddPlayerNamesResponse>(okResult.Value);
        Assert.Single(response.Added);
        Assert.Equal("TargeT", response.Added[0].PlayerName);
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
    public async Task Login_DiscordInvalidGrant_ReturnsUnauthorized()
    {
        var config = Substitute.For<IConfiguration>();
        var tokenService = Substitute.For<ITokenService>();
        var refreshTokenService = Substitute.For<IRefreshTokenService>();
        var logger = Substitute.For<ILogger<AuthController>>();
        var discordAuth = Substitute.For<IDiscordAuthService>();
        discordAuth.ExchangeCodeForUserAsync(Arg.Any<string>(), Arg.Any<string>(), Arg.Any<string?>())
            .Throws(new UnauthorizedAccessException(
                "Failed to exchange Discord authorization code: BadRequest - {\"error\": \"invalid_grant\"}"));

        var controller = new AuthController(_dbContext, discordAuth, logger, tokenService, refreshTokenService, Substitute.For<IAccountService>(), Substitute.For<IPasswordHashService>(), Substitute.For<IEmailHashService>(), Substitute.For<IPasswordResetService>(), Substitute.For<ICacheService>(), config)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };

        var result = await controller.Login(new LoginRequest
        {
            DiscordCode = "spent-code",
            RedirectUri = "https://bfstats.io/auth/discord/callback"
        });

        Assert.IsType<UnauthorizedObjectResult>(result);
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
