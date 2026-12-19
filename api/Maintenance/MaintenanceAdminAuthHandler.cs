using System.Security.Claims;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace api.Maintenance;

public class MaintenanceAdminAuthHandler(
    IOptionsMonitor<AuthenticationSchemeOptions> options,
    ILoggerFactory logger,
    UrlEncoder encoder,
    IConfiguration configuration
) : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    public const string SchemeName = "MaintenanceAdminKey";
    public const string HeaderName = "X-Admin-Key";

    protected override Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        var configuredKey = configuration["Auth:AdminApiKey"] ?? configuration["ADMIN_API_KEY"];
        if (string.IsNullOrWhiteSpace(configuredKey))
        {
            return Task.FromResult(AuthenticateResult.NoResult());
        }

        string? providedKey = null;
        if (Request.Headers.TryGetValue(HeaderName, out var headerVal))
        {
            providedKey = headerVal.ToString();
        }
        else if (Request.Headers.TryGetValue("Authorization", out var authVal))
        {
            var authStr = authVal.ToString();
            if (authStr.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
            {
                var token = authStr["Bearer ".Length..].Trim();
                if (token == configuredKey)
                {
                    providedKey = token;
                }
            }
        }

        if (string.IsNullOrWhiteSpace(providedKey) || providedKey != configuredKey)
        {
            return Task.FromResult(AuthenticateResult.NoResult());
        }

        var claims = new[]
        {
            new Claim(ClaimTypes.NameIdentifier, "orchestration-admin"),
            new Claim(ClaimTypes.Role, api.Authorization.AppRoles.Admin),
            new Claim(ClaimTypes.Email, "admin@bfstats.io")
        };

        var identity = new ClaimsIdentity(claims, SchemeName);
        var principal = new ClaimsPrincipal(identity);
        var ticket = new AuthenticationTicket(principal, SchemeName);

        return Task.FromResult(AuthenticateResult.Success(ticket));
    }
}
