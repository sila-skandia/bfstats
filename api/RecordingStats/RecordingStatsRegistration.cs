using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace api.RecordingStats;

public static class RecordingStatsRegistration
{
    public static IServiceCollection AddRecordingStats(this IServiceCollection services, IConfiguration configuration)
    {
        services.Configure<RecordingStatsOptions>(configuration.GetSection("RecordingStats"));
        services.AddSingleton<RecordingStatsStore>();
        services.AddScoped<RecordingStatsRoundMatcher>();
        services.AddScoped<RecordingStatsService>();
        services.AddScoped<RecordingStatsPublicReader>();
        return services;
    }
}
