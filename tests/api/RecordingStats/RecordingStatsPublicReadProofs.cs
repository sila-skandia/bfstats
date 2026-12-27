using System.Diagnostics;
using System.Net;
using System.Text.Json;
using api.RecordingStats;
using api.RecordingStats.Models;
using api.PlayerTracking;
using api.tests.Recordings;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace api.tests.RecordingStats;

public sealed partial class RecordingStatsPublicReadTests
{
    [Fact]
    public async Task Public_reads_report_disabled_and_external_SQLite_lock_consistently_and_honor_cancellation()
    {
        var settings = app.Services.GetRequiredService<IOptions<RecordingStatsOptions>>().Value;
        settings.Path = "";
        foreach (var route in new[] { Player("Raw"), Round("Raw") })
        {
            using var disabled = await client.GetAsync(route);
            Assert.Equal(HttpStatusCode.ServiceUnavailable, disabled.StatusCode);
            Assert.True(disabled.Headers.CacheControl?.NoStore);
        }
        settings.Path = Database;
        await Save([Event(0, "capture", 1, PlayerName: "Raw")]);
        await using var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Database, Pooling = false }.ToString());
        await db.OpenAsync();
        using var cmd = db.CreateCommand();
        cmd.CommandText = "BEGIN EXCLUSIVE";
        await cmd.ExecuteNonQueryAsync();
        try
        {
            foreach (var route in new[] { Player("Raw"), Round("Raw") })
            {
                var started = Stopwatch.GetTimestamp();
                using var busy = await client.GetAsync(route);
                Assert.Equal(HttpStatusCode.TooManyRequests, busy.StatusCode);
                Assert.True(busy.Headers.CacheControl?.NoStore);
                Assert.True(Stopwatch.GetElapsedTime(started) < TimeSpan.FromSeconds(6));
            }
        }
        finally { cmd.CommandText = "ROLLBACK"; await cmd.ExecuteNonQueryAsync(); }
        Assert.Equal(1, (await Get(Player("Raw"))).GetProperty("roundCount").GetInt32());
        using var scope = app.Services.CreateScope();
        var reader = scope.ServiceProvider.GetRequiredService<RecordingStatsPublicReader>();
        using var cancelled = new CancellationTokenSource();
        await cancelled.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => reader.PlayerAsync("Raw", cancelled.Token));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => reader.RoundAsync("round-1", "Raw", -1, 1, null, cancelled.Token));
    }

    [Fact]
    public async Task Public_JSON_is_an_explicit_allowlist_and_identical_public_replacement_preserves_pagination_revision()
    {
        RecordingObservation[] observations = [Event(0, "kill", 1, 1, " Raw ", 2, "Other", " W ",
            "{\"privateReceiptId\":\"secret\",\"rawObservation\":\"hidden\"}"), Tally(1, " Raw ", " W ", 1, 0, 10, 2, 1)];
        var id = await Save(observations, coverage: "round-end-observed-partial-coverage");
        var receipt = await store.GetAsync(id, 7, default);
        var summary = await Get(Player(" Raw "));
        var round = await Get(Round(" Raw ") + "?take=1");
        var allowed = new HashSet<string>(StringComparer.Ordinal) {
            "playerName", "roundCount", "roundId", "metrics", "weapons", "coverage", "observedDurationSeconds", "roundEndObserved",
            "revision", "events", "nextAfter", "hasMore", "provenance", "aggregationMethod", "statisticsScope", "partialCoverage",
            "kills", "deaths", "killDeathRatio", "teamkills", "teamkillDeaths", "captures", "finalCounts", "weapon",
            "fired", "hit", "destroyedVehicles", "pairedFired", "pairedHit", "hitRatio", "evidenceCount", "pairedEvidenceCount", "partial",
            "candidateRecordings", "excludedUnmatchedOrQuarantined", "excludedUnavailable", "selectedRounds", "additionalRecordingsNotCombined",
            "sequence", "type", "timeSeconds", "victimName", "mod" };
        Check(summary); Check(round);
        void Check(JsonElement value)
        {
            if (value.ValueKind == JsonValueKind.Object)
                foreach (var property in value.EnumerateObject()) { Assert.Contains(property.Name, allowed); Check(property.Value); }
            else if (value.ValueKind == JsonValueKind.Array)
                foreach (var item in value.EnumerateArray()) Check(item);
        }
        foreach (var value in new[] { id, receipt!.ContentHash, "secret", "hidden" })
        {
            Assert.DoesNotContain(value, summary.GetRawText(), StringComparison.Ordinal);
            Assert.DoesNotContain(value, round.GetRawText(), StringComparison.Ordinal);
        }
        await Save(observations, user: 8, coverage: "round-end-observed-partial-coverage", seconds: 1);
        await store.DeleteUploaderAsync(7, default);
        var replaced = await Get(Round(" Raw "));
        Assert.Equal(round.GetProperty("revision").GetString(), replaced.GetProperty("revision").GetString());
    }

    [LocalRecordingSampleFact]
    public async Task Actual_local_recording_matches_isolated_canonical_fixture_then_anonymous_reads_retain_real_counts()
    {
        var path = Environment.GetEnvironmentVariable("BFSTATS_RECORDING_STATS_SAMPLE")!;
        await using var input = File.OpenRead(path);
        var parsed = await RecordingStatsParser.ParseAsync(input, new(), default);
        using var primary = new RecordingFixture();
        var utc = NodaTime.Text.InstantPattern.ExtendedIso.Parse(parsed.StartUtc ?? "");
        var start = utc.Success ? utc.Value.ToDateTimeUtc() : DateTime.SpecifyKind(
            DateTime.Parse(parsed.StartLocal, System.Globalization.CultureInfo.InvariantCulture), DateTimeKind.Utc);
        var end = start.AddSeconds(parsed.DurationSeconds);
        primary.Clock.Now = NodaTime.Instant.FromDateTimeUtc(end.AddDays(1));
        // Synthetic association scaffolding ONLY; all retained observations/counts below are the unmodified actual file.
        primary.Db.Servers.Add(new GameServer { Guid = "isolated-sample-server", Name = parsed.ServerName,
            Ip = "127.0.0.1", Port = 14567, Game = "bf1942", GameId = "bf1942" });
        primary.Db.Rounds.Add(new Round { RoundId = "isolated-sample-round", ServerGuid = "isolated-sample-server",
            ServerName = parsed.ServerName, MapName = parsed.Level, GameType = parsed.Mode,
            StartTime = start.AddSeconds(-5), EndTime = end.AddSeconds(5) });
        foreach (var name in parsed.Players)
        {
            primary.Db.Players.Add(new Player { Name = name, FirstSeen = start, LastSeen = end });
            primary.Db.PlayerSessions.Add(new PlayerSession { PlayerName = name, ServerGuid = "isolated-sample-server",
                RoundId = "isolated-sample-round", MapName = parsed.Level, GameType = parsed.Mode,
                StartTime = start, LastSeenTime = end });
        }
        await primary.Db.SaveChangesAsync();
        using (var readOnly = primary.Connection.CreateCommand())
        { readOnly.CommandText = "PRAGMA query_only=ON"; await readOnly.ExecuteNonQueryAsync(); }
        var settings = app.Services.GetRequiredService<IOptions<RecordingStatsOptions>>();
        var service = new RecordingStatsService(store, new RecordingStatsRoundMatcher(primary.Db, primary.Clock), primary.Clock, settings);
        var imported = await service.ImportAsync(input, 7, default);
        var duplicate = await service.ImportAsync(input, 7, default);
        Assert.Equal("matched-inferred", imported.RoundMatch.Status);
        Assert.Equal("isolated-sample-round", imported.RoundMatch.RoundId);
        Assert.True(duplicate.Duplicate);
        Assert.Equal(imported.Id, duplicate.Id);
        Assert.Equal(parsed.Mod, imported.Mod);
        const string player = "skandia";
        var expectedKills = parsed.Observations.Count(o => o.Kind == "kill" && o.PlayerName == player);
        var expectedDeaths = parsed.Observations.Count(o => o.Kind == "kill" && o.VictimName == player && o.PlayerName is not null && o.PlayerName != player);
        var expectedTeamkills = parsed.Observations.Count(o => o.Kind == "teamkill" && o.PlayerName == player);
        var expectedCaptures = parsed.Observations.Count(o => o.Kind == "capture" && o.PlayerName == player);
        Assert.True(expectedKills > 0);
        var summary = await Get(Player(player));
        var round = await Get(Round(player, "isolated-sample-round") + "?take=100");
        Assert.Equal(parsed.Mod, round.GetProperty("mod").GetString());
        var metrics = summary.GetProperty("metrics");
        Assert.Equal(1, summary.GetProperty("roundCount").GetInt32());
        Assert.Equal(expectedKills, metrics.GetProperty("kills").GetInt64());
        Assert.Equal(expectedDeaths, metrics.GetProperty("deaths").GetInt64());
        Assert.Equal(expectedTeamkills, metrics.GetProperty("teamkills").GetInt64());
        Assert.Equal(expectedCaptures, metrics.GetProperty("captures").GetInt64());
        Assert.Equal(metrics.GetRawText(), round.GetProperty("metrics").GetRawText());
        foreach (var weapon in summary.GetProperty("weapons").EnumerateArray())
        {
            var raw = weapon.GetProperty("weapon").GetString();
            Assert.Equal(parsed.Mod, weapon.GetProperty("mod").GetString());
            Assert.Equal(parsed.Observations.Count(o => o.Kind == "kill" && o.PlayerName == player && o.Weapon == raw),
                weapon.GetProperty("metrics").GetProperty("kills").GetInt64());
        }
        var pairs = imported.FinalWeaponTallies.Where(t => t.PlayerName == player && t.Scope == "round-end"
            && !t.Conflicting && t.Fired >= 0 && t.Hit >= 0 && t.Hit <= t.Fired).ToArray();
        var final = metrics.GetProperty("finalCounts");
        Assert.Equal(pairs.Length, final.GetProperty("pairedEvidenceCount").GetInt32());
        Assert.Equal(pairs.Sum(p => (long)p.Fired!.Value), final.GetProperty("pairedFired").GetInt64());
        Assert.Equal(pairs.Sum(p => (long)p.Hit!.Value), final.GetProperty("pairedHit").GetInt64());
        Assert.Empty(primary.Db.Recordings);
        Assert.False(primary.Db.ChangeTracker.HasChanges());
        output.WriteLine(JsonSerializer.Serialize(new { source = Path.GetFileName(path), association = "synthetic-isolated-canonical-fixture",
            realRetainedKills = imported.ObservationCounts.GetValueOrDefault("kill"), player, metrics,
            weapons = summary.GetProperty("weapons"), roundEventPageCount = round.GetProperty("events").GetArrayLength() }));
    }

    [Fact]
    public async Task Representative_SQL_plans_use_existing_player_victim_and_import_indexes()
    {
        await Save([Event(0, "kill", 1, PlayerName: "Raw", VictimName: "Other")]);
        await using var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Database, Pooling = false }.ToString());
        await db.OpenAsync();
        using var cmd = db.CreateCommand();
        cmd.CommandText = "EXPLAIN QUERY PLAN " + RecordingStatsPublicReader.CandidateSql;
        cmd.Parameters.AddWithValue("$player", "Raw");
        var details = new List<string>();
        using var plan = await cmd.ExecuteReaderAsync();
        while (await plan.ReadAsync()) details.Add(plan.GetString(3));
        output.WriteLine(string.Join('\n', details));
        Assert.Contains(details, p => p.Contains("SEARCH Observations USING INDEX IX_Observations_Player_Type_Weapon", StringComparison.Ordinal));
        Assert.Contains(details, p => p.Contains("SEARCH Observations USING INDEX IX_Observations_Victim_Type", StringComparison.Ordinal));
        Assert.DoesNotContain(details, p => p.Contains("GROUP BY", StringComparison.Ordinal) || p.Contains("ORDER BY", StringComparison.Ordinal));
        await plan.DisposeAsync();
        foreach (var sql in new[] { RecordingStatsPublicReader.ReceiptSql, RecordingStatsPublicReader.ValidationSql,
            RecordingStatsPublicReader.EventSql, RecordingStatsPublicReader.FinalSql })
        {
#pragma warning disable CA2100 // Actual constant production SQL, never user input.
            cmd.CommandText = "EXPLAIN QUERY PLAN " + sql;
#pragma warning restore CA2100
            cmd.Parameters.Clear();
            cmd.Parameters.AddWithValue("$id", "selected-source");
            if (sql != RecordingStatsPublicReader.ReceiptSql) cmd.Parameters.AddWithValue("$player", "Raw");
            if (sql == RecordingStatsPublicReader.ValidationSql)
            {
                cmd.Parameters.AddWithValue("$round", "round-1"); cmd.Parameters.AddWithValue("$server", "canonical");
                cmd.Parameters.AddWithValue("$mod", DBNull.Value);
            }
            using var selectedPlan = await cmd.ExecuteReaderAsync();
            var selectedDetails = new List<string>();
            while (await selectedPlan.ReadAsync()) selectedDetails.Add(selectedPlan.GetString(3));
            output.WriteLine(string.Join('\n', selectedDetails));
            var index = sql == RecordingStatsPublicReader.ReceiptSql ? "sqlite_autoindex_Imports_1 (Id=?)"
                : "sqlite_autoindex_Observations_1 (ImportId=?)";
            Assert.Contains(selectedDetails, p => p.Contains("SEARCH", StringComparison.Ordinal) && p.Contains(index, StringComparison.Ordinal));
        }
    }
}
