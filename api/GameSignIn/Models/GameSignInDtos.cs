using NodaTime;

namespace api.GameSignIn.Models;

// The game sign-in's wire shapes (features/game-sign-in, "API contract"). Small records that
// only make sense together, so they share a file.

/// <summary>The game asks to start a link: the computer's name, shown on the site.</summary>
public record GameLinkStartRequest(string? Device);

/// <summary>
/// RFC 8628 section 3.2, in the API's camel case: the secret device code the game keeps, the
/// short user code it shows, where the player approves it, and how often to poll.
/// </summary>
public record GameLinkStartResponse(
    string DeviceCode,
    string UserCode,
    string VerificationUri,
    string VerificationUriComplete,
    int ExpiresIn,
    int Interval);

/// <summary>The game's poll: its device code.</summary>
public record GameLinkTokenRequest(string? DeviceCode);

/// <summary>The game's token, once the player approved: kept by the game until it signs out.</summary>
public record GameLinkTokenResponse(string AccessToken, string TokenType, string Scope, GameAccountResponse User);

/// <summary>The account a game is signed in as, and only the scopes granted to this particular token.</summary>
public record GameAccountResponse(int Id, string Name, string Scope = "");

/// <summary>What the site's <c>/link</c> page shows before the player approves: the computer, and the code's expiry.</summary>
public record GameLinkInfoResponse(string UserCode, string Device, Instant ExpiresAt);

/// <summary>Approve or deny on the site: the user code the game shows (any case, dash optional).</summary>
public record GameLinkDecisionRequest(string? UserCode, int ConsentVersion = 0);

/// <summary>One "Connected game" on the account page: a live game token, without its secret.</summary>
public record ConnectedGameResponse(Guid Id, string Device, string Scope, Instant CreatedAt, Instant LastUsedAt);

/// <summary>A game sign-in step's answer: a value, or the RFC 8628 / RFC 6749 error code and a message.</summary>
public sealed record GameSignInResult<T>(int Status, T? Value, string? Error, string? Message)
{
    public bool Ok => Status == 200;
}

public static class GameSignInResult
{
    public static GameSignInResult<T> Ok<T>(T value) => new(200, value, null, null);

    public static GameSignInResult<T> Fail<T>(int status, string error, string message) => new(status, default, error, message);
}
