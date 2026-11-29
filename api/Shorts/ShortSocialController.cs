using System.Security.Claims;
using api.Authorization;
using api.Recordings;
using api.Shorts.Models;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Cors;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace api.Shorts;

/// <summary>
/// Reactions and comments on a Short (features/replay-shorts, "Reactions and comments"), as a
/// recording's comments have them: reading is public and open to any origin; reacting needs a
/// sign-in, commenting a linked in-game name to post as. They share the recordings' rate limits.
/// </summary>
[ApiController]
[Route("stats/shorts/{slug:length(10)}")]
public class ShortSocialController(IShortSocialService social) : ControllerBase
{
    [HttpGet("reactions")]
    [EnableCors(RecordingsController.PublicReadCors)]
    public async Task<ActionResult<IReadOnlyList<ShortReactionDto>>> Reactions(string slug, CancellationToken ct) =>
        await social.ReactionsAsync(slug, Actor(), ct) is { } reactions ? Ok(reactions) : NotFound();

    /// <summary>Gives the Short a reaction; answers its reactions. Any signed-in account may react.</summary>
    [HttpPut("reactions/{kind}")]
    [Authorize]
    [EnableRateLimiting(RecordingsController.ReactionLimit)]
    public Task<ActionResult<IReadOnlyList<ShortReactionDto>>> React(string slug, string kind, CancellationToken ct) =>
        SetReaction(slug, kind, true, ct);

    /// <summary>Takes a reaction back; answers the Short's reactions.</summary>
    [HttpDelete("reactions/{kind}")]
    [Authorize]
    [EnableRateLimiting(RecordingsController.ReactionLimit)]
    public Task<ActionResult<IReadOnlyList<ShortReactionDto>>> Unreact(string slug, string kind, CancellationToken ct) =>
        SetReaction(slug, kind, false, ct);

    [HttpGet("comments")]
    [EnableCors(RecordingsController.PublicReadCors)]
    public async Task<ActionResult<PagedShortCommentsDto>> Comments(
        string slug, [FromQuery] int page = 1, [FromQuery] int pageSize = ShortSocialService.DefaultCommentPageSize,
        CancellationToken ct = default) =>
        await social.CommentsAsync(slug, page, pageSize, Actor(), ct) is { } comments ? Ok(comments) : NotFound();

    [HttpPost("comments")]
    [Authorize]
    [EnableRateLimiting(RecordingsController.CommentLimit)]
    public async Task<ActionResult<ShortCommentDto>> AddComment(
        string slug, [FromBody] CreateShortCommentRequest request, CancellationToken ct)
    {
        if (Actor() is not { } actor) return Unauthorized();
        try
        {
            if (await social.AddCommentAsync(slug, actor, request, ct) is not { } comment) return NotFound();
            ReplayUsage.Record(HttpContext, ReplayUsage.ShortComment, slug.ToLowerInvariant());
            return CreatedAtAction(nameof(Comments), new { slug }, comment);
        }
        catch (RecordingRejectedException ex)
        {
            return StatusCode(ex.StatusCode, new { message = ex.Message });
        }
    }

    [HttpDelete("comments/{commentId:int}")]
    [Authorize]
    public async Task<IActionResult> DeleteComment(string slug, int commentId, CancellationToken ct)
    {
        if (Actor() is not { } actor) return Unauthorized();
        try
        {
            return await social.DeleteCommentAsync(slug, commentId, actor, ct) ? NoContent() : NotFound();
        }
        catch (RecordingRejectedException ex)
        {
            return StatusCode(ex.StatusCode, new { message = ex.Message });
        }
    }

    private async Task<ActionResult<IReadOnlyList<ShortReactionDto>>> SetReaction(string slug, string kind, bool on, CancellationToken ct)
    {
        if (Actor() is not { } actor) return Unauthorized();
        try
        {
            if (await social.ReactAsync(slug, kind, on, actor, ct) is not { } reactions) return NotFound();
            // Giving one is use; taking one back is not.
            if (on) ReplayUsage.Record(HttpContext, ReplayUsage.ShortReaction, slug.ToLowerInvariant(), kind.Length <= 20 ? kind.ToLowerInvariant() : "other");
            return Ok(reactions);
        }
        catch (RecordingRejectedException ex)
        {
            return StatusCode(ex.StatusCode, new { message = ex.Message });
        }
    }

    private RecordingActor? Actor()
    {
        if (User.Identity?.IsAuthenticated != true) return null;
        var id = User.FindFirstValue(ClaimTypes.NameIdentifier) ?? User.FindFirstValue("sub");
        if (!int.TryParse(id, out var userId)) return null;
        return new RecordingActor(userId, User.IsInRole(AppRoles.Admin) || AppRoles.HasAdminEmail(User));
    }
}
