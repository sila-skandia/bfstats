using NodaTime;

namespace api.GameProfiles.Models;

public sealed record GameRecentRound(string RoundId, Instant StartTime, Instant? EndTime, bool IsActive,
    string ServerGuid, string ServerName, string ServerDisplayName, string MapName,
    string LeaderboardSource, bool IsFinal, bool RecordingAvailable, IReadOnlyList<GamePublishedRecording> Recordings);
