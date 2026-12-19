using System.Text.Json;
using api.Caching;
using api.Data.Entities;
using api.PlayerTracking;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace api.Maintenance;

public interface IMaintenanceModeService
{
    bool IsMaintenanceActive { get; }
    string? MaintenanceMessage { get; }
    DateTime? MaintenanceStartedAt { get; }

    Task<MaintenanceStatusResult> StartMaintenanceAsync(string? customMessage = null, CancellationToken ct = default);
    Task<MaintenanceStatusResult> UpdateProgressAsync(string message, CancellationToken ct = default);
    Task<MaintenanceStatusResult> StopMaintenanceAsync(CancellationToken ct = default);
    MaintenanceStatusResult GetStatus();
}

public record MaintenanceStatusResult(
    bool Active,
    string? Message,
    DateTime? StartedAt,
    string? CheckpointStatus = null
);

public sealed class MaintenanceModeService(
    IServiceScopeFactory scopeFactory,
    ILogger<MaintenanceModeService> logger
) : IMaintenanceModeService, IDisposable
{
    private const string InitialDataCacheKey = "app:initial:data:v1";
    private const string SiteNoticeKey = "site_notice";
    private const string DefaultNoticeContent = "⚠️ **Weekly backup in progress.** Match stats will resume recording soon";

    private volatile bool _isMaintenanceActive;
    private string? _maintenanceMessage;
    private DateTime? _startedAt;
    private readonly SemaphoreSlim _lock = new(1, 1);

    public void Dispose()
    {
        _lock.Dispose();
    }

    public bool IsMaintenanceActive => _isMaintenanceActive;
    public string? MaintenanceMessage => _maintenanceMessage;
    public DateTime? MaintenanceStartedAt => _startedAt;

    public MaintenanceStatusResult GetStatus() =>
        new(_isMaintenanceActive, _maintenanceMessage, _startedAt);

    public async Task<MaintenanceStatusResult> StartMaintenanceAsync(string? customMessage = null, CancellationToken ct = default)
    {
        await _lock.WaitAsync(ct);
        try
        {
            var message = string.IsNullOrWhiteSpace(customMessage) ? DefaultNoticeContent : customMessage.Trim();
            _isMaintenanceActive = true;
            _maintenanceMessage = message;
            _startedAt = DateTime.UtcNow;

            logger.LogWarning("Maintenance mode ACTIVATED: {Message}", message);

            string checkpointStatus = "skipped";
            using (var scope = scopeFactory.CreateScope())
            {
                var dbContext = scope.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();

                // 1. Set site notice in AppData
                var noticePayload = JsonSerializer.Serialize(new
                {
                    id = "backup_maintenance",
                    content = message,
                    type = "warning",
                    dismissible = false
                });

                var row = await dbContext.AppData.FirstOrDefaultAsync(a => a.Id == SiteNoticeKey, ct);
                if (row != null)
                {
                    row.Value = noticePayload;
                    row.UpdatedAt = DateTime.UtcNow;
                }
                else
                {
                    dbContext.AppData.Add(new AppData
                    {
                        Id = SiteNoticeKey,
                        Value = noticePayload,
                        UpdatedAt = DateTime.UtcNow
                    });
                }
                await dbContext.SaveChangesAsync(ct);

                // 2. Invalidate cache so all users see notice immediately
                await scope.ServiceProvider.GetRequiredService<ICacheService>().RemoveAsync(InitialDataCacheKey, ct);

                // 3. Issue PRAGMA wal_checkpoint(TRUNCATE) to cleanly flush WAL into DB file
                try
                {
                    logger.LogInformation("Executing PRAGMA wal_checkpoint(TRUNCATE)...");
                    await dbContext.Database.ExecuteSqlRawAsync("PRAGMA wal_checkpoint(TRUNCATE);", ct);
                    checkpointStatus = "ok";
                    logger.LogInformation("SQLite WAL checkpoint (TRUNCATE) completed successfully");
                }
                catch (Exception ex)
                {
                    checkpointStatus = $"error: {ex.Message}";
                    logger.LogError(ex, "Failed to run PRAGMA wal_checkpoint(TRUNCATE)");
                }
            }

            return new MaintenanceStatusResult(_isMaintenanceActive, _maintenanceMessage, _startedAt, checkpointStatus);
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task<MaintenanceStatusResult> UpdateProgressAsync(string message, CancellationToken ct = default)
    {
        await _lock.WaitAsync(ct);
        try
        {
            if (!_isMaintenanceActive)
            {
                return GetStatus();
            }

            _maintenanceMessage = message;
            logger.LogInformation("Maintenance mode progress update: {Message}", message);

            using var scope = scopeFactory.CreateScope();
            var dbContext = scope.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();

            var noticePayload = JsonSerializer.Serialize(new
            {
                id = "backup_maintenance",
                content = message,
                type = "warning",
                dismissible = false
            });

            var row = await dbContext.AppData.FirstOrDefaultAsync(a => a.Id == SiteNoticeKey, ct);
            if (row != null)
            {
                row.Value = noticePayload;
                row.UpdatedAt = DateTime.UtcNow;
                await dbContext.SaveChangesAsync(ct);
            }

            await scope.ServiceProvider.GetRequiredService<ICacheService>().RemoveAsync(InitialDataCacheKey, ct);

            return GetStatus();
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task<MaintenanceStatusResult> StopMaintenanceAsync(CancellationToken ct = default)
    {
        await _lock.WaitAsync(ct);
        try
        {
            _isMaintenanceActive = false;
            _maintenanceMessage = null;
            _startedAt = null;

            logger.LogWarning("Maintenance mode DEACTIVATED");

            using (var scope = scopeFactory.CreateScope())
            {
                var dbContext = scope.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();

                var row = await dbContext.AppData.FirstOrDefaultAsync(a => a.Id == SiteNoticeKey, ct);
                if (row != null)
                {
                    dbContext.AppData.Remove(row);
                    await dbContext.SaveChangesAsync(ct);
                }

                await scope.ServiceProvider.GetRequiredService<ICacheService>().RemoveAsync(InitialDataCacheKey, ct);
            }

            return GetStatus();
        }
        finally
        {
            _lock.Release();
        }
    }
}
