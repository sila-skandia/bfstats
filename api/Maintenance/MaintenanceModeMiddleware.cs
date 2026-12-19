using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace api.Maintenance;

public class MaintenanceModeMiddleware(RequestDelegate next, ILogger<MaintenanceModeMiddleware> logger)
{
    private static readonly HashSet<string> SafeMethods = new(StringComparer.OrdinalIgnoreCase)
    {
        HttpMethods.Get,
        HttpMethods.Head,
        HttpMethods.Options
    };

    public async Task InvokeAsync(HttpContext context, IMaintenanceModeService maintenanceService)
    {
        if (!maintenanceService.IsMaintenanceActive)
        {
            await next(context);
            return;
        }

        var path = context.Request.Path.Value ?? string.Empty;
        var method = context.Request.Method;

        // 1. Always allow GET, HEAD, OPTIONS
        if (SafeMethods.Contains(method))
        {
            await next(context);
            return;
        }

        // 2. Always allow maintenance management endpoints
        if (path.StartsWith("/stats/admin/maintenance", StringComparison.OrdinalIgnoreCase))
        {
            await next(context);
            return;
        }

        // 3. Allow endpoints explicitly marked with [AllowDuringMaintenance]
        var endpoint = context.GetEndpoint();
        if (endpoint?.Metadata.GetMetadata<AllowDuringMaintenanceAttribute>() != null)
        {
            await next(context);
            return;
        }

        // 4. Reject other mutating requests with 503 Service Unavailable
        logger.LogWarning("Blocked {Method} request to {Path} due to active maintenance mode", method, path);

        context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
        context.Response.ContentType = "application/json";
        await context.Response.WriteAsJsonAsync(new
        {
            error = "Maintenance in progress: database writes are temporarily paused.",
            maintenance = true,
            startedAt = maintenanceService.MaintenanceStartedAt
        });
    }
}
