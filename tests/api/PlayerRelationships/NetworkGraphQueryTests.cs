using api.PlayerRelationships;

namespace api.tests.PlayerRelationships;

public sealed class NetworkGraphQueryTests
{
    [Fact]
    public void AllyLimit_CapsVisualizerDefaultAtFifteen()
    {
        Assert.Equal(15, NetworkGraphQuery.AllyLimit(120));
        Assert.Equal(8, NetworkGraphQuery.AllyLimit(20));
        Assert.Equal(15, NetworkGraphQuery.AllyLimit(200));
    }

    [Fact]
    public void InnerRingNames_IsCenterPlusAllies_NotFriendsOfFriends()
    {
        var inner = NetworkGraphQuery.InnerRingNames("watchcollector", ["ally-a", "ally-b"]);

        Assert.Equal(["watchcollector", "ally-a", "ally-b"], inner);
        Assert.DoesNotContain("fof-x", inner);
    }

    [Fact]
    public void InnerRingNames_SkipsBlankAndCenterDuplicates()
    {
        var inner = NetworkGraphQuery.InnerRingNames("Center", ["Center", " ", "ally-a", ""]);

        Assert.Equal(["Center", "ally-a"], inner);
    }

    [Fact]
    public void PairwiseSeekCount_InnerRingIsFarSmallerThanFullGraph()
    {
        var allies = NetworkGraphQuery.AllyLimit(120);
        var inner = 1 + allies;
        var full = inner + allies * NetworkGraphQuery.FofPerAlly;

        Assert.Equal(120, NetworkGraphQuery.PairwiseSeekCount(inner));
        Assert.Equal(4095, NetworkGraphQuery.PairwiseSeekCount(full));
    }
}
