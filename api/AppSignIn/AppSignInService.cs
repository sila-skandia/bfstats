using api.AppSignIn.Models;
using api.Auth;
using api.Authorization;
using api.PlayerTracking;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using NodaTime;

namespace api.AppSignIn;

/// <summary>
/// The browser hand-off (features/app-sign-in): the Allow page mints a one-time code bound
/// to the user, client, redirect URI and PKCE challenge; the app trades it for a normal
/// access token and a refresh token of its own family, marked with the client and device.
/// The refresh token is the site's <see cref="IRefreshTokenService"/> machinery (rotation,
/// reuse revoking the family); only the kind check keeps the two sorts apart.
/// </summary>
public class AppSignInService(
    PlayerTrackerDbContext db,
    IRefreshTokenService refreshTokens,
    ITokenService tokens,
    IClock clock,
    ILogger<AppSignInService> logger) : IAppSignInService
{
    public static readonly Duration CodeLifetime = Duration.FromMinutes(2);

    private const string InvalidRequest = "invalid_request";
    private const string InvalidGrant = "invalid_grant";

    public async Task<AppSignInResult<AuthorizeAppResponse>> AuthorizeAsync(int userId, AuthorizeAppRequest request, CancellationToken cancellationToken = default)
    {
        if (!AppSignInRules.IsKnownClient(request.Client))
            return Refuse<AuthorizeAppResponse>("Unknown client");
        if (!AppSignInRules.IsValidRedirectUri(request.Client, request.RedirectUri))
            return Refuse<AuthorizeAppResponse>(AppSignInRules.RedirectRule(request.Client));
        if (!AppSignInRules.IsValidState(request.State))
            return Refuse<AuthorizeAppResponse>("state is missing or not URL-safe");
        if (!string.Equals(request.CodeChallengeMethod, AppSignInRules.ChallengeMethod, StringComparison.Ordinal))
            return Refuse<AuthorizeAppResponse>("Only the S256 code challenge method is accepted");
        if (!AppSignInRules.IsValidChallenge(request.CodeChallenge))
            return Refuse<AuthorizeAppResponse>("codeChallenge must be base64url(SHA-256(verifier))");

        var user = await db.Users.AsNoTracking().FirstOrDefaultAsync(u => u.Id == userId, cancellationToken);
        if (user is null || AccountService.IsTombstoned(user))
            return AppSignInResult.Fail<AuthorizeAppResponse>(AppSignInOutcome.Unauthorized, InvalidRequest, "Not signed in");

        var now = clock.GetCurrentInstant();

        // Keep BF42 site's spent codes until expiry so replay can still revoke its family.
        // The stored instants are ExtendedIso strings, which do not compare as text.
        var stale = (await db.AppAuthorizationCodes.Where(c => c.UserId == userId).ToListAsync(cancellationToken))
            .Where(c => c.ExpiresAt <= now || (c.Client != AppSignInRules.Bf42SiteClient && c.UsedAt != null))
            .ToList();
        db.AppAuthorizationCodes.RemoveRange(stale);

        var code = AppSignInRules.NewCode();
        db.AppAuthorizationCodes.Add(new AppAuthorizationCode
        {
            CodeHash = AppSignInRules.HashCode(code),
            UserId = userId,
            Client = request.Client!,
            Device = AppSignInRules.NormalizeDevice(request.Device),
            RedirectUri = request.RedirectUri!,
            CodeChallenge = request.CodeChallenge!,
            CreatedAt = now,
            ExpiresAt = now + CodeLifetime,
        });
        await db.SaveChangesAsync(cancellationToken);

        return AppSignInResult.Ok(new AuthorizeAppResponse(code, request.RedirectUri!));
    }

    public async Task<AppSignInResult<AppTokenResponse>> ExchangeAsync(AppTokenRequest request, string? ipAddress, string? userAgent, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrEmpty(request.Code) || request.Code.Length > 128
            || string.IsNullOrEmpty(request.CodeVerifier) || string.IsNullOrEmpty(request.RedirectUri))
            return Refuse<AppTokenResponse>("code, codeVerifier and redirectUri are required");

        // SQLite takes the write lock at the start of the transaction. A competing exchange
        // sees the spent code together with any family issued to it.
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        var result = await ExchangeCodeAsync(request.Code, request.CodeVerifier, request.RedirectUri, ipAddress, userAgent, cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return result;
    }

    private async Task<AppSignInResult<AppTokenResponse>> ExchangeCodeAsync(
        string code, string verifier, string redirectUri, string? ipAddress, string? userAgent, CancellationToken cancellationToken)
    {
        var hash = AppSignInRules.HashCode(code);
        var row = await db.AppAuthorizationCodes.AsNoTracking().FirstOrDefaultAsync(c => c.CodeHash == hash, cancellationToken);
        if (row is null) return Grant("Unknown code");

        // Claim it before anything else: the first attempt spends the code whatever it
        // brings, so a wrong verifier cannot be retried, and two racing exchanges cannot
        // both pass (the update only matches while UsedAt is null).
        var now = clock.GetCurrentInstant();
        var claimed = await db.AppAuthorizationCodes
            .Where(c => c.Id == row.Id && c.UsedAt == null)
            .ExecuteUpdateAsync(set => set.SetProperty(c => c.UsedAt, (Instant?)now), cancellationToken);
        if (claimed == 0)
        {
            // A code presented twice: whatever the first exchange issued is revoked too (RFC 6749 4.1.2).
            if (row.FamilyId is { } issued) await RevokeFamilyAsync(issued, cancellationToken);
            logger.LogWarning("App sign-in code reused for user {UserId}; its sign-in is revoked", row.UserId);
            return Grant("Code already used");
        }

        if (now >= row.ExpiresAt) return Grant("Code expired");
        if (!string.Equals(redirectUri, row.RedirectUri, StringComparison.Ordinal))
            return Grant("redirectUri does not match the one the code was issued for");
        if (!AppSignInRules.IsValidVerifier(verifier)
            || !AppSignInRules.VerifierMatches(verifier, row.CodeChallenge))
            return Grant("codeVerifier does not match the challenge");

        var user = await db.Users.FirstOrDefaultAsync(u => u.Id == row.UserId, cancellationToken);
        if (user is null || AccountService.IsTombstoned(user)) return Grant("Account not found");

        var (rawRefresh, entity) = await refreshTokens.CreateForAppAsync(user, row.Client, row.Device, ipAddress, userAgent, cancellationToken);
        await db.AppAuthorizationCodes
            .Where(c => c.Id == row.Id)
            .ExecuteUpdateAsync(set => set.SetProperty(c => c.FamilyId, entity.FamilyId), cancellationToken);

        logger.LogInformation("App {Client} signed in for user {UserId}", row.Client, user.Id);
        return AppSignInResult.Ok(Answer(user, rawRefresh, entity));
    }

    public async Task<AppSignInResult<AppTokenResponse>> RefreshAsync(string? refreshToken, string? ipAddress, string? userAgent, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrEmpty(refreshToken))
            return AppSignInResult.Fail<AppTokenResponse>(AppSignInOutcome.Unauthorized, InvalidGrant, "Missing refresh token");
        // Hold SQLite's write lock from validation through rotation so revocation sees
        // either the current token or its committed replacement.
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        AppSignInResult<AppTokenResponse> result;
        try
        {
            var (current, user) = await refreshTokens.ValidateAppAsync(refreshToken, cancellationToken);
            if (AccountService.IsTombstoned(user))
                return InvalidRefresh();
            var (rawRefresh, entity) = await refreshTokens.RotateAsync(current, ipAddress, userAgent, cancellationToken);
            result = AppSignInResult.Ok(Answer(user, rawRefresh, entity));
        }
        catch (UnauthorizedAccessException)
        {
            result = InvalidRefresh();
        }

        // Reuse detection can revoke a family while validation refuses the refresh.
        await transaction.CommitAsync(cancellationToken);
        return result;
    }

    private static AppSignInResult<AppTokenResponse> InvalidRefresh() =>
        AppSignInResult.Fail<AppTokenResponse>(AppSignInOutcome.Unauthorized, InvalidGrant, "Invalid refresh token");

    public async Task RevokeAsync(string? refreshToken, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrEmpty(refreshToken)) return;
        var token = await refreshTokens.FindAppTokenAsync(refreshToken, cancellationToken);
        if (token is null) return;
        if (token.FamilyId is { } family) await RevokeFamilyAsync(family, cancellationToken);
        else await refreshTokens.RevokeFamilyAsync(token, cancellationToken);
    }

    public async Task<IReadOnlyList<AppSessionResponse>> ListSessionsAsync(int userId, CancellationToken cancellationToken = default)
    {
        var rows = await db.RefreshTokens.AsNoTracking()
            .Where(t => t.UserId == userId && t.Client != null && t.FamilyId != null)
            .Select(t => new { t.FamilyId, t.Client, t.Device, t.CreatedAt, t.ExpiresAt, t.RevokedAt })
            .ToListAsync(cancellationToken);

        var now = DateTime.UtcNow;
        return rows
            .GroupBy(t => t.FamilyId!.Value)
            .Select(family => (family, live: family.FirstOrDefault(t => t.RevokedAt == null && t.ExpiresAt > now)))
            .Where(x => x.live is not null)
            .Select(x => new AppSessionResponse(
                x.family.Key,
                x.live!.Client!,
                x.live.Device ?? AppSignInRules.UnnamedDevice,
                ToInstant(x.family.Min(t => t.CreatedAt)),
                ToInstant(x.family.Max(t => t.CreatedAt)),
                ToInstant(x.live.ExpiresAt)))
            .OrderByDescending(s => s.LastUsedAt)
            .ToList();
    }

    public async Task<bool> RevokeSessionAsync(int userId, Guid sessionId, CancellationToken cancellationToken = default) =>
        await RevokeAsync(t => t.UserId == userId && t.FamilyId == sessionId && t.Client != null, cancellationToken) > 0;

    private Task<int> RevokeFamilyAsync(Guid familyId, CancellationToken cancellationToken) =>
        RevokeAsync(t => t.FamilyId == familyId, cancellationToken);

    private Task<int> RevokeAsync(System.Linq.Expressions.Expression<Func<RefreshToken, bool>> which, CancellationToken cancellationToken)
    {
        // Match and revoke together, including any replacement committed by a rotation
        // while this request waited for SQLite's write lock.
        var now = DateTime.UtcNow;
        return db.RefreshTokens.Where(which).Where(t => t.RevokedAt == null)
            .ExecuteUpdateAsync(set => set.SetProperty(t => t.RevokedAt, (DateTime?)now), cancellationToken);
    }

    private AppTokenResponse Answer(User user, string rawRefresh, RefreshToken entity)
    {
        // The app's own kind of access token, with the family used for BF42 site revocation.
        var (accessToken, expiresAt) = entity.Client is { } client
            ? tokens.CreateAppAccessToken(user, client, entity.FamilyId)
            : tokens.CreateAccessToken(user);
        var displayName = entity.Client == AppSignInRules.Bf42SiteClient ? Bf42SiteDisplayName(IsBf42SiteAdmin(user)) : DisplayName(user);
        return new AppTokenResponse(accessToken, ToInstant(expiresAt), rawRefresh, ToInstant(entity.ExpiresAt), new AppTokenUser(user.Id, displayName));
    }

    /// <summary>The account's sign-in name; a Discord account has none, so its address, or its id.</summary>
    internal static string DisplayName(User user)
    {
        if (!string.IsNullOrWhiteSpace(user.Username)) return user.Username;
        var email = AccountService.MaskStoredEmail(user.Email);
        return email.Length > 0 ? email : $"Account {user.Id}";
    }

    internal static bool IsBf42SiteAdmin(User user) =>
        user.Role == AppRoles.Admin || AppRoles.IsAdminEmail(user.Email);

    internal static string Bf42SiteDisplayName(bool isAdmin) => isAdmin ? "skandia" : "Player";

    /// <summary>RefreshToken times are UTC DateTimes; SQLite hands them back unspecified.</summary>
    private static Instant ToInstant(DateTime value) =>
        Instant.FromDateTimeUtc(DateTime.SpecifyKind(value, DateTimeKind.Utc));

    private static AppSignInResult<T> Refuse<T>(string message) =>
        AppSignInResult.Fail<T>(AppSignInOutcome.InvalidRequest, InvalidRequest, message);

    private static AppSignInResult<AppTokenResponse> Grant(string message) =>
        AppSignInResult.Fail<AppTokenResponse>(AppSignInOutcome.InvalidGrant, InvalidGrant, message);
}
