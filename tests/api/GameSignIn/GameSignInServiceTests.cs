using api.GameSignIn;
using api.GameSignIn.Models;
using api.PlayerTracking;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using NodaTime;

namespace api.tests.GameSignIn;

/// <summary>The game's device-code sign-in end to end against SQLite (features/game-sign-in).</summary>
public sealed class GameSignInServiceTests : IDisposable
{
    private sealed class FixedClock : IClock
    {
        public Instant Now { get; set; } = SystemClock.Instance.GetCurrentInstant();
        public Instant GetCurrentInstant() => Now;
        public void Advance(int seconds) => Now += Duration.FromSeconds(seconds);
    }

    private readonly SqliteConnection connection;
    private readonly PlayerTrackerDbContext db;
    private readonly FixedClock clock = new();
    private readonly GameSignInService service;

    public GameSignInServiceTests()
    {
        connection = new SqliteConnection("Filename=:memory:");
        connection.Open();
        db = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(connection).Options);
        db.Database.EnsureCreated();
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["GameSignIn:VerificationUri"] = "http://localhost:5173/link" })
            .Build();
        service = new GameSignInService(db, clock, config, NullLogger<GameSignInService>.Instance);
    }

    public void Dispose()
    {
        db.Dispose();
        connection.Dispose();
    }

    private async Task<User> CreateUserAsync(string email = "player@example.com", string? username = "skandia")
    {
        var user = new User { Email = email, Username = username, CreatedAt = DateTime.UtcNow, LastLoggedIn = DateTime.UtcNow };
        db.Users.Add(user);
        await db.SaveChangesAsync();
        return user;
    }

    private async Task<GameLinkStartResponse> StartAsync(string device = "GAMING-PC")
    {
        var result = await service.StartAsync(device);
        Assert.True(result.Ok);
        return result.Value!;
    }

    /// <summary>Polls as a well-behaved game does: after the interval.</summary>
    private Task<GameSignInResult<GameLinkTokenResponse>> PollAsync(string deviceCode)
    {
        clock.Advance(GameSignInService.PollIntervalSeconds);
        return service.PollAsync(deviceCode);
    }

    private async Task<(GameLinkTokenResponse Token, User User)> SignInAsync()
    {
        var user = await CreateUserAsync();
        var link = await StartAsync();
        Assert.True((await service.DecideAsync(user.Id, link.UserCode, approve: true)).Ok);
        var token = await PollAsync(link.DeviceCode);
        Assert.True(token.Ok, token.Message);
        return (token.Value!, user);
    }

    [Fact]
    public async Task NewAttempt_ApprovedByAnOldApiInstance_CannotGainNewScopes()
    {
        var user = await CreateUserAsync();
        var link = await StartAsync();
        // An old approval handler writes only the pre-existing approval fields.
        await db.GameDeviceCodes.ExecuteUpdateAsync(set => set
            .SetProperty(c => c.UserId, user.Id).SetProperty(c => c.ApprovedAt, clock.Now));
        var result = await PollAsync(link.DeviceCode);
        Assert.True(result.Ok);
        Assert.Equal("recordings:upload profile:read", result.Value!.Scope);
    }

    [Fact]
    public async Task LegacyApprovedCode_DoesNotAcquireScopesThatWereNeverApproved()
    {
        var user = await CreateUserAsync();
        const string device = "legacy-approved-device-fixture";
        db.GameDeviceCodes.Add(new GameDeviceCode
        {
            DeviceCodeHash = GameSignInRules.Hash(device),
            UserCodeHash = GameSignInRules.Hash("BCDFGHJK"), Device = "Legacy fixture",
            CreatedAt = clock.Now, ExpiresAt = clock.Now + Duration.FromMinutes(10),
            IntervalSeconds = 5, UserId = user.Id, ApprovedAt = clock.Now,
        });
        await db.SaveChangesAsync();
        var result = await PollAsync(device);
        Assert.True(result.Ok);
        Assert.Equal("recordings:upload profile:read", result.Value!.Scope);
        Assert.DoesNotContain("profile:write", result.Value.Scope);
        Assert.DoesNotContain("stats:upload", result.Value.Scope);
    }

    [Fact]
    public async Task Start_AnswersTheRfc8628Shape()
    {
        var link = await StartAsync();

        Assert.Matches("^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$", link.UserCode);
        Assert.Equal("http://localhost:5173/link", link.VerificationUri);
        Assert.Equal($"http://localhost:5173/link?code={link.UserCode}", link.VerificationUriComplete);
        Assert.Equal(600, link.ExpiresIn);
        Assert.Equal(5, link.Interval);
        Assert.True(link.DeviceCode.Length >= 43);
    }

    [Fact]
    public async Task Codes_AreStoredOnlyAsHashes()
    {
        var link = await StartAsync();

        var row = await db.GameDeviceCodes.AsNoTracking().SingleAsync();
        Assert.Equal(GameSignInRules.Hash(link.DeviceCode), row.DeviceCodeHash);
        Assert.Equal(GameSignInRules.Hash(GameSignInRules.NormalizeUserCode(link.UserCode)!), row.UserCodeHash);
        Assert.DoesNotContain(link.DeviceCode, row.DeviceCodeHash);
        Assert.Equal("GAMING-PC", row.Device);
    }

    [Fact]
    public async Task HappyPath_PendingThenApprovedThenAScopedToken()
    {
        var user = await CreateUserAsync();
        var link = await StartAsync();

        var pending = await PollAsync(link.DeviceCode);
        Assert.Equal("authorization_pending", pending.Error);

        var info = await service.InfoAsync(link.UserCode.ToLowerInvariant().Replace("-", ""));
        Assert.True(info.Ok);
        Assert.Equal("GAMING-PC", info.Value!.Device);
        Assert.Equal(link.UserCode, info.Value.UserCode);

        Assert.True((await service.DecideAsync(user.Id, link.UserCode, approve: true)).Ok);
        var token = await PollAsync(link.DeviceCode);

        Assert.True(token.Ok);
        Assert.StartsWith("bf42_", token.Value!.AccessToken);
        Assert.Equal("Bearer", token.Value.TokenType);
        Assert.Equal(GameSignInRules.Scopes, token.Value.Scope);
        Assert.Equal(new GameAccountResponse(user.Id, "skandia", GameSignInRules.Scopes), token.Value.User);

        var stored = await db.GameTokens.AsNoTracking().SingleAsync();
        Assert.Equal(GameSignInRules.Hash(token.Value.AccessToken), stored.TokenHash);
        Assert.Equal(user.Id, stored.UserId);
        Assert.Equal("GAMING-PC", stored.Device);

        var authenticated = await service.AuthenticateAsync(token.Value.AccessToken);
        Assert.Equal(user.Id, authenticated!.UserId);
    }

    [Fact]
    public async Task PollingFasterThanTheInterval_IsToldToSlowDown()
    {
        var link = await StartAsync();
        Assert.Equal("authorization_pending", (await PollAsync(link.DeviceCode)).Error);

        clock.Advance(1);
        var fast = await service.PollAsync(link.DeviceCode);

        Assert.Equal("slow_down", fast.Error);
        Assert.Equal(10, (await db.GameDeviceCodes.AsNoTracking().SingleAsync()).IntervalSeconds);
    }

    [Fact]
    public async Task AnExpiredCode_CannotBeApprovedOrPolled()
    {
        var user = await CreateUserAsync();
        var link = await StartAsync();

        clock.Advance(601);

        var approve = await service.DecideAsync(user.Id, link.UserCode, approve: true);
        Assert.Equal(410, approve.Status);
        Assert.Equal("expired_token", approve.Error);
        Assert.Equal("expired_token", (await PollAsync(link.DeviceCode)).Error);
        Assert.Empty(await db.GameTokens.ToListAsync());
    }

    [Fact]
    public async Task ACode_IsApprovedOnce()
    {
        var user = await CreateUserAsync();
        var other = await CreateUserAsync("other@example.com", "other");
        var link = await StartAsync();

        Assert.True((await service.DecideAsync(user.Id, link.UserCode, approve: true)).Ok);
        var again = await service.DecideAsync(other.Id, link.UserCode, approve: true);

        Assert.Equal(409, again.Status);
        Assert.Equal("already_used", again.Error);
        Assert.Equal(user.Id, (await db.GameDeviceCodes.AsNoTracking().SingleAsync()).UserId);
    }

    [Fact]
    public async Task ADeviceCode_YieldsOneTokenOnly()
    {
        var (_, _) = await SignInAsync();
        var deviceCodeRow = await db.GameDeviceCodes.AsNoTracking().SingleAsync();
        Assert.NotNull(deviceCodeRow.ClaimedAt);
        Assert.NotNull(deviceCodeRow.TokenId);

        // The device code itself is not kept, so the test replays a poll through a fresh link
        // that it claims, then polls again with the same code.
        var user = await db.Users.FirstAsync();
        var link = await StartAsync();
        await service.DecideAsync(user.Id, link.UserCode, approve: true);
        Assert.True((await PollAsync(link.DeviceCode)).Ok);
        var reused = await PollAsync(link.DeviceCode);

        Assert.Equal("invalid_grant", reused.Error);
        Assert.Equal(2, await db.GameTokens.CountAsync());
        // And the site cannot approve it again either.
        Assert.Equal(409, (await service.DecideAsync(user.Id, link.UserCode, approve: true)).Status);
    }

    [Fact]
    public async Task Deny_TellsTheGameAccessDenied()
    {
        var user = await CreateUserAsync();
        var link = await StartAsync();

        Assert.True((await service.DecideAsync(user.Id, link.UserCode, approve: false)).Ok);

        Assert.Equal("access_denied", (await PollAsync(link.DeviceCode)).Error);
        Assert.Equal(409, (await service.DecideAsync(user.Id, link.UserCode, approve: true)).Status);
    }

    [Theory]
    [InlineData("ABCD-EFGH", 400)]
    [InlineData("BCDF-GHJK", 404)]
    public async Task UnknownOrMalformedCodes_AreRefused(string code, int status)
    {
        var user = await CreateUserAsync();
        Assert.Equal(status, (await service.DecideAsync(user.Id, code, approve: true)).Status);
    }

    [Fact]
    public async Task AnUnknownDeviceCode_IsInvalidGrant() =>
        Assert.Equal("invalid_grant", (await service.PollAsync("not-a-device-code")).Error);

    [Fact]
    public async Task SignOut_RevokesTheToken()
    {
        var (token, _) = await SignInAsync();
        var row = await service.AuthenticateAsync(token.AccessToken);

        await service.SignOutAsync(row!.Id);

        Assert.Null(await service.AuthenticateAsync(token.AccessToken));
    }

    [Fact]
    public async Task ConnectedGames_AreListedAndRevocableByTheirOwnerOnly()
    {
        var (token, user) = await SignInAsync();
        var other = await CreateUserAsync("other@example.com", "other");

        var listed = Assert.Single(await service.ListAsync(user.Id));
        Assert.Equal("GAMING-PC", listed.Device);
        Assert.Empty(await service.ListAsync(other.Id));

        Assert.False(await service.RevokeAsync(other.Id, listed.Id));
        Assert.NotNull(await service.AuthenticateAsync(token.AccessToken));

        Assert.True(await service.RevokeAsync(user.Id, listed.Id));
        Assert.Null(await service.AuthenticateAsync(token.AccessToken));
        Assert.Empty(await service.ListAsync(user.Id));
    }

    [Theory]
    [InlineData("")]
    [InlineData("eyJhbGciOiJSUzI1NiJ9.e30.sig")]
    [InlineData("bf42_doesnotexist")]
    public async Task Authenticate_RefusesAnythingButALiveGameToken(string token)
    {
        await SignInAsync();
        Assert.Null(await service.AuthenticateAsync(token));
    }

    [Fact]
    public async Task ThePublicName_IsNeverTheAddress()
    {
        var noName = await CreateUserAsync("secret@example.com", username: null);
        Assert.Equal($"Account {noName.Id}", (await service.AccountAsync(noName.Id))!.Name);

        db.UserPlayerNames.Add(new UserPlayerName { UserId = noName.Id, PlayerName = "[KoP]Heph", CreatedAt = DateTime.UtcNow });
        await db.SaveChangesAsync();
        Assert.Equal("[KoP]Heph", (await service.AccountAsync(noName.Id))!.Name);
    }

    [Fact]
    public async Task OldCodes_AreSweptOnTheNextStart()
    {
        await StartAsync();
        clock.Advance(3 * 3600);
        await StartAsync();

        Assert.Single(await db.GameDeviceCodes.ToListAsync());
    }
}
