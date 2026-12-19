using api.PlayerTracking;
using api.Telemetry;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using System.Diagnostics;
using Microsoft.Extensions.Logging;
using Serilog.Context;

namespace api.StatsCollectors;

public class RankingCalculationService(IServiceProvider services, ILogger<RankingCalculationService> logger) : BackgroundService
{
    internal TimeSpan StartupDelay { get; init; } = TimeSpan.FromMinutes(3);
    internal TimeSpan CycleInterval { get; init; } = TimeSpan.FromHours(1);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Clear any inherited activity context from hosting startup to prevent
        // background job traces from being correlated with unrelated HTTP requests.
        Activity.Current = null;

        logger.LogInformation("RankingCalculationService started, waiting {Delay} before first run", StartupDelay);

        try
        {
            // Delay startup to avoid blocking Kestrel initialization
            await Task.Delay(StartupDelay, stoppingToken);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            logger.LogInformation("RankingCalculationService stopped");
            return;
        }

        while (!stoppingToken.IsCancellationRequested)
        {
            var maintenanceService = services.GetService<api.Maintenance.IMaintenanceModeService>();
            if (maintenanceService?.IsMaintenanceActive == true)
            {
                logger.LogInformation("Maintenance mode active — skipping ranking calculation cycle");
                await Task.Delay(TimeSpan.FromSeconds(30), stoppingToken);
                continue;
            }

            // Use explicit default parentContext to create a root activity with a fresh traceId.
            // Without this, StartActivity() inherits Activity.Current from the hosting context,
            // causing all background cycles to share a traceId with unrelated HTTP requests.
            using var activity = ActivitySources.RankingCalculation.StartActivity(
                "RankingCalculation.Cycle",
                ActivityKind.Internal,
                parentContext: default);
            activity?.SetTag("bulk_operation", "true");
            activity?.SetTag("RankingCalculation.Cycle", "true"); // Explicit tag for filtering in Program.cs

            var cycleStopwatch = Stopwatch.StartNew();
            try
            {
                using (BulkOperationContext.Begin())
                using (LogContext.PushProperty("bulk_operation", true))
                using (var scope = services.CreateScope())
                {
                    var dbContext = scope.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();
                    var recalculationService = scope.ServiceProvider.GetRequiredService<IServerPlayerRankingsRecalculationService>();

                    await CalculateRankingsForAllServers(dbContext, recalculationService, stoppingToken);

                    cycleStopwatch.Stop();
                    activity?.SetTag("cycle_duration_ms", cycleStopwatch.ElapsedMilliseconds);
                }
            }
            catch (Exception ex) when (SqliteBusy.IsBusy(ex))
            {
                cycleStopwatch.Stop();
                activity?.SetTag("cycle_duration_ms", cycleStopwatch.ElapsedMilliseconds);
                activity?.SetTag("error", ex.Message);
                logger.LogWarning("Ranking calculation listing skipped due to database lock ({SqliteError})",
                    SqliteBusy.Describe(ex));
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                cycleStopwatch.Stop();
                activity?.SetTag("cycle_duration_ms", cycleStopwatch.ElapsedMilliseconds);
                break;
            }
            catch (Exception ex)
            {
                cycleStopwatch.Stop();
                activity?.SetTag("cycle_duration_ms", cycleStopwatch.ElapsedMilliseconds);
                activity?.SetTag("error", ex.Message);
                activity?.SetStatus(ActivityStatusCode.Error, $"Ranking calculation failed: {ex.Message}");
                logger.LogError(ex, "Error calculating rankings");
            }

            try
            {
                await Task.Delay(CycleInterval, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
        }

        logger.LogInformation("RankingCalculationService stopped");
    }

    private async Task CalculateRankingsForAllServers(
        PlayerTrackerDbContext dbContext,
        IServerPlayerRankingsRecalculationService recalculationService,
        CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        var currentYear = now.Year;
        var currentMonth = now.Month;

        var servers = await dbContext.Servers.Select(s => s.Guid).ToListAsync(ct);

        var totalRankingsInserted = 0;
        var serversProcessed = 0;
        var serversWithData = 0;
        var serversWithErrors = 0;

        foreach (var serverGuid in servers)
        {
            try
            {
                var count = await recalculationService.RecalculateForServerAndPeriodAsync(serverGuid, currentYear, currentMonth, ct);
                totalRankingsInserted += count;
                serversProcessed++;
                if (count > 0) serversWithData++;
            }
            catch (Exception ex) when (SqliteBusy.IsBusy(ex))
            {
                serversWithErrors++;
                logger.LogWarning(
                    "Skipping ranking recalc for server {ServerGuid} due to database lock ({SqliteError})",
                    serverGuid, SqliteBusy.Describe(ex));
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                serversWithErrors++;
                logger.LogError(ex, "Error calculating rankings for server {ServerGuid}", serverGuid);
            }

            await Task.Delay(50, ct);
        }

        logger.LogInformation(
            "Ranking calculation: {TotalRankings} rankings across {ServersWithData}/{TotalServers} servers for {Year}-{Month:00}",
            totalRankingsInserted, serversWithData, servers.Count, currentYear, currentMonth);
    }
}
