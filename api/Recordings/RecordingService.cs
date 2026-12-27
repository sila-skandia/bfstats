using System.Linq.Expressions;
using System.Text.Json;
using api.PlayerTracking;
using api.Recordings.Models;
using api.Shorts.Models;
using api.Utils;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using NodaTime;

namespace api.Recordings;

/// <summary>The REPLAY feed (features/replay-feed): the recordings, newest or most watched
/// first, one recording's page, and its comments.</summary>
public interface IRecordingService
{
    /// <summary>A page of the feed's cards, each saying whether <paramref name="actor"/> may
    /// rename or delete it (<see cref="RecordingSummaryDto.CanManage"/>), and each recording of a
    /// round likewise.</summary>
    Task<PagedRecordingsDto> ListAsync(
        string? sort, int page, int pageSize, RecordingFilter filter, RecordingActor? actor, CancellationToken ct, bool includeShorts = false);

    /// <summary>The servers and uploaders the feed can be narrowed to. Each list is counted
    /// within the other's filter and not its own, so the one picked keeps its neighbours.</summary>
    Task<RecordingFiltersDto> FiltersAsync(RecordingFilter filter, CancellationToken ct);

    Task<RecordingDetailDto?> GetAsync(string slug, RecordingActor? actor, CancellationToken ct);

    /// <summary>One recording's page, with the player page its uploader has on bfstats.io.</summary>
    Task<RecordingDetailDto> DetailAsync(Recording recording, RecordingActor? actor, CancellationToken ct);

    /// <summary>The recording's id for counting a view, or null when there is none to watch.</summary>
    Task<int?> WatchableIdAsync(string slug, CancellationToken ct);

    /// <summary>The game a recording is of, whose folder its files are in; null for no such recording.</summary>
    Task<string?> GameAsync(string slug, CancellationToken ct);

    Task<RecordingViewerDto> ViewerAsync(RecordingActor actor, CancellationToken ct);

    Task<RecordingDetailDto?> RenameAsync(string slug, RecordingActor actor, string title, CancellationToken ct);

    /// <summary>The uploader (or an admin) changes the title, the description or who finds it;
    /// each given, the rest as they were. Null when there is no such recording.</summary>
    Task<RecordingDetailDto?> UpdateAsync(string slug, RecordingActor actor, UpdateRecordingRequest request, CancellationToken ct);

    Task<bool> DeleteAsync(string slug, RecordingActor actor, CancellationToken ct);

    /// <summary>Sets a recording's cover from an image in <paramref name="body"/>.</summary>
    Task<RecordingDetailDto?> SetThumbnailAsync(string slug, RecordingActor actor, Stream body, CancellationToken ct);

    /// <summary>Sets the cover of a recording that has none from a frame the cover job filmed
    /// (scripts/recording-covers.mjs). One that already has a cover keeps it and the call is
    /// refused (409): a frame its uploader picked is never written over by the job.</summary>
    Task<RecordingDetailDto?> SetFilmedThumbnailAsync(string slug, Stream body, CancellationToken ct);

    Task<PagedRecordingCommentsDto?> CommentsAsync(string slug, string? sort, int page, int pageSize, RecordingActor? actor, CancellationToken ct);

    Task<RecordingCommentDto?> AddCommentAsync(string slug, RecordingActor actor, CreateRecordingCommentRequest request, CancellationToken ct);

    Task<bool> DeleteCommentAsync(string slug, int commentId, RecordingActor actor, CancellationToken ct);

    /// <summary>Gives (<paramref name="give"/>) or takes back <paramref name="actor"/>'s
    /// <paramref name="kind"/> of reaction to a comment, and answers the comment's reactions
    /// after it; null when there is no such comment on the recording. Giving one twice, or
    /// taking back one never given, changes nothing.</summary>
    Task<IReadOnlyList<RecordingCommentReactionDto>?> ReactAsync(
        string slug, int commentId, string kind, bool give, RecordingActor actor, CancellationToken ct);

    /// <summary>The linked player name <paramref name="name"/> matches, as the account has it;
    /// throws for one the account has not linked.</summary>
    Task<string> PostingNameAsync(RecordingActor actor, string? name, CancellationToken ct);

    /// <summary>
    /// The name a recording is shared under. By default the player who recorded it,
    /// <paramref name="recorder"/> as the file names him, else the account's first linked name;
    /// <paramref name="name"/> picks either instead. Throws for any other name, and when there
    /// is neither.
    /// </summary>
    Task<string> SharingNameAsync(RecordingActor actor, string? name, string recorder, CancellationToken ct);
}

public sealed class RecordingService(
    PlayerTrackerDbContext db,
    IRecordingStorage storage,
    IClock clock,
    IOptions<RecordingsOptions> options,
    ILogger<RecordingService> logger,
    IRecordingRoundService? rounds = null,
    IMemoryCache? cache = null,
    IRecordingStores? stores = null) : IRecordingService
{
    /// <summary>Each game's folder; BF1942's alone where none are given (the tests).</summary>
    private readonly IRecordingStores games = stores ?? new RecordingStores(storage, bfv: null);

    public const int DefaultPageSize = 24;
    public const int MaxPageSize = 48;
    public const int MaxCommentPageSize = 200;

    /// <summary>SQLITE_CONSTRAINT: a key already there, or one gone.</summary>
    private const int SqliteConstraint = 19;

    /// <summary>The most names a filter offers: those with the most recordings.</summary>
    public const int MaxFilterChoices = 100;

    /// <summary>
    /// A page of cards (features/replay-feed, "Rounds"): a recording on its own, or a round of
    /// several as one card, carried by its lead. A card is known by its round's id, or the
    /// recording's own while it is in none, so a round is grouped here, before paging, and a
    /// page, the counts and the order are the cards'. A round sits among the newest by its
    /// newest recording and among the most viewed by its most-watched one; a filter shows it
    /// when one of its recordings would show on its own, and then shows it whole.
    /// </summary>
    public async Task<PagedRecordingsDto> ListAsync(
        string? sort, int page, int pageSize, RecordingFilter filter, RecordingActor? actor, CancellationToken ct, bool includeShorts = false)
    {
        page = Math.Max(1, page);
        pageSize = pageSize is < 1 or > MaxPageSize ? DefaultPageSize : pageSize;
        // Listed ones only (RecordingVisibility): an unlisted recording is found by its link alone.
        var shared = db.Recordings.AsNoTracking()
            .Where(r => r.Game == filter.Game && r.Visibility == RecordingVisibility.Public && !r.FileMissing);
        var (keys, total, recordings) = filter.IsEmpty
            ? await WholeFeedPageAsync(filter.Game, sort, page, pageSize, ct)
            : await NarrowedPageAsync(OnCards(shared, filter), sort, page, pageSize, ct);
        // The page's cards by their keys: the id and the round id are each indexed, their COALESCE is not.
        var rows = keys.Count == 0 ? [] : await shared
            .Where(r => keys.Contains(r.Id) || (r.RoundId != null && keys.Contains(r.RoundId.Value)))
            .Select(r => new Recording
            {
                Id = r.Id,
                RoundId = r.RoundId,
                Slug = r.Slug,
                Title = r.Title,
                UploaderName = r.UploaderName,
                UploaderUserId = r.UploaderUserId,
                Level = r.Level,
                Mod = r.Mod,
                GameMode = r.GameMode,
                ServerName = r.ServerName,
                RecordedLocal = r.RecordedLocal,
                DurationSeconds = r.DurationSeconds,
                PlayerCount = r.PlayerCount,
                ViewCount = r.ViewCount,
                CommentCount = r.CommentCount,
                CreatedAt = r.CreatedAt,
                UpdatedAt = r.UpdatedAt,
                ServerLogBytes = r.ServerLogBytes,
                ThumbnailBytes = r.ThumbnailBytes,
                StatsRoundId = r.StatsRoundId,
                Source = r.Source,
                Description = r.Description,
                Visibility = r.Visibility,
                Game = r.Game,
                Engine = r.Engine,
            })
            .ToListAsync(ct);
        var byCard = rows.GroupBy(r => r.RoundId ?? r.Id).ToDictionary(g => g.Key, g => g.ToList());
        var leads = keys.Where(byCard.ContainsKey).Select(k => Lead(byCard[k])).ToList();
        var used = await StorageUsedAsync(filter.Game, ct);
        var players = await PlayersAsync(leads.Select(r => r.UploaderName), ct);
        var roundsOf = await RoundsAsync([.. leads.Where(r => byCard[r.RoundId ?? r.Id].Count > 1).Select(r => r.Id)], actor, ct);
        return new PagedRecordingsDto(
            [.. leads.Select(lead =>
            {
                var round = roundsOf.GetValueOrDefault(lead.Id);
                var card = round is null ? null : Card(lead, byCard[lead.RoundId ?? lead.Id], round);
                return Summary(lead, players.GetValueOrDefault(lead.UploaderName), round?.Members, card, Manages(actor, lead.UploaderUserId));
            })],
            total,
            page,
            pageSize,
            Math.Max(1, (int)Math.Ceiling(total / (double)pageSize)),
            filter.Game == RecordingGames.Bf1942
                ? new RecordingStorageDto(used, options.Value.QuotaBytes, options.Value.RetentionTargetBytes)
                : new RecordingStorageDto(used, options.Value.BfvQuotaBytes),
            recordings,
            includeShorts ? await ShortsForPageAsync(rows, filter.Game, ct) : null);
    }

    // Query the public perspectives on this page together. Clips can be filmed
    // weeks after the round and any perspective can be the source.
    private async Task<IReadOnlyList<ShortDto>> ShortsForPageAsync(
        List<Recording> recordings, string game, CancellationToken ct)
    {
        if (recordings.Count == 0) return [];
        var sources = recordings.Select(r => r.Slug).ToArray();
        var clips = await db.ReplayShorts.AsNoTracking()
            .Where(s => s.Game == game && s.PrunedAt == null && sources.Contains(s.RecordingSlug))
            .OrderByDescending(s => s.CreatedAtMs).ThenByDescending(s => s.Id)
            .ToListAsync(ct);
        return [.. clips.Select(ShortDto.From)];
    }

    /// <summary>A page of the whole feed's cards, from the cards the triggers keep
    /// (<see cref="RecordingCards"/>): an index walk to the page and two counts read whole, so
    /// the cost follows the page, not how many recordings have been shared. Newest by id:
    /// CreatedAt is an ExtendedIso string, whose varying fraction digits do not sort.</summary>
    private async Task<(List<int> Keys, int Cards, int Recordings)> WholeFeedPageAsync(
        string game, string? sort, int page, int pageSize, CancellationToken ct)
    {
        var cards = db.RecordingCards.AsNoTracking().Where(c => c.Game == game);
        var ordered = sort == "views"
            ? cards.OrderByDescending(c => c.Views).ThenByDescending(c => c.NewestId)
            : cards.OrderByDescending(c => c.NewestId);
        var keys = await ordered.Skip((page - 1) * pageSize).Take(pageSize).Select(c => c.CardKey).ToListAsync(ct);
        var totals = await db.RecordingTallies.AsNoTracking()
            .Where(t => t.Game == game && t.Name == "" && (t.Kind == RecordingTallyKind.Cards || t.Kind == RecordingTallyKind.Recordings))
            .ToDictionaryAsync(t => t.Kind, t => t.Count, ct);
        return (keys, totals.GetValueOrDefault(RecordingTallyKind.Cards), totals.GetValueOrDefault(RecordingTallyKind.Recordings));
    }

    /// <summary>A page of a narrowed feed's cards, grouped from <paramref name="shown"/>, the
    /// recordings on them, which the narrowing found through its indexes.</summary>
    private static async Task<(List<int> Keys, int Cards, int Recordings)> NarrowedPageAsync(
        IQueryable<Recording> shown, string? sort, int page, int pageSize, CancellationToken ct)
    {
        var cards = shown
            .GroupBy(r => r.RoundId ?? r.Id)
            .Select(g => new { Card = g.Key, Newest = g.Max(r => r.Id), Views = g.Max(r => r.ViewCount) });
        var ordered = sort == "views"
            ? cards.OrderByDescending(c => c.Views).ThenByDescending(c => c.Newest)
            : cards.OrderByDescending(c => c.Newest);
        var total = await cards.CountAsync(ct);
        var recordings = await shown.CountAsync(ct);
        var keys = await ordered.Skip((page - 1) * pageSize).Take(pageSize).Select(c => c.Card).ToListAsync(ct);
        return (keys, total, recordings);
    }

    internal const string StorageUsedKey = "recordings:storage-used";

    /// <summary>The space the volume holds (<see cref="VolumeUsage"/>): everyone's recordings and
    /// the Shorts, whatever the feed is narrowed to. Kept a minute rather than read for every page
    /// of every server's and player's list; the upload's own quota check reads it fresh.</summary>
    private async Task<long> StorageUsedAsync(string game, CancellationToken ct)
    {
        var key = game == RecordingGames.Bf1942 ? StorageUsedKey : $"{StorageUsedKey}:{game}";
        if (cache?.TryGetValue(key, out long cached) == true) return cached;
        var used = await VolumeUsage.StoredBytesAsync(db, game, ct);
        cache?.Set(key, used, TimeSpan.FromMinutes(1));
        return used;
    }

    /// <summary>A round's lead: the recording its card is and its merged replay follows first,
    /// the one that covers the most of it (the longest), the first shared of equals.</summary>
    private static Recording Lead(IReadOnlyList<Recording> members) =>
        members.OrderByDescending(r => r.DurationSeconds).ThenBy(r => r.Id).First();

    /// <summary>What a round's card shows of the whole round (<see cref="RecordingRoundCardDto"/>).</summary>
    private static RecordingRoundCardDto Card(Recording lead, IReadOnlyList<Recording> members, RoundView round)
    {
        var newest = members.MaxBy(r => r.Id)!;
        var cover = ThumbnailLink(lead) ?? round.Members.Select(m => m.ThumbnailUrl).FirstOrDefault(url => url is not null);
        return new RecordingRoundCardDto(
            round.Members.Count,
            round.SpanSeconds,
            [.. round.Members.Select(m => m.UploaderName).Where(n => n.Length > 0).Distinct(StringComparer.Ordinal)],
            members.Max(r => r.ViewCount),
            members.Sum(r => r.CommentCount),
            newest.CreatedAt,
            cover,
            round.Weak);
    }

    /// <summary>
    /// The servers and uploaders to narrow the feed to, each counted in cards: a round counts
    /// once under each name one of its recordings has, beside the other filter.
    /// </summary>
    public async Task<RecordingFiltersDto> FiltersAsync(RecordingFilter filter, CancellationToken ct)
    {
        var shared = db.Recordings.AsNoTracking()
            .Where(r => r.Game == filter.Game && r.Visibility == RecordingVisibility.Public && !r.FileMissing);
        var servers = filter with { Server = null };
        var uploaders = filter with { Uploader = null };
        return new RecordingFiltersDto(
            servers.IsEmpty
                ? await WholeFeedChoicesAsync(filter.Game, RecordingTallyKind.Server, ct)
                : await ChoicesAsync(Narrowed(shared, servers), r => r.ServerName, ct),
            uploaders.IsEmpty
                ? await WholeFeedChoicesAsync(filter.Game, RecordingTallyKind.Uploader, ct)
                : await ChoicesAsync(Narrowed(shared, uploaders), r => r.UploaderName, ct));
    }

    /// <summary>The choices over the whole feed, from the counts the triggers keep
    /// (<see cref="RecordingCards"/>): the first <see cref="MaxFilterChoices"/> of an index.</summary>
    private async Task<List<RecordingFilterChoiceDto>> WholeFeedChoicesAsync(string game, RecordingTallyKind kind, CancellationToken ct)
    {
        var busiest = await db.RecordingTallies.AsNoTracking()
            .Where(t => t.Game == game && t.Kind == kind && t.Count > 0)
            .OrderByDescending(t => t.Count).ThenBy(t => t.Name)
            .Take(MaxFilterChoices)
            .Select(t => new RecordingFilterChoiceDto(t.Name, t.Count))
            .ToListAsync(ct);
        return ByName(busiest);
    }

    private static List<RecordingFilterChoiceDto> ByName(IEnumerable<RecordingFilterChoiceDto> choices) =>
        [.. choices.OrderBy(c => c.Name, StringComparer.OrdinalIgnoreCase).ThenBy(c => c.Name, StringComparer.Ordinal)];

    /// <summary>
    /// The recordings <paramref name="filter"/> picks, each found through an index
    /// (features/replay-on-stats-pages): by server, by uploader, and by player through
    /// <see cref="RecordingPlayer"/>, never by reading every recording. bfstats.io's pages ask
    /// by the name the site has; a recording keeps its own bytes (PlayerNameDecoder), and the two
    /// differ only for a cp1252 symbol, so a server or an uploader is asked by both. A round's
    /// players are kept as the recording wrote them, which ToRecording gives from either form.
    /// </summary>
    private IQueryable<Recording> Narrowed(IQueryable<Recording> recordings, RecordingFilter filter)
    {
        if (filter.Server is { } server)
        {
            var names = BothForms(server);
            recordings = recordings.Where(r => names.Contains(r.ServerName));
        }
        if (filter.Uploader is { } uploader)
        {
            var names = BothForms(uploader);
            recordings = recordings.Where(r => names.Contains(r.UploaderName));
        }
        if (filter.Source is { } source)
        {
            recordings = recordings.Where(r => r.Source == source);
        }
        if (filter.Player is { } player)
        {
            var name = PlayerNameDecoder.ToRecording(player);
            // An IN over the player's rows: SQLite drives from the name's index and looks each
            // recording up by its id. A correlated EXISTS would probe once for every recording.
            var playedIn = db.RecordingPlayers.Where(p => p.PlayerName == name).Select(p => p.RecordingId);
            recordings = recordings.Where(r => playedIn.Contains(r.Id));
        }
        return recordings;
    }

    private static List<string> BothForms(string name) => [.. new[] { name, PlayerNameDecoder.ToRecording(name) }.Distinct(StringComparer.Ordinal)];

    /// <summary>Every recording on a card <paramref name="filter"/> shows: each recording of a
    /// round one of whose recordings matches it, and each on its own that does. A card's key is
    /// its round's id, the round's lowest recording id, which every recording of the round
    /// carries as <see cref="Recording.RoundId"/>, or the recording's own id while it is in none;
    /// so the recordings on a card are those with that id or that round id, two index lookups,
    /// where comparing <c>RoundId ?? Id</c> would read every row.</summary>
    private IQueryable<Recording> OnCards(IQueryable<Recording> shared, RecordingFilter filter)
    {
        if (filter.IsEmpty) return shared;
        var matching = Narrowed(shared, filter).Select(r => r.RoundId ?? r.Id);
        return shared.Where(r => matching.Contains(r.Id) || (r.RoundId != null && matching.Contains(r.RoundId.Value)));
    }

    /// <summary>Each name <paramref name="name"/> gives, with how many cards it would show:
    /// the busiest <see cref="MaxFilterChoices"/>, in the order of their names. A recording that
    /// names no server is in the feed, but there is no server to pick for it.</summary>
    private static async Task<List<RecordingFilterChoiceDto>> ChoicesAsync(
        IQueryable<Recording> recordings, Expression<Func<Recording, string>> name, CancellationToken ct)
    {
        var busiest = await recordings
            .GroupBy(name)
            .Where(g => g.Key != "")
            .Select(g => new { Name = g.Key, Count = g.Select(r => r.RoundId ?? r.Id).Distinct().Count() })
            .OrderByDescending(c => c.Count).ThenBy(c => c.Name)
            .Take(MaxFilterChoices)
            .ToListAsync(ct);
        return ByName(busiest.Select(c => new RecordingFilterChoiceDto(c.Name, c.Count)));
    }

    public async Task<RecordingDetailDto?> GetAsync(string slug, RecordingActor? actor, CancellationToken ct)
    {
        var recording = await Find(slug).AsNoTracking().FirstOrDefaultAsync(ct);
        return recording is null || recording.FileMissing ? null : await DetailAsync(recording, actor, ct);
    }

    public async Task<RecordingDetailDto> DetailAsync(Recording recording, RecordingActor? actor, CancellationToken ct)
    {
        var players = await PlayersAsync([recording.UploaderName], ct);
        var roundsOf = await RoundsAsync([recording.Id], actor, ct);
        var round = roundsOf.GetValueOrDefault(recording.Id);
        return Detail(recording, actor, players.GetValueOrDefault(recording.UploaderName), round?.Members, round?.Weak ?? false);
    }

    public async Task<string?> GameAsync(string slug, CancellationToken ct) =>
        await Find(slug).Select(r => r.Game).FirstOrDefaultAsync(ct);

    public async Task<int?> WatchableIdAsync(string slug, CancellationToken ct) =>
        await Find(slug).Where(r => !r.FileMissing).Select(r => (int?)r.Id).FirstOrDefaultAsync(ct);

    public async Task<RecordingViewerDto> ViewerAsync(RecordingActor actor, CancellationToken ct) =>
        new(actor.UserId, await LinkedNamesAsync(actor, ct), actor.IsAdmin);

    public async Task<RecordingDetailDto?> RenameAsync(string slug, RecordingActor actor, string title, CancellationToken ct)
    {
        var recording = await Find(slug).FirstOrDefaultAsync(ct);
        if (recording is null) return null;
        Manage(recording, actor);
        var clean = RecordingText.Line(title, RecordingText.MaxTitle);
        if (clean.Length == 0) throw new RecordingRejectedException("A recording needs a title.");
        recording.Title = clean;
        recording.UpdatedAt = clock.GetCurrentInstant();
        await db.SaveChangesAsync(ct);
        return await DetailAsync(recording, actor, ct);
    }

    public async Task<RecordingDetailDto?> UpdateAsync(string slug, RecordingActor actor, UpdateRecordingRequest request, CancellationToken ct)
    {
        var recording = await Find(slug).FirstOrDefaultAsync(ct);
        if (recording is null) return null;
        Manage(recording, actor);
        var mod = RecordingText.Id(request.Mod);
        if (request.Mod is not null && mod.Length == 0)
            throw new RecordingRejectedException("Choose a valid mod ID.");

        if (request.Title is not null)
        {
            var title = RecordingText.Line(request.Title, RecordingText.MaxTitle);
            if (title.Length == 0) throw new RecordingRejectedException("A recording needs a title.");
            recording.Title = title;
        }
        if (request.Description is not null) recording.Description = Description(request.Description);
        if (request.Visibility is not null)
        {
            recording.Visibility = RecordingVisibilities.Parse(request.Visibility)
                ?? throw new RecordingRejectedException("A recording is public or unlisted.");
        }
        if (request.Mod is not null) recording.Mod = mod;
        recording.UpdatedAt = clock.GetCurrentInstant();
        await db.SaveChangesAsync(ct);
        return await DetailAsync(recording, actor, ct);
    }

    /// <summary>A description as kept: a comment's cleaning, refused past its length.</summary>
    internal static string Description(string? text)
    {
        var clean = RecordingText.Comment(text);
        return clean.Length > RecordingText.MaxDescription
            ? throw new RecordingRejectedException($"A description runs to {RecordingText.MaxDescription} characters at most.")
            : clean;
    }

    public async Task<bool> DeleteAsync(string slug, RecordingActor actor, CancellationToken ct)
    {
        var recording = await Find(slug).FirstOrDefaultAsync(ct);
        if (recording is null) return false;
        Manage(recording, actor);
        // Its links go with it (cascade); the rest of its round may fall in two.
        var round = await db.Recordings.Where(r => r.Id == recording.Id).Select(r => r.RoundId).FirstOrDefaultAsync(ct);
        db.Recordings.Remove(recording);
        await db.SaveChangesAsync(ct);
        cache?.Remove(StorageUsedKey);
        if (round is { } roundId && rounds is not null) await rounds.RegroupAsync([roundId], ct);
        // After the row: a file without a row is swept up; a row without its file would
        // be a dead link in the feed.
        try
        {
            games.Find(recording.Game)?.Delete(recording.Slug);
        }
        catch (IOException ex)
        {
            logger.LogWarning(ex, "Recording {Slug} deleted, but its files were not", recording.Slug);
        }
        logger.LogInformation("Recording {Slug} deleted by user {UserId}", recording.Slug, actor.UserId);
        return true;
    }

    public async Task<RecordingDetailDto?> SetThumbnailAsync(string slug, RecordingActor actor, Stream body, CancellationToken ct)
    {
        var recording = await Find(slug).FirstOrDefaultAsync(ct);
        if (recording is null || recording.FileMissing) return null;
        Manage(recording, actor);
        return await WriteThumbnailAsync(recording, actor, body, ct);
    }

    public async Task<RecordingDetailDto?> SetFilmedThumbnailAsync(string slug, Stream body, CancellationToken ct)
    {
        var recording = await Find(slug).FirstOrDefaultAsync(ct);
        if (recording is null || recording.FileMissing) return null;
        if (recording.ThumbnailBytes > 0)
        {
            throw new RecordingRejectedException("This recording already has a cover.", StatusCodes.Status409Conflict);
        }
        return await WriteThumbnailAsync(recording, null, body, ct);
    }

    private async Task<RecordingDetailDto> WriteThumbnailAsync(Recording recording, RecordingActor? actor, Stream body, CancellationToken ct)
    {
        var jpeg = await RecordingThumbnails.NormalizeAsync(body, ct);
        var folder = games.Require(recording.Game);
        var stored = await VolumeUsage.StoredBytesAsync(db, recording.Game, ct);
        if (folder.RoomFor(stored - recording.ThumbnailBytes, jpeg.Length) is { } full)
        {
            throw new RecordingRejectedException(full, StatusCodes.Status507InsufficientStorage);
        }
        await folder.WriteThumbnailAsync(recording.Slug, jpeg, ct);
        recording.ThumbnailBytes = jpeg.Length;
        recording.UpdatedAt = clock.GetCurrentInstant();
        await db.SaveChangesAsync(ct);
        cache?.Remove(StorageUsedKey);
        return await DetailAsync(recording, actor, ct);
    }

    public async Task<PagedRecordingCommentsDto?> CommentsAsync(
        string slug, string? sort, int page, int pageSize, RecordingActor? actor, CancellationToken ct)
    {
        var recording = await Find(slug).AsNoTracking()
            .Select(r => new { r.Id, r.UploaderUserId, r.FileMissing })
            .FirstOrDefaultAsync(ct);
        if (recording is null || recording.FileMissing) return null;
        page = Math.Max(1, page);
        pageSize = pageSize is < 1 or > MaxCommentPageSize ? 20 : pageSize;
        var comments = db.RecordingComments.AsNoTracking().Where(c => c.RecordingId == recording.Id);
        // `time`: in the order they happen in the round, for the replay's own list; the
        // ones that name no time after. `top`: the most reacted to first, then the newest.
        var reactions = db.RecordingCommentReactions;
        var ordered = sort switch
        {
            "time" => comments.OrderBy(c => c.AtSeconds == null).ThenBy(c => c.AtSeconds).ThenBy(c => c.Id),
            "top" => comments.OrderByDescending(c => reactions.Count(r => r.CommentId == c.Id)).ThenByDescending(c => c.Id),
            _ => comments.OrderByDescending(c => c.Id),
        };
        var total = await comments.CountAsync(ct);
        var rows = await ordered.Skip((page - 1) * pageSize).Take(pageSize).ToListAsync(ct);
        var owner = Manages(actor, recording.UploaderUserId);
        var reactionsOf = await ReactionsAsync([.. rows.Select(c => c.Id)], actor, ct);
        return new PagedRecordingCommentsDto(
            [.. rows.Select(c => CommentDto(c, owner || c.AuthorUserId == actor?.UserId, reactionsOf.GetValueOrDefault(c.Id) ?? []))],
            total,
            page,
            pageSize,
            Math.Max(1, (int)Math.Ceiling(total / (double)pageSize)));
    }

    public async Task<RecordingCommentDto?> AddCommentAsync(
        string slug, RecordingActor actor, CreateRecordingCommentRequest request, CancellationToken ct)
    {
        var recording = await Find(slug).AsNoTracking()
            .Select(r => new { r.Id, r.DurationSeconds, r.FileMissing })
            .FirstOrDefaultAsync(ct);
        if (recording is null || recording.FileMissing) return null;
        var content = RecordingText.Comment(request.Content);
        if (content.Length == 0) throw new RecordingRejectedException("Write something first.");
        if (content.Length > RecordingText.MaxComment)
        {
            throw new RecordingRejectedException($"A comment runs to {RecordingText.MaxComment} characters at most.");
        }
        var author = await PostingNameAsync(actor, request.AuthorName, ct);
        var comment = new RecordingComment
        {
            RecordingId = recording.Id,
            AuthorUserId = actor.UserId,
            AuthorName = author,
            Content = content,
            AtSeconds = RecordingText.FirstTime(content, recording.DurationSeconds),
            CreatedAt = clock.GetCurrentInstant(),
        };
        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        db.RecordingComments.Add(comment);
        await db.SaveChangesAsync(ct);
        await db.Recordings.Where(r => r.Id == recording.Id)
            .ExecuteUpdateAsync(set => set.SetProperty(r => r.CommentCount, r => r.CommentCount + 1), ct);
        await transaction.CommitAsync(ct);
        return CommentDto(comment, canDelete: true, []);
    }

    public async Task<bool> DeleteCommentAsync(string slug, int commentId, RecordingActor actor, CancellationToken ct)
    {
        var comment = await db.RecordingComments
            .Include(c => c.Recording)
            .FirstOrDefaultAsync(c => c.Id == commentId && c.Recording.Slug == slug, ct);
        if (comment is null) return false;
        // Its author, the recording's uploader, or an admin.
        if (comment.AuthorUserId != actor.UserId && comment.Recording.UploaderUserId != actor.UserId && !actor.IsAdmin)
        {
            throw new RecordingRejectedException("That comment is not yours to remove.", StatusCodes.Status403Forbidden);
        }
        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        db.RecordingComments.Remove(comment);
        await db.SaveChangesAsync(ct);
        await db.Recordings.Where(r => r.Id == comment.RecordingId && r.CommentCount > 0)
            .ExecuteUpdateAsync(set => set.SetProperty(r => r.CommentCount, r => r.CommentCount - 1), ct);
        await transaction.CommitAsync(ct);
        return true;
    }

    public async Task<IReadOnlyList<RecordingCommentReactionDto>?> ReactAsync(
        string slug, int commentId, string kind, bool give, RecordingActor actor, CancellationToken ct)
    {
        var clean = RecordingReactions.Clean(kind)
            ?? throw new RecordingRejectedException($"That is not a reaction. Try one of: {string.Join(", ", RecordingReactions.Kinds)}.");
        var exists = await db.RecordingComments.AsNoTracking()
            .AnyAsync(c => c.Id == commentId && c.Recording.Slug == slug && !c.Recording.FileMissing, ct);
        if (!exists) return null;
        var mine = db.RecordingCommentReactions
            .Where(r => r.CommentId == commentId && r.UserId == actor.UserId && r.Kind == clean);
        if (!give)
        {
            await mine.ExecuteDeleteAsync(ct);
        }
        else if (!await mine.AnyAsync(ct))
        {
            var reaction = new RecordingCommentReaction
            {
                CommentId = commentId,
                UserId = actor.UserId,
                Kind = clean,
                CreatedAt = clock.GetCurrentInstant(),
            };
            db.RecordingCommentReactions.Add(reaction);
            try
            {
                await db.SaveChangesAsync(ct);
            }
            catch (DbUpdateException ex) when (ex.InnerException is SqliteException { SqliteErrorCode: SqliteConstraint })
            {
                // The same reaction from a second tab between the read and the write, so it is
                // there; or the comment went meanwhile. Anything else (a busy database) is not
                // swallowed: the page would show a like that never saved.
                db.Entry(reaction).State = EntityState.Detached;
            }
        }
        return (await ReactionsAsync([commentId], actor, ct)).GetValueOrDefault(commentId) ?? [];
    }

    /// <summary>Each comment's reactions, as <see cref="CommentDto"/> lists them, for those
    /// that have any; the viewer's own are marked <c>Mine</c>.</summary>
    private async Task<Dictionary<int, IReadOnlyList<RecordingCommentReactionDto>>> ReactionsAsync(
        IReadOnlyCollection<int> commentIds, RecordingActor? actor, CancellationToken ct)
    {
        if (commentIds.Count == 0) return [];
        var reactions = db.RecordingCommentReactions.AsNoTracking().Where(r => commentIds.Contains(r.CommentId));
        var counts = await reactions
            .GroupBy(r => new { r.CommentId, r.Kind })
            .Select(g => new { g.Key.CommentId, g.Key.Kind, Count = g.Count() })
            .ToListAsync(ct);
        HashSet<(int CommentId, string Kind)> own = actor is null ? [] : [.. (await reactions
            .Where(r => r.UserId == actor.UserId)
            .Select(r => new { r.CommentId, r.Kind })
            .ToListAsync(ct)).Select(m => (m.CommentId, m.Kind))];
        return counts
            .GroupBy(c => c.CommentId)
            .ToDictionary(
                g => g.Key,
                g => (IReadOnlyList<RecordingCommentReactionDto>)[.. g
                    .OrderBy(c => RecordingReactions.Order(c.Kind))
                    .Select(c => new RecordingCommentReactionDto(c.Kind, c.Count, own.Contains((c.CommentId, c.Kind))))]);
    }

    public async Task<string> PostingNameAsync(RecordingActor actor, string? name, CancellationToken ct)
    {
        var wanted = (name ?? "").Trim();
        if (wanted.Length == 0)
        {
            throw new RecordingRejectedException("Choose which of your player names to post as.");
        }
        var names = await LinkedNamesAsync(actor, ct);
        return names.FirstOrDefault(n => string.Equals(n, wanted, StringComparison.OrdinalIgnoreCase))
            ?? throw new RecordingRejectedException(
                $"{wanted} is not one of your linked player names.", StatusCodes.Status403Forbidden);
    }

    public async Task<string> SharingNameAsync(RecordingActor actor, string? name, string recorder, CancellationToken ct)
    {
        var wanted = RecordingText.Name(name, RecordingInspector.MaxPlayerName);
        if (recorder.Length > 0 && (wanted.Length == 0 || string.Equals(wanted, recorder, StringComparison.OrdinalIgnoreCase)))
        {
            return recorder;
        }
        var names = await LinkedNamesAsync(actor, ct);
        if (wanted.Length == 0)
        {
            return names.FirstOrDefault() ?? throw new RecordingRejectedException(
                "The recording does not say who recorded it. Link your in-game name to share it.");
        }
        return names.FirstOrDefault(n => string.Equals(n, wanted, StringComparison.OrdinalIgnoreCase))
            ?? throw new RecordingRejectedException(
                $"{wanted} is not the player who recorded this or one of your linked player names.",
                StatusCodes.Status403Forbidden);
    }

    /// <summary>The account's linked player names, the first it linked first.</summary>
    private Task<List<string>> LinkedNamesAsync(RecordingActor actor, CancellationToken ct) =>
        db.UserPlayerNames.AsNoTracking()
            .Where(n => n.UserId == actor.UserId)
            .OrderBy(n => n.CreatedAt)
            .Select(n => n.PlayerName)
            .ToListAsync(ct);

    /// <summary>
    /// The round each of <paramref name="ids"/> is one recording of (features/replay-feed,
    /// "Rounds"): every recording of it still in the feed, in the order they began in the round,
    /// each with how it is tied to the one asked about; the merged span; and whether it holds
    /// together only through an admin's link its recordings do not bear out. A recording in no
    /// round, or whose round has no other recording left in the feed, has no entry. The rounds
    /// are read from the database, not from the rows the caller holds: an upload's own was
    /// just changed under it. Each recording says whether <paramref name="actor"/> may rename or
    /// delete it.
    /// </summary>
    private async Task<Dictionary<int, RoundView>> RoundsAsync(IReadOnlyCollection<int> ids, RecordingActor? actor, CancellationToken ct)
    {
        if (ids.Count == 0) return [];
        var asked = await db.Recordings.AsNoTracking()
            .Where(r => ids.Contains(r.Id) && r.RoundId != null)
            .Select(r => new { r.Id, Round = r.RoundId!.Value })
            .ToListAsync(ct);
        if (asked.Count == 0) return [];
        var roundIds = asked.Select(a => a.Round).Distinct().ToList();
        // A round's unlisted recordings are not named on its others' pages: each is found by its
        // own link, which shows it whole.
        var members = await db.Recordings.AsNoTracking()
            .Where(r => r.RoundId != null && roundIds.Contains(r.RoundId.Value)
                && (r.Visibility == RecordingVisibility.Public || ids.Contains(r.Id)))
            .Select(r => new RoundRow(
                r.Id, r.RoundId!.Value, r.Slug, r.Title, r.UploaderUserId, r.UploaderName, r.RecordedBy, r.DurationSeconds,
                r.ServerLogBytes, r.ThumbnailBytes, r.UpdatedAt, r.FileMissing, r.Source, r.Engine))
            .ToListAsync(ct);
        var memberIds = members.Select(m => m.Id).ToList();
        var links = await db.RecordingRoundLinks.AsNoTracking()
            .Where(l => memberIds.Contains(l.RecordingId) && l.Kind != RecordingRoundLinkKind.Separated)
            .ToListAsync(ct);
        var players = await PlayersAsync(members.Where(m => !m.FileMissing).Select(m => m.UploaderName), ct);
        var result = new Dictionary<int, RoundView>();
        foreach (var round in members.GroupBy(m => m.Round))
        {
            var shown = round.Where(m => !m.FileMissing).ToList();
            if (shown.Count < 2) continue;
            var offsets = RoundOffsets([.. round.Select(m => m.Id)], links);
            var ordered = shown
                .OrderBy(m => offsets.TryGetValue(m.Id, out var at) ? at : double.MaxValue)
                .ThenBy(m => m.Id)
                .ToList();
            var span = Span(shown, offsets);
            var weak = HeldByWeakLinks([.. round.Select(m => m.Id)], [.. shown.Select(m => m.Id)], links);
            foreach (var one in asked.Where(a => a.Round == round.Key))
            {
                result[one.Id] = new RoundView([.. ordered.Select(m => Member(m, one.Id, links, offsets, players, actor))], span, weak);
            }
        }
        return result;
    }

    /// <summary>A round as a card or a page shows it: its recordings, relative to the one asked
    /// about; the merged span, seconds; whether it hangs on a weak admin's link.</summary>
    private sealed record RoundView(IReadOnlyList<RecordingRoundMemberDto> Members, double SpanSeconds, bool Weak);

    /// <summary>The merged span: from the first of <paramref name="shown"/> to begin to the last
    /// to end, where the links measured where each began. One whose place nothing measured (an
    /// admin's link with nothing to measure it by) counts its own length.</summary>
    private static double Span(IReadOnlyList<RoundRow> shown, Dictionary<int, double> offsets)
    {
        var placed = shown.Where(m => offsets.ContainsKey(m.Id)).ToList();
        var span = placed.Count == 0 ? 0
            : placed.Max(m => offsets[m.Id] + m.DurationSeconds) - placed.Min(m => offsets[m.Id]);
        return Math.Round(Math.Max(span, shown.Max(m => m.DurationSeconds)), 3);
    }

    /// <summary>An admin's link its recordings do not bear out: measured short of what
    /// detection needs (<see cref="RecordingRoundLink.Measured"/> keeps an offset only for a
    /// match), or not measured at all.</summary>
    private static bool Weak(RecordingRoundLink link) =>
        link.Kind == RecordingRoundLinkKind.Linked && link.OffsetSeconds is null;

    /// <summary>Whether the recordings of a round in the feed (<paramref name="shown"/>) are
    /// one only through weak links: they are not all reached from one another through links
    /// detection found or would have, over every recording of the round.</summary>
    private static bool HeldByWeakLinks(IReadOnlyList<int> all, IReadOnlyList<int> shown, IReadOnlyList<RecordingRoundLink> links)
    {
        var strong = links.Where(l => !Weak(l)).ToList();
        var reached = new HashSet<int> { shown[0] };
        var queue = new Queue<int>([shown[0]]);
        while (queue.TryDequeue(out var id))
        {
            foreach (var link in strong)
            {
                var next = link.RecordingId == id ? link.OtherRecordingId : link.OtherRecordingId == id ? link.RecordingId : -1;
                if (next >= 0 && all.Contains(next) && reached.Add(next)) queue.Enqueue(next);
            }
        }
        return !shown.All(reached.Contains);
    }

    /// <summary>Where each recording's <c>t = 0</c> falls on its round's clock, as far as the
    /// links measured it: from the lowest id, each link moving the next along, then shifted so
    /// the one that began first begins at 0.</summary>
    private static Dictionary<int, double> RoundOffsets(IReadOnlyList<int> members, IReadOnlyList<RecordingRoundLink> links)
    {
        var at = new Dictionary<int, double>();
        if (members.Count == 0) return at;
        at[members.Min()] = 0;
        var measured = links.Where(l => l.OffsetSeconds is not null).ToList();
        for (var changed = true; changed;)
        {
            changed = false;
            foreach (var link in measured)
            {
                // t_recording = t_other + offset: the other's t = 0 is at the recording's `offset`.
                if (at.TryGetValue(link.RecordingId, out var a) && !at.ContainsKey(link.OtherRecordingId))
                {
                    at[link.OtherRecordingId] = a + link.OffsetSeconds!.Value;
                    changed = true;
                }
                else if (at.TryGetValue(link.OtherRecordingId, out var b) && !at.ContainsKey(link.RecordingId))
                {
                    at[link.RecordingId] = b - link.OffsetSeconds!.Value;
                    changed = true;
                }
            }
        }
        var first = at.Values.Min();
        return at.ToDictionary(kv => kv.Key, kv => Math.Round(kv.Value - first, 3));
    }

    private static RecordingRoundMemberDto Member(
        RoundRow m, int askedId, IReadOnlyList<RecordingRoundLink> links, Dictionary<int, double> offsets,
        Dictionary<string, string> players, RecordingActor? actor)
    {
        var direct = links.FirstOrDefault(l =>
            (l.RecordingId == askedId && l.OtherRecordingId == m.Id) || (l.RecordingId == m.Id && l.OtherRecordingId == askedId));
        var link = m.Id == askedId ? "self"
            : direct is null ? null
            : direct.Kind == RecordingRoundLinkKind.Linked ? "linked"
            : "detected";
        return new RecordingRoundMemberDto(
            m.Slug,
            m.Title,
            m.UploaderName,
            players.GetValueOrDefault(m.UploaderName),
            m.RecordedBy,
            m.DurationSeconds,
            offsets.TryGetValue(m.Id, out var offset) ? offset : null,
            RecordingLink(m.Slug),
            m.ServerLogBytes > 0 ? ServerLogLink(m.Slug) : null,
            ThumbnailLink(m.Slug, m.ThumbnailBytes, m.UpdatedAt),
            link,
            direct?.MatchedKeys,
            direct?.PlayerShare,
            direct is not null && Weak(direct),
            Manages(actor, m.UploaderUserId),
            SourceName(m.Source),
            EngineName(m.Engine));
    }

    private sealed record RoundRow(
        int Id, int Round, string Slug, string Title, int UploaderUserId, string UploaderName, string RecordedBy,
        double DurationSeconds, long ServerLogBytes, long ThumbnailBytes, Instant UpdatedAt, bool FileMissing,
        RecordingSource Source, string? Engine);

    private static string? EngineName(string? engine) => string.IsNullOrEmpty(engine) ? null : engine;

    /// <summary>A recording's source as the API says it (features/recording-source):
    /// <c>server</c>, <c>client</c>, or null while its header has not been read.</summary>
    public static string? SourceName(RecordingSource source) => source switch
    {
        RecordingSource.Server => "server",
        RecordingSource.Client => "client",
        _ => null,
    };

    /// <summary>
    /// The bfstats.io players among <paramref name="names"/>, each under the name the site has
    /// them by, for a link to their page: a recording writes a name's bytes as U+0000 to U+00FF,
    /// and BFList hands the site the same bytes read as cp1252. A name the site has no human
    /// player by has no entry.
    /// </summary>
    private async Task<Dictionary<string, string>> PlayersAsync(IEnumerable<string> names, CancellationToken ct)
    {
        var asked = names.Where(n => n.Length > 0).Distinct(StringComparer.Ordinal)
            .ToDictionary(n => n, PlayerNameDecoder.FromRecording, StringComparer.Ordinal);
        if (asked.Count == 0) return [];
        var candidates = asked.Values.Distinct(StringComparer.Ordinal).ToList();
        var known = (await db.Players.AsNoTracking()
            .Where(p => candidates.Contains(p.Name) && !p.AiBot)
            .Select(p => p.Name)
            .ToListAsync(ct)).ToHashSet(StringComparer.Ordinal);
        return asked.Where(a => known.Contains(a.Value)).ToDictionary(a => a.Key, a => a.Value, StringComparer.Ordinal);
    }

    private IQueryable<Recording> Find(string slug)
    {
        var clean = RecordingStorage.CleanSlug(slug) ?? "";
        return db.Recordings.Where(r => r.Slug == clean);
    }

    /// <summary>Whether <paramref name="actor"/> may rename, delete or set the cover of a recording
    /// the account <paramref name="uploaderUserId"/> shared: that account, or an admin.</summary>
    private static bool Manages(RecordingActor? actor, int uploaderUserId) =>
        actor is not null && (actor.IsAdmin || actor.UserId == uploaderUserId);

    private static void Manage(Recording recording, RecordingActor actor)
    {
        if (!Manages(actor, recording.UploaderUserId))
        {
            throw new RecordingRejectedException("Only whoever shared this recording can change it.", StatusCodes.Status403Forbidden);
        }
    }

    public static string RecordingLink(string slug) => $"/stats/recordings/{slug}.ndjson";

    public static string ServerLogLink(string slug) => $"/stats/recordings/{slug}.xml";

    /// <summary>The cover's link, versioned by the recording's last change: a new cover is a
    /// new URL, past any cached copy of the old.</summary>
    public static string? ThumbnailLink(Recording r) => ThumbnailLink(r.Slug, r.ThumbnailBytes, r.UpdatedAt);

    private static string? ThumbnailLink(string slug, long bytes, Instant updatedAt) =>
        bytes > 0 ? $"/stats/recordings/{slug}.jpg?v={updatedAt.ToUnixTimeSeconds()}" : null;

    internal static RecordingSummaryDto Summary(
        Recording r, string? player, IReadOnlyList<RecordingRoundMemberDto>? round = null, RecordingRoundCardDto? card = null,
        bool canManage = false) => new(
        r.Slug,
        r.Title,
        r.UploaderName,
        r.Level,
        r.Mod,
        r.GameMode,
        r.ServerName,
        r.RecordedLocal,
        r.DurationSeconds,
        r.PlayerCount,
        r.ViewCount,
        r.CommentCount,
        r.CreatedAt,
        RecordingLink(r.Slug),
        r.ServerLogBytes > 0 ? ServerLogLink(r.Slug) : null,
        ThumbnailLink(r),
        player,
        round,
        card,
        canManage,
        r.StatsRoundId,
        SourceName(r.Source),
        r.Description,
        RecordingVisibilities.Name(r.Visibility),
        r.Game,
        EngineName(r.Engine));

    internal static RecordingDetailDto Detail(
        Recording r, RecordingActor? actor, string? player, IReadOnlyList<RecordingRoundMemberDto>? round = null, bool roundWeak = false) => new(
        r.Slug,
        r.Title,
        r.UploaderName,
        r.Level,
        r.Mod,
        r.GameMode,
        r.ServerName,
        r.RecordedLocal,
        r.RecordedBy,
        r.DurationSeconds,
        Players(r.PlayersJson),
        r.FormatVersion,
        r.RecordingBytes,
        r.RecordingRawBytes,
        r.ViewCount,
        r.CommentCount,
        r.CreatedAt,
        RecordingLink(r.Slug),
        r.ServerLogBytes > 0 ? ServerLogLink(r.Slug) : null,
        ThumbnailLink(r),
        Manages(actor, r.UploaderUserId),
        player,
        round,
        actor?.IsAdmin == true,
        round is not null && roundWeak,
        r.StatsRoundId,
        SourceName(r.Source),
        r.Description,
        RecordingVisibilities.Name(r.Visibility),
        r.Game,
        EngineName(r.Engine));

    private static RecordingCommentDto CommentDto(
        RecordingComment c, bool canDelete, IReadOnlyList<RecordingCommentReactionDto> reactions) =>
        new(c.Id, c.AuthorName, c.Content, c.AtSeconds, c.CreatedAt, canDelete, reactions);

    private static List<string> Players(string json)
    {
        try
        {
            return JsonSerializer.Deserialize<List<string>>(json) ?? [];
        }
        catch (JsonException)
        {
            return [];
        }
    }
}
