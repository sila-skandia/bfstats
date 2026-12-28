using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using api.GameSignIn;
using api.GameSignIn.Models;
using api.PlayerTracking;
using api.Recordings;
using api.RecordingStats;
using api.tests.Recordings;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NodaTime;
using NodaTime.Serialization.SystemTextJson;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsMutationWindowHttpTests
{
    [Fact]
    public async Task Real_native_auth_multipart_cutoff_receipt_ownership_and_public_playback_remain_independent()
    {
        using var primary = new RecordingFixture();
        var start = Instant.FromUtc(2026, 12, 23, 22, 17, 34);
        var end = start + Duration.FromMinutes(10);
        primary.Clock.Now = end;
        primary.Db.Servers.Add(new GameServer { Guid = "window-server", Name = "Test server", Ip = "127.0.0.1", Port = 14567, Game = "bf1942", GameId = "bf1942" });
        primary.Db.Rounds.Add(new Round { RoundId = "window-round", ServerGuid = "window-server", MapName = "wake", GameType = "conquest",
            StartTime = start.ToDateTimeUtc(), EndTime = end.ToDateTimeUtc() });
        foreach (var name in new[] { " skandia ", "Other", "Third" })
        {
            primary.Db.Players.Add(new Player { Name = name, FirstSeen = start.ToDateTimeUtc(), LastSeen = end.ToDateTimeUtc() });
            primary.Db.PlayerSessions.Add(new PlayerSession { PlayerName = name, ServerGuid = "window-server", RoundId = "window-round",
                MapName = "wake", GameType = "conquest", StartTime = start.ToDateTimeUtc(), LastSeenTime = end.ToDateTimeUtc() });
        }
        foreach (var (raw, user, scopes) in new[] { ("bf42_window_one", primary.Uploader.Id, "stats:upload"),
                     ("bf42_window_two", primary.Other.Id, "stats:upload"), ("bf42_window_legacy", primary.Uploader.Id, "recordings:upload") })
            primary.Db.GameTokens.Add(new GameToken { Id = Guid.NewGuid(), UserId = user, TokenHash = GameSignInRules.Hash(raw), Scope = scopes,
                CreatedAt = end, LastUsedAt = end });
        await primary.Db.SaveChangesAsync();
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Testing" });
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Configuration["RecordingStats:Path"] = Path.Combine(primary.Directory, "window.db");
        builder.Services.AddScoped(_ => new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(primary.Connection).Options));
        builder.Services.AddSingleton<IClock>(primary.Clock);
        builder.Services.AddScoped<IGameSignInService, GameSignInService>();
        builder.Services.AddRecordingStats(builder.Configuration);
        builder.Services.AddAuthentication(GameTokenAuthenticationHandler.SchemeName)
            .AddScheme<AuthenticationSchemeOptions, GameTokenAuthenticationHandler>(GameTokenAuthenticationHandler.SchemeName, null);
        builder.Services.AddAuthorization(GameTokenAuthenticationHandler.AddPolicies);
        builder.Services.AddRateLimiter(o => o.AddConcurrencyLimiter(RecordingsController.UploadLimit, p => p.PermitLimit = 10));
        builder.Services.AddControllers().AddApplicationPart(typeof(RecordingStatsController).Assembly)
            .AddJsonOptions(o => o.JsonSerializerOptions.ConfigureForNodaTime(DateTimeZoneProviders.Tzdb));
        await using var app = builder.Build();
        app.UseAuthentication(); app.UseAuthorization(); app.UseRateLimiter(); app.MapControllers();
        await app.StartAsync();
        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        const string route = "/stats/game/recording-stats";
        var source = RecordingStatsParserTests.Sample
            .Replace("\"game\":\"bf1942\"", "\"game\":\"bf1942\",\"startUtc\":\"2026-12-23T22:17:34Z\"", StringComparison.Ordinal)
            .Replace("[2,2,0,\"Other\",0]", "[2,2,0,\"Other\",0],[3,1,0,\"Third\",0]", StringComparison.Ordinal);
        try
        {
            using var anonymous = await client.PostAsync(route, new StringContent("not a recording"));
            Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "bf42_window_legacy");
            using var noConsent = await client.PostAsync(route, new StringContent("not a recording"));
            Assert.Equal(HttpStatusCode.Forbidden, noConsent.StatusCode);
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "bf42_window_one");
            var first = await Upload(source);
            Assert.Equal("accepted", first.GetProperty("outcome").GetString());
            Assert.Equal("window-round", first.GetProperty("roundMatch").GetProperty("roundId").GetString());
            Assert.Equal("2026-12-23T22:27:34Z", first.GetProperty("roundMatch").GetProperty("canonicalEndUtc").GetString());
            var firstId = first.GetProperty("id").GetString();
            using var before = await client.GetAsync(route + "/" + firstId);
            var beforeJson = await before.Content.ReadAsStringAsync();
            var publicRoute = "/stats/recording-stats/players/" + Uri.EscapeDataString(" skandia ");
            using var publicBefore = await client.GetAsync(publicRoute);
            Assert.Equal(HttpStatusCode.OK, publicBefore.StatusCode);
            var publicBeforeJson = await publicBefore.Content.ReadAsStringAsync();
            primary.Clock.Now = end + Duration.FromDays(14);
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "bf42_window_two");
            var lateSource = source.Replace("No4", "K98", StringComparison.Ordinal);
            var late = await Upload(lateSource);
            Assert.Equal("ignored-too-late", late.GetProperty("outcome").GetString());
            var lateId = late.GetProperty("id").GetString();
            Assert.NotEqual(firstId, lateId);
            Assert.True(Guid.TryParse(lateId, out _)); // Native receipt-ID contract remains intact.
            using var own = await client.GetAsync(route + "/" + lateId);
            Assert.Equal(HttpStatusCode.OK, own.StatusCode);
            using var ownJson = JsonDocument.Parse(await own.Content.ReadAsStringAsync());
            Assert.Equal("ignored-too-late", ownJson.RootElement.GetProperty("outcome").GetString());
            using var forbidden = await client.GetAsync(route + "/" + firstId);
            Assert.Equal(HttpStatusCode.NotFound, forbidden.StatusCode);
            using var observations = await client.GetAsync(route + "/" + lateId + "/observations");
            Assert.Equal("[]", await observations.Content.ReadAsStringAsync());
            var ignoredRetry = await Upload(lateSource);
            Assert.Equal(lateId, ignoredRetry.GetProperty("id").GetString());
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "bf42_window_one");
            var retry = await Upload(source);
            Assert.Equal(firstId, retry.GetProperty("id").GetString());
            Assert.True(retry.GetProperty("duplicate").GetBoolean());
            Assert.Equal("accepted", retry.GetProperty("outcome").GetString());
            using var after = await client.GetAsync(route + "/" + firstId);
            Assert.Equal(beforeJson, await after.Content.ReadAsStringAsync());
            using var publicAfter = await client.GetAsync(publicRoute);
            Assert.Equal(HttpStatusCode.OK, publicAfter.StatusCode);
            Assert.Equal(publicBeforeJson, await publicAfter.Content.ReadAsStringAsync());
            Assert.Empty(primary.Db.Recordings);
            var publicReplay = await primary.UploadAsync(lateSource);
            Assert.True(File.Exists(primary.Storage.RecordingPath(publicReplay.Slug)));
            Assert.Single(primary.Db.Recordings);
            var hash = GameSignInRules.Hash("bf42_window_two");
            await primary.Db.GameTokens.Where(t => t.TokenHash == hash).ExecuteUpdateAsync(s => s.SetProperty(t => t.RevokedAt, primary.Clock.Now));
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "bf42_window_two");
            using var revoked = await client.GetAsync(route + "/" + lateId);
            Assert.Equal(HttpStatusCode.Unauthorized, revoked.StatusCode);
        }
        finally { await app.StopAsync(); }

        async Task<JsonElement> Upload(string text)
        {
            using var multipart = new MultipartFormDataContent();
            multipart.Add(new ByteArrayContent(Encoding.UTF8.GetBytes(text)), "recording", "round.ndjson");
            using var response = await client.PostAsync(route, multipart);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.True(response.Headers.CacheControl?.NoStore);
            using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            return json.RootElement.Clone();
        }
    }
}
