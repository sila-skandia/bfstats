using System.Security.Claims;
using System.Text.Json;
using api.GameSignIn;
using api.GameSignIn.Models;
using api.Recordings;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using NSubstitute;

namespace api.tests.GameSignIn;

public sealed class GameScopeCapabilitiesTests
{
    [Theory]
    [InlineData("profile:read recordings:upload")]
    [InlineData("profile:read profile:write stats:upload")]
    public async Task Me_ReportsOnlyScopesGrantedToThisToken(string scope)
    {
        var games = Substitute.For<IGameSignInService>();
        games.AccountAsync(42, Arg.Any<CancellationToken>()).Returns(new GameAccountResponse(42, "skandia"));
        var principal = new ClaimsPrincipal(new ClaimsIdentity(
            new[] { new Claim(ClaimTypes.NameIdentifier, "42") }
                .Concat(scope.Split(' ').Select(s => new Claim(GameTokenAuthenticationHandler.ScopeClaim, s))),
            GameTokenAuthenticationHandler.SchemeName));
        var controller = new GameSignInController(games, Substitute.For<IRecordingUploadService>(), new ConfigurationBuilder().Build())
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext { User = principal } },
        };
        var result = Assert.IsType<OkObjectResult>((await controller.Me(CancellationToken.None)).Result);
        var json = JsonSerializer.SerializeToElement(result.Value, JsonSerializerOptions.Web);
        Assert.True(json.TryGetProperty("scope", out var granted));
        Assert.Equal(scope, granted.GetString());
        Assert.Equal("no-store", controller.Response.Headers.CacheControl.ToString());
    }
}
