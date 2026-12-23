using NodaTime;

namespace api.Recordings.Models;

/// <summary>One recording's page: the feed's card and what else the file says, and whether
/// the viewer may rename or remove it (its uploader, or an admin). <see cref="UploaderPlayer"/>
/// is the uploader as bfstats.io has a player page for them, or null when it has none.
/// <see cref="Round"/> is every recording of its round in the feed, itself among them, in the
/// order they began in the round, or null while it is the only one; <see cref="CanEditRound"/>
/// says the viewer (an admin) may put it in another's round or take it out of its own, and
/// <see cref="RoundWeak"/> that the round holds together only through an admin's link its
/// recordings do not bear out. <see cref="StatsRoundId"/> is the bfstats.io round it was
/// recorded in, or null (features/recording-stats-round). <see cref="Source"/> is
/// <c>server</c> or <c>client</c>, or null while unread (features/recording-source).
/// <see cref="Engine"/> is <c>unreal</c> for Unreal recordings and null otherwise.</summary>
public record RecordingDetailDto(
    string Slug,
    string Title,
    string UploaderName,
    string Level,
    string Mod,
    string GameMode,
    string ServerName,
    string RecordedLocal,
    string RecordedBy,
    double DurationSeconds,
    IReadOnlyList<string> Players,
    int FormatVersion,
    long RecordingBytes,
    long RecordingRawBytes,
    int ViewCount,
    int CommentCount,
    Instant CreatedAt,
    string RecordingUrl,
    string? ServerLogUrl,
    string? ThumbnailUrl,
    bool CanManage,
    string? UploaderPlayer,
    IReadOnlyList<RecordingRoundMemberDto>? Round = null,
    bool CanEditRound = false,
    bool RoundWeak = false,
    string? StatsRoundId = null,
    string? Source = null,
    string Description = "",
    string Visibility = "public",
    string Game = RecordingGames.Bf1942,
    string? Engine = null,
    RecordingCombatStatsDto? CombatStats = null);
