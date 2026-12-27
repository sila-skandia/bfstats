using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text.Encodings.Web;
using api.PlayerTracking;
using api.Recordings;
using api.RecordingStats;
using api.tests.Recordings;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using NodaTime;
using NodaTime.Serialization.SystemTextJson;

namespace api.tests.RecordingStats;

public sealed partial class RecordingStatsBackfillTests
{
    private const string Route = "/stats/admin/jobs/recording-stats-backfill";

    [Fact]
    public async Task Http_admin_routes_enforce_authorization_no_store_and_nonoverlapping_manual_admission()
    {
        using var fixture = new RecordingFixture();
        await fixture.UploadAsync(RecordingStatsParserTests.Sample);
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Testing" });
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Logging.ClearProviders();
        builder.Services.AddScoped(_ => new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(fixture.Connection).Options));
        builder.Services.AddSingleton<IClock>(fixture.Clock);
        builder.Services.AddSingleton<IRecordingStorage>(fixture.Storage);
        builder.Services.AddRecordingStats(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        { ["RecordingStats:Path"] = Path.Combine(fixture.Directory, "stats.db") }).Build());
        builder.Services.AddControllers().AddApplicationPart(typeof(RecordingStatsController).Assembly)
            .AddJsonOptions(o => o.JsonSerializerOptions.ConfigureForNodaTime(DateTimeZoneProviders.Tzdb));
        builder.Services.AddAuthentication("BackfillTest").AddScheme<AuthenticationSchemeOptions, BackfillTestAuthentication>("BackfillTest", _ => { });
        builder.Services.AddAuthorization(o => o.AddPolicy("Admin", p => p.RequireAuthenticatedUser().RequireRole("Admin")));
        await using var app = builder.Build();
        app.UseAuthentication();
        app.UseAuthorization();
        app.MapControllers();
        await app.StartAsync();
        using var client = new HttpClient { BaseAddress = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single()) };
        try
        {
            foreach (var method in new[] { HttpMethod.Get, HttpMethod.Post, HttpMethod.Delete })
            {
                using var anonymous = await client.SendAsync(new HttpRequestMessage(method, Route));
                Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
                client.DefaultRequestHeaders.Add("X-Test-Role", "User");
                using var denied = await client.SendAsync(new HttpRequestMessage(method, Route));
                Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
                client.DefaultRequestHeaders.Remove("X-Test-Role");
            }
            client.DefaultRequestHeaders.Add("X-Test-Role", "Admin");
            using var idle = await client.GetAsync(Route);
            Assert.Equal(HttpStatusCode.OK, idle.StatusCode);
            Assert.True(idle.Headers.CacheControl?.NoStore);
            using var bad = await client.PostAsync(Route + "?afterId=-1", null);
            Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);
            // The worker yields between sources; a second POST cannot queue another sweep.
            var worker = app.Services.GetRequiredService<RecordingStatsBackfill>();
            using var launch = await client.PostAsJsonAsync(Route, new { replace = true });
            Assert.Equal(HttpStatusCode.Accepted, launch.StatusCode);
            Assert.True(launch.Headers.CacheControl?.NoStore);
            using var overlap = await client.PostAsync(Route, null);
            Assert.Equal(HttpStatusCode.Conflict, overlap.StatusCode);
            await WaitForCompletion(worker);
            Assert.True(worker.Status.Replace);
            Assert.Equal(1, worker.Status.Imported);
            using var normal = await client.PostAsync(Route, null);
            Assert.Equal(HttpStatusCode.Accepted, normal.StatusCode);
            await WaitForCompletion(worker);
            Assert.False(worker.Status.Replace);
            Assert.Equal(1, worker.Status.AlreadyPresent);
            app.Services.GetRequiredService<IOptions<RecordingStatsOptions>>().Value.Path = "";
            using var disabled = await client.PostAsync(Route, null);
            Assert.Equal(HttpStatusCode.ServiceUnavailable, disabled.StatusCode);
            Assert.True(disabled.Headers.CacheControl?.NoStore);
            using var cancel = await client.DeleteAsync(Route);
            Assert.Equal(HttpStatusCode.Accepted, cancel.StatusCode);
            using var status = await client.GetAsync(Route);
            Assert.True(status.Headers.CacheControl?.NoStore);
            var text = await status.Content.ReadAsStringAsync();
            Assert.DoesNotContain(fixture.Directory, text, StringComparison.Ordinal);
            Assert.DoesNotContain("serverName", text, StringComparison.Ordinal);
        }
        finally { await app.StopAsync(); }
    }
}

internal sealed class BackfillTestAuthentication(IOptionsMonitor<AuthenticationSchemeOptions> options,
    ILoggerFactory logger, UrlEncoder encoder) : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    protected override Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        var role = Request.Headers["X-Test-Role"].ToString();
        return Task.FromResult(string.IsNullOrEmpty(role) ? AuthenticateResult.NoResult() : AuthenticateResult.Success(
            new AuthenticationTicket(new ClaimsPrincipal(new ClaimsIdentity([
                new Claim(ClaimTypes.NameIdentifier, "999"), new Claim(ClaimTypes.Role, role)
            ], Scheme.Name)), Scheme.Name)));
    }
}
