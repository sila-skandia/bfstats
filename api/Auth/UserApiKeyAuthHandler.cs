using System.Security.Claims;
using System.Text.Encodings.Web;
using api.Authorization;
using Microsoft.AspNetCore.Authentication;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace api.Auth;

public class UserApiKeyAuthHandler(
    IOptionsMonitor<AuthenticationSchemeOptions> options,
    ILoggerFactory logger,
    UrlEncoder encoder,
    IApiKeyService apiKeyService
) : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    public const string SchemeName = "UserApiKey";
    public const string HeaderName = "X-Api-Key";

    protected override async Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        string? rawKey = null;

        if (Request.Headers.TryGetValue(HeaderName, out var headerVal))
        {
            rawKey = headerVal.ToString().Trim();
        }
        else if (Request.Headers.TryGetValue("Authorization", out var authVal))
        {
            var authStr = authVal.ToString().Trim();
            if (authStr.StartsWith("Bearer " + ApiKeyService.KeyPrefix, StringComparison.OrdinalIgnoreCase))
            {
                rawKey = authStr["Bearer ".Length..].Trim();
            }
            else if (authStr.StartsWith(ApiKeyService.KeyPrefix, StringComparison.OrdinalIgnoreCase))
            {
                rawKey = authStr;
            }
        }

        if (string.IsNullOrWhiteSpace(rawKey))
        {
            return AuthenticateResult.NoResult();
        }

        var user = await apiKeyService.ValidateAsync(rawKey);
        if (user == null)
        {
            return AuthenticateResult.Fail("Invalid or expired API key");
        }

        var effectiveRole = AppRoles.IsAdminEmail(user.Email) ? AppRoles.Admin : (user.Role ?? AppRoles.User);

        var claims = new List<Claim>
        {
            new(ClaimTypes.NameIdentifier, user.Id.ToString()),
            new(ClaimTypes.Role, effectiveRole),
            new("role", effectiveRole),
            new(ClaimTypes.Email, user.Email),
            new("api_key", "true")
        };

        if (!string.IsNullOrWhiteSpace(user.Username))
        {
            claims.Add(new Claim(ClaimTypes.Name, user.Username));
        }

        var identity = new ClaimsIdentity(claims, SchemeName);
        var principal = new ClaimsPrincipal(identity);
        var ticket = new AuthenticationTicket(principal, SchemeName);

        return AuthenticateResult.Success(ticket);
    }
}
