using System.Security.Claims;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authorization;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace api.GameSignIn;

/// <summary>
/// Reads a game token (<c>Authorization: Bearer bf42_...</c>, features/game-sign-in). It is not
/// the default scheme, so only an endpoint that names it (<see cref="GameSignInController"/>'s
/// game routes) ever accepts one; everywhere else a game token is not a JWT and is refused.
/// Each scope is a claim, checked by the <see cref="UploadPolicy"/> and <see cref="ProfilePolicy"/>.
/// </summary>
public sealed class GameTokenAuthenticationHandler(
    IOptionsMonitor<AuthenticationSchemeOptions> options,
    ILoggerFactory logger,
    UrlEncoder encoder,
    IGameSignInService games) : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    public const string SchemeName = "GameToken";
    public const string ScopeClaim = "scope";
    public const string TokenIdClaim = "game_token";

    public const string UploadPolicy = "GameUpload";
    public const string ProfilePolicy = "GameProfile";
    public const string ProfileWritePolicy = "GameProfileWrite";
    public const string StatsUploadPolicy = "GameStatsUpload";
    public const string AnyPolicy = "GameAny";

    /// <summary>The scope policies: each accepts this scheme's principal only, with the one claim it needs.</summary>
    public static void AddPolicies(AuthorizationOptions options)
    {
        options.AddPolicy(UploadPolicy, policy => policy.AddAuthenticationSchemes(SchemeName).RequireClaim(ScopeClaim, GameSignInRules.UploadScope));
        options.AddPolicy(ProfilePolicy, policy => policy.AddAuthenticationSchemes(SchemeName).RequireClaim(ScopeClaim, GameSignInRules.ProfileScope));
        options.AddPolicy(ProfileWritePolicy, policy => policy.AddAuthenticationSchemes(SchemeName).RequireClaim(ScopeClaim, GameSignInRules.ProfileWriteScope));
        options.AddPolicy(StatsUploadPolicy, policy => policy.AddAuthenticationSchemes(SchemeName).RequireClaim(ScopeClaim, GameSignInRules.StatsUploadScope));
        options.AddPolicy(AnyPolicy, policy => policy.AddAuthenticationSchemes(SchemeName).RequireClaim(TokenIdClaim));
    }

    protected override async Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        var header = Request.Headers.Authorization.ToString();
        if (!header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)) return AuthenticateResult.NoResult();
        var raw = header["Bearer ".Length..].Trim();
        if (!raw.StartsWith(GameSignInRules.TokenPrefix, StringComparison.Ordinal)) return AuthenticateResult.NoResult();

        // The token never reaches a log: a refusal says only that it was refused.
        var token = await games.AuthenticateAsync(raw, Context.RequestAborted);
        if (token is null) return AuthenticateResult.Fail("Unknown or revoked game token");

        var claims = new List<Claim>
        {
            new(ClaimTypes.NameIdentifier, token.UserId.ToString()),
            new("sub", token.UserId.ToString()),
            new(TokenIdClaim, token.Id.ToString()),
        };
        claims.AddRange(token.Scope.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(s => new Claim(ScopeClaim, s)));
        var identity = new ClaimsIdentity(claims, SchemeName);
        return AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(identity), SchemeName));
    }
}
