using System.Security.Claims;
using api.Auth;
using api.Auth.Models;
using api.GameSignIn;
using api.PlayerTracking;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;

namespace api.GameProfiles;

/// <summary>Native-token compatibility for the existing account alias actions only.</summary>
[AttributeUsage(AttributeTargets.Method)]
public sealed class GameLinkedNamesAccessAttribute : TypeFilterAttribute
{
    public bool Write { get; }

    public GameLinkedNamesAccessAttribute(bool write) : base(typeof(GameLinkedNamesAccessFilter))
    {
        Write = write;
        Arguments = [write];
    }
}

/// <summary>Applies native scopes and write admission without duplicating the alias actions.</summary>
public sealed class GameLinkedNamesAccessFilter(PlayerTrackerDbContext db, bool write) : IAsyncActionFilter, IAsyncResourceFilter
{
    public async Task OnResourceExecutionAsync(ResourceExecutingContext context, ResourceExecutionDelegate next)
    {
        context.HttpContext.Response.Headers.CacheControl = "no-store";
        if (write && context.HttpContext.User.Identities.Any(i => i.IsAuthenticated
                && i.AuthenticationType == GameTokenAuthenticationHandler.SchemeName))
        {
            if (context.HttpContext.Request.ContentLength > 8192)
            {
                context.Result = new StatusCodeResult(413);
                return;
            }
            // Set the server limit before model binding, including chunked requests.
            var size = context.HttpContext.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpMaxRequestBodySizeFeature>();
            if (size is { IsReadOnly: false }) size.MaxRequestBodySize = 8192;
        }
        await next();
    }

    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        context.HttpContext.Response.Headers.CacheControl = "no-store";
        var identity = context.HttpContext.User.Identities.SingleOrDefault(i => i.IsAuthenticated
            && i.AuthenticationType == GameTokenAuthenticationHandler.SchemeName);
        if (identity is null)
        {
            await next(); // Preserve the existing website bearer implementation.
            return;
        }
        if (!Guid.TryParse(identity.FindFirst(GameTokenAuthenticationHandler.TokenIdClaim)?.Value, out _)
            || !int.TryParse(identity.FindFirst(ClaimTypes.NameIdentifier)?.Value, out var userId))
        {
            context.Result = new UnauthorizedResult();
            return;
        }
        if (!identity.HasClaim(GameTokenAuthenticationHandler.ScopeClaim, GameSignInRules.ProfileScope)
            || (write && !identity.HasClaim(GameTokenAuthenticationHandler.ScopeClaim, GameSignInRules.ProfileWriteScope)))
        {
            context.Result = new ForbidResult(GameTokenAuthenticationHandler.SchemeName);
            return;
        }
        var ct = context.HttpContext.RequestAborted;
        if (!write)
        {
            if (!await ActiveAccountAsync(userId, ct)) context.Result = new UnauthorizedResult();
            else await next();
            return;
        }
        if (context.HttpContext.Request.ContentLength > 8192)
        {
            context.Result = new StatusCodeResult(413);
            return;
        }
        if (!context.ActionArguments.TryGetValue("request", out var body) || body is not AddPlayerNameRequest request
            || string.IsNullOrWhiteSpace(request.PlayerName) || request.PlayerName.Length > 128 || request.PlayerName.Any(char.IsControl))
        {
            context.Result = new BadRequestObjectResult(new { message = "playerName must be nonblank, at most 128 characters, without control characters" });
            return;
        }
        try
        {
            // Revalidate inside SQLite's non-deferred write transaction so erasure and
            // competing alias writes cannot invalidate admission before the existing action saves.
            await using var transaction = await db.Database.BeginTransactionAsync(ct);
            if (!await ActiveAccountAsync(userId, ct))
            {
                context.Result = new UnauthorizedResult();
                return;
            }
            if (await db.UserPlayerNames.CountAsync(n => n.UserId == userId, ct) >= 100
                && !await db.UserPlayerNames.AnyAsync(n => n.UserId == userId && n.PlayerName == request.PlayerName, ct))
            {
                context.Result = new ConflictObjectResult(new { message = "At most 100 linked aliases may be added through the game" });
                return;
            }
            var executed = await next();
            if (executed.Exception is null && executed.Result is ObjectResult { StatusCode: >= 200 and < 300 })
                await transaction.CommitAsync(ct);
        }
        catch (SqliteException ex) when (ex.SqliteErrorCode is 5 or 6)
        {
            context.Result = new ConflictObjectResult(new { message = "Aliases changed while saving; refresh and try again" });
        }
    }

    private async Task<bool> ActiveAccountAsync(int userId, CancellationToken ct)
    {
        var user = await db.Users.AsNoTracking().SingleOrDefaultAsync(u => u.Id == userId && u.IsActive, ct);
        return user is not null && !AccountService.IsTombstoned(user);
    }
}
