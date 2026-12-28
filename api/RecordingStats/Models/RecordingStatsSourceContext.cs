using NodaTime;
using NodaTime.Text;

namespace api.RecordingStats.Models;

/// <summary>Observation interval, never a claim that the client captured the actual round boundaries.</summary>
public sealed record RecordingStatsSourceContext(
    string Mode, string StartLocal, Instant? ObservedStartUtc, Instant? ObservedEndUtc,
    string TimestampProvenance, string BoundaryProvenance)
{
    internal static RecordingStatsSourceContext From(ParsedRecordingStats parsed)
    {
        var utc = InstantPattern.ExtendedIso.Parse(parsed.StartUtc ?? "");
        Instant? start = utc.Success ? utc.Value : null;
        var elapsed = double.IsFinite(parsed.DurationSeconds) && parsed.DurationSeconds is >= 0 and <= 86400
            ? Duration.FromSeconds(parsed.DurationSeconds) : (Duration?)null;
        Instant? end = start is { } at && elapsed is { } duration && at <= Instant.MaxValue - duration
            ? at + duration : null;
        return new(parsed.Mode, parsed.StartLocal, start, end,
            start is null ? "unknown-timezone" : "client-header-startUtc-unverified",
            "recording-observation-interval-not-round-boundaries");
    }
}
