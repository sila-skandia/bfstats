using api.Data.Entities;
using api.DataExplorer;
using api.PlayerTracking;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using NodaTime;

namespace api.tests.DataExplorer;

public sealed class DataExplorerServerMapDetailTests : IDisposable
{
    private readonly SqliteConnection _connection;
    private readonly PlayerTrackerDbContext _dbContext;
    private readonly DataExplorerService _service;

    public DataExplorerServerMapDetailTests()
    {
        _connection = new SqliteConnection("Filename=:memory:");
        _connection.Open();

        var options = new DbContextOptionsBuilder<PlayerTrackerDbContext>()
            .UseSqlite(_connection)
            .Options;

        _dbContext = new PlayerTrackerDbContext(options);
        _dbContext.Database.EnsureCreated();
        _service = new DataExplorerService(_dbContext, NullLogger<DataExplorerService>.Instance);
    }

    public void Dispose()
    {
        _dbContext.Dispose();
        _connection.Dispose();
    }

    [Fact]
    public async Task GetServerMapDetail_ReturnsTopPlayersForServerMapWindow()
    {
        var now = DateTime.UtcNow;
        _dbContext.Servers.Add(new GameServer
        {
            Guid = "moon-guid",
            Name = "MoonGamers.com | Est. 2004",
            Game = "bf1942",
            GameId = "bf1942",
            IsOnline = true
        });
        _dbContext.ServerMapStats.Add(new ServerMapStats
        {
            ServerGuid = "moon-guid",
            MapName = "bocage",
            Year = now.Year,
            Month = now.Month,
            TotalRounds = 12,
            TotalPlayTimeMinutes = 240,
            AvgConcurrentPlayers = 20,
            PeakConcurrentPlayers = 40,
            Team1Victories = 7,
            Team2Victories = 5,
            Team1Label = "Axis",
            Team2Label = "Allied",
            UpdatedAt = Instant.FromDateTimeUtc(DateTime.SpecifyKind(now, DateTimeKind.Utc))
        });
        _dbContext.PlayerMapStats.AddRange(
            new PlayerMapStats
            {
                PlayerName = "Ace",
                MapName = "bocage",
                ServerGuid = "moon-guid",
                Year = now.Year,
                Month = now.Month,
                TotalScore = 900,
                TotalKills = 40,
                TotalDeaths = 10,
                TotalRounds = 4,
                TotalPlayTimeMinutes = 80
            },
            new PlayerMapStats
            {
                PlayerName = "Rookie",
                MapName = "bocage",
                ServerGuid = "moon-guid",
                Year = now.Year,
                Month = now.Month,
                TotalScore = 100,
                TotalKills = 5,
                TotalDeaths = 12,
                TotalRounds = 3,
                TotalPlayTimeMinutes = 40
            },
            new PlayerMapStats
            {
                PlayerName = "OtherMap",
                MapName = "wake",
                ServerGuid = "moon-guid",
                Year = now.Year,
                Month = now.Month,
                TotalScore = 5000,
                TotalKills = 200,
                TotalDeaths = 10,
                TotalRounds = 20,
                TotalPlayTimeMinutes = 200
            },
            new PlayerMapStats
            {
                PlayerName = "OtherServer",
                MapName = "bocage",
                ServerGuid = "other-guid",
                Year = now.Year,
                Month = now.Month,
                TotalScore = 8000,
                TotalKills = 300,
                TotalDeaths = 10,
                TotalRounds = 20,
                TotalPlayTimeMinutes = 200
            });
        await _dbContext.SaveChangesAsync();

        var result = await _service.GetServerMapDetailAsync("moon-guid", "bocage", days: 60);

        Assert.NotNull(result);
        Assert.Equal("MoonGamers.com | Est. 2004", result.ServerName);
        Assert.Equal(12, result.MapActivity.TotalRounds);
        Assert.Equal(["Ace", "Rookie"], result.TopByScore.Select(e => e.PlayerName).ToArray());
        Assert.Equal(900, result.TopByScore[0].TotalScore);
        Assert.DoesNotContain(result.TopByScore, e => e.PlayerName is "OtherMap" or "OtherServer");
    }

    [Fact]
    public async Task GetServerMapDetail_UnknownServerMap_ReturnsNull()
    {
        _dbContext.Servers.Add(new GameServer
        {
            Guid = "moon-guid",
            Name = "MoonGamers.com | Est. 2004",
            Game = "bf1942"
        });
        await _dbContext.SaveChangesAsync();

        var result = await _service.GetServerMapDetailAsync("moon-guid", "bocage", days: 60);

        Assert.Null(result);
    }
}
