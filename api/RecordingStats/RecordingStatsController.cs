using System.Security.Claims;
using api.GameSignIn;
using api.Recordings;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace api.RecordingStats;

[ApiController]
[Route("stats/game/recording-stats")]
[Authorize(AuthenticationSchemes = GameTokenAuthenticationHandler.SchemeName, Policy = GameTokenAuthenticationHandler.StatsUploadPolicy)]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class RecordingStatsController(RecordingStatsService service, RecordingStatsStore store) : ControllerBase
{
    [HttpPost]
    [RequestSizeLimit(64L * 1024 * 1024 + 16 * 1024)]
    [DisableFormValueModelBinding]
    [EnableRateLimiting(RecordingsController.UploadLimit)]
    public async Task<IActionResult> Upload(CancellationToken ct)
    {
        if (UserId() is not { } user) return Unauthorized();
        try { return Ok(await service.UploadAsync(Request.ContentType, Request.Body, Request.ContentLength, user, ct)); }
        catch (RecordingRejectedException ex) { return StatusCode(ex.StatusCode, new { message = ex.Message }); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return StatusCode(408, new { message = "Recording stats processing timed out." }); }
    }

    [HttpGet]
    public async Task<IActionResult> List([FromQuery] int take = 20, CancellationToken ct = default)
    {
        if (UserId() is not { } user) return Unauthorized();
        if (!store.Enabled) return StatusCode(503);
        try { return Ok(await store.ListAsync(user, take, ct)); }
        catch (RecordingRejectedException ex) { return StatusCode(ex.StatusCode, new { message = ex.Message }); }
    }

    [HttpGet("{id:guid}")]
    public async Task<IActionResult> Get(Guid id, CancellationToken ct)
    {
        if (UserId() is not { } user) return Unauthorized();
        if (!store.Enabled) return StatusCode(503);
        try { return await store.GetAsync(id.ToString("N"), user, ct) is { } receipt ? Ok(receipt) : NotFound(); }
        catch (RecordingRejectedException ex) { return StatusCode(ex.StatusCode, new { message = ex.Message }); }
    }

    [HttpGet("{id:guid}/observations")]
    public async Task<IActionResult> Observations(Guid id, [FromQuery] int after = -1, [FromQuery] int take = 200, CancellationToken ct = default)
    {
        if (UserId() is not { } user) return Unauthorized();
        if (!store.Enabled) return StatusCode(503);
        try
        {
            var key = id.ToString("N");
            if (await store.GetAsync(key, user, ct) is null) return NotFound();
            return Ok(await store.ObservationsAsync(key, user, after, take, ct));
        }
        catch (RecordingRejectedException ex) { return StatusCode(ex.StatusCode, new { message = ex.Message }); }
    }

    private int? UserId() => User.Identity?.AuthenticationType == GameTokenAuthenticationHandler.SchemeName
        && int.TryParse(User.FindFirstValue(ClaimTypes.NameIdentifier), out var id) && id > 0 ? id : null;
}
