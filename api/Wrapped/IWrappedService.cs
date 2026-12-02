using api.Wrapped.Models;

namespace api.Wrapped;

public interface IWrappedService
{
    /// <summary>
    /// Gets pre-computed or computed-on-demand Wrapped statistics for a given server and year.
    /// </summary>
    Task<ServerWrappedResponseDto?> GetServerWrappedAsync(string serverGuid, int year = 2026, bool bypassCache = false);

    /// <summary>
    /// The servers Server Wrapped is enabled for, so a page can link to a server's Wrapped
    /// without first asking for the whole payload to learn whether it exists.
    /// </summary>
    Task<IReadOnlyList<WrappedServerDto>> GetWrappedServersAsync(CancellationToken ct = default);

    /// <summary>
    /// Background job method to compute and store Server Wrapped aggregates in the database cache.
    /// </summary>
    Task CrunchAllServersWrappedAsync(int year, CancellationToken ct);

    /// <summary>
    /// Gets pre-computed or computed-on-demand Wrapped statistics for a given player, server (or "global" for all servers), and year.
    /// </summary>
    Task<PlayerWrappedResponseDto?> GetPlayerWrappedAsync(string playerName, string serverGuid, int year = 2026, bool bypassCache = false);

    /// <summary>
    /// Background job method to compute and store Player Wrapped aggregates in the database cache.
    /// </summary>
    /// <param name="topPlayerCount">
    /// When set, crunches the busiest N players of the year by total playtime instead of the
    /// configured allowlist. Each player's server variant is their own most-played server.
    /// </param>
    Task CrunchAllPlayersWrappedAsync(int year, CancellationToken ct, int? topPlayerCount = null);

    /// <summary>
    /// Gets a combined "Your Year in Review" Wrapped for all of a user's registered aliases,
    /// merging each alias's own (cached) Player Wrapped into one aggregate.
    /// </summary>
    Task<ProfileWrappedResponseDto?> GetProfileWrappedAsync(int userId, int year = 2026, bool bypassCache = false);

    /// <summary>
    /// Background job method to pre-compute and cache Player Wrapped data (global, per-alias)
    /// for every alias registered across all users, so Profile Wrapped reads are served from cache.
    /// </summary>
    Task CrunchAllProfilesWrappedAsync(int year, CancellationToken ct);
}
