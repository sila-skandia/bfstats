using NodaTime;

namespace api.Recordings.Models;

/// <summary>A recording as the feed lists it. <see cref="RecordingUrl"/> is relative to the
/// API's host: <c>/stats/recordings/&lt;slug&gt;.ndjson</c>. <see cref="UploaderPlayer"/> is the
/// uploader as bfstats.io has a player page for them, or null when it has none.
/// <see cref="Round"/> is every recording of its round in the feed, itself among them, in the
/// order they began in the round; null while it is the only one. On a feed card that is a
/// round, this recording is the round's lead and <see cref="RoundCard"/> says what the card
/// shows of the whole round; the recording's own fields stay its own. <see cref="CanManage"/>
/// says the viewer may rename or delete it (its uploader, or an admin). <see cref="StatsRoundId"/>
/// is the bfstats.io round it was recorded in, for a link to the round's report, or null
/// (features/recording-stats-round). <see cref="Source"/> is which recorder wrote it:
/// <c>server</c> (the whole battlefield) or <c>client</c> (one player's view), or null while
/// its header has not been read (features/recording-source).
/// <see cref="Engine"/> is <c>unreal</c> for Unreal recordings and null otherwise.</summary>
public record RecordingSummaryDto(
    string Slug,
    string Title,
    string UploaderName,
    string Level,
    string Mod,
    string GameMode,
    string ServerName,
    string RecordedLocal,
    double DurationSeconds,
    int PlayerCount,
    int ViewCount,
    int CommentCount,
    Instant CreatedAt,
    string RecordingUrl,
    string? ServerLogUrl,
    string? ThumbnailUrl,
    string? UploaderPlayer,
    IReadOnlyList<RecordingRoundMemberDto>? Round = null,
    RecordingRoundCardDto? RoundCard = null,
    bool CanManage = false,
    string? StatsRoundId = null,
    string? Source = null,
    string Description = "",
    string Visibility = "public",
    string Game = RecordingGames.Bf1942,
    string? Engine = null);
