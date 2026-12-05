using System.Diagnostics;
using api.Auth;
using api.GameSignIn.Models;
using api.PlayerTracking;
using api.StatsCollectors;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using NodaTime;

namespace api.GameSignIn;

/// <summary>"Sign in with bfstats.io" from BF1942 Remastered (features/game-sign-in).</summary>
public interface IGameSignInService
{
    /// <summary>The game starts a link (RFC 8628 3.1-3.2).</summary>
    Task<GameSignInResult<GameLinkStartResponse>> StartAsync(string? device, CancellationToken ct = default);

    /// <summary>The game polls with its device code (RFC 8628 3.4-3.5).</summary>
    Task<GameSignInResult<GameLinkTokenResponse>> PollAsync(string? deviceCode, CancellationToken ct = default);

    /// <summary>The <c>/link</c> page reads what it is about to approve.</summary>
    Task<GameSignInResult<GameLinkInfoResponse>> InfoAsync(string? userCode, CancellationToken ct = default);

    /// <summary>The signed-in player approves or denies on the <c>/link</c> page: once, before it expires.</summary>
    Task<GameSignInResult<GameLinkInfoResponse>> DecideAsync(int userId, string? userCode, bool approve, CancellationToken ct = default);

    /// <summary>The live token a game presented, with its account; null for anything else. Notes the use.</summary>
    Task<GameToken?> AuthenticateAsync(string token, CancellationToken ct = default);

    Task<GameAccountResponse?> AccountAsync(int userId, CancellationToken ct = default);

    /// <summary>The game signs itself out: its token is revoked.</summary>
    Task SignOutAsync(Guid tokenId, CancellationToken ct = default);

    Task<IReadOnlyList<ConnectedGameResponse>> ListAsync(int userId, CancellationToken ct = default);

    Task<bool> RevokeAsync(int userId, Guid tokenId, CancellationToken ct = default);
}

public sealed class GameSignInService(
    PlayerTrackerDbContext db,
    IClock clock,
    IConfiguration configuration,
    ILogger<GameSignInService> logger) : IGameSignInService
{
    public static readonly Duration CodeLifetime = Duration.FromMinutes(10);
    public const int PollIntervalSeconds = 5;
    public const string DefaultVerificationUri = "https://bfstats.io/link";

    /// <summary>
    /// The hourly writer holds the one SQLite lock for 1–2 minutes. 5s is enough for this
    /// one-row INSERT to fail and let the game retry instead of parking the HTTP request
    /// until the writer yields.
    /// </summary>
    internal const int WriteTimeoutSeconds = 5;

    /// <summary>A token's last use is written at most this often, not on every request.</summary>
    private static readonly Duration UseResolution = Duration.FromMinutes(5);

    private const string InvalidRequest = "invalid_request";
    private const string InvalidGrant = "invalid_grant";

    private string VerificationUri
    {
        get
        {
            var configured = configuration["GameSignIn:VerificationUri"];
            return string.IsNullOrWhiteSpace(configured) ? DefaultVerificationUri : configured.Trim();
        }
    }

    public async Task<GameSignInResult<GameLinkStartResponse>> StartAsync(string? device, CancellationToken ct = default)
    {
        var now = clock.GetCurrentInstant();
        await SweepAsync(now, ct);

        var deviceCode = GameSignInRules.NewDeviceCode();
        // A user code is unique among stored ones; a clash (one in billions) draws again.
        string userCode;
        string userHash;
        var tries = 0;
        do
        {
            userCode = GameSignInRules.NewUserCode();
            userHash = GameSignInRules.Hash(userCode);
        } while (await db.GameDeviceCodes.AnyAsync(c => c.UserCodeHash == userHash, ct) && ++tries < 5);

        db.GameDeviceCodes.Add(new GameDeviceCode
        {
            DeviceCodeHash = GameSignInRules.Hash(deviceCode),
            UserCodeHash = userHash,
            Device = AppSignIn.AppSignInRules.NormalizeDevice(device),
            CreatedAt = now,
            ExpiresAt = now + CodeLifetime,
            IntervalSeconds = PollIntervalSeconds,
        });
        if (!await TryWriteAsync(() => db.SaveChangesAsync(ct), "start"))
        {
            DetachGameDeviceCodes(EntityState.Added);
            return Busy<GameLinkStartResponse>();
        }

        var shown = GameSignInRules.FormatUserCode(userCode);
        var uri = VerificationUri;
        return GameSignInResult.Ok(new GameLinkStartResponse(
            deviceCode, shown, uri, $"{uri}?code={Uri.EscapeDataString(shown)}",
            (int)CodeLifetime.TotalSeconds, PollIntervalSeconds));
    }

    public async Task<GameSignInResult<GameLinkTokenResponse>> PollAsync(string? deviceCode, CancellationToken ct = default)
    {
        if (string.IsNullOrEmpty(deviceCode) || deviceCode.Length > 128)
            return GameSignInResult.Fail<GameLinkTokenResponse>(400, InvalidRequest, "deviceCode is required");

        var hash = GameSignInRules.Hash(deviceCode);
        // Read untracked and written with conditional updates: what the site decided a moment
        // ago is what this poll sees, whatever this context saw before.
        var row = await db.GameDeviceCodes.AsNoTracking().FirstOrDefaultAsync(c => c.DeviceCodeHash == hash, ct);
        if (row is null || !GameSignInRules.HashesMatch(row.DeviceCodeHash, hash))
            return GameSignInResult.Fail<GameLinkTokenResponse>(400, InvalidGrant, "Unknown device code");

        var now = clock.GetCurrentInstant();
        if (row.ClaimedAt is not null)
            return GameSignInResult.Fail<GameLinkTokenResponse>(400, InvalidGrant, "This sign-in was already completed");
        if (now >= row.ExpiresAt)
            return GameSignInResult.Fail<GameLinkTokenResponse>(400, "expired_token", "The code expired. Start the sign-in again.");
        if (row.DeniedAt is not null)
            return GameSignInResult.Fail<GameLinkTokenResponse>(400, "access_denied", "The sign-in was declined on the site");

        // RFC 8628 3.5: a game polling faster than its interval is told to slow down, by five seconds more each time.
        if (row.LastPolledAt is { } last && now - last < Duration.FromSeconds(row.IntervalSeconds))
        {
            var slower = Math.Min(row.IntervalSeconds + 5, 60);
            await TryWriteAsync(() => db.GameDeviceCodes.Where(c => c.Id == row.Id).ExecuteUpdateAsync(set => set
                .SetProperty(c => c.LastPolledAt, (Instant?)now)
                .SetProperty(c => c.IntervalSeconds, slower), ct), "poll");
            return GameSignInResult.Fail<GameLinkTokenResponse>(400, "slow_down", $"Poll every {slower} seconds");
        }
        await TryWriteAsync(() => db.GameDeviceCodes.Where(c => c.Id == row.Id)
            .ExecuteUpdateAsync(set => set.SetProperty(c => c.LastPolledAt, (Instant?)now), ct), "poll");
        if (row.UserId is not { } userId || row.ApprovedAt is null)
            return GameSignInResult.Fail<GameLinkTokenResponse>(400, "authorization_pending", "Waiting for the player to approve on the site");

        // Claim it with one conditional update, so two racing polls cannot both take a token.
        int claimed;
        try
        {
            claimed = await WithWriteTimeoutAsync(() => db.GameDeviceCodes
                .Where(c => c.Id == row.Id && c.ClaimedAt == null)
                .ExecuteUpdateAsync(set => set.SetProperty(c => c.ClaimedAt, (Instant?)now), ct));
        }
        catch (Exception ex) when (SqliteBusy.IsBusy(ex))
        {
            logger.LogWarning("Game link claim locked");
            return Busy<GameLinkTokenResponse>();
        }
        if (claimed == 0)
            return GameSignInResult.Fail<GameLinkTokenResponse>(400, InvalidGrant, "This sign-in was already completed");

        var user = await db.Users.AsNoTracking().FirstOrDefaultAsync(u => u.Id == userId, ct);
        if (user is null || AccountService.IsTombstoned(user))
            return GameSignInResult.Fail<GameLinkTokenResponse>(400, InvalidGrant, "Account not found");

        var raw = GameSignInRules.NewToken();
        var token = new GameToken
        {
            Id = Guid.NewGuid(),
            UserId = userId,
            TokenHash = GameSignInRules.Hash(raw),
            Device = row.Device,
            Scope = GameSignInRules.Scopes,
            CreatedAt = now,
            LastUsedAt = now,
        };
        db.GameTokens.Add(token);
        if (!await TryWriteAsync(() => db.SaveChangesAsync(ct), "token"))
        {
            foreach (var entry in db.ChangeTracker.Entries<GameToken>())
            {
                if (entry.State == EntityState.Added)
                    entry.State = EntityState.Detached;
            }
            return Busy<GameLinkTokenResponse>();
        }
        await TryWriteAsync(() => db.GameDeviceCodes.Where(c => c.Id == row.Id)
            .ExecuteUpdateAsync(set => set.SetProperty(c => c.TokenId, (Guid?)token.Id), ct), "token");

        logger.LogInformation("Game signed in for user {UserId} as connection {TokenId}", userId, token.Id);
        return GameSignInResult.Ok(new GameLinkTokenResponse(
            raw, "Bearer", token.Scope, new GameAccountResponse(userId, await PublicNameAsync(user, ct))));
    }

    public async Task<GameSignInResult<GameLinkInfoResponse>> InfoAsync(string? userCode, CancellationToken ct = default)
    {
        var (row, failure) = await PendingAsync(userCode, ct);
        if (row is null) return failure!;
        return GameSignInResult.Ok(Describe(userCode!, row));
    }

    public async Task<GameSignInResult<GameLinkInfoResponse>> DecideAsync(int userId, string? userCode, bool approve, CancellationToken ct = default)
    {
        var (row, failure) = await PendingAsync(userCode, ct);
        if (row is null) return failure!;

        var user = await db.Users.AsNoTracking().FirstOrDefaultAsync(u => u.Id == userId, ct);
        if (user is null || AccountService.IsTombstoned(user))
            return GameSignInResult.Fail<GameLinkInfoResponse>(401, InvalidRequest, "Not signed in");

        // Once: the update only matches a code nobody has decided yet.
        var now = clock.GetCurrentInstant();
        int decided;
        try
        {
            decided = approve
                ? await WithWriteTimeoutAsync(() => db.GameDeviceCodes
                    .Where(c => c.Id == row.Id && c.ApprovedAt == null && c.DeniedAt == null && c.ClaimedAt == null)
                    .ExecuteUpdateAsync(set => set
                        .SetProperty(c => c.ApprovedAt, (Instant?)now)
                        .SetProperty(c => c.UserId, userId), ct))
                : await WithWriteTimeoutAsync(() => db.GameDeviceCodes
                    .Where(c => c.Id == row.Id && c.ApprovedAt == null && c.DeniedAt == null && c.ClaimedAt == null)
                    .ExecuteUpdateAsync(set => set.SetProperty(c => c.DeniedAt, (Instant?)now), ct));
        }
        catch (Exception ex) when (SqliteBusy.IsBusy(ex))
        {
            logger.LogWarning("Game link decide locked");
            return Busy<GameLinkInfoResponse>();
        }
        if (decided == 0) return Used();

        logger.LogInformation("Game link {Decision} by user {UserId}", approve ? "approved" : "denied", userId);
        return GameSignInResult.Ok(Describe(userCode!, row));
    }

    public async Task<GameToken?> AuthenticateAsync(string token, CancellationToken ct = default)
    {
        if (!token.StartsWith(GameSignInRules.TokenPrefix, StringComparison.Ordinal) || token.Length > 128) return null;
        var hash = GameSignInRules.Hash(token);
        var row = await db.GameTokens.AsNoTracking().Include(t => t.User).FirstOrDefaultAsync(t => t.TokenHash == hash, ct);
        if (row is null || row.RevokedAt is not null || !GameSignInRules.HashesMatch(row.TokenHash, hash)) return null;
        if (AccountService.IsTombstoned(row.User)) return null;

        var now = clock.GetCurrentInstant();
        if (now - row.LastUsedAt >= UseResolution)
        {
            if (await TryWriteAsync(() => db.GameTokens.Where(t => t.Id == row.Id)
                    .ExecuteUpdateAsync(set => set.SetProperty(t => t.LastUsedAt, now), ct), "last-used"))
                row.LastUsedAt = now;
        }
        return row;
    }

    public async Task<GameAccountResponse?> AccountAsync(int userId, CancellationToken ct = default)
    {
        var user = await db.Users.AsNoTracking().FirstOrDefaultAsync(u => u.Id == userId, ct);
        if (user is null || AccountService.IsTombstoned(user)) return null;
        return new GameAccountResponse(user.Id, await PublicNameAsync(user, ct));
    }

    public async Task SignOutAsync(Guid tokenId, CancellationToken ct = default)
    {
        var now = clock.GetCurrentInstant();
        await db.GameTokens.Where(t => t.Id == tokenId && t.RevokedAt == null)
            .ExecuteUpdateAsync(set => set.SetProperty(t => t.RevokedAt, (Instant?)now), ct);
        logger.LogInformation("Game connection {TokenId} signed out", tokenId);
    }

    public async Task<IReadOnlyList<ConnectedGameResponse>> ListAsync(int userId, CancellationToken ct = default)
    {
        var rows = await db.GameTokens.AsNoTracking()
            .Where(t => t.UserId == userId && t.RevokedAt == null)
            .ToListAsync(ct);
        return rows
            .OrderByDescending(t => t.LastUsedAt)
            .Select(t => new ConnectedGameResponse(t.Id, t.Device, t.Scope, t.CreatedAt, t.LastUsedAt))
            .ToList();
    }

    public async Task<bool> RevokeAsync(int userId, Guid tokenId, CancellationToken ct = default)
    {
        var now = clock.GetCurrentInstant();
        return await db.GameTokens.Where(t => t.Id == tokenId && t.UserId == userId && t.RevokedAt == null)
            .ExecuteUpdateAsync(set => set.SetProperty(t => t.RevokedAt, (Instant?)now), ct) > 0;
    }

    /// <summary>
    /// The name the game shows and a problem report carries: the account's username, else its
    /// first linked player name, else <c>Account &lt;id&gt;</c>. Never its address.
    /// </summary>
    internal async Task<string> PublicNameAsync(User user, CancellationToken ct)
    {
        if (!string.IsNullOrWhiteSpace(user.Username)) return user.Username;
        var linked = await db.UserPlayerNames.AsNoTracking()
            .Where(n => n.UserId == user.Id)
            .OrderBy(n => n.CreatedAt)
            .Select(n => n.PlayerName)
            .FirstOrDefaultAsync(ct);
        return string.IsNullOrWhiteSpace(linked) ? $"Account {user.Id}" : linked;
    }

    /// <summary>The undecided, unexpired code a user code names, or why there is none.</summary>
    private async Task<(GameDeviceCode? Row, GameSignInResult<GameLinkInfoResponse>? Failure)> PendingAsync(string? userCode, CancellationToken ct)
    {
        if (GameSignInRules.NormalizeUserCode(userCode) is not { } normal)
            return (null, GameSignInResult.Fail<GameLinkInfoResponse>(400, InvalidRequest, "That is not a code from the game. It looks like BCDF-GHJK."));
        var hash = GameSignInRules.Hash(normal);
        var row = await db.GameDeviceCodes.AsNoTracking().FirstOrDefaultAsync(c => c.UserCodeHash == hash, ct);
        if (row is null || !GameSignInRules.HashesMatch(row.UserCodeHash, hash))
            return (null, GameSignInResult.Fail<GameLinkInfoResponse>(404, "not_found", "No game is waiting for that code. Check it, or start the sign-in again in the game."));
        if (row.ApprovedAt is not null || row.DeniedAt is not null || row.ClaimedAt is not null) return (null, Used());
        if (clock.GetCurrentInstant() >= row.ExpiresAt)
            return (null, GameSignInResult.Fail<GameLinkInfoResponse>(StatusCodes.Status410Gone, "expired_token", "That code expired. Start the sign-in again in the game."));
        return (row, null);
    }

    private static GameSignInResult<GameLinkInfoResponse> Used() =>
        GameSignInResult.Fail<GameLinkInfoResponse>(StatusCodes.Status409Conflict, "already_used", "That code was already used. Start the sign-in again in the game.");

    private static GameLinkInfoResponse Describe(string userCode, GameDeviceCode row) =>
        new(GameSignInRules.FormatUserCode(GameSignInRules.NormalizeUserCode(userCode)!), row.Device, row.ExpiresAt);

    /// <summary>Codes an hour past their expiry go, the oldest first, a batch per start.</summary>
    private async Task SweepAsync(Instant now, CancellationToken ct)
    {
        var oldest = await db.GameDeviceCodes.OrderBy(c => c.Id).Take(100).ToListAsync(ct);
        var gone = oldest.Where(c => c.ExpiresAt + Duration.FromHours(1) <= now).ToList();
        if (gone.Count == 0) return;
        db.GameDeviceCodes.RemoveRange(gone);
        if (await TryWriteAsync(() => db.SaveChangesAsync(ct), "sweep")) return;
        DetachGameDeviceCodes(EntityState.Deleted);
    }

    private async Task<bool> TryWriteAsync(Func<Task> write, string hop)
    {
        var started = Stopwatch.GetTimestamp();
        try
        {
            await WithWriteTimeoutAsync(write);
            return true;
        }
        catch (Exception ex) when (SqliteBusy.IsBusy(ex))
        {
            logger.LogWarning(
                "Game link {Hop} locked after {ElapsedMs}ms",
                hop, (int)Stopwatch.GetElapsedTime(started).TotalMilliseconds);
            return false;
        }
    }

    private async Task<T> WithWriteTimeoutAsync<T>(Func<Task<T>> write)
    {
        var relational = db.Database.IsRelational();
        int? previous = null;
        if (relational)
        {
            previous = db.Database.GetCommandTimeout();
            db.Database.SetCommandTimeout(WriteTimeoutSeconds);
        }

        try
        {
            return await write();
        }
        finally
        {
            if (relational)
                db.Database.SetCommandTimeout(previous);
        }
    }

    private Task WithWriteTimeoutAsync(Func<Task> write) =>
        WithWriteTimeoutAsync(async () =>
        {
            await write();
            return 0;
        });

    private void DetachGameDeviceCodes(EntityState state)
    {
        foreach (var entry in db.ChangeTracker.Entries<GameDeviceCode>())
        {
            if (entry.State == state)
                entry.State = state == EntityState.Added ? EntityState.Detached : EntityState.Unchanged;
        }
    }

    private static GameSignInResult<T> Busy<T>() =>
        GameSignInResult.Fail<T>(
            StatusCodes.Status503ServiceUnavailable,
            "temporarily_unavailable",
            "The stats database is busy updating; try again in a minute");
}
