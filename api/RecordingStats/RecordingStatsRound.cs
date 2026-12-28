using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using NodaTime;
using NodaTime.Text;

namespace api.RecordingStats;

/// <summary>Small persistent closure identity. Contains no roster or event evidence.</summary>
public sealed class RecordingStatsRound
{
    public string Id { get; set; } = "";
    public string? MasterRoundId { get; set; }
    public Instant AnchorUtc { get; set; }
    public string AnchorProvenance { get; set; } = "";
    public Instant MutationDeadline { get; set; }
    public bool Closed { get; set; }
}

internal sealed class RecordingStatsRoundConfiguration : IEntityTypeConfiguration<RecordingStatsRound>
{
    public void Configure(EntityTypeBuilder<RecordingStatsRound> b)
    {
        b.ToTable("RecordedRounds");
        b.HasKey(x => x.Id);
        b.HasIndex(x => x.MasterRoundId).IsUnique();
        b.Property(x => x.MasterRoundId).UseCollation("BINARY");
        b.Property(x => x.AnchorUtc).HasConversion(x => InstantPattern.ExtendedIso.Format(x), x => InstantPattern.ExtendedIso.Parse(x).Value);
        b.Property(x => x.MutationDeadline).HasConversion(x => InstantPattern.ExtendedIso.Format(x), x => InstantPattern.ExtendedIso.Parse(x).Value);
    }
}
