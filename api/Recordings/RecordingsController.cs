using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using api.Authorization;
using api.Recordings.Models;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Cors;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Options;

namespace api.Recordings;

/// <summary>
/// The REPLAY feed's API (features/replay-feed): shared bf42plus recordings, newest or most
/// watched first, their files, views and comments, and sharing one. Reading is public and
/// open to any origin, so a local viewer can browse the live feed; writing is for a
/// signed-in user, as one of their linked player names.
/// </summary>
[ApiController]
[Route("stats/recordings")]
public class RecordingsController(
    IRecordingService recordings,
    IRecordingUploadService uploads,
    IRecordingStorage storage,
    IRecordingViewCounter views,
    IConfiguration configuration,
    IRecordingRoundService rounds,
    IOptions<RecordingsOptions> options,
    IRecordingStores? stores = null) : ControllerBase
{
    /// <summary>Each game's folder; BF1942's alone where none are given (the tests).</summary>
    private readonly IRecordingStores games = stores ?? new RecordingStores(storage, bfv: null);

    /// <summary>The whole upload body: the largest recording and server log the options
    /// allow, and the multipart framing round them.</summary>
    private const long UploadLimitBytes = 120L * 1024 * 1024;

    public const string PublicReadCors = "recordings-public";
    public const string UploadLimit = "recordings-upload";
    public const string CommentLimit = "recordings-comments";
    public const string ViewLimit = "recordings-views";
    public const string ReactionLimit = "recordings-reactions";

    /// <summary>The feed, narrowed to one <paramref name="server"/>, one
    /// <paramref name="uploader"/>, the rounds one <paramref name="player"/> played in, or any
    /// of them together. A name may be given as bfstats.io has it or as a recording wrote it.
    /// <paramref name="source"/> (<c>server</c> or <c>client</c>) keeps the cards with a
    /// recording by that kind of recorder (features/recording-source).
    /// Each card says whether the signed-in viewer may rename or delete it. <paramref name="game"/>
    /// is the site's game (<c>bf1942</c>, the default, or <c>bfv</c>): no feed mixes the two
    /// (features/bfv-through-bfstats). <paramref name="includeShorts"/> adds the clips
    /// from the public perspectives in this page of rounds.</summary>
    [HttpGet]
    [EnableCors(PublicReadCors)]
    public async Task<ActionResult<PagedRecordingsDto>> List(
        [FromQuery] string? sort, [FromQuery] string? server, [FromQuery] string? uploader,
        [FromQuery] string? player, [FromQuery] string? source,
        [FromQuery] int page = 1, [FromQuery] int pageSize = RecordingService.DefaultPageSize,
        [FromQuery] string? game = null, [FromQuery] bool includeShorts = false, CancellationToken ct = default)
    {
        var filter = RecordingFilter.From(server, uploader, player, source, game);
        var feed = await recordings.ListAsync(sort, page, pageSize, filter, Actor(), ct, includeShorts);
        // Someone opening or re-sorting the feed, not every page of it they scroll.
        if (page <= 1) ReplayUsage.Record(HttpContext, ReplayUsage.Feed, detail: FeedDetail(sort, server, uploader, player, source));
        return Ok(feed);
    }

    /// <summary>The sort word and which filters were on, for the usage event: what the visitor
    /// asked the feed for, never the names they typed.</summary>
    private static string FeedDetail(string? sort, string? server, string? uploader, string? player, string? source)
    {
        var filters = new List<string>();
        if (!string.IsNullOrWhiteSpace(server)) filters.Add("server");
        if (!string.IsNullOrWhiteSpace(uploader)) filters.Add("uploader");
        if (!string.IsNullOrWhiteSpace(player)) filters.Add("player");
        if (!string.IsNullOrWhiteSpace(source)) filters.Add("source");
        var by = string.IsNullOrWhiteSpace(sort) ? "default" : sort.Trim().ToLowerInvariant();
        return filters.Count == 0 ? by : $"{(by.Length <= 20 ? by : "other")}+{string.Join('+', filters)}";
    }

    /// <summary>The servers and uploaders the feed can be narrowed to, each with how many
    /// recordings it would show beside the other filter (and the source, when one is asked).</summary>
    [HttpGet("filters")]
    [EnableCors(PublicReadCors)]
    public async Task<ActionResult<RecordingFiltersDto>> Filters(
        [FromQuery] string? server, [FromQuery] string? uploader, [FromQuery] string? source, [FromQuery] string? game = null,
        CancellationToken ct = default) =>
        Ok(await recordings.FiltersAsync(RecordingFilter.From(server, uploader, source: source, game: game), ct));

    /// <summary>The signed-in viewer: the player names they can post as.</summary>
    [HttpGet("me")]
    [EnableCors(api.Auth.SiteCors.Policy)]
    [Authorize]
    public async Task<ActionResult<RecordingViewerDto>> Me(CancellationToken ct) =>
        Actor() is { } actor ? Ok(await recordings.ViewerAsync(actor, ct)) : Unauthorized();

    [HttpGet("{slug:length(10)}")]
    [EnableCors(PublicReadCors)]
    public async Task<ActionResult<RecordingDetailDto>> Get(string slug, CancellationToken ct) =>
        await recordings.GetAsync(slug, Actor(), ct) is { } detail ? Ok(detail) : NotFound();

    /// <summary>A recording's short link (features/replay-feed, "Short links"): HAProxy sends
    /// <c>replay.bfstats.io/&lt;slug&gt;</c> and the play host's <c>/replay/&lt;slug&gt;</c> here. A
    /// page that goes on to the replay at <c>?t=</c>, with the title, round and cover for
    /// whatever unfurls the link. A slug retyped in capitals still finds its recording.
    /// <c>?edit=</c> names a creator's edit of a clip of it (features/replay-creator-view,
    /// "Sharing an edit"): the unfurl names the edit, and the replay opens it. A recording
    /// with no frame of its own, nor its round's, is pictured by its level's loading screen.
    /// The play host sends a link preview of a recording's page in the feed
    /// (<c>/play/?tab=replay&amp;rec=&lt;slug&gt;</c>) here too (mesh/nginx.conf).</summary>
    [HttpGet("/replay/{slug}")]
    public async Task<ContentResult> ShortLink(
        string slug, [FromQuery] string? t, CancellationToken ct, [FromQuery] string? edit = null,
        [FromServices] IRecordingEditService? edits = null, [FromServices] IRecordingLevelArt? levelArt = null)
    {
        var detail = RecordingStorage.CleanSlug(slug.ToLowerInvariant()) is { } clean
            ? await recordings.GetAsync(clean, null, ct)
            : null;
        Response.Headers.XContentTypeOptions = "nosniff";
        Response.Headers.ContentSecurityPolicy = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
        var play = options.Value.PlayOrigin.TrimEnd('/');
        if (detail is null)
        {
            return new ContentResult
            {
                Content = RecordingShortLink.Missing(play),
                ContentType = "text/html; charset=utf-8",
                StatusCode = StatusCodes.Status404NotFound,
            };
        }
        Response.Headers.CacheControl = "public, max-age=300";
        ReplayUsage.Record(HttpContext, ReplayUsage.Link, detail: edit is null ? null : "edit");
        // An edit of another recording, or none by that code, is the recording's own link.
        var shared = edits is not null && RecordingEditService.CleanCode(edit) is { } code
            ? await edits.GetAsync(code, ct)
            : null;
        if (shared is not null && shared.Slug != detail.Slug) shared = null;
        var art = levelArt is not null && RecordingShortLink.Cover(detail) is null
            ? await levelArt.UrlAsync(detail.Mod, detail.Level, ct)
            : null;
        return Content(
            RecordingShortLink.Page(
                detail, play, options.Value.ShortLinkOrigin.TrimEnd('/'), RecordingShortLink.Moment(t), shared, art),
            "text/html; charset=utf-8");
    }

    /// <summary>The recording, gzipped on disk and sent as it is (<c>Content-Encoding:
    /// gzip</c>): the browser unpacks it, and nothing here spends CPU compressing.</summary>
    [HttpGet("{slug:length(10)}.ndjson")]
    [EnableCors(PublicReadCors)]
    public Task<IActionResult> RecordingFile(string slug, CancellationToken ct = default) =>
        GzippedAsync(slug, folder => folder.RecordingPath, "application/x-ndjson", ct);

    [HttpGet("{slug:length(10)}.xml")]
    [EnableCors(PublicReadCors)]
    public Task<IActionResult> ServerLogFile(string slug, CancellationToken ct = default) =>
        GzippedAsync(slug, folder => folder.ServerLogPath, "text/xml", ct);

    /// <summary>The cover. Its link carries a version (<c>?v=</c>), so it keeps a year.</summary>
    [HttpGet("{slug:length(10)}.jpg")]
    [EnableCors(PublicReadCors)]
    public async Task<IActionResult> Thumbnail(string slug, CancellationToken ct = default)
    {
        if (RecordingStorage.CleanSlug(slug) is not { } clean) return NotFound();
        if (await FolderOfAsync(clean, ct) is not { } folder) return NotFound();
        var path = folder.ThumbnailPath(clean);
        if (!folder.IsPlainFile(path)) return NotFound();
        Inert();
        Response.Headers.CacheControl = "public, max-age=31536000, immutable";
        return PhysicalFile(path, "image/jpeg");
    }

    /// <summary>Sets the cover: an image in the body, a frame the replay page grabbed.</summary>
    [HttpPut("{slug:length(10)}/thumbnail")]
    [EnableCors(api.Auth.SiteCors.Policy)]
    [Authorize]
    [RequestSizeLimit(RecordingThumbnails.MaxBytes + 1)]
    [DisableFormValueModelBinding]
    [EnableRateLimiting(CommentLimit)]
    public async Task<ActionResult<RecordingDetailDto>> SetThumbnail(string slug, CancellationToken ct)
    {
        if (Actor() is not { } actor) return Unauthorized();
        try
        {
            return await recordings.SetThumbnailAsync(slug, actor, Request.Body, ct) is { } detail ? Ok(detail) : NotFound();
        }
        catch (RecordingRejectedException ex)
        {
            return Rejected(ex);
        }
    }

    /// <summary>Sets the cover of a recording that has none, from a frame the cover job
    /// filmed (scripts/recording-covers.mjs, the nightly's): most recordings come straight from
    /// a player's game with nobody at a browser to pick a frame, and a link to one previews
    /// with its picture. The job signs in as the Shorts render job does, an admin's app sign-in
    /// (scripts/shorts-sign-in.mjs); anyone else is a 401 (signed out) or 403. A
    /// recording that has a cover keeps it (409). The body is the image whatever type it is
    /// sent as: sent as a form (curl's default for a body), MVC would read it as one before
    /// the action ran and fail on the bytes, a 500 (seen on the live API, 2026-11-23).</summary>
    [HttpPut("{slug:length(10)}/filmed-cover")]
    [RequestSizeLimit(RecordingThumbnails.MaxBytes + 1)]
    [DisableFormValueModelBinding]
    public async Task<ActionResult<RecordingDetailDto>> SetFilmedCover(string slug, CancellationToken ct)
    {
        if (User.Identity?.IsAuthenticated != true)
        {
            return StatusCode(StatusCodes.Status401Unauthorized, new { message = "Sign in as an admin." });
        }
        if (!User.IsInRole(api.Authorization.AppRoles.Admin) && !api.Authorization.AppRoles.HasAdminEmail(User))
        {
            return StatusCode(StatusCodes.Status403Forbidden, new { message = "Only an admin can do that." });
        }
        try
        {
            return await recordings.SetFilmedThumbnailAsync(slug, Request.Body, ct) is { } detail ? Ok(detail) : NotFound();
        }
        catch (RecordingRejectedException ex)
        {
            return Rejected(ex);
        }
    }

    [HttpPost]
    [Authorize]
    [EnableCors(api.Auth.SiteCors.Policy)]
    [RequestSizeLimit(UploadLimitBytes)]
    [DisableFormValueModelBinding]
    [EnableRateLimiting(UploadLimit)]
    public async Task<ActionResult<RecordingDetailDto>> Upload(CancellationToken ct)
    {
        if (Actor() is not { } actor) return Unauthorized();
        try
        {
            var detail = await uploads.UploadAsync(Request.ContentType, Request.Body, Request.ContentLength, actor, ct);
            ReplayUsage.Record(HttpContext, ReplayUsage.Upload, detail.Slug);
            return CreatedAtAction(nameof(Get), new { slug = detail.Slug }, detail);
        }
        catch (RecordingRejectedException ex)
        {
            return Rejected(ex);
        }
    }

    [HttpPatch("{slug:length(10)}")]
    [EnableCors(api.Auth.SiteCors.Policy)]
    [Authorize]
    public async Task<ActionResult<RecordingDetailDto>> Rename(string slug, [FromBody] UpdateRecordingRequest request, CancellationToken ct)
    {
        if (Actor() is not { } actor) return Unauthorized();
        try
        {
            return await recordings.UpdateAsync(slug, actor, request, ct) is { } detail ? Ok(detail) : NotFound();
        }
        catch (RecordingRejectedException ex)
        {
            return Rejected(ex);
        }
    }

    [HttpDelete("{slug:length(10)}")]
    [EnableCors(api.Auth.SiteCors.Policy)]
    [Authorize]
    public async Task<IActionResult> Delete(string slug, CancellationToken ct)
    {
        if (Actor() is not { } actor) return Unauthorized();
        try
        {
            return await recordings.DeleteAsync(slug, actor, ct) ? NoContent() : NotFound();
        }
        catch (RecordingRejectedException ex)
        {
            return Rejected(ex);
        }
    }

    /// <summary>An admin puts this recording in the round of another (features/replay-feed,
    /// "Rounds"): <c>{ "with": "&lt;its slug or any link to it&gt;" }</c>. The recording's page
    /// after. Two recordings whose files fall short of what detection needs are a 409 with the
    /// evidence (<c>evidence</c>) until the request says <c>"confirm": true</c>.</summary>
    [HttpPost("{slug:length(10)}/round")]
    [Authorize]
    public async Task<ActionResult<RecordingDetailDto>> LinkRound(
        string slug, [FromBody] LinkRecordingRoundRequest request, CancellationToken ct)
    {
        if (Actor() is not { } actor) return Unauthorized();
        try
        {
            if (!await rounds.LinkAsync(slug, request.With, actor, request.Confirm, ct)) return NotFound();
            return await recordings.GetAsync(slug, actor, ct) is { } detail ? Ok(detail) : NotFound();
        }
        catch (RecordingRejectedException ex)
        {
            return Rejected(ex);
        }
    }

    /// <summary>An admin takes this recording out of its round, for good: detection never
    /// puts it back with those recordings. The recording's page after.</summary>
    [HttpDelete("{slug:length(10)}/round")]
    [Authorize]
    public async Task<ActionResult<RecordingDetailDto>> SeparateRound(string slug, CancellationToken ct)
    {
        if (Actor() is not { } actor) return Unauthorized();
        try
        {
            if (!await rounds.SeparateAsync(slug, actor, ct)) return NotFound();
            return await recordings.GetAsync(slug, actor, ct) is { } detail ? Ok(detail) : NotFound();
        }
        catch (RecordingRejectedException ex)
        {
            return Rejected(ex);
        }
    }

    /// <summary>The replay page says so when it opens a recording. Counted a few seconds
    /// later, in a batch, once per viewer per window: accepted either way.</summary>
    [HttpPost("{slug:length(10)}/views")]
    [EnableCors(api.Auth.SiteCors.Policy)]
    [EnableRateLimiting(ViewLimit)]
    public async Task<IActionResult> View(string slug, CancellationToken ct)
    {
        if (await recordings.WatchableIdAsync(slug, ct) is not { } id) return NotFound();
        views.Enqueue(id, ViewerKey());
        ReplayUsage.Record(HttpContext, ReplayUsage.View, slug.ToLowerInvariant());
        return Accepted();
    }

    [HttpGet("{slug:length(10)}/comments")]
    [EnableCors(PublicReadCors)]
    public async Task<ActionResult<PagedRecordingCommentsDto>> Comments(
        string slug, [FromQuery] string? sort, [FromQuery] int page = 1, [FromQuery] int pageSize = 20,
        CancellationToken ct = default) =>
        await recordings.CommentsAsync(slug, sort, page, pageSize, Actor(), ct) is { } comments ? Ok(comments) : NotFound();

    [HttpPost("{slug:length(10)}/comments")]
    [Authorize]
    [EnableRateLimiting(CommentLimit)]
    public async Task<ActionResult<RecordingCommentDto>> AddComment(
        string slug, [FromBody] CreateRecordingCommentRequest request, CancellationToken ct)
    {
        if (Actor() is not { } actor) return Unauthorized();
        try
        {
            if (await recordings.AddCommentAsync(slug, actor, request, ct) is not { } comment) return NotFound();
            ReplayUsage.Record(HttpContext, ReplayUsage.Comment, slug.ToLowerInvariant());
            return CreatedAtAction(nameof(Comments), new { slug }, comment);
        }
        catch (RecordingRejectedException ex)
        {
            return Rejected(ex);
        }
    }

    [HttpDelete("{slug:length(10)}/comments/{commentId:int}")]
    [Authorize]
    public async Task<IActionResult> DeleteComment(string slug, int commentId, CancellationToken ct)
    {
        if (Actor() is not { } actor) return Unauthorized();
        try
        {
            return await recordings.DeleteCommentAsync(slug, commentId, actor, ct) ? NoContent() : NotFound();
        }
        catch (RecordingRejectedException ex)
        {
            return Rejected(ex);
        }
    }

    /// <summary>Likes a comment, or gives it another reaction (features/replay-feed, "Likes
    /// and reactions"); answers the comment's reactions. Any signed-in account may react: a
    /// reaction is a count, and needs no linked player name.</summary>
    [HttpPut("{slug:length(10)}/comments/{commentId:int}/reactions/{kind}")]
    [Authorize]
    [EnableRateLimiting(ReactionLimit)]
    public Task<ActionResult<IReadOnlyList<RecordingCommentReactionDto>>> React(
        string slug, int commentId, string kind, CancellationToken ct) => SetReaction(slug, commentId, kind, true, ct);

    /// <summary>Takes a like or reaction back; answers the comment's reactions.</summary>
    [HttpDelete("{slug:length(10)}/comments/{commentId:int}/reactions/{kind}")]
    [Authorize]
    [EnableRateLimiting(ReactionLimit)]
    public Task<ActionResult<IReadOnlyList<RecordingCommentReactionDto>>> Unreact(
        string slug, int commentId, string kind, CancellationToken ct) => SetReaction(slug, commentId, kind, false, ct);

    private async Task<ActionResult<IReadOnlyList<RecordingCommentReactionDto>>> SetReaction(
        string slug, int commentId, string kind, bool on, CancellationToken ct)
    {
        if (Actor() is not { } actor) return Unauthorized();
        try
        {
            if (await recordings.ReactAsync(slug, commentId, kind, on, actor, ct) is not { } reactions) return NotFound();
            // Giving one is use; taking one back is not.
            if (on) ReplayUsage.Record(HttpContext, ReplayUsage.Reaction, slug.ToLowerInvariant(), kind.Length <= 20 ? kind.ToLowerInvariant() : "other");
            return Ok(reactions);
        }
        catch (RecordingRejectedException ex)
        {
            return Rejected(ex);
        }
    }

    /// <summary>The folder a recording's files are in: its own game's, from its row, so a file
    /// is never looked for anywhere else (features/bfv-through-bfstats). A slug with no row has
    /// no files to serve.</summary>
    private async Task<IRecordingStorage?> FolderOfAsync(string slug, CancellationToken ct) =>
        await recordings.GameAsync(slug, ct) is { } game ? games.Find(game) : null;

    private async Task<IActionResult> GzippedAsync(
        string slug, Func<IRecordingStorage, Func<string, string>> pathOf, string contentType, CancellationToken ct)
    {
        if (RecordingStorage.CleanSlug(slug) is not { } clean) return NotFound();
        if (await FolderOfAsync(clean, ct) is not { } folder) return NotFound();
        var path = pathOf(folder)(clean);
        if (!folder.IsPlainFile(path)) return NotFound();
        Inert();
        Response.Headers.ContentEncoding = "gzip";
        // A slug is never reused, so a file never changes under its name.
        Response.Headers.CacheControl = "public, max-age=86400";
        return PhysicalFile(path, contentType);
    }

    /// <summary>
    /// A shared file is someone's upload, served from bfstats.io itself. The replay reads it
    /// with fetch, which none of this touches; a browser sent to it directly must not take it
    /// for a page. An XML document can carry XHTML script, and a browser runs that in an XML
    /// page as it would in HTML, with the site's cookies: so the type is the one stated, and
    /// a page it becomes anyway has no scripts, loads nothing and has no origin.
    /// </summary>
    private void Inert()
    {
        Response.Headers.XContentTypeOptions = "nosniff";
        Response.Headers.ContentSecurityPolicy = "default-src 'none'; sandbox";
    }

    private ObjectResult Rejected(RecordingRejectedException ex) =>
        StatusCode(ex.StatusCode, new { message = ex.Message, existingSlug = ex.ExistingSlug, evidence = ex.Evidence });

    private RecordingActor? Actor()
    {
        if (User.Identity?.IsAuthenticated != true) return null;
        var id = User.FindFirstValue(ClaimTypes.NameIdentifier) ?? User.FindFirstValue("sub");
        if (!int.TryParse(id, out var userId)) return null;
        var admin = User.IsInRole(AppRoles.Admin) || AppRoles.HasAdminEmail(User);
        return new RecordingActor(userId, admin);
    }

    /// <summary>Who is watching, for counting them once: a signed-in user's id, else a keyed
    /// hash of the address and browser, so that neither is kept.</summary>
    private string ViewerKey()
    {
        if (Actor() is { } actor) return $"u:{actor.UserId}";
        var secret = configuration["RefreshToken:Secret"] ?? configuration["Jwt:Issuer"] ?? "bfstats";
        var key = SHA256.HashData(Encoding.UTF8.GetBytes($"recording-views|{secret}"));
        var visitor = Encoding.UTF8.GetBytes($"{ClientAddress.Of(HttpContext)}|{Request.Headers.UserAgent}");
        return $"a:{Convert.ToHexStringLower(HMACSHA256.HashData(key, visitor))[..32]}";
    }
}
