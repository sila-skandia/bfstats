using System.Security.Claims;
using api.Authorization;
using api.PlayerTracking;
using api.Recordings;
using api.Shorts;
using api.Shorts.Models;
using api.tests.Recordings;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using NodaTime;
using MsOptions = Microsoft.Extensions.Options.Options;

namespace api.tests.Shorts;

/// <summary>
/// Reactions and comments on a Short (features/replay-shorts, "Reactions and comments"), through
/// their controller over an in-memory database.
/// </summary>
public sealed class ShortSocialTests : IDisposable
{
    private readonly SqliteConnection connection;
    private readonly PlayerTrackerDbContext db;
    private readonly TestClock clock = new(Instant.FromUtc(2026, 11, 29, 10, 0));
    private readonly ShortSocialService social;
    private readonly User viewer;
    private readonly User other;
    private readonly User creator;
    private readonly User unlinked;
    private readonly ReplayShort clip;
    private readonly ReplayShort share;

    public ShortSocialTests()
    {
        connection = new SqliteConnection("Filename=:memory:");
        connection.Open();
        db = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>().UseSqlite(connection).Options);
        db.Database.EnsureCreated();
        social = new ShortSocialService(db, clock);
        viewer = AddUser("viewer@example.test", "skandia");
        other = AddUser("other@example.test", "Rut");
        creator = AddUser("creator@example.test", "ration");
        unlinked = AddUser("unlinked@example.test", null);
        clip = AddShort("aaaaaaaaaa", creatorUserId: null);
        share = AddShort("bbbbbbbbbb", creatorUserId: creator.Id);
        db.SaveChanges();
    }

    public void Dispose()
    {
        db.Dispose();
        connection.Dispose();
    }

    private User AddUser(string email, string? playerName)
    {
        var user = new User { Email = email, CreatedAt = DateTime.UtcNow, LastLoggedIn = DateTime.UtcNow };
        db.Users.Add(user);
        db.SaveChanges();
        if (playerName is not null)
        {
            db.UserPlayerNames.Add(new UserPlayerName { UserId = user.Id, PlayerName = playerName, CreatedAt = DateTime.UtcNow });
        }
        return user;
    }

    private ReplayShort AddShort(string slug, int? creatorUserId)
    {
        var row = new ReplayShort
        {
            Slug = slug,
            RecordingSlug = "abcdefghjk",
            Key = $"abcdefghjk:{slug.Length}.00:{db.ReplayShorts.Local.Count + 1}",
            Kind = ShortKinds.AirToAir,
            Title = "Mustang downs BF109",
            Killer = "skandia",
            Victim = "Rut",
            Weapon = "M2",
            Level = "midway",
            Mod = "bf1942",
            VideoBytes = 10,
            CreatedAt = clock.GetCurrentInstant(),
            CreatedAtMs = clock.GetCurrentInstant().ToUnixTimeMilliseconds(),
            CreatorUserId = creatorUserId,
            CreatorName = creatorUserId is null ? null : "ration",
        };
        db.ReplayShorts.Add(row);
        return row;
    }

    private ShortSocialController Controller(User? user = null, bool admin = false)
    {
        var context = new DefaultHttpContext();
        if (user is not null)
        {
            context.User = new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim(ClaimTypes.NameIdentifier, user.Id.ToString()), .. admin ? [new Claim(ClaimTypes.Role, AppRoles.Admin)] : Array.Empty<Claim>()],
                "test"));
        }
        return new ShortSocialController(social) { ControllerContext = new ControllerContext { HttpContext = context } };
    }

    private static T Ok<T>(ActionResult<T> result) => Assert.IsAssignableFrom<T>(Assert.IsType<OkObjectResult>(result.Result).Value);

    private static ShortCommentDto Created(ActionResult<ShortCommentDto> result) =>
        Assert.IsType<ShortCommentDto>(Assert.IsType<CreatedAtActionResult>(result.Result).Value);

    [Fact]
    public async Task Reactions_AreCounted_PerKind_AndMarkTheViewersOwn()
    {
        Assert.Empty(Ok(await Controller().Reactions(clip.Slug, default)));

        Ok(await Controller(viewer).React(clip.Slug, "fire", default));
        Ok(await Controller(other).React(clip.Slug, "fire", default));
        var mine = Ok(await Controller(viewer).React(clip.Slug, "LIKE", default));
        // In the kinds' order, like first.
        Assert.Equal([("like", 1, true), ("fire", 2, true)], mine.Select(r => (r.Kind, r.Count, r.Mine)).ToList());

        // The same reaction twice is one.
        Ok(await Controller(viewer).React(clip.Slug, "fire", default));
        var theirs = Ok(await Controller(other).Reactions(clip.Slug, default));
        Assert.Equal([("like", 1, false), ("fire", 2, true)], theirs.Select(r => (r.Kind, r.Count, r.Mine)).ToList());

        // Taken back.
        var after = Ok(await Controller(viewer).Unreact(clip.Slug, "fire", default));
        Assert.Equal([("like", 1, true), ("fire", 1, false)], after.Select(r => (r.Kind, r.Count, r.Mine)).ToList());
        // Signed out, nobody's.
        Assert.All(Ok(await Controller().Reactions(clip.Slug, default)), r => Assert.False(r.Mine));
        // Reactions are the Short's own, not another's.
        Assert.Empty(Ok(await Controller().Reactions(share.Slug, default)));
    }

    [Fact]
    public async Task React_Refuses_AnUnknownKind_ASignedOutVisitor_AndAMissingShort()
    {
        Assert.Equal(StatusCodes.Status400BadRequest,
            Assert.IsType<ObjectResult>((await Controller(viewer).React(clip.Slug, "poop", default)).Result).StatusCode);
        Assert.IsType<UnauthorizedResult>((await Controller().React(clip.Slug, "like", default)).Result);
        Assert.IsType<NotFoundResult>((await Controller(viewer).React("cccccccccc", "like", default)).Result);
        Assert.IsType<NotFoundResult>((await Controller().Reactions("cccccccccc", default)).Result);
    }

    [Fact]
    public async Task Comments_ArePostedAsALinkedName_NewestFirst_AndCounted()
    {
        var first = Created(await Controller(viewer).AddComment(clip.Slug, new CreateShortCommentRequest("  what a shot  ", "SKANDIA"), default));
        Assert.Equal(("skandia", "what a shot", true), (first.AuthorName, first.Content, first.CanDelete));
        clock.Now += Duration.FromMinutes(1);
        Created(await Controller(other).AddComment(clip.Slug, new CreateShortCommentRequest("lucky", "Rut"), default));

        var page = Ok(await Controller(viewer).Comments(clip.Slug, ct: default));
        Assert.Equal(2, page.TotalCount);
        Assert.Equal([("Rut", false), ("skandia", true)], page.Items.Select(c => (c.AuthorName, c.CanDelete)).ToList());
        Assert.Equal(2, (await db.ReplayShorts.AsNoTracking().SingleAsync(s => s.Id == clip.Id)).CommentCount);
        Assert.Equal(2, ShortDto.From(await db.ReplayShorts.AsNoTracking().SingleAsync(s => s.Id == clip.Id)).CommentCount);

        // A page at a time.
        var paged = Ok(await Controller().Comments(clip.Slug, page: 2, pageSize: 1, ct: default));
        Assert.Equal(("skandia", 2, 2), (paged.Items.Single().AuthorName, paged.Page, paged.TotalPages));
    }

    [Fact]
    public async Task AddComment_Refuses_EmptyText_AnUnlinkedName_AndTooLong()
    {
        Assert.Equal(StatusCodes.Status400BadRequest, Assert.IsType<ObjectResult>(
            (await Controller(viewer).AddComment(clip.Slug, new CreateShortCommentRequest("   ", "skandia"), default)).Result).StatusCode);
        Assert.Equal(StatusCodes.Status403Forbidden, Assert.IsType<ObjectResult>(
            (await Controller(viewer).AddComment(clip.Slug, new CreateShortCommentRequest("hi", "Rut"), default)).Result).StatusCode);
        Assert.Equal(StatusCodes.Status400BadRequest, Assert.IsType<ObjectResult>(
            (await Controller(unlinked).AddComment(clip.Slug, new CreateShortCommentRequest("hi", ""), default)).Result).StatusCode);
        Assert.Equal(StatusCodes.Status400BadRequest, Assert.IsType<ObjectResult>(
            (await Controller(viewer).AddComment(clip.Slug, new CreateShortCommentRequest(new string('x', RecordingText.MaxComment + 1), "skandia"), default)).Result).StatusCode);
        Assert.IsType<UnauthorizedResult>((await Controller().AddComment(clip.Slug, new CreateShortCommentRequest("hi", "skandia"), default)).Result);
        Assert.IsType<NotFoundResult>((await Controller(viewer).AddComment("cccccccccc", new CreateShortCommentRequest("hi", "skandia"), default)).Result);
        Assert.Equal(0, await db.ReplayShortComments.CountAsync());
    }

    [Fact]
    public async Task DeleteComment_IsForItsAuthor_TheSharingCreator_OrAnAdmin()
    {
        var onShare = Created(await Controller(viewer).AddComment(share.Slug, new CreateShortCommentRequest("nice edit", "skandia"), default));
        var second = Created(await Controller(viewer).AddComment(share.Slug, new CreateShortCommentRequest("again", "skandia"), default));
        var third = Created(await Controller(viewer).AddComment(share.Slug, new CreateShortCommentRequest("third", "skandia"), default));

        // The creator sees they may remove it.
        Assert.All(Ok(await Controller(creator).Comments(share.Slug, ct: default)).Items, c => Assert.True(c.CanDelete));
        Assert.All(Ok(await Controller(other).Comments(share.Slug, ct: default)).Items, c => Assert.False(c.CanDelete));

        Assert.Equal(StatusCodes.Status403Forbidden, Assert.IsType<ObjectResult>(await Controller(other).DeleteComment(share.Slug, onShare.Id, default)).StatusCode);
        Assert.IsType<NoContentResult>(await Controller(creator).DeleteComment(share.Slug, onShare.Id, default));
        Assert.IsType<NoContentResult>(await Controller(viewer).DeleteComment(share.Slug, second.Id, default));
        Assert.IsType<NoContentResult>(await Controller(other, admin: true).DeleteComment(share.Slug, third.Id, default));
        // Not on another Short's slug.
        Assert.IsType<NotFoundResult>(await Controller(viewer, admin: true).DeleteComment(clip.Slug, third.Id, default));
        Assert.Equal(0, (await db.ReplayShorts.AsNoTracking().SingleAsync(s => s.Id == share.Id)).CommentCount);
    }

    [Fact]
    public async Task APrunedShort_TakesNothingNew_AndATakenDownOne_TakesItsRowsWithIt()
    {
        Ok(await Controller(viewer).React(clip.Slug, "like", default));
        Created(await Controller(viewer).AddComment(clip.Slug, new CreateShortCommentRequest("gg", "skandia"), default));
        await db.ReplayShorts.Where(s => s.Id == share.Id).ExecuteUpdateAsync(set => set.SetProperty(s => s.PrunedAt, clock.GetCurrentInstant()));
        Assert.IsType<NotFoundResult>((await Controller(viewer).React(share.Slug, "like", default)).Result);
        Assert.IsType<NotFoundResult>((await Controller().Comments(share.Slug, ct: default)).Result);

        await db.ReplayShorts.Where(s => s.Id == clip.Id).ExecuteDeleteAsync();
        Assert.Equal(0, await db.ReplayShortReactions.CountAsync());
        Assert.Equal(0, await db.ReplayShortComments.CountAsync());
    }

    [Fact]
    public async Task Retention_Keeps_AShortSomebodyReactedTo_OrCommentedOn()
    {
        var quiet = AddShort("cccccccccc", creatorUserId: null);
        await db.SaveChangesAsync();
        Ok(await Controller(viewer).React(clip.Slug, "rip", default));
        var commentedOn = AddShort("dddddddddd", creatorUserId: null);
        await db.SaveChangesAsync();
        Created(await Controller(viewer).AddComment(commentedOn.Slug, new CreateShortCommentRequest("gg", "skandia"), default));
        clock.Now += Duration.FromDays(8);
        db.ChangeTracker.Clear();

        var shorts = new ShortService(db, null!, clock, MsOptions.Create(new ShortsOptions()), NullLogger<ShortService>.Instance,
            recordingOptions: MsOptions.Create(new RecordingsOptions { RetentionTargetBytes = 1 }));
        var pruned = await shorts.PruneAsync(dryRun: true, default);
        // The share is a creator's and never pruned; the reacted-to and commented-on ones stay.
        Assert.Equal([quiet.Slug], pruned.Pruned.Select(p => p.Slug).ToList());
        Assert.Equal(new Bf1942RetentionDto(1, 40, 30), pruned.Bf1942);
    }

    [Fact]
    public async Task ErasingAnAccount_TakesItsShortCommentsAndReactions_AndTheirCount()
    {
        Ok(await Controller(viewer).React(clip.Slug, "love", default));
        Created(await Controller(viewer).AddComment(clip.Slug, new CreateShortCommentRequest("mine", "skandia"), default));
        Created(await Controller(other).AddComment(clip.Slug, new CreateShortCommentRequest("theirs", "Rut"), default));
        db.ChangeTracker.Clear();

        var accounts = new api.Auth.AccountService(db, NullLogger<api.Auth.AccountService>.Instance);
        var export = await accounts.ExportAsync(viewer.Id, default);
        Assert.Contains(export!.Comments, c => c.Kind == "short" && c.Content == "mine");
        Assert.Contains(export.CommentReactions!, r => r.Kind == "love");

        await accounts.DeleteAsync(viewer.Id, default);
        db.ChangeTracker.Clear();
        Assert.Equal(["theirs"], await db.ReplayShortComments.Select(c => c.Content).ToListAsync());
        Assert.Equal(0, await db.ReplayShortReactions.CountAsync());
        Assert.Equal(1, (await db.ReplayShorts.AsNoTracking().SingleAsync(s => s.Id == clip.Id)).CommentCount);
    }
}
