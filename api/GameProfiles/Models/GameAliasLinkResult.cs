namespace api.GameProfiles.Models;

public enum GameAliasLinkOutcome
{
    Linked,
    LimitReached,
    Unauthorized
}

public sealed record GameAliasLinkResult(GameAliasLinkOutcome Outcome, GameLinkedAlias? Alias = null);
