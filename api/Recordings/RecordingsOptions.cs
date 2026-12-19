namespace api.Recordings;

/// <summary>
/// Where shared recordings live and how much of the disk they may take (features/replay-feed).
/// Bound from the <c>Recordings</c> section, so <c>Recordings__Path</c> in the environment.
/// </summary>
public record RecordingsOptions
{
    public const string Section = "Recordings";

    private const long MiB = 1024L * 1024;
    private const long GiB = 1024 * MiB;

    /// <summary>The directory the files go in. Production: the data disk's recordings directory, mounted
    /// at <c>/mnt/recordings</c>. Empty means a <c>bfstats-recordings</c> folder in the temp dir.</summary>
    public string Path { get; init; } = "";

    /// <summary>Hard write ceiling for BF1942 recordings and Shorts, allowing a nightly batch
    /// to upload before retention brings usage back down.</summary>
    public long QuotaBytes { get; init; } = 25 * GiB;

    private const long DefaultRetentionTargetBytes = 20 * GiB;
    private long retentionTargetBytes = DefaultRetentionTargetBytes;

    /// <summary>Combined BF1942 recordings and Shorts usage that nightly retention aims to keep.
    /// A nonpositive value uses the default; the target cannot exceed the write ceiling.</summary>
    public long RetentionTargetBytes
    {
        get => Math.Min(retentionTargetBytes > 0 ? retentionTargetBytes : DefaultRetentionTargetBytes, QuotaBytes);
        init => retentionTargetBytes = value;
    }

    /// <summary>One recording as stored (gzipped). Cloudflare refuses a request body over
    /// 100 MB, which caps what a browser can send in any case.</summary>
    public long MaxRecordingBytes { get; init; } = 95 * MiB;

    /// <summary>One recording unpacked. Every byte of it is read, hashed, parsed and gzipped
    /// again on upload, 11 to 19 ms of CPU a megabyte (measured), so this is also what one
    /// upload can cost. Real recordings run 0.75 to 1.6 MB a minute: this is over five hours
    /// of play, past what a browser could replay, and most reach
    /// <see cref="MaxRecordingBytes"/> gzipped first.</summary>
    public long MaxRecordingRawBytes { get; init; } = 512 * MiB;

    public long MaxServerLogBytes { get; init; } = 20 * MiB;

    public long MaxServerLogRawBytes { get; init; } = 256 * MiB;

    /// <summary>The volume keeps at least this much free, and at least
    /// <see cref="MinFreeFraction"/> of itself, for the databases and other files on the shared data disk.</summary>
    public long MinFreeBytes { get; init; } = 8 * GiB;

    public double MinFreeFraction { get; init; } = 0.15;

    /// <summary>
    /// Where Battlefield Vietnam recordings go (features/bfv-through-bfstats): a folder on bfv's
    /// own disk, so its usage is bfv's, beside the folder its site serves and out of reach of
    /// every bfv pod. Empty means bfstats takes no BFV recordings: an upload of one is refused
    /// and nothing else changes. Bound as <c>Recordings__BfvPath</c>.
    /// </summary>
    public string BfvPath { get; init; } = "";

    /// <summary>Every BFV recording together may take no more than this of bfv's disk.</summary>
    public long BfvQuotaBytes { get; init; } = 10 * GiB;

    /// <summary>bfv's disk keeps at least this much free, and at least
    /// <see cref="BfvMinFreeFraction"/> of itself, for the site's own files.</summary>
    public long BfvMinFreeBytes { get; init; } = 2 * GiB;

    public double BfvMinFreeFraction { get; init; } = 0.10;

    /// <summary>The play site, where a recording's replay and cover are: where its short link's
    /// page sends the browser, and the cover its preview tags name.</summary>
    public string PlayOrigin { get; init; } = "https://play.bfstats.io";

    /// <summary>bfv.bfstats.io, where a Battlefield Vietnam Short's share link opens its player
    /// (features/bfv-through-bfstats).</summary>
    public string BfvOrigin { get; init; } = "https://bfv.bfstats.io";

    /// <summary>The short links' own host: a recording's is <c>&lt;this&gt;/&lt;slug&gt;</c>.</summary>
    public string ShortLinkOrigin { get; init; } = "https://replay.bfstats.io";

    /// <summary>A viewer's watching counts once in this many hours.</summary>
    public double ViewWindowHours { get; init; } = 6;

    // Rounds (features/replay-feed, "Rounds"): how two recordings are found to be one round.
    // Measured on real rounds and a real round split by side; the README has the numbers.

    /// <summary>A key either recording has more copies of than this proposes no offset.</summary>
    public int RoundRareKey { get; init; } = 4;

    /// <summary>The offset the most keys agree on within this many seconds is taken.</summary>
    public double RoundWindowSeconds { get; init; } = 1.0;

    /// <summary>Two copies of a key pair when this close once the offset is applied: a
    /// player's own chat line is on his screen up to 0.6 s before anyone else's.</summary>
    public double RoundPairSeconds { get; init; } = 1.0;

    /// <summary>Fewer keys of every kind paired than this, and two recordings are not one round.</summary>
    public int RoundMinMatches { get; init; } = 8;

    /// <summary>Fewer kills, joins, leaves and chat lines paired than this, and they are not.</summary>
    public int RoundMinPlayerKeys { get; init; } = 3;

    /// <summary>The paired player keys must be at least this share of the fewer player keys
    /// either recording has over the stretch both cover.</summary>
    public double RoundMinPlayerShare { get; init; } = 0.5;

    /// <summary>Recordings whose headers' local starts are further apart than this, plus the
    /// longer one's length, are not compared: each header is its own PC's clock with no zone,
    /// and the world's zones span 26 hours.</summary>
    public double RoundCandidateHours { get; init; } = 26;

    /// <summary>The settings a recording's rounds were last worked out under: a change to any
    /// of them compares every recording again.</summary>
    public string RoundSettings =>
        FormattableString.Invariant(
            $"v{RoundDetectionVersion};{RoundRareKey};{RoundWindowSeconds};{RoundPairSeconds};{RoundMinMatches};{RoundMinPlayerKeys};{RoundMinPlayerShare};{RoundCandidateHours}");

    /// <summary>Raised when the way recordings are compared changes.</summary>
    public const int RoundDetectionVersion = 1;
}
