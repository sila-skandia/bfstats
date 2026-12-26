using api.RecordingStats.Models;
using System.Text.Json;

namespace api.RecordingStats;

// Bounded transient reducer. Counts are never summed across duplicate/changing templates.
internal sealed class RecordingWeaponTotals(int max)
{
    private readonly Dictionary<(int Segment, int Pid, int Generation, string Weapon), Total> totals = [];
    private int templateIds;
    public int Count => totals.Count;

    public void Add(int segment, int pid, int generation, string? name, int tid, string weapon,
        string stat, int count, double time, bool final, int eventRows)
    {
        var key = (segment, pid, generation, weapon);
        if (!totals.TryGetValue(key, out var total))
        {
            if (totals.Count + eventRows >= max) throw new api.Recordings.RecordingRejectedException("Recording stats resource limit exceeded.", 413);
            total = new Total(name, tid);
            totals.Add(key, total);
        }
        if (total.TemplateIds.Add(tid) && ++templateIds > max)
            throw new api.Recordings.RecordingRejectedException("Recording stats resource limit exceeded.", 413);
        total.Time = time;
        if (total.Counts.TryGetValue(stat, out var old))
        {
            if (old.Value != count) total.Conflicts.TryAdd(stat, count);
            else if (final) old.Final = true; // Equal explicit final confirmation is usable, not an extra count.
        }
        else total.Counts.Add(stat, new TallyCount(count, final));
    }

    public IEnumerable<RecordingObservation> Observations(int sequence, bool quarantined)
    {
        foreach (var (key, total) in totals)
        {
            int? Count(string stat) => total.Counts.TryGetValue(stat, out var value) ? value.Value : null;
            var detail = new RecordingWeaponTotalsEvidence(total.FirstTemplateId, total.TemplateIds.Order().ToArray(),
                Count("fired"), Count("hit"), Count("destroyed"), total.Conflicts.Count > 0,
                quarantined ? "quarantined-multi-round" : total.Counts.Values.All(c => c.Final) ? "round-end" : "unconfirmed-round-phase",
                total.Conflicts, "client-roundStats", key.Segment);
            yield return new(sequence++, RecordingObservationEvent.WeaponTotals.Discriminator(), total.Time,
                key.Pid, total.Name, Weapon: key.Weapon, EvidenceJson: JsonSerializer.Serialize(detail), Generation: key.Generation);
        }
    }

    private sealed class TallyCount(int value, bool final)
    {
        public int Value { get; } = value;
        public bool Final { get; set; } = final;
    }
    private sealed class Total(string? name, int templateId)
    {
        public string? Name { get; } = name;
        public int FirstTemplateId { get; } = templateId;
        public HashSet<int> TemplateIds { get; } = [];
        public Dictionary<string, TallyCount> Counts { get; } = new(StringComparer.Ordinal);
        public Dictionary<string, int> Conflicts { get; } = new(StringComparer.Ordinal);
        public double Time { get; set; }
    }
}

// The first count and one contrary count per stat preserve conflict evidence without unbounded packets.
internal sealed record RecordingWeaponTotalsEvidence(int TemplateId, IReadOnlyList<int> TemplateIds,
    int? Fired, int? Hit, int? DestroyedVehicles, bool Conflicting, string Scope,
    IReadOnlyDictionary<string, int> ConflictingCounts, string Provenance, int RoundSegment)
{
    public double? FinalHitRatio => Scope == "round-end" && !Conflicting
        && Fired > 0 && Hit >= 0 && Hit <= Fired ? (double)Hit.Value / Fired.Value : null;
}
