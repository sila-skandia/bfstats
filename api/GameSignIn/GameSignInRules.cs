using System.Security.Cryptography;
using System.Text;

namespace api.GameSignIn;

/// <summary>
/// The pure parts of the game sign-in (features/game-sign-in): the codes, the token, their
/// stored form and the scopes. The site's <c>/link</c> page normalises a typed code the same
/// way (ui/src/utils/gameLink.ts).
/// </summary>
public static class GameSignInRules
{
    /// <summary>RFC 8628 section 6.1: base-20 consonants, no vowels (no words), no look-alikes.</summary>
    public const string UserCodeAlphabet = "BCDFGHJKLMNPQRSTVWXZ";

    /// <summary>Eight characters, shown as two groups of four: 20^8, about 34 bits.</summary>
    public const int UserCodeLength = 8;

    /// <summary>Uploading recordings as the account.</summary>
    public const string UploadScope = "recordings:upload";

    /// <summary>Reading the account's public name, linked aliases and their player statistics.</summary>
    public const string ProfileScope = "profile:read";

    /// <summary>Linking player names to this account. Existing read-only tokens do not gain this permission.</summary>
    public const string ProfileWriteScope = "profile:write";

    /// <summary>Automatic private recording-derived statistics, separate from manual public replay sharing.</summary>
    public const string StatsUploadScope = "stats:upload";
    public const int ConsentVersion = 1;
    public static readonly string LegacyScopes = $"{UploadScope} {ProfileScope}";

    /// <summary>What newly approved game tokens may do: existing tokens keep their stored scopes.</summary>
    public static readonly string Scopes = $"{UploadScope} {ProfileScope} {ProfileWriteScope} {StatsUploadScope}";

    /// <summary>The token's prefix: lets the API tell it from a JWT at a glance, and secret scanners find a leaked one.</summary>
    public const string TokenPrefix = "bf42_";

    /// <summary>A new device code: 32 random bytes, base64url. Never shown to the player.</summary>
    public static string NewDeviceCode() => Base64Url(RandomNumberGenerator.GetBytes(32));

    /// <summary>A new game token: <see cref="TokenPrefix"/> and 32 random bytes, base64url.</summary>
    public static string NewToken() => TokenPrefix + Base64Url(RandomNumberGenerator.GetBytes(32));

    /// <summary>A new user code in its normal form (no dash), uniformly drawn from the alphabet.</summary>
    public static string NewUserCode()
    {
        var chars = new char[UserCodeLength];
        for (var i = 0; i < chars.Length; i++) chars[i] = UserCodeAlphabet[RandomNumberGenerator.GetInt32(UserCodeAlphabet.Length)];
        return new string(chars);
    }

    /// <summary>As the game shows it and the site's link carries it: <c>BCDF-GHJK</c>.</summary>
    public static string FormatUserCode(string normal) =>
        normal.Length == UserCodeLength ? $"{normal[..4]}-{normal[4..]}" : normal;

    /// <summary>
    /// A typed or linked user code in its normal form: separators and spaces dropped, upper case;
    /// null when what is left is not eight characters of the alphabet.
    /// </summary>
    public static string? NormalizeUserCode(string? typed)
    {
        if (typed is null || typed.Length > 32) return null;
        var builder = new StringBuilder(UserCodeLength);
        foreach (var c in typed)
        {
            if (c is '-' or ' ' or '‐' or '‑' or '–') continue;
            var upper = char.ToUpperInvariant(c);
            if (UserCodeAlphabet.IndexOf(upper) < 0) return null;
            builder.Append(upper);
        }
        return builder.Length == UserCodeLength ? builder.ToString() : null;
    }

    /// <summary>The stored form of a code or token: all three are random enough that a plain hash suffices.</summary>
    public static string Hash(string secret) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(secret)));

    /// <summary>Two stored hashes compared in fixed time.</summary>
    public static bool HashesMatch(string a, string b) =>
        CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(a), Encoding.ASCII.GetBytes(b));

    /// <summary>Whether a token's space-separated scopes include <paramref name="scope"/>.</summary>
    public static bool HasScope(string? scopes, string scope) =>
        scopes is not null && scopes.Split(' ', StringSplitOptions.RemoveEmptyEntries).Contains(scope, StringComparer.Ordinal);

    private static string Base64Url(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
}
