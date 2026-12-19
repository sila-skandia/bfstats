using System.Security.Cryptography;
using System.Text;
using api.Data.Entities;
using api.PlayerTracking;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace api.Auth;

public record ApiKeyDto(
    Guid Id,
    string Name,
    string Prefix,
    DateTime CreatedAt,
    DateTime? LastUsedAt,
    DateTime? ExpiresAt,
    bool IsExpired
);

public record CreatedApiKeyDto(
    Guid Id,
    string Name,
    string Prefix,
    string Key,
    DateTime CreatedAt,
    DateTime? ExpiresAt
);

public interface IApiKeyService
{
    Task<CreatedApiKeyDto> CreateAsync(int userId, string name, DateTime? expiresAt = null, CancellationToken ct = default);
    Task<List<ApiKeyDto>> ListAsync(int userId, CancellationToken ct = default);
    Task<bool> RevokeAsync(int userId, Guid keyId, CancellationToken ct = default);
    Task<User?> ValidateAsync(string rawKey, CancellationToken ct = default);
}

public sealed class ApiKeyService(
    PlayerTrackerDbContext db,
    IConfiguration config,
    ILogger<ApiKeyService> logger
) : IApiKeyService
{
    public const string KeyPrefix = "bfstats_pat_";
    private readonly string _hmacSecret = config["RefreshToken:Secret"] ?? "bfstats_api_key_secret_fallback";

    private string ComputeHash(string rawToken)
    {
        using var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(_hmacSecret));
        var hash = hmac.ComputeHash(Encoding.UTF8.GetBytes(rawToken));
        return Convert.ToHexString(hash);
    }

    public async Task<CreatedApiKeyDto> CreateAsync(int userId, string name, DateTime? expiresAt = null, CancellationToken ct = default)
    {
        var rawHex = Convert.ToHexString(RandomNumberGenerator.GetBytes(24)).ToLowerInvariant();
        var rawKey = $"{KeyPrefix}{rawHex}";
        var prefix = rawKey[..16]; // e.g. "bfstats_pat_a1b2"
        var hash = ComputeHash(rawKey);

        var entity = new UserApiKey
        {
            Id = Guid.NewGuid(),
            UserId = userId,
            Name = string.IsNullOrWhiteSpace(name) ? "API Key" : name.Trim(),
            Prefix = prefix,
            KeyHash = hash,
            CreatedAt = DateTime.UtcNow,
            ExpiresAt = expiresAt,
            RevokedAt = null
        };

        db.UserApiKeys.Add(entity);
        await db.SaveChangesAsync(ct);

        logger.LogInformation("Created API key '{Name}' (id: {Id}, prefix: {Prefix}) for user {UserId}",
            entity.Name, entity.Id, prefix, userId);

        return new CreatedApiKeyDto(
            entity.Id,
            entity.Name,
            entity.Prefix,
            rawKey,
            entity.CreatedAt,
            entity.ExpiresAt
        );
    }

    public async Task<List<ApiKeyDto>> ListAsync(int userId, CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        var keys = await db.UserApiKeys
            .AsNoTracking()
            .Where(k => k.UserId == userId && k.RevokedAt == null)
            .OrderByDescending(k => k.CreatedAt)
            .ToListAsync(ct);

        return keys.Select(k => new ApiKeyDto(
            k.Id,
            k.Name,
            k.Prefix,
            k.CreatedAt,
            k.LastUsedAt,
            k.ExpiresAt,
            k.ExpiresAt.HasValue && k.ExpiresAt.Value <= now
        )).ToList();
    }

    public async Task<bool> RevokeAsync(int userId, Guid keyId, CancellationToken ct = default)
    {
        var key = await db.UserApiKeys.FirstOrDefaultAsync(k => k.Id == keyId && k.UserId == userId && k.RevokedAt == null, ct);
        if (key == null) return false;

        key.RevokedAt = DateTime.UtcNow;
        await db.SaveChangesAsync(ct);

        logger.LogInformation("Revoked API key {Id} for user {UserId}", keyId, userId);
        return true;
    }

    public async Task<User?> ValidateAsync(string rawKey, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(rawKey) || !rawKey.StartsWith(KeyPrefix, StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        var hash = ComputeHash(rawKey);
        var key = await db.UserApiKeys
            .Include(k => k.User)
            .FirstOrDefaultAsync(k => k.KeyHash == hash, ct);

        if (key == null || key.RevokedAt != null)
        {
            return null;
        }

        if (key.ExpiresAt.HasValue && key.ExpiresAt.Value <= DateTime.UtcNow)
        {
            return null;
        }

        if (!key.User.IsActive)
        {
            return null;
        }

        // Record last used time asynchronously (debounced)
        var now = DateTime.UtcNow;
        if (!key.LastUsedAt.HasValue || (now - key.LastUsedAt.Value).TotalMinutes > 5)
        {
            key.LastUsedAt = now;
            try
            {
                await db.SaveChangesAsync(ct);
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Failed to update LastUsedAt for API key {Id}", key.Id);
            }
        }

        return key.User;
    }
}
