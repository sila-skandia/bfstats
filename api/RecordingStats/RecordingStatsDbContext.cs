using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace api.RecordingStats;

/// <summary>Owns only the private recording-stats side file, never the primary database.</summary>
public sealed class RecordingStatsDbContext(DbContextOptions<RecordingStatsDbContext> options) : DbContext(options)
{
    public DbSet<RecordingStatsRound> RecordedRounds => Set<RecordingStatsRound>();
    public DbSet<RecordingStatsImport> Imports => Set<RecordingStatsImport>();
    public DbSet<RecordingStatsObservation> Observations => Set<RecordingStatsObservation>();
    public DbSet<RecordingStatsDeletedUploader> DeletedUploaders => Set<RecordingStatsDeletedUploader>();

    protected override void OnConfiguring(DbContextOptionsBuilder optionsBuilder) =>
        optionsBuilder.AddInterceptors(RecordingStatsTargetGuard.Instance, RecordingStatsCommandTargetGuard.Instance);

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.ApplyConfiguration(new RecordingStatsRoundConfiguration());
        modelBuilder.ApplyConfiguration(new RecordingStatsImportConfiguration());
        modelBuilder.ApplyConfiguration(new RecordingStatsObservationConfiguration());
        modelBuilder.ApplyConfiguration(new RecordingStatsDeletedUploaderConfiguration());
    }
}

public sealed class RecordingStatsImport
{
    public string Id { get; set; } = "";
    public int UserId { get; set; }
    public string Hash { get; set; } = "";
    public string Receipt { get; set; } = "";
    public string? Mod { get; set; }
    public string? RecordedRoundId { get; set; }
}

public sealed class RecordingStatsObservation
{
    public string ImportId { get; set; } = "";
    public int Sequence { get; set; }
    public string Json { get; set; } = "";
    public string? PlayerName { get; set; }
    public string? VictimName { get; set; }
    public string? Weapon { get; set; }
    public string? Mod { get; set; }
    public string Type { get; set; } = "unknown";
    public string? ServerGuid { get; set; }
    public string? RoundId { get; set; }
    public double? TimeSeconds { get; set; }
}

public sealed class RecordingStatsDeletedUploader
{
    public int UserId { get; set; }
}

internal sealed class RecordingStatsImportConfiguration : IEntityTypeConfiguration<RecordingStatsImport>
{
    public void Configure(EntityTypeBuilder<RecordingStatsImport> b)
    {
        b.ToTable("Imports");
        b.HasKey(x => x.Id);
        b.HasAlternateKey(x => new { x.UserId, x.Hash });
        b.Property(x => x.Receipt).IsRequired();
        b.Property(x => x.Mod).HasMaxLength(64).UseCollation("BINARY");
        b.HasIndex(x => x.UserId).HasDatabaseName("IX_Imports_User");
        b.HasIndex(x => x.RecordedRoundId);
    }
}

internal sealed class RecordingStatsObservationConfiguration : IEntityTypeConfiguration<RecordingStatsObservation>
{
    public void Configure(EntityTypeBuilder<RecordingStatsObservation> b)
    {
        b.ToTable("Observations");
        b.HasKey(x => new { x.ImportId, x.Sequence });
        b.Property(x => x.Json).IsRequired();
        b.Property(x => x.PlayerName).UseCollation("BINARY");
        b.Property(x => x.VictimName).UseCollation("BINARY");
        b.Property(x => x.Weapon).UseCollation("BINARY");
        b.Property(x => x.Mod).HasMaxLength(64).UseCollation("BINARY");
        b.Property(x => x.Type).IsRequired().HasDefaultValue("unknown").UseCollation("BINARY");
        b.Property(x => x.ServerGuid).UseCollation("BINARY");
        b.Property(x => x.RoundId).UseCollation("BINARY");
        b.HasIndex(x => new { x.PlayerName, x.Type, x.Weapon }).HasDatabaseName("IX_Observations_Player_Type_Weapon");
        b.HasIndex(x => new { x.ServerGuid, x.PlayerName, x.Type, x.Weapon }).HasDatabaseName("IX_Observations_Server_Player_Type_Weapon");
        b.HasIndex(x => new { x.VictimName, x.Type }).HasDatabaseName("IX_Observations_Victim_Type");
        b.HasIndex(x => new { x.RoundId, x.TimeSeconds }).HasDatabaseName("IX_Observations_Round_Time");
        // No navigation/FK: the bounded public reader validates source consistency explicitly.
    }
}

internal sealed class RecordingStatsDeletedUploaderConfiguration : IEntityTypeConfiguration<RecordingStatsDeletedUploader>
{
    public void Configure(EntityTypeBuilder<RecordingStatsDeletedUploader> b)
    {
        b.ToTable("DeletedUploaders");
        b.HasKey(x => x.UserId);
        b.Property(x => x.UserId).ValueGeneratedNever();
    }
}

/// <summary>Safe CLI scaffolding: no host, configuration, secrets or configured database access.</summary>
public sealed class RecordingStatsDesignTimeFactory : IDesignTimeDbContextFactory<RecordingStatsDbContext>
{
    public RecordingStatsDbContext CreateDbContext(string[] args) => new(
        new DbContextOptionsBuilder<RecordingStatsDbContext>().UseSqlite("Data Source=:memory:").Options);
}
