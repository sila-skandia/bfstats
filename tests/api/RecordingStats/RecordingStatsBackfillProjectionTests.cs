using System.Net;
using api.RecordingStats;
using NodaTime;

namespace api.tests.RecordingStats;

public sealed partial class RecordingStatsPublicReadTests
{
    [Fact]
    public async Task Atomic_source_replacement_changes_public_metrics_and_stale_pagination_returns_409()
    {
        var id = await Save([Event(0, "kill", 1, PlayerName: "Raw", VictimName: "Other", Weapon: "No4"),
            Event(1, "capture", 2, PlayerName: "Raw")]);
        var prior = (await store.GetAsync(id, 7, default))!;
        var first = await Get(Round("Raw") + "?take=1");
        var revision = first.GetProperty("revision").GetString();
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var replaced = await store.SaveStoredAsync(parsed with
        {
            ContentHash = prior.ContentHash, DurationSeconds = prior.DurationSeconds,
            Observations = [Event(0, "capture", 1, PlayerName: "Raw")]
        }, 7, prior.RoundMatch, prior.ImportedAt + Duration.FromSeconds(1), true, default);
        Assert.True(replaced.Duplicate); // Internal replace result: an existing owner/hash source was rebuilt.
        Assert.Equal(id, replaced.Id);
        Assert.Equal(2, replaced.RetentionVersion);
        using var stale = await client.GetAsync(Round("Raw") + "?after=0&revision=" + revision);
        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        Assert.True(stale.Headers.CacheControl?.NoStore);
        var current = await Get(Round("Raw"));
        Assert.NotEqual(revision, current.GetProperty("revision").GetString());
        Assert.Equal(0, current.GetProperty("metrics").GetProperty("kills").GetInt64());
        Assert.Equal(1, current.GetProperty("metrics").GetProperty("captures").GetInt64());
    }
}
