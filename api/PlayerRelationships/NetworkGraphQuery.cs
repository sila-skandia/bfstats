namespace api.PlayerRelationships;

/// <summary>
/// Caps for the depth-2 player network-graph. Pairwise PLAYED_WITH seeks
/// among the inner ring restore ally cliques; friends-of-friends stay hop
/// edges so C(n,2) does not run over the outer ring.
/// </summary>
internal static class NetworkGraphQuery
{
    public const int FofPerAlly = 5;

    public static int AllyLimit(int maxNodes) => Math.Clamp(maxNodes / 6, 8, 15);

    public static List<string> InnerRingNames(string centerPlayer, IReadOnlyList<string> allyNames)
    {
        var names = new List<string>(allyNames.Count + 1) { centerPlayer };
        foreach (var ally in allyNames)
        {
            if (string.IsNullOrWhiteSpace(ally)) continue;
            if (string.Equals(ally, centerPlayer, StringComparison.OrdinalIgnoreCase)) continue;
            names.Add(ally);
        }
        return names;
    }

    public static int PairwiseSeekCount(int nameCount) =>
        nameCount < 2 ? 0 : nameCount * (nameCount - 1) / 2;
}
