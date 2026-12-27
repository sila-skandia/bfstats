using System.Net;
using System.Text.Json;
using api.GameSignIn;
using api.RecordingStats;
using api.RecordingStats.Models;
using api.tests.GameProfiles;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit.Abstractions;
using NSubstitute;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed partial class RecordingStatsPublicReadTests(ITestOutputHelper output) : IAsyncLifetime
{
    private readonly string directory = Path.Combine(Path.GetTempPath(), "recording-public-" + Guid.NewGuid().ToString("N"));
    private WebApplication app = null!;
    private HttpClient client = null!;
    private RecordingStatsStore store = null!;
    private string Database => Path.Combine(directory, "stats.db");
    public async Task InitializeAsync()
    {
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Configuration["RecordingStats:Path"] = Database;
        builder.Services.AddRecordingStats(builder.Configuration);
        builder.Services.AddSingleton(Substitute.For<IGameSignInService>());
        builder.Services.AddAuthentication("Bearer")
            .AddScheme<AuthenticationSchemeOptions, GameLinkedNamesHttpTests.WebsiteTestHandler>("Bearer", null)
            .AddScheme<AuthenticationSchemeOptions, GameTokenAuthenticationHandler>(GameTokenAuthenticationHandler.SchemeName, null);
        builder.Services.AddAuthorization(options =>
        {
            GameTokenAuthenticationHandler.AddPolicies(options);
            options.FallbackPolicy = new Microsoft.AspNetCore.Authorization.AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build();
        });
        builder.Services.AddControllers().AddApplicationPart(typeof(RecordingStatsController).Assembly);
        app = builder.Build();
        app.UseAuthentication(); app.UseAuthorization(); app.MapControllers();
        store = app.Services.GetRequiredService<RecordingStatsStore>();
        await store.ListAsync(1, 1, default);
        await app.StartAsync();
        client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
    }
    public async Task DisposeAsync()
    {
        client.Dispose();
        await app.DisposeAsync();
        if (Directory.Exists(directory)) Directory.Delete(directory, true);
    }
    private async Task<JsonElement> Get(string path)
    {
        using var response = await client.GetAsync(path);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.True(response.Headers.CacheControl?.NoStore);
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        return json.RootElement.Clone();
    }
    private static string Player(string name) => "/stats/recording-stats/players/" + Uri.EscapeDataString(name);
    private static string Round(string name, string round = "round-1") => "/stats/recording-stats/rounds/" + Uri.EscapeDataString(round) + "/players/" + Uri.EscapeDataString(name);

    // Explicit parser-valid fixture builder; Save never repairs evidence. Null names still have real recorder PIDs.
    private static RecordingObservation Event(int sequence, string kind, double time, int? Pid = null,
        string? PlayerName = null, int? VictimPid = null, string? VictimName = null, string? Weapon = null,
        string EvidenceJson = "{}", int Generation = 0)
    {
        static int Identity(string? name) => name is "Other" or "Another" ? 2 : name == "Third" ? 3 : 1;
        var actor = Pid ?? (PlayerName is null && VictimName is not null ? 2 : Identity(PlayerName));
        var victim = VictimPid ?? (kind == "kill" || VictimName is not null
            ? VictimName is null ? actor == 1 ? 2 : 1 : Identity(VictimName) : null);
        return new(sequence, kind, time, actor, PlayerName, victim, VictimName, Weapon, EvidenceJson, Generation: Generation);
    }

    private async Task<string> Save(RecordingObservation[] rows, string round = "round-1", int user = 7,
        double duration = 100, string coverage = "closed-file-partial-round", int seconds = 0)
    {
        var parsed = await RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
        var receipt = await store.SaveAsync(parsed with { ContentHash = Guid.NewGuid().ToString("N"), Observations = rows,
            DurationSeconds = duration, Coverage = coverage }, user,
            new("matched-inferred", round, ServerGuid: "canonical", ServerResolution: "matched-round"),
            NodaTime.Instant.FromUtc(2026, 12, 26, 0, 0) + NodaTime.Duration.FromSeconds(seconds), default);
        return receipt.Id;
    }

    [Fact]
    public async Task Distinct_rounds_add_but_overlap_cross_account_and_hash_different_sources_use_one_entire_representative()
    {
        RecordingObservation[] original = [Event(0, "kill", 1, PlayerName: " Raw ", VictimName: "Other", Weapon: "Mp40"),
            Event(1, "kill", 2, PlayerName: "Other", VictimName: " Raw ", Weapon: "Rifle"),
            Event(2, "teamkill", 3, PlayerName: " Raw ", Weapon: null),
            Event(3, "teamkill", 4, PlayerName: "Other", VictimName: " Raw ", Weapon: "Rifle"),
            Event(4, "capture", 5, PlayerName: " Raw ")];
        await Save(original);
        await Save(original, user: 8, seconds: 1);
        await Save([Event(0, "kill", 1, PlayerName: " Raw ", VictimName: "Third")], duration: 10);
        await Save([Event(0, "kill", 1, PlayerName: " Raw ", VictimName: null, Weapon: null)], "round-2");
        var result = await Get(Player(" Raw "));
        Assert.Equal(2, result.GetProperty("roundCount").GetInt32());
        var metrics = result.GetProperty("metrics");
        Assert.Equal(2, metrics.GetProperty("kills").GetInt64());
        Assert.Equal(1, metrics.GetProperty("deaths").GetInt64());
        Assert.Equal(2, metrics.GetProperty("killDeathRatio").GetDouble());
        Assert.Equal(1, metrics.GetProperty("teamkills").GetInt64());
        Assert.Equal(1, metrics.GetProperty("teamkillDeaths").GetInt64());
        Assert.Equal(1, metrics.GetProperty("captures").GetInt64());
        Assert.Equal(2, result.GetProperty("coverage").GetProperty("additionalRecordingsNotCombined").GetInt32());
        var detail = await Get(Round(" Raw "));
        Assert.Equal(1, detail.GetProperty("metrics").GetProperty("kills").GetInt64());
        Assert.Equal(new[] { "kill", "death", "teamkill", "teamkill-death", "capture" }, detail.GetProperty("events").EnumerateArray().Select(e => e.GetProperty("type").GetString()));
        Assert.Contains(result.GetProperty("weapons").EnumerateArray(), w => w.GetProperty("weapon").ValueKind == JsonValueKind.Null);
        Assert.Equal(0, (await Get(Player("Raw"))).GetProperty("roundCount").GetInt32());
        Assert.Equal(0, (await Get(Player(" raw "))).GetProperty("roundCount").GetInt32());
        Assert.Equal("client-unverified", detail.GetProperty("provenance").GetString());
        Assert.Equal("single-recording-per-player-round", result.GetProperty("aggregationMethod").GetString());
    }

    [Fact]
    public async Task Pagination_is_bounded_deterministic_and_rejects_missing_or_stale_public_projection_revision()
    {
        await Save([Event(2, "kill", 1, PlayerName: "Raw", VictimName: "Other"),
            Event(5, "kill", 2, PlayerName: "Raw", VictimName: "Other"),
            Event(9, "capture", 3, PlayerName: "Raw")]);
        var first = await Get(Round("Raw") + "?take=1");
        var revision = first.GetProperty("revision").GetString();
        Assert.Matches("^[0-9a-f]{64}$", revision!);
        Assert.True(first.GetProperty("hasMore").GetBoolean());
        Assert.Equal(2, first.GetProperty("nextAfter").GetInt32());
        var second = await Get(Round("Raw") + "?after=2&take=2&revision=" + revision);
        Assert.Equal(new[] { 5, 9 }, second.GetProperty("events").EnumerateArray().Select(e => e.GetProperty("sequence").GetInt32()));
        Assert.False(second.GetProperty("hasMore").GetBoolean());
        Assert.Equal(JsonValueKind.Null, second.GetProperty("nextAfter").ValueKind);
        using var missing = await client.GetAsync(Round("Raw") + "?after=2");
        Assert.Equal(HttpStatusCode.BadRequest, missing.StatusCode);
        await Save([Event(0, "capture", 1, PlayerName: "Raw")], user: 8, duration: 200);
        using var stale = await client.GetAsync(Round("Raw") + "?after=2&revision=" + revision);
        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        Assert.NotEqual(revision, (await Get(Round("Raw"))).GetProperty("revision").GetString());
        foreach (var query in new[] { "take=0", "take=101", "after=-2", "after=2147483648", "take=no", "revision=private-id", "revision=", "revision=%20", "revision=" + revision + "&revision=" + revision })
        {
            using var invalid = await client.GetAsync(Round("Raw") + "?" + query);
            Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
        }
        foreach (var name in new[] { new string('x', 129), "bad\u0001name" })
        {
            using var invalid = await client.GetAsync(Player(name));
            Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
        }
        using var invalidRound = await client.GetAsync(Round("Raw", new string('x', 201)));
        Assert.Equal(HttpStatusCode.BadRequest, invalidRound.StatusCode);
    }

    private static RecordingObservation Tally(int sequence, string player, string weapon, int pid, int generation,
        int? fired, int? hit, int? destroyed = null, bool conflicting = false, string scope = "round-end") =>
        Event(sequence, "weapon-totals", 90, pid, player, Weapon: weapon, Generation: generation,
            EvidenceJson: JsonSerializer.Serialize(new { TemplateId = 1, TemplateIds = new[] { 1 }, Fired = fired,
                Hit = hit, DestroyedVehicles = destroyed, Conflicting = conflicting, Scope = scope,
                ConflictingCounts = new Dictionary<string, int>(), Provenance = "client-roundStats", RoundSegment = 0 }));

    [Fact]
    public async Task Accuracy_only_combines_complete_same_weapon_generation_final_pairs_and_marks_missing_coverage()
    {
        await Save([Tally(0, "Raw", " W ", 1, 0, 10, null), Tally(1, "Raw", " W ", 1, 1, null, 5),
            Tally(2, "Raw", "Other", 1, 0, 10, 2, 1)], coverage: "round-end-observed-partial-coverage");
        var round = await Get(Round("Raw"));
        var final = round.GetProperty("metrics").GetProperty("finalCounts");
        Assert.Equal(3, final.GetProperty("evidenceCount").GetInt32());
        Assert.Equal(0, final.GetProperty("pairedEvidenceCount").GetInt32());
        Assert.Equal(JsonValueKind.Null, final.GetProperty("hitRatio").ValueKind);
        Assert.True(final.GetProperty("partial").GetBoolean());
        Assert.Equal(JsonValueKind.Null, final.GetProperty("fired").ValueKind);
        Assert.Equal(JsonValueKind.Null, final.GetProperty("hit").ValueKind);
        var weapon = round.GetProperty("weapons").EnumerateArray().Single(w => w.GetProperty("weapon").GetString() == " W ");
        Assert.Equal(JsonValueKind.Null, weapon.GetProperty("metrics").GetProperty("finalCounts").GetProperty("hitRatio").ValueKind);
        await Save([Tally(0, "Raw", " W ", 1, 0, 20, 10)], "round-2", coverage: "round-end-observed-partial-coverage");
        var summary = (await Get(Player("Raw"))).GetProperty("metrics").GetProperty("finalCounts");
        Assert.Equal(20, summary.GetProperty("pairedFired").GetInt64());
        Assert.Equal(10, summary.GetProperty("pairedHit").GetInt64());
        Assert.Equal(0.5, summary.GetProperty("hitRatio").GetDouble());
        Assert.Equal(1, summary.GetProperty("pairedEvidenceCount").GetInt32());
        Assert.True(summary.GetProperty("partial").GetBoolean());
    }

    private async Task Sql(string text, string? id = null)
    {
        await using var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Database, Pooling = false }.ToString());
        await db.OpenAsync();
        using var cmd = db.CreateCommand();
#pragma warning disable CA2100 // Fixed test statements only, never external SQL.
        cmd.CommandText = text;
#pragma warning restore CA2100
        if (id is not null) cmd.Parameters.AddWithValue("$id", id);
        await cmd.ExecuteNonQueryAsync();
    }

    [Fact]
    public async Task Conflicting_round_projection_anywhere_in_a_recording_excludes_it_and_reselects_safe_evidence()
    {
        await Save([Event(0, "capture", 1, PlayerName: "Raw")], duration: 10);
        var corrupt = await Save([Event(0, "kill", 1, PlayerName: "Raw", VictimName: "Other"),
            Event(1, "kill", 2, PlayerName: "Unrelated", VictimName: "Another")], duration: 1000);
        await Sql("UPDATE Observations SET RoundId='conflicting-round' WHERE ImportId=$id AND Sequence=1", corrupt);
        var round = await Get(Round("Raw"));
        Assert.Equal(0, round.GetProperty("metrics").GetProperty("kills").GetInt64());
        Assert.Equal(1, round.GetProperty("metrics").GetProperty("captures").GetInt64());
        Assert.Equal(1, round.GetProperty("coverage").GetProperty("excludedUnavailable").GetInt32());
    }

    [Theory]
    [InlineData("duration")]
    [InlineData("end")]
    [InlineData("evidence")]
    [InlineData("earliest")]
    [InlineData("stable")]
    public async Task Representative_coverage_order_is_deterministic_and_erasure_immediately_reselects(string tie)
    {
        var first = await Save([Event(0, "capture", 1, PlayerName: "Raw")], user: 7,
            duration: tie == "duration" ? 200 : 100,
            coverage: "closed-file-partial-round", seconds: tie == "earliest" ? 0 : 1);
        RecordingObservation[] other = tie == "evidence"
            ? [Event(0, "kill", 1, PlayerName: "Raw", VictimName: "Other"), Event(1, "kill", 2, PlayerName: "Raw", VictimName: "Other")]
            : [Event(0, "kill", 1, PlayerName: "Raw", VictimName: "Other")];
        var second = await Save(other, user: 8, duration: 100,
            coverage: tie is "end" or "duration" ? "round-end-observed-partial-coverage" : "closed-file-partial-round",
            seconds: tie == "earliest" ? 2 : 1);
        var secondWins = tie is "end" or "evidence" || tie == "stable" && string.CompareOrdinal(second, first) < 0;
        var selected = await Get(Round("Raw"));
        Assert.Equal(secondWins ? other.Length : 0, selected.GetProperty("metrics").GetProperty("kills").GetInt64());
        Assert.Equal(secondWins ? 0 : 1, selected.GetProperty("metrics").GetProperty("captures").GetInt64());
        var oldRevision = selected.GetProperty("revision").GetString();
        Assert.Equal(1, await store.DeleteUploaderAsync(secondWins ? 8 : 7, default));
        var reselected = await Get(Round("Raw"));
        Assert.Equal(secondWins ? 0 : other.Length, reselected.GetProperty("metrics").GetProperty("kills").GetInt64());
        Assert.NotEqual(oldRevision, reselected.GetProperty("revision").GetString());
        await store.DeleteUploaderAsync(secondWins ? 7 : 8, default);
        Assert.Equal(0, (await Get(Player("Raw"))).GetProperty("roundCount").GetInt32());
        using var gone = await client.GetAsync(Round("Raw"));
        Assert.Equal(HttpStatusCode.NotFound, gone.StatusCode);
    }

    [Theory]
    [InlineData("unmatched")]
    [InlineData("ambiguous")]
    [InlineData("quarantined-multi-round")]
    [InlineData("quarantined-server-name-conflict")]
    [InlineData("malformed-receipt")]
    [InlineData("malformed-event")]
    [InlineData("unknown-event")]
    [InlineData("legacy-version")]
    [InlineData("bad-duration")]
    [InlineData("bad-sequence")]
    [InlineData("bad-time")]
    [InlineData("negative-time")]
    [InlineData("oversized-weapon")]
    public async Task Excluded_legacy_or_quarantined_evidence_is_unavailable_without_private_output(string reason)
    {
        var id = await Save([Event(0, "kill", 1, PlayerName: "Raw", VictimName: "Other")]);
        switch (reason)
        {
            case "malformed-receipt": await Sql("UPDATE Imports SET Receipt='{bad' WHERE Id=$id", id); break;
            case "malformed-event": await Sql("UPDATE Observations SET Json='{bad' WHERE ImportId=$id", id); break;
            case "unknown-event": await Sql("UPDATE Observations SET Type='future-event' WHERE ImportId=$id", id); break;
            case "legacy-version": await Sql("UPDATE Imports SET Receipt=json_remove(Receipt,'$.RetentionVersion') WHERE Id=$id", id); break;
            case "bad-duration": await Sql("UPDATE Imports SET Receipt=json_set(Receipt,'$.DurationSeconds','bad') WHERE Id=$id", id); break;
            case "bad-sequence": await Sql("UPDATE Observations SET Sequence=2147483648 WHERE ImportId=$id", id); break;
            case "bad-time": await Sql("UPDATE Observations SET TimeSeconds='not-time' WHERE ImportId=$id", id); break;
            case "negative-time": await Sql("UPDATE Observations SET TimeSeconds=-1 WHERE ImportId=$id", id); break;
            case "oversized-weapon": await Sql("UPDATE Observations SET Weapon=hex(zeroblob(100)) WHERE ImportId=$id", id); break;
            default:
                await using (var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Database, Pooling = false }.ToString()))
                {
                    await db.OpenAsync();
                    using var cmd = db.CreateCommand();
                    cmd.CommandText = "UPDATE Imports SET Receipt=json_set(Receipt,'$.RoundMatch.Status',$status) WHERE Id=$id";
                    cmd.Parameters.AddWithValue("$status", reason); cmd.Parameters.AddWithValue("$id", id);
                    await cmd.ExecuteNonQueryAsync();
                }
                break;
        }
        var summary = await Get(Player("Raw"));
        Assert.Equal(0, summary.GetProperty("roundCount").GetInt32());
        Assert.Equal(1, summary.GetProperty("coverage").GetProperty("candidateRecordings").GetInt32());
        var coverage = summary.GetProperty("coverage");
        Assert.Equal(1, coverage.GetProperty("excludedUnavailable").GetInt32() + coverage.GetProperty("excludedUnmatchedOrQuarantined").GetInt32());
        using var missing = await client.GetAsync(Round("Raw"));
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        Assert.DoesNotContain(id, summary.GetRawText(), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("conflicting", 0)]
    [InlineData("contradictory-duplicate", 0)]
    [InlineData("equal-duplicate", 1)]
    [InlineData("early-scope", 0)]
    [InlineData("early-recording", 0)]
    [InlineData("malformed", 0)]
    [InlineData("missing-generation", 0)]
    [InlineData("invalid-pair", 0)]
    [InlineData("unknown-weapon", 0)]
    public async Task Tally_conflicts_unknown_identity_and_early_exit_never_establish_accuracy(string variant, int pairs)
    {
        var tally = Tally(0, "Raw", "W", 1, 0, 10, 2, conflicting: variant == "conflicting",
            scope: variant == "early-scope" ? "unconfirmed-round-phase" : "round-end");
        RecordingObservation[] evidence = variant is "contradictory-duplicate" or "equal-duplicate"
            ? [tally, Tally(1, "Raw", "W", 1, 0, 10, variant == "equal-duplicate" ? 2 : 3)] : [tally];
        var id = await Save(evidence, coverage: variant == "early-recording" ? "closed-file-partial-round" : "round-end-observed-partial-coverage");
        switch (variant)
        {
            case "malformed": await Sql("UPDATE Observations SET Json=json_set(Json,'$.EvidenceJson','{bad') WHERE ImportId=$id", id); break;
            case "missing-generation": await Sql("UPDATE Observations SET Json=json_remove(Json,'$.Generation') WHERE ImportId=$id", id); break;
            case "invalid-pair": await Sql("UPDATE Observations SET Json=json_set(Json,'$.EvidenceJson',json_set(json_extract(Json,'$.EvidenceJson'),'$.Hit',11)) WHERE ImportId=$id", id); break;
            case "unknown-weapon": await Sql("UPDATE Observations SET Weapon=NULL WHERE ImportId=$id", id); break;
        }
        if (variant is "missing-generation" or "unknown-weapon")
        {
            Assert.Equal(0, (await Get(Player("Raw"))).GetProperty("roundCount").GetInt32());
            using var unavailable = await client.GetAsync(Round("Raw"));
            Assert.Equal(HttpStatusCode.NotFound, unavailable.StatusCode);
            return;
        }
        var round = await Get(Round("Raw"));
        var final = round.GetProperty("metrics").GetProperty("finalCounts");
        Assert.Equal(1, final.GetProperty("evidenceCount").GetInt32());
        Assert.Equal(pairs, final.GetProperty("pairedEvidenceCount").GetInt32());
        if (pairs == 0) Assert.Equal(JsonValueKind.Null, final.GetProperty("hitRatio").ValueKind);
        else Assert.Equal(0.2, final.GetProperty("hitRatio").GetDouble());
    }

    [Fact]
    public async Task Selected_early_source_does_not_borrow_shorter_recordings_final_counts_and_unknown_killers_do_not_make_deaths()
    {
        await Save([Tally(0, "Raw", "W", 1, 0, 10, 2)], duration: 10, coverage: "round-end-observed-partial-coverage");
        await Save([Event(0, "kill", 1, PlayerName: "Raw", VictimName: null),
            Event(1, "kill", 2, VictimName: "Raw"), Event(2, "teamkill", 3, VictimName: "Raw")], duration: 100);
        var round = await Get(Round("Raw"));
        var metrics = round.GetProperty("metrics");
        Assert.Equal(1, metrics.GetProperty("kills").GetInt64());
        Assert.Equal(0, metrics.GetProperty("deaths").GetInt64());
        Assert.Equal(0, metrics.GetProperty("teamkillDeaths").GetInt64());
        Assert.Equal(1, metrics.GetProperty("killDeathRatio").GetDouble());
        Assert.Equal(JsonValueKind.Null, metrics.GetProperty("finalCounts").GetProperty("fired").ValueKind);
        Assert.Single(round.GetProperty("events").EnumerateArray());
    }

    [Theory]
    [InlineData("candidates")]
    [InlineData("round-candidates")]
    [InlineData("rounds")]
    [InlineData("weapons")]
    [InlineData("tallies")]
    [InlineData("events")]
    [InlineData("events-unattributed")]
    public async Task Resource_bounds_return_422_instead_of_silent_truncated_totals(string bound)
    {
        var id = await Save(bound == "tallies" ? [Tally(0, "Raw", "W", 1, 0, 10, 2)]
            : bound == "events-unattributed" ? [Event(0, "kill", 1, VictimName: "Raw")]
            : [Event(0, "kill", 1, PlayerName: "Raw", VictimName: "Other", Weapon: "W")]);
        if (bound is "candidates" or "round-candidates" or "rounds")
        {
            var count = bound == "rounds" ? 1001 : 10000;
            await using var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Database, Pooling = false }.ToString());
            await db.OpenAsync();
            using var cmd = db.CreateCommand();
            cmd.CommandText = """
                WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<$count)
                INSERT INTO Imports(Id,UserId,Hash,Receipt) SELECT 'extra-'||v,8,'hash-'||v,
                    json_set(Receipt,'$.RoundMatch.RoundId',CASE WHEN $different=1 THEN 'round-'||v ELSE 'round-other' END)
                FROM n CROSS JOIN Imports WHERE Id=$id;
                INSERT INTO Observations(ImportId,Sequence,Json,PlayerName,VictimName,Weapon,Type,ServerGuid,RoundId,TimeSeconds) SELECT i.Id,0,o.Json,o.PlayerName,o.VictimName,o.Weapon,o.Type,o.ServerGuid,
                    json_extract(i.Receipt,'$.RoundMatch.RoundId'),o.TimeSeconds
                FROM Imports i CROSS JOIN Observations o WHERE i.UserId=8 AND o.ImportId=$id;
                """;
            cmd.Parameters.AddWithValue("$id", id); cmd.Parameters.AddWithValue("$count", count);
            cmd.Parameters.AddWithValue("$different", bound == "rounds" ? 1 : 0);
            await cmd.ExecuteNonQueryAsync();
        }
        else
        {
            await using var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Database, Pooling = false }.ToString());
            await db.OpenAsync();
            using var cmd = db.CreateCommand();
            cmd.CommandText = """
                WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<$count)
                INSERT INTO Observations(ImportId,Sequence,Json,PlayerName,VictimName,Weapon,Type,ServerGuid,RoundId,TimeSeconds) SELECT o.ImportId,v,
                    json_set(o.Json,'$.Sequence',v,'$.Weapon',CASE WHEN $weapons=1 THEN 'W'||v ELSE o.Weapon END),
                    o.PlayerName,o.VictimName,
                    CASE WHEN $weapons=1 THEN 'W'||v ELSE o.Weapon END,o.Type,o.ServerGuid,o.RoundId,o.TimeSeconds
                FROM n CROSS JOIN Observations o WHERE o.ImportId=$id AND o.Sequence=0;
                """;
            cmd.Parameters.AddWithValue("$id", id);
            cmd.Parameters.AddWithValue("$count", bound == "weapons" ? 256 : bound == "tallies" ? 4096 : 50000);
            cmd.Parameters.AddWithValue("$weapons", bound == "weapons" ? 1 : 0);
            await cmd.ExecuteNonQueryAsync();
        }
        using var response = await client.GetAsync(bound == "round-candidates" ? Round("Raw") : Player("Raw"));
        Assert.Equal(HttpStatusCode.UnprocessableEntity, response.StatusCode);
    }

    [Theory]
    [InlineData("   ")]
    [InlineData(" Raw+Name&/#% ")]
    [InlineData("literal%2Fname")]
    [InlineData("literal/name")]
    public async Task URL_decoding_preserves_opaque_name_whitespace_and_reserved_characters_exactly_once(string name)
    {
        await Save([Event(0, "capture", 1, PlayerName: name)], round: " round+/%2F ");
        var summary = await Get(Player(name));
        Assert.Equal(name, summary.GetProperty("playerName").GetString());
        Assert.Equal(1, summary.GetProperty("metrics").GetProperty("captures").GetInt64());
        var round = await Get(Round(name, " round+/%2F "));
        Assert.Equal(" round+/%2F ", round.GetProperty("roundId").GetString());
        Assert.Equal(name, round.GetProperty("playerName").GetString());
    }

    [Fact]
    public async Task Explicit_self_targets_do_not_count_but_distinct_players_with_the_same_raw_name_contribute_both_roles()
    {
        await Save([Event(0, "kill", 1, 1, "Raw", 1, "Raw", "W"),
            Event(1, "teamkill", 2, 1, "Raw", 1, "Raw", "W")], duration: 200);
        await Save([Event(0, "kill", 3, 1, "Raw", 2, "Raw", "W"),
            Event(1, "teamkill", 4, 1, "Raw", 2, "Raw", "W")]);
        var round = await Get(Round("Raw"));
        var metrics = round.GetProperty("metrics");
        Assert.Equal(1, metrics.GetProperty("kills").GetInt64());
        Assert.Equal(1, metrics.GetProperty("deaths").GetInt64());
        Assert.Equal(1, metrics.GetProperty("teamkills").GetInt64());
        Assert.Equal(1, metrics.GetProperty("teamkillDeaths").GetInt64());
        Assert.Equal(2, round.GetProperty("events").GetArrayLength());
    }

    [Fact]
    public async Task Anonymous_empty_summary_is_honest_zero_unavailable_and_private_routes_still_require_authentication()
    {
        var json = await Get(Player(" RawName "));
        Assert.Equal(" RawName ", json.GetProperty("playerName").GetString());
        Assert.Equal(0, json.GetProperty("roundCount").GetInt32());
        Assert.Equal(0, json.GetProperty("metrics").GetProperty("kills").GetInt64());
        Assert.Equal(JsonValueKind.Null, json.GetProperty("metrics").GetProperty("finalCounts").GetProperty("hitRatio").ValueKind);
        Assert.Empty(json.GetProperty("weapons").EnumerateArray());
        using var round = await client.GetAsync(Round(" RawName "));
        Assert.Equal(HttpStatusCode.NotFound, round.StatusCode);
        using var deniedUpload = await client.PostAsync("/stats/game/recording-stats", new StringContent("not a recording"));
        Assert.Equal(HttpStatusCode.Unauthorized, deniedUpload.StatusCode);
        foreach (var path in new[] { "/stats/game/recording-stats", "/stats/game/recording-stats/00000000-0000-0000-0000-000000000001", "/stats/game/recording-stats/00000000-0000-0000-0000-000000000001/observations" })
        {
            using var denied = await client.GetAsync(path);
            Assert.Equal(HttpStatusCode.Unauthorized, denied.StatusCode);
        }
    }
}
