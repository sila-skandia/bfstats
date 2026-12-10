using System.Globalization;

namespace api.Shorts;

/// <summary>What a Short can be of, and the key that makes it one per kill.</summary>
public static class ShortKinds
{
    public const string AirToAir = "air-to-air";
    /// <summary>A tank's shell into a plane (the owner, 2026-11-10: the rarest shot there is).</summary>
    public const string TankToAir = "tank-to-air";
    public const string GroundToAir = "ground-to-air";
    public const string TankToTank = "tank-to-tank";
    /// <summary>A man on foot who kills a tank.</summary>
    public const string TankBuster = "tank-buster";
    /// <summary>A ship kills or is killed by anything but a man on foot (the owner, 2026-12-10).</summary>
    public const string Naval = "naval";
    public const string LongShot = "long-shot";
    /// <summary>A man killed by nobody but himself: a crash, a fall, his own charge.</summary>
    public const string OwnGoal = "own-goal";
    /// <summary>A man killed within seconds of spawning.</summary>
    public const string SpawnDeath = "spawn-death";
    /// <summary>A player's kill streak in one life, its best kills in order.</summary>
    public const string Streak = "streak";
    /// <summary>A round's best-sounding fire, over the shooter's shoulder at 1x.</summary>
    public const string Asmr = "asmr";
    /// <summary>An action roll (features/action-roll): a 60-90 s 16:9 take through one round,
    /// shown in the strip "for now" (the owner, 2026-11-12). Its key is
    /// <c>{recordingSlug}:{start:F2}:-10</c>, the round second it starts and victim pid
    /// <see cref="RollVictimPid"/>, so one roll per start.</summary>
    public const string Roll = "roll";
    /// <summary>The victim pid a roll's key carries: no kill, one take.</summary>
    public const int RollVictimPid = -10;
    /// <summary>A match recap (features/match-recap): a round's key moments, the recorder saw
    /// them whole, faded one into the next, then the round's angriest chat (the owner,
    /// 2026-11-15). 16:9 like a roll; its key is <c>{recordingSlug}:{start:F2}:-11</c>.</summary>
    public const string Recap = "recap";
    /// <summary>The victim pid a recap's key carries.</summary>
    public const int RecapVictimPid = -11;
    /// <summary>A clip a creator cut in the studio and shared.</summary>
    public const string Creator = "creator";
    public const string Other = "other";

    public static readonly IReadOnlySet<string> All = new HashSet<string>(StringComparer.Ordinal)
    {
        AirToAir, TankToAir, GroundToAir, TankToTank, TankBuster, Naval, LongShot, OwnGoal, SpawnDeath, Streak, Asmr, Roll, Recap, Creator, Other,
    };

    /// <summary>Whether a Short of this kind is 16:9 rather than 9:16: a roll or a recap, one
    /// long take of a round rather than one kill.</summary>
    public static bool IsLandscape(string? kind) => kind is Roll or Recap;

    /// <summary>The victim pid the key of a take of a round carries (a roll's, a recap's), or
    /// null for a kind keyed by its kill.</summary>
    public static int? TakeVictimPid(string? kind) => kind switch
    {
        Roll => RollVictimPid,
        Recap => RecapVictimPid,
        _ => null,
    };

    /// <summary><c>{recordingSlug}:{killTime:F2}:{victimPid}</c>, the same on every machine.</summary>
    public static string Key(string recordingSlug, double killTime, int victimPid) =>
        string.Create(CultureInfo.InvariantCulture, $"{recordingSlug}:{killTime:F2}:{victimPid}");
}
