using api.Auth.Models;
using api.PlayerTracking;
using api.Recordings;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace api.Auth;

/// <summary>
/// Erasure works by tombstoning rather than row-deleting the <see cref="User"/>.
///
/// Four foreign keys onto Users are <c>DeleteBehavior.Restrict</c> — Tournament,
/// TournamentPost, TournamentMatchComment and TournamentComment all pin their
/// creator. A hard <c>DELETE FROM Users</c> would therefore throw for anyone who
/// has ever run a tournament, which is exactly the population most likely to ask.
/// Cascading instead would silently take a whole tournament (teams, matches,
/// results, other people's comments) down with one person's erasure request.
///
/// So: everything personal is hard-deleted, and the User row is left behind
/// stripped of anything that identifies a human. The remaining row is an opaque
/// integer that keeps other people's tournaments referentially intact.
/// </summary>
public class AccountService(
    PlayerTrackerDbContext context,
    ILogger<AccountService> logger,
    IRecordingStorage? recordingStorage = null,
    IRecordingRoundService? recordingRounds = null,
    IRecordingStores? recordingStores = null,
    api.RecordingStats.RecordingStatsStore? recordingStats = null) : IAccountService
{
    /// <summary>
    /// RFC 2606 reserves <c>.invalid</c>, so a tombstone address can never be
    /// routed, re-registered, or mistaken for a real inbox. Keyed by user id to
    /// satisfy the unique index on Users.Email.
    /// </summary>
    internal static string TombstoneEmail(int userId) => $"deleted-user-{userId}@deleted.invalid";

    internal static bool IsTombstoned(User user) => user.Email == TombstoneEmail(user.Id);

    /// <summary>
    /// Users.Email for password accounts is a keyed hash or a no-email
    /// sentinel, not an address — an export hands back a blank there.
    /// </summary>
    internal static string MaskStoredEmail(string email) =>
        email.StartsWith("email-hmac$", StringComparison.Ordinal) || email.EndsWith("@users.bfstats.io")
            ? ""
            : email;

    /// <summary>A profile's stored files; an unreadable set exports as none rather than failing the export.</summary>
    private static IReadOnlyDictionary<string, string> ReadFiles(string json)
    {
        try
        {
            return System.Text.Json.JsonSerializer.Deserialize<Dictionary<string, string>>(json) ?? [];
        }
        catch (System.Text.Json.JsonException)
        {
            return new Dictionary<string, string>();
        }
    }

    public async Task<AccountExport?> ExportAsync(int userId, CancellationToken cancellationToken = default)
    {
        var user = await context.Users.AsNoTracking()
            .FirstOrDefaultAsync(u => u.Id == userId, cancellationToken);
        if (user is null || IsTombstoned(user)) return null;

        var aliases = await context.UserPlayerNames.IgnoreQueryFilters().AsNoTracking()
            .Where(upn => upn.UserId == userId)
            .OrderBy(upn => upn.CreatedAt)
            .Select(upn => new AccountExportAlias(upn.PlayerName, upn.CreatedAt))
            .ToListAsync(cancellationToken);

        var favourites = await context.UserFavoriteServers.AsNoTracking()
            .Where(ufs => ufs.UserId == userId)
            .OrderBy(ufs => ufs.CreatedAt)
            .Select(ufs => new AccountExportFavouriteServer(
                ufs.ServerGuid,
                context.Servers.Where(s => s.Guid == ufs.ServerGuid).Select(s => s.Name).FirstOrDefault(),
                ufs.CreatedAt))
            .ToListAsync(cancellationToken);

        var buddies = await context.UserBuddies.AsNoTracking()
            .Where(ub => ub.UserId == userId)
            .OrderBy(ub => ub.CreatedAt)
            .Select(ub => new AccountExportBuddy(ub.BuddyPlayerName, ub.CreatedAt))
            .ToListAsync(cancellationToken);

        // TokenHash is deliberately absent — it is a credential, and handing it
        // back in an export would be a way to exfiltrate a live session.
        var sessions = await context.RefreshTokens.AsNoTracking()
            .Where(rt => rt.UserId == userId)
            .OrderByDescending(rt => rt.CreatedAt)
            .Select(rt => new AccountExportSession(
                rt.CreatedAt, rt.ExpiresAt, rt.RevokedAt, rt.IpAddress, rt.UserAgent, rt.Client, rt.Device))
            .ToListAsync(cancellationToken);

        var playerComments = await context.PlayerComments.AsNoTracking()
            .Where(c => c.AuthorUserId == userId)
            .Select(c => new AccountExportComment(
                "player", c.PlayerName, c.AuthorPlayerName, c.Content,
                c.CreatedAt.ToDateTimeUtc(), c.UpdatedAt.ToDateTimeUtc()))
            .ToListAsync(cancellationToken);

        var serverComments = await context.ServerComments.AsNoTracking()
            .Where(c => c.AuthorUserId == userId)
            .Select(c => new AccountExportComment(
                "server", c.ServerName, c.AuthorPlayerName, c.Content,
                c.CreatedAt.ToDateTimeUtc(), c.UpdatedAt.ToDateTimeUtc()))
            .ToListAsync(cancellationToken);

        var tournamentComments = await context.TournamentComments.AsNoTracking()
            .Where(c => c.AuthorUserId == userId)
            .Select(c => new AccountExportComment(
                "tournament", c.Tournament.Name, c.AuthorPlayerName, c.Content,
                c.CreatedAt.ToDateTimeUtc(), c.UpdatedAt.ToDateTimeUtc()))
            .ToListAsync(cancellationToken);

        var matchComments = await context.TournamentMatchComments.AsNoTracking()
            .Where(c => c.CreatedByUserId == userId)
            .Select(c => new AccountExportComment(
                "tournament-match", c.Match.Tournament.Name, "", c.Content,
                c.CreatedAt.ToDateTimeUtc(), c.UpdatedAt.ToDateTimeUtc()))
            .ToListAsync(cancellationToken);

        var recordingComments = await context.RecordingComments.AsNoTracking()
            .Where(c => c.AuthorUserId == userId)
            .Select(c => new AccountExportComment(
                "recording", c.Recording.Title, c.AuthorName, c.Content,
                c.CreatedAt.ToDateTimeUtc(), c.CreatedAt.ToDateTimeUtc()))
            .ToListAsync(cancellationToken);

        var commentReactions = await context.RecordingCommentReactions.AsNoTracking()
            .Where(r => r.UserId == userId)
            .OrderBy(r => r.CommentId)
            .Select(r => new AccountExportReaction(
                r.Kind, r.Comment.Recording.Title, r.Comment.AuthorName, r.Comment.Content, r.CreatedAt.ToDateTimeUtc()))
            .ToListAsync(cancellationToken);

        var shortComments = await context.ReplayShortComments.AsNoTracking()
            .Where(c => c.AuthorUserId == userId)
            .Select(c => new AccountExportComment(
                "short", c.Short.Title, c.AuthorName, c.Content,
                c.CreatedAt.ToDateTimeUtc(), c.CreatedAt.ToDateTimeUtc()))
            .ToListAsync(cancellationToken);

        // A reaction to a Short is to the clip itself: its title, and no comment.
        var shortReactions = await context.ReplayShortReactions.AsNoTracking()
            .Where(r => r.UserId == userId)
            .OrderBy(r => r.ShortId)
            .Select(r => new AccountExportReaction(r.Kind, r.Short.Title, "", "", r.CreatedAt.ToDateTimeUtc()))
            .ToListAsync(cancellationToken);

        var recordings = await context.Recordings.AsNoTracking()
            .Where(r => r.UploaderUserId == userId)
            .Select(r => new AccountExportRecording(r.Slug, r.Title, r.UploaderName, r.CreatedAt.ToDateTimeUtc()))
            .ToListAsync(cancellationToken);

        var tournaments = await context.Tournaments.AsNoTracking()
            .Where(t => t.CreatedByUserId == userId)
            .Select(t => new AccountExportTournament(t.Id, t.Name, t.CreatedAt.ToDateTimeUtc()))
            .ToListAsync(cancellationToken);

        var memberships = await context.TournamentTeamPlayers.AsNoTracking()
            .Where(ttp => ttp.UserId == userId)
            .Select(ttp => new AccountExportTeamMembership(
                ttp.PlayerName, ttp.TournamentTeam.Name, ttp.IsTeamLeader, ttp.JoinedAt.ToDateTimeUtc()))
            .ToListAsync(cancellationToken);

        var gameProfileRows = await context.GameProfiles.AsNoTracking()
            .Where(p => p.UserId == userId)
            .ToListAsync(cancellationToken);
        var gameProfiles = gameProfileRows
            .OrderBy(p => p.NormalizedName, StringComparer.Ordinal)
            .Select(p => new AccountExportGameProfile(
                p.Name, p.PlayerName, p.IsActive, p.CreatedAt.ToDateTimeUtc(), p.UpdatedAt.ToDateTimeUtc(), ReadFiles(p.FilesJson), p.JoinName))
            .ToList();

        return new AccountExport(
            ExportedAtUtc: DateTime.UtcNow.ToString("O"),
            Profile: new AccountExportProfile(
                user.Id, MaskStoredEmail(user.Email), user.Role, user.CreatedAt, user.LastLoggedIn, user.IsActive),
            LinkedPlayerNames: aliases,
            FavouriteServers: favourites,
            Buddies: buddies,
            Sessions: sessions,
            Comments: [.. playerComments, .. serverComments, .. tournamentComments, .. matchComments, .. recordingComments, .. shortComments],
            Tournaments: tournaments,
            TournamentTeamMemberships: memberships,
            SharedRecordings: recordings,
            GameProfiles: gameProfiles,
            CommentReactions: [.. commentReactions, .. shortReactions]);
    }

    public async Task<AccountDeletionSummary?> DeleteAsync(int userId, CancellationToken cancellationToken = default)
    {
        var user = await context.Users.FirstOrDefaultAsync(u => u.Id == userId, cancellationToken);
        if (user is null || IsTombstoned(user)) return null;

        // The private database commits independently: erase it first and durably deny
        // late uploads. If the primary transaction later fails, privacy wins over retention.
        // A disabled feature has nothing to erase; configured storage errors fail the request.
        if (recordingStats is not null) await recordingStats.DeleteUploaderAsync(userId, cancellationToken);

        // One transaction: a half-erased account is worse than a failed request,
        // because the user is told it worked and the leftovers are invisible.
        await using var transaction = await context.Database.BeginTransactionAsync(cancellationToken);

        var aliases = await context.UserPlayerNames.IgnoreQueryFilters()
            .Where(x => x.UserId == userId).ToListAsync(cancellationToken);
        var favourites = await context.UserFavoriteServers.Where(x => x.UserId == userId).ToListAsync(cancellationToken);
        var buddies = await context.UserBuddies.Where(x => x.UserId == userId).ToListAsync(cancellationToken);
        var sessions = await context.RefreshTokens.Where(x => x.UserId == userId).ToListAsync(cancellationToken);
        var gameProfiles = await context.GameProfiles.Where(x => x.UserId == userId).ToListAsync(cancellationToken);
        // An app's unexchanged codes; its sign-ins are refresh tokens, in sessions above.
        var appCodes = await context.AppAuthorizationCodes.Where(x => x.UserId == userId).ToListAsync(cancellationToken);
        var resetLinks = await context.PasswordResetTokens.Where(x => x.UserId == userId).ToListAsync(cancellationToken);
        // The game's sign-ins and the codes it approved (features/game-sign-in).
        var gameTokens = await context.GameTokens.Where(x => x.UserId == userId).ToListAsync(cancellationToken);
        var gameCodes = await context.GameDeviceCodes.Where(x => x.UserId == userId).ToListAsync(cancellationToken);

        context.UserPlayerNames.RemoveRange(aliases);
        context.GameProfiles.RemoveRange(gameProfiles);
        context.UserFavoriteServers.RemoveRange(favourites);
        context.UserBuddies.RemoveRange(buddies);
        context.RefreshTokens.RemoveRange(sessions);
        context.AppAuthorizationCodes.RemoveRange(appCodes);
        context.PasswordResetTokens.RemoveRange(resetLinks);
        context.GameTokens.RemoveRange(gameTokens);
        context.GameDeviceCodes.RemoveRange(gameCodes);

        // Comments are the user's own words and carry the in-game alias they
        // posted under, so they go with the account rather than being reassigned
        // to an "[deleted]" author.
        var playerComments = await context.PlayerComments.Where(c => c.AuthorUserId == userId).ToListAsync(cancellationToken);
        var serverComments = await context.ServerComments.Where(c => c.AuthorUserId == userId).ToListAsync(cancellationToken);
        var tournamentComments = await context.TournamentComments.Where(c => c.AuthorUserId == userId).ToListAsync(cancellationToken);
        var matchComments = await context.TournamentMatchComments.Where(c => c.CreatedByUserId == userId).ToListAsync(cancellationToken);

        // TournamentComment.ParentCommentId is Restrict. Threading is unused
        // today, but an orphaned reply would make the whole erasure throw, so
        // detach any replies before their parent goes.
        var doomedCommentIds = tournamentComments.Select(c => c.Id).ToHashSet();
        if (doomedCommentIds.Count > 0)
        {
            var replies = await context.TournamentComments
                .Where(c => c.ParentCommentId != null
                            && doomedCommentIds.Contains(c.ParentCommentId.Value)
                            && c.AuthorUserId != userId)
                .ToListAsync(cancellationToken);
            foreach (var reply in replies) reply.ParentCommentId = null;
        }

        context.PlayerComments.RemoveRange(playerComments);
        context.ServerComments.RemoveRange(serverComments);
        context.TournamentComments.RemoveRange(tournamentComments);
        context.TournamentMatchComments.RemoveRange(matchComments);

        // Recordings they shared go, with everyone's comments on them (cascade), and so do
        // their comments on other people's, which take those recordings' counts down.
        var recordings = await context.Recordings.Where(r => r.UploaderUserId == userId).ToListAsync(cancellationToken);
        // Read from the rows, not the entities: a round is set in bulk, past any this context tracks.
        var rounds = await context.Recordings.AsNoTracking()
            .Where(r => r.UploaderUserId == userId && r.RoundId != null)
            .Select(r => r.RoundId!.Value)
            .Distinct()
            .ToListAsync(cancellationToken);
        var recordingComments = await context.RecordingComments.Where(c => c.AuthorUserId == userId).ToListAsync(cancellationToken);
        var doomedRecordings = recordings.Select(r => r.Id).ToHashSet();
        foreach (var onOthers in recordingComments.Where(c => !doomedRecordings.Contains(c.RecordingId)).GroupBy(c => c.RecordingId))
        {
            var count = onOthers.Count();
            await context.Recordings.Where(r => r.Id == onOthers.Key)
                .ExecuteUpdateAsync(set => set.SetProperty(r => r.CommentCount, r => Math.Max(0, r.CommentCount - count)), cancellationToken);
        }
        context.RecordingComments.RemoveRange(recordingComments);
        context.Recordings.RemoveRange(recordings);
        // Their likes and reactions on anyone's comments: counts with their account behind them.
        var reactionsRemoved = await context.RecordingCommentReactions.Where(r => r.UserId == userId)
            .ExecuteDeleteAsync(cancellationToken);

        // Their comments and reactions on Shorts (features/replay-shorts, "Reactions and
        // comments"), each comment taking its Short's count down.
        var shortComments = await context.ReplayShortComments.Where(c => c.AuthorUserId == userId).ToListAsync(cancellationToken);
        foreach (var onShort in shortComments.GroupBy(c => c.ShortId))
        {
            var count = onShort.Count();
            await context.ReplayShorts.Where(s => s.Id == onShort.Key)
                .ExecuteUpdateAsync(set => set.SetProperty(s => s.CommentCount, s => Math.Max(0, s.CommentCount - count)), cancellationToken);
        }
        context.ReplayShortComments.RemoveRange(shortComments);
        reactionsRemoved += await context.ReplayShortReactions.Where(r => r.UserId == userId)
            .ExecuteDeleteAsync(cancellationToken);

        // Tournament rosters are public competition records. The roster line
        // keeps the in-game name that played; only the account link is severed.
        var memberships = await context.TournamentTeamPlayers.Where(ttp => ttp.UserId == userId).ToListAsync(cancellationToken);
        foreach (var membership in memberships) membership.UserId = null;

        var ledTeams = await context.TournamentTeams.Where(tt => tt.LeaderUserId == userId).ToListAsync(cancellationToken);
        foreach (var team in ledTeams) team.LeaderUserId = null;

        // Tournament and TournamentPost denormalise the creator's email. The row
        // has to survive (Restrict, and other people depend on the tournament),
        // but the address must not.
        var tombstone = TombstoneEmail(userId);
        var tournaments = await context.Tournaments.Where(t => t.CreatedByUserId == userId).ToListAsync(cancellationToken);
        foreach (var tournament in tournaments) tournament.CreatedByUserEmail = tombstone;

        var posts = await context.TournamentPosts.Where(p => p.CreatedByUserId == userId).ToListAsync(cancellationToken);
        foreach (var post in posts) post.CreatedByUserEmail = tombstone;

        user.Email = tombstone;
        user.Username = null;
        user.PasswordHash = null;
        user.AuthProvider = "deleted";
        user.Role = null;
        user.IsActive = false;

        await context.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);

        // Their recordings' links went with them: the rest of each round may fall in two.
        if (recordingRounds is not null && rounds.Count > 0)
        {
            try
            {
                await recordingRounds.RegroupAsync(rounds, cancellationToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning(ex, "Erased account {UserId}: its recordings' rounds are left to the background pass", userId);
            }
        }

        // The files after the rows: a file left behind is only disk, a row without its
        // file would be a dead link.
        foreach (var recording in recordings)
        {
            try
            {
                // From its own game's folder (features/bfv-through-bfstats).
                var folder = recordingStores?.Find(recording.Game)
                    ?? (recording.Game == RecordingGames.Bf1942 ? recordingStorage : null);
                folder?.Delete(recording.Slug);
            }
            catch (IOException ex)
            {
                logger.LogWarning(ex, "Erased account {UserId}: recording {Slug}'s files were not removed", userId, recording.Slug);
            }
        }

        var summary = new AccountDeletionSummary(
            AliasesRemoved: aliases.Count,
            FavouriteServersRemoved: favourites.Count,
            BuddiesRemoved: buddies.Count,
            SessionsRevoked: sessions.Count,
            CommentsRemoved: playerComments.Count + serverComments.Count + tournamentComments.Count + matchComments.Count
                + recordingComments.Count + shortComments.Count,
            TeamRegistrationsUnlinked: memberships.Count + ledTeams.Count,
            TournamentsAnonymised: tournaments.Count,
            TournamentPostsAnonymised: posts.Count,
            RecordingsRemoved: recordings.Count,
            GameProfilesRemoved: gameProfiles.Count,
            ReactionsRemoved: reactionsRemoved);

        // Deliberately no email in this log line — logging the address of someone
        // who just asked to be forgotten would defeat the request.
        logger.LogInformation(
            "Erased account {UserId}: {Aliases} aliases, {Favourites} favourites, {Buddies} buddies, "
            + "{Sessions} sessions, {Comments} comments, {Memberships} team links, {Tournaments} tournaments anonymised, "
            + "{Recordings} recordings",
            userId, summary.AliasesRemoved, summary.FavouriteServersRemoved, summary.BuddiesRemoved,
            summary.SessionsRevoked, summary.CommentsRemoved, summary.TeamRegistrationsUnlinked,
            summary.TournamentsAnonymised, summary.RecordingsRemoved);

        return summary;
    }
}
