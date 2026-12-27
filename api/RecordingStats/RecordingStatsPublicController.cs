using api.Recordings;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;

namespace api.RecordingStats;

[ApiController]
[Route("stats/recording-stats")]
[AllowAnonymous]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class RecordingStatsPublicController(RecordingStatsPublicReader reader) : ControllerBase
{
    [HttpGet("players/{playerName}")]
    public async Task<IActionResult> Player(CancellationToken ct)
    {
        try { return Ok(await reader.PlayerAsync(OpaqueSegment(1), ct)); }
        catch (RecordingRejectedException ex) { return StatusCode(ex.StatusCode, new { message = ex.Message }); }
    }

    [HttpGet("rounds/{roundId}/players/{playerName}")]
    public async Task<IActionResult> Round([FromQuery] int after = -1,
        [FromQuery] int take = 50, CancellationToken ct = default)
    {
        try
        {
            var hasRevision = Request.Query.TryGetValue("revision", out var revisions);
            if (hasRevision && revisions.Count != 1) throw new RecordingRejectedException("Supply one projection revision.", 400);
            var revision = hasRevision ? revisions[0] ?? "" : null;
            return await reader.RoundAsync(OpaqueSegment(3), OpaqueSegment(1), after, take, revision, ct) is { } result
                ? Ok(result) : NotFound();
        }
        catch (RecordingRejectedException ex) { return StatusCode(ex.StatusCode, new { message = ex.Message }); }
    }

    private string OpaqueSegment(int fromEnd)
    {
        // MVC converts whitespace-only strings to null and routing leaves encoded slashes undecoded.
        // Decode the original URI segment exactly once; '/' and the literal string '%2F' must stay distinct.
        var target = HttpContext.Features.Get<IHttpRequestFeature>()?.RawTarget;
        if (target is null || !target.StartsWith('/'))
            throw new RecordingRejectedException("An origin-form URI is required for opaque recording identifiers.", 400);
        var path = target.Split('?', 2)[0].TrimEnd('/');
        var segments = path.Split('/');
        if (segments.Length < fromEnd) throw new RecordingRejectedException("Missing recording identifier.", 400);
        return Uri.UnescapeDataString(segments[^fromEnd]);
    }
}
