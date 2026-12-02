using api.PlayerTracking;
using NodaTime;

namespace api.GameSignIn.Models;

/// <summary>
/// A game's long-lived sign-in (features/game-sign-in): what BF1942 Remastered on one
/// computer sends as <c>Authorization: Bearer bf42_...</c>. Only its SHA-256 is stored. It
/// carries its scopes and is accepted only by the game's own endpoints
/// (<see cref="GameTokenAuthenticationHandler"/>); listed and revoked as a "Connected game".
/// </summary>
public class GameToken
{
    public Guid Id { get; set; }

    public int UserId { get; set; }

    /// <summary>Upper-case hex SHA-256 of the token.</summary>
    public string TokenHash { get; set; } = "";

    public string Device { get; set; } = "";

    /// <summary>Space-separated scopes (<see cref="GameSignInRules.Scopes"/>).</summary>
    public string Scope { get; set; } = "";

    public Instant CreatedAt { get; set; }

    public Instant LastUsedAt { get; set; }

    public Instant? RevokedAt { get; set; }

    public User User { get; set; } = null!;
}
