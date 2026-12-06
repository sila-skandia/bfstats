using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.AspNetCore.Authorization;
using System.Diagnostics;
using System.Security.Claims;
using api.Auth.Models;
using Microsoft.Extensions.Configuration;
using api.PlayerTracking;
using Microsoft.Extensions.Logging;
using api.Caching;
using api.StatsCollectors;
using System.Text.RegularExpressions;

namespace api.Auth;

[ApiController]
[Route("stats/auth")]
public class AuthController(
    PlayerTrackerDbContext context,
    IDiscordAuthService discordAuthService,
    ILogger<AuthController> logger,
    ITokenService tokenService,
    IRefreshTokenService refreshTokenService,
    IAccountService accountService,
    IPasswordHashService passwordHashService,
    IEmailHashService emailHashService,
    IPasswordResetService passwordResetService,
    ICacheService cacheService,
    IConfiguration configuration) : ControllerBase
{
    private const int MaxBulkPlayerNames = 1000;

    // LastLoggedIn is best-effort: the hourly writer holds the one SQLite lock
    // for 1–2 minutes, and CommandTimeout(60) turned a Discord sign-in into a
    // 62s HTTP 500 (the OAuth code already spent). 2s is enough to skip.
    internal const int LastLoginWriteTimeoutSeconds = 2;

    // Refresh-token INSERT is required for the session. Fail in 5s with 503
    // so the client can restart OAuth instead of waiting out CommandTimeout.
    internal const int LoginTokenWriteTimeoutSeconds = 5;

    [HttpPost("login")]
    public async Task<IActionResult> Login([FromBody] LoginRequest request)
    {
        try
        {
            var ipAddress = GetClientIpAddress();
            string email;
            string name;

            if (!string.IsNullOrEmpty(request.DiscordCode) && !string.IsNullOrEmpty(request.RedirectUri))
            {
                var discordPayload = await discordAuthService.ExchangeCodeForUserAsync(request.DiscordCode, request.RedirectUri, ipAddress);
                email = discordPayload.Email;
                name = discordPayload.Username;
            }
            else if (!string.IsNullOrEmpty(request.Username) && !string.IsNullOrEmpty(request.Password))
            {
                if (!await CheckPasswordLoginRateLimitAsync(ipAddress))
                    return StatusCode(429, new { message = "Too many sign-in attempts. Try again later." });

                var pwUser = await FindPasswordUserAsync(request.Username);
                if (pwUser == null || pwUser.PasswordHash == null
                    || !passwordHashService.Verify(request.Password, pwUser.PasswordHash))
                {
                    // Same message for unknown name and wrong password: no
                    // account enumeration on the username/password path.
                    await IncrementPasswordLoginAttemptsAsync(ipAddress);
                    return Unauthorized(new { message = "Invalid username or password" });
                }

                pwUser.LastLoggedIn = DateTime.UtcNow;
                pwUser.IsActive = true;
                await TrySaveLastLoginAsync(pwUser.Id);

                return await CompleteLoginAsync(pwUser, MaskEmail(pwUser.Email), pwUser.Username ?? request.Username);
            }
            else if ((configuration["ASPNETCORE_ENVIRONMENT"] == "Development" || string.Equals(configuration["Auth:AllowDevLogin"], "true", StringComparison.OrdinalIgnoreCase)) && request.DevBypass == true)
            {
                email = "admin@bfstats.io";
                name = "Admin";
            }
            else
            {
                return BadRequest(new { message = "Discord code and redirect URI are required" });
            }

            var user = await CreateOrUpdateUserAsync(email, name, request.SignUpVia);

            return await CompleteLoginAsync(user, user.Email, name);
        }
        catch (UnauthorizedAccessException ex)
        {
            logger.LogWarning(ex, "Authentication failed");
            return Unauthorized(new { message = "Invalid authentication credentials" });
        }
        catch (Exception ex) when (SqliteBusy.IsBusy(ex))
        {
            logger.LogWarning(ex, "Login write locked");
            return BusyLogin();
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Login error");
            return StatusCode(500, new { message = "Login failed" });
        }
    }

    [HttpPost("register")]
    public async Task<IActionResult> Register([FromBody] RegisterRequest request)
    {
        try
        {
            var ipAddress = GetClientIpAddress();
            if (!await CheckPasswordLoginRateLimitAsync(ipAddress))
                return StatusCode(429, new { message = "Too many sign-up attempts. Try again later." });

            var usernameError = ValidateUsername(request.Username);
            if (usernameError != null)
                return BadRequest(new { message = usernameError });

            if (string.IsNullOrWhiteSpace(request.Password) || request.Password.Length < 8)
                return BadRequest(new { message = "Password must be at least 8 characters" });

            var name = request.Username.Trim();
            if (await context.Users.AnyAsync(u => u.Username != null && u.Username.ToLower() == name.ToLower()))
                return Conflict(new { message = "That username is already taken" });

            // Deterministic hashes make this check exact: a taken email is a
            // taken hash. Cheaper to say so here than inside a constraint.
            string emailHash = "";
            if (!string.IsNullOrWhiteSpace(request.Email))
            {
                emailHash = emailHashService.Hash(request.Email);
                if (await context.Users.AnyAsync(u => u.Email == emailHash))
                    return Conflict(new { message = "An account with that email already exists. Try signing in instead, or leave the email blank." });
            }

            var now = DateTime.UtcNow;
            var user = new User
            {
                Email = string.IsNullOrWhiteSpace(request.Email)
                    ? $"no-email-{Guid.NewGuid():N}@users.bfstats.io"
                    : emailHash,
                Username = name,
                PasswordHash = passwordHashService.Hash(request.Password),
                AuthProvider = "password",
                SignedUpVia = SignUpSites.From(request.SignUpVia),
                CreatedAt = now,
                LastLoggedIn = now,
                IsActive = true
            };

            // Optional alias link during sign-up. A name that matches no
            // tracked player yet is still linked — the alias table allows
            // that on purpose (see OnModelCreating) — so the account is
            // ready when the player first shows up on a server.
            if (!string.IsNullOrWhiteSpace(request.PlayerName))
            {
                user.PlayerNames.Add(new UserPlayerName
                {
                    PlayerName = request.PlayerName.Trim(),
                    CreatedAt = now
                });
            }

            context.Users.Add(user);
            await context.SaveChangesAsync();
            logger.LogInformation("Created new password account {UserId}", user.Id);

            var (accessToken, expiresAt) = tokenService.CreateAccessToken(user);
            var (rawRefresh, rtEntity) = await refreshTokenService.CreateAsync(user, ipAddress, Request.Headers.UserAgent.ToString());
            refreshTokenService.SetCookie(Response, rawRefresh, rtEntity.ExpiresAt);

            return Ok(new LoginResponse
            {
                User = new UserDto { Id = user.Id, Email = MaskEmail(user.Email), Name = name },
                AccessToken = accessToken,
                ExpiresAt = expiresAt
            });
        }
        catch (Exception ex) when (IsUniqueConstraintViolation(ex))
        {
            // The unique indexes fire on a username or email-hash race (or a
            // double submit). Say which one, plainly.
            logger.LogInformation("Registration rejected: value already in use");
            return Conflict(new { message = "That username or email is already registered. Try signing in instead." });
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Registration error");
            return StatusCode(500, new { message = "Registration failed" });
        }
    }

    private static bool IsUniqueConstraintViolation(Exception ex) =>
        ex is Microsoft.Data.Sqlite.SqliteException { SqliteErrorCode: 19 }
        || (ex.InnerException is Microsoft.Data.Sqlite.SqliteException inner && inner.SqliteErrorCode == 19);

    /// <summary>
    /// Live availability check for the register form's username field. The
    /// field never blocks on this (the form submits regardless; register is
    /// the authority), it just shows a hint while typing. The same per-IP
    /// budget as login guards bulk scraping of the namespace.
    /// </summary>
    [HttpGet("username-available")]
    public async Task<IActionResult> UsernameAvailable([FromQuery] string username)
    {
        var name = username?.Trim() ?? "";
        if (name.Length < 3 || name.Length > 24 || !UsernamePattern.IsMatch(name))
            return Ok(new { available = false, reason = "invalid" });

        if (!await CheckPasswordLoginRateLimitAsync(GetClientIpAddress()))
            return StatusCode(429, new { message = "Too many requests" });

        var taken = await context.Users.AnyAsync(u => u.Username != null && u.Username.ToLower() == name.ToLower());
        return Ok(new { available = !taken });
    }

    private const string ForgotPasswordAnswer =
        "If the username and email match an account, a reset link is on its way. No email on the account? The site owner has been told and will help you on Discord.";

    /// <summary>
    /// Forgotten password (features/password-reset). Uniform 200 whether or not the
    /// pair matched: the response never confirms an account exists. A match emails a
    /// one-time link; an account that cannot get one is passed to the owner on Discord.
    /// </summary>
    [HttpPost("forgot-password")]
    public async Task<IActionResult> ForgotPassword([FromBody] ForgotPasswordRequest request)
    {
        var ip = GetClientIpAddress();
        if (!await CheckForgotPasswordRateLimitAsync(ip))
            return StatusCode(429, new { message = "Too many reset requests. Try again later." });

        try
        {
            await passwordResetService.RequestAsync(request.Username, request.Email, HttpContext.RequestAborted);
        }
        catch (Exception ex)
        {
            // Uniform response even on failure: no signal, no enumeration.
            logger.LogError(ex, "Forgot-password error");
        }
        return Ok(new { message = ForgotPasswordAnswer });
    }

    /// <summary>Spends an emailed reset link: new password, every session signed out.</summary>
    [HttpPost("reset-password")]
    public async Task<IActionResult> ResetPassword([FromBody] ResetPasswordRequest request)
    {
        if (!await CheckForgotPasswordRateLimitAsync(GetClientIpAddress()))
            return StatusCode(429, new { message = "Too many attempts. Try again later." });

        var outcome = await passwordResetService.ResetAsync(request.Token, request.NewPassword, HttpContext.RequestAborted);
        return outcome switch
        {
            PasswordResetOutcome.Reset => NoContent(),
            PasswordResetOutcome.WeakPassword => BadRequest(new { message = $"New password must be at least {PasswordResetService.MinPasswordLength} characters" }),
            _ => BadRequest(new { message = "This reset link has expired or was already used. Ask for a new one." }),
        };
    }

    /// <summary>Ten forgot or reset calls an hour per address: each can cost an email or a Discord notice.</summary>
    private async Task<bool> CheckForgotPasswordRateLimitAsync(string? ipAddress)
    {
        if (string.IsNullOrEmpty(ipAddress)) return true;
        var key = $"pwreset_ip:{ipAddress}";
        var data = await cacheService.GetAsync<RateLimitData>(key);
        if ((data?.Attempts ?? 0) >= 10) return false;
        await cacheService.SetAsync(key, new RateLimitData { Attempts = (data?.Attempts ?? 0) + 1 }, TimeSpan.FromHours(1));
        return true;
    }

    [HttpPost("password")]
    [Authorize]
    public async Task<IActionResult> ChangePassword([FromBody] ChangePasswordRequest request)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(request.NewPassword) || request.NewPassword.Length < 8)
                return BadRequest(new { message = "New password must be at least 8 characters" });

            var user = await GetCurrentUserAsync();
            if (user == null)
                return Unauthorized(new { message = "Not signed in" });

            if (user.AuthProvider != "password" || user.PasswordHash == null)
                return BadRequest(new { message = "This account signs in with Discord and has no password to change" });

            if (!passwordHashService.Verify(request.CurrentPassword, user.PasswordHash))
                return Unauthorized(new { message = "Current password is incorrect" });

            user.PasswordHash = passwordHashService.Hash(request.NewPassword);
            await context.SaveChangesAsync();
            return NoContent();
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Change-password error");
            return StatusCode(500, new { message = "Could not change password" });
        }
    }

    private static string? ValidateUsername(string? username)
    {
        if (string.IsNullOrWhiteSpace(username))
            return "Username is required";
        var name = username.Trim();
        if (name.Length < 3 || name.Length > 24)
            return "Username must be 3-24 characters";
        if (!UsernamePattern.IsMatch(name))
            return "Username may only contain letters, digits, and _ . -";
        return null;
    }

    // 3-24 chars: letters, digits, underscore, dot, hyphen. Uniqueness is
    // compared case-insensitively in the queries; the index catches the
    // exact-case collisions, this pattern keeps the name URL-safe.
    private static readonly Regex UsernamePattern = new("^[A-Za-z0-9_.-]+$", RegexOptions.Compiled);

    private Task<User?> FindPasswordUserAsync(string username) =>
        context.Users.FirstOrDefaultAsync(u =>
            u.AuthProvider == "password"
            && u.Username != null
            && u.Username.ToLower() == username.Trim().ToLower());

    /// <summary>
    /// Users.Email for password accounts is a hash or a sentinel, never a
    /// displayable address — hand the client a mask instead.
    /// </summary>
    private static string MaskEmail(string email) =>
        email.StartsWith("email-hmac$", StringComparison.Ordinal) || email.EndsWith("@users.bfstats.io")
            ? ""
            : email;

    // Same per-IP budget the Discord exchange enforces; both paths share the
    // key so one address cannot work each in parallel.
    private async Task<bool> CheckPasswordLoginRateLimitAsync(string? ipAddress)
    {
        if (string.IsNullOrEmpty(ipAddress)) return true;
        var data = await cacheService.GetAsync<RateLimitData>($"auth_attempts:{ipAddress}");
        return (data?.Attempts ?? 0) < 20;
    }

    private async Task IncrementPasswordLoginAttemptsAsync(string? ipAddress)
    {
        if (string.IsNullOrEmpty(ipAddress)) return;
        var key = $"auth_attempts:{ipAddress}";
        var data = await cacheService.GetAsync<RateLimitData>(key);
        await cacheService.SetAsync(key, new RateLimitData { Attempts = (data?.Attempts ?? 0) + 1 }, TimeSpan.FromHours(1));
    }

    [HttpPost("refresh")]
    public async Task<IActionResult> Refresh()
    {
        try
        {
            EnforceCsrfForCookieEndpoints();
            var raw = Request.Cookies[configuration["RefreshToken:CookieName"] ?? "rt"];
            if (string.IsNullOrEmpty(raw)) return Unauthorized(new { message = "Missing refresh token" });

            var (token, user) = await refreshTokenService.ValidateAsync(raw);
            var (newRaw, newEntity) = await refreshTokenService.RotateAsync(token, GetClientIpAddress(), Request.Headers.UserAgent.ToString());
            refreshTokenService.SetCookie(Response, newRaw, newEntity.ExpiresAt);

            var (accessToken, expiresAt) = tokenService.CreateAccessToken(user);
            return Ok(new { accessToken, expiresAt });
        }
        catch (UnauthorizedAccessException)
        {
            return Unauthorized(new { message = "Invalid refresh token" });
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Refresh error");
            return StatusCode(500, new { message = "Refresh failed" });
        }
    }

    [HttpPost("logout")]
    public async Task<IActionResult> Logout()
    {
        try
        {
            EnforceCsrfForCookieEndpoints();
            var raw = Request.Cookies[configuration["RefreshToken:CookieName"] ?? "rt"];
            if (!string.IsNullOrEmpty(raw))
            {
                try
                {
                    var (token, _) = await refreshTokenService.ValidateAsync(raw);
                    await refreshTokenService.RevokeFamilyAsync(token);
                }
                catch { /* ignore */ }
            }
            refreshTokenService.ClearCookie(Response);
            return NoContent();
        }
        catch (UnauthorizedAccessException)
        {
            return Unauthorized(new { message = "Invalid request" });
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Logout error");
            return StatusCode(500);
        }
    }

    // Helper method to get current user from JWT claims
    private async Task<User?> GetCurrentUserAsync()
    {
        var userId = User.FindFirstValue(ClaimTypes.NameIdentifier) ?? User.FindFirstValue("sub");
        if (string.IsNullOrEmpty(userId) || !int.TryParse(userId, out var id))
            return null;

        return await context.Users.FirstOrDefaultAsync(u => u.Id == id);
    }

    private void EnforceCsrfForCookieEndpoints()
    {
        var origin = Request.Headers.Origin.FirstOrDefault();
        var referer = Request.Headers.Referer.FirstOrDefault();
        if (!CorsOriginMatcher.IsAllowed(
                configuration["Cors:AllowedOrigins"],
                origin,
                referer,
                Request.Host.Host))
        {
            throw new UnauthorizedAccessException("CSRF");
        }
    }


    [HttpGet("profile")]
    [Authorize]
    public async Task<IActionResult> GetProfile()
    {
        try
        {
            var user = await GetCurrentUserAsync();
            if (user == null)
                return StatusCode(500, new { message = "User not found" });

            var userWithData = await context.Users
                .Include(u => u.PlayerNames)
                .Include(u => u.FavoriteServers)
                    .ThenInclude(fs => fs.Server)
                .Include(u => u.Buddies)
                    .ThenInclude(b => b.Player)
                .FirstOrDefaultAsync(u => u.Id == user.Id);

            if (userWithData == null)
                return NotFound(new { message = "User not found" });

            var linkedNames = userWithData.PlayerNames.Select(pn => pn.PlayerName).ToList();
            var linkedPlayers = linkedNames.Count > 0
                ? await context.Players.Where(p => linkedNames.Contains(p.Name)).ToDictionaryAsync(p => p.Name)
                : new Dictionary<string, Player>();

            return Ok(new UserProfileResponse
            {
                Id = userWithData.Id,
                // Password accounts store a hash or sentinel here, never an
                // address — surface a blank rather than the stored bytes.
                Email = userWithData.Email.StartsWith("email-hmac$", StringComparison.Ordinal)
                            || userWithData.Email.EndsWith("@users.bfstats.io")
                    ? ""
                    : userWithData.Email,
                CreatedAt = userWithData.CreatedAt,
                LastLoggedIn = userWithData.LastLoggedIn,
                IsActive = userWithData.IsActive,
                PlayerNames = (await Task.WhenAll(userWithData.PlayerNames
                    .OrderBy(pn => pn.CreatedAt)
                    .Select(async pn => new UserPlayerNameResponse
                    {
                        Id = pn.Id,
                        PlayerName = pn.PlayerName,
                        CreatedAt = pn.CreatedAt,
                        Player = linkedPlayers.TryGetValue(pn.PlayerName, out var linkedPlayer) ? await EnrichPlayerInfoAsync(linkedPlayer) : null
                    }))).ToList(),
                FavoriteServers = (await Task.WhenAll(userWithData.FavoriteServers
                    .OrderBy(fs => fs.CreatedAt)
                    .Select(async fs => await EnrichFavoriteServerInfoAsync(fs)))).ToList(),
                Buddies = (await Task.WhenAll(userWithData.Buddies
                    .OrderBy(b => b.CreatedAt)
                    .Select(async b => new UserBuddyResponse
                    {
                        Id = b.Id,
                        BuddyPlayerName = b.BuddyPlayerName,
                        CreatedAt = b.CreatedAt,
                        Player = b.Player != null ? await EnrichPlayerInfoAsync(b.Player) : null
                    }))).ToList()
            });
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error retrieving user profile");
            return StatusCode(500, new { message = "Error retrieving profile" });
        }
    }

    /// <summary>
    /// Right of access / portability: hands back everything the account holds,
    /// as a downloadable JSON file. Public gameplay statistics are not included —
    /// they are observed from public game servers, not account data.
    /// </summary>
    [HttpGet("account/export")]
    [Authorize]
    public async Task<IActionResult> ExportAccount()
    {
        try
        {
            var user = await GetCurrentUserAsync();
            if (user == null)
                return Unauthorized(new { message = "Not signed in" });

            var export = await accountService.ExportAsync(user.Id);
            if (export == null)
                return NotFound(new { message = "Account not found" });

            return Ok(export);
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error exporting account data");
            return StatusCode(500, new { message = "Error exporting account data" });
        }
    }

    /// <summary>
    /// Right of erasure. Deletes the account's personal data and signs the
    /// caller out. Irreversible — signing in again with the same Discord account
    /// produces a brand-new, empty account.
    /// </summary>
    [HttpDelete("account")]
    [Authorize]
    public async Task<IActionResult> DeleteAccount([FromBody] DeleteAccountRequest request)
    {
        try
        {
            if (!string.Equals(request?.Confirm, DeleteAccountRequest.RequiredPhrase, StringComparison.Ordinal))
                return BadRequest(new { message = $"Confirmation phrase must be '{DeleteAccountRequest.RequiredPhrase}'" });

            var user = await GetCurrentUserAsync();
            if (user == null)
                return Unauthorized(new { message = "Not signed in" });

            var summary = await accountService.DeleteAsync(user.Id);
            if (summary == null)
                return NotFound(new { message = "Account not found" });

            // DeleteAsync already dropped every refresh token row; clearing the
            // cookie stops the browser from presenting a token that can no
            // longer be validated.
            refreshTokenService.ClearCookie(Response);

            return Ok(summary);
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error deleting account");
            return StatusCode(500, new { message = "Error deleting account" });
        }
    }

    // User Management Endpoints - all use Bearer token auth
    [HttpGet("player-names")]
    [Authorize]
    public async Task<IActionResult> GetPlayerNames()
    {
        try
        {
            var user = await GetCurrentUserAsync();
            if (user == null)
                return StatusCode(500, new { message = "User not found" });

            var userPlayerNames = await context.UserPlayerNames
                .Where(upn => upn.UserId == user.Id)
                .OrderBy(upn => upn.CreatedAt)
                .ToListAsync();

            var names = userPlayerNames.Select(upn => upn.PlayerName).ToList();
            var players = names.Count > 0
                ? await context.Players.Where(p => names.Contains(p.Name)).ToDictionaryAsync(p => p.Name)
                : new Dictionary<string, Player>();

            var playerNames = (await Task.WhenAll(userPlayerNames.Select(async upn => new UserPlayerNameResponse
            {
                Id = upn.Id,
                PlayerName = upn.PlayerName,
                CreatedAt = upn.CreatedAt,
                Player = players.TryGetValue(upn.PlayerName, out var player) ? await EnrichPlayerInfoAsync(player) : null
            }))).ToList();

            return Ok(playerNames);
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error retrieving player names");
            return StatusCode(500, new { message = "Error retrieving player names" });
        }
    }

    [HttpPost("player-names")]
    [Authorize]
    public async Task<IActionResult> AddPlayerName([FromBody] AddPlayerNameRequest request)
    {
        try
        {
            var user = await GetCurrentUserAsync();
            if (user == null)
                return StatusCode(500, new { message = "User not found" });

            if (string.IsNullOrWhiteSpace(request.PlayerName))
                return BadRequest(new { message = "Player name is required" });

            var existing = await context.UserPlayerNames
                .FirstOrDefaultAsync(upn => upn.UserId == user.Id && upn.PlayerName == request.PlayerName);

            if (existing != null)
            {
                return Ok(new UserPlayerNameResponse
                {
                    Id = existing.Id,
                    PlayerName = existing.PlayerName,
                    CreatedAt = existing.CreatedAt
                });
            }

            var userPlayerName = new UserPlayerName
            {
                UserId = user.Id,
                PlayerName = request.PlayerName,
                CreatedAt = DateTime.UtcNow
            };

            context.UserPlayerNames.Add(userPlayerName);
            await context.SaveChangesAsync();

            return CreatedAtAction(nameof(GetPlayerNames), new UserPlayerNameResponse
            {
                Id = userPlayerName.Id,
                PlayerName = userPlayerName.PlayerName,
                CreatedAt = userPlayerName.CreatedAt
            });
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error adding player name");
            return StatusCode(500, new { message = "Error adding player name" });
        }
    }

    [HttpPost("player-names/bulk")]
    [Authorize]
    public async Task<IActionResult> AddPlayerNamesBulk([FromBody] BulkAddPlayerNamesRequest request)
    {
        try
        {
            var user = await GetCurrentUserAsync();
            if (user == null)
                return StatusCode(500, new { message = "User not found" });

            if (request.PlayerNames == null || request.PlayerNames.Count == 0)
                return BadRequest(new { message = "At least one player name is required" });

            if (request.PlayerNames.Count > MaxBulkPlayerNames)
                return BadRequest(new { message = $"Too many player names — maximum is {MaxBulkPlayerNames} per request" });

            // Trim, drop blanks, de-dup while keeping the caller's ordering.
            var candidateNames = request.PlayerNames
                .Select(n => n?.Trim() ?? "")
                .Where(n => n.Length > 0)
                .Distinct()
                .ToList();

            var added = new List<UserPlayerNameResponse>();
            var warnings = new List<BulkPlayerNameWarning>();

            if (candidateNames.Count == 0)
                return Ok(new BulkAddPlayerNamesResponse { Added = added, Warnings = warnings });

            if (request.ReplaceExisting)
            {
                var toRemove = await context.UserPlayerNames
                    .Where(upn => upn.UserId == user.Id)
                    .ToListAsync();
                if (toRemove.Count > 0)
                {
                    context.UserPlayerNames.RemoveRange(toRemove);
                    await context.SaveChangesAsync();
                }
            }

            // Names already linked to this user are a soft success, not re-inserted.
            var existingUserPlayerNames = await context.UserPlayerNames
                .Where(upn => upn.UserId == user.Id && candidateNames.Contains(upn.PlayerName))
                .ToListAsync();
            var existingUserPlayerNameSet = existingUserPlayerNames
                .Select(upn => upn.PlayerName)
                .ToHashSet();

            // Batch-check which remaining candidates are real Player rows. A
            // miss no longer blocks the add — it's linked anyway (the name may
            // belong to a player who hasn't been tracked yet, or a typo the
            // user can fix later) — just flagged as a warning.
            var namesNeedingLookup = candidateNames
                .Where(n => !existingUserPlayerNameSet.Contains(n))
                .ToList();
            var realPlayerNames = namesNeedingLookup.Count > 0
                ? (await context.Players
                    .Where(p => namesNeedingLookup.Contains(p.Name))
                    .Select(p => p.Name)
                    .ToListAsync()).ToHashSet()
                : [];

            var now = DateTime.UtcNow;
            var toInsert = new List<UserPlayerName>();

            foreach (var name in candidateNames)
            {
                if (existingUserPlayerNameSet.Contains(name))
                {
                    var existing = existingUserPlayerNames.First(upn => upn.PlayerName == name);
                    added.Add(new UserPlayerNameResponse
                    {
                        Id = existing.Id,
                        PlayerName = existing.PlayerName,
                        CreatedAt = existing.CreatedAt
                    });
                    continue;
                }

                if (!realPlayerNames.Contains(name))
                {
                    warnings.Add(new BulkPlayerNameWarning { PlayerName = name, Reason = "No matching player found — added anyway" });
                }

                var userPlayerName = new UserPlayerName
                {
                    UserId = user.Id,
                    PlayerName = name,
                    CreatedAt = now
                };
                toInsert.Add(userPlayerName);
                context.UserPlayerNames.Add(userPlayerName);
            }

            if (toInsert.Count > 0)
            {
                await context.SaveChangesAsync();
                added.AddRange(toInsert.Select(upn => new UserPlayerNameResponse
                {
                    Id = upn.Id,
                    PlayerName = upn.PlayerName,
                    CreatedAt = upn.CreatedAt
                }));
            }

            return Ok(new BulkAddPlayerNamesResponse { Added = added, Warnings = warnings });
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error bulk adding player names");
            return StatusCode(500, new { message = "Error bulk adding player names" });
        }
    }

    [HttpDelete("player-names/{id}")]
    [Authorize]
    public async Task<IActionResult> RemovePlayerName(int id)
    {
        try
        {
            var user = await GetCurrentUserAsync();
            if (user == null)
                return StatusCode(500, new { message = "User not found" });

            var playerName = await context.UserPlayerNames
                .FirstOrDefaultAsync(upn => upn.Id == id && upn.UserId == user.Id);

            if (playerName == null)
                return NotFound(new { message = "Player name not found" });

            context.UserPlayerNames.Remove(playerName);
            await context.SaveChangesAsync();

            return NoContent();
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error removing player name");
            return StatusCode(500, new { message = "Error removing player name" });
        }
    }

    [HttpPost("player-names/bulk-delete")]
    [Authorize]
    public async Task<IActionResult> RemovePlayerNamesBulk([FromBody] BulkDeletePlayerNamesRequest request)
    {
        try
        {
            var user = await GetCurrentUserAsync();
            if (user == null)
                return StatusCode(500, new { message = "User not found" });

            if (request.Ids == null || request.Ids.Count == 0)
                return BadRequest(new { message = "At least one id is required" });

            var toRemove = await context.UserPlayerNames
                .Where(upn => upn.UserId == user.Id && request.Ids.Contains(upn.Id))
                .ToListAsync();

            if (toRemove.Count > 0)
            {
                context.UserPlayerNames.RemoveRange(toRemove);
                await context.SaveChangesAsync();
            }

            return Ok(new { deletedCount = toRemove.Count });
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error bulk removing player names");
            return StatusCode(500, new { message = "Error bulk removing player names" });
        }
    }

    [HttpPost("favorite-servers")]
    [Authorize]
    public async Task<IActionResult> AddFavoriteServer([FromBody] AddFavoriteServerRequest request)
    {
        try
        {
            var user = await GetCurrentUserAsync();
            if (user == null)
                return StatusCode(500, new { message = "User not found" });

            if (string.IsNullOrWhiteSpace(request.ServerGuid))
                return BadRequest(new { message = "Server GUID is required" });

            var server = await context.Servers.FirstOrDefaultAsync(s => s.Guid == request.ServerGuid);
            if (server == null)
                return BadRequest(new { message = "Server not found" });

            var existing = await context.UserFavoriteServers
                .Include(ufs => ufs.Server)
                .FirstOrDefaultAsync(ufs => ufs.UserId == user.Id && ufs.ServerGuid == request.ServerGuid);

            if (existing != null)
            {
                return Ok(await EnrichFavoriteServerInfoAsync(existing));
            }

            var userFavoriteServer = new UserFavoriteServer
            {
                UserId = user.Id,
                ServerGuid = request.ServerGuid,
                CreatedAt = DateTime.UtcNow
            };

            context.UserFavoriteServers.Add(userFavoriteServer);
            await context.SaveChangesAsync();

            userFavoriteServer.Server = server;

            return Ok(await EnrichFavoriteServerInfoAsync(userFavoriteServer));
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error adding favorite server");
            return StatusCode(500, new { message = "Error adding favorite server" });
        }
    }

    [HttpDelete("favorite-servers/{id}")]
    [Authorize]
    public async Task<IActionResult> RemoveFavoriteServer(int id)
    {
        try
        {
            var user = await GetCurrentUserAsync();
            if (user == null)
                return StatusCode(500, new { message = "User not found" });

            var favoriteServer = await context.UserFavoriteServers
                .FirstOrDefaultAsync(ufs => ufs.Id == id && ufs.UserId == user.Id);

            if (favoriteServer == null)
                return NotFound(new { message = "Favorite server not found" });

            context.UserFavoriteServers.Remove(favoriteServer);
            await context.SaveChangesAsync();

            return NoContent();
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error removing favorite server");
            return StatusCode(500, new { message = "Error removing favorite server" });
        }
    }

    [HttpPost("buddies")]
    [Authorize]
    public async Task<IActionResult> AddBuddy([FromBody] AddBuddyRequest request)
    {
        try
        {
            var user = await GetCurrentUserAsync();
            if (user == null)
                return StatusCode(500, new { message = "User not found" });

            if (string.IsNullOrWhiteSpace(request.BuddyPlayerName))
                return BadRequest(new { message = "Buddy player name is required" });

            var existing = await context.UserBuddies
                .FirstOrDefaultAsync(ub => ub.UserId == user.Id && ub.BuddyPlayerName == request.BuddyPlayerName);

            if (existing != null)
            {
                return Ok(new UserBuddyResponse
                {
                    Id = existing.Id,
                    BuddyPlayerName = existing.BuddyPlayerName,
                    CreatedAt = existing.CreatedAt
                });
            }

            var userBuddy = new UserBuddy
            {
                UserId = user.Id,
                BuddyPlayerName = request.BuddyPlayerName,
                CreatedAt = DateTime.UtcNow
            };

            context.UserBuddies.Add(userBuddy);
            await context.SaveChangesAsync();

            return Ok(new UserBuddyResponse
            {
                Id = userBuddy.Id,
                BuddyPlayerName = userBuddy.BuddyPlayerName,
                CreatedAt = userBuddy.CreatedAt
            });
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error adding buddy");
            return StatusCode(500, new { message = "Error adding buddy" });
        }
    }

    [HttpDelete("buddies/{id}")]
    [Authorize]
    public async Task<IActionResult> RemoveBuddy(int id)
    {
        try
        {
            var user = await GetCurrentUserAsync();
            if (user == null)
                return StatusCode(500, new { message = "User not found" });

            var buddy = await context.UserBuddies
                .FirstOrDefaultAsync(ub => ub.Id == id && ub.UserId == user.Id);

            if (buddy == null)
                return NotFound(new { message = "Buddy not found" });

            context.UserBuddies.Remove(buddy);
            await context.SaveChangesAsync();

            return NoContent();
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error removing buddy");
            return StatusCode(500, new { message = "Error removing buddy" });
        }
    }

    [HttpGet("dashboard")]
    [Authorize]
    public async Task<IActionResult> GetDashboard()
    {
        try
        {
            var user = await GetCurrentUserAsync();
            if (user == null)
                return StatusCode(500, new { message = "User not found" });

            var now = DateTime.UtcNow;
            var activeThreshold = now.AddMinutes(-5);

            // Get online buddies
            var onlineBuddies = await context.UserBuddies
                .Where(ub => ub.UserId == user.Id)
                .Join(context.PlayerSessions.Include(ps => ps.Server),
                      ub => ub.BuddyPlayerName,
                      ps => ps.PlayerName,
                      (ub, ps) => ps)
                .Where(ps => ps.IsActive && ps.LastSeenTime >= activeThreshold)
                .OrderByDescending(ps => ps.LastSeenTime)
                .Select(session => new OnlineBuddyResponse
                {
                    PlayerName = session.PlayerName,
                    ServerName = session.Server.Name,
                    ServerGuid = session.ServerGuid,
                    RoundId = session.RoundId,
                    CurrentMap = session.MapName,
                    JoinLink = session.Server.JoinLink,
                    SessionDurationMinutes = (int)(now - session.StartTime).TotalMinutes,
                    CurrentScore = session.TotalScore,
                    CurrentKills = session.TotalKills,
                    CurrentDeaths = session.TotalDeaths,
                    JoinedAt = session.StartTime
                })
                .ToListAsync();

            // Get offline buddies
            var onlineBuddyNames = onlineBuddies.Select(ob => ob.PlayerName).ToHashSet();
            var offlineBuddies = await context.UserBuddies
                .Include(ub => ub.Player)
                .Where(ub => ub.UserId == user.Id && !onlineBuddyNames.Contains(ub.BuddyPlayerName))
                .Where(ub => ub.Player != null)
                .OrderBy(ub => ub.BuddyPlayerName)
                .Select(ub => new OfflineBuddyResponse
                {
                    PlayerName = ub.BuddyPlayerName,
                    LastSeen = ub.Player.LastSeen,
                    LastSeenIso = ub.Player.LastSeen.ToString("O"),
                    TotalPlayTimeMinutes = ub.Player.TotalPlayTimeMinutes,
                    AddedAt = ub.CreatedAt
                })
                .ToListAsync();

            // Get favorite server statuses
            var favoriteServers = await context.UserFavoriteServers
                .Include(fs => fs.Server)
                .Where(fs => fs.UserId == user.Id)
                .Select(fs => new FavoriteServerStatusResponse
                {
                    Id = fs.Id,
                    ServerGuid = fs.ServerGuid,
                    ServerName = fs.Server.Name,
                    CurrentPlayers = context.PlayerSessions
                        .Count(ps => ps.ServerGuid == fs.ServerGuid && ps.IsActive && ps.LastSeenTime >= activeThreshold),
                    MaxPlayers = fs.Server.MaxPlayers,
                    CurrentMap = fs.Server.MapName,
                    JoinLink = fs.Server.JoinLink
                })
                .ToListAsync();

            return Ok(new DashboardResponse
            {
                OnlineBuddies = onlineBuddies,
                OfflineBuddies = offlineBuddies,
                FavoriteServers = favoriteServers
            });
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error retrieving dashboard data");
            return StatusCode(500, new { message = "Error retrieving dashboard data" });
        }
    }

    private async Task<User> CreateOrUpdateUserAsync(string email, string name, string? signUpVia)
    {
        _ = name;
        var user = await context.Users.FirstOrDefaultAsync(u => u.Email == email);
        var now = DateTime.UtcNow;

        if (user == null)
        {
            user = new User
            {
                Email = email,
                SignedUpVia = SignUpSites.From(signUpVia),
                CreatedAt = now,
                LastLoggedIn = now,
                IsActive = true
            };
            context.Users.Add(user);
            await WithWriteTimeoutAsync(LoginTokenWriteTimeoutSeconds, () => context.SaveChangesAsync());
            // Log the id, never the address — see DiscordAuthService.
            logger.LogInformation("Created new user {UserId}", user.Id);
            return user;
        }

        user.LastLoggedIn = now;
        user.IsActive = true;
        logger.LogDebug("Updating last login for user {UserId}", user.Id);

        await TrySaveLastLoginAsync(user.Id);
        return user;
    }

    private async Task<IActionResult> CompleteLoginAsync(User user, string clientEmail, string name)
    {
        var (accessToken, expiresAt) = tokenService.CreateAccessToken(user);
        var started = Stopwatch.GetTimestamp();
        try
        {
            var (rawRefresh, rtEntity) = await WithWriteTimeoutAsync(
                LoginTokenWriteTimeoutSeconds,
                () => refreshTokenService.CreateAsync(
                    user, GetClientIpAddress(), Request.Headers.UserAgent.ToString()));
            refreshTokenService.SetCookie(Response, rawRefresh, rtEntity.ExpiresAt);
            return Ok(new LoginResponse
            {
                User = new UserDto { Id = user.Id, Email = clientEmail, Name = name },
                AccessToken = accessToken,
                ExpiresAt = expiresAt
            });
        }
        catch (Exception ex) when (SqliteBusy.IsBusy(ex))
        {
            var elapsedMs = (int)Stopwatch.GetElapsedTime(started).TotalMilliseconds;
            logger.LogWarning("Login token write locked after {ElapsedMs}ms", elapsedMs);
            return BusyLogin();
        }
    }

    private async Task TrySaveLastLoginAsync(int userId)
    {
        var started = Stopwatch.GetTimestamp();
        try
        {
            await WithWriteTimeoutAsync(LastLoginWriteTimeoutSeconds, () => context.SaveChangesAsync());
        }
        catch (Exception ex) when (SqliteBusy.IsBusy(ex))
        {
            var elapsedMs = (int)Stopwatch.GetElapsedTime(started).TotalMilliseconds;
            logger.LogWarning(
                "Skipping last-login write for user {UserId} after {ElapsedMs}ms; database is locked",
                userId, elapsedMs);
            foreach (var entry in context.ChangeTracker.Entries<User>())
            {
                if (entry.State == EntityState.Modified)
                    entry.State = EntityState.Unchanged;
            }
        }
    }

    private async Task<T> WithWriteTimeoutAsync<T>(int timeoutSeconds, Func<Task<T>> write)
    {
        var relational = context.Database.IsRelational();
        int? previous = null;
        if (relational)
        {
            previous = context.Database.GetCommandTimeout();
            context.Database.SetCommandTimeout(timeoutSeconds);
        }
        try
        {
            return await write();
        }
        finally
        {
            if (relational)
                context.Database.SetCommandTimeout(previous);
        }
    }

    private IActionResult BusyLogin() =>
        StatusCode(StatusCodes.Status503ServiceUnavailable,
            new { message = "The stats database is busy updating; try again in a minute" });

    private string GetClientIpAddress()
    {
        var forwardedFor = Request.Headers["X-Forwarded-For"].FirstOrDefault();
        if (!string.IsNullOrEmpty(forwardedFor))
        {
            return forwardedFor.Split(',')[0].Trim();
        }

        var realIp = Request.Headers["X-Real-IP"].FirstOrDefault();
        if (!string.IsNullOrEmpty(realIp))
        {
            return realIp;
        }

        return Request.HttpContext.Connection.RemoteIpAddress?.ToString() ?? "unknown";
    }

    private async Task<PlayerInfoResponse> EnrichPlayerInfoAsync(Player player)
    {
        var now = DateTime.UtcNow;
        var activeThreshold = now.AddMinutes(-5);

        var activeSession = await context.PlayerSessions
            .Include(ps => ps.Server)
            .Where(ps => ps.PlayerName == player.Name &&
                         ps.IsActive &&
                         ps.LastSeenTime >= activeThreshold)
            .OrderByDescending(ps => ps.LastSeenTime)
            .FirstOrDefaultAsync();

        var isOnline = activeSession != null;
        var currentServer = isOnline ? activeSession!.Server.Name : null;

        return new PlayerInfoResponse
        {
            Name = player.Name,
            FirstSeen = player.FirstSeen,
            LastSeen = player.LastSeen,
            TotalPlayTimeMinutes = player.TotalPlayTimeMinutes,
            AiBot = player.AiBot,
            IsOnline = isOnline,
            LastSeenIso = player.LastSeen.ToString("O"),
            CurrentServer = currentServer,
            CurrentMap = isOnline ? activeSession!.MapName : null,
            CurrentSessionScore = isOnline ? activeSession!.TotalScore : null,
            CurrentSessionKills = isOnline ? activeSession!.TotalKills : null,
            CurrentSessionDeaths = isOnline ? activeSession!.TotalDeaths : null
        };
    }

    private async Task<UserFavoriteServerResponse> EnrichFavoriteServerInfoAsync(UserFavoriteServer favoriteServer)
    {
        var now = DateTime.UtcNow;
        var activeThreshold = now.AddMinutes(-5);

        var activeSessions = await context.PlayerSessions
            .Include(ps => ps.Player)
            .Where(ps => ps.ServerGuid == favoriteServer.ServerGuid &&
                         ps.IsActive &&
!ps.Player.AiBot &&
                         ps.LastSeenTime >= activeThreshold)
            .OrderByDescending(ps => ps.LastSeenTime)
            .ToListAsync();

        var activeSessionsCount = activeSessions.Count;

        return new UserFavoriteServerResponse
        {
            Id = favoriteServer.Id,
            ServerGuid = favoriteServer.ServerGuid,
            ServerName = favoriteServer.Server.Name,
            CreatedAt = favoriteServer.CreatedAt,
            ActiveSessions = activeSessionsCount,
            CurrentMap = favoriteServer.Server.MapName,
            MaxPlayers = favoriteServer.Server.MaxPlayers,
            JoinLink = favoriteServer.Server.JoinLink
        };
    }
}
