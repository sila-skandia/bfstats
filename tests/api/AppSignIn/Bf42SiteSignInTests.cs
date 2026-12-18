using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using api.AppSignIn;
using api.AppSignIn.Models;
using api.Auth;
using api.Authorization;
using api.PlayerTracking;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.IdentityModel.Tokens;
using NodaTime;

namespace api.tests.AppSignIn;

public sealed class Bf42SiteSignInTests
{
    private const string Issuer = "https://bfstats.io";
    private const string ApiAudience = "bfstats-api";
    private const string Client = AppSignInRules.Bf42SiteClient;
    private const string Redirect = AppSignInRules.Bf42SiteRedirectUri;

    [Theory]
    [InlineData(Redirect, true)]
    [InlineData(Redirect + "/", false)]
    [InlineData(Redirect + "?next=/admin", false)]
    [InlineData("https://BF42REMASTERED.com/auth/callback", false)]
    [InlineData("https://bf42remastered.com:443/auth/callback", false)]
    [InlineData("https://bf42remastered.com.example.org/auth/callback", false)]
    [InlineData("https://www.bf42remastered.com/auth/callback", false)]
    [InlineData("http://localhost:53683/auth/callback", false)]
    public void OnlyTheRegisteredCallbackIsAccepted(string redirect, bool accepted)
    {
        Assert.True(AppSignInRules.IsKnownClient(Client));
        Assert.Equal(accepted, AppSignInRules.IsValidRedirectUri(Client, redirect));
    }

    [Fact]
    public async Task ExchangedTokenChecksTheCurrentRoleAndLiveSession()
    {
        using var rsa = RSA.Create(2048);
        var config = Config(rsa);
        using var connection = new SqliteConnection("Filename=:memory:");
        await connection.OpenAsync();
        await using var db = new PlayerTrackerDbContext(
            new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(connection).Options);
        await db.Database.EnsureCreatedAsync();
        var user = new User { Username = "tester", Email = "fixture@example.test", Role = AppRoles.Admin };
        db.Users.Add(user);
        await db.SaveChangesAsync();
        var service = new AppSignInService(db, new RefreshTokenService(db, config), new TokenService(config),
            SystemClock.Instance, NullLogger<AppSignInService>.Instance);
        var verifier = new string('a', 43);
        var authorize = await service.AuthorizeAsync(user.Id,
            new AuthorizeAppRequest(Client, null, Redirect, "state", AppSignInRules.ChallengeFor(verifier), "S256"));
        Assert.Equal(AppSignInOutcome.Ok, authorize.Outcome);

        var exchange = await service.ExchangeAsync(new AppTokenRequest(authorize.Value!.Code, verifier, Redirect), null, null);
        Assert.Equal(AppSignInOutcome.Ok, exchange.Outcome);
        var exchanged = exchange.Value!;
        Assert.Equal(new AppTokenUser(user.Id, "skandia"), exchanged.User);
        var principal = Validate(exchanged.AccessToken, rsa);
        Assert.False(principal.IsInRole(AppRoles.Admin));
        Assert.False(principal.HasClaim(claim => claim.Type == JwtRegisteredClaimNames.Email || claim.Type == ClaimTypes.Email));
        var controller = Controller(db, principal);
        db.UserPlayerNames.AddRange(
            new UserPlayerName { UserId = user.Id, PlayerName = " First alias " },
            new UserPlayerName { UserId = user.Id, PlayerName = "FIRST ALIAS" },
            new UserPlayerName { UserId = user.Id, PlayerName = "Second alias" },
            new UserPlayerName { UserId = user.Id, PlayerName = "  " },
            new UserPlayerName { UserId = user.Id, PlayerName = "fixture@example.test" },
            new UserPlayerName { UserId = user.Id, PlayerName = "Other email <other@example.test>" },
            new UserPlayerName { User = new User { Email = "different@example.test" }, PlayerName = "Different player's alias" });
        await db.SaveChangesAsync();
        AssertIdentity(await ReadIdentity(controller), user.Id, "skandia", true, ["skandia"]);

        var wrongClient = new ClaimsPrincipal(new ClaimsIdentity(
            principal.Claims.Where(claim => claim.Type != TokenService.ClientClaim)
                .Append(new Claim(TokenService.ClientClaim, AppSignInRules.BfvSiteClient)), "test"));
        Assert.IsType<UnauthorizedResult>((await Controller(db, wrongClient).Verify(CancellationToken.None)).Result);

        user.Role = AppRoles.Support;
        await db.SaveChangesAsync();
        AssertIdentity(await ReadIdentity(controller), user.Id, "Player", false, ["First alias", "Second alias"]);

        db.UserPlayerNames.RemoveRange(db.UserPlayerNames.Where(link => link.UserId == user.Id));
        await db.SaveChangesAsync();
        AssertIdentity(await ReadIdentity(controller), user.Id, "Player", false, []);

        var refresh = await service.RefreshAsync(exchanged.RefreshToken, null, null);
        Assert.Equal(AppSignInOutcome.Ok, refresh.Outcome);
        Assert.Equal(new AppTokenUser(user.Id, "Player"), refresh.Value!.User);
        var refreshed = Controller(db, Validate(refresh.Value.AccessToken, rsa));
        AssertIdentity(await ReadIdentity(refreshed), user.Id, "Player", false, []);

        user.IsActive = false;
        await db.SaveChangesAsync();
        Assert.IsType<UnauthorizedResult>((await refreshed.Verify(CancellationToken.None)).Result);

        user.IsActive = true;
        await db.SaveChangesAsync();
        await service.RevokeAsync(refresh.Value.RefreshToken);
        Assert.IsType<UnauthorizedResult>((await refreshed.Verify(CancellationToken.None)).Result);
    }

    [Fact]
    public async Task ARefreshCannotRotateATokenLoadedBeforeAnotherScopeRevokedIt()
    {
        using var rsa = RSA.Create(2048);
        var config = Config(rsa);
        using var connection = new SqliteConnection("Filename=:memory:");
        await connection.OpenAsync();
        var options = new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(connection).Options;
        await using var refreshDb = new PlayerTrackerDbContext(options);
        await using var revokeDb = new PlayerTrackerDbContext(options);
        await refreshDb.Database.EnsureCreatedAsync();
        var user = new User { Email = "fixture@example.test" };
        refreshDb.Users.Add(user);
        await refreshDb.SaveChangesAsync();

        var refreshTokens = new RefreshTokenService(refreshDb, config);
        var (rawToken, current) = await refreshTokens.CreateForAppAsync(user, Client, "test", null, null);
        await Service(revokeDb, config).RevokeAsync(rawToken);

        var refresh = await Service(refreshDb, config).RefreshAsync(rawToken, null, null);
        Assert.Equal(AppSignInOutcome.Unauthorized, refresh.Outcome);
        var stored = await revokeDb.RefreshTokens.AsNoTracking().SingleAsync(t => t.FamilyId == current.FamilyId);
        Assert.NotNull(stored.RevokedAt);
    }

    [Fact]
    public async Task StartingAnotherSignInDoesNotPreventReuseRevokingTheIssuedFamily()
    {
        using var rsa = RSA.Create(2048);
        var config = Config(rsa);
        using var connection = new SqliteConnection("Filename=:memory:");
        await connection.OpenAsync();
        var options = new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(connection).Options;
        await using var db = new PlayerTrackerDbContext(options);
        await db.Database.EnsureCreatedAsync();
        var user = new User { Email = "fixture@example.test" };
        db.Users.Add(user);
        await db.SaveChangesAsync();

        var service = Service(db, config);
        var verifier = new string('a', 43);
        var request = new AuthorizeAppRequest(Client, null, Redirect, "state", AppSignInRules.ChallengeFor(verifier), "S256");
        var first = await service.AuthorizeAsync(user.Id, request);
        var tokenRequest = new AppTokenRequest(first.Value!.Code, verifier, Redirect);
        var exchange = await service.ExchangeAsync(tokenRequest, null, null);
        Assert.Equal(AppSignInOutcome.Ok, exchange.Outcome);

        await using var authorizeDb = new PlayerTrackerDbContext(options);
        Assert.Equal(AppSignInOutcome.Ok, (await Service(authorizeDb, config).AuthorizeAsync(user.Id, request)).Outcome);
        Assert.Equal(AppSignInOutcome.InvalidGrant, (await service.ExchangeAsync(tokenRequest, null, null)).Outcome);
        Assert.Equal(AppSignInOutcome.Unauthorized, (await service.RefreshAsync(exchange.Value!.RefreshToken, null, null)).Outcome);
    }

    private static AppSignInService Service(PlayerTrackerDbContext db, IConfiguration config) =>
        new(db, new RefreshTokenService(db, config), new TokenService(config), SystemClock.Instance,
            NullLogger<AppSignInService>.Instance);

    [Fact]
    public void VerifierRejectsInvalidSignatureIssuerAudienceAndExpiry()
    {
        using var rsa = RSA.Create(2048);
        using var untrustedKey = RSA.Create(2048);
        var credentials = new SigningCredentials(new RsaSecurityKey(rsa), SecurityAlgorithms.RsaSha256);
        var untrustedCredentials = new SigningCredentials(new RsaSecurityKey(untrustedKey), SecurityAlgorithms.RsaSha256);
        var now = DateTime.UtcNow;
        var handler = new JwtSecurityTokenHandler();
        string Token(string issuer, string audience, DateTime expires, SigningCredentials? signer = null) =>
            handler.WriteToken(new JwtSecurityToken(issuer, audience, [new Claim(TokenService.ClientClaim, Client)],
                now.AddMinutes(-2), expires, signer ?? credentials));

        var token = Token(Issuer, Bf42SiteAuthentication.Audience, now.AddMinutes(1));
        var segments = token.Split('.');
        var payload = Base64UrlEncoder.Decode(segments[1]).Replace(Client, "bfv-site", StringComparison.Ordinal);
        var tampered = string.Join('.', segments[0], Base64UrlEncoder.Encode(Encoding.UTF8.GetBytes(payload)), segments[2]);
        var unsigned = handler.WriteToken(new JwtSecurityToken(Issuer, Bf42SiteAuthentication.Audience,
            [new Claim(TokenService.ClientClaim, Client)], now, now.AddMinutes(1)));
        Assert.ThrowsAny<SecurityTokenException>(() => Validate(tampered, rsa));
        Assert.ThrowsAny<SecurityTokenException>(() => Validate(unsigned, rsa));
        Assert.ThrowsAny<SecurityTokenException>(() =>
            Validate(Token(Issuer, Bf42SiteAuthentication.Audience, now.AddMinutes(1), untrustedCredentials), rsa));
        Assert.Throws<SecurityTokenInvalidIssuerException>(() =>
            Validate(Token("https://other.example", Bf42SiteAuthentication.Audience, now.AddMinutes(1)), rsa));
        Assert.Throws<SecurityTokenInvalidAudienceException>(() =>
            Validate(Token(Issuer, ApiAudience, now.AddMinutes(1)), rsa));
        Assert.Throws<SecurityTokenInvalidAudienceException>(() =>
            Validate(Token(Issuer, Bf42SiteAuthentication.Audience + "/", now.AddMinutes(1)), rsa));
        Assert.Throws<SecurityTokenExpiredException>(() =>
            Validate(Token(Issuer, Bf42SiteAuthentication.Audience, now.AddSeconds(-1)), rsa));
    }

    private static IConfiguration Config(RSA rsa) => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Jwt:PrivateKey"] = rsa.ExportPkcs8PrivateKeyPem(),
            ["Jwt:Issuer"] = Issuer,
            ["Jwt:Audience"] = ApiAudience,
            ["RefreshToken:Secret"] = "test-secret-for-bf42-site",
        })
        .Build();

    private static ClaimsPrincipal Validate(string token, RSA rsa) =>
        new JwtSecurityTokenHandler { MapInboundClaims = false }.ValidateToken(token,
            Bf42SiteAuthentication.ValidationParameters(Issuer, new RsaSecurityKey(rsa)), out _);

    private static Bf42SiteIdentityController Controller(PlayerTrackerDbContext db, ClaimsPrincipal principal) => new(db)
    {
        ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext { User = principal } },
    };

    private static void AssertIdentity(Bf42SiteIdentity identity, int id, string displayName, bool isAdmin, string[] aliases)
    {
        Assert.Equal(id, identity.Id);
        Assert.Equal(displayName, identity.DisplayName);
        Assert.Equal(isAdmin, identity.IsAdmin);
        Assert.Equal(aliases, identity.Aliases);
    }

    private static async Task<Bf42SiteIdentity> ReadIdentity(Bf42SiteIdentityController controller) =>
        Assert.IsType<Bf42SiteIdentity>(Assert.IsType<OkObjectResult>((await controller.Verify(CancellationToken.None)).Result).Value);
}
