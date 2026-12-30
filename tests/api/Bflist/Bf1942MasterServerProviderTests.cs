using System.Net;
using System.Text;
using api.Bflist;

namespace api.tests.Bflist;

public sealed class Bf1942MasterServerProviderTests
{
    private static readonly IPEndPoint MoonQuery = new(IPAddress.Parse("51.81.48.224"), 23000);
    private static readonly Encoding WireEncoding = CodePagesEncodingProvider.Instance.GetEncoding(1252)!;

    [Fact]
    public void StatusReply_WaitsForAllFragmentsAndPreservesBfListIdentity()
    {
        var reply = new Bf1942MasterServerProvider.StatusReply();

        Assert.Null(reply.AddPacket(WireEncoding.GetBytes(
            @"\kills_0\5\deaths_0\2\ping_0\36\score_0\-3\team_0\2\playername_1\Stale\teamname_1\allied\final\\queryid\9.3"), MoonQuery));
        Assert.Null(reply.AddPacket(WireEncoding.GetBytes(
            @"\gamename\bfield1942\hostname\MoonGamers.com | Est. 2004\hostport\14567\numplayers\1\mapname\kursk\tickets2\80\queryid\9.1"), MoonQuery));
        Assert.False(reply.IsComplete);
        Assert.Null(reply.AddPacket(WireEncoding.GetBytes(@"\playername_0\Other query\queryid\8.2"), MoonQuery));

        var result = reply.AddPacket(WireEncoding.GetBytes(@"\playername_0\Café\keyhash_0\ignored\queryid\9.2"), MoonQuery);

        Assert.True(reply.IsComplete);
        Assert.NotNull(result);
        Assert.Equal("7b3a63-12e36b3-6dac2c-8c0a76c", result.Guid);
        Assert.Equal(14567, result.Port);
        Assert.Equal(23000, result.QueryPort);
        Assert.Equal("kursk", result.MapName);
        Assert.Equal(80, result.Teams[1].Tickets);
        Assert.Equal(1, result.NumPlayers);
        var player = Assert.Single(result.Players);
        Assert.Equal("Café", player.Name);
        Assert.Equal("Allied", player.TeamLabel);
        Assert.Equal(-3, player.Score);
        Assert.Equal(5, player.Kills);
        Assert.Equal(2, player.Deaths);
        Assert.Equal(36, player.Ping);
    }

    [Fact]
    public void StatusReply_DropsStaleRosterOnEmptyServer()
    {
        var reply = new Bf1942MasterServerProvider.StatusReply();
        var result = reply.AddPacket(WireEncoding.GetBytes(
            @"\gamename\bfield1942\hostname\Empty\hostport\14567\numplayers\0\playername_0\Stale\final\\queryid\1.1"), MoonQuery);

        Assert.NotNull(result);
        Assert.Empty(result.Players);
    }
}
