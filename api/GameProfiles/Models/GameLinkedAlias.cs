using NodaTime;

namespace api.GameProfiles.Models;

public sealed record GameLinkedAlias(string PlayerName, string DisplayName, Instant LinkedAt);
