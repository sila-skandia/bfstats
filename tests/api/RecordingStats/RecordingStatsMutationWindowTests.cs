using System.Text.Json;
using api.RecordingStats;
using api.RecordingStats.Models;
using api.tests.Recordings;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using NodaTime;
using NodaTime.Serialization.SystemTextJson;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsMutationWindowTests : IDisposable
{
    private readonly string directory = Path.Combine(Path.GetTempPath(), "recording-window-" + Guid.NewGuid().ToString("N"));
    private string Database => Path.Combine(directory, "stats.db");
    private RecordingStatsStore Store => new(Options.Create(new RecordingStatsOptions { Path = Database }));
    private static readonly Instant End = Instant.FromUtc(2026, 12, 1, 12, 0);
    private static Instant Cutoff => End + Duration.FromDays(14);
    private static readonly JsonSerializerOptions Json = new JsonSerializerOptions().ConfigureForNodaTime(DateTimeZoneProviders.Tzdb);
    // JSON allows the regression to execute against the old model, which discards the missing end context.
    private static RecordingStatsRoundMatch Match => JsonSerializer.Deserialize<RecordingStatsRoundMatch>(
        "{\"Status\":\"matched-inferred\",\"RoundId\":\"canonical\",\"ServerGuid\":\"server\",\"CanonicalEndUtc\":\"2026-12-01T12:00:00Z\"}", Json)!;
    private static Task<ParsedRecordingStats> Parse() => RecordingStatsParser.ParseAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), new(), default);
    public void Dispose() { if (Directory.Exists(directory)) Directory.Delete(directory, true); }

    [Fact]
    public async Task Too_late_is_structured_information_not_a_warning_and_partial_coverage_is_not_a_conflict()
    {
        var log = new CaptureLogger();
        var clock = new TestClock(End);
        var store = new RecordingStatsStore(Options.Create(new RecordingStatsOptions { Path = Database }), clock, log);
        var parsed = await Parse();
        var first = await store.SaveAsync(parsed, 7, Match, End, default);
        clock.Now = Cutoff;
        await store.SaveStoredAsync(parsed with { Coverage = "round-end-observed-partial-coverage" }, 7, Match, End, true, default);
        var ignored = Assert.Single(log.Entries, x => x.Event.Id == 4201);
        Assert.Equal(LogLevel.Information, ignored.Level);
        Assert.Equal(first.Id, ignored.Fields["ImportId"]);
        Assert.Equal(first.RecordedRoundId, ignored.Fields["RecordedRoundId"]);
        Assert.Equal("canonical", ignored.Fields["MasterRoundId"]);
        Assert.DoesNotContain(log.Entries, x => x.Level is LogLevel.Warning or LogLevel.Error or LogLevel.Critical);
        Assert.DoesNotContain(log.Entries.SelectMany(x => x.Fields.Keys), x => x is "Players" or "Recording" or "Token");
    }

    private sealed class CaptureLogger : ILogger<RecordingStatsStore>
    {
        public List<(LogLevel Level, EventId Event, Dictionary<string, object?> Fields)> Entries { get; } = [];
        public bool IsEnabled(LogLevel logLevel) => true;
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
            Entries.Add((logLevel, eventId, ((IEnumerable<KeyValuePair<string, object?>>)state!).ToDictionary(x => x.Key, x => x.Value)));
    }

    [Fact]
    public async Task Unrepresentable_observation_end_is_unknown_not_an_overflow_or_guessed_boundary()
    {
        var parsed = (await Parse()) with { StartUtc = "9999-12-31T23:59:59Z", DurationSeconds = 10 };
        var first = await Store.SaveAsync(parsed, 7, RecordingStatsRoundMatch.Unmatched, End, default);
        Assert.NotNull(first.Source!.ObservedStartUtc);
        Assert.Null(first.Source.ObservedEndUtc);
        Assert.Equal(Cutoff, first.MutationDeadline);
    }

    [Fact]
    public async Task Replacement_of_legacy_known_round_reads_primary_end_even_when_current_file_cannot_rematch()
    {
        using var primary = new RecordingFixture();
        primary.Clock.Now = Cutoff;
        primary.Db.Servers.Add(new api.PlayerTracking.GameServer { Guid = "server", Name = "Test server", Ip = "127.0.0.1", Port = 14567, Game = "bf1942", GameId = "bf1942" });
        primary.Db.Rounds.Add(new api.PlayerTracking.Round { RoundId = "canonical", ServerGuid = "server", MapName = "wake", GameType = "conquest",
            StartTime = (End - Duration.FromMinutes(10)).ToDateTimeUtc(), EndTime = End.ToDateTimeUtc() });
        await primary.Db.SaveChangesAsync();
        var options = Options.Create(new RecordingStatsOptions { Path = Database });
        var store = new RecordingStatsStore(options);
        var parsed = await Parse();
        var old = await store.SaveAsync(parsed, 7, Match with { CanonicalEndUtc = null }, Cutoff - Duration.FromDays(1), default);
        var service = new RecordingStatsService(store, new RecordingStatsRoundMatcher(primary.Db, primary.Clock), primary.Clock, options);
        using (var queryOnly = primary.Connection.CreateCommand())
        { queryOnly.CommandText = "PRAGMA query_only=ON"; await queryOnly.ExecuteNonQueryAsync(); }
        var late = await service.ImportStoredAsync(RecordingStatsParserTests.Stream(RecordingStatsParserTests.Sample), 7,
            parsed.ContentHash, true, _ => Task.CompletedTask, default);
        Assert.Equal("ignored-too-late", late.Outcome);
        Assert.Equal(old.ImportedAt, (await store.GetAsync(old.Id, 7, default))!.ImportedAt);
        await using var context = Context();
        Assert.Equal(Cutoff, (await context.RecordedRounds.SingleAsync()).MutationDeadline);
    }

    [Fact]
    public async Task Replacing_an_existing_unmatched_source_does_not_silently_publish_it_or_create_another_round_contribution()
    {
        var parsed = await Parse();
        var first = await Store.SaveAsync(parsed, 7, RecordingStatsRoundMatch.Unmatched, End, default);
        var replaced = await Store.SaveStoredAsync(parsed, 7, Match, End + Duration.FromDays(1), true, default);
        Assert.Null(replaced.RoundMatch.RoundId);
        Assert.Equal(first.RecordedRoundId, replaced.RecordedRoundId);
        await using var context = Context();
        Assert.Null((await context.Observations.SingleAsync()).RoundId);
        Assert.Single(await context.RecordedRounds.ToArrayAsync());
    }

    [Fact]
    public async Task Late_replacement_and_exact_retry_leave_accepted_receipt_and_all_observation_values_unchanged()
    {
        var parsed = await Parse();
        var first = await Store.SaveAsync(parsed, 7, Match, End, default);
        await using var check = Context();
        var beforeReceipt = (await check.Imports.AsNoTracking().SingleAsync()).Receipt;
        var beforeRows = JsonSerializer.Serialize(await check.Observations.AsNoTracking().ToArrayAsync());
        var changed = parsed with { Mod = "dc", DurationSeconds = 9000, Coverage = "round-end-observed-partial-coverage", Observations = [] };
        var replaced = await Store.SaveStoredAsync(changed, 7, Match with { CanonicalEndUtc = Cutoff }, Cutoff, true, default);
        Assert.Equal("ignored-too-late", replaced.Outcome);
        Assert.Equal(first.Id, replaced.Id);
        var retry = await Store.SaveAsync(parsed, 7, Match, Cutoff + Duration.FromDays(10), default);
        Assert.True(retry.Duplicate);
        Assert.Equal("accepted", retry.Outcome);
        Assert.Equal(beforeReceipt, (await check.Imports.AsNoTracking().SingleAsync()).Receipt);
        Assert.Equal(beforeRows, JsonSerializer.Serialize(await check.Observations.AsNoTracking().ToArrayAsync()));
        Assert.Equal(Cutoff, (await check.RecordedRounds.SingleAsync()).MutationDeadline);
    }

    [Fact]
    public async Task Erasing_an_unadopted_legacy_canonical_import_keeps_a_closure_marker_without_its_evidence()
    {
        var parsed = await Parse();
        await Store.SaveAsync(parsed, 7, Match, End, default);
        await using (var context = Context())
        {
            // The generated upgrade deliberately leaves legacy receipts untouched; reproduce that state.
            await context.Imports.ExecuteUpdateAsync(s => s.SetProperty(x => x.RecordedRoundId, (string?)null));
            await context.RecordedRounds.ExecuteDeleteAsync();
        }
        Assert.Equal(1, await Store.DeleteUploaderAsync(7, default));
        var late = await Store.SaveAsync(parsed with { ContentHash = new string('c', 64) }, 8, Match, Cutoff, default);
        Assert.Equal("ignored-too-late", late.Outcome);
        Assert.Empty(await Store.ObservationsAsync(late.Id, 8, -1, 500, default));
    }

    [Theory]
    [InlineData(false, false, 0)]
    [InlineData(true, false, 0)]
    [InlineData(false, true, 0)]
    [InlineData(true, true, 0)]
    [InlineData(false, false, 3)]
    [InlineData(false, false, -3)]
    public async Task Legacy_erasure_preserves_the_global_accepted_anchor_regardless_of_uploader_order(bool eraseEarlier, bool knownEnd, int markerOffsetDays)
    {
        Directory.CreateDirectory(directory);
        var parsed = await Parse();
        var match = Match with { CanonicalEndUtc = knownEnd ? End - Duration.FromDays(2) : null };
        var early = new RecordingStatsReceipt("early", false, End, new string('a', 64), parsed.Level, parsed.ServerName,
            parsed.DurationSeconds, parsed.Coverage, parsed.Trust, match,
            new Dictionary<string, int> { ["kill"] = 1 }, [], [], parsed.AccuracyUnavailableReason);
        var later = early with { Id = "later", ContentHash = new string('b', 64), ImportedAt = End + Duration.FromDays(5) };
        var ignored = early with { Id = "ignored", ContentHash = new string('c', 64), ImportedAt = End - Duration.FromDays(10), Outcome = "ignored-too-late" };
        await using (var context = Context())
        {
            await context.GetService<IMigrator>().MigrateAsync("20261227060905_AddRecordingMod");
            foreach (var (receipt, user) in new[] { (early, 7), (later, 8), (ignored, 9) })
            {
                var json = JsonSerializer.Serialize(receipt, Json);
                // Accepted legacy receipts have neither mutation-window fields nor an explicit outcome.
                await context.Database.ExecuteSqlInterpolatedAsync($"INSERT INTO Imports(Id,UserId,Hash,Receipt) VALUES({receipt.Id},{user},{receipt.ContentHash},json_remove({json},'$.RecordedRoundId','$.MutationDeadline','$.Source'))");
                if (receipt.Outcome == "accepted")
                {
                    await context.Database.ExecuteSqlInterpolatedAsync($"UPDATE Imports SET Receipt=json_remove(Receipt,'$.Outcome') WHERE Id={receipt.Id}");
                    await context.Database.ExecuteSqlInterpolatedAsync($"INSERT INTO Observations(ImportId,Sequence,Json,Type,RoundId) VALUES({receipt.Id},{0},{"evidence-" + receipt.Id},{"kill"},{"canonical"})");
                }
            }
        }
        var now = Cutoff + Duration.FromDays(1); // Between the earlier and later fallback deadlines.
        var store = new RecordingStatsStore(Options.Create(new RecordingStatsOptions { Path = Database }), new TestClock(now), new CaptureLogger());
        var erasedUser = eraseEarlier ? 7 : 8;
        var surviving = eraseEarlier ? later : early;
        await store.ListAsync(7, 1, default); // Apply the real mutation-window migration before inspecting EF entities.
        await using var check = Context();
        if (markerOffsetDays != 0)
        {
            // A previously adopted marker may already be stricter, or still need the earliest legacy fallback.
            check.RecordedRounds.Add(new()
            {
                Id = "existing-marker", MasterRoundId = match.RoundId, AnchorUtc = End + Duration.FromDays(markerOffsetDays),
                AnchorProvenance = "first-admission-unknown-round-end", MutationDeadline = Cutoff + Duration.FromDays(markerOffsetDays)
            });
            await check.SaveChangesAsync();
        }
        var beforeReceipt = (await check.Imports.AsNoTracking().SingleAsync(x => x.Id == surviving.Id)).Receipt;
        var beforeRows = JsonSerializer.Serialize(await check.Observations.AsNoTracking().Where(x => x.ImportId == surviving.Id).ToArrayAsync());

        Assert.Equal(1, await store.DeleteUploaderAsync(erasedUser, default));
        var late = await store.SaveAsync(parsed with { ContentHash = new string('d', 64) }, 10, match, now, default);

        Assert.Equal("ignored-too-late", late.Outcome);
        Assert.Empty(await store.ObservationsAsync(late.Id, 10, -1, 500, default));
        var marker = await check.RecordedRounds.AsNoTracking().SingleAsync();
        var expectedAnchor = markerOffsetDays < 0 ? End + Duration.FromDays(markerOffsetDays) : match.CanonicalEndUtc ?? End;
        Assert.Equal(expectedAnchor, marker.AnchorUtc);
        Assert.Equal(expectedAnchor + Duration.FromDays(14), marker.MutationDeadline);
        Assert.Equal(knownEnd ? "primary-round-end" : "first-admission-unknown-round-end", marker.AnchorProvenance);
        Assert.True(marker.Closed);
        Assert.Equal(beforeReceipt, (await check.Imports.AsNoTracking().SingleAsync(x => x.Id == surviving.Id)).Receipt);
        Assert.Equal(beforeRows, JsonSerializer.Serialize(await check.Observations.AsNoTracking().Where(x => x.ImportId == surviving.Id).ToArrayAsync()));
        Assert.False(await check.Imports.AnyAsync(x => x.UserId == erasedUser));
        Assert.False(await check.Observations.AnyAsync(x => x.ImportId == (eraseEarlier ? early.Id : later.Id)));
        Assert.Equal(erasedUser, (await check.DeletedUploaders.SingleAsync()).UserId);
        Assert.Null(await store.GetAsync(surviving.Id, erasedUser, default));
        var error = await Assert.ThrowsAsync<api.Recordings.RecordingRejectedException>(() => store.SaveAsync(parsed, erasedUser, match, now, default));
        Assert.Equal(410, error.StatusCode);
    }

    [Fact]
    public async Task Old_first_import_seals_once_and_erasure_still_deletes_evidence_without_reopening_identity()
    {
        var parsed = await Parse();
        var first = await Store.SaveAsync(parsed, 7, Match, Cutoff + Duration.FromDays(30), default);
        Assert.Equal("accepted", first.Outcome);
        Assert.Single(await Store.ObservationsAsync(first.Id, 7, -1, 500, default));
        Assert.Equal(1, await Store.DeleteUploaderAsync(7, default));
        var late = await Store.SaveAsync(parsed with { ContentHash = new string('a', 64) }, 8, Match, Cutoff + Duration.FromDays(31), default);
        Assert.Equal("ignored-too-late", late.Outcome);
        Assert.Empty(await Store.ObservationsAsync(late.Id, 8, -1, 500, default));
        await using var context = Context();
        Assert.True((await context.RecordedRounds.SingleAsync()).Closed);
        Assert.Empty(await context.Observations.ToArrayAsync());
        var error = await Assert.ThrowsAsync<api.Recordings.RecordingRejectedException>(() => Store.SaveAsync(parsed, 7, Match, Cutoff, default));
        Assert.Equal(410, error.StatusCode);
    }

    [Theory]
    [InlineData("closed-file-partial-round", "round-end-observed-partial-coverage")]
    [InlineData("round-end-observed-partial-coverage", "closed-file-partial-round")]
    public async Task Different_coverage_and_later_client_metadata_never_slide_canonical_deadline(string initial, string later)
    {
        var parsed = (await Parse()) with { Coverage = initial };
        var first = await Store.SaveAsync(parsed, 7, Match, End, default);
        var partial = await Store.SaveAsync(parsed with { ContentHash = new string('a', 64), Coverage = later, StartUtc = "2026-12-31T00:00:00Z" },
            8, Match with { CanonicalEndUtc = End + Duration.FromDays(100) }, Cutoff - Duration.FromSeconds(1), default);
        Assert.Equal(first.RecordedRoundId, partial.RecordedRoundId);
        Assert.Equal(Cutoff, partial.MutationDeadline);
        Assert.Equal("accepted", partial.Outcome);
        var late = await Store.SaveAsync(parsed with { ContentHash = new string('b', 64) }, 9, Match, Cutoff, default);
        Assert.Equal("ignored-too-late", late.Outcome);
    }

    [Fact]
    public async Task Explicit_UTC_is_an_observation_interval_not_an_actual_round_boundary()
    {
        var parsed = (await Parse()) with { StartUtc = "2026-12-01T11:00:00Z", DurationSeconds = 10 };
        var first = await Store.SaveAsync(parsed, 7, Match, End, default);
        Assert.Equal(End - Duration.FromHours(1), first.Source!.ObservedStartUtc);
        Assert.Equal(End - Duration.FromHours(1) + Duration.FromSeconds(10), first.Source.ObservedEndUtc);
        Assert.Equal("recording-observation-interval-not-round-boundaries", first.Source.BoundaryProvenance);
        Assert.Equal("client-header-startUtc-unverified", first.Source.TimestampProvenance);
        Assert.Equal(parsed.ServerName, first.ServerName);
        Assert.Equal(parsed.Level, first.Level);
        Assert.Equal(Match.ServerGuid, first.RoundMatch.ServerGuid);
        Assert.Equal(Cutoff, first.MutationDeadline);
    }

    [Fact]
    public async Task Late_upload_at_account_cap_is_successful_and_reuses_only_own_round_receipt()
    {
        var store = new RecordingStatsStore(Options.Create(new RecordingStatsOptions { Path = Database, MaxImportsPerAccount = 1 }));
        var parsed = await Parse();
        var first = await store.SaveAsync(parsed, 7, Match, End, default);
        var late = await store.SaveAsync(parsed with { ContentHash = new string('f', 64) }, 7, Match, Cutoff, default);
        Assert.Equal("ignored-too-late", late.Outcome);
        Assert.Equal(first.Id, late.Id);
        Assert.Equal(first.ImportedAt, (await store.GetAsync(first.Id, 7, default))!.ImportedAt);
        Assert.Single(await store.ObservationsAsync(first.Id, 7, -1, 500, default));
    }

    [Fact]
    public async Task Admission_rechecks_injected_clock_instead_of_a_stale_request_timestamp()
    {
        var clock = new TestClock(End);
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton<IClock>(clock);
        services.AddRecordingStats(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["RecordingStats:Path"] = Database }).Build());
        await using var provider = services.BuildServiceProvider();
        var store = provider.GetRequiredService<RecordingStatsStore>();
        var parsed = await Parse();
        await store.SaveAsync(parsed, 7, Match, End, default);
        clock.Now = Cutoff;
        var late = await store.SaveAsync(parsed with { ContentHash = new string('d', 64) }, 8, Match, End, default);
        Assert.Equal("ignored-too-late", late.Outcome);
    }

    [Fact]
    public async Task Established_primary_end_shortens_unknown_end_fallback_but_later_metadata_never_extends_it()
    {
        var parsed = await Parse();
        var first = await Store.SaveAsync(parsed, 7, Match with { CanonicalEndUtc = null }, End + Duration.FromDays(1), default);
        var late = await Store.SaveAsync(parsed with { ContentHash = new string('e', 64) }, 8, Match, Cutoff, default);
        Assert.Equal("ignored-too-late", late.Outcome);
        Assert.Equal(Cutoff, late.MutationDeadline);
        var retry = await Store.SaveStoredAsync(parsed with { Observations = [] }, 7,
            Match with { CanonicalEndUtc = Cutoff + Duration.FromDays(100) }, Cutoff, true, default);
        Assert.Equal("ignored-too-late", retry.Outcome);
        Assert.Single(await Store.ObservationsAsync(first.Id, 7, -1, 500, default));
    }

    [Fact]
    public async Task Unknown_local_clock_is_retained_as_uncertain_source_context_with_bounded_non_sliding_admission_anchor()
    {
        var parsed = (await Parse()) with { StartUtc = null, StartLocal = "20261201-120000" };
        var first = await Store.SaveAsync(parsed, 7, RecordingStatsRoundMatch.Unmatched, End, default);
        var source = JsonSerializer.SerializeToElement(first, Json).GetProperty("Source");
        Assert.Equal("conquest", source.GetProperty("Mode").GetString());
        Assert.Equal(parsed.StartLocal, source.GetProperty("StartLocal").GetString());
        Assert.Equal(JsonValueKind.Null, source.GetProperty("ObservedStartUtc").ValueKind);
        Assert.Equal(JsonValueKind.Null, source.GetProperty("ObservedEndUtc").ValueKind);
        Assert.Equal("unknown-timezone", source.GetProperty("TimestampProvenance").GetString());
        Assert.Equal(Cutoff, first.MutationDeadline);
        var changed = parsed with { StartUtc = "2026-12-30T00:00:00Z", Observations = [] };
        var replaced = await Store.SaveStoredAsync(changed, 7, RecordingStatsRoundMatch.Unmatched, Cutoff, true, default);
        Assert.Equal("ignored-too-late", replaced.Outcome);
        Assert.Single(await Store.ObservationsAsync(first.Id, 7, -1, 500, default));
        Assert.Equal(first.ImportedAt, (await Store.GetAsync(first.Id, 7, default))!.ImportedAt);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Populated_previous_EF_schema_is_not_a_blank_historical_round_after_upgrade(bool emptyEvidence)
    {
        Directory.CreateDirectory(directory);
        var parsed = await Parse();
        var old = new RecordingStatsReceipt("legacy", false, End, parsed.ContentHash, parsed.Level, parsed.ServerName,
            parsed.DurationSeconds, parsed.Coverage, parsed.Trust, Match with { CanonicalEndUtc = null },
            new Dictionary<string, int> { ["kill"] = 1 }, [], [], parsed.AccuracyUnavailableReason);
        var json = JsonSerializer.Serialize(old, Json);
        await using (var context = Context())
        {
            await context.GetService<IMigrator>().MigrateAsync("20261227060905_AddRecordingMod");
            await context.Database.ExecuteSqlInterpolatedAsync($"INSERT INTO Imports(Id,UserId,Hash,Receipt) VALUES({old.Id},{7},{old.ContentHash},{json})");
            if (!emptyEvidence)
                await context.Database.ExecuteSqlInterpolatedAsync($"INSERT INTO Observations(ImportId,Sequence,Json,Type,RoundId) VALUES({old.Id},{0},{"legacy-evidence"},{"kill"},{"canonical"})");
            await context.Database.ExecuteSqlRawAsync("INSERT INTO DeletedUploaders(UserId) VALUES(99)");
        }
        var late = await Store.SaveAsync(parsed with { ContentHash = new string('c', 64) }, 8, Match, Cutoff, default);
        Assert.Equal("ignored-too-late", late.Outcome);
        await using var check = Context();
        Assert.Equal(json, (await check.Imports.SingleAsync(x => x.Id == old.Id)).Receipt);
        if (emptyEvidence) Assert.Empty(await check.Observations.ToArrayAsync());
        else Assert.Equal("legacy-evidence", (await check.Observations.SingleAsync()).Json);
        Assert.Equal(99, (await check.DeletedUploaders.SingleAsync()).UserId);
        Assert.True((await check.RecordedRounds.SingleAsync()).Closed);
        Assert.Equal(3, (await check.Database.GetAppliedMigrationsAsync()).Count());
    }

    private RecordingStatsDbContext Context() => new(new DbContextOptionsBuilder<RecordingStatsDbContext>().UseSqlite($"Data Source={Database};Pooling=False").Options);

    [Theory]
    [InlineData(-1, true)]
    [InlineData(0, false)]
    [InlineData(1, false)]
    public async Task Canonical_end_has_a_fixed_inclusive_cutoff_and_late_receipts_are_owned(int seconds, bool accepted)
    {
        var parsed = await Parse();
        var first = await Store.SaveAsync(parsed, 7, Match, End, default);
        var late = await Store.SaveAsync(parsed with { ContentHash = new string('b', 64), Coverage = "closed-file-partial-round" },
            8, Match, Cutoff + Duration.FromSeconds(seconds), default);
        var observations = await Store.ObservationsAsync(late.Id, 8, -1, 500, default);
        Assert.Equal(accepted ? parsed.Observations.Count : 0, observations.Count);
        Assert.Equal(accepted ? "accepted" : "ignored-too-late", JsonSerializer.SerializeToElement(late).GetProperty("Outcome").GetString());
        Assert.NotEqual(first.Id, late.Id);
        Assert.Null(await Store.GetAsync(late.Id, 7, default));
        Assert.Equal(late.Id, (await Store.GetAsync(late.Id, 8, default))!.Id);
    }
}
