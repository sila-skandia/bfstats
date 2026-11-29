using api.PlayerTracking;
using api.Recordings;
using api.Shorts.Models;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using NodaTime;

namespace api.Shorts;

/// <inheritdoc />
public sealed class ShortSocialService(PlayerTrackerDbContext db, IClock clock) : IShortSocialService
{
    public const int DefaultCommentPageSize = 20;
    public const int MaxCommentPageSize = 50;

    private const int SqliteConstraint = 19;

    public async Task<IReadOnlyList<ShortReactionDto>?> ReactionsAsync(string slug, RecordingActor? actor, CancellationToken ct) =>
        await LiveAsync(slug, ct) is { } live ? await ReactionsOfAsync(live.Id, actor, ct) : null;

    public async Task<IReadOnlyList<ShortReactionDto>?> ReactAsync(
        string slug, string kind, bool give, RecordingActor actor, CancellationToken ct)
    {
        var clean = RecordingReactions.Clean(kind)
            ?? throw new RecordingRejectedException($"That is not a reaction. Try one of: {string.Join(", ", RecordingReactions.Kinds)}.");
        if (await LiveAsync(slug, ct) is not { } live) return null;
        var mine = db.ReplayShortReactions.Where(r => r.ShortId == live.Id && r.UserId == actor.UserId && r.Kind == clean);
        if (!give)
        {
            await mine.ExecuteDeleteAsync(ct);
        }
        else if (!await mine.AnyAsync(ct))
        {
            var reaction = new ReplayShortReaction
            {
                ShortId = live.Id,
                UserId = actor.UserId,
                Kind = clean,
                CreatedAt = clock.GetCurrentInstant(),
            };
            db.ReplayShortReactions.Add(reaction);
            try
            {
                await db.SaveChangesAsync(ct);
            }
            catch (DbUpdateException ex) when (ex.InnerException is SqliteException { SqliteErrorCode: SqliteConstraint })
            {
                // The same reaction from a second tab between the read and the write, so it is
                // there; or the Short went meanwhile. Anything else is not swallowed.
                db.Entry(reaction).State = EntityState.Detached;
            }
        }
        return await ReactionsOfAsync(live.Id, actor, ct);
    }

    public async Task<PagedShortCommentsDto?> CommentsAsync(
        string slug, int page, int pageSize, RecordingActor? actor, CancellationToken ct)
    {
        if (await LiveAsync(slug, ct) is not { } live) return null;
        page = Math.Max(1, page);
        pageSize = pageSize is < 1 or > MaxCommentPageSize ? DefaultCommentPageSize : pageSize;
        var comments = db.ReplayShortComments.AsNoTracking().Where(c => c.ShortId == live.Id);
        var total = await comments.CountAsync(ct);
        var rows = await comments.OrderByDescending(c => c.Id).Skip((page - 1) * pageSize).Take(pageSize).ToListAsync(ct);
        var manages = Manages(actor, live.CreatorUserId);
        return new PagedShortCommentsDto(
            [.. rows.Select(c => Dto(c, manages || c.AuthorUserId == actor?.UserId))],
            total,
            page,
            pageSize,
            Math.Max(1, (int)Math.Ceiling(total / (double)pageSize)));
    }

    public async Task<ShortCommentDto?> AddCommentAsync(
        string slug, RecordingActor actor, CreateShortCommentRequest request, CancellationToken ct)
    {
        if (await LiveAsync(slug, ct) is not { } live) return null;
        var content = RecordingText.Comment(request.Content);
        if (content.Length == 0) throw new RecordingRejectedException("Write something first.");
        if (content.Length > RecordingText.MaxComment)
        {
            throw new RecordingRejectedException($"A comment runs to {RecordingText.MaxComment} characters at most.");
        }
        var author = await PostingNameAsync(actor, request.AuthorName, ct);
        var comment = new ReplayShortComment
        {
            ShortId = live.Id,
            AuthorUserId = actor.UserId,
            AuthorName = author,
            Content = content,
            CreatedAt = clock.GetCurrentInstant(),
        };
        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        db.ReplayShortComments.Add(comment);
        await db.SaveChangesAsync(ct);
        await db.ReplayShorts.Where(s => s.Id == live.Id)
            .ExecuteUpdateAsync(set => set.SetProperty(s => s.CommentCount, s => s.CommentCount + 1), ct);
        await transaction.CommitAsync(ct);
        return Dto(comment, canDelete: true);
    }

    public async Task<bool> DeleteCommentAsync(string slug, int commentId, RecordingActor actor, CancellationToken ct)
    {
        var comment = await db.ReplayShortComments
            .Include(c => c.Short)
            .FirstOrDefaultAsync(c => c.Id == commentId && c.Short.Slug == slug, ct);
        if (comment is null) return false;
        if (comment.AuthorUserId != actor.UserId && !Manages(actor, comment.Short.CreatorUserId))
        {
            throw new RecordingRejectedException("That comment is not yours to remove.", StatusCodes.Status403Forbidden);
        }
        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        db.ReplayShortComments.Remove(comment);
        await db.SaveChangesAsync(ct);
        await db.ReplayShorts.Where(s => s.Id == comment.ShortId && s.CommentCount > 0)
            .ExecuteUpdateAsync(set => set.SetProperty(s => s.CommentCount, s => s.CommentCount - 1), ct);
        await transaction.CommitAsync(ct);
        return true;
    }

    /// <summary>An admin, or the player who shared the Short from the studio: theirs to tidy.</summary>
    private static bool Manages(RecordingActor? actor, int? creatorUserId) =>
        actor is not null && (actor.IsAdmin || (creatorUserId is { } creator && creator == actor.UserId));

    private static ShortCommentDto Dto(ReplayShortComment c, bool canDelete) =>
        new(c.Id, c.AuthorName, c.Content, c.CreatedAt, canDelete);

    /// <summary>The Short by its slug while it is watchable: a pruned one takes nothing new.</summary>
    private async Task<(int Id, int? CreatorUserId)?> LiveAsync(string slug, CancellationToken ct)
    {
        if (RecordingStorage.CleanSlug(slug) is not { } clean) return null;
        var row = await db.ReplayShorts.AsNoTracking()
            .Where(s => s.Slug == clean && s.PrunedAt == null)
            .Select(s => new { s.Id, s.CreatorUserId })
            .FirstOrDefaultAsync(ct);
        return row is null ? null : (row.Id, row.CreatorUserId);
    }

    private async Task<IReadOnlyList<ShortReactionDto>> ReactionsOfAsync(int shortId, RecordingActor? actor, CancellationToken ct)
    {
        var reactions = db.ReplayShortReactions.AsNoTracking().Where(r => r.ShortId == shortId);
        var counts = await reactions
            .GroupBy(r => r.Kind)
            .Select(g => new { Kind = g.Key, Count = g.Count() })
            .ToListAsync(ct);
        HashSet<string> own = actor is null ? [] : [.. await reactions.Where(r => r.UserId == actor.UserId).Select(r => r.Kind).ToListAsync(ct)];
        return [.. counts
            .OrderBy(c => RecordingReactions.Order(c.Kind))
            .Select(c => new ShortReactionDto(c.Kind, c.Count, own.Contains(c.Kind)))];
    }

    /// <summary>The linked player name the author asked to post as, as it is linked.</summary>
    private async Task<string> PostingNameAsync(RecordingActor actor, string? name, CancellationToken ct)
    {
        var wanted = (name ?? "").Trim();
        if (wanted.Length == 0) throw new RecordingRejectedException("Choose which of your player names to post as.");
        var names = await db.UserPlayerNames.AsNoTracking()
            .Where(n => n.UserId == actor.UserId)
            .OrderBy(n => n.CreatedAt)
            .Select(n => n.PlayerName)
            .ToListAsync(ct);
        return names.FirstOrDefault(n => string.Equals(n, wanted, StringComparison.OrdinalIgnoreCase))
            ?? throw new RecordingRejectedException(
                $"{wanted} is not one of your linked player names.", StatusCodes.Status403Forbidden);
    }
}
