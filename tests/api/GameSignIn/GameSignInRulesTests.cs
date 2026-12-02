using api.GameSignIn;

namespace api.tests.GameSignIn;

public sealed class GameSignInRulesTests
{
    [Fact]
    public void UserCodes_AreEightLettersOfTheAlphabet()
    {
        for (var i = 0; i < 200; i++)
        {
            var code = GameSignInRules.NewUserCode();
            Assert.Equal(GameSignInRules.UserCodeLength, code.Length);
            Assert.All(code, c => Assert.Contains(c, GameSignInRules.UserCodeAlphabet));
        }
    }

    [Fact]
    public void TheAlphabet_HasNoVowelsOrLookAlikes()
    {
        foreach (var c in "AEIOUY01")
            Assert.DoesNotContain(c, GameSignInRules.UserCodeAlphabet);
        Assert.Equal(20, GameSignInRules.UserCodeAlphabet.Distinct().Count());
    }

    [Theory]
    [InlineData("BCDF-GHJK", "BCDFGHJK")]
    [InlineData("bcdf ghjk", "BCDFGHJK")]
    [InlineData("bcdfghjk", "BCDFGHJK")]
    public void Normalize_AcceptsTheShapesAPlayerTypes(string typed, string normal) =>
        Assert.Equal(normal, GameSignInRules.NormalizeUserCode(typed));

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("BCDF-GHJ")]
    [InlineData("BCDF-GHJKL")]
    [InlineData("ABCD-GHJK")]
    [InlineData("BCDF-GHJ0")]
    [InlineData("BCDF/GHJK")]
    public void Normalize_RefusesAnythingElse(string? typed) => Assert.Null(GameSignInRules.NormalizeUserCode(typed));

    [Fact]
    public void Format_PutsTheDashInTheMiddle() => Assert.Equal("BCDF-GHJK", GameSignInRules.FormatUserCode("BCDFGHJK"));

    [Fact]
    public void Tokens_CarryThePrefixAndAreUnique()
    {
        var a = GameSignInRules.NewToken();
        var b = GameSignInRules.NewToken();
        Assert.StartsWith(GameSignInRules.TokenPrefix, a);
        Assert.NotEqual(a, b);
        Assert.True(a.Length >= GameSignInRules.TokenPrefix.Length + 43);
    }

    [Fact]
    public void Hash_IsSha256Hex_AndComparesInFixedTime()
    {
        var hash = GameSignInRules.Hash("secret");
        Assert.Equal(64, hash.Length);
        Assert.True(GameSignInRules.HashesMatch(hash, GameSignInRules.Hash("secret")));
        Assert.False(GameSignInRules.HashesMatch(hash, GameSignInRules.Hash("secreT")));
    }

    [Fact]
    public void HasScope_MatchesWholeScopesOnly()
    {
        Assert.True(GameSignInRules.HasScope(GameSignInRules.Scopes, GameSignInRules.UploadScope));
        Assert.True(GameSignInRules.HasScope(GameSignInRules.Scopes, GameSignInRules.ProfileScope));
        Assert.False(GameSignInRules.HasScope(GameSignInRules.Scopes, "recordings"));
        Assert.False(GameSignInRules.HasScope(null, GameSignInRules.UploadScope));
    }
}
