namespace api.GameProfiles.Models;

public sealed record GameProfilePage<T>(IReadOnlyList<T> Items, int Page, int PageSize, bool HasMore);
