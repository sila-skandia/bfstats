using api.Auth;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace api.Maintenance;

public record StartMaintenanceRequest(string? Message);
public record ProgressMaintenanceRequest(string Message);

[ApiController]
[Route("stats/admin/maintenance")]
[Authorize(AuthenticationSchemes = $"{JwtBearerDefaults.AuthenticationScheme},{UserApiKeyAuthHandler.SchemeName},{MaintenanceAdminAuthHandler.SchemeName}", Policy = "Admin")]
public class AdminMaintenanceController(
    IMaintenanceModeService maintenanceService,
    ILogger<AdminMaintenanceController> logger
) : ControllerBase
{
    /// <summary>
    /// Check the current maintenance mode status.
    /// </summary>
    [HttpGet("status")]
    public ActionResult<MaintenanceStatusResult> GetStatus()
    {
        return Ok(maintenanceService.GetStatus());
    }

    /// <summary>
    /// Start maintenance mode. Pauses background collectors, checkpoints WAL, sets site notice.
    /// Safe to call multiple times (idempotent).
    /// </summary>
    [HttpPost("start")]
    public async Task<ActionResult<MaintenanceStatusResult>> StartMaintenance(
        [FromBody] StartMaintenanceRequest? request,
        CancellationToken ct)
    {
        logger.LogInformation("Admin requested StartMaintenance. Message: {Message}", request?.Message);
        var result = await maintenanceService.StartMaintenanceAsync(request?.Message, ct);
        return Ok(result);
    }

    /// <summary>
    /// Update the site notice message/progress while maintenance is active.
    /// </summary>
    [HttpPost("progress")]
    public async Task<ActionResult<MaintenanceStatusResult>> UpdateProgress(
        [FromBody] ProgressMaintenanceRequest request,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(request?.Message))
        {
            return BadRequest(new { error = "Message is required" });
        }

        var result = await maintenanceService.UpdateProgressAsync(request.Message, ct);
        return Ok(result);
    }

    /// <summary>
    /// Stop/cancel maintenance mode. Resumes background collectors, removes site notice.
    /// Safe to call multiple times (idempotent) or to cancel an ongoing backup.
    /// </summary>
    [HttpPost("stop")]
    public async Task<ActionResult<MaintenanceStatusResult>> StopMaintenance(CancellationToken ct)
    {
        logger.LogInformation("Admin requested StopMaintenance / Cancel");
        var result = await maintenanceService.StopMaintenanceAsync(ct);
        return Ok(result);
    }
}
