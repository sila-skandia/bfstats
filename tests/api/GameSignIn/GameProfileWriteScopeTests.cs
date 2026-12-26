using System.Security.Claims;
using api.GameSignIn;
using Microsoft.AspNetCore.Authorization;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace api.tests.GameSignIn;

public sealed class GameProfileWriteScopeTests
{
    [Fact]
    public async Task AutomaticStatsUpload_NeedsSeparateConsent_FromManualReplaySharing()
    {
        using var services = new ServiceCollection().AddLogging()
            .AddAuthorization(GameTokenAuthenticationHandler.AddPolicies).BuildServiceProvider();
        var options = services.GetRequiredService<IOptions<AuthorizationOptions>>().Value;
        Assert.NotNull(options.GetPolicy("GameStatsUpload"));
        var authorization = services.GetRequiredService<IAuthorizationService>();
        ClaimsPrincipal Principal(string scope) => new(new ClaimsIdentity(
            [new Claim(GameTokenAuthenticationHandler.ScopeClaim, scope)], GameTokenAuthenticationHandler.SchemeName));
        Assert.False((await authorization.AuthorizeAsync(Principal("recordings:upload"), "GameStatsUpload")).Succeeded);
        Assert.True((await authorization.AuthorizeAsync(Principal("stats:upload"), "GameStatsUpload")).Succeeded);
        Assert.True(GameSignInRules.HasScope(GameSignInRules.Scopes, "stats:upload"));
    }

    [Fact]
    public async Task AliasWrites_NeedExplicitWriteConsent_NotTheOldReadScope()
    {
        using var services = new ServiceCollection().AddLogging()
            .AddAuthorization(GameTokenAuthenticationHandler.AddPolicies).BuildServiceProvider();
        var options = services.GetRequiredService<IOptions<AuthorizationOptions>>().Value;
        Assert.NotNull(options.GetPolicy("GameProfileWrite"));
        var authorization = services.GetRequiredService<IAuthorizationService>();
        ClaimsPrincipal Principal(string scopes) => new(new ClaimsIdentity(
            scopes.Split(' ').Select(scope => new Claim(GameTokenAuthenticationHandler.ScopeClaim, scope)),
            GameTokenAuthenticationHandler.SchemeName));

        Assert.False((await authorization.AuthorizeAsync(Principal("profile:read recordings:upload"), "GameProfileWrite")).Succeeded);
        Assert.True((await authorization.AuthorizeAsync(Principal("profile:read profile:write"), "GameProfileWrite")).Succeeded);
        Assert.True(GameSignInRules.HasScope(GameSignInRules.Scopes, "profile:write"));
    }
}
