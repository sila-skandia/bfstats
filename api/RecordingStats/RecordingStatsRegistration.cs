using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace api.RecordingStats;

public static class RecordingStatsRegistration
{
    public static IServiceCollection AddRecordingStats(this IServiceCollection services, IConfiguration configuration)
    {
        services.Configure<RecordingStatsOptions>(configuration.GetSection("RecordingStats"));
        services.Configure<RecordingStatsBackfillOptions>(configuration.GetSection("RecordingStats:Backfill"));
        services.AddSingleton<RecordingStatsStore>();
        services.AddScoped<RecordingStatsRoundMatcher>();
        services.AddScoped<RecordingStatsService>();
        services.AddScoped<RecordingStatsPublicReader>();
        services.AddSingleton<RecordingStatsBackfill>();
        services.AddHostedService(sp => sp.GetRequiredService<RecordingStatsBackfill>());
        return services;
    }
}
