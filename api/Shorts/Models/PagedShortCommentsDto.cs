namespace api.Shorts.Models;

/// <summary>A page of a Short's comments, newest first.</summary>
public sealed record PagedShortCommentsDto(
    IReadOnlyList<ShortCommentDto> Items,
    int TotalCount,
    int Page,
    int PageSize,
    int TotalPages);
