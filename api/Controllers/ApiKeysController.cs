using System.Security.Claims;
using api.Auth;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace api.Controllers;

public record CreateApiKeyRequest(string Name, int? ExpiresInDays);

[ApiController]
[Route("stats/auth/api-keys")]
[Authorize]
public class ApiKeysController(IApiKeyService apiKeyService) : ControllerBase
{
    private int GetCurrentUserId()
    {
        var idClaim = User.FindFirst(ClaimTypes.NameIdentifier)?.Value;
        return int.TryParse(idClaim, out var id) ? id : throw new UnauthorizedAccessException("User ID claim missing or invalid");
    }

    /// <summary>
    /// List all active API keys created by the current user.
    /// </summary>
    [HttpGet]
    public async Task<ActionResult<List<ApiKeyDto>>> ListKeys(CancellationToken ct)
    {
        var userId = GetCurrentUserId();
        var keys = await apiKeyService.ListAsync(userId, ct);
        return Ok(keys);
    }

    /// <summary>
    /// Create a new personal API key for the current user.
    /// Supports optional expiry (in days) or null for no expiry.
    /// </summary>
    [HttpPost]
    public async Task<ActionResult<CreatedApiKeyDto>> CreateKey(
        [FromBody] CreateApiKeyRequest request,
        CancellationToken ct)
    {
        var userId = GetCurrentUserId();
        DateTime? expiresAt = null;
        if (request.ExpiresInDays.HasValue && request.ExpiresInDays.Value > 0)
        {
            expiresAt = DateTime.UtcNow.AddDays(request.ExpiresInDays.Value);
        }

        var result = await apiKeyService.CreateAsync(userId, request.Name, expiresAt, ct);
        return Ok(result);
    }

    /// <summary>
    /// Revoke an API key.
    /// </summary>
    [HttpDelete("{id:guid}")]
    public async Task<IActionResult> RevokeKey(Guid id, CancellationToken ct)
    {
        var userId = GetCurrentUserId();
        var revoked = await apiKeyService.RevokeAsync(userId, id, ct);
        if (!revoked)
        {
            return NotFound(new { error = "API key not found or already revoked" });
        }
        return NoContent();
    }
}
