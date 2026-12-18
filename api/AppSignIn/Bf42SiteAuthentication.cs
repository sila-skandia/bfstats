using Microsoft.IdentityModel.Tokens;

namespace api.AppSignIn;

internal static class Bf42SiteAuthentication
{
    public const string Scheme = "Bf42Site";
    public const string Audience = "https://bf42remastered.com";
    public const string FamilyClaim = "sid";

    public static TokenValidationParameters ValidationParameters(string issuer, SecurityKey signingKey) => new()
    {
        ValidateIssuer = true,
        ValidIssuer = issuer,
        ValidateAudience = true,
        AudienceValidator = (audiences, _, _) => audiences?.SequenceEqual([Audience], StringComparer.Ordinal) == true,
        ValidateIssuerSigningKey = true,
        IssuerSigningKey = signingKey,
        RequireSignedTokens = true,
        ValidAlgorithms = [SecurityAlgorithms.RsaSha256],
        ValidateLifetime = true,
        RequireExpirationTime = true,
        ClockSkew = TimeSpan.Zero,
    };
}
