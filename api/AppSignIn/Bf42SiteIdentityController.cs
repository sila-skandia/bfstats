using api.AppSignIn.Models;
using api.Auth;
using api.PlayerTracking;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Cors;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace api.AppSignIn;

[ApiController]
[Route("stats/auth/app/bf42-site/identity")]
[Authorize(AuthenticationSchemes = Bf42SiteAuthentication.Scheme)]
[DisableCors]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class Bf42SiteIdentityController(PlayerTrackerDbContext db) : ControllerBase
{
    [HttpPost]
    public async Task<ActionResult<Bf42SiteIdentity>> Verify(CancellationToken cancellationToken)
    {
        if (!User.FindAll(TokenService.ClientClaim).Select(claim => claim.Value).SequenceEqual([AppSignInRules.Bf42SiteClient], StringComparer.Ordinal)
            || !int.TryParse(User.FindFirst("sub")?.Value, out var userId)
            || !Guid.TryParseExact(User.FindFirst(Bf42SiteAuthentication.FamilyClaim)?.Value, "D", out var familyId))
            return Unauthorized();

        var now = DateTime.UtcNow;
        var user = await db.Users.AsNoTracking()
            .FirstOrDefaultAsync(user => user.Id == userId && user.IsActive
                && db.RefreshTokens.Any(token => token.UserId == userId && token.FamilyId == familyId
                    && token.Client == AppSignInRules.Bf42SiteClient && token.RevokedAt == null
                    && token.ExpiresAt > now), cancellationToken);
        if (user is null || AccountService.IsTombstoned(user)) return Unauthorized();

        var isAdmin = AppSignInService.IsBf42SiteAdmin(user);
        var displayName = AppSignInService.Bf42SiteDisplayName(isAdmin);
        string[] aliases = isAdmin ? [displayName] : await LinkedAliasesAsync(userId, cancellationToken);
        return Ok(new Bf42SiteIdentity(user.Id, displayName, isAdmin, aliases));
    }

    private async Task<string[]> LinkedAliasesAsync(int userId, CancellationToken cancellationToken)
    {
        var names = await db.UserPlayerNames.AsNoTracking()
            .Where(link => link.UserId == userId)
            .OrderBy(link => link.Id)
            .Select(link => link.PlayerName)
            .ToListAsync(cancellationToken);

        // These dashboard links are user-entered and may contain private email addresses.
        return names.Select(name => name.Trim())
            .Where(name => name.Length > 0 && !name.Contains('@'))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToArray();
    }
}
