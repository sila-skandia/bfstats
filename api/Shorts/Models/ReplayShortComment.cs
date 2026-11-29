using api.PlayerTracking;
using NodaTime;

namespace api.Shorts.Models;

/// <summary>
/// A comment on a Short (features/replay-shorts, "Reactions and comments"), posted as one of
/// the author's linked player names, as a recording's comments are. Plain text.
/// </summary>
public class ReplayShortComment
{
    public int Id { get; set; }
    public int ShortId { get; set; }
    public int AuthorUserId { get; set; }

    /// <summary>The linked player name the author posted as.</summary>
    public string AuthorName { get; set; } = "";

    public string Content { get; set; } = "";
    public Instant CreatedAt { get; set; }

    public ReplayShort Short { get; set; } = null!;
    public User Author { get; set; } = null!;
}
