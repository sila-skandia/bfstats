using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using api.GameProfiles;
using api.GameSignIn;
using api.GameSignIn.Models;
using api.PlayerTracking;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NodaTime;
using SystemClock = NodaTime.SystemClock;
using NodaTime.Serialization.SystemTextJson;

namespace api.tests.GameProfiles;

public sealed class GameProfileHttpTests
{
    [Fact]
    public async Task HttpContract_UsesRealGameAuthenticationScopesRevocationAndJsonWithoutCaching()
    {
        await using var connection = new SqliteConnection("Filename=:memory:");
        await connection.OpenAsync();
        await using var db = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(connection).Options);
        await db.Database.EnsureCreatedAsync();
        db.Users.Add(new User { Id = 1, Email = "one@example.test", IsActive = true });
        var now = SystemClock.Instance.GetCurrentInstant();
        var read = new GameToken { Id = Guid.NewGuid(), UserId = 1, TokenHash = GameSignInRules.Hash("bf42_read"),
            Scope = "profile:read", CreatedAt = now, LastUsedAt = now };
        db.GameTokens.AddRange(read, new GameToken { Id = Guid.NewGuid(), UserId = 1, TokenHash = GameSignInRules.Hash("bf42_write"),
            Scope = "profile:read profile:write", CreatedAt = now, LastUsedAt = now });
        await db.SaveChangesAsync();
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddSingleton(db);
        builder.Services.AddSingleton<IClock>(SystemClock.Instance);
        builder.Services.AddScoped<IGameSignInService, GameSignInService>();
        builder.Services.AddScoped<GameAccountProfileService>();
        builder.Services.AddAuthentication(GameTokenAuthenticationHandler.SchemeName)
            .AddScheme<AuthenticationSchemeOptions, GameTokenAuthenticationHandler>(GameTokenAuthenticationHandler.SchemeName, null);
        builder.Services.AddAuthorization(GameTokenAuthenticationHandler.AddPolicies);
        builder.Services.AddControllers().AddApplicationPart(typeof(GameAccountProfileController).Assembly)
            .AddJsonOptions(options => options.JsonSerializerOptions.ConfigureForNodaTime(DateTimeZoneProviders.Tzdb));
        await using var app = builder.Build();
        app.UseAuthentication(); app.UseAuthorization(); app.MapControllers();
        await app.StartAsync();
        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        const string root = "/stats/game/profile";
        using var anonymous = await client.GetAsync(root + "/aliases");
        Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "not-a-game-token");
        using var wrongScheme = await client.GetAsync(root + "/aliases");
        Assert.Equal(HttpStatusCode.Unauthorized, wrongScheme.StatusCode);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "bf42_read");
        using var forbidden = await client.PostAsJsonAsync(root + "/aliases", new { playerName = "RawName" });
        Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);
        Assert.Empty(await db.UserPlayerNames.ToListAsync());
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "bf42_write");
        using var oversized = await client.PostAsJsonAsync(root + "/aliases", new { playerName = new string('x', 9000) });
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, oversized.StatusCode);
        const string raw = " Raw+Name&/#% ";
        using var added = await client.PostAsJsonAsync(root + "/aliases", new { playerName = raw });
        Assert.Equal(HttpStatusCode.OK, added.StatusCode);
        Assert.True(added.Headers.CacheControl?.NoStore);
        using var addedJson = JsonDocument.Parse(await added.Content.ReadAsStringAsync());
        Assert.Equal(raw, addedJson.RootElement.GetProperty("playerName").GetString());
        Assert.True(addedJson.RootElement.GetProperty("linkedAt").GetString()!.EndsWith('Z'));
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "bf42_read");
        using var stats = await client.GetAsync(root + "/stats?playerName=" + Uri.EscapeDataString(raw));
        Assert.Equal(HttpStatusCode.OK, stats.StatusCode);
        Assert.True(stats.Headers.CacheControl?.NoStore);
        using var json = JsonDocument.Parse(await stats.Content.ReadAsStringAsync());
        Assert.Equal(raw, json.RootElement.GetProperty("playerName").GetString());
        Assert.Equal(JsonValueKind.Null, json.RootElement.GetProperty("summary").GetProperty("kd").ValueKind);
        Assert.False(json.RootElement.GetProperty("summary").GetProperty("hasStatistics").GetBoolean());
        using var unlinked = await client.GetAsync(root + "/stats?playerName=SomeoneElse");
        Assert.Equal(HttpStatusCode.NotFound, unlinked.StatusCode);
        read.RevokedAt = now;
        await db.SaveChangesAsync();
        using var revoked = await client.GetAsync(root + "/aliases");
        Assert.Equal(HttpStatusCode.Unauthorized, revoked.StatusCode);
        await app.StopAsync();
    }
}
