using NodaTime;

namespace api.Shorts.Models;

/// <summary>A comment on a Short, and whether the viewer may remove it (its author, the
/// creator who shared the Short, or an admin).</summary>
public sealed record ShortCommentDto(int Id, string AuthorName, string Content, Instant CreatedAt, bool CanDelete);
