using System.Security.Claims;
using api.Auth;
using api.Auth.Models;
using api.Caching;
using api.GameProfiles;
using api.PlayerTracking;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Abstractions;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Mvc.ModelBinding;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using NSubstitute;

namespace api.tests.GameProfiles;

internal static class GameLinkedNamesTestHarness
{
    public static async Task<IActionResult> LinkAsync(PlayerTrackerDbContext db, string? name,
        string scopes = "profile:read profile:write", int userId = 1)
    {
        var http = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity([
            new(ClaimTypes.NameIdentifier, userId.ToString()), new("game_token", Guid.NewGuid().ToString()),
            .. scopes.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(s => new Claim("scope", s))], "GameToken")) };
        var controller = new AuthController(db, Substitute.For<IDiscordAuthService>(), NullLogger<AuthController>.Instance,
            Substitute.For<ITokenService>(), Substitute.For<IRefreshTokenService>(), Substitute.For<IAccountService>(),
            Substitute.For<IPasswordHashService>(), Substitute.For<IEmailHashService>(), Substitute.For<IPasswordResetService>(),
            Substitute.For<ICacheService>(), Substitute.For<IConfiguration>())
        { ControllerContext = new ControllerContext { HttpContext = http } };
        var request = new AddPlayerNameRequest { PlayerName = name! };
        var action = new ActionContext(http, new Microsoft.AspNetCore.Routing.RouteData(), new ActionDescriptor(), new ModelStateDictionary());
        var filters = new List<IFilterMetadata>();
        var context = new ActionExecutingContext(action, filters, new Dictionary<string, object?> { ["request"] = request }, controller);
        IActionResult? result = null;
        await new GameLinkedNamesAccessFilter(db, true).OnActionExecutionAsync(context, async () =>
        {
            result = await controller.AddPlayerName(request);
            return new ActionExecutedContext(action, filters, controller) { Result = result };
        });
        return context.Result ?? result ?? throw new InvalidOperationException("Alias action produced no result");
    }
}
