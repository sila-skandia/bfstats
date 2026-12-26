using System.Security.Claims;
using System.Text.Encodings.Web;
using api.GameSignIn;
using api.GameSignIn.Models;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using NSubstitute;

namespace api.tests.GameSignIn;

/// <summary>
/// The game token's scheme and scopes (features/game-sign-in): what reads a token, which
/// policies a game principal passes, and that the site's own principal passes none of them.
/// </summary>
public sealed class GameTokenAuthenticationTests
{
    private readonly IGameSignInService games = Substitute.For<IGameSignInService>();

    private async Task<AuthenticateResult> AuthenticateAsync(string? header)
    {
        var options = Substitute.For<IOptionsMonitor<AuthenticationSchemeOptions>>();
        options.Get(Arg.Any<string>()).Returns(new AuthenticationSchemeOptions());
        var handler = new GameTokenAuthenticationHandler(options, NullLoggerFactory.Instance, UrlEncoder.Default, games);
        var context = new DefaultHttpContext();
        if (header is not null) context.Request.Headers.Authorization = header;
        await handler.InitializeAsync(
            new AuthenticationScheme(GameTokenAuthenticationHandler.SchemeName, null, typeof(GameTokenAuthenticationHandler)), context);
        return await handler.AuthenticateAsync();
    }

    private static GameToken Token(string scope = "recordings:upload profile:read") =>
        new() { Id = Guid.NewGuid(), UserId = 42, Scope = scope, Device = "pc", TokenHash = "x" };

    [Theory]
    [InlineData(null)]
    [InlineData("Basic abc")]
    [InlineData("Bearer eyJhbGciOiJSUzI1NiJ9.e30.sig")]
    public async Task AnythingButAGameToken_IsLeftToOtherSchemes(string? header)
    {
        var result = await AuthenticateAsync(header);
        Assert.True(result.None);
        await games.DidNotReceive().AuthenticateAsync(Arg.Any<string>(), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task AnUnknownToken_Fails()
    {
        games.AuthenticateAsync("bf42_nope", Arg.Any<CancellationToken>()).Returns((GameToken?)null);
        var result = await AuthenticateAsync("Bearer bf42_nope");
        Assert.False(result.Succeeded);
        Assert.DoesNotContain("bf42_nope", result.Failure!.Message);
    }

    [Fact]
    public async Task ALiveToken_IsTheAccountWithItsScopes()
    {
        var token = Token();
        games.AuthenticateAsync("bf42_live", Arg.Any<CancellationToken>()).Returns(token);

        var result = await AuthenticateAsync("Bearer bf42_live");

        Assert.True(result.Succeeded);
        var user = result.Principal!;
        Assert.Equal("42", user.FindFirstValue(ClaimTypes.NameIdentifier));
        Assert.Equal(token.Id.ToString(), user.FindFirstValue(GameTokenAuthenticationHandler.TokenIdClaim));
        Assert.Equal(["recordings:upload", "profile:read"], user.FindAll(GameTokenAuthenticationHandler.ScopeClaim).Select(c => c.Value));
        // No role: nothing an admin or a role check would let it do.
        Assert.Empty(user.FindAll(ClaimTypes.Role));
    }

    private static async Task<bool> PassesAsync(ClaimsPrincipal user, string policy)
    {
        var services = new ServiceCollection().AddLogging().AddAuthorization(GameTokenAuthenticationHandler.AddPolicies).BuildServiceProvider();
        var authorization = services.GetRequiredService<IAuthorizationService>();
        return (await authorization.AuthorizeAsync(user, policy)).Succeeded;
    }

    private static ClaimsPrincipal GamePrincipal(string scope) => new(new ClaimsIdentity(
        [
            new Claim(ClaimTypes.NameIdentifier, "42"),
            new Claim(GameTokenAuthenticationHandler.TokenIdClaim, Guid.NewGuid().ToString()),
            .. scope.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(s => new Claim(GameTokenAuthenticationHandler.ScopeClaim, s)),
        ], GameTokenAuthenticationHandler.SchemeName));

    [Fact]
    public async Task EachEndpoint_NeedsItsOwnScope()
    {
        var uploadOnly = GamePrincipal("recordings:upload");
        Assert.True(await PassesAsync(uploadOnly, GameTokenAuthenticationHandler.UploadPolicy));
        Assert.False(await PassesAsync(uploadOnly, GameTokenAuthenticationHandler.ProfilePolicy));
        Assert.True(await PassesAsync(uploadOnly, GameTokenAuthenticationHandler.AnyPolicy));

        var profileOnly = GamePrincipal("profile:read");
        Assert.False(await PassesAsync(profileOnly, GameTokenAuthenticationHandler.UploadPolicy));
        Assert.True(await PassesAsync(profileOnly, GameTokenAuthenticationHandler.ProfilePolicy));
    }

    [Fact]
    public async Task TheSitesOwnSignIn_PassesNoGamePolicy()
    {
        var site = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim(ClaimTypes.NameIdentifier, "42"), new Claim(ClaimTypes.Role, "Admin")], "Bearer"));
        Assert.False(await PassesAsync(site, GameTokenAuthenticationHandler.UploadPolicy));
        Assert.False(await PassesAsync(site, GameTokenAuthenticationHandler.ProfilePolicy));
        Assert.False(await PassesAsync(site, GameTokenAuthenticationHandler.AnyPolicy));
    }

    private GameSignInController Controller(ClaimsPrincipal user, string? origin = null, string? allowed = null)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["Cors:AllowedOrigins"] = allowed })
            .Build();
        var context = new DefaultHttpContext { User = user };
        context.Request.Host = new HostString("api.bfstats.io");
        if (origin is not null) context.Request.Headers.Origin = origin;
        return new GameSignInController(games, Substitute.For<api.Recordings.IRecordingUploadService>(), config)
        {
            ControllerContext = new ControllerContext { HttpContext = context },
        };
    }

    private static ClaimsPrincipal SiteUser(int id = 7) =>
        new(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, id.ToString())], "Bearer"));

    [Fact]
    public async Task ApprovalFromAnOldConsentPage_CannotGrantNewPermissions()
    {
        games.DecideAsync(7, "BCDF-GHJK", true, Arg.Any<CancellationToken>())
            .Returns(GameSignInResult.Ok(new GameLinkInfoResponse("BCDF-GHJK", "pc", NodaTime.Instant.MinValue)));
        var controller = Controller(SiteUser(), origin: "https://bfstats.io", allowed: "https://bfstats.io");
        var result = await controller.Approve(new GameLinkDecisionRequest("BCDF-GHJK"), CancellationToken.None);
        Assert.Equal(409, Assert.IsAssignableFrom<ObjectResult>(result).StatusCode);
        await games.DidNotReceiveWithAnyArgs().DecideAsync(default, default, default, default);
    }

    [Fact]
    public async Task Approve_FromAnotherSite_IsRefusedBeforeAnythingHappens()
    {
        var result = await Controller(SiteUser(), origin: "https://evil.example", allowed: "https://bfstats.io")
            .Approve(new GameLinkDecisionRequest("BCDF-GHJK"), CancellationToken.None);

        Assert.Equal(403, Assert.IsAssignableFrom<ObjectResult>(result).StatusCode);
        await games.DidNotReceiveWithAnyArgs().DecideAsync(default, default, default, default);
    }

    [Fact]
    public async Task Approve_FromTheSite_DecidesAsTheSignedInUser()
    {
        games.DecideAsync(7, "BCDF-GHJK", true, Arg.Any<CancellationToken>())
            .Returns(GameSignInResult.Ok(new GameLinkInfoResponse("BCDF-GHJK", "pc", NodaTime.Instant.MinValue)));

        var result = await Controller(SiteUser(), origin: "https://bfstats.io", allowed: "https://bfstats.io")
            .Approve(new GameLinkDecisionRequest("BCDF-GHJK", GameSignInRules.ConsentVersion), CancellationToken.None);

        Assert.IsType<OkObjectResult>(result);
    }

    [Fact]
    public async Task AGameToken_CannotApproveOrListConnections()
    {
        var game = GamePrincipal(GameSignInRules.Scopes);
        Assert.IsType<UnauthorizedObjectResult>(await Controller(game).Approve(new GameLinkDecisionRequest("BCDF-GHJK"), CancellationToken.None));
        Assert.IsType<UnauthorizedObjectResult>((await Controller(game).Connections(CancellationToken.None)).Result);
    }

    [Theory]
    [InlineData("authorization_pending")]
    [InlineData("slow_down")]
    [InlineData("expired_token")]
    public async Task Token_AnswersRfc8628ErrorsAs400AndIsNeverCached(string error)
    {
        games.PollAsync("dc", Arg.Any<CancellationToken>()).Returns(GameSignInResult.Fail<GameLinkTokenResponse>(400, error, "why"));
        var controller = Controller(new ClaimsPrincipal(new ClaimsIdentity()));

        var result = await controller.Token(new GameLinkTokenRequest("dc"), CancellationToken.None);

        Assert.Equal(400, Assert.IsAssignableFrom<ObjectResult>(result).StatusCode);
        Assert.Equal("no-store", controller.Response.Headers.CacheControl.ToString());
    }
}
