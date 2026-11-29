namespace api.Shorts.Models;

/// <summary>How many accounts gave a Short this <paramref name="Kind"/> of reaction, and whether
/// the viewer is one of them.</summary>
public sealed record ShortReactionDto(string Kind, int Count, bool Mine);
