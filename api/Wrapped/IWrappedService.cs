using api.Wrapped.Models;

namespace api.Wrapped;

public interface IWrappedService
{
    /// <summary>
    /// Gets pre-computed or computed-on-demand Wrapped statistics for a given server and year.
    /// </summary>
    Task<ServerWrappedResponseDto?> GetServerWrappedAsync(string serverGuid, int year = 2026, bool bypassCache = false);

    /// <summary>
    /// The servers that have a Server Wrapped for the year (the allowlist, plus any server an
    /// all-servers run has crunched), so a page can link to a server's Wrapped without first
    /// asking for the whole payload to learn whether it exists.
    /// </summary>
    Task<IReadOnlyList<WrappedServerDto>> GetWrappedServersAsync(int year = 2026, CancellationToken ct = default);

    /// <summary>
    /// Background job method to compute and store Server Wrapped aggregates in the database cache.
    /// </summary>
    /// <param name="allServers">
    /// When set, crunches every server with real activity in the year (busiest first) instead of
    /// only the configured allowlist.
    /// </param>
    Task CrunchAllServersWrappedAsync(int year, CancellationToken ct, bool allServers = false);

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
