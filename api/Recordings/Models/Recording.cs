using api.PlayerTracking;
using NodaTime;

namespace api.Recordings.Models;

/// <summary>
/// A bf42plus round recording someone shared to the REPLAY feed (features/replay-feed).
/// The file itself is <c>&lt;Slug&gt;.ndjson.gz</c> in the recordings directory, with its
/// server log beside it as <c>&lt;Slug&gt;.xml.gz</c> when one came with it.
/// </summary>
public class Recording
{
    public int Id { get; set; }

    /// <summary>The public id: in its links and its file names. Ten characters, lower case.</summary>
    public string Slug { get; set; } = "";

    public string Title { get; set; } = "";

    /// <summary>What the uploader says of it, newlines kept; '' for nothing said.</summary>
    public string Description { get; set; } = "";

    /// <summary>Listed for everyone, or found only by its link (<see cref="RecordingVisibility"/>).</summary>
    public RecordingVisibility Visibility { get; set; }

    public int UploaderUserId { get; set; }

    /// <summary>The linked player name the uploader shared it as.</summary>
    public string UploaderName { get; set; } = "";

    /// <summary>The level's folder, lower case (<c>midway</c>): the recording's SetLevel, or the
    /// level the uploader's browser recognised by its flags for a file begun mid-round.</summary>
    public string Level { get; set; } = "";

    /// <summary>The viewer's mod id, lower case (<c>bf1942</c>, <c>xpack1</c>).</summary>
    public string Mod { get; set; } = "";

    /// <summary>The game type, from the mode file (<c>conquest.con</c> is <c>conquest</c>).</summary>
    public string GameMode { get; set; } = "";

    public string ServerName { get; set; } = "";

    /// <summary>The in-game name of the player whose client recorded the round.</summary>
    public string RecordedBy { get; set; } = "";

    /// <summary>The header's <c>start</c>: the recording PC's own clock, which names no zone
    /// (<c>2026-09-27T20:34:59</c>), kept as written.</summary>
    public string RecordedLocal { get; set; } = "";

    public double DurationSeconds { get; set; }

    /// <summary>Players seen in the round, bots included.</summary>
    public int PlayerCount { get; set; }

    /// <summary>JSON array of the round's player names, for the detail page.</summary>
    public string PlayersJson { get; set; } = "[]";

    /// <summary>Recorded weapon kills as JSON. A null column is pending inspection.
    /// A JSON null means the file was read and no supported tally is available.</summary>
    public string? CombatStatsJson { get; set; }

    /// <summary>The recorder's format version, the header's <c>v</c>.</summary>
    public int FormatVersion { get; set; }

    /// <summary>Which recorder wrote it, from the header's <c>plus</c>: the server's, which
    /// covers the whole battlefield, or a player's client (features/recording-source).</summary>
    public RecordingSource Source { get; set; }

    /// <summary>The client's engine from the recording header. Null means the file check
    /// has yet to read it, and an empty string means no recognized engine was named.</summary>
    public string? Engine { get; set; }

    /// <summary>The game it is of, from the header (<see cref="api.Recordings.RecordingGames"/>):
    /// what keeps a Battlefield Vietnam recording on bfv.bfstats.io and a BF1942 one on
    /// replay.bfstats.io, and which folder its files are in.</summary>
    public string Game { get; set; } = api.Recordings.RecordingGames.Bf1942;

    /// <summary>Bytes on disk: the gzipped recording.</summary>
    public long RecordingBytes { get; set; }

    /// <summary>The recording's size before compression.</summary>
    public long RecordingRawBytes { get; set; }

    /// <summary>Bytes on disk of the gzipped server log, 0 without one.</summary>
    public long ServerLogBytes { get; set; }

    /// <summary>Bytes on disk of the cover, a JPEG frame of the replay; 0 without one (the
    /// feed draws the level's loading screen instead).</summary>
    public long ThumbnailBytes { get; set; }

    /// <summary>SHA-256 of the uncompressed recording, hex: the same round shared twice is one entry.</summary>
    public string ContentHash { get; set; } = "";

    public int ViewCount { get; set; }

    public int CommentCount { get; set; }

    /// <summary>The API last found the file missing. The recording leaves the feed
    /// until the file returns or is shared again.</summary>
    public bool FileMissing { get; set; }

    public Instant CreatedAt { get; set; }

    public Instant UpdatedAt { get; set; }

    /// <summary>The round it is one recording of, with the others found to be (features/replay-feed,
    /// "Rounds"): the lowest id among them. Null while it is the only one.</summary>
    public int? RoundId { get; set; }

    /// <summary>The bfstats.io round it was recorded in (<c>Rounds.RoundId</c>), as
    /// <see cref="api.Recordings.StatsRoundMatcher"/> found it by server, level, time and players
    /// (features/recording-stats-round). Null while no round matches, or more than one would.</summary>
    public string? StatsRoundId { get; set; }

    /// <summary>The recording PC's offset from UTC in minutes, as the match worked it out:
    /// <see cref="RecordedLocal"/> less this is when the recording began, in UTC. Null when no
    /// one zone fits the round.</summary>
    public int? StatsRoundZoneMinutes { get; set; }

    /// <summary>How many of the recording's players bfstats.io saw in <see cref="StatsRoundId"/>:
    /// the match's evidence.</summary>
    public int? StatsRoundMatchedPlayers { get; set; }

    /// <summary>The <see cref="api.Recordings.StatsRoundMatcher.Version"/> that last looked for its
    /// round; 0 while none has. A new version looks again at every recording.</summary>
    public int StatsRoundCheckVersion { get; set; }

    /// <summary>When its round was last looked for; an unmatched recording is looked at again
    /// for a while after it is shared, in case the round's stats came in late.</summary>
    public Instant? StatsRoundCheckedAt { get; set; }

    public User Uploader { get; set; } = null!;

    /// <summary>The round's players, one row each (<see cref="RecordingPlayer"/>).</summary>
    public List<RecordingPlayer> Players { get; set; } = [];
}
