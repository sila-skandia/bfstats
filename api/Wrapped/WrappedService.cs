using api.Data.Entities;
using api.PlayerTracking;
using api.Wrapped.Models;
using api.Utils;
using api.PlayerRelationships;
using api.Telemetry;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using NodaTime;
using NodaTime.Serialization.SystemTextJson;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;

using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace api.Wrapped;

public class WrappedService(
    PlayerTrackerDbContext dbContext,
    IConfiguration configuration,
    IServiceProvider serviceProvider,
    ILogger<WrappedService> logger) : IWrappedService
{
    private readonly IPlayerRelationshipService? _relationshipService =
        (IPlayerRelationshipService?)serviceProvider.GetService(typeof(IPlayerRelationshipService));

    private readonly IWrappedPopulationStatsProvider? _populationStatsProvider =
        (IWrappedPopulationStatsProvider?)serviceProvider.GetService(typeof(IWrappedPopulationStatsProvider));

    /// <summary>
    /// Fallback snapshot for when no provider is registered (unit tests). Scoped to this service
    /// instance so a crunch loop still builds it once rather than once per player.
    /// </summary>
    private readonly Dictionary<int, WrappedPopulationStats> _localPopulationStats = new();

    /// <summary>
    /// Single-slot memos for the sections that produce the same answer regardless of which
    /// server is being calculated. The crunch calls this service twice per player — once for
    /// their server, once for global — back to back, so one slot always hits and nothing
    /// accumulates. Squad is already deduplicated the same way by its Redis cache.
    /// </summary>
    private (string Key, List<PlayerServerRankingDto> Value)? _serverRankingsMemo;

    private (string Key, PlayerRelationsDto Value)? _relationsMemo;

    private static string PlayerYearKey(string playerName, int year) => $"{playerName}\n{year}";

    private static readonly JsonSerializerOptions JsonOptions = new JsonSerializerOptions
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    }.ConfigureForNodaTime(DateTimeZoneProviders.Tzdb);

    /// <summary>
    /// Population-wide leaderboards for the year. Every rank and percentile below is a binary
    /// search into these instead of its own whole-table GROUP BY per player.
    /// </summary>
    private async Task<WrappedPopulationStats> GetPopulationStatsAsync(int year, CancellationToken ct = default)
    {
        if (_populationStatsProvider != null)
        {
            return await _populationStatsProvider.GetAsync(year, ct);
        }

        if (!_localPopulationStats.TryGetValue(year, out var stats))
        {
            stats = await WrappedPopulationStatsBuilder.BuildAsync(dbContext, year, logger, ct);
            _localPopulationStats[year] = stats;
        }
        return stats;
    }

    private List<string> GetAllowedGuids()
    {
        var section = configuration.GetSection("ServerWrapped:AllowedGuids");
        var list = section.Get<List<string>>();
        if (list != null && list.Count > 0)
        {
            return list;
        }

        // Fallback defaults for short-term testing (the target active servers)
        return new List<string>
        {
            "7b3a63-12e36b3-6dac2c-8c0a76c", // MoonGamers.com | Est. 2004
            "42b98b-61f0b93-183a06c-49be6b0"  // *NEW* SiMPLE | BF1942
        };
    }

    private List<string> GetAllowedPlayerNames()
    {
        var section = configuration.GetSection("PlayerWrapped:AllowedPlayerNames");
        var list = section.Get<List<string>>();
        if (list != null && list.Count > 0)
        {
            return list.Select(name => name.Trim()).ToList();
        }

        // Default testing fallback players
        return new List<string> { "Werwolf" };
    }

    public async Task<ServerWrappedResponseDto?> GetServerWrappedAsync(string serverGuid, int year = 2026, bool bypassCache = false)
    {
        using var activity = ActivitySources.StartWrapped("Wrapped.GetServerWrapped");
        activity?.SetTag("server.guid", serverGuid);
        activity?.SetTag("wrapped.year", year);
        activity?.SetTag("wrapped.bypass_cache", bypassCache);

        // The allowlist is what may be calculated on demand. Any other server has a Wrapped only
        // once an all-servers crunch has stored one, so a visitor can never trigger the heavy
        // calculation for a server nobody chose to crunch.
        var allowedGuids = GetAllowedGuids();
        if (!allowedGuids.Contains(serverGuid)
            && !await dbContext.ServerWrappedCaches.AsNoTracking().AnyAsync(c => c.ServerGuid == serverGuid && c.Year == year))
        {
            logger.LogWarning("Access blocked. Server Wrapped is not enabled for server GUID {ServerGuid}", serverGuid);
            activity?.SetTag("wrapped.result", "blocked");
            return null;
        }

        if (!bypassCache)
        {
            var cached = await dbContext.ServerWrappedCaches
                .AsNoTracking()
                .FirstOrDefaultAsync(c => c.ServerGuid == serverGuid && c.Year == year);

            if (cached != null)
            {
                logger.LogDebug("Cache hit for Server Wrapped GUID {ServerGuid}, year {Year}", serverGuid, year);
                activity?.SetTag("wrapped.cache_hit", true);
                try
                {
                    var dto = JsonSerializer.Deserialize<ServerWrappedResponseDto>(cached.JsonData, JsonOptions);
                    if (dto != null) return dto;
                }
                catch (Exception ex)
                {
                    logger.LogError(ex, "Failed to deserialize cached Server Wrapped data for {ServerGuid}", serverGuid);
                    activity?.SetTag("wrapped.cache_deserialize_error", true);
                }
            }
        }

        activity?.SetTag("wrapped.cache_hit", false);
        logger.LogInformation("Cache miss. Calculating Server Wrapped for {ServerGuid}, year {Year}...", serverGuid, year);
        var calculated = await CalculateServerWrappedInternalAsync(serverGuid, year);
        if (calculated != null)
        {
            await SaveToCacheAsync(serverGuid, year, calculated);
        }
        return calculated;
    }

    public async Task<IReadOnlyList<WrappedServerDto>> GetWrappedServersAsync(int year = 2026, CancellationToken ct = default)
    {
        var allowedGuids = GetAllowedGuids();
        var crunchedGuids = dbContext.ServerWrappedCaches.Where(c => c.Year == year).Select(c => c.ServerGuid);
        return await dbContext.Servers
            .AsNoTracking()
            .Where(s => allowedGuids.Contains(s.Guid) || crunchedGuids.Contains(s.Guid))
            .OrderBy(s => s.Name)
            .Select(s => new WrappedServerDto(s.Guid, s.Name, allowedGuids.Contains(s.Guid)))
            .ToListAsync(ct);
    }

    /// <summary>
    /// A server needs this much combined playtime in the year to get a Wrapped from an
    /// all-servers run. Below it there are no honours, rotation or busiest hours worth a page.
    /// </summary>
    internal const double MinServerPlayTimeMinutes = 600;

    /// <summary>
    /// Every server with real activity in the year, busiest first, so an interrupted run has
    /// still covered the servers most likely to be opened. Playtime comes from PlayerServerStats,
    /// which is already aggregated per player per week.
    /// </summary>
    private async Task<List<GameServer>> SelectActiveServersAsync(int year, CancellationToken ct)
    {
        var activeGuids = await dbContext.PlayerServerStats
            .AsNoTracking()
            .Where(pss => pss.Year == year)
            .GroupBy(pss => pss.ServerGuid)
            .Select(g => new { ServerGuid = g.Key, PlayTime = g.Sum(pss => pss.TotalPlayTimeMinutes) })
            .Where(x => x.PlayTime >= MinServerPlayTimeMinutes)
            .OrderByDescending(x => x.PlayTime)
            .Select(x => x.ServerGuid)
            .ToListAsync(ct);

        var byGuid = await dbContext.Servers
            .AsNoTracking()
            .Where(s => activeGuids.Contains(s.Guid))
            .ToDictionaryAsync(s => s.Guid, ct);

        return [.. activeGuids.Where(byGuid.ContainsKey).Select(g => byGuid[g])];
    }

    public async Task CrunchAllServersWrappedAsync(int year, CancellationToken ct, bool allServers = false)
    {
        // Explicit default parentContext creates a root activity with a fresh traceId so this
        // crunch job (invoked either from the daily background service or an admin fire-and-forget
        // Task.Run) never gets attached to an unrelated caller's trace.
        using var activity = ActivitySources.StartWrapped(
            "Wrapped.CrunchAllServers", ActivityKind.Internal, parentContext: default);
        activity?.SetTag("wrapped.year", year);

        var allowedGuids = GetAllowedGuids();
        var servers = allServers
            ? await SelectActiveServersAsync(year, ct)
            : await dbContext.Servers
                .AsNoTracking()
                .Where(s => allowedGuids.Contains(s.Guid))
                .ToListAsync(ct);
        activity?.SetTag("wrapped.all_servers", allServers);
        activity?.SetTag("wrapped.server_count", servers.Count);
        logger.LogInformation("Starting pre-computation of Wrapped data for {Count} {Selection} servers for year {Year}",
            servers.Count, allServers ? "active" : "whitelisted", year);

        int completed = 0;

        int failures = 0;
        foreach (var server in servers)
        {
            if (ct.IsCancellationRequested) break;
            logger.LogDebug("Crunching wrapped data for: {ServerName} ({Guid})", server.Name, server.Guid);

            // Fresh trace per server (parentContext: default), not a child of the CrunchAllServers
            // root - otherwise every server's full calculation nests into one giant trace that
            // can exceed a trace viewer's per-trace span-count render limit.
            using var serverActivity = ActivitySources.StartWrapped(
                "Wrapped.CrunchServer", ActivityKind.Internal, parentContext: default);
            serverActivity?.SetTag("server.guid", server.Guid);
            serverActivity?.SetTag("server.name", server.Name);

            try
            {
                var data = await CalculateServerWrappedInternalAsync(server.Guid, year);
                if (data != null)
                {
                    await SaveToCacheAsync(server.Guid, year, data);
                }
            }
            catch (Exception ex)
            {
                failures++;
                serverActivity?.SetStatus(ActivityStatusCode.Error, ex.Message);
                logger.LogError(ex, "Failed to pre-compute wrapped data for server: {ServerName} ({Guid})", server.Name, server.Guid);
            }

            // One line per server: an all-servers run is long enough to need "is it moving".
            completed++;
            logger.LogInformation("Server Wrapped crunch progress: {Done}/{Total} ({ServerName}, {Failures} failures)",
                completed, servers.Count, server.Name, failures);

            await Task.Delay(50, ct);
        }
        activity?.SetTag("wrapped.failure_count", failures);
        logger.LogInformation("Wrapped pre-computation completed successfully.");
    }

    private async Task SaveToCacheAsync(string serverGuid, int year, ServerWrappedResponseDto dto)
    {
        using var activity = ActivitySources.StartWrapped("Wrapped.SaveServerCache");
        activity?.SetTag("server.guid", serverGuid);
        activity?.SetTag("wrapped.year", year);

        var jsonData = JsonSerializer.Serialize(dto, JsonOptions);
        var existing = await dbContext.ServerWrappedCaches
            .FirstOrDefaultAsync(c => c.ServerGuid == serverGuid && c.Year == year);

        if (existing != null)
        {
            existing.JsonData = jsonData;
            existing.CalculatedAt = SystemClock.Instance.GetCurrentInstant();
        }
        else
        {
            dbContext.ServerWrappedCaches.Add(new ServerWrappedCache
            {
                ServerGuid = serverGuid,
                Year = year,
                JsonData = jsonData,
                CalculatedAt = SystemClock.Instance.GetCurrentInstant()
            });
        }
        await dbContext.SaveChangesAsync();
    }

    private async Task<ServerWrappedResponseDto?> CalculateServerWrappedInternalAsync(string serverGuid, int year)
    {
        using var activity = ActivitySources.StartWrapped("Wrapped.CalculateServerWrapped");
        activity?.SetTag("server.guid", serverGuid);
        activity?.SetTag("wrapped.year", year);

        var server = await dbContext.Servers
            .AsNoTracking()
            .FirstOrDefaultAsync(s => s.Guid == serverGuid);

        if (server == null) return null;

        var startYear = new DateTime(year, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        var endYear = new DateTime(year + 1, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        var startInstant = Instant.FromDateTimeUtc(startYear);
        var endInstant = Instant.FromDateTimeUtc(endYear);

        // Timezone setup
        var tzProvider = DateTimeZoneProviders.Tzdb;
        var timezone = !string.IsNullOrEmpty(server.Timezone)
            ? (tzProvider.GetZoneOrNull(server.Timezone) ?? tzProvider["UTC"])
            : tzProvider["UTC"];

        // 1. Year in Numbers
        var yearInNumbersActivity = ActivitySources.StartWrapped("Wrapped.CalculateServerWrapped.YearInNumbers");
        var roundsCount = await dbContext.Rounds.CountAsync(r => r.ServerGuid == serverGuid && r.StartTime >= startYear && r.StartTime < endYear && !r.IsDeleted);
        var uniqueSoldiers = await dbContext.PlayerSessions.Where(ps => ps.ServerGuid == serverGuid && ps.StartTime >= startYear && ps.StartTime < endYear && !ps.IsDeleted).Select(ps => ps.PlayerName).Distinct().CountAsync();
        var hoursInCombat = await dbContext.PlayerServerStats.Where(pss => pss.ServerGuid == serverGuid && pss.Year == year).SumAsync(pss => pss.TotalPlayTimeMinutes) / 60.0;
        
        var peakRecord = await dbContext.ServerOnlineCounts
            .Where(soc => soc.ServerGuid == serverGuid && soc.HourTimestamp >= startInstant && soc.HourTimestamp < endInstant)
            .OrderByDescending(soc => soc.PeakPlayers)
            .FirstOrDefaultAsync();
        var peakPopulation = peakRecord?.PeakPlayers ?? 0;
        var peakTimestamp = peakRecord?.HourTimestamp ?? Instant.MinValue;

        var totalDecorations = await dbContext.PlayerAchievements.CountAsync(pa => pa.ServerGuid == serverGuid && pa.AchievedAt >= startInstant && pa.AchievedAt < endInstant);

        var yearInNumbers = new YearInNumbersDto(roundsCount, uniqueSoldiers, hoursInCombat, peakPopulation, peakTimestamp, totalDecorations);
        yearInNumbersActivity?.Dispose();

        // 2. Busiest Hours / Heatmap (Timezone-Aware)
        var busiestHoursActivity = ActivitySources.StartWrapped("Wrapped.CalculateServerWrapped.BusiestHours");
        var onlineCounts = await dbContext.ServerOnlineCounts
            .Where(soc => soc.ServerGuid == serverGuid && soc.HourTimestamp >= startInstant && soc.HourTimestamp < endInstant)
            .ToListAsync();

        var cells = onlineCounts
            .GroupBy(soc => {
                var localTime = soc.HourTimestamp.InZone(timezone).LocalDateTime;
                var day = localTime.DayOfWeek switch {
                    IsoDayOfWeek.Sunday => 0,
                    IsoDayOfWeek.Monday => 1,
                    IsoDayOfWeek.Tuesday => 2,
                    IsoDayOfWeek.Wednesday => 3,
                    IsoDayOfWeek.Thursday => 4,
                    IsoDayOfWeek.Friday => 5,
                    IsoDayOfWeek.Saturday => 6,
                    _ => 0
                };
                return new { Day = day, Hour = localTime.Hour };
            })
            .Select(g => new HeatmapCellDto(g.Key.Day, g.Key.Hour, g.Average(soc => soc.AvgPlayers)))
            .ToList();

        var hourlyAverages = Enumerable.Range(0, 24)
            .Select(h => cells.Where(c => c.HourOfDay == h).Select(c => c.AvgPlayers).DefaultIfEmpty(0.0).Average())
            .ToList();

        var busiestHours = new BusiestHoursDto(cells, hourlyAverages);
        busiestHoursActivity?.Dispose();

        // 3. Map Rotation
        var rotationActivity = ActivitySources.StartWrapped("Wrapped.CalculateServerWrapped.Rotation");
        var mapStatsData = await dbContext.ServerMapStats
            .Where(sms => sms.ServerGuid == serverGuid && sms.Year == year)
            .GroupBy(sms => sms.MapName)
            .Select(g => new {
                MapName = g.Key,
                RoundsPlayed = g.Sum(sms => sms.TotalRounds),
                PlayTimeMinutes = g.Sum(sms => sms.TotalPlayTimeMinutes)
            })
            .OrderByDescending(m => m.RoundsPlayed)
            .ToListAsync();

        // Fetch top 3 users with the most 1st place finishes per map
        var goldAchievements = await dbContext.PlayerAchievements
            .AsNoTracking()
            .Where(pa => pa.ServerGuid == serverGuid 
                && pa.AchievementType == "round_placement" 
                && pa.Tier == "gold" 
                && pa.AchievedAt >= startInstant 
                && pa.AchievedAt < endInstant)
            .ToListAsync();

        var topPlacementsByMap = goldAchievements
            .GroupBy(pa => pa.MapName, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(
                g => g.Key,
                g => g.GroupBy(pa => pa.PlayerName)
                    .Select(pg => new MapTopPlacementDto(pg.Key, pg.Count()))
                    .OrderByDescending(tp => tp.FirstPlaceCount)
                    .ThenBy(tp => tp.PlayerName)
                    .Take(3)
                    .ToList(),
                StringComparer.OrdinalIgnoreCase
            );

        var mapStats = mapStatsData.Select(m => {
            topPlacementsByMap.TryGetValue(m.MapName, out var placements);
            return new MapRotationDto(
                m.MapName,
                m.RoundsPlayed,
                m.PlayTimeMinutes,
                0.0,
                placements ?? new List<MapTopPlacementDto>()
            );
        }).ToList();

        var totalMapPlayTime = mapStats.Sum(m => m.PlayTimeMinutes);
        mapStats = mapStats.Select(m => m with { PlayTimePercentage = totalMapPlayTime > 0 ? Math.Round(m.PlayTimeMinutes * 100.0 / totalMapPlayTime, 2) : 0 }).ToList();

        var mostPlayed = mapStats.FirstOrDefault();
        var rotation = new RotationDto(
            mapStats,
            mostPlayed?.MapName ?? "",
            mostPlayed?.RoundsPlayed ?? 0,
            mostPlayed?.PlayTimePercentage ?? 0.0
        );

        rotationActivity?.Dispose();

        // 4. Honours (PlayerServerStats)
        var honoursActivity = ActivitySources.StartWrapped("Wrapped.CalculateServerWrapped.Honours");
        var playerStats = await dbContext.PlayerServerStats
            .Where(pss => pss.ServerGuid == serverGuid && pss.Year == year)
            .GroupBy(pss => pss.PlayerName)
            .Select(g => new {
                PlayerName = g.Key,
                Rounds = g.Sum(pss => pss.TotalRounds),
                Kills = g.Sum(pss => pss.TotalKills),
                Deaths = g.Sum(pss => pss.TotalDeaths),
                Score = g.Sum(pss => pss.TotalScore),
                PlayTimeMinutes = g.Sum(pss => pss.TotalPlayTimeMinutes)
            })
            .ToListAsync();

        // Dynamic round threshold logic for skill boards
        int honoursThreshold = 100;
        if (playerStats.Count(p => p.Rounds >= honoursThreshold) < 5) honoursThreshold = 50;
        if (playerStats.Count(p => p.Rounds >= honoursThreshold) < 5) honoursThreshold = 20;
        if (playerStats.Count(p => p.Rounds >= honoursThreshold) < 5) honoursThreshold = 5;

        var topKDRatios = playerStats
            .Where(p => p.Rounds >= honoursThreshold && (p.Kills > 0 || p.Deaths > 0))
            .Select(p => new PlayerKDRatioDto(
                PlayerNameDecoder.Decode(p.PlayerName),
                p.Rounds,
                p.Kills,
                p.Deaths,
                p.Deaths > 0 ? Math.Round((double)p.Kills / p.Deaths, 2) : p.Kills,
                0
            ))
            .OrderByDescending(p => p.KDRatio)
            .Take(10)
            .Select((p, idx) => p with { Rank = idx + 1 })
            .ToList();

        var topKillRates = playerStats
            .Where(p => p.Rounds >= honoursThreshold && p.Kills > 0 && p.PlayTimeMinutes > 0)
            .Select(p => new PlayerKillRateDto(
                PlayerNameDecoder.Decode(p.PlayerName),
                p.Rounds,
                p.Kills,
                (int)p.PlayTimeMinutes,
                Math.Round(p.Kills / p.PlayTimeMinutes, 2),
                0
            ))
            .OrderByDescending(p => p.KillRate)
            .Take(10)
            .Select((p, idx) => p with { Rank = idx + 1 })
            .ToList();

        var topScorePlayer = playerStats.OrderByDescending(p => p.Score).FirstOrDefault();
        var topKillsPlayer = playerStats.OrderByDescending(p => p.Kills).FirstOrDefault();
        var topHoursPlayer = playerStats.OrderByDescending(p => p.PlayTimeMinutes).FirstOrDefault();

        var volumeBoards = new VolumeBoardsDto(
            new PlayerVolumeDto(PlayerNameDecoder.Decode(topScorePlayer?.PlayerName ?? ""), topScorePlayer?.Score ?? 0),
            new PlayerVolumeDto(PlayerNameDecoder.Decode(topKillsPlayer?.PlayerName ?? ""), topKillsPlayer?.Kills ?? 0),
            new PlayerVolumeDto(PlayerNameDecoder.Decode(topHoursPlayer?.PlayerName ?? ""), Math.Round((topHoursPlayer?.PlayTimeMinutes ?? 0) / 60.0, 1))
        );

        var honours = new HonoursDto(topKDRatios, topKillRates, volumeBoards);
        honoursActivity?.Dispose();

        // 5. Decorations (Milestones & Streaks with fallback)
        var decorationsActivity = ActivitySources.StartWrapped("Wrapped.CalculateServerWrapped.Decorations");
        var streaks = await dbContext.PlayerAchievements
            .Where(pa => pa.ServerGuid == serverGuid && pa.AchievedAt >= startInstant && pa.AchievedAt < endInstant &&
                         (pa.AchievementId == "kill_streak_25" || pa.AchievementId == "kill_streak_30" || pa.AchievementId == "kill_streak_50"))
            .GroupBy(pa => pa.PlayerName)
            .Select(g => new { PlayerName = g.Key, Count = g.Count() })
            .OrderByDescending(x => x.Count)
            .FirstOrDefaultAsync();

        PlayerVolumeDto streaksDto;
        if (streaks != null)
        {
            streaksDto = new PlayerVolumeDto(PlayerNameDecoder.Decode(streaks.PlayerName), streaks.Count);
        }
        else
        {
            var lowerStreak = await dbContext.PlayerAchievements
                .Where(pa => pa.ServerGuid == serverGuid && pa.AchievedAt >= startInstant && pa.AchievedAt < endInstant && pa.AchievementId.StartsWith("kill_streak_"))
                .GroupBy(pa => new { pa.PlayerName, pa.AchievementId })
                .Select(g => new { g.Key.PlayerName, g.Key.AchievementId, Count = g.Count() })
                .ToListAsync();

            var bestLower = lowerStreak
                .OrderByDescending(x => GetStreakValueFromId(x.AchievementId))
                .ThenByDescending(x => x.Count)
                .FirstOrDefault();

            streaksDto = new PlayerVolumeDto(PlayerNameDecoder.Decode(bestLower?.PlayerName ?? ""), bestLower?.Count ?? 0);
        }

        var legendStreak = await dbContext.PlayerAchievements
            .Where(pa => pa.ServerGuid == serverGuid && pa.AchievedAt >= startInstant && pa.AchievedAt < endInstant && pa.AchievementId.StartsWith("kill_streak_"))
            .ToListAsync();

        StreakOfTheYearDto? streakOfTheYear = null;
        if (legendStreak.Count > 0)
        {
            var bestStreak = legendStreak
                .Select(s => {
                    var actual = GetStreakValueFromId(s.AchievementId);
                    if (!string.IsNullOrEmpty(s.Metadata)) {
                        try {
                            var doc = JsonDocument.Parse(s.Metadata);
                            if (doc.RootElement.TryGetProperty("actual_streak", out var val)) actual = val.GetInt32();
                        } catch {}
                    }
                    return new { s.PlayerName, Streak = actual, s.MapName, Date = s.AchievedAt };
                })
                .OrderByDescending(x => x.Streak)
                .FirstOrDefault();

            if (bestStreak != null)
            {
                streakOfTheYear = new StreakOfTheYearDto(
                    PlayerNameDecoder.Decode(bestStreak.PlayerName),
                    bestStreak.Streak,
                    bestStreak.MapName,
                    bestStreak.Date
                );
            }
        }

        var podiums = await dbContext.PlayerAchievements
            .Where(pa => pa.ServerGuid == serverGuid && pa.AchievedAt >= startInstant && pa.AchievedAt < endInstant && pa.AchievementId == "round_placement_1")
            .GroupBy(pa => pa.PlayerName)
            .Select(g => new { PlayerName = g.Key, Count = g.Count() })
            .OrderByDescending(x => x.Count)
            .FirstOrDefaultAsync();

        var podiumsDto = new PlayerVolumeDto(PlayerNameDecoder.Decode(podiums?.PlayerName ?? ""), podiums?.Count ?? 0);

        var achievedPrestigious = await dbContext.PlayerAchievements
            .Where(pa => pa.ServerGuid == serverGuid && pa.AchievedAt >= startInstant && pa.AchievedAt < endInstant)
            .ToListAsync();

        var allMilestones = achievedPrestigious
            .Where(pa => pa.AchievementType == "milestone" || pa.AchievementId.StartsWith("total_kills_") || pa.AchievementId.StartsWith("total_score_") || pa.AchievementId.StartsWith("milestone_playtime_") || pa.AchievementId.Contains("legend"))
            .ToList();

        var topPrestigious = allMilestones
            .OrderByDescending(pa => GetPrestigeWeight(pa.AchievementId))
            .ThenBy(pa => pa.AchievedAt)
            .FirstOrDefault();

        PrestigiousMilestoneDto? prestigiousDto = null;
        if (topPrestigious != null)
        {
            var (name, desc) = GetAchievementInfo(topPrestigious.AchievementId);
            prestigiousDto = new PrestigiousMilestoneDto(
                topPrestigious.AchievementId,
                PlayerNameDecoder.Decode(topPrestigious.PlayerName),
                name,
                desc
            );
        }

        // Calculate Elite Warrior moving window streaks for this server in the given year
        var sessions = await dbContext.PlayerSessions
            .AsNoTracking()
            .Where(ps => ps.ServerGuid == serverGuid && ps.StartTime >= startYear && ps.StartTime < endYear && !ps.IsDeleted)
            .OrderBy(ps => ps.PlayerName)
            .ThenBy(ps => ps.StartTime)
            .Select(ps => new { ps.PlayerName, ps.TotalKills, ps.TotalDeaths })
            .ToListAsync();

        PlayerVolumeDto? eliteWarriorGold = null;
        PlayerVolumeDto? eliteWarriorLegend = null;

        var playerGroups = sessions.GroupBy(ps => ps.PlayerName);
        var goldStreaksList = new List<(string PlayerName, int Streak)>();
        var legendStreaksList = new List<(string PlayerName, int Streak)>();

        foreach (var group in playerGroups)
        {
            var pName = group.Key;
            var sessList = group.ToList();

            // Gold: KD >= 4.0 over last 100 rounds
            var windowGoldK = new int[100];
            var windowGoldD = new int[100];
            int windowGoldIndex = 0;
            int windowGoldCount = 0;
            int currentStreakGold = 0;
            int maxStreakGold = 0;

            // Legend: KD >= 5.0 over last 200 rounds
            var windowLegendK = new int[200];
            var windowLegendD = new int[200];
            int windowLegendIndex = 0;
            int windowLegendCount = 0;
            int currentStreakLegend = 0;
            int maxStreakLegend = 0;

            foreach (var s in sessList)
            {
                // Gold Update
                if (windowGoldCount < 100)
                {
                    windowGoldK[windowGoldCount] = s.TotalKills;
                    windowGoldD[windowGoldCount] = s.TotalDeaths;
                    windowGoldCount++;
                }
                else
                {
                    windowGoldK[windowGoldIndex] = s.TotalKills;
                    windowGoldD[windowGoldIndex] = s.TotalDeaths;
                    windowGoldIndex = (windowGoldIndex + 1) % 100;
                }

                // Legend Update
                if (windowLegendCount < 200)
                {
                    windowLegendK[windowLegendCount] = s.TotalKills;
                    windowLegendD[windowLegendCount] = s.TotalDeaths;
                    windowLegendCount++;
                }
                else
                {
                    windowLegendK[windowLegendIndex] = s.TotalKills;
                    windowLegendD[windowLegendIndex] = s.TotalDeaths;
                    windowLegendIndex = (windowLegendIndex + 1) % 200;
                }

                // Gold Evaluation
                if (windowGoldCount == 100)
                {
                    int totK = 0, totD = 0;
                    for (int i = 0; i < 100; i++)
                    {
                        totK += windowGoldK[i];
                        totD += windowGoldD[i];
                    }
                    double kd = (double)totK / Math.Max(1, totD);
                    if (kd >= 4.0)
                    {
                        currentStreakGold++;
                        if (currentStreakGold > maxStreakGold) maxStreakGold = currentStreakGold;
                    }
                    else
                    {
                        currentStreakGold = 0;
                    }
                }

                // Legend Evaluation
                if (windowLegendCount == 200)
                {
                    int totK = 0, totD = 0;
                    for (int i = 0; i < 200; i++)
                    {
                        totK += windowLegendK[i];
                        totD += windowLegendD[i];
                    }
                    double kd = (double)totK / Math.Max(1, totD);
                    if (kd >= 5.0)
                    {
                        currentStreakLegend++;
                        if (currentStreakLegend > maxStreakLegend) maxStreakLegend = currentStreakLegend;
                    }
                    else
                    {
                        currentStreakLegend = 0;
                    }
                }
            }

            if (maxStreakGold > 0) goldStreaksList.Add((pName, maxStreakGold));
            if (maxStreakLegend > 0) legendStreaksList.Add((pName, maxStreakLegend));
        }

        var topGold = goldStreaksList.OrderByDescending(x => x.Streak).FirstOrDefault();
        if (topGold.PlayerName != null)
        {
            eliteWarriorGold = new PlayerVolumeDto(PlayerNameDecoder.Decode(topGold.PlayerName), topGold.Streak);
        }

        var topLegend = legendStreaksList.OrderByDescending(x => x.Streak).FirstOrDefault();
        if (topLegend.PlayerName != null)
        {
            eliteWarriorLegend = new PlayerVolumeDto(PlayerNameDecoder.Decode(topLegend.PlayerName), topLegend.Streak);
        }

        // Calculate player with the most Legend (or fallback tiers) achievements (excluding team_victory and kill_streak_50)
        var tiersToCheck = new[] { "legend", "gold", "silver", "bronze" };
        string? activeTier = null;
        foreach (var tier in tiersToCheck)
        {
            var exists = await dbContext.PlayerAchievements
                .AnyAsync(pa => pa.ServerGuid == serverGuid && pa.AchievedAt >= startInstant && pa.AchievedAt < endInstant 
                    && pa.Tier == tier && pa.AchievementId != "team_victory" && pa.AchievementId != "team_victory_switched" && pa.AchievementId != "kill_streak_50");
            if (exists)
            {
                activeTier = tier;
                break;
            }
        }

        LegendAchievementDto? mostLegendAchievements = null;
        if (activeTier != null)
        {
            var topRecord = await dbContext.PlayerAchievements
                .AsNoTracking()
                .Where(pa => pa.ServerGuid == serverGuid && pa.AchievedAt >= startInstant && pa.AchievedAt < endInstant 
                    && pa.Tier == activeTier && pa.AchievementId != "team_victory" && pa.AchievementId != "team_victory_switched" && pa.AchievementId != "kill_streak_50")
                .GroupBy(pa => pa.PlayerName)
                .Select(g => new { PlayerName = g.Key, Count = g.Count() })
                .OrderByDescending(x => x.Count)
                .FirstOrDefaultAsync();

            if (topRecord != null)
            {
                var repAchievement = (await dbContext.PlayerAchievements
                    .AsNoTracking()
                    .Where(pa => pa.ServerGuid == serverGuid && pa.PlayerName == topRecord.PlayerName && pa.AchievedAt >= startInstant && pa.AchievedAt < endInstant 
                        && pa.Tier == activeTier && pa.AchievementId != "team_victory" && pa.AchievementId != "team_victory_switched" && pa.AchievementId != "kill_streak_50")
                    .ToListAsync())
                    .OrderByDescending(pa => GetPrestigeWeight(pa.AchievementId))
                    .FirstOrDefault();

                if (repAchievement != null)
                {
                    var (repName, repDesc) = GetAchievementInfo(repAchievement.AchievementId);
                    mostLegendAchievements = new LegendAchievementDto(
                        repAchievement.AchievementId,
                        PlayerNameDecoder.Decode(topRecord.PlayerName),
                        repName,
                        repDesc,
                        topRecord.Count,
                        activeTier
                    );
                }
            }
        }

        var milestones = allMilestones.Count;

        var decorations = new DecorationsDto(
            streaksDto, 
            streakOfTheYear, 
            podiumsDto, 
            milestones, 
            prestigiousDto, 
            eliteWarriorGold, 
            eliteWarriorLegend, 
            mostLegendAchievements
        );

        decorationsActivity?.Dispose();

        // 6. Dishonours
        var dishonoursActivity = ActivitySources.StartWrapped("Wrapped.CalculateServerWrapped.Dishonours");
        var cannonFodderPlayer = playerStats.OrderByDescending(p => p.Deaths).FirstOrDefault();
        var cannonFodder = new PlayerVolumeDto(PlayerNameDecoder.Decode(cannonFodderPlayer?.PlayerName ?? ""), cannonFodderPlayer?.Deaths ?? 0);

        var winAchievements = await dbContext.PlayerAchievements
            .Where(pa => pa.ServerGuid == serverGuid && pa.AchievedAt >= startInstant && pa.AchievedAt < endInstant 
                && (pa.AchievementId == "team_victory" || pa.AchievementId == "team_victory_switched"))
            .GroupBy(pa => pa.PlayerName)
            .Select(g => new { PlayerName = g.Key, Wins = g.Count() })
            .ToDictionaryAsync(x => x.PlayerName, x => x.Wins);

        // Dynamic loss rate round threshold fallback
        int lossThreshold = 50;
        if (playerStats.Count(p => p.Rounds >= lossThreshold) < 3) lossThreshold = 20;
        if (playerStats.Count(p => p.Rounds >= lossThreshold) < 3) lossThreshold = 5;

        PlayerLossRateDto? hardLuck = null;
        var hardLuckPlayer = playerStats
            .Where(p => p.Rounds >= lossThreshold)
            .Select(p => {
                var wins = winAchievements.TryGetValue(p.PlayerName, out var w) ? w : 0;
                var losses = p.Rounds - wins;
                return new {
                    p.PlayerName,
                    p.Rounds,
                    Losses = losses,
                    LossRate = p.Rounds > 0 ? (double)losses / p.Rounds : 0.0
                };
            })
            .OrderByDescending(x => x.LossRate)
            .FirstOrDefault();

        if (hardLuckPlayer != null)
        {
            hardLuck = new PlayerLossRateDto(
                PlayerNameDecoder.Decode(hardLuckPlayer.PlayerName),
                hardLuckPlayer.Rounds,
                hardLuckPlayer.Losses,
                Math.Round(hardLuckPlayer.LossRate, 3)
            );
        }

        // Dynamic ping session count fallback
        int pingThreshold = 30;
        if (await dbContext.PlayerSessions.CountAsync(ps => ps.ServerGuid == serverGuid && ps.StartTime >= startYear && ps.StartTime < endYear && ps.AveragePing != null) < 5) pingThreshold = 10;
        if (await dbContext.PlayerSessions.CountAsync(ps => ps.ServerGuid == serverGuid && ps.StartTime >= startYear && ps.StartTime < endYear && ps.AveragePing != null) < 5) pingThreshold = 3;

        var dialUpPlayer = await dbContext.PlayerSessions
            .Where(ps => ps.ServerGuid == serverGuid && ps.StartTime >= startYear && ps.StartTime < endYear && ps.AveragePing != null)
            .GroupBy(ps => ps.PlayerName)
            .Select(g => new {
                PlayerName = g.Key,
                Sessions = g.Count(),
                AvgPing = g.Average(ps => ps.AveragePing!.Value)
            })
            .Where(x => x.Sessions >= pingThreshold)
            .OrderByDescending(x => x.AvgPing)
            .FirstOrDefaultAsync();

        PlayerAvgPingDto? dialUp = null;
        if (dialUpPlayer != null)
        {
            dialUp = new PlayerAvgPingDto(
                PlayerNameDecoder.Decode(dialUpPlayer.PlayerName),
                dialUpPlayer.Sessions,
                Math.Round(dialUpPlayer.AvgPing, 1)
            );
        }

        var touristPlayer = playerStats
            .Where(p => p.Rounds > 3 && p.Rounds < honoursThreshold && (p.Kills > 0 || p.Deaths > 0))
            .Select(p => new PlayerKDRatioDto(
                PlayerNameDecoder.Decode(p.PlayerName),
                p.Rounds,
                p.Kills,
                p.Deaths,
                p.Deaths > 0 ? Math.Round((double)p.Kills / p.Deaths, 2) : p.Kills,
                0
            ))
            .OrderByDescending(x => x.KDRatio)
            .FirstOrDefault();

        var dishonours = new DishonoursDto(cannonFodder, hardLuck, dialUp, touristPlayer);
        dishonoursActivity?.Dispose();

        // 7. Closest Battles (dynamic player threshold fallback)
        var closestBattlesActivity = ActivitySources.StartWrapped("Wrapped.CalculateServerWrapped.ClosestBattles");
        int minClosestPlayers = 50;
        var roundsQuery = dbContext.Rounds.Where(r => 
            r.ServerGuid == serverGuid && 
            r.StartTime >= startYear && 
            r.StartTime < endYear && 
            r.Tickets1 != null && 
            r.Tickets2 != null && 
            r.Tickets1.Value != r.Tickets2.Value &&
            r.GameType != "ctf" && 
            r.GameType != "gpm_ctf" && 
            r.GameType != "CTF" && 
            r.GameType != "GPM_CTF" &&
            !r.IsDeleted);
        
        if (await roundsQuery.CountAsync(r => r.ParticipantCount >= minClosestPlayers) < 3) minClosestPlayers = 20;
        if (await roundsQuery.CountAsync(r => r.ParticipantCount >= minClosestPlayers) < 3) minClosestPlayers = 0;

        var closestBattles = await roundsQuery
            .Where(r => r.ParticipantCount >= minClosestPlayers)
            .OrderBy(r => Math.Abs(r.Tickets1!.Value - r.Tickets2!.Value))
            .ThenByDescending(r => r.ParticipantCount)
            .Take(3)
            .Select(r => new ClosestBattleDto(
                r.MapName,
                Instant.FromDateTimeUtc(DateTime.SpecifyKind(r.StartTime, DateTimeKind.Utc)),
                r.ParticipantCount ?? 0,
                Math.Abs(r.Tickets1!.Value - r.Tickets2!.Value),
                r.DurationMinutes ?? 0,
                r.RoundId,
                r.Tickets1.Value > r.Tickets2.Value ? (r.Team1Label ?? "Allies") : (r.Team2Label ?? "Axis")
            ))
            .ToListAsync();
        closestBattlesActivity?.Dispose();

        return new ServerWrappedResponseDto(
            serverGuid,
            server.Name,
            year,
            yearInNumbers,
            busiestHours,
            rotation,
            honours,
            decorations,
            dishonours,
            closestBattles
        );
    }

    public async Task<PlayerWrappedResponseDto?> GetPlayerWrappedAsync(string playerName, string serverGuid, int year = 2026, bool bypassCache = false)
    {
        using var activity = ActivitySources.StartWrapped("Wrapped.GetPlayerWrapped");
        activity?.SetTag("player.name", playerName);
        activity?.SetTag("server.guid", serverGuid);
        activity?.SetTag("wrapped.year", year);
        activity?.SetTag("wrapped.bypass_cache", bypassCache);

        if (!bypassCache)
        {
            var cached = await dbContext.PlayerWrappedCaches
                .AsNoTracking()
                .FirstOrDefaultAsync(c => c.PlayerName == playerName && c.ServerGuid == serverGuid && c.Year == year);

            if (cached != null)
            {
                logger.LogDebug("Cache hit for Player Wrapped Name {PlayerName}, GUID {ServerGuid}, year {Year}", playerName, serverGuid, year);
                activity?.SetTag("wrapped.cache_hit", true);
                try
                {
                    var dto = JsonSerializer.Deserialize<PlayerWrappedResponseDto>(cached.JsonData, JsonOptions);
                    if (dto != null) return dto;
                }
                catch (Exception ex)
                {
                    logger.LogError(ex, "Failed to deserialize cached Player Wrapped data for {PlayerName}", playerName);
                    activity?.SetTag("wrapped.cache_deserialize_error", true);
                }
            }
        }

        activity?.SetTag("wrapped.cache_hit", false);
        logger.LogInformation("Cache miss. Calculating Player Wrapped for {PlayerName}, GUID {ServerGuid}, year {Year}...", playerName, serverGuid, year);
        var calculated = await CalculatePlayerWrappedInternalAsync(playerName, serverGuid, year);
        if (calculated != null)
        {
            await SavePlayerToCacheAsync(playerName, serverGuid, year, calculated);
        }
        return calculated;
    }

    public async Task CrunchAllPlayersWrappedAsync(int year, CancellationToken ct, int? topPlayerCount = null)
    {
        // Explicit default parentContext creates a root activity with a fresh traceId so this
        // crunch job (invoked either from a background service or an admin fire-and-forget
        // Task.Run) never gets attached to an unrelated caller's trace.
        using var activity = ActivitySources.StartWrapped(
            "Wrapped.CrunchAllPlayers", ActivityKind.Internal, parentContext: default);
        activity?.SetTag("wrapped.year", year);

        var activePlayers = topPlayerCount is > 0
            ? await SelectTopPlayersByPlaytimeAsync(year, topPlayerCount.Value, ct)
            : await SelectConfiguredPlayersAsync(year, ct);

        if (activePlayers == null)
        {
            activity?.SetTag("wrapped.result", "skipped_no_players_configured");
            return;
        }

        activity?.SetTag("wrapped.player_server_pair_count", activePlayers.Count);
        logger.LogInformation("Starting pre-computation of Wrapped data for {Count} active player-server pairs for year {Year}", activePlayers.Count, year);

        // Build the shared population snapshot before fanning out, so workers don't race to
        // build it and every player's ranks come from one consistent view of the year.
        await GetPopulationStatsAsync(year, ct);

        var parallelism = GetCrunchParallelism();
        activity?.SetTag("wrapped.crunch_parallelism", parallelism);

        // A Wrapped calculation emits ~15 spans and ~20 EF command logs. That is the right level
        // of detail for a rehearsal run and unusable for a full one — 30k players would be around
        // half a million spans and 600k log events, burying everything else in Seq. Above the
        // limit, per-player detail is dropped and the job-level spans plus the progress logs carry
        // the run.
        var tracePlayerLimit = configuration.GetValue<int?>("PlayerWrapped:TracePlayerLimit") ?? 250;
        var suppressPlayerTracing = activePlayers.Count > tracePlayerLimit;
        activity?.SetTag("wrapped.per_player_tracing", !suppressPlayerTracing);

        if (suppressPlayerTracing)
        {
            // Recognised by the Serilog filter in Program.cs, which walks Activity.Current and its
            // parents. With the per-player spans gone, Activity.Current during the work is this
            // job span, so the tag is found and EF command logging is suppressed for the run.
            activity?.SetTag("bulk_operation", "true");
            logger.LogInformation(
                "Per-player Wrapped tracing disabled for this run ({Count} players > limit {Limit}); job-level spans and progress logs only",
                activePlayers.Count, tracePlayerLimit);
        }

        // Progress and throughput are logged as the run proceeds rather than only at the end:
        // a 30k-player run is long enough that "is it moving, and will it finish tonight" needs
        // answering while it is still going.
        var runSw = Stopwatch.StartNew();
        int completed = 0;
        int failures = 0;
        int progressEvery = Math.Max(25, activePlayers.Count / 20);

        await RunCrunchWorkAsync(
            activePlayers,
            parallelism,
            async (playerName, service, ct2) =>
            {
                // Set per item rather than once around the loop: AsyncLocal follows each worker's
                // own async flow, so this is what makes it apply to every span the calculation
                // starts underneath.
                ActivitySources.SuppressWrappedTracing = suppressPlayerTracing;

                // Fresh trace per player (parentContext: default), not a child of the
                // CrunchAllPlayers root - a crunch run covers many players, and nesting every
                // player's full calculation (all its section/batch/phase sub-spans) into one
                // trace can exceed a trace viewer's per-trace span-count render limit. Each
                // player's trace is still findable by its player.name tag.
                using var playerActivity = ActivitySources.StartWrapped(
                    "Wrapped.CrunchPlayer", ActivityKind.Internal, parentContext: default);
                playerActivity?.SetTag("player.name", playerName);

                try
                {
                    // Global only. The per-server player wrapped had no route linking to it and
                    // doubled the run for output nobody read.
                    await service.CrunchOnePlayerAsync(playerName, "global", year);

                    // One line per player, deliberately outside the tracing suppression above:
                    // it is the only record of *who* was crunched once the per-player spans are
                    // dropped, and one event per player is affordable where ~35 is not.
                    logger.LogInformation("Crunched Player Wrapped for {PlayerName}", playerName);
                }
                catch (Exception ex)
                {
                    Interlocked.Increment(ref failures);
                    playerActivity?.SetStatus(ActivityStatusCode.Error, ex.Message);
                    logger.LogError(ex, "Failed to pre-compute wrapped data for player: {PlayerName}", playerName);
                }

                var done = Interlocked.Increment(ref completed);
                if (done % progressEvery == 0 || done == activePlayers.Count)
                {
                    var perPlayerMs = runSw.Elapsed.TotalMilliseconds / done;
                    var remaining = TimeSpan.FromMilliseconds(perPlayerMs * (activePlayers.Count - done));
                    logger.LogInformation(
                        "Player Wrapped crunch progress: {Done}/{Total} ({PerPlayerMs:F0}ms/player, {Elapsed:hh\\:mm\\:ss} elapsed, ~{Remaining:hh\\:mm\\:ss} remaining, {Failures} failures)",
                        done, activePlayers.Count, perPlayerMs, runSw.Elapsed, remaining, failures);
                }
            },
            ct);

        runSw.Stop();
        var finalPerPlayerMs = activePlayers.Count > 0 ? runSw.Elapsed.TotalMilliseconds / activePlayers.Count : 0;
        activity?.SetTag("wrapped.failure_count", failures);
        activity?.SetTag("wrapped.elapsed_ms", runSw.Elapsed.TotalMilliseconds);
        activity?.SetTag("wrapped.ms_per_player", finalPerPlayerMs);
        logger.LogInformation(
            "Player Wrapped pre-computation finished: {Count} players in {Elapsed:hh\\:mm\\:ss} ({PerPlayerMs:F0}ms/player at parallelism {Parallelism}, {Failures} failures)",
            activePlayers.Count, runSw.Elapsed, finalPerPlayerMs, parallelism, failures);
    }

    /// <summary>
    /// The original selection: an explicit allowlist of names, still gated on having played
    /// enough rounds on an allowed server. Returns null (rather than empty) when nothing is
    /// configured, so the caller can distinguish "not set up" from "nobody qualified".
    /// </summary>
    private async Task<List<string>?> SelectConfiguredPlayersAsync(int year, CancellationToken ct)
    {
        var allowedGuids = GetAllowedGuids();
        var allowedPlayerNames = GetAllowedPlayerNames();

        if (allowedPlayerNames.Count == 0)
        {
            logger.LogWarning("No players configured in PlayerWrapped:AllowedPlayerNames. Skipping Player Wrapped crunching job.");
            return null;
        }

        return await dbContext.PlayerServerStats
            .AsNoTracking()
            .Where(pss => pss.Year == year && allowedGuids.Contains(pss.ServerGuid) && allowedPlayerNames.Contains(pss.PlayerName))
            .GroupBy(pss => pss.PlayerName)
            .Select(g => new { PlayerName = g.Key, Rounds = g.Sum(pss => pss.TotalRounds) })
            .Where(x => x.Rounds >= 20)
            .Select(x => x.PlayerName)
            .ToListAsync(ct);
    }

    /// <summary>
    /// Picks the busiest players of the year by total playtime — the ones with the most data, so
    /// a run measures the expensive end rather than the average. Playtime comes from
    /// PlayerStatsMonthly, which is already aggregated per player per month.
    ///
    /// Ordering is preserved so a partial or interrupted run still covers the busiest first.
    /// </summary>
    private async Task<List<string>> SelectTopPlayersByPlaytimeAsync(int year, int count, CancellationToken ct)
    {
        return await dbContext.PlayerStatsMonthly
            .AsNoTracking()
            .Where(psm => psm.Year == year)
            .GroupBy(psm => psm.PlayerName)
            .Select(g => new { PlayerName = g.Key, PlayTime = g.Sum(psm => psm.TotalPlayTimeMinutes) })
            .OrderByDescending(x => x.PlayTime)
            .Take(count)
            .Select(x => x.PlayerName)
            .ToListAsync(ct);
    }

    /// <summary>
    /// Calculates and caches one player/server pair. Exposed so a crunch worker running in its
    /// own DI scope can drive its own WrappedService instance.
    /// </summary>
    internal async Task CrunchOnePlayerAsync(string playerName, string serverGuid, int year)
    {
        var data = await CalculatePlayerWrappedInternalAsync(playerName, serverGuid, year);
        if (data != null)
        {
            await SavePlayerToCacheAsync(playerName, serverGuid, year, data);
        }
    }

    private int GetCrunchParallelism()
    {
        var configured = configuration.GetValue<int?>("PlayerWrapped:CrunchParallelism");
        // SQLite in WAL mode serves concurrent readers well, so a few workers scale close to
        // linearly; past that they mostly contend for the write lock on the cache table.
        var value = configured ?? 4;
        return Math.Clamp(value, 1, 16);
    }

    /// <summary>
    /// Runs <paramref name="work"/> over every item, giving each worker its own DI scope (and so
    /// its own DbContext and connection). Sharing one DbContext across a 30k-player run meant its
    /// change tracker accumulated every entity ever loaded, and a single context cannot be used
    /// concurrently at all.
    ///
    /// Falls back to running in-place on this instance when no scope factory is available (unit
    /// tests construct the service directly), which keeps the original sequential behaviour.
    /// </summary>
    private async Task RunCrunchWorkAsync<T>(
        IReadOnlyList<T> items,
        int parallelism,
        Func<T, WrappedService, CancellationToken, Task> work,
        CancellationToken ct)
    {
        var scopeFactory = (IServiceScopeFactory?)serviceProvider.GetService(typeof(IServiceScopeFactory));

        if (scopeFactory == null || parallelism <= 1)
        {
            foreach (var item in items)
            {
                if (ct.IsCancellationRequested) break;

                if (scopeFactory == null)
                {
                    await work(item, this, ct);
                }
                else
                {
                    using var scope = scopeFactory.CreateScope();
                    await work(item, ResolveScoped(scope), ct);
                }
            }
            return;
        }

        var queue = new ConcurrentQueue<T>(items);
        var workers = Enumerable.Range(0, parallelism).Select(async _ =>
        {
            while (!ct.IsCancellationRequested && queue.TryDequeue(out var item))
            {
                // A scope per item, not per worker: the point is to bound how much the change
                // tracker and connection state can accumulate.
                using var scope = scopeFactory.CreateScope();
                var scoped = (WrappedService)scope.ServiceProvider.GetRequiredService<IWrappedService>();
                await work(item, scoped, ct);
            }
        });

        await Task.WhenAll(workers);
        return;

        // A scope only helps if it actually yields a distinct WrappedService (and so a distinct
        // DbContext); if the registration is ever swapped for something else, fall back to
        // running in place rather than throwing mid-run.
        WrappedService ResolveScoped(IServiceScope scope) =>
            scope.ServiceProvider.GetRequiredService<IWrappedService>() as WrappedService ?? this;
    }

    public async Task CrunchAllProfilesWrappedAsync(int year, CancellationToken ct)
    {
        // Explicit default parentContext creates a root activity with a fresh traceId, same
        // reasoning as CrunchAllPlayersWrappedAsync above.
        using var activity = ActivitySources.StartWrapped(
            "Wrapped.CrunchAllProfiles", ActivityKind.Internal, parentContext: default);
        activity?.SetTag("wrapped.year", year);

        var aliasNames = await dbContext.UserPlayerNames
            .Select(x => x.PlayerName)
            .Distinct()
            .ToListAsync(ct);

        activity?.SetTag("wrapped.alias_count", aliasNames.Count);
        logger.LogInformation("Starting pre-computation of Profile Wrapped alias data for {Count} aliases for year {Year}", aliasNames.Count, year);

        await GetPopulationStatsAsync(year, ct);

        int failures = 0;
        await RunCrunchWorkAsync(
            aliasNames,
            GetCrunchParallelism(),
            async (alias, service, ct2) =>
            {
                // Fresh trace per alias, same reasoning as Wrapped.CrunchPlayer above.
                using var aliasActivity = ActivitySources.StartWrapped(
                    "Wrapped.CrunchProfileAlias", ActivityKind.Internal, parentContext: default);
                aliasActivity?.SetTag("player.name", alias);

                try
                {
                    await service.CrunchOnePlayerAsync(alias, "global", year);
                }
                catch (Exception ex)
                {
                    Interlocked.Increment(ref failures);
                    aliasActivity?.SetStatus(ActivityStatusCode.Error, ex.Message);
                    logger.LogError(ex, "Failed to pre-compute Profile Wrapped data for alias: {Alias}", alias);
                }
            },
            ct);

        activity?.SetTag("wrapped.failure_count", failures);
        logger.LogInformation("Profile Wrapped alias pre-computation completed successfully ({Failures} failures).", failures);
    }

    public async Task<ProfileWrappedResponseDto?> GetProfileWrappedAsync(int userId, int year = 2026, bool bypassCache = false)
    {
        using var activity = ActivitySources.StartWrapped("Wrapped.GetProfileWrapped");
        activity?.SetTag("user.id", userId);
        activity?.SetTag("wrapped.year", year);

        var aliases = await dbContext.UserPlayerNames
            .Where(x => x.UserId == userId)
            .Select(x => x.PlayerName)
            .ToListAsync();

        activity?.SetTag("wrapped.alias_count", aliases.Count);
        if (aliases.Count == 0) return null;

        // Each alias reuses the existing (already cached) single-player computation as-is —
        // aliases with no activity this year are dropped rather than diluting the aggregate.
        var aliasResults = new List<PlayerWrappedResponseDto>();
        foreach (var alias in aliases)
        {
            var result = await GetPlayerWrappedAsync(alias, "global", year, bypassCache);
            if (result != null && result.YearInNumbers.RoundsPlayed > 0)
            {
                aliasResults.Add(result);
            }
        }

        activity?.SetTag("wrapped.active_alias_count", aliasResults.Count);
        if (aliasResults.Count == 0) return null;

        return MergeProfileWrapped(userId, year, aliasResults);
    }

    private static ProfileWrappedResponseDto MergeProfileWrapped(int userId, int year, List<PlayerWrappedResponseDto> aliasResults)
    {
        var mostActive = aliasResults.OrderByDescending(a => a.YearInNumbers.RoundsPlayed).First();

        var yearInNumbers = MergeYearInNumbers(aliasResults);
        var trend = MergeTrend(aliasResults, mostActive);
        var favouriteMap = MergeFavouriteMap(aliasResults, mostActive);
        var medals = MergeMedals(aliasResults, year);
        var bestMoments = aliasResults
            .SelectMany(a => a.BestMoments)
            .OrderByDescending(m => m.Value)
            .Take(3)
            .ToList();
        var squad = aliasResults
            .SelectMany(a => a.Squad)
            .GroupBy(t => t.Name)
            .Select(g => new PlayerTeammateDto(g.Key, g.Sum(t => t.SharedRounds)))
            .OrderByDescending(t => t.SharedRounds)
            .Take(10)
            .ToList();
        var serverRankings = aliasResults
            .SelectMany(a => a.ServerRankings)
            .GroupBy(r => r.ServerGuid)
            .Select(g => g.OrderBy(r => r.Rank).First())
            .OrderByDescending(r => r.TotalRankedPlayers > 100)
            .ThenBy(r => r.Rank)
            .Take(2)
            .ToList();
        var relations = MergeRelations(aliasResults);
        var bestAliases = MergeBestAliases(aliasResults);
        var aliasCredits = aliasResults
            .Select(a => new ProfileAliasCreditDto(
                a.PlayerName,
                a.YearInNumbers.RoundsPlayed,
                a.YearInNumbers.TotalKills,
                a.YearInNumbers.TotalDeaths,
                a.YearInNumbers.HoursInCombat,
                a.YearInNumbers.KdRatio
            ))
            .OrderByDescending(c => c.RoundsPlayed)
            .ToList();

        var dishonours = MergeDishonours(aliasResults);

        return new ProfileWrappedResponseDto(
            userId,
            year,
            yearInNumbers,
            trend,
            favouriteMap,
            medals,
            bestMoments,
            squad,
            serverRankings,
            relations,
            bestAliases,
            aliasCredits,
            dishonours
        );
    }

    private static PlayerDishonoursDto MergeDishonours(List<PlayerWrappedResponseDto> aliasResults)
    {
        var leastFav = aliasResults
            .Where(a => a.Dishonours?.LeastFavoriteMapByKd != null)
            .Select(a => a.Dishonours!.LeastFavoriteMapByKd!)
            .OrderBy(x => x.Value) // lowest KD ratio
            .FirstOrDefault();

        var lowestKillRate = aliasResults
            .Where(a => a.Dishonours?.LowestKillRateMap != null)
            .Select(a => a.Dishonours!.LowestKillRateMap!)
            .OrderBy(x => x.Value) // lowest kill rate
            .FirstOrDefault();

        var mostLosses = aliasResults
            .Where(a => a.Dishonours?.MostLossesMap != null)
            .Select(a => a.Dishonours!.MostLossesMap!)
            .OrderByDescending(x => x.Value) // highest losses
            .FirstOrDefault();

        var lowestScoreRate = aliasResults
            .Where(a => a.Dishonours?.LowestScoreRateMap != null)
            .Select(a => a.Dishonours!.LowestScoreRateMap!)
            .OrderBy(x => x.Value) // lowest score rate
            .FirstOrDefault();

        var maxDeaths = aliasResults
            .Where(a => a.Dishonours?.MaxDeathsMap != null)
            .Select(a => a.Dishonours!.MaxDeathsMap!)
            .OrderByDescending(x => x.Value) // highest deaths
            .FirstOrDefault();

        return new PlayerDishonoursDto(leastFav, lowestKillRate, mostLosses, lowestScoreRate, maxDeaths);
    }

    private static PlayerYearInNumbersDto MergeYearInNumbers(List<PlayerWrappedResponseDto> aliasResults)
    {
        int roundsPlayed = aliasResults.Sum(a => a.YearInNumbers.RoundsPlayed);
        int totalKills = aliasResults.Sum(a => a.YearInNumbers.TotalKills);
        int totalDeaths = aliasResults.Sum(a => a.YearInNumbers.TotalDeaths);
        double hoursInCombat = aliasResults.Sum(a => a.YearInNumbers.HoursInCombat);
        double kdRatio = totalDeaths > 0 ? Math.Round((double)totalKills / totalDeaths, 2) : totalKills;

        return new PlayerYearInNumbersDto(
            roundsPlayed,
            totalKills,
            totalDeaths,
            Math.Round(hoursInCombat, 1),
            kdRatio,
            aliasResults.Min(a => a.YearInNumbers.ServerRank),
            aliasResults.Min(a => a.YearInNumbers.KillsRank),
            aliasResults.Min(a => a.YearInNumbers.PlacementsRank),
            aliasResults.Max(a => a.YearInNumbers.RoundsPercentile),
            aliasResults.Max(a => a.YearInNumbers.KillsPercentile),
            aliasResults.Max(a => a.YearInNumbers.PlayTimePercentile),
            aliasResults.Max(a => a.YearInNumbers.KdPercentile)
        );
    }

    private static PlayerTrendDto MergeTrend(List<PlayerWrappedResponseDto> aliasResults, PlayerWrappedResponseDto mostActive)
    {
        // Monthly KD/kill-rate are pre-computed ratios per alias (no raw monthly kill/death
        // counts survive in the DTO), so the closest we can get without re-querying is a
        // kills-weighted average across aliases for each month.
        var monthlyKDs = new List<double>();
        var monthlyKillRates = new List<double>();
        for (int m = 0; m < 12; m++)
        {
            double weight = aliasResults.Sum(a => (double)a.YearInNumbers.TotalKills);
            if (weight > 0)
            {
                monthlyKDs.Add(Math.Round(aliasResults.Sum(a => a.Trend.MonthlyKDs[m] * a.YearInNumbers.TotalKills) / weight, 2));
                monthlyKillRates.Add(Math.Round(aliasResults.Sum(a => a.Trend.MonthlyKillRates[m] * a.YearInNumbers.TotalKills) / weight, 2));
            }
            else
            {
                monthlyKDs.Add(0.0);
                monthlyKillRates.Add(0.0);
            }
        }

        return new PlayerTrendDto(monthlyKDs, monthlyKillRates, mostActive.Trend.TopMaps);
    }

    private static PlayerFavouriteMapDto MergeFavouriteMap(List<PlayerWrappedResponseDto> aliasResults, PlayerWrappedResponseDto mostActive)
    {
        var mapRounds = aliasResults
            .SelectMany(a => a.FavouriteMap.TopMaps5)
            .GroupBy(m => m.MapName)
            .Select(g => new { MapName = g.Key, Rounds = g.Sum(m => m.Rounds) })
            .OrderByDescending(x => x.Rounds)
            .ToList();

        var totalRounds = mapRounds.Take(5).Sum(x => x.Rounds);
        var topMaps5 = mapRounds.Take(5).Select((m, idx) => new PlayerMapProgressDto(
            m.MapName,
            m.Rounds,
            totalRounds > 0 ? Math.Round(m.Rounds * 100.0 / totalRounds, 1) : 0.0,
            idx == 0 ? "var(--mm-kd-elite)" : "var(--mm-accent)"
        )).ToList();

        var topMap = mapRounds.FirstOrDefault();
        var topMapName = topMap?.MapName ?? "";

        // Per-map kills/deaths/score are only available on the alias(es) for which this map
        // was already their own favourite map — sum across those, since finer per-map
        // breakdowns for every alias aren't exposed by the per-alias DTO.
        var contributing = aliasResults.Where(a => a.FavouriteMap.MapName == topMapName).ToList();
        if (contributing.Count == 0) contributing = new List<PlayerWrappedResponseDto> { mostActive };

        int kills = contributing.Sum(a => a.FavouriteMap.TotalKills);
        int deaths = contributing.Sum(a => a.FavouriteMap.TotalDeaths);
        int score = contributing.Sum(a => a.FavouriteMap.TotalScore);
        double playTimeMinutes = contributing.Sum(a => a.FavouriteMap.PlayTimeMinutes);
        double kdRatio = deaths > 0 ? Math.Round((double)kills / deaths, 2) : kills;

        var roundsForWinRate = contributing.Sum(a => a.FavouriteMap.Rounds);
        double winRate = roundsForWinRate > 0
            ? Math.Round(contributing.Sum(a => a.FavouriteMap.WinRate * a.FavouriteMap.Rounds) / roundsForWinRate, 2)
            : 0.0;

        double playerKPM = playTimeMinutes > 0 ? kills / playTimeMinutes : 0.0;
        double globalKPM = mostActive.FavouriteMap.GlobalKPM;
        double kpmMultiplier = globalKPM > 0 ? playerKPM / globalKPM : 0.0;

        return new PlayerFavouriteMapDto(
            topMapName,
            topMap?.Rounds ?? 0,
            winRate,
            topMaps5,
            mostActive.FavouriteMap.HomeServerName,
            mostActive.FavouriteMap.HomeServerLocation,
            Math.Round(playerKPM, 3),
            Math.Round(globalKPM, 3),
            Math.Round(kpmMultiplier, 2),
            kills,
            deaths,
            kdRatio,
            score,
            playTimeMinutes
        );
    }

    private static PlayerMedalsDto MergeMedals(List<PlayerWrappedResponseDto> aliasResults, int year)
    {
        int killStreaks25 = aliasResults.Sum(a => a.Medals.KillStreaks25);
        int podiumFinishes = aliasResults.Sum(a => a.Medals.PodiumFinishes);
        int bestStreak = aliasResults.Max(a => a.Medals.BestStreak);

        var bestBadgeAlias = aliasResults
            .OrderByDescending(a => GetTierWeight(a.Medals.EliteWarriorTier.Replace(" TIER", "")))
            .First();

        int totalMilestones = aliasResults.Sum(a =>
        {
            var match = System.Text.RegularExpressions.Regex.Match(a.Medals.LifetimeMilestoneText, @"\d+");
            return match.Success ? int.Parse(match.Value) : 0;
        });
        string lifetimeMilestoneText = $"CROSSED {totalMilestones} GLOBAL LIFETIME MILESTONES IN {year}";

        var achievementTypes = aliasResults
            .SelectMany(a => a.Medals.AchievementTypes)
            .GroupBy(t => t.Type)
            .Select(g => new PlayerAchievementTypeCountDto(g.Key, g.Sum(t => t.Count)))
            .OrderByDescending(t => t.Count)
            .ToList();

        var achievementsBreakdown = aliasResults
            .SelectMany(a => a.Medals.AchievementsBreakdown)
            .GroupBy(a => a.AchievementId)
            .Select(g =>
            {
                var best = g.OrderByDescending(a => GetTierWeight(a.Tier)).First();
                return new PlayerAchievementCountDto(best.AchievementId, best.Name, best.Type, best.Tier, g.Sum(a => a.Count));
            })
            .OrderByDescending(a => a.Count)
            .ToList();

        return new PlayerMedalsDto(
            killStreaks25,
            podiumFinishes,
            bestBadgeAlias.Medals.EliteWarriorBadgeName,
            bestBadgeAlias.Medals.EliteWarriorTier,
            bestStreak,
            lifetimeMilestoneText,
            achievementTypes,
            achievementsBreakdown
        );
    }

    private static PlayerRelationsDto MergeRelations(List<PlayerWrappedResponseDto> aliasResults)
    {
        var wins = new Dictionary<string, int>();
        var losses = new Dictionary<string, int>();

        foreach (var a in aliasResults)
        {
            var r = a.Relations;
            if (r.LuckyCharmName != null) wins[r.LuckyCharmName] = wins.GetValueOrDefault(r.LuckyCharmName) + (r.LuckyCharmWins ?? 0);
            if (r.TwoFaceName != null) wins[r.TwoFaceName] = wins.GetValueOrDefault(r.TwoFaceName) + (r.TwoFaceWins ?? 0);
            if (r.ArchNemesisName != null) losses[r.ArchNemesisName] = losses.GetValueOrDefault(r.ArchNemesisName) + (r.ArchNemesisLosses ?? 0);
            if (r.TwoFaceName != null) losses[r.TwoFaceName] = losses.GetValueOrDefault(r.TwoFaceName) + (r.TwoFaceLosses ?? 0);
        }

        var topCharm = wins.OrderByDescending(x => x.Value).FirstOrDefault();
        var topNemesis = losses.OrderByDescending(x => x.Value).FirstOrDefault();

        if (topCharm.Key != null && topNemesis.Key != null && topCharm.Key == topNemesis.Key && topCharm.Value >= 3 && topNemesis.Value >= 3)
        {
            return new PlayerRelationsDto(null, null, null, null, topCharm.Key, topCharm.Value, topNemesis.Value);
        }

        string? luckyCharmName = null;
        int? luckyCharmWins = null;
        string? archNemesisName = null;
        int? archNemesisLosses = null;

        if (topCharm.Key != null && topCharm.Value >= 2)
        {
            luckyCharmName = topCharm.Key;
            luckyCharmWins = topCharm.Value;
        }
        if (topNemesis.Key != null && topNemesis.Value >= 2)
        {
            archNemesisName = topNemesis.Key;
            archNemesisLosses = topNemesis.Value;
        }

        return new PlayerRelationsDto(luckyCharmName, luckyCharmWins, archNemesisName, archNemesisLosses, null, null, null);
    }

    private static ProfileBestAliasesDto MergeBestAliases(List<PlayerWrappedResponseDto> aliasResults)
    {
        var bestKd = aliasResults.OrderByDescending(a => a.YearInNumbers.KdRatio).First();

        // Kills per round — matches this feature's own "Kills/Rd" convention (see the
        // HIGHEST KILL RATE map stat above), not the kills-per-minute metric used elsewhere.
        var bestKillRate = aliasResults
            .OrderByDescending(a => a.YearInNumbers.RoundsPlayed > 0 ? (double)a.YearInNumbers.TotalKills / a.YearInNumbers.RoundsPlayed : 0.0)
            .First();
        double bestKillRateValue = bestKillRate.YearInNumbers.RoundsPlayed > 0
            ? Math.Round((double)bestKillRate.YearInNumbers.TotalKills / bestKillRate.YearInNumbers.RoundsPlayed, 2)
            : 0.0;

        var bestMapKd = aliasResults.OrderByDescending(a => a.FavouriteMap.KdRatio).First();

        return new ProfileBestAliasesDto(
            bestKd.PlayerName,
            bestKd.YearInNumbers.KdRatio,
            bestKillRate.PlayerName,
            bestKillRateValue,
            bestMapKd.FavouriteMap.MapName,
            bestMapKd.FavouriteMap.KdRatio
        );
    }

    private async Task SavePlayerToCacheAsync(string playerName, string serverGuid, int year, PlayerWrappedResponseDto dto)
    {
        using var activity = ActivitySources.StartWrapped("Wrapped.SavePlayerCache");
        activity?.SetTag("player.name", playerName);
        activity?.SetTag("server.guid", serverGuid);
        activity?.SetTag("wrapped.year", year);

        var jsonData = JsonSerializer.Serialize(dto, JsonOptions);
        var existing = await dbContext.PlayerWrappedCaches
            .FirstOrDefaultAsync(c => c.PlayerName == playerName && c.ServerGuid == serverGuid && c.Year == year);

        if (existing != null)
        {
            existing.JsonData = jsonData;
            existing.CalculatedAt = SystemClock.Instance.GetCurrentInstant();
        }
        else
        {
            dbContext.PlayerWrappedCaches.Add(new PlayerWrappedCache
            {
                PlayerName = playerName,
                ServerGuid = serverGuid,
                Year = year,
                JsonData = jsonData,
                CalculatedAt = SystemClock.Instance.GetCurrentInstant()
            });
        }
        await dbContext.SaveChangesAsync();
    }

    private record StreakInstanceDto(int Streak, string MapName, Instant Date, string RoundId);

    /// <summary>
    /// A player's per-map totals for the year. Shared by the Trend, Favourite Map and Dishonours
    /// sections so PlayerMapStats is aggregated once per calculation.
    /// </summary>
    private record MapAggregate(
        string MapName,
        int TotalRounds,
        double TotalPlayTimeMinutes,
        int TotalKills,
        int TotalDeaths,
        int TotalScore);

    private async Task<PlayerWrappedResponseDto?> CalculatePlayerWrappedInternalAsync(string playerName, string serverGuid, int year)
    {
        using var activity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped");
        activity?.SetTag("player.name", playerName);
        activity?.SetTag("server.guid", serverGuid);
        activity?.SetTag("wrapped.year", year);

        var startYear = new DateTime(year, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        var endYear = new DateTime(year + 1, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        var startInstant = Instant.FromDateTimeUtc(startYear);
        var endInstant = Instant.FromDateTimeUtc(endYear);

        string serverName = "Global (All Servers)";
        if (serverGuid != "global")
        {
            var server = await dbContext.Servers.AsNoTracking().FirstOrDefaultAsync(s => s.Guid == serverGuid);
            if (server == null) return null;
            serverName = server.Name;
        }

        var population = await GetPopulationStatsAsync(year);

        // Kicked off here rather than at the Squad section below. Neo4j has its own driver and
        // connection, so it is the one part of this calculation that can genuinely overlap the
        // SQLite work instead of adding to it — uncached it costs ~580ms, which is more than
        // every SQLite section combined. Everything else shares one DbContext (not thread-safe)
        // and one connection, so it stays sequential.
        //
        // Started after the early return above, so the task is always awaited.
        var squadTask = _relationshipService?.GetMostFrequentCoPlayersAsync(playerName, limit: 10);

        // 1. Year in Numbers
        var playerYearInNumbersActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.YearInNumbers");
        var serverStatsQuery = dbContext.PlayerServerStats
            .AsNoTracking()
            .Where(pss => pss.PlayerName == playerName && pss.Year == year);

        if (serverGuid != "global")
        {
            serverStatsQuery = serverStatsQuery.Where(pss => pss.ServerGuid == serverGuid);
        }

        var serverStats = await serverStatsQuery.ToListAsync();

        int roundsPlayed = serverStats.Sum(s => s.TotalRounds);
        int totalKills = serverStats.Sum(s => s.TotalKills);
        int totalDeaths = serverStats.Sum(s => s.TotalDeaths);
        double hoursInCombat = serverStats.Sum(s => s.TotalPlayTimeMinutes) / 60.0;
        double kdRatio = totalDeaths > 0 ? Math.Round((double)totalKills / totalDeaths, 2) : totalKills;

        // Ranks and percentiles are all "how many players beat this number" against the same
        // year-wide population, so they come from the shared snapshot rather than one
        // whole-table GROUP BY apiece. Ranks are competition ranks (ties share a place).
        int serverRank = 1;
        if (roundsPlayed > 0)
        {
            var playerTotalScore = serverStats.Sum(s => s.TotalScore);
            var scoresAsc = serverGuid != "global"
                ? population.ServerScoresAsc.GetValueOrDefault(serverGuid, [])
                : population.GlobalScoresAsc;
            serverRank = WrappedPopulationStats.CountGreater(scoresAsc, playerTotalScore) + 1;
        }

        int killsRank = 1;
        if (totalKills > 0)
        {
            var killsAsc = serverGuid != "global"
                ? population.ServerKillsAsc.GetValueOrDefault(serverGuid, [])
                : population.GlobalKillsAsc;
            killsRank = WrappedPopulationStats.CountGreater(killsAsc, totalKills) + 1;
        }

        int playerPlacements = serverGuid != "global"
            ? population.PlayerPlacementsByServer.GetValueOrDefault(
                WrappedPopulationStats.ServerPlayerKey(serverGuid, playerName))
            : population.PlayerPlacementTotals.GetValueOrDefault(playerName);

        int placementsRank = 1;
        if (playerPlacements > 0)
        {
            var placementsAsc = serverGuid != "global"
                ? population.ServerPlacementCountsAsc.GetValueOrDefault(serverGuid, [])
                : population.GlobalPlacementCountsAsc;
            placementsRank = WrappedPopulationStats.CountGreater(placementsAsc, playerPlacements) + 1;
        }

        double roundsPercentile = 0.0;
        double killsPercentile = 0.0;
        double playtimePercentile = 0.0;
        double kdPercentile = 0.0;

        if (roundsPlayed > 0)
        {
            // The rounds/kills/playtime percentiles all share one cohort (players with >= 5
            // rounds this year); K/D has a stricter one (>= 5 rounds and >= 20 kills).
            var cohort = population.EligiblePlayerCount;
            roundsPercentile = WrappedPopulationStats.Percentile(population.EligibleRoundsAsc, roundsPlayed, cohort);
            killsPercentile = WrappedPopulationStats.Percentile(population.EligibleKillsAsc, totalKills, cohort);
            playtimePercentile = WrappedPopulationStats.Percentile(population.EligiblePlaytimeAsc, hoursInCombat * 60.0, cohort);

            if (totalKills >= 20)
            {
                kdPercentile = WrappedPopulationStats.Percentile(
                    population.EligibleKdAsc, kdRatio, population.KdEligiblePlayerCount);
            }
        }

        var yearInNumbers = new PlayerYearInNumbersDto(
            roundsPlayed, 
            totalKills, 
            totalDeaths, 
            Math.Round(hoursInCombat, 1), 
            kdRatio, 
            serverRank, 
            killsRank, 
            placementsRank,
            Math.Round(roundsPercentile, 2),
            Math.Round(killsPercentile, 2),
            Math.Round(playtimePercentile, 2),
            Math.Round(kdPercentile, 2)
        );
        playerYearInNumbersActivity?.Dispose();

        // 2. Trend
        var trendActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.Trend");
        List<double> monthlyKDs = new();
        List<double> monthlyKillRates = new();

        if (serverGuid != "global")
        {
            var sessionStats = await dbContext.PlayerSessions
                .AsNoTracking()
                .Where(ps => ps.PlayerName == playerName && ps.ServerGuid == serverGuid && ps.StartTime >= startYear && ps.StartTime < endYear && !ps.IsDeleted)
                .GroupBy(ps => ps.StartTime.Month)
                .Select(g => new {
                    Month = g.Key,
                    Kills = g.Sum(ps => ps.TotalKills),
                    Deaths = g.Sum(ps => ps.TotalDeaths),
                    Rounds = g.Count()
                })
                .ToListAsync();

            for (int m = 1; m <= 12; m++)
            {
                var monthStat = sessionStats.FirstOrDefault(s => s.Month == m);
                if (monthStat != null && monthStat.Rounds > 0)
                {
                    double kd = monthStat.Deaths > 0 ? Math.Round((double)monthStat.Kills / monthStat.Deaths, 2) : monthStat.Kills;
                    double kr = Math.Round((double)monthStat.Kills / monthStat.Rounds, 2);
                    monthlyKDs.Add(kd);
                    monthlyKillRates.Add(kr);
                }
                else
                {
                    monthlyKDs.Add(0.0);
                    monthlyKillRates.Add(0.0);
                }
            }
        }
        else
        {
            var monthlyStats = await dbContext.PlayerStatsMonthly
                .AsNoTracking()
                .Where(psm => psm.PlayerName == playerName && psm.Year == year)
                .OrderBy(psm => psm.Month)
                .ToListAsync();

            for (int m = 1; m <= 12; m++)
            {
                var monthStat = monthlyStats.FirstOrDefault(s => s.Month == m);
                monthlyKDs.Add(monthStat?.KdRatio ?? 0.0);
                monthlyKillRates.Add(monthStat?.KillRate ?? 0.0);
            }
        }

        var mapStatsQuery = dbContext.PlayerMapStats
            .AsNoTracking()
            .Where(pms => pms.PlayerName == playerName && pms.Year == year);

        if (serverGuid != "global")
        {
            mapStatsQuery = mapStatsQuery.Where(pms => pms.ServerGuid == serverGuid);
        }
        else
        {
            mapStatsQuery = mapStatsQuery.Where(pms => pms.ServerGuid == PlayerMapStats.GlobalServerGuid);
        }

        // One aggregation feeds both Trend and Favourite Map below. These used to be two
        // separate round trips over the same rows differing only by a PlayTime column and a
        // top-5 ordering, and this is the single most expensive query in the whole calculation.
        var mapStats = await mapStatsQuery
            .GroupBy(pms => pms.MapName)
            .Select(g => new MapAggregate(
                g.Key,
                g.Sum(pms => pms.TotalRounds),
                g.Sum(pms => pms.TotalPlayTimeMinutes),
                g.Sum(pms => pms.TotalKills),
                g.Sum(pms => pms.TotalDeaths),
                g.Sum(pms => pms.TotalScore)
            ))
            .ToListAsync();

        var topMaps = new List<PlayerMapRankDto>();

        // 1. Most Kills Map
        var mostKillsMap = mapStats.OrderByDescending(x => x.TotalKills).FirstOrDefault();
        if (mostKillsMap != null && mostKillsMap.TotalKills > 0)
        {
            topMaps.Add(new PlayerMapRankDto("MOST KILLS", mostKillsMap.MapName, $"{mostKillsMap.TotalKills:N0} Kills"));
        }

        // 2. Highest K/D Map (min 3 rounds if any map has >=3 rounds, else >=1 round)
        var kdEligible = mapStats.Where(x => x.TotalRounds >= 3).ToList();
        if (!kdEligible.Any()) kdEligible = mapStats;
        var highestKDMap = kdEligible
            .Select(x => new {
                x.MapName,
                KD = x.TotalDeaths > 0 ? (double)x.TotalKills / x.TotalDeaths : x.TotalKills
            })
            .OrderByDescending(x => x.KD)
            .FirstOrDefault();
        if (highestKDMap != null && highestKDMap.KD > 0)
        {
            topMaps.Add(new PlayerMapRankDto("HIGHEST K/D", highestKDMap.MapName, $"{highestKDMap.KD:F2} K/D"));
        }

        // 3. Highest Kill Rate Map (min 3 rounds if any map has >=3 rounds, else >=1 round)
        var krEligible = mapStats.Where(x => x.TotalRounds >= 3).ToList();
        if (!krEligible.Any()) krEligible = mapStats;
        var highestKRMap = krEligible
            .Select(x => new {
                x.MapName,
                KR = x.TotalRounds > 0 ? (double)x.TotalKills / x.TotalRounds : 0
            })
            .OrderByDescending(x => x.KR)
            .FirstOrDefault();
        if (highestKRMap != null && highestKRMap.KR > 0)
        {
            topMaps.Add(new PlayerMapRankDto("HIGHEST KILL RATE", highestKRMap.MapName, $"{highestKRMap.KR:F1} Kills/Rd"));
        }

        var trend = new PlayerTrendDto(monthlyKDs, monthlyKillRates, topMaps);
        trendActivity?.Dispose();

        // 3. Favourite Map
        var favouriteMapActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.FavouriteMap");
        var top5MapsData = mapStats
            .OrderByDescending(x => x.TotalRounds)
            .Take(5)
            .ToList();

        var totalPlayTime = top5MapsData.Sum(m => m.TotalPlayTimeMinutes);
        var topMaps5 = top5MapsData.Select((m, idx) => new PlayerMapProgressDto(
            m.MapName,
            m.TotalRounds,
            totalPlayTime > 0 ? Math.Round(m.TotalPlayTimeMinutes * 100.0 / totalPlayTime, 1) : 0.0,
            idx == 0 ? "var(--mm-kd-elite)" : "var(--mm-accent)"
        )).ToList();

        var favMap = topMaps5.FirstOrDefault();
        double winRate = 0.0;
        if (favMap != null)
        {
            var winsQuery = dbContext.PlayerAchievements
                .AsNoTracking()
                .Where(pa => pa.PlayerName == playerName && (pa.AchievementId == "team_victory" || pa.AchievementId == "team_victory_switched") && pa.MapName == favMap.MapName && pa.AchievedAt >= startInstant && pa.AchievedAt < endInstant);

            if (serverGuid != "global")
            {
                winsQuery = winsQuery.Where(pa => pa.ServerGuid == serverGuid);
            }

            var wins = await winsQuery.CountAsync();
            winRate = favMap.Rounds > 0 ? Math.Round((double)wins / favMap.Rounds, 2) : 0.0;
        }

        string homeServerName = serverName;
        string homeServerLocation = "FRANKFURT";
        if (serverGuid == "global" && serverStats.Count > 0)
        {
            var topServerGuid = serverStats.OrderByDescending(s => s.TotalPlayTimeMinutes).First().ServerGuid;
            var topServer = await dbContext.Servers.AsNoTracking().FirstOrDefaultAsync(s => s.Guid == topServerGuid);
            if (topServer != null)
            {
                homeServerName = topServer.Name;
                homeServerLocation = !string.IsNullOrEmpty(topServer.Timezone) ? topServer.Timezone.Split('/').Last().ToUpper().Replace("_", " ") : "FRANKFURT";
            }
        }
        else if (serverGuid != "global")
        {
            var server = await dbContext.Servers.AsNoTracking().FirstOrDefaultAsync(s => s.Guid == serverGuid);
            if (server != null && !string.IsNullOrEmpty(server.Timezone))
            {
                homeServerLocation = server.Timezone.Split('/').Last().ToUpper().Replace("_", " ");
            }
        }

        double playerKPM = 0.0;
        double globalKPM = 0.0;
        double kpmMultiplier = 0.0;

        string favMapName = favMap?.MapName ?? "";
        if (!string.IsNullOrEmpty(favMapName))
        {
            var connection = dbContext.Database.GetDbConnection();
            bool wasClosed = connection.State == System.Data.ConnectionState.Closed;
            if (wasClosed) await connection.OpenAsync();

            try
            {
                await using (var cmd = connection.CreateCommand())
                {
                    cmd.CommandText = @"
                        SELECT 
                            (CAST(SUM(pms.TotalKills) AS REAL) / SUM(pms.TotalPlayTimeMinutes)) as PlayerKPM,
                            COALESCE(mga.AvgKillRate, 0.0) as GlobalKPM
                        FROM PlayerMapStats pms
                        LEFT JOIN MapGlobalAverages mga ON pms.MapName = mga.MapName
                        WHERE pms.PlayerName = $playerName 
                          AND pms.MapName = $mapName 
                          AND pms.Year = $year
                          AND pms.TotalPlayTimeMinutes > 0
                        GROUP BY pms.MapName, mga.AvgKillRate";
                    
                    var pPlayer = cmd.CreateParameter(); pPlayer.ParameterName = "$playerName"; pPlayer.Value = playerName; cmd.Parameters.Add(pPlayer);
                    var pMap = cmd.CreateParameter(); pMap.ParameterName = "$mapName"; pMap.Value = favMapName; cmd.Parameters.Add(pMap);
                    var pYear = cmd.CreateParameter(); pYear.ParameterName = "$year"; pYear.Value = year; cmd.Parameters.Add(pYear);

                    await using (var reader = await cmd.ExecuteReaderAsync())
                    {
                        if (await reader.ReadAsync())
                        {
                            playerKPM = reader.IsDBNull(0) ? 0.0 : reader.GetDouble(0);
                            globalKPM = reader.IsDBNull(1) ? 0.0 : reader.GetDouble(1);
                            if (globalKPM > 0.0)
                            {
                                kpmMultiplier = playerKPM / globalKPM;
                            }
                        }
                    }
                }
            }
            finally
            {
                if (wasClosed) await connection.CloseAsync();
            }
        }

        var favMapData = top5MapsData.FirstOrDefault();
        int favMapKills = favMapData?.TotalKills ?? 0;
        int favMapDeaths = favMapData?.TotalDeaths ?? 0;
        double favMapKdRatio = favMapDeaths > 0 ? Math.Round((double)favMapKills / favMapDeaths, 2) : favMapKills;
        int favMapScore = favMapData?.TotalScore ?? 0;
        double favMapPlayTime = favMapData?.TotalPlayTimeMinutes ?? 0.0;

        var favouriteMap = new PlayerFavouriteMapDto(
            favMap?.MapName ?? "",
            favMap?.Rounds ?? 0,
            winRate,
            topMaps5,
            homeServerName,
            homeServerLocation,
            Math.Round(playerKPM, 3),
            Math.Round(globalKPM, 3),
            Math.Round(kpmMultiplier, 2),
            favMapKills,
            favMapDeaths,
            favMapKdRatio,
            favMapScore,
            favMapPlayTime
        );
        favouriteMapActivity?.Dispose();

        // 4. Medals
        var medalsActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.Medals");
        var achievementQuery = dbContext.PlayerAchievements
            .AsNoTracking()
            .Where(pa => pa.PlayerName == playerName && pa.AchievedAt >= startInstant && pa.AchievedAt < endInstant);

        if (serverGuid != "global")
        {
            achievementQuery = achievementQuery.Where(pa => pa.ServerGuid == serverGuid);
        }

        var playerAchievements = await achievementQuery.ToListAsync();

        int killStreaks25 = playerAchievements.Count(pa => pa.AchievementId.StartsWith("kill_streak_"));
        int podiumFinishes = playerAchievements.Count(pa => pa.AchievementId == "round_placement_1");

        var allMilestones = playerAchievements
            .Where(pa => pa.AchievementType == "milestone" || pa.AchievementId.StartsWith("total_kills_") || pa.AchievementId.StartsWith("total_score_") || pa.AchievementId.StartsWith("milestone_playtime_") || pa.AchievementId.Contains("legend"))
            .ToList();

        var topPrestigious = allMilestones
            .OrderByDescending(pa => GetPrestigeWeight(pa.AchievementId))
            .ThenBy(pa => pa.AchievedAt)
            .FirstOrDefault();

        string eliteWarriorBadgeName = "ELITE WARRIOR";
        string eliteWarriorTier = "LEGEND TIER";
        if (topPrestigious != null)
        {
            eliteWarriorBadgeName = topPrestigious.AchievementName;
            eliteWarriorTier = topPrestigious.Tier.ToUpper() + " TIER";
        }

        var streakAchievements = playerAchievements.Where(pa => pa.AchievementId.StartsWith("kill_streak_")).ToList();
        int bestStreak = 0;
        StreakInstanceDto? bestStreakInfo = null;
        var resolvedStreaks = new List<StreakInstanceDto>();

        if (streakAchievements.Count > 0)
        {
            resolvedStreaks = streakAchievements
                .Select(s => new StreakInstanceDto(
                    WrappedPopulationStatsBuilder.ResolveStreakValue(s.AchievementId, s.Metadata),
                    s.MapName,
                    s.AchievedAt,
                    s.RoundId))
                .OrderByDescending(x => x.Streak)
                .ToList();

            var topStreak = resolvedStreaks.FirstOrDefault();
            if (topStreak != null)
            {
                bestStreak = topStreak.Streak;
                bestStreakInfo = topStreak;
            }
        }

        int totalMilestonesCrossed = allMilestones.Count;
        string lifetimeMilestoneText = $"CROSSED {totalMilestonesCrossed} LIFETIME MILESTONES ON THIS SERVER IN {year}";
        if (serverGuid == "global")
        {
            lifetimeMilestoneText = $"CROSSED {totalMilestonesCrossed} GLOBAL LIFETIME MILESTONES IN {year}";
        }

        var achievementTypes = playerAchievements
            .GroupBy(pa => pa.AchievementType)
            .Select(g => {
                string friendlyType = g.Key switch {
                    "kill_streak" => "Kill Streaks",
                    "badge" => "Badges",
                    "milestone" => "Milestones",
                    _ => string.IsNullOrEmpty(g.Key) ? "Other" : g.Key
                };
                return new PlayerAchievementTypeCountDto(friendlyType, g.Count());
            })
            .OrderByDescending(x => x.Count)
            .ToList();

        var achievementsBreakdown = playerAchievements
            .Select(pa => {
                if (pa.AchievementId == "team_victory_switched")
                {
                    return new PlayerAchievement
                    {
                        Id = pa.Id,
                        PlayerName = pa.PlayerName,
                        AchievementType = "team_victory",
                        AchievementId = "team_victory",
                        AchievementName = "Team Victory",
                        Tier = pa.Tier,
                        Value = pa.Value,
                        AchievedAt = pa.AchievedAt,
                        ProcessedAt = pa.ProcessedAt,
                        ServerGuid = pa.ServerGuid,
                        MapName = pa.MapName,
                        RoundId = pa.RoundId,
                        Metadata = pa.Metadata,
                        Game = pa.Game,
                        Version = pa.Version
                    };
                }
                return pa;
            })
            .GroupBy(pa => new { pa.AchievementId, pa.AchievementName, pa.AchievementType })
            .Select(g => {
                var highestTier = g
                    .Select(pa => pa.Tier)
                    .OrderByDescending(t => GetTierWeight(t))
                    .FirstOrDefault();

                return new PlayerAchievementCountDto(
                    g.Key.AchievementId,
                    g.Key.AchievementName ?? g.Key.AchievementId,
                    string.IsNullOrEmpty(g.Key.AchievementType) ? "Other" : g.Key.AchievementType,
                    string.IsNullOrEmpty(highestTier) ? "Bronze" : highestTier,
                    g.Count()
                );
            })
            .OrderByDescending(x => x.Count)
            .ToList();

        var medals = new PlayerMedalsDto(
            killStreaks25,
            podiumFinishes,
            eliteWarriorBadgeName,
            eliteWarriorTier,
            bestStreak,
            lifetimeMilestoneText,
            achievementTypes,
            achievementsBreakdown
        );
        medalsActivity?.Dispose();

        // 5. Best Moments (Streak, Score, Kills)
        var bestMomentsActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.BestMoments");
        var bestMoments = new List<PlayerBestMomentDto>();

        // (1) Best Streak
        if (resolvedStreaks.Count > 0)
        {
            var streakInfo = resolvedStreaks.First();
            int estDuration = 0;
            var observations = await dbContext.PlayerObservations
                .AsNoTracking()
                .Where(po => po.Session.PlayerName == playerName && po.Session.RoundId == streakInfo.RoundId)
                .OrderBy(po => po.Timestamp)
                .Select(po => po.Timestamp)
                .ToListAsync();

            if (observations.Count >= 2)
            {
                var dur = observations.Last() - observations.First();
                estDuration = (int)dur.TotalMinutes;
            }
            if (estDuration <= 0) estDuration = 11;

            // Was: load every kill-streak achievement in the year for every player, JSON-parse
            // each one and sort the lot - per player - just to find one position. The same
            // leaderboard now comes from the shared snapshot as a sorted array of streak values.
            var streakLeaderboard = serverGuid != "global"
                ? population.ServerStreakValuesAsc.GetValueOrDefault(serverGuid, [])
                : population.GlobalStreakValuesAsc;
            int serverStreakRank = WrappedPopulationStats.CountGreater(streakLeaderboard, streakInfo.Streak) + 1;

            bestMoments.Add(new PlayerBestMomentDto(
                "streak",
                streakInfo.Streak,
                streakInfo.MapName,
                streakInfo.Date,
                estDuration,
                serverStreakRank,
                streakInfo.RoundId
            ));
        }

        // Fetch player sessions in 2026
        var sessionsQuery = dbContext.PlayerSessions
            .AsNoTracking()
            .Where(ps => ps.PlayerName == playerName && ps.StartTime >= startYear && ps.StartTime < endYear && !ps.IsDeleted);

        if (serverGuid != "global")
        {
            sessionsQuery = sessionsQuery.Where(ps => ps.ServerGuid == serverGuid);
        }

        var sessionsList = await sessionsQuery.ToListAsync();

        if (sessionsList.Count > 0)
        {
            // (2) Highest Score
            var highestScoreSession = sessionsList.OrderByDescending(s => s.TotalScore).First();
            var highestScoreDate = Instant.FromDateTimeUtc(DateTime.SpecifyKind(highestScoreSession.StartTime, DateTimeKind.Utc));
            var highestScoreDuration = (int)(highestScoreSession.LastSeenTime - highestScoreSession.StartTime).TotalMinutes;
            if (highestScoreDuration <= 0) highestScoreDuration = 15;

            bestMoments.Add(new PlayerBestMomentDto(
                "score",
                highestScoreSession.TotalScore,
                highestScoreSession.MapName,
                highestScoreDate,
                highestScoreDuration,
                0,
                highestScoreSession.RoundId
            ));

            // (3) Round with Most Kills
            var mostKillsSession = sessionsList.OrderByDescending(s => s.TotalKills).First();
            var mostKillsDate = Instant.FromDateTimeUtc(DateTime.SpecifyKind(mostKillsSession.StartTime, DateTimeKind.Utc));
            var mostKillsDuration = (int)(mostKillsSession.LastSeenTime - mostKillsSession.StartTime).TotalMinutes;
            if (mostKillsDuration <= 0) mostKillsDuration = 15;

            bestMoments.Add(new PlayerBestMomentDto(
                "kills",
                mostKillsSession.TotalKills,
                mostKillsSession.MapName,
                mostKillsDate,
                mostKillsDuration,
                0,
                mostKillsSession.RoundId
            ));
        }
        bestMomentsActivity?.Dispose();

        // 6. Squad
        var squadActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.Squad");
        var squad = new List<PlayerTeammateDto>();
        if (squadTask != null)
        {
            try
            {
                // With the lookup started up front this measures time spent *waiting* for Neo4j,
                // not the round-trip itself. A value near zero means it fully overlapped the
                // SQLite work; a large value means Neo4j is now the critical path.
                var neo4jWaitSw = Stopwatch.StartNew();
                var coPlayers = await squadTask;
                neo4jWaitSw.Stop();
                squadActivity?.SetTag("wrapped.neo4j_wait_ms", neo4jWaitSw.Elapsed.TotalMilliseconds);
                squadActivity?.SetTag("wrapped.neo4j_result_count", coPlayers.Count);

                foreach (var p in coPlayers)
                {
                    squad.Add(new PlayerTeammateDto(PlayerNameDecoder.Decode(p.Player2Name), p.SessionCount));
                }
            }
            catch (Exception ex)
            {
                squadActivity?.SetStatus(ActivityStatusCode.Error, ex.Message);
                logger.LogError(ex, "Failed to load co-players from Neo4j for {PlayerName}", playerName);
            }
        }
        squadActivity?.Dispose();

        // 7. Server Rankings (Top 2)
        var serverRankingsActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.ServerRankings");
        var serverRankings = new List<PlayerServerRankingDto>();
        var memoKey = PlayerYearKey(playerName, year);
        try
        {
            // This section never reads serverGuid, so the server-specific and global passes for
            // one player produce identical output. Computed once and reused across the pair.
            if (_serverRankingsMemo is { } memo && memo.Key == memoKey)
            {
                serverRankings = memo.Value;
                serverRankingsActivity?.SetTag("wrapped.memo_hit", true);
            }
            else
            {
                serverRankingsActivity?.SetTag("wrapped.memo_hit", false);
                // Previously routed through IPlayerStatsService.GetPlayerInsights, which ran one
                // full per-server GROUP BY per server the player has ever played on (~30 queries),
                // plus an activity-by-hour query Wrapped never reads. Those per-server leaderboards
                // are player-independent, so they come from the snapshot; only the player's own
                // scores and pings still need querying.
                var scoresActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.ServerRankings.PlayerScores");
                var playerServerScores = await dbContext.ServerPlayerRankings
                    .AsNoTracking()
                    .Where(r => r.PlayerName == playerName)
                    .GroupBy(r => r.ServerGuid)
                    .Select(g => new { ServerGuid = g.Key, TotalScore = g.Sum(x => x.TotalScore) })
                    .ToListAsync();
                scoresActivity?.SetTag("wrapped.server_count", playerServerScores.Count);
                scoresActivity?.Dispose();

                if (playerServerScores.Count > 0)
                {
                    // Separately spanned because the trace showed ~135ms in this section that the
                    // two queries did not account for; this isolates the in-memory selection.
                    var selectActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.ServerRankings.Select");
                    var candidates = playerServerScores
                        .Select(s =>
                        {
                            var scores = population.RankingScoresAsc.GetValueOrDefault(s.ServerGuid, []);
                            return new
                            {
                                s.ServerGuid,
                                s.TotalScore,
                                Rank = WrappedPopulationStats.CountGreater(scores, s.TotalScore) + 1,
                                TotalRankedPlayers = scores.Length
                            };
                        })
                        .OrderByDescending(r => r.TotalRankedPlayers > 100)
                        .ThenBy(r => r.Rank)
                        .Take(2)
                        .ToList();
                    selectActivity?.Dispose();

                    // Ping is per player, so it stays a query - but only for the two servers that
                    // actually make the cut.
                    var pingActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.ServerRankings.Ping");
                    var rankedGuids = candidates.Select(c => c.ServerGuid).ToList();
                    var sixMonthsAgo = DateTime.UtcNow.AddMonths(-6);
                    var pings = await dbContext.PlayerSessions
                        .AsNoTracking()
                        .Where(ps => ps.PlayerName == playerName
                                     && rankedGuids.Contains(ps.ServerGuid)
                                     && ps.AveragePing > 0
                                     && ps.AveragePing < 1000
                                     && ps.StartTime >= sixMonthsAgo)
                        .GroupBy(ps => ps.ServerGuid)
                        .Select(g => new { ServerGuid = g.Key, AvgPing = g.Average(ps => ps.AveragePing) })
                        .ToListAsync();
                    pingActivity?.Dispose();

                    var pingByServer = pings.ToDictionary(p => p.ServerGuid, p => p.AvgPing ?? 0.0);

                    serverRankings = candidates
                        .Select(c => new PlayerServerRankingDto(
                            c.ServerGuid,
                            population.ServerNames.GetValueOrDefault(c.ServerGuid, "Unknown Server"),
                            c.Rank,
                            c.TotalScore,
                            c.TotalRankedPlayers,
                            Math.Round(pingByServer.GetValueOrDefault(c.ServerGuid, 0.0), 2)
                        ))
                        .ToList();
                }

                _serverRankingsMemo = (memoKey, serverRankings);
            }
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Failed to calculate server rankings for player wrapped of {PlayerName}", playerName);
        }
        serverRankingsActivity?.Dispose();

        // 8. Relations (Lucky Charm / Arch Nemesis / Two-Face)
        var relationsActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.Relations");
        string? luckyCharmName = null;
        int? luckyCharmWins = null;
        string? archNemesisName = null;
        int? archNemesisLosses = null;
        string? twoFaceName = null;
        int? twoFaceWins = null;
        int? twoFaceLosses = null;

        // Like Server Rankings, this section's queries never filter by serverGuid, so both passes
        // for a player compute the same thing. (That lack of a server filter is arguably a
        // correctness bug for the server-specific variant — see the feature README — but while
        // the behaviour stands, the result is safe to reuse.)
        var relationsMemoHit = _relationsMemo is { } rMemo && rMemo.Key == memoKey;
        relationsActivity?.SetTag("wrapped.memo_hit", relationsMemoHit);

        if (roundsPlayed > 0 && !relationsMemoHit)
        {
            var connection = dbContext.Database.GetDbConnection();
            bool wasClosed = connection.State == System.Data.ConnectionState.Closed;
            if (wasClosed) await connection.OpenAsync();

            try
            {
                var winsDict = new Dictionary<string, int>();
                var lossesDict = new Dictionary<string, int>();

                using (var winsLossesActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.Relations.WinsLossesQuery"))
                {
                    await using var cmd = connection.CreateCommand();
                    cmd.CommandText = @"
                        SELECT
                            ps.RoundId,
                            ps.CurrentTeam,
                            (SELECT 1 FROM PlayerAchievements pa
                             WHERE pa.PlayerName = ps.PlayerName AND pa.RoundId = ps.RoundId
                               AND pa.AchievementId IN ('team_victory', 'team_victory_switched') LIMIT 1) as IsWin
                        FROM PlayerSessions ps
                        WHERE ps.PlayerName = $playerName
                          AND ps.StartTime >= $start
                          AND ps.StartTime < $end
                          AND ps.IsDeleted = 0
                          AND ps.RoundId IS NOT NULL";
                    winsLossesActivity?.SetTag("db.statement", cmd.CommandText);

                    var pPlayer = cmd.CreateParameter(); pPlayer.ParameterName = "$playerName"; pPlayer.Value = playerName; cmd.Parameters.Add(pPlayer);
                    var pStart = cmd.CreateParameter(); pStart.ParameterName = "$start"; pStart.Value = new DateTime(year, 1, 1, 0, 0, 0, DateTimeKind.Utc); cmd.Parameters.Add(pStart);
                    var pEnd = cmd.CreateParameter(); pEnd.ParameterName = "$end"; pEnd.Value = new DateTime(year + 1, 1, 1, 0, 0, 0, DateTimeKind.Utc); cmd.Parameters.Add(pEnd);

                    await using (var reader = await cmd.ExecuteReaderAsync())
                    {
                        while (await reader.ReadAsync())
                        {
                            var rId = reader.GetString(0);
                            var team = reader.GetInt32(1);
                            var isWin = reader.IsDBNull(2) ? 0 : reader.GetInt32(2);
                            if (isWin == 1)
                            {
                                winsDict[rId] = team;
                            }
                            else
                            {
                                lossesDict[rId] = team;
                            }
                        }
                    }

                    winsLossesActivity?.SetTag("wrapped.rows_returned", winsDict.Count + lossesDict.Count);
                }

                relationsActivity?.SetTag("wrapped.wins_count", winsDict.Count);
                relationsActivity?.SetTag("wrapped.losses_count", lossesDict.Count);

                // Batched instead of one query per round (previously N+1): fetch every
                // candidate round's sessions/achievements in chunks and do the per-round
                // team matching in memory. RoundBatchSize is kept well under SQLite's
                // host-parameter limit (999 on older builds) with room to spare.
                const int RoundBatchSize = 400;

                // Wall-clock time between the end of one batch iteration and the Activity.Start
                // of the next. If this grows while build/execute/read stay small, the gap is
                // being lost somewhere outside DB work entirely (e.g. the async continuation
                // waiting for a free thread-pool thread - classic thread-pool starvation - or
                // GC). StartNew() here is reset at the bottom of every iteration of both loops.
                var interBatchSw = Stopwatch.StartNew();

                var teammateWins = new Dictionary<string, int>();
                foreach (var batch in winsDict.Keys.Chunk(RoundBatchSize))
                {
                    using var batchActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.Relations.TeammateWinsBatch");
                    batchActivity?.SetTag("wrapped.batch_size", batch.Length);
                    batchActivity?.SetTag("wrapped.gap_since_previous_batch_ms", interBatchSw.Elapsed.TotalMilliseconds);

                    // Real child spans (not just tags) for each phase, so a slow batch shows
                    // exactly where the time went as separate rows in the trace waterfall.
                    var buildActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.Relations.TeammateWinsBatch.Build");
                    await using var cmd = connection.CreateCommand();
                    var roundParamNames = new string[batch.Length];
                    for (int i = 0; i < batch.Length; i++)
                    {
                        roundParamNames[i] = $"$r{i}";
                        var pRound = cmd.CreateParameter();
                        pRound.ParameterName = roundParamNames[i];
                        pRound.Value = batch[i];
                        cmd.Parameters.Add(pRound);
                    }
                    var pPlayer = cmd.CreateParameter(); pPlayer.ParameterName = "$playerName"; pPlayer.Value = playerName; cmd.Parameters.Add(pPlayer);

                    cmd.CommandText = $@"
                        SELECT RoundId, CurrentTeam, PlayerName
                        FROM PlayerSessions
                        WHERE RoundId IN ({string.Join(",", roundParamNames)})
                          AND PlayerName != $playerName
                          AND IsDeleted = 0";
                    buildActivity?.SetTag("db.statement", cmd.CommandText);
                    buildActivity?.Dispose();

                    var executeActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.Relations.TeammateWinsBatch.Execute");
                    await using var reader = await cmd.ExecuteReaderAsync();
                    executeActivity?.Dispose();

                    var readActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.Relations.TeammateWinsBatch.Read");
                    int rowsReturned = 0;
                    while (await reader.ReadAsync())
                    {
                        rowsReturned++;
                        var roundId = reader.GetString(0);
                        var team = reader.GetInt32(1);
                        var name = reader.GetString(2);
                        // Only count sessions on the same team the player won on for that round.
                        if (winsDict.TryGetValue(roundId, out var winTeam) && winTeam == team)
                        {
                            teammateWins[name] = teammateWins.GetValueOrDefault(name, 0) + 1;
                        }
                    }
                    readActivity?.SetTag("wrapped.rows_returned", rowsReturned);
                    readActivity?.Dispose();
                    batchActivity?.SetTag("wrapped.rows_returned", rowsReturned);

                    interBatchSw.Restart();
                }

                var nemesisLosses = new Dictionary<string, int>();
                interBatchSw.Restart();
                foreach (var batch in lossesDict.Keys.Chunk(RoundBatchSize))
                {
                    using var batchActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.Relations.NemesisLossesBatch");
                    batchActivity?.SetTag("wrapped.batch_size", batch.Length);
                    batchActivity?.SetTag("wrapped.gap_since_previous_batch_ms", interBatchSw.Elapsed.TotalMilliseconds);

                    // Real child spans (not just tags) for each phase, so a slow batch shows
                    // exactly where the time went as separate rows in the trace waterfall.
                    var buildActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.Relations.NemesisLossesBatch.Build");
                    await using var cmd = connection.CreateCommand();
                    var roundParamNames = new string[batch.Length];
                    for (int i = 0; i < batch.Length; i++)
                    {
                        roundParamNames[i] = $"$r{i}";
                        var pRound = cmd.CreateParameter();
                        pRound.ParameterName = roundParamNames[i];
                        pRound.Value = batch[i];
                        cmd.Parameters.Add(pRound);
                    }
                    var pPlayer = cmd.CreateParameter(); pPlayer.ParameterName = "$playerName"; pPlayer.Value = playerName; cmd.Parameters.Add(pPlayer);

                    // Deliberately an EXISTS subquery, not INNER JOIN PlayerAchievements: with a
                    // JOIN, SQLite's planner was choosing PlayerAchievements (filtered only by
                    // AchievementId IN (2 values), which looks selective but isn't - team_victory
                    // fires for every winning-team player on every round ever played) as the
                    // driving table, scanning the achievement history instead of this batch's
                    // 400 rounds. EXISTS anchors PlayerSessions - filtered by the small, explicit
                    // RoundId IN (...) batch - as the driving table, with PlayerAchievements only
                    // probed per candidate row via the (RoundId, PlayerName) index. Same shape as
                    // the already-fast WinsLossesQuery above.
                    cmd.CommandText = $@"
                        SELECT ps.RoundId, ps.CurrentTeam, ps.PlayerName
                        FROM PlayerSessions ps
                        WHERE ps.RoundId IN ({string.Join(",", roundParamNames)})
                          AND ps.PlayerName != $playerName
                          AND ps.IsDeleted = 0
                          AND EXISTS (
                              SELECT 1 FROM PlayerAchievements pa
                              WHERE pa.RoundId = ps.RoundId
                                AND pa.PlayerName = ps.PlayerName
                                AND pa.AchievementId IN ('team_victory', 'team_victory_switched')
                          )";
                    buildActivity?.SetTag("db.statement", cmd.CommandText);
                    buildActivity?.Dispose();

                    var executeActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.Relations.NemesisLossesBatch.Execute");
                    await using var reader = await cmd.ExecuteReaderAsync();
                    executeActivity?.Dispose();

                    var readActivity = ActivitySources.StartWrapped("Wrapped.CalculatePlayerWrapped.Relations.NemesisLossesBatch.Read");
                    int rowsReturned = 0;
                    while (await reader.ReadAsync())
                    {
                        rowsReturned++;
                        var roundId = reader.GetString(0);
                        var winningTeam = reader.GetInt32(1);
                        var name = reader.GetString(2);
                        // Only count wins from the opposing team to the player's losing team.
                        if (lossesDict.TryGetValue(roundId, out var loseTeam) && winningTeam != loseTeam)
                        {
                            nemesisLosses[name] = nemesisLosses.GetValueOrDefault(name, 0) + 1;
                        }
                    }
                    readActivity?.SetTag("wrapped.rows_returned", rowsReturned);
                    readActivity?.Dispose();
                    batchActivity?.SetTag("wrapped.rows_returned", rowsReturned);

                    interBatchSw.Restart();
                }

                var topCharm = teammateWins.OrderByDescending(x => x.Value).FirstOrDefault();
                var topNemesis = nemesisLosses.OrderByDescending(x => x.Value).FirstOrDefault();

                if (topCharm.Key != null && topNemesis.Key != null && topCharm.Key == topNemesis.Key && topCharm.Value >= 3 && topNemesis.Value >= 3)
                {
                    twoFaceName = PlayerNameDecoder.Decode(topCharm.Key);
                    twoFaceWins = topCharm.Value;
                    twoFaceLosses = topNemesis.Value;
                }
                else
                {
                    if (topCharm.Key != null && topCharm.Value >= 2)
                    {
                        luckyCharmName = PlayerNameDecoder.Decode(topCharm.Key);
                        luckyCharmWins = topCharm.Value;
                    }
                    if (topNemesis.Key != null && topNemesis.Value >= 2)
                    {
                        archNemesisName = PlayerNameDecoder.Decode(topNemesis.Key);
                        archNemesisLosses = topNemesis.Value;
                    }
                }
            }
            finally
            {
                if (wasClosed) await connection.CloseAsync();
            }
        }

        PlayerRelationsDto relations;
        if (relationsMemoHit)
        {
            relations = _relationsMemo!.Value.Value;
        }
        else
        {
            relations = new PlayerRelationsDto(
                luckyCharmName,
                luckyCharmWins,
                archNemesisName,
                archNemesisLosses,
                twoFaceName,
                twoFaceWins,
                twoFaceLosses
            );
            _relationsMemo = (memoKey, relations);
        }
        relationsActivity?.Dispose();

        // Calculate Dishonours (not-so-positive stats)
        PlayerDishonoursDto? dishonours = null;
        if (mapStats.Count > 0)
        {
            double averageRounds = mapStats.Average(x => (double)x.TotalRounds);
            var eligibleMaps = mapStats
                .Where(x => x.TotalRounds >= averageRounds && x.TotalRounds > 1)
                .ToList();
            if (!eligibleMaps.Any())
            {
                eligibleMaps = mapStats.Where(x => x.TotalRounds > 1).ToList();
            }
            if (!eligibleMaps.Any())
            {
                eligibleMaps = mapStats;
            }

            DishonourMapDto? leastFavoriteMapByKd = null;
            if (eligibleMaps.Count > 0)
            {
                var worstKd = eligibleMaps
                    .Select(x => new {
                        x.MapName,
                        x.TotalRounds,
                        x.TotalKills,
                        x.TotalDeaths,
                        KD = x.TotalDeaths > 0 ? (double)x.TotalKills / x.TotalDeaths : x.TotalKills
                    })
                    .OrderBy(x => x.KD)
                    .ThenByDescending(x => x.TotalDeaths)
                    .FirstOrDefault();

                if (worstKd != null)
                {
                    double overallKd = totalDeaths > 0 ? (double)totalKills / totalDeaths : totalKills;
                    double bestKd = eligibleMaps.Any() ? eligibleMaps.Max(x => x.TotalDeaths > 0 ? (double)x.TotalKills / x.TotalDeaths : x.TotalKills) : 0.0;
                    double deltaKd = worstKd.KD - overallKd;

                    leastFavoriteMapByKd = new DishonourMapDto(
                        worstKd.MapName,
                        worstKd.TotalRounds,
                        Math.Round(worstKd.KD, 2),
                        Math.Round(overallKd, 2),
                        Math.Round(bestKd, 2),
                        Math.Round(deltaKd, 2),
                        "K/D Ratio"
                    );
                }
            }

            DishonourMapDto? lowestKillRateMap = null;
            if (eligibleMaps.Count > 0)
            {
                var worstKr = eligibleMaps
                    .Select(x => new {
                        x.MapName,
                        x.TotalRounds,
                        x.TotalKills,
                        KR = x.TotalRounds > 0 ? (double)x.TotalKills / x.TotalRounds : 0.0
                    })
                    .OrderBy(x => x.KR)
                    .ThenByDescending(x => x.TotalRounds)
                    .FirstOrDefault();

                if (worstKr != null)
                {
                    double overallKr = roundsPlayed > 0 ? (double)totalKills / roundsPlayed : 0.0;
                    double bestKr = eligibleMaps.Any() ? eligibleMaps.Max(x => x.TotalRounds > 0 ? (double)x.TotalKills / x.TotalRounds : 0.0) : 0.0;
                    double deltaKr = worstKr.KR - overallKr;

                    lowestKillRateMap = new DishonourMapDto(
                        worstKr.MapName,
                        worstKr.TotalRounds,
                        Math.Round(worstKr.KR, 1),
                        Math.Round(overallKr, 1),
                        Math.Round(bestKr, 1),
                        Math.Round(deltaKr, 1),
                        "Kills/Round"
                    );
                }
            }

            DishonourMapDto? lowestScoreRateMap = null;
            if (eligibleMaps.Count > 0)
            {
                var worstSr = eligibleMaps
                    .Select(x => new {
                        x.MapName,
                        x.TotalRounds,
                        x.TotalScore,
                        SR = x.TotalRounds > 0 ? (double)x.TotalScore / x.TotalRounds : 0.0
                    })
                    .OrderBy(x => x.SR)
                    .ThenByDescending(x => x.TotalRounds)
                    .FirstOrDefault();

                if (worstSr != null)
                {
                    int totalScore = mapStats.Sum(x => x.TotalScore);
                    double overallSr = roundsPlayed > 0 ? (double)totalScore / roundsPlayed : 0.0;
                    double bestSr = eligibleMaps.Any() ? eligibleMaps.Max(x => x.TotalRounds > 0 ? (double)x.TotalScore / x.TotalRounds : 0.0) : 0.0;
                    double deltaSr = worstSr.SR - overallSr;

                    lowestScoreRateMap = new DishonourMapDto(
                        worstSr.MapName,
                        worstSr.TotalRounds,
                        Math.Round(worstSr.SR, 1),
                        Math.Round(overallSr, 1),
                        Math.Round(bestSr, 1),
                        Math.Round(deltaSr, 1),
                        "Score/Round"
                    );
                }
            }

            DishonourMapDto? maxDeathsMap = null;
            if (eligibleMaps.Count > 0)
            {
                var worstDeaths = eligibleMaps
                    .Select(x => new {
                        x.MapName,
                        x.TotalRounds,
                        x.TotalDeaths,
                        DeathRate = x.TotalRounds > 0 ? (double)x.TotalDeaths / x.TotalRounds : 0.0
                    })
                    .OrderByDescending(x => x.DeathRate)
                    .ThenByDescending(x => x.TotalRounds)
                    .FirstOrDefault();

                if (worstDeaths != null)
                {
                    double overallDeathRate = roundsPlayed > 0 ? (double)totalDeaths / roundsPlayed : 0.0;
                    double bestDeathRate = eligibleMaps.Any() ? eligibleMaps.Min(x => x.TotalRounds > 0 ? (double)x.TotalDeaths / x.TotalRounds : 0.0) : 0.0;
                    double deltaDeathRate = worstDeaths.DeathRate - overallDeathRate;

                    maxDeathsMap = new DishonourMapDto(
                        worstDeaths.MapName,
                        worstDeaths.TotalRounds,
                        Math.Round(worstDeaths.DeathRate, 1),
                        Math.Round(overallDeathRate, 1),
                        Math.Round(bestDeathRate, 1),
                        Math.Round(deltaDeathRate, 1),
                        "Deaths/Round"
                    );
                }
            }

            DishonourMapDto? mostLossesMap = null;
            var winsQuery = dbContext.PlayerAchievements
                .Where(pa => pa.PlayerName == playerName 
                          && (pa.AchievementId == "team_victory" || pa.AchievementId == "team_victory_switched") 
                          && pa.AchievedAt >= startInstant 
                          && pa.AchievedAt < endInstant);
            if (serverGuid != "global")
            {
                winsQuery = winsQuery.Where(pa => pa.ServerGuid == serverGuid);
            }
            // GroupBy(MapName) above is translated to SQL and is case-sensitive, but map
            // names have inconsistent casing in the source data (e.g. "aberdeen" vs
            // "Aberdeen"). Group again in memory with OrdinalIgnoreCase so two casings of
            // the same map merge into one key instead of colliding on ToDictionary.
            var mapWinNames = await winsQuery.Select(pa => pa.MapName).ToListAsync();
            var mapWins = mapWinNames
                .GroupBy(m => m, StringComparer.OrdinalIgnoreCase)
                .ToDictionary(g => g.Key, g => g.Count(), StringComparer.OrdinalIgnoreCase);

            var eligibleLosses = eligibleMaps
                .Select(x => {
                    int wins = mapWins.TryGetValue(x.MapName, out var w) ? w : 0;
                    int losses = Math.Max(0, x.TotalRounds - wins);
                    double lossRate = x.TotalRounds > 0 ? (double)losses / x.TotalRounds : 0.0;
                    return new {
                        x.MapName,
                        x.TotalRounds,
                        Losses = losses,
                        LossRate = lossRate
                    };
                })
                .ToList();

            var mapLosses = eligibleLosses
                .OrderByDescending(x => x.LossRate)
                .ThenByDescending(x => x.TotalRounds)
                .FirstOrDefault();

            if (mapLosses != null)
            {
                int totalRoundsAll = mapStats.Sum(x => x.TotalRounds);
                int totalLossesAll = mapStats.Sum(x => {
                    int wins = mapWins.TryGetValue(x.MapName, out var w) ? w : 0;
                    return Math.Max(0, x.TotalRounds - wins);
                });
                double overallLossRate = totalRoundsAll > 0 ? (double)totalLossesAll / totalRoundsAll : 0.0;
                double bestLossRate = eligibleLosses.Any() ? eligibleLosses.Min(x => x.LossRate) : 0.0;
                double deltaLossRate = mapLosses.LossRate - overallLossRate;

                mostLossesMap = new DishonourMapDto(
                    mapLosses.MapName,
                    mapLosses.TotalRounds,
                    Math.Round(mapLosses.LossRate, 2),
                    Math.Round(overallLossRate, 2),
                    Math.Round(bestLossRate, 2),
                    Math.Round(deltaLossRate, 2),
                    "Loss Rate"
                );
            }

            dishonours = new PlayerDishonoursDto(
                leastFavoriteMapByKd,
                lowestKillRateMap,
                mostLossesMap,
                lowestScoreRateMap,
                maxDeathsMap
            );
        }

        return new PlayerWrappedResponseDto(
            PlayerNameDecoder.Decode(playerName),
            serverGuid,
            homeServerName,
            year,
            yearInNumbers,
            trend,
            favouriteMap,
            medals,
            bestMoments,
            squad,
            serverRankings,
            relations,
            dishonours
        );
    }

    internal static int GetStreakValueFromId(string achievementId)
    {
        return achievementId switch
        {
            "kill_streak_50" => 50,
            "kill_streak_30" => 30,
            "kill_streak_25" => 25,
            "kill_streak_20" => 20,
            "kill_streak_15" => 15,
            "kill_streak_10" => 10,
            "kill_streak_5" => 5,
            _ => 0
        };
    }

    private static int GetPrestigeWeight(string achievementId)
    {
        if (achievementId.StartsWith("total_kills_"))
        {
            if (int.TryParse(achievementId.Replace("total_kills_", ""), out var kills))
            {
                return kills;
            }
        }
        if (achievementId.StartsWith("total_score_"))
        {
            if (int.TryParse(achievementId.Replace("total_score_", ""), out var score))
            {
                return score / 10; // priority given to kills, but 1M score has 100k weight
            }
        }
        if (achievementId.StartsWith("milestone_playtime_"))
        {
            if (int.TryParse(achievementId.Replace("milestone_playtime_", "").Replace("h", ""), out var hours))
            {
                return hours * 100;
            }
        }
        if (achievementId.Contains("legend")) return 20000;
        if (achievementId.Contains("gold")) return 5000;
        if (achievementId.Contains("silver")) return 1000;
        return 100;
    }

    private static int GetTierWeight(string tier)
    {
        return (tier?.ToLower()) switch
        {
            "legend" => 4,
            "gold" => 3,
            "silver" => 2,
            "bronze" => 1,
            _ => 0
        };
    }

    private static (string Name, string Description) GetAchievementInfo(string achievementId)
    {
        if (achievementId.StartsWith("total_kills_"))
        {
            var kills = achievementId.Replace("total_kills_", "");
            var title = kills switch
            {
                "100" => "Centurion",
                "500" => "Veteran",
                "1000" => "Elite",
                "2500" => "Master",
                "5000" => "Warlord",
                "10000" => "Legend",
                "25000" => "Immortal",
                "50000" => "God of War",
                "100000" => "Apocalypse",
                "750000" => "Grand Emperor",
                _ => "Slayer"
            };
            var valParsed = int.TryParse(kills, out var kVal) ? kVal : 0;
            return ($"{title} ({valParsed:N0} Kills)", $"Reached {valParsed:N0} total kills on the battlefield.");
        }
        if (achievementId.StartsWith("milestone_playtime_"))
        {
            var hours = achievementId.Replace("milestone_playtime_", "").Replace("h", "");
            var title = hours switch
            {
                "10" => "Recruit",
                "50" => "Soldier",
                "100" => "Veteran",
                "500" => "Elite",
                "1000" => "Legend",
                _ => "Veteran"
            };
            return ($"{title} ({hours}h Played)", $"Dedicated {hours} hours of active service.");
        }
        if (achievementId.StartsWith("total_score_"))
        {
            var score = achievementId.Replace("total_score_", "");
            var title = score switch
            {
                "10000" => "Bronze Scorer",
                "50000" => "Silver Scorer",
                "100000" => "Gold Scorer",
                "500000" => "Master Scorer",
                "1000000" => "Legendary Scorer",
                _ => "Tactician"
            };
            var scoreParsed = int.TryParse(score, out var sVal) ? sVal : 0;
            return ($"{title} ({scoreParsed:N0} Score)", $"Accumulated {scoreParsed:N0} total combat score.");
        }

        return achievementId switch
        {
            "elite_warrior_legend" => ("Elite Warrior (Legend)", "Crossed the ultimate threshold of combat efficiency."),
            "sharpshooter_legend" => ("Sharpshooter (Legend)", "Achieved master class accuracy and precision."),
            "team_victory_legendary" => ("Victory Vanguard (Legend)", "Led their division to legendary victory heights."),
            "team_victory_switched_legendary" => ("Turncoat Hero (Legend)", "Switched sides and still secured legendary victory."),
            _ => (achievementId.Replace("_", " ").ToUpper(), "Honoured for exemplary battlefield performance.")
        };
    }
}
