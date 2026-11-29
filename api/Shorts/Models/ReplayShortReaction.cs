using api.PlayerTracking;
using NodaTime;

namespace api.Shorts.Models;

/// <summary>
/// One account's reaction to a Short (features/replay-shorts, "Reactions and comments"): one of
/// <see cref="api.Recordings.RecordingReactions.Kinds"/>, the kinds a recording's comments take.
/// An account has each kind on a Short once, and may have several kinds on it.
/// </summary>
public class ReplayShortReaction
{
    public int ShortId { get; set; }
    public int UserId { get; set; }

    /// <summary>One of <see cref="api.Recordings.RecordingReactions.Kinds"/>.</summary>
    public string Kind { get; set; } = "";

    public Instant CreatedAt { get; set; }

    public ReplayShort Short { get; set; } = null!;
    public User User { get; set; } = null!;
}
