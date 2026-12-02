namespace api.Wrapped.Models;

/// <summary>
/// A server that has a Server Wrapped for the year: enough to link to it. <paramref name="Featured"/>
/// marks the configured allowlist, the handful a page advertises by name; every other row is a
/// server crunched by an all-servers run, linked only from its own page.
/// </summary>
public record WrappedServerDto(string ServerGuid, string ServerName, bool Featured);
