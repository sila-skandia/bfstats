using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ModelBinding;

namespace api.RecordingStats;

[ApiController]
[Route("stats/admin/jobs/recording-stats-backfill")]
[Authorize(Policy = "Admin")]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class RecordingStatsBackfillController(RecordingStatsBackfill worker) : ControllerBase
{
    [HttpGet]
    public IActionResult Get() => Ok(worker.Status);

    [HttpPost]
    [RequestSizeLimit(1024)]
    public IActionResult Start([FromQuery] int afterId = 0,
        [FromBody(EmptyBodyBehavior = EmptyBodyBehavior.Allow)] RecordingStatsBackfillRequest? request = null)
    {
        if (afterId < 0) return BadRequest(new { message = "Invalid recording cursor." });
        if (!worker.Available) return StatusCode(503, new { message = "Recording stats backfill is unavailable." });
        return worker.TryStart(afterId, request?.Replace ?? false) ? Accepted(worker.Status) : Conflict(worker.Status);
    }

    [HttpDelete]
    public IActionResult Cancel()
    {
        worker.Cancel();
        return Accepted(worker.Status);
    }
}

public sealed record RecordingStatsBackfillRequest(bool Replace = false);
