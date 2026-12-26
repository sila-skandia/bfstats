using api.AI.Models;
using api.Data.Entities;
using api.GameProfiles;
using api.GameProfiles.Models;
using api.ImageStorage.Models;
using api.Players.Models;
using api.Recordings.Models;
using api.Shorts.Models;
using Microsoft.EntityFrameworkCore;
using NodaTime;
using NodaTime.Text;
using System.Globalization;

namespace api.PlayerTracking;

public class PlayerTrackerDbContext : DbContext
{
    public DbSet<Player> Players { get; set; }
    public DbSet<GameServer> Servers { get; set; }
    public DbSet<PlayerSession> PlayerSessions { get; set; }
    public DbSet<PlayerObservation> PlayerObservations { get; set; }
    public DbSet<Round> Rounds { get; set; }
    public DbSet<ServerPlayerRanking> ServerPlayerRankings { get; set; }
    public DbSet<User> Users { get; set; }
    public DbSet<UserPlayerName> UserPlayerNames { get; set; }
    public DbSet<UserFavoriteServer> UserFavoriteServers { get; set; }
    public DbSet<UserBuddy> UserBuddies { get; set; }
    public DbSet<RefreshToken> RefreshTokens { get; set; }
    public DbSet<Tournament> Tournaments { get; set; }
    public DbSet<TournamentTeam> TournamentTeams { get; set; }
    public DbSet<TournamentTeamPlayer> TournamentTeamPlayers { get; set; }
    public DbSet<TournamentMatch> TournamentMatches { get; set; }
    public DbSet<TournamentMatchMap> TournamentMatchMaps { get; set; }
    public DbSet<TournamentMatchResult> TournamentMatchResults { get; set; }
    public DbSet<TournamentTeamRanking> TournamentTeamRankings { get; set; }
    public DbSet<TournamentWeekDate> TournamentWeekDates { get; set; }
    public DbSet<TournamentFile> TournamentFiles { get; set; }
    public DbSet<TournamentMatchFile> TournamentMatchFiles { get; set; }
    public DbSet<TournamentMatchComment> TournamentMatchComments { get; set; }
    public DbSet<TournamentPost> TournamentPosts { get; set; }
    public DbSet<TournamentImageIndex> TournamentImageIndices { get; set; }

    // Pre-computed aggregate tables
    public DbSet<PlayerStatsMonthly> PlayerStatsMonthly { get; set; }
    public DbSet<PlayerServerStats> PlayerServerStats { get; set; }
    public DbSet<PlayerMapStats> PlayerMapStats { get; set; }
    public DbSet<PlayerTeamMapStats> PlayerTeamMapStats { get; set; }
    public DbSet<PlayerBestScore> PlayerBestScores { get; set; }
    public DbSet<ServerOnlineCount> ServerOnlineCounts { get; set; }
    public DbSet<ServerHourlyPattern> ServerHourlyPatterns { get; set; }
    public DbSet<HourlyPlayerPrediction> HourlyPlayerPredictions { get; set; }
    public DbSet<HourlyActivityPattern> HourlyActivityPatterns { get; set; }
    public DbSet<MapGlobalAverage> MapGlobalAverages { get; set; }
    public DbSet<ServerMapStats> ServerMapStats { get; set; }
    public DbSet<MapServerHourlyPattern> MapServerHourlyPatterns { get; set; }
    public DbSet<PlayerAchievement> PlayerAchievements { get; set; }
    public DbSet<ServerWrappedCache> ServerWrappedCaches { get; set; }
    public DbSet<PlayerWrappedCache> PlayerWrappedCaches { get; set; }

    // Admin data management
    public DbSet<AdminPin> AdminPins { get; set; }
    public DbSet<AdminAuditLog> AdminAuditLogs { get; set; }
    public DbSet<AppData> AppData { get; set; }
    public DbSet<api.Data.Entities.UserApiKey> UserApiKeys { get; set; }

    // AI chat feedback
    public DbSet<AIChatFeedback> AIChatFeedback { get; set; }

    // Social comments
    public DbSet<PlayerComment> PlayerComments { get; set; }
    public DbSet<ServerComment> ServerComments { get; set; }
    public DbSet<TournamentComment> TournamentComments { get; set; }

    // Shared gameplay recordings (features/replay-feed)
    public DbSet<Recording> Recordings { get; set; }
    public DbSet<RecordingComment> RecordingComments { get; set; }
    public DbSet<RecordingCommentReaction> RecordingCommentReactions { get; set; }
    public DbSet<RecordingEdit> RecordingEdits { get; set; }
    public DbSet<RecordingView> RecordingViews { get; set; }
    public DbSet<RecordingFingerprint> RecordingFingerprints { get; set; }
    public DbSet<RecordingRoundLink> RecordingRoundLinks { get; set; }
    public DbSet<RecordingPlayer> RecordingPlayers { get; set; }
    public DbSet<RecordingCard> RecordingCards { get; set; }
    public DbSet<RecordingCardName> RecordingCardNames { get; set; }

    // Replay Shorts (features/replay-shorts)
    public DbSet<ReplayShort> ReplayShorts { get; set; }
    public DbSet<ReplayShortPlayer> ReplayShortPlayers { get; set; }
    public DbSet<ReplayShortView> ReplayShortViews { get; set; }
    public DbSet<ReplayShortReaction> ReplayShortReactions { get; set; }
    public DbSet<ReplayShortComment> ReplayShortComments { get; set; }
    public DbSet<RecordingTally> RecordingTallies { get; set; }

    // BF1942 profiles stored on the account (features/game-profiles)
    public DbSet<GameProfile> GameProfiles { get; set; }
    public DbSet<api.AppSignIn.Models.AppAuthorizationCode> AppAuthorizationCodes { get; set; }
    // BF1942 Remastered's device-code sign-in and its tokens (features/game-sign-in)
    public DbSet<api.GameSignIn.Models.GameDeviceCode> GameDeviceCodes { get; set; }
    public DbSet<api.GameSignIn.Models.GameToken> GameTokens { get; set; }
    // One-time password reset links (features/password-reset)
    public DbSet<api.Auth.Models.PasswordResetToken> PasswordResetTokens { get; set; }

    private static readonly InstantPattern InstantExtendedIsoPattern = InstantPattern.ExtendedIso;
    private static readonly LocalDateTimePattern LegacySqliteInstantPattern =
        LocalDateTimePattern.CreateWithInvariantCulture("yyyy-MM-dd HH:mm:ss.FFFFFFF");

    public PlayerTrackerDbContext(DbContextOptions<PlayerTrackerDbContext> options)
        : base(options)
    {
    }

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        // Configure Player entity
        modelBuilder.Entity<Player>()
            .HasKey(p => p.Name);

        // Configure GameServer entity
        modelBuilder.Entity<GameServer>()
            .HasKey(s => s.Guid);

        // Configure PlayerSession entity
        modelBuilder.Entity<PlayerSession>()
            .HasKey(ps => ps.SessionId);

        modelBuilder.Entity<PlayerSession>()
            .HasIndex(ps => new { ps.PlayerName, ps.ServerGuid, ps.IsActive });

        // Add composite index for efficient lastRounds query performance
        modelBuilder.Entity<PlayerSession>()
            .HasIndex(ps => new { ps.ServerGuid, ps.StartTime, ps.MapName });

        modelBuilder.Entity<PlayerSession>()
            .HasIndex(ps => new { ps.ServerGuid, ps.LastSeenTime });

        // Add index optimized for online players query (IsActive + LastSeenTime)
        modelBuilder.Entity<PlayerSession>()
            .HasIndex(ps => new { ps.IsActive, ps.LastSeenTime });

        // Indexes for Round filtering from PlayerSession
        modelBuilder.Entity<PlayerSession>()
            .HasIndex(ps => ps.RoundId);

        modelBuilder.Entity<PlayerSession>()
            .HasIndex(ps => new { ps.RoundId, ps.PlayerName });

        // Optimized index for player search EXISTS subquery
        // Used by GetAllPlayersWithPaging when filtering active players
        modelBuilder.Entity<PlayerSession>()
            .HasIndex(ps => new { ps.PlayerName, ps.IsActive })
            .HasDatabaseName("IX_PlayerSessions_PlayerName_IsActive");

        // Partial index: aggregates (tier/backfill) scan by LastSeenTime and exclude IsDeleted.
        // Omitting deleted rows from the index reduces size and helps those queries.
        // No standalone index on IsDeleted: IsDeleted=0 matches almost all rows (low selectivity).
        modelBuilder.Entity<PlayerSession>()
            .HasIndex(ps => ps.LastSeenTime)
            .HasFilter("IsDeleted = 0")
            .HasDatabaseName("IX_PlayerSessions_LastSeenTime_WhereNotDeleted");

        // Serves recent sessions and player profile queries ordered by LastSeenTime.
        // Turns ORDER BY LastSeenTime DESC LIMIT 10 into an immediate backward index scan.
        modelBuilder.Entity<PlayerSession>()
            .HasIndex(ps => new { ps.PlayerName, ps.LastSeenTime })
            .HasDatabaseName("IX_PlayerSessions_PlayerName_LastSeenTime");

        // Serves the Neo4j PLAYS_ON relationship sync's "completed sessions not yet
        // synced" scan. Mirrors IX_Rounds_IsActive_SyncedToNeo4jAt_StartTime.
        modelBuilder.Entity<PlayerSession>()
            .HasIndex(ps => new { ps.IsActive, ps.SyncedToNeo4jAt, ps.LastSeenTime })
            .HasDatabaseName("IX_PlayerSessions_IsActive_SyncedToNeo4jAt_LastSeenTime");

        // Configure PlayerObservation entity
        modelBuilder.Entity<PlayerObservation>()
            .HasKey(po => po.ObservationId);

        // No standalone index on SessionId: it is a strict prefix of the composite below,
        // which serves every lookup a single-column index would. On 101M rows the duplicate
        // cost 1.26GB and an extra B-tree write per observation insert. Dropped in
        // AddCoveringIndexesForRankingQueries.

        modelBuilder.Entity<PlayerObservation>()
            .HasIndex(po => po.Timestamp);

        // Composite index to optimize queries that filter by SessionId and Timestamp
        modelBuilder.Entity<PlayerObservation>()
            .HasIndex(po => new { po.SessionId, po.Timestamp });

        // Configure ServerPlayerRanking entity
        modelBuilder.Entity<ServerPlayerRanking>()
            .HasKey(r => r.Id);

        modelBuilder.Entity<ServerPlayerRanking>()
            .HasIndex(r => new { r.ServerGuid, r.PlayerName, r.Year, r.Month })
            .IsUnique();

        modelBuilder.Entity<ServerPlayerRanking>()
            .HasIndex(r => new { r.ServerGuid, r.Rank });

        // Covering index for the per-server rank query in
        // PlayerStatsService.GetServerRankingsWithPing, which re-aggregates a whole
        // server's ranking history (SUM(TotalScore) GROUP BY PlayerName) once per server
        // the player has played on. The unique index above stops at Year/Month, so
        // TotalScore had to come from the table — one random row fetch per entry, 27k of
        // them on the busiest server. Adding TotalScore makes it index-only.
        modelBuilder.Entity<ServerPlayerRanking>()
            .HasIndex(r => new { r.ServerGuid, r.PlayerName, r.TotalScore })
            .HasDatabaseName("IX_ServerPlayerRankings_ServerGuid_PlayerName_TotalScore");

        // Covering index for player-first ranking queries in PlayerStatsService.
        // Prevents full table scan on ServerPlayerRankings when looking up a player's servers and scores.
        modelBuilder.Entity<ServerPlayerRanking>()
            .HasIndex(r => new { r.PlayerName, r.ServerGuid, r.TotalScore })
            .HasDatabaseName("IX_ServerPlayerRankings_PlayerName_ServerGuid_TotalScore");

        // Configure Round entity
        modelBuilder.Entity<Round>()
            .HasKey(r => r.RoundId);

        modelBuilder.Entity<Round>()
            .HasIndex(r => new { r.ServerGuid, r.EndTime });

        modelBuilder.Entity<Round>()
            .HasIndex(r => new { r.ServerGuid, r.StartTime });

        // Data-explorer map drill-in: COUNT(*) / ORDER BY StartTime
        // WHERE ServerGuid = @g AND MapName = @m. (ServerGuid, StartTime) walks every
        // round on a busy server and heap-filters MapName (~39s COUNT on MoonGamers
        // bocage). IX_Rounds_MapName cannot seek the guid. This slice walks only
        // that server+map and serves LIMIT n in StartTime order.
        modelBuilder.Entity<Round>()
            .HasIndex(r => new { r.ServerGuid, r.MapName, r.StartTime })
            .HasDatabaseName("IX_Rounds_ServerGuid_MapName_StartTime");

        modelBuilder.Entity<Round>()
            .HasIndex(r => r.MapName);

        modelBuilder.Entity<Round>()
            .HasIndex(r => r.IsActive);

        // Active rounds per server. Deliberately NOT unique: a server merge can leave
        // two IsActive rounds for one ServerGuid until the next map change closes them,
        // and LiveServersController is written to tolerate that (it takes the most
        // recent). Production holds such a pair today, so a unique index here would
        // fail at startup — migrations run via Database.Migrate().
        modelBuilder.Entity<Round>()
            .HasIndex(r => r.ServerGuid)
            .HasFilter("IsActive = 1");

        // Serves "WHERE ServerGuid IN (...) AND IsActive" as EF actually emits it. SQLite
        // will only pick the partial index above when the SQL contains a literal
        // "IsActive = 1", and EF renders `r.IsActive` as a bare boolean, so that index is
        // unreachable from LINQ. Live-servers uses FromSqlRaw with the literal; keep this
        // composite for any remaining LINQ callers.
        modelBuilder.Entity<Round>()
            .HasIndex(r => new { r.ServerGuid, r.IsActive });

        // Serves the Neo4j relationship sync's "completed rounds not yet synced" scan.
        // Shrinks to near-empty once the backlog is drained, since SyncedToNeo4jAt is set
        // exactly once per round and never cleared by the incremental path.
        modelBuilder.Entity<Round>()
            .HasIndex(r => new { r.IsActive, r.SyncedToNeo4jAt, r.StartTime })
            .HasDatabaseName("IX_Rounds_IsActive_SyncedToNeo4jAt_StartTime");

        // Check constraint to ensure EndTime >= StartTime when EndTime is not null
        modelBuilder.Entity<Round>()
            .ToTable(t => t.HasCheckConstraint("CK_Round_EndTime", "EndTime IS NULL OR EndTime >= StartTime"));

        // Configure relationship: Round -> GameServer
        modelBuilder.Entity<Round>()
            .HasOne(r => r.GameServer)
            .WithMany()
            .HasForeignKey(r => r.ServerGuid)
            .HasPrincipalKey(gs => gs.Guid);

        // Configure relationships
        modelBuilder.Entity<PlayerSession>()
            .HasOne(ps => ps.Player)
            .WithMany(p => p.Sessions)
            .HasForeignKey(ps => ps.PlayerName);

        modelBuilder.Entity<PlayerSession>()
            .HasOne(ps => ps.Server)
            .WithMany(s => s.Sessions)
            .HasForeignKey(ps => ps.ServerGuid);

        // Relationship: PlayerSession → Round (optional FK)
        modelBuilder.Entity<PlayerSession>()
            .HasOne<Round>()
            .WithMany(r => r.Sessions)
            .HasForeignKey(ps => ps.RoundId)
            .HasPrincipalKey(r => r.RoundId)
            .OnDelete(DeleteBehavior.SetNull);

        modelBuilder.Entity<PlayerObservation>()
            .HasOne(po => po.Session)
            .WithMany(ps => ps.Observations)
            .HasForeignKey(po => po.SessionId);

        modelBuilder.Entity<ServerPlayerRanking>()
            .HasOne(sr => sr.Player)
            .WithMany(p => p.PlayerRankings)
            .HasForeignKey(sr => sr.PlayerName);

        modelBuilder.Entity<ServerPlayerRanking>()
            .HasOne(sr => sr.Server)
            .WithMany(s => s.PlayerRankings)
            .HasForeignKey(sr => sr.ServerGuid);

        // Configure User entity
        modelBuilder.Entity<User>()
            .HasKey(u => u.Id);

        modelBuilder.Entity<User>()
            .HasIndex(u => u.Email)
            .IsUnique();

        // bfv's accounts, for the day they are managed (features/bfv-through-bfstats).
        modelBuilder.Entity<User>()
            .Property(u => u.SignedUpVia)
            .HasMaxLength(api.Auth.SignUpSites.MaxLength);
        modelBuilder.Entity<User>()
            .HasIndex(u => u.SignedUpVia);

        // Password accounts log in by name; Discord accounts leave it null and
        // SQLite's unique index skips nulls, so the backfill needed nothing.
        modelBuilder.Entity<User>()
            .HasIndex(u => u.Username)
            .IsUnique();

        modelBuilder.Entity<User>()
            .HasIndex(u => u.AuthProvider);

        // Configure UserPlayerName entity
        modelBuilder.Entity<UserPlayerName>()
            .HasKey(upn => upn.Id);

        modelBuilder.Entity<UserPlayerName>()
            .HasIndex(upn => new { upn.UserId, upn.PlayerName })
            .IsUnique();

        // Configure UserFavoriteServer entity
        modelBuilder.Entity<UserFavoriteServer>()
            .HasKey(ufs => ufs.Id);

        modelBuilder.Entity<UserFavoriteServer>()
            .HasIndex(ufs => new { ufs.UserId, ufs.ServerGuid })
            .IsUnique();

        // Index for notification queries - find users by server
        modelBuilder.Entity<UserFavoriteServer>()
            .HasIndex(ufs => ufs.ServerGuid);

        // Configure UserBuddy entity
        modelBuilder.Entity<UserBuddy>()
            .HasKey(ub => ub.Id);

        modelBuilder.Entity<UserBuddy>()
            .HasIndex(ub => new { ub.UserId, ub.BuddyPlayerName })
            .IsUnique();

        // Index for notification queries - find users by buddy player name
        modelBuilder.Entity<UserBuddy>()
            .HasIndex(ub => ub.BuddyPlayerName);

        // Configure relationships for dashboard settings
        modelBuilder.Entity<UserPlayerName>()
            .HasOne(upn => upn.User)
            .WithMany(u => u.PlayerNames)
            .HasForeignKey(upn => upn.UserId);

        // Deliberately no FK relationship from UserPlayerName.PlayerName to
        // Players.Name: aliases can be linked (e.g. via bulk buddy-list
        // upload) for names that don't correspond to any tracked Player yet,
        // or ever. Enrichment looks the Player up manually where needed.

        modelBuilder.Entity<UserFavoriteServer>()
            .HasOne(ufs => ufs.User)
            .WithMany(u => u.FavoriteServers)
            .HasForeignKey(ufs => ufs.UserId);

        modelBuilder.Entity<UserFavoriteServer>()
            .HasOne(ufs => ufs.Server)
            .WithMany()
            .HasForeignKey(ufs => ufs.ServerGuid);

        modelBuilder.Entity<UserBuddy>()
            .HasOne(ub => ub.User)
            .WithMany(u => u.Buddies)
            .HasForeignKey(ub => ub.UserId);

        modelBuilder.Entity<UserBuddy>()
            .HasOne(ub => ub.Player)
            .WithMany()
            .HasForeignKey(ub => ub.BuddyPlayerName);

        // Configure ServerBestScoreRaw as keyless entity (for query results only)
        modelBuilder.Entity<ServerBestScoreRaw>()
            .HasNoKey();

        // Configure RefreshToken entity
        modelBuilder.Entity<RefreshToken>()
            .HasKey(rt => rt.Id);

        modelBuilder.Entity<RefreshToken>()
            .HasIndex(rt => rt.TokenHash)
            .IsUnique();

        modelBuilder.Entity<RefreshToken>()
            .HasIndex(rt => rt.UserId);

        // An app sign-in's tokens, for listing and revoking it (features/app-sign-in).
        modelBuilder.Entity<RefreshToken>()
            .HasIndex(rt => rt.FamilyId);

        modelBuilder.Entity<RefreshToken>().Property(rt => rt.Client).HasMaxLength(32);
        modelBuilder.Entity<RefreshToken>().Property(rt => rt.Device).HasMaxLength(64);

        modelBuilder.Entity<RefreshToken>()
            .HasOne(rt => rt.User)
            .WithMany()
            .HasForeignKey(rt => rt.UserId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure Tournament entity
        modelBuilder.Entity<Tournament>()
            .HasKey(t => t.Id);

        modelBuilder.Entity<Tournament>()
            .HasIndex(t => t.CreatedAt);

        modelBuilder.Entity<Tournament>()
            .HasIndex(t => t.Organizer);

        modelBuilder.Entity<Tournament>()
            .HasIndex(t => t.CreatedByUserEmail);

        modelBuilder.Entity<Tournament>()
            .HasIndex(t => t.Game);

        // Unique index on Slug (allowing nulls)
        modelBuilder.Entity<Tournament>()
            .HasIndex(t => t.Slug)
            .IsUnique();

        modelBuilder.Entity<Tournament>()
            .Property(t => t.Slug)
            .HasMaxLength(100);

        // Existing tournaments stay on the legacy public layout (1); new ones are created with 2
        modelBuilder.Entity<Tournament>()
            .Property(t => t.LayoutVersion)
            .HasDefaultValue(1);

        // Configure relationship: Tournament -> User (CreatedBy)
        modelBuilder.Entity<Tournament>()
            .HasOne(t => t.CreatedByUser)
            .WithMany()
            .HasForeignKey(t => t.CreatedByUserId)
            .OnDelete(DeleteBehavior.Restrict);

        // Configure relationship: Tournament -> Player (Organizer)
        modelBuilder.Entity<Tournament>()
            .HasOne(t => t.OrganizerPlayer)
            .WithMany()
            .HasForeignKey(t => t.Organizer)
            .HasPrincipalKey(p => p.Name)
            .OnDelete(DeleteBehavior.Restrict);

        // Configure relationship: Tournament -> GameServer (optional)
        modelBuilder.Entity<Tournament>()
            .HasOne(t => t.Server)
            .WithMany()
            .HasForeignKey(t => t.ServerGuid)
            .HasPrincipalKey(gs => gs.Guid)
            .OnDelete(DeleteBehavior.Restrict)
            .IsRequired(false);

        // Configure NodaTime Instant conversions for Tournament
        modelBuilder.Entity<Tournament>()
            .Property(t => t.CreatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure relationship: Tournament -> TournamentTeam
        modelBuilder.Entity<Tournament>()
            .HasMany(t => t.TournamentTeams)
            .WithOne(tt => tt.Tournament)
            .HasForeignKey(tt => tt.TournamentId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure relationship: Tournament -> TournamentMatch
        modelBuilder.Entity<Tournament>()
            .HasMany(t => t.TournamentMatches)
            .WithOne(tm => tm.Tournament)
            .HasForeignKey(tm => tm.TournamentId)
            .OnDelete(DeleteBehavior.Cascade);


        // Configure TournamentTeam entity
        modelBuilder.Entity<TournamentTeam>()
            .HasKey(tt => tt.Id);

        modelBuilder.Entity<TournamentTeam>()
            .HasIndex(tt => tt.TournamentId);

        modelBuilder.Entity<TournamentTeam>()
            .HasIndex(tt => tt.CreatedAt);

        // Configure NodaTime Instant conversion for TournamentTeam
        modelBuilder.Entity<TournamentTeam>()
            .Property(tt => tt.CreatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure relationship: TournamentTeam -> User (Leader)
        modelBuilder.Entity<TournamentTeam>()
            .HasOne(tt => tt.Leader)
            .WithMany()
            .HasForeignKey(tt => tt.LeaderUserId)
            .OnDelete(DeleteBehavior.SetNull)
            .IsRequired(false);


        // Configure TournamentTeamPlayer entity
        modelBuilder.Entity<TournamentTeamPlayer>()
            .HasKey(ttp => ttp.Id);

        modelBuilder.Entity<TournamentTeamPlayer>()
            .HasIndex(ttp => ttp.TournamentTeamId);

        modelBuilder.Entity<TournamentTeamPlayer>()
            .HasIndex(ttp => ttp.PlayerName);

        // Unique constraint: a player can only be in a team once
        modelBuilder.Entity<TournamentTeamPlayer>()
            .HasIndex(ttp => new { ttp.TournamentTeamId, ttp.PlayerName })
            .IsUnique();

        // Configure relationship: TournamentTeamPlayer -> TournamentTeam
        modelBuilder.Entity<TournamentTeamPlayer>()
            .HasOne(ttp => ttp.TournamentTeam)
            .WithMany(tt => tt.TeamPlayers)
            .HasForeignKey(ttp => ttp.TournamentTeamId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure relationship: TournamentTeamPlayer -> Player
        modelBuilder.Entity<TournamentTeamPlayer>()
            .HasOne(ttp => ttp.Player)
            .WithMany()
            .HasForeignKey(ttp => ttp.PlayerName)
            .HasPrincipalKey(p => p.Name)
            .OnDelete(DeleteBehavior.Restrict);

        // Index on UserId for efficient user lookup
        modelBuilder.Entity<TournamentTeamPlayer>()
            .HasIndex(ttp => ttp.UserId);

        // Configure NodaTime Instant conversions for TournamentTeamPlayer
        modelBuilder.Entity<TournamentTeamPlayer>()
            .Property(ttp => ttp.RulesAcknowledgedAt)
            .HasConversion(
                instant => instant.HasValue ? FormatInstant(instant.Value) : null,
                str => str != null ? ParseInstant(str) : null);

        modelBuilder.Entity<TournamentTeamPlayer>()
            .Property(ttp => ttp.JoinedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure relationship: TournamentTeamPlayer -> User (optional)
        modelBuilder.Entity<TournamentTeamPlayer>()
            .HasOne(ttp => ttp.User)
            .WithMany()
            .HasForeignKey(ttp => ttp.UserId)
            .OnDelete(DeleteBehavior.SetNull)
            .IsRequired(false);

        // Configure TournamentMatch entity
        modelBuilder.Entity<TournamentMatch>()
            .HasKey(tm => tm.Id);

        modelBuilder.Entity<TournamentMatch>()
            .HasIndex(tm => tm.TournamentId);

        modelBuilder.Entity<TournamentMatch>()
            .HasIndex(tm => tm.ScheduledDate);

        modelBuilder.Entity<TournamentMatch>()
            .HasIndex(tm => tm.Team1Id);

        modelBuilder.Entity<TournamentMatch>()
            .HasIndex(tm => tm.Team2Id);

        modelBuilder.Entity<TournamentMatch>()
            .HasIndex(tm => tm.CreatedAt);

        // Configure NodaTime Instant conversions for TournamentMatch
        modelBuilder.Entity<TournamentMatch>()
            .Property(tm => tm.ScheduledDate)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        modelBuilder.Entity<TournamentMatch>()
            .Property(tm => tm.CreatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));


        // Configure relationship: TournamentMatch -> Team1
        modelBuilder.Entity<TournamentMatch>()
            .HasOne(tm => tm.Team1)
            .WithMany()
            .HasForeignKey(tm => tm.Team1Id)
            .OnDelete(DeleteBehavior.Restrict);

        // Configure relationship: TournamentMatch -> Team2
        modelBuilder.Entity<TournamentMatch>()
            .HasOne(tm => tm.Team2)
            .WithMany()
            .HasForeignKey(tm => tm.Team2Id)
            .OnDelete(DeleteBehavior.Restrict);

        // Configure relationship: TournamentMatch -> GameServer (optional)
        modelBuilder.Entity<TournamentMatch>()
            .HasOne(tm => tm.Server)
            .WithMany()
            .HasForeignKey(tm => tm.ServerGuid)
            .HasPrincipalKey(s => s.Guid)
            .OnDelete(DeleteBehavior.SetNull)
            .IsRequired(false);

        // Configure relationship: TournamentMatch -> TournamentMatchMaps
        modelBuilder.Entity<TournamentMatch>()
            .HasMany(tm => tm.Maps)
            .WithOne(tmm => tmm.Match)
            .HasForeignKey(tmm => tmm.MatchId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure TournamentMatchMap entity
        modelBuilder.Entity<TournamentMatchMap>()
            .HasKey(tmm => tmm.Id);

        modelBuilder.Entity<TournamentMatchMap>()
            .HasIndex(tmm => tmm.MatchId);

        // Index on MatchId + MapOrder (NOT unique to allow same map multiple times)
        modelBuilder.Entity<TournamentMatchMap>()
            .HasIndex(tmm => new { tmm.MatchId, tmm.MapOrder });

        // Configure TournamentMatchResult entity
        modelBuilder.Entity<TournamentMatchResult>()
            .HasKey(tmr => tmr.Id);

        modelBuilder.Entity<TournamentMatchResult>()
            .HasIndex(tmr => tmr.TournamentId);

        modelBuilder.Entity<TournamentMatchResult>()
            .HasIndex(tmr => new { tmr.TournamentId, tmr.Week });

        modelBuilder.Entity<TournamentMatchResult>()
            .HasIndex(tmr => tmr.MatchId);

        modelBuilder.Entity<TournamentMatchResult>()
            .HasIndex(tmr => tmr.RoundId);

        // Configure NodaTime Instant conversions for TournamentMatchResult
        modelBuilder.Entity<TournamentMatchResult>()
            .Property(tmr => tmr.CreatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        modelBuilder.Entity<TournamentMatchResult>()
            .Property(tmr => tmr.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure relationship: TournamentMatchResult -> Tournament
        modelBuilder.Entity<TournamentMatchResult>()
            .HasOne(tmr => tmr.Tournament)
            .WithMany()
            .HasForeignKey(tmr => tmr.TournamentId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure relationship: TournamentMatchResult -> TournamentMatch
        modelBuilder.Entity<TournamentMatchResult>()
            .HasOne(tmr => tmr.Match)
            .WithMany()
            .HasForeignKey(tmr => tmr.MatchId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure relationship: TournamentMatchResult -> TournamentMatchMap
        modelBuilder.Entity<TournamentMatchResult>()
            .HasOne(tmr => tmr.Map)
            .WithMany(tmm => tmm.MatchResults)
            .HasForeignKey(tmr => tmr.MapId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure relationship: TournamentMatchResult -> Round (optional)
        modelBuilder.Entity<TournamentMatchResult>()
            .HasOne(tmr => tmr.Round)
            .WithMany()
            .HasForeignKey(tmr => tmr.RoundId)
            .HasPrincipalKey(r => r.RoundId)
            .OnDelete(DeleteBehavior.SetNull)
            .IsRequired(false);

        // Configure relationship: TournamentMatchResult -> Team1
        modelBuilder.Entity<TournamentMatchResult>()
            .HasOne(tmr => tmr.Team1)
            .WithMany()
            .HasForeignKey(tmr => tmr.Team1Id)
            .OnDelete(DeleteBehavior.Restrict);

        // Configure relationship: TournamentMatchResult -> Team2
        modelBuilder.Entity<TournamentMatchResult>()
            .HasOne(tmr => tmr.Team2)
            .WithMany()
            .HasForeignKey(tmr => tmr.Team2Id)
            .OnDelete(DeleteBehavior.Restrict);

        // Configure relationship: TournamentMatchResult -> WinningTeam
        modelBuilder.Entity<TournamentMatchResult>()
            .HasOne(tmr => tmr.WinningTeam)
            .WithMany()
            .HasForeignKey(tmr => tmr.WinningTeamId)
            .OnDelete(DeleteBehavior.Restrict);

        // Configure TournamentTeamRanking entity
        modelBuilder.Entity<TournamentTeamRanking>()
            .HasKey(ttr => ttr.Id);

        modelBuilder.Entity<TournamentTeamRanking>()
            .HasIndex(ttr => ttr.TournamentId);

        modelBuilder.Entity<TournamentTeamRanking>()
            .HasIndex(ttr => new { ttr.TournamentId, ttr.Week });

        // Composite unique index on (TournamentId, TeamId, Week)
        modelBuilder.Entity<TournamentTeamRanking>()
            .HasIndex(ttr => new { ttr.TournamentId, ttr.TeamId, ttr.Week })
            .IsUnique();

        // Configure NodaTime Instant conversion for TournamentTeamRanking
        modelBuilder.Entity<TournamentTeamRanking>()
            .Property(ttr => ttr.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure relationship: TournamentTeamRanking -> Tournament
        modelBuilder.Entity<TournamentTeamRanking>()
            .HasOne(ttr => ttr.Tournament)
            .WithMany()
            .HasForeignKey(ttr => ttr.TournamentId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure relationship: TournamentTeamRanking -> TournamentTeam
        modelBuilder.Entity<TournamentTeamRanking>()
            .HasOne(ttr => ttr.Team)
            .WithMany()
            .HasForeignKey(ttr => ttr.TeamId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure NodaTime Instant conversions for TournamentFile
        modelBuilder.Entity<TournamentFile>()
            .Property(tf => tf.UploadedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure relationship: TournamentFile -> Tournament
        modelBuilder.Entity<TournamentFile>()
            .HasOne(tf => tf.Tournament)
            .WithMany(t => t.Files)
            .HasForeignKey(tf => tf.TournamentId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure NodaTime LocalDate conversions for TournamentWeekDate
        modelBuilder.Entity<TournamentWeekDate>()
            .Property(twd => twd.StartDate)
            .HasConversion(
                date => NodaTime.Text.LocalDatePattern.Iso.Format(date),
                str => NodaTime.Text.LocalDatePattern.Iso.Parse(str).Value);

        modelBuilder.Entity<TournamentWeekDate>()
            .Property(twd => twd.EndDate)
            .HasConversion(
                date => NodaTime.Text.LocalDatePattern.Iso.Format(date),
                str => NodaTime.Text.LocalDatePattern.Iso.Parse(str).Value);

        // Configure relationship: TournamentWeekDate -> Tournament
        modelBuilder.Entity<TournamentWeekDate>()
            .HasOne(twd => twd.Tournament)
            .WithMany(t => t.WeekDates)
            .HasForeignKey(twd => twd.TournamentId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure TournamentImageIndex entity
        modelBuilder.Entity<TournamentImageIndex>()
            .HasKey(tii => tii.Id);

        modelBuilder.Entity<TournamentImageIndex>()
            .HasIndex(tii => tii.FolderPath);

        modelBuilder.Entity<TournamentImageIndex>()
            .HasIndex(tii => new { tii.FolderPath, tii.FileName })
            .IsUnique();

        // Configure NodaTime Instant conversions for TournamentImageIndex
        modelBuilder.Entity<TournamentImageIndex>()
            .Property(tii => tii.IndexedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        modelBuilder.Entity<TournamentImageIndex>()
            .Property(tii => tii.FileLastModified)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure NodaTime Instant conversion for TournamentMatchFile
        modelBuilder.Entity<TournamentMatchFile>()
            .Property(tmf => tmf.UploadedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure relationship: TournamentMatchFile -> TournamentMatch
        modelBuilder.Entity<TournamentMatchFile>()
            .HasOne(tmf => tmf.Match)
            .WithMany(tm => tm.Files)
            .HasForeignKey(tmf => tmf.MatchId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure NodaTime Instant conversions for TournamentMatchComment
        modelBuilder.Entity<TournamentMatchComment>()
            .Property(tmc => tmc.CreatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        modelBuilder.Entity<TournamentMatchComment>()
            .Property(tmc => tmc.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure relationship: TournamentMatchComment -> TournamentMatch
        modelBuilder.Entity<TournamentMatchComment>()
            .HasOne(tmc => tmc.Match)
            .WithMany(tm => tm.Comments)
            .HasForeignKey(tmc => tmc.MatchId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure relationship: TournamentMatchComment -> User
        modelBuilder.Entity<TournamentMatchComment>()
            .HasOne(tmc => tmc.CreatedByUser)
            .WithMany()
            .HasForeignKey(tmc => tmc.CreatedByUserId)
            .OnDelete(DeleteBehavior.Restrict);

        // Configure TournamentPost entity
        modelBuilder.Entity<TournamentPost>()
            .HasKey(tp => tp.Id);

        modelBuilder.Entity<TournamentPost>()
            .HasIndex(tp => tp.TournamentId);

        // Composite index for efficient feed queries (TournamentId, Status, PublishAt)
        modelBuilder.Entity<TournamentPost>()
            .HasIndex(tp => new { tp.TournamentId, tp.Status, tp.PublishAt });

        modelBuilder.Entity<TournamentPost>()
            .HasIndex(tp => tp.CreatedAt);

        // Configure NodaTime Instant conversions for TournamentPost
        modelBuilder.Entity<TournamentPost>()
            .Property(tp => tp.PublishAt)
            .HasConversion(
                instant => instant.HasValue ? FormatInstant(instant.Value) : null,
                str => str != null ? ParseInstant(str) : null);

        modelBuilder.Entity<TournamentPost>()
            .Property(tp => tp.CreatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        modelBuilder.Entity<TournamentPost>()
            .Property(tp => tp.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure relationship: TournamentPost -> Tournament
        modelBuilder.Entity<TournamentPost>()
            .HasOne(tp => tp.Tournament)
            .WithMany(t => t.Posts)
            .HasForeignKey(tp => tp.TournamentId)
            .OnDelete(DeleteBehavior.Cascade);

        // Configure relationship: TournamentPost -> User (CreatedBy)
        modelBuilder.Entity<TournamentPost>()
            .HasOne(tp => tp.CreatedByUser)
            .WithMany()
            .HasForeignKey(tp => tp.CreatedByUserId)
            .OnDelete(DeleteBehavior.Restrict);

        // ============================================================
        // Pre-computed aggregate tables
        // ============================================================

        // Configure PlayerStatsMonthly entity (period-based aggregation)
        modelBuilder.Entity<PlayerStatsMonthly>()
            .HasKey(psm => new { psm.PlayerName, psm.Year, psm.Month });

        modelBuilder.Entity<PlayerStatsMonthly>()
            .HasIndex(psm => new { psm.Year, psm.Month });

        // Covering index for the year-wide "SUM(...) GROUP BY PlayerName" population scans behind
        // Wrapped ranks and percentiles. Without it SQLite seeks IX_Year_Month then builds a temp
        // b-tree for the GROUP BY; with it the whole aggregate is served from the index in
        // PlayerName order, no sorter and no table lookups.
        modelBuilder.Entity<PlayerStatsMonthly>()
            .HasIndex(psm => new
            {
                psm.Year,
                psm.PlayerName,
                psm.TotalScore,
                psm.TotalKills,
                psm.TotalRounds,
                psm.TotalDeaths,
                psm.TotalPlayTimeMinutes
            })
            .HasDatabaseName("IX_PlayerStatsMonthly_Year_PlayerName_Covering");

        modelBuilder.Entity<PlayerStatsMonthly>()
            .Property(psm => psm.FirstRoundTime)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        modelBuilder.Entity<PlayerStatsMonthly>()
            .Property(psm => psm.LastRoundTime)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        modelBuilder.Entity<PlayerStatsMonthly>()
            .Property(psm => psm.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure PlayerServerStats entity (weekly aggregation for leaderboards)
        modelBuilder.Entity<PlayerServerStats>()
            .HasKey(pss => new { pss.PlayerName, pss.ServerGuid, pss.Year, pss.Week });

        modelBuilder.Entity<PlayerServerStats>()
            .HasIndex(pss => pss.ServerGuid);

        modelBuilder.Entity<PlayerServerStats>()
            .HasIndex(pss => new { pss.Year, pss.Week });

        modelBuilder.Entity<PlayerServerStats>()
            .HasIndex(pss => new { pss.ServerGuid, pss.Year, pss.Week });

        // Covers the "which server does this player play on most" rollup the arcade roster
        // builds — SUM(TotalRounds) GROUP BY (PlayerName, ServerGuid) over the roster names.
        // The primary key already orders by (PlayerName, ServerGuid) so the grouping was free,
        // but TotalRounds is not in it, meaning one random row fetch per week per player: the
        // command reported 5ms and the reader took 2.13s to drain in production. Carrying
        // TotalRounds makes it index-only.
        modelBuilder.Entity<PlayerServerStats>()
            .HasIndex(pss => new { pss.PlayerName, pss.ServerGuid, pss.TotalRounds })
            .HasDatabaseName("IX_PlayerServerStats_PlayerName_ServerGuid_TotalRounds");

        modelBuilder.Entity<PlayerServerStats>()
            .Property(pss => pss.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure PlayerMapStats entity (period-based aggregation)
        modelBuilder.Entity<PlayerMapStats>()
            .HasKey(pms => new { pms.PlayerName, pms.MapName, pms.ServerGuid, pms.Year, pms.Month });

        modelBuilder.Entity<PlayerMapStats>()
            .HasIndex(pms => pms.MapName);

        modelBuilder.Entity<PlayerMapStats>()
            .HasIndex(pms => new { pms.Year, pms.Month });

        // Optimizes queries that filter by ServerGuid and MapName (e.g., top players per map)
        modelBuilder.Entity<PlayerMapStats>()
            .HasIndex(pms => new { pms.ServerGuid, pms.MapName });

        // Optimizes alias detection queries that filter by PlayerName and ServerGuid
        modelBuilder.Entity<PlayerMapStats>()
            .HasIndex(pms => new { pms.PlayerName, pms.ServerGuid, pms.Year, pms.Month });

        // Column order matters here: the per-player map aggregate filters
        // PlayerName/Year/ServerGuid and groups by MapName. Without an index in exactly that
        // shape SQLite prefers IX_ServerGuid_MapName - because it makes the GROUP BY free - and
        // then seeks on ServerGuid='' (the global sentinel, i.e. most of the table), ignoring
        // PlayerName entirely and scanning millions of rows for one player. Measured at ~4.4s
        // per player before, sub-millisecond after.
        modelBuilder.Entity<PlayerMapStats>()
            .HasIndex(pms => new { pms.PlayerName, pms.Year, pms.ServerGuid, pms.MapName })
            .HasDatabaseName("IX_PlayerMapStats_PlayerName_Year_ServerGuid_MapName");

        // Covering index for the map-rankings query behind
        // /stats/data-explorer/players/{name}/maps. To report one player's rank it ranks
        // every player on every map that player has touched — 607,689 of 1.46M rows for a
        // typical player — so the cost is set by the dataset, not by the player. It cannot
        // be indexed away, but it can be kept off the table: IX_PlayerMapStats_MapName is
        // not covering, so each of those rows was a random row fetch, which is what hurts
        // on the network volume.
        //
        // Column order is deliberate. Leading MapName serves the WHERE; MapName,
        // ServerGuid, PlayerName then match the GROUP BY exactly, so SQLite drops the
        // "USE TEMP B-TREE FOR GROUP BY" step as well. Measured on a copy of production
        // PlayerMapStats, fully warm (so the I/O saving is not even represented):
        //   before  1.029s total, 0.25s system
        //   after   0.434s total, 0.02s system
        modelBuilder.Entity<PlayerMapStats>()
            .HasIndex(pms => new { pms.MapName, pms.ServerGuid, pms.PlayerName, pms.Year, pms.Month, pms.TotalScore })
            .HasDatabaseName("IX_PlayerMapStats_MapRanking_Covering");

        // Covering index for GET /stats/data-explorer/servers/{guid}/maps/{map}.
        // IX_PlayerMapStats_ServerGuid_MapName seeks the pair but is not covering,
        // so each player-month is a random row fetch (17.5s on MoonGamers bocage).
        // Leading ServerGuid+MapName matches the WHERE; Year/Month then the cutoff
        // OR; the SUM columns keep GROUP BY PlayerName off the table.
        modelBuilder.Entity<PlayerMapStats>()
            .HasIndex(pms => new
            {
                pms.ServerGuid,
                pms.MapName,
                pms.Year,
                pms.Month,
                pms.PlayerName,
                pms.TotalScore,
                pms.TotalKills,
                pms.TotalDeaths,
                pms.TotalRounds,
                pms.TotalPlayTimeMinutes
            })
            .HasDatabaseName("IX_PlayerMapStats_ServerMap_Leaderboard");

        modelBuilder.Entity<PlayerMapStats>()
            .Property(pms => pms.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure PlayerTeamMapStats (the service record's per-team monthly aggregate).
        // PlayerName leads the key so one player's career is one range, and Year/Month
        // follow so the hourly refresh can replace a player's month in place.
        modelBuilder.Entity<PlayerTeamMapStats>()
            .HasKey(s => new { s.PlayerName, s.Year, s.Month, s.ServerGuid, s.MapName, s.TeamLabel });

        // A backfill or a month's finalisation replaces the whole month.
        modelBuilder.Entity<PlayerTeamMapStats>()
            .HasIndex(s => new { s.Year, s.Month });

        modelBuilder.Entity<PlayerTeamMapStats>()
            .Property(s => s.FirstSessionStart)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        modelBuilder.Entity<PlayerTeamMapStats>()
            .Property(s => s.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure PlayerBestScore entity
        modelBuilder.Entity<PlayerBestScore>()
            .HasKey(pbs => new { pbs.PlayerName, pbs.Period, pbs.Rank });

        modelBuilder.Entity<PlayerBestScore>()
            .Property(pbs => pbs.RoundEndTime)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure ServerOnlineCount entity
        modelBuilder.Entity<ServerOnlineCount>()
            .HasKey(soc => new { soc.ServerGuid, soc.HourTimestamp });

        modelBuilder.Entity<ServerOnlineCount>()
            .HasIndex(soc => soc.HourTimestamp);

        modelBuilder.Entity<ServerOnlineCount>()
            .HasIndex(soc => new { soc.Game, soc.HourTimestamp });

        modelBuilder.Entity<ServerOnlineCount>()
            .Property(soc => soc.HourTimestamp)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure ServerHourlyPattern entity
        modelBuilder.Entity<ServerHourlyPattern>()
            .HasKey(shp => new { shp.ServerGuid, shp.DayOfWeek, shp.HourOfDay });

        modelBuilder.Entity<ServerHourlyPattern>()
            .Property(shp => shp.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure HourlyPlayerPrediction entity
        modelBuilder.Entity<HourlyPlayerPrediction>()
            .HasKey(hpp => new { hpp.Game, hpp.DayOfWeek, hpp.HourOfDay });

        modelBuilder.Entity<HourlyPlayerPrediction>()
            .Property(hpp => hpp.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure HourlyActivityPattern entity
        modelBuilder.Entity<HourlyActivityPattern>()
            .HasKey(hap => new { hap.Game, hap.DayOfWeek, hap.HourOfDay });

        modelBuilder.Entity<HourlyActivityPattern>()
            .Property(hap => hap.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure MapGlobalAverage entity
        modelBuilder.Entity<MapGlobalAverage>()
            .HasKey(mga => new { mga.MapName, mga.ServerGuid });

        modelBuilder.Entity<MapGlobalAverage>()
            .Property(mga => mga.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure ServerMapStats entity (monthly server map aggregation)
        modelBuilder.Entity<ServerMapStats>()
            .HasKey(sms => new { sms.ServerGuid, sms.MapName, sms.Year, sms.Month });

        modelBuilder.Entity<ServerMapStats>()
            .HasIndex(sms => sms.ServerGuid);

        modelBuilder.Entity<ServerMapStats>()
            .HasIndex(sms => new { sms.ServerGuid, sms.Year, sms.Month });

        modelBuilder.Entity<ServerMapStats>()
            .Property(sms => sms.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure MapServerHourlyPattern entity (map activity heatmap data per server)
        modelBuilder.Entity<MapServerHourlyPattern>()
            .HasKey(mhp => new { mhp.ServerGuid, mhp.MapName, mhp.Game, mhp.DayOfWeek, mhp.HourOfDay });

        modelBuilder.Entity<MapServerHourlyPattern>()
            .HasIndex(mhp => new { mhp.MapName, mhp.Game });

        modelBuilder.Entity<MapServerHourlyPattern>()
            .Property(mhp => mhp.UpdatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure PlayerAchievement entity
        modelBuilder.Entity<PlayerAchievement>()
            .HasKey(pa => pa.Id);

        modelBuilder.Entity<PlayerAchievement>()
            .HasIndex(pa => new { pa.PlayerName, pa.AchievementId, pa.AchievedAt })
            .IsUnique();

        modelBuilder.Entity<PlayerAchievement>()
            .HasIndex(pa => new { pa.PlayerName, pa.AchievedAt });

        modelBuilder.Entity<PlayerAchievement>()
            .HasIndex(pa => pa.AchievementType);

        modelBuilder.Entity<PlayerAchievement>()
            .HasIndex(pa => pa.AchievementId);

        modelBuilder.Entity<PlayerAchievement>()
            .HasIndex(pa => pa.ServerGuid);

        modelBuilder.Entity<PlayerAchievement>()
            .HasIndex(pa => pa.MapName);

        modelBuilder.Entity<PlayerAchievement>()
            .HasIndex(pa => pa.AchievedAt);

        // Serves the year-wide round_placement tally that Wrapped's placement ranks are built
        // from. Column order follows that query exactly: seek on AchievementType, then already
        // grouped by (ServerGuid, PlayerName) so no temp b-tree, and covering so AchievedAt is
        // filtered without touching the table. Measured 85ms -> 21ms over 240k placements.
        modelBuilder.Entity<PlayerAchievement>()
            .HasIndex(pa => new { pa.AchievementType, pa.ServerGuid, pa.PlayerName, pa.AchievedAt })
            .HasDatabaseName("IX_PlayerAchievements_AchievementType_ServerGuid_PlayerName_AchievedAt");

        // Note: the kill-streak leaderboard scan needs no new index. It was slow because
        // LIKE 'kill\_streak\_%' can't use one at all; rewritten as a range over AchievementId it
        // uses the existing IX_PlayerAchievements_AchievementId (measured 156ms -> 6ms).

        // Serves the arcade trivia leader tallies in
        // ArcadeService.AddPlayerAchievementTriviaQuestionsAsync, all shaped
        // "AchievementType = ? AND PlayerName IN (150 roster names) GROUP BY PlayerName".
        // The index above cannot help them: ServerGuid sits at position 2 and these queries
        // don't constrain it, so PlayerName is unreachable for seeking and the planner falls
        // back to walking every row of the type. Four such queries cost 6.8s of a 29.2s
        // request in production. Leading (AchievementType, PlayerName) makes each roster name
        // a seek; AchievementId is carried so the round_placement_1 variant filters and the
        // COUNT(*) aggregates complete without ever visiting the table.
        modelBuilder.Entity<PlayerAchievement>()
            .HasIndex(pa => new { pa.AchievementType, pa.PlayerName, pa.AchievementId })
            .HasDatabaseName("IX_PlayerAchievements_AchievementType_PlayerName_AchievementId");

        // Covers ArcadeService.LoadSignatureBadgesAsync — one badge per roster player.
        // AchievementName appears in no other index, so the lookup had to fetch the table row
        // for every achievement the roster had ever earned. Measured twice in production:
        // 12.04s of a 29.2s trivia request on the global path, 8.57s of an 11.2s higher-lower
        // request on the server path.
        //
        // ServerGuid sits in the middle because the server-scoped variant filters
        // "ServerGuid = @guid OR ServerGuid = ''". Leaving it out of the index — as the first
        // attempt did — means SQLite seeks PlayerName and then fetches a table row per
        // candidate purely to test that predicate, which is exactly the cost being removed.
        // With it, the two ServerGuid values are two seeks per player and nothing touches the
        // table. The unfiltered global callers still seek on PlayerName alone and scan a
        // covering range.
        modelBuilder.Entity<PlayerAchievement>()
            .HasIndex(pa => new { pa.PlayerName, pa.ServerGuid, pa.AchievementName })
            .HasDatabaseName("IX_PlayerAchievements_PlayerName_ServerGuid_AchievementName");

        // Supports the Wrapped "Relations" lookup (WrappedService), which joins/filters
        // PlayerAchievements by (RoundId, PlayerName) to find who won a given round. Without
        // this, that join falls back to a full table scan since no other index covers RoundId.
        modelBuilder.Entity<PlayerAchievement>()
            .HasIndex(pa => new { pa.RoundId, pa.PlayerName });

        modelBuilder.Entity<PlayerAchievement>()
            .Property(pa => pa.AchievedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        modelBuilder.Entity<PlayerAchievement>()
            .Property(pa => pa.ProcessedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        modelBuilder.Entity<PlayerAchievement>()
            .Property(pa => pa.Version)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure ServerWrappedCache entity
        modelBuilder.Entity<ServerWrappedCache>()
            .HasKey(c => new { c.ServerGuid, c.Year });

        modelBuilder.Entity<ServerWrappedCache>()
            .Property(c => c.CalculatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure PlayerWrappedCache entity
        modelBuilder.Entity<PlayerWrappedCache>()
            .HasKey(c => new { c.PlayerName, c.ServerGuid, c.Year });

        modelBuilder.Entity<PlayerWrappedCache>()
            .Property(c => c.CalculatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // ============================================================
        // Admin data management entities
        // ============================================================

        // Configure AdminPin entity
        modelBuilder.Entity<AdminPin>()
            .HasKey(ap => ap.Id);

        modelBuilder.Entity<AdminPin>()
            .Property(ap => ap.CreatedAt)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        modelBuilder.Entity<AdminPin>()
            .Property(ap => ap.LastUsedAt)
            .HasConversion(
                instant => instant.HasValue ? FormatInstant(instant.Value) : null,
                str => str != null ? ParseInstant(str) : null);

        // Configure AdminAuditLog entity
        modelBuilder.Entity<AdminAuditLog>()
            .HasKey(al => al.Id);

        modelBuilder.Entity<AdminAuditLog>()
            .HasIndex(al => new { al.AdminEmail, al.Timestamp });

        modelBuilder.Entity<AdminAuditLog>()
            .HasIndex(al => al.Timestamp);

        modelBuilder.Entity<AdminAuditLog>()
            .Property(al => al.Timestamp)
            .HasConversion(
                instant => FormatInstant(instant),
                str => ParseInstant(str));

        // Configure AppData entity (KVP for app-level data, e.g. site_notice)
        modelBuilder.Entity<AppData>()
            .ToTable("app_data");
        modelBuilder.Entity<AppData>()
            .HasKey(a => a.Id);

        // Configure UserApiKey entity
        modelBuilder.Entity<api.Data.Entities.UserApiKey>(entity =>
        {
            entity.HasKey(k => k.Id);
            entity.HasIndex(k => k.KeyHash).IsUnique();
            entity.HasIndex(k => k.UserId);
            entity.HasOne(k => k.User)
                .WithMany()
                .HasForeignKey(k => k.UserId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        // Configure AIChatFeedback entity
        modelBuilder.Entity<AIChatFeedback>()
            .HasKey(f => f.Id);

        modelBuilder.Entity<AIChatFeedback>()
            .HasIndex(f => f.CreatedAt);

        modelBuilder.Entity<AIChatFeedback>()
            .HasIndex(f => f.IsPositive);

        // Configure PlayerComment entity
        modelBuilder.Entity<PlayerComment>()
            .HasKey(c => c.Id);

        modelBuilder.Entity<PlayerComment>()
            .HasIndex(c => c.PlayerName);

        modelBuilder.Entity<PlayerComment>()
            .HasIndex(c => c.CreatedAt);

        modelBuilder.Entity<PlayerComment>()
            .Property(c => c.CreatedAt)
            .HasConversion(
                v => FormatInstant(v),
                v => ParseInstant(v));

        modelBuilder.Entity<PlayerComment>()
            .Property(c => c.UpdatedAt)
            .HasConversion(
                v => FormatInstant(v),
                v => ParseInstant(v));

        modelBuilder.Entity<PlayerComment>()
            .HasOne(c => c.Author)
            .WithMany()
            .HasForeignKey(c => c.AuthorUserId);

        // Configure ServerComment entity
        modelBuilder.Entity<ServerComment>()
            .HasKey(c => c.Id);

        modelBuilder.Entity<ServerComment>()
            .HasIndex(c => c.ServerName);

        modelBuilder.Entity<ServerComment>()
            .HasIndex(c => c.CreatedAt);

        modelBuilder.Entity<ServerComment>()
            .Property(c => c.CreatedAt)
            .HasConversion(
                v => FormatInstant(v),
                v => ParseInstant(v));

        modelBuilder.Entity<ServerComment>()
            .Property(c => c.UpdatedAt)
            .HasConversion(
                v => FormatInstant(v),
                v => ParseInstant(v));

        modelBuilder.Entity<ServerComment>()
            .HasOne(c => c.Author)
            .WithMany()
            .HasForeignKey(c => c.AuthorUserId);

        // Configure TournamentComment entity
        modelBuilder.Entity<TournamentComment>()
            .HasKey(c => c.Id);

        modelBuilder.Entity<TournamentComment>()
            .HasIndex(c => new { c.TournamentId, c.MatchId, c.CreatedAt });

        modelBuilder.Entity<TournamentComment>()
            .Property(c => c.CreatedAt)
            .HasConversion(
                v => FormatInstant(v),
                v => ParseInstant(v));

        modelBuilder.Entity<TournamentComment>()
            .Property(c => c.UpdatedAt)
            .HasConversion(
                v => FormatInstant(v),
                v => ParseInstant(v));

        modelBuilder.Entity<TournamentComment>()
            .HasOne(c => c.Tournament)
            .WithMany()
            .HasForeignKey(c => c.TournamentId)
            .OnDelete(DeleteBehavior.Cascade);

        modelBuilder.Entity<TournamentComment>()
            .HasOne(c => c.Match)
            .WithMany()
            .HasForeignKey(c => c.MatchId)
            .OnDelete(DeleteBehavior.Cascade);

        modelBuilder.Entity<TournamentComment>()
            .HasOne(c => c.Author)
            .WithMany()
            .HasForeignKey(c => c.AuthorUserId)
            .OnDelete(DeleteBehavior.Restrict);

        modelBuilder.Entity<TournamentComment>()
            .HasOne(c => c.ParentComment)
            .WithMany()
            .HasForeignKey(c => c.ParentCommentId)
            .OnDelete(DeleteBehavior.Restrict);

        ConfigureRecordings(modelBuilder);
        ConfigureShorts(modelBuilder);
        ConfigureGameProfiles(modelBuilder);
        ConfigureAppSignIn(modelBuilder);
        ConfigureGameSignIn(modelBuilder);
    }

    /// <summary>The game's device-code sign-in and its tokens (features/game-sign-in). Only
    /// hashes of the codes and tokens are stored; both go with the user.</summary>
    private static void ConfigureGameSignIn(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<api.GameSignIn.Models.GameDeviceCode>(code =>
        {
            code.HasKey(c => c.Id);
            code.HasIndex(c => c.DeviceCodeHash).IsUnique();
            code.HasIndex(c => c.UserCodeHash).IsUnique();
            code.HasIndex(c => c.UserId);
            code.Property(c => c.DeviceCodeHash).HasMaxLength(64);
            code.Property(c => c.UserCodeHash).HasMaxLength(64);
            code.Property(c => c.Device).HasMaxLength(64);
            code.Property(c => c.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            code.Property(c => c.ExpiresAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            code.Property(c => c.LastPolledAt).HasConversion(
                v => v.HasValue ? FormatInstant(v.Value) : null,
                v => v != null ? ParseInstant(v) : null);
            code.Property(c => c.ApprovedAt).HasConversion(
                v => v.HasValue ? FormatInstant(v.Value) : null,
                v => v != null ? ParseInstant(v) : null);
            code.Property(c => c.DeniedAt).HasConversion(
                v => v.HasValue ? FormatInstant(v.Value) : null,
                v => v != null ? ParseInstant(v) : null);
            code.Property(c => c.ClaimedAt).HasConversion(
                v => v.HasValue ? FormatInstant(v.Value) : null,
                v => v != null ? ParseInstant(v) : null);
            code.HasOne(c => c.User)
                .WithMany()
                .HasForeignKey(c => c.UserId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<api.GameSignIn.Models.GameToken>(token =>
        {
            token.HasKey(t => t.Id);
            token.HasIndex(t => t.TokenHash).IsUnique();
            token.HasIndex(t => t.UserId);
            token.Property(t => t.TokenHash).HasMaxLength(64);
            token.Property(t => t.Device).HasMaxLength(64);
            token.Property(t => t.Scope).HasMaxLength(128);
            token.Property(t => t.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            token.Property(t => t.LastUsedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            token.Property(t => t.RevokedAt).HasConversion(
                v => v.HasValue ? FormatInstant(v.Value) : null,
                v => v != null ? ParseInstant(v) : null);
            token.HasOne(t => t.User)
                .WithMany()
                .HasForeignKey(t => t.UserId)
                .OnDelete(DeleteBehavior.Cascade);
        });
    }

    /// <summary>The one-time codes the browser hand-off mints for an app (features/app-sign-in).
    /// Only the code's hash is stored; the row goes with the user.</summary>
    private static void ConfigureAppSignIn(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<api.AppSignIn.Models.AppAuthorizationCode>(code =>
        {
            code.HasKey(c => c.Id);
            code.HasIndex(c => c.CodeHash).IsUnique();
            code.HasIndex(c => c.UserId);
            code.Property(c => c.CodeHash).HasMaxLength(64);
            code.Property(c => c.Client).HasMaxLength(32);
            code.Property(c => c.Device).HasMaxLength(64);
            code.Property(c => c.RedirectUri).HasMaxLength(64);
            code.Property(c => c.CodeChallenge).HasMaxLength(64);
            code.Property(c => c.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            code.Property(c => c.ExpiresAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            code.Property(c => c.UsedAt).HasConversion(
                v => v.HasValue ? FormatInstant(v.Value) : null,
                v => v != null ? ParseInstant(v) : null);
            code.HasOne(c => c.User)
                .WithMany()
                .HasForeignKey(c => c.UserId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<api.Auth.Models.PasswordResetToken>(token =>
        {
            token.HasKey(t => t.Id);
            token.HasIndex(t => t.TokenHash).IsUnique();
            token.HasIndex(t => t.UserId);
            token.Property(t => t.TokenHash).HasMaxLength(64);
            token.Property(t => t.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            token.Property(t => t.ExpiresAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            token.Property(t => t.UsedAt).HasConversion(
                v => v.HasValue ? FormatInstant(v.Value) : null,
                v => v != null ? ParseInstant(v) : null);
            token.HasOne(t => t.User)
                .WithMany()
                .HasForeignKey(t => t.UserId)
                .OnDelete(DeleteBehavior.Cascade);
        });
    }

    /// <summary>An account's BF1942 profiles (features/game-profiles): one row each, unique by
    /// name per user regardless of case, gone with the user.</summary>
    private static void ConfigureGameProfiles(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<GameProfile>(profile =>
        {
            profile.HasKey(p => p.Id);
            profile.HasIndex(p => new { p.UserId, p.NormalizedName }).IsUnique();
            profile.Property(p => p.Name).HasMaxLength(64);
            profile.Property(p => p.NormalizedName).HasMaxLength(64);
            profile.Property(p => p.JoinName).HasMaxLength(GameProfileRules.MaxJoinNameLength);
            profile.Property(p => p.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            profile.Property(p => p.UpdatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            profile.HasOne(p => p.User)
                .WithMany()
                .HasForeignKey(p => p.UserId)
                .OnDelete(DeleteBehavior.Cascade);
        });
    }

    /// <summary>The REPLAY feed's tables (features/replay-feed). The feed pages by id, not by
    /// CreatedAt: ExtendedIso strings vary in their fractional digits and do not sort.</summary>
    private static void ConfigureRecordings(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<Recording>(recording =>
        {
            recording.HasKey(r => r.Id);
            recording.HasIndex(r => r.Slug).IsUnique();
            recording.HasIndex(r => r.ContentHash).IsUnique();
            recording.HasIndex(r => new { r.FileMissing, r.Id });
            recording.HasIndex(r => new { r.FileMissing, r.ViewCount, r.Id });
            recording.HasIndex(r => r.UploaderUserId);
            // A round's recordings, and the candidates for a new one's (features/replay-feed, "Rounds").
            recording.HasIndex(r => r.RoundId);
            recording.HasIndex(r => new { r.Level, r.Mod, r.GameMode, r.ServerName, r.RecordedLocal });
            // A server's and an uploader's recordings, and the cards they are on (RoundId, and
            // Id as the rowid), without reading a row (features/replay-on-stats-pages).
            recording.HasIndex(r => new { r.ServerName, r.FileMissing, r.RoundId });
            recording.HasIndex(r => new { r.UploaderName, r.FileMissing, r.RoundId });
            // The feed narrowed to server or client recordings, and the rows the file check
            // has yet to read a source from (features/recording-source).
            recording.HasIndex(r => new { r.Source, r.FileMissing, r.RoundId });
            // Each game's own (features/bfv-through-bfstats): its feed, its rounds and its storage.
            recording.Property(r => r.Game).HasMaxLength(api.Recordings.RecordingGames.MaxLength).HasDefaultValue(api.Recordings.RecordingGames.Bf1942);
            recording.HasIndex(r => new { r.Game, r.FileMissing, r.Id });
            // A round's recordings in the feed, from the index alone: what the card triggers
            // (RecordingCards) read for each card they work out again.
            recording.HasIndex(r => new { r.FileMissing, r.RoundId, r.ViewCount });
            // A bfstats.io round's recordings: its report and the round lists (features/recording-stats-round).
            recording.HasIndex(r => r.StatsRoundId);
            // Writes to a recording move the feed's cards and counts (features/replay-feed, "Scale").
            recording.ToTable(table =>
            {
                foreach (var trigger in api.Recordings.RecordingCards.RecordingTriggers) table.HasTrigger(trigger);
            });
            recording.Property(r => r.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            recording.Property(r => r.UpdatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            recording.Property(r => r.StatsRoundCheckedAt).HasConversion(
                v => v.HasValue ? FormatInstant(v.Value) : null,
                v => v != null ? ParseInstant(v) : null);
            recording.HasOne(r => r.Uploader)
                .WithMany()
                .HasForeignKey(r => r.UploaderUserId)
                .OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<RecordingComment>(comment =>
        {
            comment.HasKey(c => c.Id);
            comment.HasIndex(c => new { c.RecordingId, c.Id });
            comment.Property(c => c.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            comment.HasOne(c => c.Recording)
                .WithMany()
                .HasForeignKey(c => c.RecordingId)
                .OnDelete(DeleteBehavior.Cascade);
            comment.HasOne(c => c.Author)
                .WithMany()
                .HasForeignKey(c => c.AuthorUserId)
                .OnDelete(DeleteBehavior.Restrict);
        });

        // A creator's edit of a clip, opened from a link (features/replay-creator-view,
        // "Sharing an edit"): found by its code; gone with its recording.
        modelBuilder.Entity<RecordingEdit>(edit =>
        {
            edit.HasKey(e => e.Id);
            edit.HasIndex(e => e.Code).IsUnique();
            edit.HasIndex(e => e.RecordingId);
            edit.Property(e => e.Code).HasMaxLength(16);
            edit.Property(e => e.Name).HasMaxLength(api.Recordings.RecordingEditService.MaxName);
            edit.Property(e => e.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            edit.HasOne(e => e.Recording)
                .WithMany()
                .HasForeignKey(e => e.RecordingId)
                .OnDelete(DeleteBehavior.Cascade);
            edit.HasOne(e => e.Author)
                .WithMany()
                .HasForeignKey(e => e.AuthorUserId)
                .OnDelete(DeleteBehavior.Restrict);
        });

        // A comment's likes and reactions (features/replay-feed, "Likes and reactions"): one row
        // per account and kind. The key leads with the comment, which is how a page reads them.
        modelBuilder.Entity<RecordingCommentReaction>(reaction =>
        {
            reaction.HasKey(r => new { r.CommentId, r.UserId, r.Kind });
            reaction.HasIndex(r => r.UserId);
            reaction.Property(r => r.Kind).HasMaxLength(16);
            reaction.Property(r => r.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            reaction.HasOne(r => r.Comment)
                .WithMany()
                .HasForeignKey(r => r.CommentId)
                .OnDelete(DeleteBehavior.Cascade);
            reaction.HasOne(r => r.User)
                .WithMany()
                .HasForeignKey(r => r.UserId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<RecordingView>(view =>
        {
            view.HasKey(v => v.Id);
            view.HasIndex(v => new { v.RecordingId, v.ViewerKey }).IsUnique();
            view.Property(v => v.LastCountedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            view.HasOne(v => v.Recording)
                .WithMany()
                .HasForeignKey(v => v.RecordingId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        // Their own small tables, so the feed's queries never load a fingerprint's bytes.
        modelBuilder.Entity<RecordingFingerprint>(fingerprint =>
        {
            fingerprint.HasKey(f => f.RecordingId);
            fingerprint.Property(f => f.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            fingerprint.HasOne(f => f.Recording)
                .WithOne()
                .HasForeignKey<RecordingFingerprint>(f => f.RecordingId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<RecordingPlayer>(player =>
        {
            player.HasKey(p => new { p.RecordingId, p.PlayerName });
            // The rounds a player played in (features/replay-on-stats-pages).
            player.HasIndex(p => p.PlayerName);
            player.HasOne(p => p.Recording)
                .WithMany(r => r.Players)
                .HasForeignKey(p => p.RecordingId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        // The whole feed's cards and counts, kept by triggers (api.Recordings.RecordingCards).
        modelBuilder.Entity<RecordingCard>(card =>
        {
            card.HasKey(c => c.CardKey);
            card.Property(c => c.CardKey).ValueGeneratedNever();
            // Each game's feed pages by its own index.
            card.Property(c => c.Game).HasMaxLength(api.Recordings.RecordingGames.MaxLength);
            card.HasIndex(c => new { c.Game, c.NewestId });
            card.HasIndex(c => new { c.Game, c.Views, c.NewestId });
            card.ToTable(table =>
            {
                foreach (var trigger in api.Recordings.RecordingCards.CardTriggers) table.HasTrigger(trigger);
            });
        });

        modelBuilder.Entity<RecordingCardName>(name =>
        {
            name.HasKey(n => new { n.CardKey, n.Kind, n.Name });
            name.Property(n => n.Game).HasMaxLength(api.Recordings.RecordingGames.MaxLength);
            name.ToTable(table =>
            {
                foreach (var trigger in api.Recordings.RecordingCards.NameTriggers) table.HasTrigger(trigger);
            });
        });

        modelBuilder.Entity<RecordingTally>(tally =>
        {
            tally.HasKey(t => new { t.Game, t.Kind, t.Name });
            tally.Property(t => t.Game).HasMaxLength(api.Recordings.RecordingGames.MaxLength);
            // A game's busiest names first, then by name, without a sort.
            tally.HasIndex(t => new { t.Game, t.Kind, t.Count, t.Name }).IsDescending(false, false, true, false);
        });

        modelBuilder.Entity<RecordingRoundLink>(link =>
        {
            link.HasKey(l => l.Id);
            link.HasIndex(l => new { l.RecordingId, l.OtherRecordingId }).IsUnique();
            link.HasIndex(l => l.OtherRecordingId);
            link.Property(l => l.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            link.HasOne(l => l.Recording)
                .WithMany()
                .HasForeignKey(l => l.RecordingId)
                .OnDelete(DeleteBehavior.Cascade);
            link.HasOne(l => l.Other)
                .WithMany()
                .HasForeignKey(l => l.OtherRecordingId)
                .OnDelete(DeleteBehavior.Cascade);
        });
    }

    /// <summary>Replay Shorts (features/replay-shorts). The strip's window and order read
    /// CreatedAtMs: ExtendedIso strings do not sort.</summary>
    private static void ConfigureShorts(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<ReplayShort>(s =>
        {
            s.HasKey(x => x.Id);
            s.HasIndex(x => x.Slug).IsUnique();
            s.HasIndex(x => x.Key).IsUnique();
            s.HasIndex(x => x.RecordingSlug);
            s.HasIndex(x => x.CreatedAtMs);
            s.HasIndex(x => new { x.Views, x.CreatedAtMs });
            // Each game's own strip (features/bfv-through-bfstats).
            s.Property(x => x.Game).HasMaxLength(api.Recordings.RecordingGames.MaxLength).HasDefaultValue(api.Recordings.RecordingGames.Bf1942);
            s.HasIndex(x => new { x.Game, x.CreatedAtMs });
            s.Property(x => x.Slug).HasMaxLength(10);
            s.Property(x => x.RecordingSlug).HasMaxLength(10);
            s.Property(x => x.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            s.Property(x => x.PrunedAt).HasConversion(
                v => v.HasValue ? FormatInstant(v.Value) : null,
                v => v != null ? ParseInstant(v) : null);
        });

        modelBuilder.Entity<ReplayShortPlayer>(p =>
        {
            p.HasKey(x => x.Id);
            p.HasIndex(x => new { x.Name, x.ShortId });
            p.HasIndex(x => x.ShortId);
            p.Property(x => x.Role).HasMaxLength(8);
            p.HasOne(x => x.Short)
                .WithMany(x => x.Players)
                .HasForeignKey(x => x.ShortId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        // A Short's reactions and comments (features/replay-shorts, "Reactions and comments"):
        // gone with the Short. A reaction is one row per account and kind, keyed from the Short,
        // which is how the player reads them; a comment is read a page at a time, newest first.
        modelBuilder.Entity<ReplayShortReaction>(reaction =>
        {
            reaction.HasKey(r => new { r.ShortId, r.UserId, r.Kind });
            reaction.HasIndex(r => r.UserId);
            reaction.Property(r => r.Kind).HasMaxLength(16);
            reaction.Property(r => r.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            reaction.HasOne(r => r.Short)
                .WithMany()
                .HasForeignKey(r => r.ShortId)
                .OnDelete(DeleteBehavior.Cascade);
            reaction.HasOne(r => r.User)
                .WithMany()
                .HasForeignKey(r => r.UserId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<ReplayShortComment>(comment =>
        {
            comment.HasKey(c => c.Id);
            comment.HasIndex(c => new { c.ShortId, c.Id });
            comment.HasIndex(c => c.AuthorUserId);
            comment.Property(c => c.AuthorName).HasMaxLength(64);
            comment.Property(c => c.CreatedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            comment.HasOne(c => c.Short)
                .WithMany()
                .HasForeignKey(c => c.ShortId)
                .OnDelete(DeleteBehavior.Cascade);
            comment.HasOne(c => c.Author)
                .WithMany()
                .HasForeignKey(c => c.AuthorUserId)
                .OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<ReplayShortView>(view =>
        {
            view.HasKey(v => v.Id);
            view.HasIndex(v => new { v.ShortId, v.ViewerKey }).IsUnique();
            view.Property(v => v.LastCountedAt).HasConversion(v => FormatInstant(v), v => ParseInstant(v));
            view.HasOne(v => v.Short)
                .WithMany()
                .HasForeignKey(v => v.ShortId)
                .OnDelete(DeleteBehavior.Cascade);
        });
    }

    private static string FormatInstant(Instant instant) => InstantExtendedIsoPattern.Format(instant);

    private static Instant ParseInstant(string value)
    {
        // Handle empty strings from database corruption - treat as epoch (1970-01-01)
        if (string.IsNullOrWhiteSpace(value))
        {
            return Instant.FromUnixTimeSeconds(0);
        }

        var extended = InstantExtendedIsoPattern.Parse(value);
        if (extended.Success)
        {
            return extended.Value;
        }

        var legacy = LegacySqliteInstantPattern.Parse(value);
        if (legacy.Success)
        {
            return legacy.Value.InZoneLeniently(DateTimeZone.Utc).ToInstant();
        }

        if (DateTime.TryParse(
                value,
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                out var dateTime))
        {
            return Instant.FromDateTimeUtc(DateTime.SpecifyKind(dateTime, DateTimeKind.Utc));
        }

        throw new FormatException($"Unable to parse Instant value '{value}'");
    }
}

public class Player
{
    public string Name { get; set; } = "";
    public DateTime FirstSeen { get; set; }
    public DateTime LastSeen { get; set; }

    public int TotalPlayTimeMinutes { get; set; }

    public bool AiBot { get; set; }

    // Navigation property
    public List<PlayerSession> Sessions { get; set; } = [];
    public List<ServerPlayerRanking> PlayerRankings { get; set; } = [];
}

public class GameServer
{
    public string Guid { get; set; } = "";
    public string Name { get; set; } = "";
    public string Ip { get; set; } = "";
    public int Port { get; set; }
    public string GameId { get; set; } = "";
    public string Game { get; set; } = ""; // Standardized game type: bf1942

    // Server info fields from bflist API
    public int? MaxPlayers { get; set; }
    public int CurrentNumPlayers { get; set; } = 0; // Current number of players online
    public string? MapName { get; set; }
    public string? JoinLink { get; set; }

    // Current map being played (updated from active player sessions)
    public string? CurrentMap { get; set; }

    // Online status tracking
    public bool IsOnline { get; set; } = true;
    public DateTime LastSeenTime { get; set; } = DateTime.UtcNow;

    // GeoLocation fields (populated via ipinfo.io lookup when IP changes or no geolocation is stored)
    public string? Country { get; set; }
    public string? Region { get; set; }
    public string? City { get; set; }
    public string? Loc { get; set; } // latitude,longitude
    public string? Timezone { get; set; }
    public string? Org { get; set; } // ASN/Org info
    public string? Postal { get; set; }
    public DateTime? GeoLookupDate { get; set; } // When this lookup was performed

    // Community links
    public string? DiscordUrl { get; set; }
    public string? ForumUrl { get; set; }

    // Navigation property
    public List<PlayerSession> Sessions { get; set; } = [];
    public List<ServerPlayerRanking> PlayerRankings { get; set; } = [];
}

public class PlayerSession
{
    public int SessionId { get; set; } // Auto-incremented
    public string PlayerName { get; set; } = "";
    public string ServerGuid { get; set; } = "";
    public DateTime StartTime { get; set; }
    public DateTime LastSeenTime { get; set; }
    public bool IsActive { get; set; } // True if session is ongoing
    public int ObservationCount { get; set; } // Number of times player was observed in this session
    public int TotalScore { get; set; } // Can track highest score or final score
    public int TotalKills { get; set; }
    public int TotalDeaths { get; set; }
    public string MapName { get; set; } = "";
    public string GameType { get; set; } = "";
    public string? RoundId { get; set; }

    /// <summary>True when an admin has soft-deleted this session (round marked deleted). Excluded from aggregates.</summary>
    public bool IsDeleted { get; set; }

    /// <summary>
    /// When this session's PLAYS_ON contribution was last written to Neo4j.
    /// Null means pending. Set exactly once by the incremental sync so a completed
    /// session contributes to PLAYS_ON.sessionCount at most one time, ever.
    /// </summary>
    public DateTime? SyncedToNeo4jAt { get; set; }

    // Current live state - updated with each observation for performance
    public int CurrentPing { get; set; } = 0;
    public int CurrentTeam { get; set; } = 1;
    public string CurrentTeamLabel { get; set; } = "";

    // Average ping for the session (calculated when session ends)
    public double? AveragePing { get; set; }

    // Navigation properties
    public Player Player { get; set; } = null!;
    public GameServer Server { get; set; } = null!;
    public List<PlayerObservation> Observations { get; set; } = new();
}

public class Round
{
    public string RoundId { get; set; } = ""; // PK (hash prefix)
    public string ServerGuid { get; set; } = "";
    public string ServerName { get; set; } = "";
    public string MapName { get; set; } = "";
    public string GameType { get; set; } = "";
    public DateTime StartTime { get; set; }
    public DateTime? EndTime { get; set; }
    public bool IsActive { get; set; }
    public int? DurationMinutes { get; set; }
    public int? ParticipantCount { get; set; }
    public int? Tickets1 { get; set; }
    public int? Tickets2 { get; set; }
    public string? Team1Label { get; set; }
    public string? Team2Label { get; set; }
    public int? RoundTimeRemain { get; set; }

    /// <summary>True when an admin has soft-deleted this round. Excluded from aggregates; achievements are removed.</summary>
    public bool IsDeleted { get; set; }

    /// <summary>
    /// When this round's co-play relationships were last written to Neo4j.
    /// Null means pending. Set exactly once by the incremental sync so a completed
    /// round contributes to PLAYED_WITH.sessionCount at most one time, ever.
    /// </summary>
    public DateTime? SyncedToNeo4jAt { get; set; }

    // Navigation properties
    public List<PlayerSession> Sessions { get; set; } = new();
    public GameServer? GameServer { get; set; } // Navigation property to GameServer
}

public class PlayerObservation
{
    public int ObservationId { get; set; }
    public int SessionId { get; set; } // Foreign key to PlayerSession
    public DateTime Timestamp { get; set; }
    public int Score { get; set; }
    public int Kills { get; set; }
    public int Deaths { get; set; }
    public int Ping { get; set; }

    public int Team { get; set; }
    public string TeamLabel { get; set; } = "";

    // Navigation property
    public PlayerSession Session { get; set; } = null!;
}

public class ServerPlayerRanking
{
    public int Id { get; set; }
    public string ServerGuid { get; set; } = "";
    public string PlayerName { get; set; } = "";
    public int Rank { get; set; }
    public int Year { get; set; }
    public int Month { get; set; }
    public int TotalScore { get; set; }
    public int TotalKills { get; set; }
    public int TotalDeaths { get; set; }
    public double KDRatio { get; set; }
    public int TotalPlayTimeMinutes { get; set; }

    // Navigation properties
    public GameServer Server { get; set; } = null!;
    public Player Player { get; set; } = null!;
}

public class User
{
    public int Id { get; set; }
    /// <summary>
    /// Identity + uniqueness column for every account kind. Discord users keep
    /// their real verified address. Password sign-ups store an EmailHashService
    /// HMAC instead — same column, same unique index, address never stored —
    /// or a per-user no-email sentinel when they skip the optional address.
    /// </summary>
    public string Email { get; set; } = "";
    /// <summary>
    /// Login name for password accounts. Null for Discord accounts, so the
    /// unique index never has to invent one for rows that don't log in by name.
    /// </summary>
    public string? Username { get; set; }
    /// <summary>PasswordHashService output; null for Discord accounts.</summary>
    public string? PasswordHash { get; set; }
    /// <summary>"discord" or "password". Existing rows backfilled to discord.</summary>
    public string AuthProvider { get; set; } = "discord";
    /// <summary>Assigned role: User (default), EarlyAdopter or Support. Admin is determined by email only, not stored here.</summary>
    public string? Role { get; set; }
    /// <summary>The site the account was made on, <see cref="api.Auth.SignUpSites"/>: <c>bfstats</c> or
    /// <c>bfv</c>. Null for accounts made before it was kept (bfstats.io's).</summary>
    public string? SignedUpVia { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime LastLoggedIn { get; set; }
    public bool IsActive { get; set; } = true;

    // Navigation properties for dashboard settings
    public List<UserPlayerName> PlayerNames { get; set; } = [];
    public List<UserFavoriteServer> FavoriteServers { get; set; } = [];
    public List<UserBuddy> Buddies { get; set; } = [];
}

public class RefreshToken
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public int UserId { get; set; }
    public string TokenHash { get; set; } = "";
    public DateTime ExpiresAt { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime? RevokedAt { get; set; }
    public string? ReplacedByTokenHash { get; set; }
    public string? IpAddress { get; set; }
    public string? UserAgent { get; set; }

    /// <summary>
    /// The app this token was issued to (features/app-sign-in), e.g. <c>bfstats-relay</c>;
    /// null for the site's own cookie sign-in. The cookie refresh refuses a token with a
    /// client and the app refresh refuses one without.
    /// </summary>
    public string? Client { get; set; }

    /// <summary>The device name the app sent at sign-in, shown in the Signed-in apps list.</summary>
    public string? Device { get; set; }

    /// <summary>One app sign-in: every token its rotations make carries the first one's id.
    /// Null for cookie tokens, which chain through <see cref="ReplacedByTokenHash"/> only.</summary>
    public Guid? FamilyId { get; set; }

    public User User { get; set; } = null!;
}

public class UserPlayerName
{
    public int Id { get; set; }
    public int UserId { get; set; }
    public string PlayerName { get; set; } = "";
    public DateTime CreatedAt { get; set; }

    // Navigation properties
    public User User { get; set; } = null!;
    // No Player navigation: PlayerName may not match any tracked Player row
    // (see OnModelCreating). Look Player rows up manually where needed.
}

public class UserFavoriteServer
{
    public int Id { get; set; }
    public int UserId { get; set; }
    public string ServerGuid { get; set; } = "";
    public DateTime CreatedAt { get; set; }

    // Navigation properties
    public User User { get; set; } = null!;
    public GameServer Server { get; set; } = null!;
}

public class UserBuddy
{
    public int Id { get; set; }
    public int UserId { get; set; }
    public string BuddyPlayerName { get; set; } = "";
    public DateTime CreatedAt { get; set; }

    // Navigation properties
    public User User { get; set; } = null!;
    public Player Player { get; set; } = null!;
}

public class TournamentTheme
{
    public int Id { get; set; }
    public string? BackgroundColour { get; set; } // Hex color (e.g., #RRGGBB or #RRGGBBAA)
    public string? TextColour { get; set; } // Hex color
    public string? AccentColour { get; set; } // Hex color

    // Navigation properties
    public Tournament Tournament { get; set; } = null!;
}

public class Tournament
{
    public int Id { get; set; }
    public string Name { get; set; } = "";
    public string? Slug { get; set; } // URL-friendly identifier, max 100 chars
    public string Organizer { get; set; } = ""; // References Player.Name
    public string Game { get; set; } = ""; // bf1942
    public Instant CreatedAt { get; set; }
    public int CreatedByUserId { get; set; }
    public string CreatedByUserEmail { get; set; } = "";
    public int? AnticipatedRoundCount { get; set; }
    public byte[]? HeroImage { get; set; }
    public string? HeroImageContentType { get; set; }
    public byte[]? CommunityLogo { get; set; }
    public string? CommunityLogoContentType { get; set; }
    public string? Rules { get; set; } // Markdown content for tournament rules
    public string? RegistrationRules { get; set; } // Markdown content for tournament registration rules
    public string? ServerGuid { get; set; }

    // Tournament status and configuration
    public string Status { get; set; } = "draft"; // draft, registration, open, closed
    public string? GameMode { get; set; } // Conquest, CTF, TDM, Coop, etc.

    // Public page layout version: 1 = legacy layout, 2 = league (v2) layout.
    // Existing tournaments stay on 1; new tournaments default to 2 at creation.
    public int LayoutVersion { get; set; } = 1;

    // Theme customisation
    public int? ThemeId { get; set; }

    // Community links
    public string? DiscordUrl { get; set; }
    public string? ForumUrl { get; set; }
    public string? YouTubeUrl { get; set; }

    public string? PromoVideoUrl { get; set; }
    public string? TwitchUrl { get; set; }

    // Navigation properties
    public User CreatedByUser { get; set; } = null!;
    public Player OrganizerPlayer { get; set; } = null!;
    public GameServer? Server { get; set; }
    public TournamentTheme? Theme { get; set; }
    public List<TournamentTeam> TournamentTeams { get; set; } = [];
    public List<TournamentMatch> TournamentMatches { get; set; } = [];
    public List<TournamentWeekDate> WeekDates { get; set; } = [];
    public List<TournamentFile> Files { get; set; } = [];
    public List<TournamentPost> Posts { get; set; } = [];
}


/// <summary>
/// Team recruitment status - controls whether new members can join
/// </summary>
public enum TeamRecruitmentStatus
{
    /// <summary>Team is open and accepting new members (full-time, backup, etc.)</summary>
    Open = 0,
    /// <summary>Team is not currently recruiting new members</summary>
    Closed = 1,
    /// <summary>Team is looking to establish a second/B team</summary>
    LookingForBTeam = 2
}


/// <summary>
/// Membership status for team players - whether their membership is approved by the leader
/// </summary>
public enum TeamMembershipStatus
{
    /// <summary>Player has joined but awaiting leader approval</summary>
    Pending = 0,
    /// <summary>Player membership is approved</summary>
    Approved = 1
}

public class TournamentTeam
{
    public int Id { get; set; }
    public int TournamentId { get; set; }
    public string Name { get; set; } = ""; // Team name (usually clan tag)
    public string? Tag { get; set; } // Short clan tag e.g. "[GGE]"
    public int? LeaderUserId { get; set; } // User who created/leads team
    public Instant CreatedAt { get; set; }

    /// <summary>
    /// Recruitment status - whether the team is accepting new members
    /// </summary>
    public TeamRecruitmentStatus RecruitmentStatus { get; set; } = TeamRecruitmentStatus.Open;

    // Navigation properties
    public Tournament Tournament { get; set; } = null!;
    public User? Leader { get; set; }
    public List<TournamentTeamPlayer> TeamPlayers { get; set; } = [];
}


public class TournamentMatch
{
    public int Id { get; set; }
    public int TournamentId { get; set; }
    public Instant ScheduledDate { get; set; }
    public int Team1Id { get; set; }
    public int Team2Id { get; set; }

    // Optional server reference - may not exist until tournament starts
    public string? ServerGuid { get; set; }
    public string? ServerName { get; set; } // Fallback if ServerGuid is null

    // Optional week/campaign identifier for ranking purposes
    public string? Week { get; set; }

    public Instant CreatedAt { get; set; }

    // Navigation properties
    public Tournament Tournament { get; set; } = null!;
    public TournamentTeam Team1 { get; set; } = null!;
    public TournamentTeam Team2 { get; set; } = null!;
    public GameServer? Server { get; set; }
    public List<TournamentMatchMap> Maps { get; set; } = [];
    public List<TournamentMatchFile> Files { get; set; } = [];
    public List<TournamentMatchComment> Comments { get; set; } = [];
}

public class TournamentMatchMap
{
    public int Id { get; set; }
    public int MatchId { get; set; }
    public string MapName { get; set; } = "";
    public int MapOrder { get; set; } // Sequence order for maps in the match (0-based). Note: MapName is NOT unique - same map can appear multiple times with different MapOrder values

    // Optional: Team that chose/assigned this map
    public int? TeamId { get; set; }

    // Optional: Reference to a tournament image for this map, e.g., "golden-gun/map1.png"
    public string? ImagePath { get; set; }

    // Navigation properties
    public TournamentMatch Match { get; set; } = null!;
    public TournamentTeam? Team { get; set; }
    public ICollection<TournamentMatchResult> MatchResults { get; set; } = new List<TournamentMatchResult>();
}

public class TournamentTeamPlayer
{
    public int Id { get; set; }
    public int TournamentTeamId { get; set; }
    public string PlayerName { get; set; } = ""; // References Player.Name

    // Self-service registration fields
    public int? UserId { get; set; } // Link to User if they joined themselves
    public bool IsTeamLeader { get; set; } = false;
    public bool RulesAcknowledged { get; set; } = false;
    public Instant? RulesAcknowledgedAt { get; set; }
    public Instant JoinedAt { get; set; }

    /// <summary>
    /// Membership status - whether the player is pending approval or approved
    /// </summary>
    public TeamMembershipStatus MembershipStatus { get; set; } = TeamMembershipStatus.Approved;

    // Navigation properties
    public TournamentTeam TournamentTeam { get; set; } = null!;
    public Player Player { get; set; } = null!;
    public User? User { get; set; }
}

public class TournamentMatchResult
{
    public int Id { get; set; }
    public int TournamentId { get; set; }
    public int MatchId { get; set; }
    public int MapId { get; set; }
    public string? RoundId { get; set; } // Now nullable - round is optional for manual entries
    public string? Week { get; set; } // Denormalized from TournamentMatch.Week

    // Tournament teams mapped to this result (can come from round or manual entry)
    public int? Team1Id { get; set; }
    public int? Team2Id { get; set; }
    public int? WinningTeamId { get; set; }

    // Ticket information (from Round or manually entered)
    public int Team1Tickets { get; set; }
    public int Team2Tickets { get; set; }

    // Timestamps
    public Instant CreatedAt { get; set; }
    public Instant UpdatedAt { get; set; }

    // Navigation properties
    public Tournament Tournament { get; set; } = null!;
    public TournamentMatch Match { get; set; } = null!;
    public TournamentMatchMap Map { get; set; } = null!;
    public Round? Round { get; set; } // Now nullable - can exist without a linked round
    public TournamentTeam? Team1 { get; set; }
    public TournamentTeam? Team2 { get; set; }
    public TournamentTeam? WinningTeam { get; set; }
}

public class TournamentTeamRanking
{
    public int Id { get; set; }
    public int TournamentId { get; set; }
    public int TeamId { get; set; }
    public string? Week { get; set; } // NULL = cumulative across all weeks

    // Aggregated statistics
    public int RoundsWon { get; set; }
    public int RoundsTied { get; set; }
    public int RoundsLost { get; set; }
    public int TicketDifferential { get; set; }

    // Match-level statistics
    public int MatchesPlayed { get; set; }
    public int Victories { get; set; }
    public int Ties { get; set; }
    public int Losses { get; set; }

    // Ticket statistics
    public int TicketsFor { get; set; }
    public int TicketsAgainst { get; set; }

    // Points (primary ranking metric = RoundsWon)
    public int Points { get; set; }

    // Calculated position in standings
    public int Rank { get; set; }

    // Timestamp
    public Instant UpdatedAt { get; set; }

    // Navigation properties
    public Tournament Tournament { get; set; } = null!;
    public TournamentTeam Team { get; set; } = null!;
}

public class TournamentWeekDate
{
    public int Id { get; set; }
    public int TournamentId { get; set; }
    public string? Week { get; set; } // "Week 1", "Week 2", or null for unweekly
    public LocalDate StartDate { get; set; }
    public LocalDate EndDate { get; set; }

    // Navigation properties
    public Tournament Tournament { get; set; } = null!;
}

public class TournamentFile
{
    public int Id { get; set; }
    public int TournamentId { get; set; }
    public string Name { get; set; } = ""; // Display name (e.g., "Map Pack v1.0")
    public string Url { get; set; } = ""; // External URL to file
    public string? Category { get; set; } // Optional: 'map', 'mod', 'program', etc.
    public Instant UploadedAt { get; set; }

    // Navigation properties
    public Tournament Tournament { get; set; } = null!;
}

public class TournamentMatchFile
{
    public int Id { get; set; }
    public int MatchId { get; set; }
    public string Name { get; set; } = ""; // Display name (e.g., "Map Pack v1.0")
    public string Url { get; set; } = ""; // External URL to file
    public string? Tags { get; set; } // Comma-separated tags (e.g., "recording,gameplay")
    public Instant UploadedAt { get; set; }

    // Navigation properties
    public TournamentMatch Match { get; set; } = null!;
}

public class TournamentMatchComment
{
    public int Id { get; set; }
    public int MatchId { get; set; }
    public string Content { get; set; } = ""; // Comment text
    public int CreatedByUserId { get; set; }
    public Instant CreatedAt { get; set; }
    public Instant UpdatedAt { get; set; }

    // Navigation properties
    public TournamentMatch Match { get; set; } = null!;
    public User CreatedByUser { get; set; } = null!;
}

public class TournamentComment
{
    public int Id { get; set; }
    public int TournamentId { get; set; }
    public int? MatchId { get; set; } // null = tournament-level, set = match-level
    public int? ParentCommentId { get; set; } // reserved for future threaded replies
    public string Content { get; set; } = ""; // Sanitized HTML comment text
    public int AuthorUserId { get; set; }
    public string AuthorPlayerName { get; set; } = ""; // Linked player profile name chosen at post time
    public Instant CreatedAt { get; set; }
    public Instant UpdatedAt { get; set; }

    // Navigation properties
    public Tournament Tournament { get; set; } = null!;
    public TournamentMatch? Match { get; set; }
    public User Author { get; set; } = null!;
    public TournamentComment? ParentComment { get; set; }
}

public class PlayerComment
{
    public int Id { get; set; }
    public string PlayerName { get; set; } = "";
    public string Content { get; set; } = ""; // Markdown comment text
    public int AuthorUserId { get; set; }
    public string AuthorPlayerName { get; set; } = ""; // Linked player profile name chosen at post time
    public Instant CreatedAt { get; set; }
    public Instant UpdatedAt { get; set; }

    // Navigation properties
    public User Author { get; set; } = null!;
}

public class ServerComment
{
    public int Id { get; set; }
    public string ServerName { get; set; } = "";
    public string Content { get; set; } = "";
    public int AuthorUserId { get; set; }
    public string AuthorPlayerName { get; set; } = "";
    public Instant CreatedAt { get; set; }
    public Instant UpdatedAt { get; set; }

    // Navigation properties
    public User Author { get; set; } = null!;
}

public class TournamentPost
{
    public int Id { get; set; }
    public int TournamentId { get; set; }
    public string Title { get; set; } = "";
    public string Content { get; set; } = ""; // Markdown content
    public int CreatedByUserId { get; set; }
    public string CreatedByUserEmail { get; set; } = "";
    public Instant? PublishAt { get; set; } // null = immediate publish
    public string Status { get; set; } = "draft"; // draft, published
    public Instant CreatedAt { get; set; }
    public Instant UpdatedAt { get; set; }

    // Navigation properties
    public Tournament Tournament { get; set; } = null!;
    public User CreatedByUser { get; set; } = null!;
}
