using api.Recordings;
using api.Shorts.Models;

namespace api.Shorts;

/// <summary>
/// What people say about a Short (features/replay-shorts, "Reactions and comments"): reactions
/// to the clip, of the kinds a recording's comments take, and plain-text comments. Each answers
/// null for a Short that is not there (or was pruned).
/// </summary>
public interface IShortSocialService
{
    /// <summary>The Short's reactions in <see cref="RecordingReactions.Kinds"/> order, only the
    /// kinds it has; the viewer's own are marked.</summary>
    Task<IReadOnlyList<ShortReactionDto>?> ReactionsAsync(string slug, RecordingActor? actor, CancellationToken ct);

    /// <summary>Gives (<paramref name="give"/>) or takes back a reaction; answers the Short's
    /// reactions after it.</summary>
    Task<IReadOnlyList<ShortReactionDto>?> ReactAsync(string slug, string kind, bool give, RecordingActor actor, CancellationToken ct);

    /// <summary>A page of the Short's comments, newest first.</summary>
    Task<PagedShortCommentsDto?> CommentsAsync(string slug, int page, int pageSize, RecordingActor? actor, CancellationToken ct);

    /// <summary>Posts a comment as one of the author's linked player names.</summary>
    Task<ShortCommentDto?> AddCommentAsync(string slug, RecordingActor actor, CreateShortCommentRequest request, CancellationToken ct);

    /// <summary>Removes a comment: its author's, the sharing creator's or an admin's to remove.
    /// False when there is no such comment on the Short.</summary>
    Task<bool> DeleteCommentAsync(string slug, int commentId, RecordingActor actor, CancellationToken ct);
}
