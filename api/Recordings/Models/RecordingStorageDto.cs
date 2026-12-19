using System.Text.Json.Serialization;

namespace api.Recordings.Models;

/// <summary>How much of the shared space the recordings take.</summary>
public record RecordingStorageDto(long UsedBytes, long QuotaBytes,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? TargetBytes = null);
