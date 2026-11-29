namespace api.Shorts.Models;

/// <summary>A comment on a Short, posted as one of the author's linked player names.</summary>
public sealed record CreateShortCommentRequest(string Content, string AuthorName);
