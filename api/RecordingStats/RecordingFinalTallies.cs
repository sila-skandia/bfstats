using System.Text.Json;
using api.RecordingStats.Models;

namespace api.RecordingStats;

internal static class RecordingFinalTallies
{
    public static IReadOnlyList<FinalWeaponTally> Build(ParsedRecordingStats parsed)
    {
        if (parsed.MultipleRounds) return [];
        var entries = parsed.Observations.Where(o => o.Kind == "round-tally").Select(o =>
        {
            using var doc = JsonDocument.Parse(o.EvidenceJson);
            var r = doc.RootElement;
            return (Observation: o, Tid: r.GetProperty("tid").GetInt32(), Stat: r.GetProperty("stat").GetString()!,
                Count: r.GetProperty("n").GetInt32(), Scope: r.GetProperty("scope").GetString()!);
        }).ToList();
        var conflicts = parsed.Observations.Where(o => o.Kind == "tally-conflict").Select(o =>
        {
            using var doc = JsonDocument.Parse(o.EvidenceJson);
            return (o.Pid, o.Generation, Tid: doc.RootElement.GetProperty("tid").GetInt32());
        }).ToHashSet();
        return entries.GroupBy(e => (e.Observation.Pid, e.Observation.Generation, e.Observation.PlayerName, e.Tid, e.Observation.Weapon))
            .Select(g =>
            {
                int? Count(string stat) => g.Where(e => e.Stat == stat).Select(e => (int?)e.Count).FirstOrDefault();
                var fired = Count("fired");
                var hit = Count("hit");
                var conflict = conflicts.Contains((g.Key.Pid, g.Key.Generation, g.Key.Tid));
                var final = g.All(e => e.Scope == "round-end");
                // A missing tally is unknown, not zero; counts > fired are retained but not turned into a percentage.
                double? ratio = final && !conflict && fired > 0 && hit >= 0 && hit <= fired ? (double)hit.Value / fired.Value : null;
                return new FinalWeaponTally(g.Key.Pid!.Value, g.Key.Generation, g.Key.PlayerName, g.Key.Tid, g.Key.Weapon!,
                    fired, hit, Count("destroyed"), ratio, conflict, final ? "round-end" : "unconfirmed-round-phase");
            }).ToArray();
    }
}
