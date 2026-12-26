using System.Security.Claims;
using api.GameSignIn;
using api.GameProfiles.Models;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.Sqlite;

namespace api.GameProfiles;

[ApiController]
[Route("stats/game/profile")]
[Authorize(AuthenticationSchemes = GameTokenAuthenticationHandler.SchemeName, Policy = GameTokenAuthenticationHandler.ProfilePolicy)]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class GameAccountProfileController(GameAccountProfileService profiles) : ControllerBase
{
    [HttpGet("aliases")]
    public async Task<IActionResult> Aliases([FromQuery] int page = 1, [FromQuery] int pageSize = 50, CancellationToken ct = default)
    {
        if (await CurrentUserIdAsync(ct) is not { } userId) return Unauthorized();
        if (!HasScope(GameSignInRules.ProfileScope)) return Forbid();
        if (!ValidPage(page, pageSize, 100)) return BadRequest(new { message = "page must be 1..1000 and pageSize 1..100" });
        return Ok(await profiles.AliasesAsync(userId, page, pageSize, ct));
    }

    [HttpPost("aliases")]
    [RequestSizeLimit(8192)]
    [Authorize(Policy = GameTokenAuthenticationHandler.ProfileWritePolicy)]
    public async Task<IActionResult> AddAlias([FromBody] LinkGameAliasRequest request, CancellationToken ct = default)
    {
        if (await CurrentUserIdAsync(ct) is not { } userId) return Unauthorized();
        if (!HasScope(GameSignInRules.ProfileScope) || !HasScope(GameSignInRules.ProfileWriteScope)) return Forbid();
        if (string.IsNullOrWhiteSpace(request.PlayerName) || request.PlayerName.Length > 128 || request.PlayerName.Any(char.IsControl))
            return BadRequest(new { message = "playerName must be nonblank, at most 128 characters, without control characters" });
        try
        {
            var result = await profiles.AddAliasAsync(userId, request.PlayerName, ct);
            return result.Outcome switch
            {
                GameAliasLinkOutcome.Linked when result.Alias is not null => Ok(result.Alias),
                GameAliasLinkOutcome.Unauthorized => Unauthorized(),
                GameAliasLinkOutcome.LimitReached => Conflict(new { message = "At most 100 linked aliases may be added through the game" }),
                _ => StatusCode(500, new { message = "Unexpected alias result" })
            };
        }
        catch (SqliteException ex) when (ex.SqliteErrorCode is 5 or 6)
        {
            return Conflict(new { message = "Aliases changed while saving; refresh and try again" });
        }
    }

    [HttpGet("stats")]
    public async Task<IActionResult> Stats([FromQuery] string playerName, [FromQuery] int page = 1,
        [FromQuery] int pageSize = 10, CancellationToken ct = default)
    {
        if (await CurrentUserIdAsync(ct) is not { } userId) return Unauthorized();
        if (!HasScope(GameSignInRules.ProfileScope)) return Forbid();
        if (!ValidPage(page, pageSize, 20) || string.IsNullOrEmpty(playerName))
            return BadRequest(new { message = "playerName is required; page must be 1..1000 and pageSize 1..20" });
        if (!await profiles.HasAliasAsync(userId, playerName, ct)) return NotFound(new { message = "Linked alias not found" });
        return Ok(await profiles.StatsAsync(playerName, page, pageSize, ct));
    }

    [HttpGet("rounds/{roundId}/leaderboard")]
    public async Task<IActionResult> Leaderboard(string roundId, [FromQuery] string playerName,
        [FromQuery] int page = 1, [FromQuery] int pageSize = 50, CancellationToken ct = default)
    {
        if (await CurrentUserIdAsync(ct) is not { } userId) return Unauthorized();
        if (!HasScope(GameSignInRules.ProfileScope)) return Forbid();
        if (!ValidPage(page, pageSize, 100) || string.IsNullOrEmpty(playerName) || string.IsNullOrEmpty(roundId))
            return BadRequest(new { message = "playerName and roundId are required; page must be 1..1000 and pageSize 1..100" });
        if (!await profiles.HasAliasAsync(userId, playerName, ct) || !await profiles.HasObservedRoundAsync(roundId, playerName, ct))
            return NotFound(new { message = "Round not found for linked alias" });
        return Ok(await profiles.LeaderboardAsync(roundId, page, pageSize, ct));
    }

    private static bool ValidPage(int page, int pageSize, int maxSize) => page is >= 1 and <= 1000 && pageSize >= 1 && pageSize <= maxSize;

    private bool HasScope(string scope) => User.Identities.Any(i => i.IsAuthenticated
        && i.AuthenticationType == GameTokenAuthenticationHandler.SchemeName
        && i.HasClaim(GameTokenAuthenticationHandler.ScopeClaim, scope));

    private async Task<int?> CurrentUserIdAsync(CancellationToken ct)
    {
        var identity = User.Identities.SingleOrDefault(i => i.IsAuthenticated
            && i.AuthenticationType == GameTokenAuthenticationHandler.SchemeName);
        if (identity is null || !Guid.TryParse(identity.FindFirst(GameTokenAuthenticationHandler.TokenIdClaim)?.Value, out _)
            || !int.TryParse(identity.FindFirst(ClaimTypes.NameIdentifier)?.Value, out var userId)) return null;
        return await profiles.IsActiveAccountAsync(userId, ct) ? userId : null;
    }
}
