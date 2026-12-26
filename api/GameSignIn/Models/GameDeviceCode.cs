using api.PlayerTracking;
using NodaTime;

namespace api.GameSignIn.Models;

/// <summary>
/// One "sign in with bfstats.io" attempt from the game (features/game-sign-in): the device
/// code the game keeps and polls with, and the short user code the player approves on the
/// site's <c>/link</c> page. Neither code is stored, only their SHA-256. Ten minutes, single
/// use: approved or denied once, and claimed for a token once.
/// </summary>
public class GameDeviceCode
{
    public int Id { get; set; }

    /// <summary>Upper-case hex SHA-256 of the device code.</summary>
    public string DeviceCodeHash { get; set; } = "";

    /// <summary>Upper-case hex SHA-256 of the user code in its normal form (letters only, upper case).</summary>
    public string UserCodeHash { get; set; } = "";

    /// <summary>The computer's name as the game sent it, cleaned up for display.</summary>
    public string Device { get; set; } = "";

    public Instant CreatedAt { get; set; }

    public Instant ExpiresAt { get; set; }

    /// <summary>Seconds the game waits between polls; grows by five on every <c>slow_down</c>.</summary>
    public int IntervalSeconds { get; set; }

    public Instant? LastPolledAt { get; set; }

    /// <summary>The account that approved it on the site.</summary>
    public int? UserId { get; set; }

    public Instant? ApprovedAt { get; set; }

    /// <summary>Scopes frozen by the approval that disclosed them. Null means legacy consent, never current defaults.</summary>
    public string? ApprovedScopes { get; set; }

    public Instant? DeniedAt { get; set; }

    /// <summary>Set by the poll that took the token: a device code yields one token, ever.</summary>
    public Instant? ClaimedAt { get; set; }

    /// <summary>The token the claim issued.</summary>
    public Guid? TokenId { get; set; }

    public User? User { get; set; }
}
