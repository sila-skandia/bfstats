using System.Security.Claims;
using api.Auth;
using api.GameSignIn.Models;
using api.Recordings;
using api.Recordings.Models;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Configuration;

namespace api.GameSignIn;

/// <summary>
/// "Sign in with bfstats.io" from BF1942 Remastered (features/game-sign-in, "API contract"):
/// the device-code flow (RFC 8628), the site's approve and Connected games, and the few
/// endpoints a game token opens. The game sends no cookies.
/// </summary>
[ApiController]
[Route("stats/game")]
public class GameSignInController(
    IGameSignInService games,
    IRecordingUploadService uploads,
    IConfiguration configuration) : ControllerBase
{
    /// <summary>Starting a link, per address.</summary>
    public const string StartLimit = "game-link-start";

    /// <summary>The game's polls, per address (the per-code interval is the service's slow_down).</summary>
    public const string PollLimit = "game-link-poll";

    /// <summary>The site's reads and decisions on a code, per account.</summary>
    public const string DecideLimit = "game-link-decide";

    /// <summary>The whole upload body, as the feed's own upload allows.</summary>
    private const long UploadLimitBytes = 120L * 1024 * 1024;

    // ---- The game, no token yet -------------------------------------------------------------

    [HttpPost("link")]
    [EnableRateLimiting(StartLimit)]
    public async Task<IActionResult> Start([FromBody] GameLinkStartRequest request, CancellationToken ct) =>
        Answer(await games.StartAsync(request.Device, ct));

    [HttpPost("link/token")]
    [EnableRateLimiting(PollLimit)]
    public async Task<IActionResult> Token([FromBody] GameLinkTokenRequest request, CancellationToken ct)
    {
        var result = await games.PollAsync(request.DeviceCode, ct);
        // RFC 6749 5.1: a token answer is never cached.
        Response.Headers.CacheControl = "no-store";
        return Answer(result);
    }

    // ---- The site's /link page, signed in with the site's own Bearer --------------------------

    [HttpGet("link/{userCode}")]
    [Authorize]
    [EnableRateLimiting(DecideLimit)]
    public async Task<IActionResult> Info(string userCode, CancellationToken ct) =>
        Answer(await games.InfoAsync(userCode, ct));

    [HttpPost("link/approve")]
    [Authorize]
    [EnableRateLimiting(DecideLimit)]
    public Task<IActionResult> Approve([FromBody] GameLinkDecisionRequest request, CancellationToken ct) => Decide(request, true, ct);

    [HttpPost("link/deny")]
    [Authorize]
    [EnableRateLimiting(DecideLimit)]
    public Task<IActionResult> Deny([FromBody] GameLinkDecisionRequest request, CancellationToken ct) => Decide(request, false, ct);

    [HttpGet("connections")]
    [Authorize]
    public async Task<ActionResult<IReadOnlyList<ConnectedGameResponse>>> Connections(CancellationToken ct)
    {
        if (SiteUserId() is not { } userId) return Unauthorized(new { message = "Not signed in" });
        return Ok(await games.ListAsync(userId, ct));
    }

    [HttpDelete("connections/{id:guid}")]
    [Authorize]
    public async Task<IActionResult> Disconnect(Guid id, CancellationToken ct)
    {
        if (SiteUserId() is not { } userId) return Unauthorized(new { message = "Not signed in" });
        return await games.RevokeAsync(userId, id, ct) ? NoContent() : NotFound(new { message = "No such connected game" });
    }

    // ---- The game, with its token ------------------------------------------------------------

    [HttpGet("me")]
    [Authorize(AuthenticationSchemes = GameTokenAuthenticationHandler.SchemeName, Policy = GameTokenAuthenticationHandler.ProfilePolicy)]
    public async Task<ActionResult<GameAccountResponse>> Me(CancellationToken ct)
    {
        if (GameUserId() is not { } userId) return Unauthorized();
        Response.Headers.CacheControl = "no-store";
        var scope = string.Join(' ', User.FindAll(GameTokenAuthenticationHandler.ScopeClaim).Select(c => c.Value));
        return await games.AccountAsync(userId, ct) is { } account ? Ok(account with { Scope = scope }) : Unauthorized();
    }

    /// <summary>The feed's upload (<see cref="RecordingsController.Upload"/>), as the token's account.</summary>
    [HttpPost("recordings")]
    [Authorize(AuthenticationSchemes = GameTokenAuthenticationHandler.SchemeName, Policy = GameTokenAuthenticationHandler.UploadPolicy)]
    [RequestSizeLimit(UploadLimitBytes)]
    [DisableFormValueModelBinding]
    [EnableRateLimiting(RecordingsController.UploadLimit)]
    public async Task<ActionResult<RecordingDetailDto>> Upload(CancellationToken ct)
    {
        if (GameUserId() is not { } userId) return Unauthorized();
        try
        {
            var detail = await uploads.UploadAsync(Request.ContentType, Request.Body, Request.ContentLength, new RecordingActor(userId, false), ct);
            ReplayUsage.Record(HttpContext, ReplayUsage.Upload, detail.Slug);
            return Created($"/stats/recordings/{detail.Slug}", detail);
        }
        catch (RecordingRejectedException ex)
        {
            return StatusCode(ex.StatusCode, new { message = ex.Message, existingSlug = ex.ExistingSlug });
        }
    }

    [HttpPost("sign-out")]
    [Authorize(AuthenticationSchemes = GameTokenAuthenticationHandler.SchemeName, Policy = GameTokenAuthenticationHandler.AnyPolicy)]
    public async Task<IActionResult> SignOutGame(CancellationToken ct)
    {
        if (!Guid.TryParse(User.FindFirstValue(GameTokenAuthenticationHandler.TokenIdClaim), out var tokenId)) return Unauthorized();
        await games.SignOutAsync(tokenId, ct);
        return NoContent();
    }

    private async Task<IActionResult> Decide(GameLinkDecisionRequest request, bool approve, CancellationToken ct)
    {
        // The site's CSRF rule for state-changing account calls (AuthController): the request
        // comes from the site's own pages. The Bearer header already keeps a cross-site form out.
        if (!CorsOriginMatcher.IsAllowed(configuration["Cors:AllowedOrigins"],
                Request.Headers.Origin.FirstOrDefault(), Request.Headers.Referer.FirstOrDefault(), Request.Host.Host))
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "csrf", message = "Approve from bfstats.io itself" });
        if (SiteUserId() is not { } userId) return Unauthorized(new { message = "Not signed in" });
        if (approve && request.ConsentVersion != GameSignInRules.ConsentVersion)
            return Conflict(new { error = "consent_changed", message = "Reload this page to review the game's current permissions before connecting." });
        return Answer(await games.DecideAsync(userId, request.UserCode, approve, ct));
    }

    private IActionResult Answer<T>(GameSignInResult<T> result) =>
        result.Ok ? Ok(result.Value) : StatusCode(result.Status, new { error = result.Error, message = result.Message });

    /// <summary>The site's signed-in user (the JWT): a game token never gets here, it is not the default scheme.</summary>
    private int? SiteUserId()
    {
        if (User.Identity?.AuthenticationType == GameTokenAuthenticationHandler.SchemeName) return null;
        var id = User.FindFirstValue(ClaimTypes.NameIdentifier) ?? User.FindFirstValue("sub");
        return int.TryParse(id, out var userId) ? userId : null;
    }

    private int? GameUserId()
    {
        if (User.Identity?.AuthenticationType != GameTokenAuthenticationHandler.SchemeName) return null;
        return int.TryParse(User.FindFirstValue(ClaimTypes.NameIdentifier), out var userId) ? userId : null;
    }
}
