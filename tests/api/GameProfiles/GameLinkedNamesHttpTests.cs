using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text.Json;
using api.Auth;
using api.Caching;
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
using NSubstitute;

namespace api.tests.GameProfiles;

public sealed class GameLinkedNamesHttpTests
{
    [Fact]
    public async Task ExistingAliasRoutesAcceptScopedGameTokensWithoutOpeningOtherAccountActions()
    {
        await using var connection = new SqliteConnection("Filename=:memory:");
        await connection.OpenAsync();
        await using var db = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(connection).Options);
        await db.Database.EnsureCreatedAsync();
        db.Users.AddRange(new User { Id = 1, Email = "one@example.test", IsActive = true },
            new User { Id = 2, Email = "two@example.test", IsActive = true });
        var now = SystemClock.Instance.GetCurrentInstant();
        foreach (var (raw, scopes) in new[] { ("bf42_read", "profile:read"), ("bf42_write", "profile:read profile:write"),
                     ("bf42_upload", "recordings:upload"), ("bf42_writeonly", "profile:write") })
            db.GameTokens.Add(new GameToken { Id = Guid.NewGuid(), UserId = 1, TokenHash = GameSignInRules.Hash(raw),
                Scope = scopes, CreatedAt = now, LastUsedAt = now });
        db.UserPlayerNames.Add(new UserPlayerName { UserId = 2, PlayerName = "Other account" });
        await db.SaveChangesAsync();
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddSingleton(db);
        builder.Services.AddSingleton<IClock>(SystemClock.Instance);
        builder.Services.AddScoped<IGameSignInService, GameSignInService>();
        builder.Services.AddSingleton(Substitute.For<IDiscordAuthService>());
        builder.Services.AddSingleton(Substitute.For<ITokenService>());
        builder.Services.AddSingleton(Substitute.For<IRefreshTokenService>());
        builder.Services.AddSingleton(Substitute.For<IAccountService>());
        builder.Services.AddSingleton(Substitute.For<IPasswordHashService>());
        builder.Services.AddSingleton(Substitute.For<IEmailHashService>());
        builder.Services.AddSingleton(Substitute.For<IPasswordResetService>());
        builder.Services.AddSingleton(Substitute.For<ICacheService>());
        builder.Services.AddAuthentication("Bearer")
            .AddScheme<AuthenticationSchemeOptions, WebsiteTestHandler>("Bearer", null)
            .AddScheme<AuthenticationSchemeOptions, GameTokenAuthenticationHandler>(GameTokenAuthenticationHandler.SchemeName, null);
        builder.Services.AddAuthorization(GameTokenAuthenticationHandler.AddPolicies);
        builder.Services.AddControllers().AddApplicationPart(typeof(AuthController).Assembly);
        await using var app = builder.Build();
        app.UseAuthentication(); app.UseAuthorization(); app.MapControllers();
        await app.StartAsync();
        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        const string aliases = "/stats/auth/player-names";
        using var anonymous = await client.GetAsync(aliases);
        Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "bf42_read");
        using var read = await client.GetAsync(aliases);
        Assert.Equal(HttpStatusCode.OK, read.StatusCode);
        Assert.True(read.Headers.CacheControl?.NoStore);
        Assert.Equal("[]", await read.Content.ReadAsStringAsync());
        using var deniedWrite = await client.PostAsJsonAsync(aliases, new { playerName = "RawName" });
        Assert.Equal(HttpStatusCode.Forbidden, deniedWrite.StatusCode);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "bf42_write");
        using var oversized = await client.PostAsJsonAsync(aliases, new { playerName = new string('x', 9000) });
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, oversized.StatusCode);
        const string rawName = " Raw+Name&/#% ";
        using var added = await client.PostAsJsonAsync(aliases, new { playerName = rawName });
        Assert.Equal(HttpStatusCode.Created, added.StatusCode);
        Assert.True(added.Headers.CacheControl?.NoStore);
        using var addedJson = JsonDocument.Parse(await added.Content.ReadAsStringAsync());
        Assert.Equal(rawName, addedJson.RootElement.GetProperty("playerName").GetString());
        Assert.True(addedJson.RootElement.GetProperty("id").GetInt32() > 0);
        using var duplicate = await client.PostAsJsonAsync(aliases, new { playerName = rawName });
        Assert.Equal(HttpStatusCode.OK, duplicate.StatusCode);
        using var conflict = await client.PostAsJsonAsync(aliases, new { playerName = "Other account" });
        Assert.Equal(HttpStatusCode.Conflict, conflict.StatusCode);
        using var conflictJson = JsonDocument.Parse(await conflict.Content.ReadAsStringAsync());
        Assert.Equal("Alias already claimed", conflictJson.RootElement.GetProperty("message").GetString());
        using var listed = await client.GetAsync(aliases);
        using var listJson = JsonDocument.Parse(await listed.Content.ReadAsStringAsync());
        Assert.Equal(rawName, Assert.Single(listJson.RootElement.EnumerateArray()).GetProperty("playerName").GetString());
        Assert.Equal(1, await db.UserPlayerNames.CountAsync(n => n.UserId == 1));
        foreach (var path in new[] { "/stats/game/profile/aliases", "/stats/game/profile/stats?playerName=RawName",
                     "/stats/game/profile/rounds/round/leaderboard?playerName=RawName" })
        {
            using var removed = await client.GetAsync(path);
            Assert.Equal(HttpStatusCode.NotFound, removed.StatusCode);
        }
        foreach (var path in new[] { "/stats/auth/profile", aliases + "/bulk" })
        {
            using var unrelated = path.EndsWith("bulk", StringComparison.Ordinal)
                ? await client.PostAsJsonAsync(path, new { playerNames = new[] { "Forbidden" } }) : await client.GetAsync(path);
            Assert.Equal(HttpStatusCode.Unauthorized, unrelated.StatusCode);
        }
        foreach (var token in new[] { "bf42_upload", "bf42_writeonly" })
        {
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
            using var deniedRead = await client.GetAsync(aliases);
            Assert.Equal(HttpStatusCode.Forbidden, deniedRead.StatusCode);
            using var deniedPost = await client.PostAsJsonAsync(aliases, new { playerName = "Forbidden" });
            Assert.Equal(HttpStatusCode.Forbidden, deniedPost.StatusCode);
        }
        // Default website bearer still reaches the same implementation without native scopes.
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "website-test");
        using var website = await client.PostAsJsonAsync(aliases, new { playerName = "Website alias" });
        Assert.Equal(HttpStatusCode.Created, website.StatusCode);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "bf42_read");
        db.GameTokens.Single(t => t.TokenHash == GameSignInRules.Hash("bf42_read")).RevokedAt = now;
        await db.SaveChangesAsync();
        using var revoked = await client.GetAsync(aliases);
        Assert.Equal(HttpStatusCode.Unauthorized, revoked.StatusCode);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "bf42_write");
        var account = await db.Users.SingleAsync(u => u.Id == 1);
        account.IsActive = false;
        await db.SaveChangesAsync();
        using var inactive = await client.GetAsync(aliases);
        Assert.Equal(HttpStatusCode.Unauthorized, inactive.StatusCode);
        account.IsActive = true;
        account.Email = "deleted-user-1@deleted.invalid";
        await db.SaveChangesAsync();
        using var erased = await client.PostAsJsonAsync(aliases, new { playerName = rawName });
        Assert.Equal(HttpStatusCode.Unauthorized, erased.StatusCode);
        await app.StopAsync();
    }

    public sealed class WebsiteTestHandler(Microsoft.Extensions.Options.IOptionsMonitor<AuthenticationSchemeOptions> options,
        ILoggerFactory logger, System.Text.Encodings.Web.UrlEncoder encoder) : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
    {
        protected override Task<AuthenticateResult> HandleAuthenticateAsync() => Task.FromResult(
            Request.Headers.Authorization.ToString() == "Bearer website-test"
                ? AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(new ClaimsIdentity(
                    [new Claim(ClaimTypes.NameIdentifier, "1")], "Bearer")), "Bearer"))
                : AuthenticateResult.NoResult());
    }
}
