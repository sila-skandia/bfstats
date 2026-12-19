using System.Text.Json.Serialization;

namespace api.Shorts.Models;

/// <summary>What a retention run took down (or, on a dry run, would), and the chunked-upload
/// parts it swept.</summary>
public sealed record ShortPruneDto(bool DryRun, IReadOnlyList<PrunedShortDto> Pruned, int PartsSwept, string Scope,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] Bf1942RetentionDto? Bf1942);

/// <summary>Shared BF1942 storage usage before and after retention. A dry run projects the latter.</summary>
public sealed record Bf1942RetentionDto(long TargetBytes, long BeforeBytes, long AfterBytes);
