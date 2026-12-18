using System.Security.Claims;
using api.AppSignIn;
using api.AppSignIn.Models;
using api.Auth;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using NSubstitute;

namespace api.tests.AppSignIn;

public sealed class AppSignInControllerTests
{
    private const int UserId = 7;
    private readonly IAppSignInService service = Substitute.For<IAppSignInService>();

    private AppSignInController Controller(int? userId = UserId) => new(service)
    {
        ControllerContext = new ControllerContext
        {
            HttpContext = new DefaultHttpContext
            {
                User = new ClaimsPrincipal(new ClaimsIdentity(
                    userId is { } id ? [new Claim(ClaimTypes.NameIdentifier, id.ToString())] : [], "test")),
            },
        },
    };

    private static readonly AuthorizeAppRequest Body = new("bfstats-relay", "pc", "http://127.0.0.1:5000/callback", "s", "c", "S256");

    [Fact]
    public async Task Authorize_AnswersTheCode()
    {
        var answer = new AuthorizeAppResponse("code", "http://127.0.0.1:5000/callback");
        service.AuthorizeAsync(UserId, Body, Arg.Any<CancellationToken>()).Returns(AppSignInResult.Ok(answer));

        var result = await Controller().Authorize(Body, CancellationToken.None);

        Assert.Same(answer, Assert.IsType<OkObjectResult>(result).Value);
    }

    [Theory]
    [InlineData(AppSignInRules.BfvSiteClient, AppSignInRules.Bf42SiteClient)]
    [InlineData(AppSignInRules.BfvSiteClient, AppSignInRules.ShortsClient)]
    [InlineData(AppSignInRules.ShortsClient, AppSignInRules.Bf42SiteClient)]
    [InlineData(AppSignInRules.RelayClient, AppSignInRules.Bf42SiteClient)]
    public async Task AppTokensCannotAuthorizeAnotherApp(string sourceClient, string targetClient)
    {
        var controller = Controller();
        Assert.IsType<ClaimsIdentity>(controller.User.Identity).AddClaim(new Claim(TokenService.ClientClaim, sourceClient));

        Assert.IsType<ForbidResult>(await controller.Authorize(Body with { Client = targetClient }, CancellationToken.None));
        await service.DidNotReceiveWithAnyArgs().AuthorizeAsync(default, default!);
    }

    [Theory]
    [InlineData(AppSignInOutcome.InvalidRequest, 400)]
    [InlineData(AppSignInOutcome.InvalidGrant, 400)]
    [InlineData(AppSignInOutcome.Unauthorized, 401)]
    public async Task Token_MapsRefusals(AppSignInOutcome outcome, int status)
    {
        var request = new AppTokenRequest("c", "v", "r");
        service.ExchangeAsync(request, Arg.Any<string?>(), Arg.Any<string?>(), Arg.Any<CancellationToken>())
            .Returns(AppSignInResult.Fail<AppTokenResponse>(outcome, "invalid_grant", "why"));

        var result = await Controller(userId: null).Token(request, CancellationToken.None);

        Assert.Equal(status, Assert.IsAssignableFrom<ObjectResult>(result).StatusCode);
    }

    [Fact]
    public async Task Revoke_IsAlwaysNoContent()
    {
        Assert.IsType<NoContentResult>(await Controller(userId: null).Revoke(new AppRefreshRequest("x"), CancellationToken.None));
        await service.Received(1).RevokeAsync("x", Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task DeleteSession_IsNotFound_WhenItIsNotTheirs()
    {
        var id = Guid.NewGuid();
        service.RevokeSessionAsync(UserId, id, Arg.Any<CancellationToken>()).Returns(false);

        Assert.IsType<NotFoundObjectResult>(await Controller().DeleteSession(id, CancellationToken.None));
    }

    [Fact]
    public async Task WithoutAUserId_TheSignedInRoutesAreUnauthorized()
    {
        Assert.IsType<UnauthorizedObjectResult>(await Controller(userId: null).Authorize(Body, CancellationToken.None));
        Assert.IsType<UnauthorizedObjectResult>((await Controller(userId: null).Sessions(CancellationToken.None)).Result);
        await service.DidNotReceiveWithAnyArgs().AuthorizeAsync(default, default!);
    }
}
