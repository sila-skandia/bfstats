using api.RecordingStats.Models;

namespace api.RecordingStats;

// Merge only already-paired groups, never independently add incomplete numerators/denominators.
internal sealed class RecordingPublicFinalAccumulator
{
    private long fired, hit, destroyed, pairedFired, pairedHit;
    private int evidence, paired;
    private bool completeFired = true, completeHit = true, completeDestroyed = true, missingScope;

    public void Evidence(int? firedCount, int? hitCount, int? destroyedCount, bool usable, bool knownWeapon)
    {
        checked
        {
            evidence++;
            if (usable && firedCount is >= 0) fired += firedCount.Value; else completeFired = false;
            if (usable && hitCount is >= 0) hit += hitCount.Value; else completeHit = false;
            if (usable && destroyedCount is >= 0) destroyed += destroyedCount.Value; else completeDestroyed = false;
            if (usable && knownWeapon && firedCount is >= 0 && hitCount is >= 0 && hitCount <= firedCount)
            { paired++; pairedFired += firedCount.Value; pairedHit += hitCount.Value; }
        }
    }

    public void InvalidateIdentity()
    {
        fired = hit = destroyed = pairedFired = pairedHit = 0;
        paired = 0;
        completeFired = completeHit = completeDestroyed = false;
        missingScope = true;
    }

    public void Add(RecordingPublicFinalAccumulator other)
    {
        checked
        {
            fired += other.fired; hit += other.hit; destroyed += other.destroyed;
            pairedFired += other.pairedFired; pairedHit += other.pairedHit;
            evidence += other.evidence; paired += other.paired;
        }
        completeFired &= other.completeFired; completeHit &= other.completeHit;
        completeDestroyed &= other.completeDestroyed;
        missingScope |= other.missingScope || other.evidence == 0;
    }

    public RecordingPublicFinalCounts Build() => evidence == 0 ? RecordingPublicFinalCounts.Unavailable :
        new(completeFired && !missingScope ? fired : null, completeHit && !missingScope ? hit : null,
            completeDestroyed && !missingScope ? destroyed : null, pairedFired, pairedHit,
            pairedFired > 0 ? (double)pairedHit / pairedFired : null, evidence, paired,
            missingScope || paired < evidence);
}
