using api.PlayerTracking;
using api.RecordingStats;
using api.tests.Recordings;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsRoundMatcherTests
{
    [Theory]
    [InlineData(false, "matched-inferred")]
    [InlineData(true, "ambiguous")]
    public async Task Uses_exact_names_server_level_and_time_and_never_changes_master(bool tied, string expected)
    {
        using var fixture = new RecordingFixture();
        var db = fixture.Db;
        db.Servers.Add(new GameServer { Guid = "test", Name = "Test server", Ip = "127.0.0.1", Port = 14567, GameId = "bf1942", Game = "bf1942" });
        var start = new DateTime(2026, 12, 23, 12, 17, 34, DateTimeKind.Utc);
        var players = new[] { " skandia ", "Other", "Third" };
        foreach (var name in players) db.Players.Add(new Player { Name = name, FirstSeen = start, LastSeen = start });
        foreach (var id in tied ? new[] { "first", "second" } : new[] { "first" })
        {
            db.Rounds.Add(new Round { RoundId = id, ServerGuid = "test", ServerName = "Test server", MapName = "wake", GameType = "conquest", StartTime = start, EndTime = start.AddMinutes(10) });
            foreach (var name in players) db.PlayerSessions.Add(new PlayerSession { PlayerName = name, ServerGuid = "test", RoundId = id, MapName = "wake", GameType = "conquest", StartTime = start, LastSeenTime = start.AddMinutes(10) });
        }
        await db.SaveChangesAsync();
        fixture.Clock.Now = NodaTime.Instant.FromUtc(2026, 12, 24, 0, 0);
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        parsed = parsed with { Players = players };
        var match = await new RecordingStatsRoundMatcher(db, fixture.Clock).MatchAsync(parsed, default);
        Assert.Equal(expected, match.Status);
        Assert.Equal(tied ? null : "first", match.RoundId);
        Assert.False(db.ChangeTracker.HasChanges());
        var wrongNames = await new RecordingStatsRoundMatcher(db, fixture.Clock).MatchAsync(parsed with { Players = ["skandia", "other", "third"] }, default);
        Assert.Equal("unmatched", wrongNames.Status);
    }
}
