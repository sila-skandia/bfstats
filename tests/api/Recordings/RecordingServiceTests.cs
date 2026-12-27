using api.Auth;
using api.PlayerTracking;
using api.Recordings;
using api.Recordings.Models;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using NodaTime;
using SixLabors.ImageSharp;
using SixLabors.ImageSharp.PixelFormats;

namespace api.tests.Recordings;

public sealed class RecordingServiceTests : IDisposable
{
    private readonly RecordingFixture fixture = new();

    public void Dispose() => fixture.Dispose();

    private Task<RecordingDetailDto> Share(string salt) => fixture.UploadAsync(
        RecordingFixture.Midway(salt),
        new RecordingUploadMeta($"Round {salt}", "skandia", null, null, null, null, null, null, null, null));

    [Fact]
    public async Task List_IsNewestFirstOrMostWatchedFirst()
    {
        var first = await Share("one");
        var second = await Share("two");
        var third = await Share("three");
        await fixture.Db.Recordings.Where(r => r.Slug == first.Slug)
            .ExecuteUpdateAsync(set => set.SetProperty(r => r.ViewCount, 9));

        var recent = await fixture.Service.ListAsync(null, 1, 24, RecordingFilter.None, null, default);
        var watched = await fixture.Service.ListAsync("views", 1, 24, RecordingFilter.None, null, default);

        Assert.Equal([third.Slug, second.Slug, first.Slug], recent.Items.Select(i => i.Slug));
        Assert.Equal([first.Slug, third.Slug, second.Slug], watched.Items.Select(i => i.Slug));
        Assert.Equal(3, recent.TotalCount);
        Assert.True(recent.Storage.UsedBytes > 0);
        Assert.Equal(fixture.Options.Value.QuotaBytes, recent.Storage.QuotaBytes);
    }

    /// <summary>The uploader's name links to their page on bfstats.io when the site has a
    /// human player by it.</summary>
    [Fact]
    public async Task List_AndDetail_NameTheUploadersPlayerPage()
    {
        fixture.Db.Players.Add(new Player { Name = "skandia", FirstSeen = DateTime.UtcNow, LastSeen = DateTime.UtcNow });
        // A bot by the other uploader's name is no page of theirs.
        fixture.Db.Players.Add(new Player { Name = "Rut", FirstSeen = DateTime.UtcNow, LastSeen = DateTime.UtcNow, AiBot = true });
        await fixture.Db.SaveChangesAsync();
        var mine = await Share("mine");
        var theirs = await fixture.UploadAsync(
            RecordingFixture.Midway("theirs"), RecordingFixture.Meta(authorName: "Rut"), actor: fixture.AsOther);

        var list = await fixture.Service.ListAsync(null, 1, 24, RecordingFilter.None, null, default);
        var detail = await fixture.Service.GetAsync(mine.Slug, null, default);

        Assert.Equal("skandia", mine.UploaderPlayer);
        Assert.Equal("skandia", list.Items.Single(i => i.Slug == mine.Slug).UploaderPlayer);
        Assert.Equal("skandia", detail!.UploaderPlayer);
        Assert.Equal("Rut", theirs.UploaderName);
        Assert.Null(list.Items.Single(i => i.Slug == theirs.Slug).UploaderPlayer);
    }

    /// <summary>A clan tag's cp1252 bullets: the recording writes the byte 0x95, the site has
    /// the bullet BFList read it as, and the page is found under the site's spelling.</summary>
    [Fact]
    public async Task Detail_FindsARecordedNameUnderTheSpellingBflistGaveIt()
    {
        fixture.Db.Players.Add(new Player { Name = "=\u2022NDR\u2022=Lapu", FirstSeen = DateTime.UtcNow, LastSeen = DateTime.UtcNow });
        await fixture.Db.SaveChangesAsync();
        var text = RecordingFixture.Midway("clan").Replace("\"skandia\",1]", "\"=\\u0095NDR\\u0095=Lapu\",1]", StringComparison.Ordinal);

        var shared = await fixture.UploadAsync(text, RecordingFixture.Meta(), actor: fixture.AsUnlinked);

        Assert.Equal("=\u0095NDR\u0095=Lapu", shared.UploaderName);
        Assert.Equal("=\u2022NDR\u2022=Lapu", shared.UploaderPlayer);
    }

    [Fact]
    public async Task List_PagesOnTheServer()
    {
        for (var i = 0; i < 5; i++) await Share($"r{i}");

        var page = await fixture.Service.ListAsync(null, 2, 2, RecordingFilter.None, null, default);

        Assert.Equal(2, page.Items.Count);
        Assert.Equal(5, page.TotalCount);
        Assert.Equal(3, page.TotalPages);
        Assert.Equal("Round r2", page.Items[0].Title);
    }

    [Fact]
    public async Task List_LeavesOutARecordingWhoseFileIsMissing()
    {
        var gone = await Share("gone");
        await Share("here");
        File.Delete(fixture.Storage.RecordingPath(gone.Slug));
        var reconciler = new RecordingFileReconciler(
            new ServiceCollection().AddSingleton(fixture.Db).BuildServiceProvider().GetRequiredService<IServiceScopeFactory>(),
            fixture.Storage, NullLogger<RecordingFileReconciler>.Instance);

        await reconciler.ReconcileAsync(default);

        var feed = await fixture.Service.ListAsync(null, 1, 24, RecordingFilter.None, null, default);
        Assert.Single(feed.Items);
        Assert.Null(await fixture.Service.GetAsync(gone.Slug, null, default));
    }

    private const string Moon = "MoonGamers.com | Est. 2004";

    private Task<RecordingDetailDto> ShareAsRut(string salt) => fixture.UploadAsync(
        RecordingFixture.Midway(salt), actor: fixture.AsOther,
        meta: new RecordingUploadMeta($"Round {salt}", "Rut", null, null, null, null, null, null, null, null));

    private Task OnServer(string slug, string server) =>
        fixture.Db.Recordings.Where(r => r.Slug == slug).ExecuteUpdateAsync(set => set.SetProperty(r => r.ServerName, server));

    [Fact]
    public async Task List_NarrowsToAServerAnUploaderOrBoth()
    {
        var mine = await Share("mine");
        var theirs = await ShareAsRut("theirs");
        var elsewhere = await Share("elsewhere");
        await OnServer(elsewhere.Slug, "Other");

        var list = (string? server, string? uploader) =>
            fixture.Service.ListAsync(null, 1, 24, RecordingFilter.From(server, uploader), null, default);
        var onMoon = await list($"  {Moon} ", null);
        var byMe = await list(null, "skandia");
        var both = await list(Moon, "skandia");
        var none = await list("Other", "Rut");
        var everything = await list("", " ");

        Assert.Equal([theirs.Slug, mine.Slug], onMoon.Items.Select(i => i.Slug));
        Assert.Equal(2, onMoon.TotalCount);
        Assert.Equal([elsewhere.Slug, mine.Slug], byMe.Items.Select(i => i.Slug));
        Assert.Equal([mine.Slug], both.Items.Select(i => i.Slug));
        Assert.Empty(none.Items);
        Assert.Equal(0, none.TotalCount);
        Assert.Equal(1, none.TotalPages);
        Assert.Equal(3, everything.TotalCount);
        // The space used is everyone's, whatever the feed shows.
        Assert.Equal(everything.Storage.UsedBytes, none.Storage.UsedBytes);
    }

    [Fact]
    public async Task List_StorageCountsTheShortsOnTheVolume()
    {
        // The Shorts live under the recordings root and share its quota; the meter once left them
        // out and showed 241 MB of a volume holding about 3.3 GB (2026-11-11).
        var shared = await Share("meter");
        var before = await VolumeUsage.StoredBytesAsync(fixture.Db, default);
        fixture.Db.ReplayShorts.Add(new api.Shorts.Models.ReplayShort
        {
            Slug = "abcdefghij", RecordingSlug = shared.Slug, Key = "k", Kind = "sniper",
            VideoBytes = 7_000_000, PosterBytes = 50_000, CreatedAt = Instant.FromUnixTimeSeconds(1_800_000_000),
        });
        await fixture.Db.SaveChangesAsync();

        var after = await VolumeUsage.StoredBytesAsync(fixture.Db, default);
        var page = await fixture.Service.ListAsync(null, 1, 24, RecordingFilter.None, null, default);

        Assert.Equal(before + 7_050_000, after);
        Assert.Equal(after, page.Storage.UsedBytes);
        Assert.Equal(20L << 30, page.Storage.TargetBytes);
        Assert.Equal(25L << 30, page.Storage.QuotaBytes);
        var bfv = await fixture.Service.ListAsync(null, 1, 24, RecordingFilter.None with { Game = RecordingGames.Bfv }, null, default);
        Assert.Null(bfv.Storage.TargetBytes);
    }

    /// <summary>Gives a recording these players, in its list and in the rows a player's page finds it by.</summary>
    private async Task WithPlayers(string slug, params string[] players)
    {
        var id = await fixture.Db.Recordings.Where(r => r.Slug == slug).Select(r => r.Id).SingleAsync();
        await fixture.Db.Recordings.Where(r => r.Id == id)
            .ExecuteUpdateAsync(set => set.SetProperty(r => r.PlayersJson, System.Text.Json.JsonSerializer.Serialize(players)));
        await fixture.Db.RecordingPlayers.Where(p => p.RecordingId == id).ExecuteDeleteAsync();
        fixture.Db.ChangeTracker.Clear();
        fixture.Db.RecordingPlayers.AddRange(players.Select(name => new RecordingPlayer { RecordingId = id, PlayerName = name }));
        await fixture.Db.SaveChangesAsync();
        fixture.Db.ChangeTracker.Clear();
    }

    [Fact]
    public async Task Upload_KeepsTheRoundsPlayersAndDeleteTakesThemAway()
    {
        var shared = await Share("players");
        var id = await fixture.Db.Recordings.Where(r => r.Slug == shared.Slug).Select(r => r.Id).SingleAsync();

        var names = await fixture.Db.RecordingPlayers.Where(p => p.RecordingId == id).Select(p => p.PlayerName).OrderBy(n => n).ToListAsync();
        // Midway's roster and its later join, bots included, each once.
        Assert.Equal(["Bot", "Lapu", "Rut", "skandia"], names);
        Assert.Equal([shared.Slug], (await fixture.Service.ListAsync(null, 1, 24, RecordingFilter.From(null, null, "Lapu"), null, default)).Items.Select(i => i.Slug));

        Assert.True(await fixture.Service.DeleteAsync(shared.Slug, fixture.AsUploader, default));
        fixture.Db.ChangeTracker.Clear();
        Assert.Empty(await fixture.Db.RecordingPlayers.ToListAsync());
    }

    [Fact]
    public async Task Migration_BackfillsThePlayersOfRecordingsSharedBefore()
    {
        var before = await Share("before");
        await WithPlayers(before.Slug);
        await fixture.Db.Recordings.Where(r => r.Slug == before.Slug)
            .ExecuteUpdateAsync(set => set.SetProperty(r => r.PlayersJson, "[\"Rut\",\"Ace\\u0099\",\"\",\"Rut\"]"));
        var broken = await Share("broken");
        await WithPlayers(broken.Slug);
        await fixture.Db.Recordings.Where(r => r.Slug == broken.Slug)
            .ExecuteUpdateAsync(set => set.SetProperty(r => r.PlayersJson, "not json"));

        await fixture.Db.Database.ExecuteSqlRawAsync(api.Migrations.AddRecordingPlayers.BackfillSql);
        // Run twice, it adds nothing more.
        await fixture.Db.Database.ExecuteSqlRawAsync(api.Migrations.AddRecordingPlayers.BackfillSql);

        var rows = await fixture.Db.RecordingPlayers.Select(p => p.PlayerName).OrderBy(n => n).ToListAsync();
        Assert.Equal(["Ace\u0099", "Rut"], rows);
        // Asked by the name bfstats.io has.
        Assert.Equal([before.Slug], (await fixture.Service.ListAsync(null, 1, 24, RecordingFilter.From(null, null, "Ace\u2122"), null, default)).Items.Select(i => i.Slug));
    }

    [Fact]
    public async Task List_NarrowsToTheRoundsAPlayerPlayedIn()
    {
        var both = await Share("both");
        var onlyLapu = await Share("lapu");
        var neither = await Share("neither");
        await WithPlayers(both.Slug, "Rut", "Lapu");
        await WithPlayers(onlyLapu.Slug, "Lapu", "skandia");
        await WithPlayers(neither.Slug, "skandia", "Lapuu");

        var list = (string player) =>
            fixture.Service.ListAsync(null, 1, 24, RecordingFilter.From(null, null, player), null, default);

        Assert.Equal([onlyLapu.Slug, both.Slug], (await list("Lapu")).Items.Select(i => i.Slug));
        Assert.Equal([both.Slug], (await list("Rut")).Items.Select(i => i.Slug));
        // Whole names only: not a prefix, and not another case.
        Assert.Empty((await list("Lap")).Items);
        Assert.Empty((await list("lapu")).Items);
        // With the uploader filter, rounds they played in and shared.
        var sharedAndPlayed = await fixture.Service.ListAsync(null, 1, 24, RecordingFilter.From(null, "skandia", "Rut"), null, default);
        Assert.Equal([both.Slug], sharedAndPlayed.Items.Select(i => i.Slug));
    }

    [Fact]
    public async Task List_FindsANameAsTheSiteHasItOrAsTheRecordingWroteIt()
    {
        var round = await Share("symbols");
        // A recording writes byte 0x99 as U+0099; BFList, and so bfstats.io, reads it as cp1252's trade mark.
        await WithPlayers(round.Slug, "Ace\u0099");
        await OnServer(round.Slug, "\u0095 Bullet Server");

        var bySiteName = await fixture.Service.ListAsync(null, 1, 24, RecordingFilter.From("\u2022 Bullet Server", null, "Ace\u2122"), null, default);
        var byRecordedName = await fixture.Service.ListAsync(null, 1, 24, RecordingFilter.From("\u0095 Bullet Server", null, "Ace\u0099"), null, default);

        Assert.Equal([round.Slug], bySiteName.Items.Select(i => i.Slug));
        Assert.Equal([round.Slug], byRecordedName.Items.Select(i => i.Slug));
    }

    [Fact]
    public async Task Filters_CountEachChoiceWithinTheOtherFilter()
    {
        await Share("a");
        await ShareAsRut("b");
        await OnServer((await Share("c")).Slug, "Other");
        var unnamed = await Share("d");
        await fixture.Db.Recordings.Where(r => r.Slug == unnamed.Slug).ExecuteUpdateAsync(set => set
            .SetProperty(r => r.ServerName, "")
            .SetProperty(r => r.UploaderName, "anna"));
        var gone = await Share("gone");
        await fixture.Db.Recordings.Where(r => r.Slug == gone.Slug).ExecuteUpdateAsync(set => set
            .SetProperty(r => r.FileMissing, true)
            .SetProperty(r => r.UploaderName, "absent"));

        var choices = (RecordingFiltersDto f) => (
            f.Servers.Select(c => (c.Name, c.Count)).ToList(),
            f.Uploaders.Select(c => (c.Name, c.Count)).ToList());
        var (servers, uploaders) = choices(await fixture.Service.FiltersAsync(RecordingFilter.None, default));
        var (serversOnOther, uploadersOnOther) = choices(await fixture.Service.FiltersAsync(RecordingFilter.From("Other", null), default));
        var (serversByRut, uploadersByRut) = choices(await fixture.Service.FiltersAsync(RecordingFilter.From(null, "Rut"), default));

        // By name ignoring case; a recording naming no server has no server to pick, and one
        // whose file is gone is not counted.
        Assert.Equal([(Moon, 2), ("Other", 1)], servers);
        Assert.Equal([("anna", 1), ("Rut", 1), ("skandia", 2)], uploaders);
        // A server picked narrows the uploaders, not the servers, and the other way round.
        Assert.Equal(servers, serversOnOther);
        Assert.Equal([("skandia", 1)], uploadersOnOther);
        Assert.Equal([(Moon, 1)], serversByRut);
        Assert.Equal(uploaders, uploadersByRut);
    }

    [Fact]
    public async Task FileCheck_LeavesTheRecordingsAloneWhileTheirDirectoryIsNotThere()
    {
        var shared = await Share("here");
        var unmounted = new RecordingStorage(Microsoft.Extensions.Options.Options.Create(
            fixture.Options.Value with { Path = "/proc/bfstats-recordings-not-mounted" }));
        var reconciler = new RecordingFileReconciler(
            new ServiceCollection().AddSingleton(fixture.Db).BuildServiceProvider().GetRequiredService<IServiceScopeFactory>(),
            unmounted, NullLogger<RecordingFileReconciler>.Instance);

        await reconciler.ReconcileAsync(default);

        Assert.False(unmounted.Available);
        Assert.NotNull(await fixture.Service.GetAsync(shared.Slug, null, default));
        var refused = Assert.Throws<RecordingRejectedException>(() => unmounted.IncomingPath());
        Assert.Equal(503, refused.StatusCode);
    }

    [Fact]
    public async Task Comments_ReadTheirTimeAndCount()
    {
        var shared = await Share("c");

        var timed = await fixture.Service.AddCommentAsync(shared.Slug, fixture.AsOther, new("0:21 get rekt", "rut"), default);
        var plain = await fixture.Service.AddCommentAsync(shared.Slug, fixture.AsUploader, new("gg all", "skandia"), default);
        var late = await fixture.Service.AddCommentAsync(shared.Slug, fixture.AsUploader, new("and 12:00 the carrier", "skandia"), default);

        Assert.Equal(21, timed!.AtSeconds);
        Assert.Equal("Rut", timed.AuthorName);
        Assert.Null(plain!.AtSeconds);
        Assert.Equal(720, late!.AtSeconds);
        Assert.Equal(3, (await fixture.Service.GetAsync(shared.Slug, null, default))!.CommentCount);

        var byTime = await fixture.Service.CommentsAsync(shared.Slug, "time", 1, 200, null, default);
        Assert.Equal([timed.Id, late.Id, plain.Id], byTime!.Items.Select(c => c.Id));
        var newest = await fixture.Service.CommentsAsync(shared.Slug, null, 1, 20, null, default);
        Assert.Equal([late.Id, plain.Id, timed.Id], newest!.Items.Select(c => c.Id));
        Assert.All(newest.Items, c => Assert.False(c.CanDelete));
    }

    [Fact]
    public async Task Comments_OnlyAsALinkedNameAndNeverEmpty()
    {
        var shared = await Share("c");

        var notMine = await Assert.ThrowsAsync<RecordingRejectedException>(
            () => fixture.Service.AddCommentAsync(shared.Slug, fixture.AsOther, new("hi", "skandia"), default));
        var empty = await Assert.ThrowsAsync<RecordingRejectedException>(
            () => fixture.Service.AddCommentAsync(shared.Slug, fixture.AsOther, new(" \n ", "Rut"), default));
        var tooLong = await Assert.ThrowsAsync<RecordingRejectedException>(
            () => fixture.Service.AddCommentAsync(shared.Slug, fixture.AsOther, new(new string('a', 1001), "Rut"), default));

        Assert.Equal(403, notMine.StatusCode);
        Assert.Equal(400, empty.StatusCode);
        Assert.Equal(400, tooLong.StatusCode);
        Assert.Null(await fixture.Service.AddCommentAsync("nosuchslug", fixture.AsOther, new("hi", "Rut"), default));
    }

    [Fact]
    public async Task DeleteComment_IsForItsAuthorTheUploaderOrAnAdmin()
    {
        var shared = await Share("c");
        var theirs = await fixture.Service.AddCommentAsync(shared.Slug, fixture.AsOther, new("one", "Rut"), default);
        var mine = await fixture.Service.AddCommentAsync(shared.Slug, fixture.AsUploader, new("two", "skandia"), default);

        var stranger = await Assert.ThrowsAsync<RecordingRejectedException>(
            () => fixture.Service.DeleteCommentAsync(shared.Slug, mine!.Id, fixture.AsOther, default));
        Assert.Equal(403, stranger.StatusCode);
        // The uploader may take down a comment on their own recording.
        Assert.True(await fixture.Service.DeleteCommentAsync(shared.Slug, theirs!.Id, fixture.AsUploader, default));
        Assert.True(await fixture.Service.DeleteCommentAsync(shared.Slug, mine!.Id, fixture.AsAdmin, default));
        Assert.Equal(0, (await fixture.Service.GetAsync(shared.Slug, null, default))!.CommentCount);
    }

    /// <summary>Likes and reactions (features/replay-feed, "Likes and reactions"): one of each
    /// kind per account, counted per comment, the viewer's own marked, and taken back.</summary>
    [Fact]
    public async Task Reactions_CountEachAccountOnceAndMarkTheViewers()
    {
        var shared = await Share("r");
        var comment = await fixture.Service.AddCommentAsync(shared.Slug, fixture.AsOther, new("0:21 get rekt", "Rut"), default);
        Assert.Empty(comment!.Reactions);

        await fixture.Service.ReactAsync(shared.Slug, comment.Id, "like", true, fixture.AsUploader, default);
        // Twice is still once.
        await fixture.Service.ReactAsync(shared.Slug, comment.Id, "like", true, fixture.AsUploader, default);
        // An account needs no linked player name to react, and may give several kinds.
        await fixture.Service.ReactAsync(shared.Slug, comment.Id, "LIKE", true, fixture.AsUnlinked, default);
        var after = await fixture.Service.ReactAsync(shared.Slug, comment.Id, "fire", true, fixture.AsUnlinked, default);

        Assert.Equal([("like", 2, true), ("fire", 1, true)], after!.Select(r => (r.Kind, r.Count, r.Mine)));
        var asUploader = (await fixture.Service.CommentsAsync(shared.Slug, null, 1, 20, fixture.AsUploader, default))!.Items.Single();
        Assert.Equal([("like", 2, true), ("fire", 1, false)], asUploader.Reactions.Select(r => (r.Kind, r.Count, r.Mine)));
        var signedOut = (await fixture.Service.CommentsAsync(shared.Slug, null, 1, 20, null, default))!.Items.Single();
        Assert.All(signedOut.Reactions, r => Assert.False(r.Mine));

        var undone = await fixture.Service.ReactAsync(shared.Slug, comment.Id, "like", false, fixture.AsUploader, default);
        Assert.Equal([("like", 1, false), ("fire", 1, false)], undone!.Select(r => (r.Kind, r.Count, r.Mine)));
        // Taking back one never given changes nothing.
        await fixture.Service.ReactAsync(shared.Slug, comment.Id, "wow", false, fixture.AsUploader, default);
        Assert.Equal(2, await fixture.Db.RecordingCommentReactions.CountAsync());
    }

    [Fact]
    public async Task Reactions_AreOnlyTheKnownKindsOnAComment()
    {
        var shared = await Share("r");
        var other = await Share("s");
        var comment = await fixture.Service.AddCommentAsync(shared.Slug, fixture.AsOther, new("hi", "Rut"), default);

        var unknown = await Assert.ThrowsAsync<RecordingRejectedException>(
            () => fixture.Service.ReactAsync(shared.Slug, comment!.Id, "<script>", true, fixture.AsUploader, default));
        Assert.Equal(400, unknown.StatusCode);
        Assert.Null(await fixture.Service.ReactAsync(shared.Slug, 9999, "like", true, fixture.AsUploader, default));
        // A comment is found on its own recording only.
        Assert.Null(await fixture.Service.ReactAsync(other.Slug, comment!.Id, "like", true, fixture.AsUploader, default));
        Assert.Equal(0, await fixture.Db.RecordingCommentReactions.CountAsync());
    }

    [Fact]
    public async Task Comments_TopIsTheMostReactedToFirst()
    {
        var shared = await Share("t");
        var first = await fixture.Service.AddCommentAsync(shared.Slug, fixture.AsOther, new("first", "Rut"), default);
        var second = await fixture.Service.AddCommentAsync(shared.Slug, fixture.AsOther, new("second", "Rut"), default);
        var third = await fixture.Service.AddCommentAsync(shared.Slug, fixture.AsOther, new("third", "Rut"), default);
        await fixture.Service.ReactAsync(shared.Slug, first!.Id, "like", true, fixture.AsUploader, default);
        await fixture.Service.ReactAsync(shared.Slug, first.Id, "haha", true, fixture.AsAdmin, default);
        await fixture.Service.ReactAsync(shared.Slug, second!.Id, "like", true, fixture.AsAdmin, default);

        var top = await fixture.Service.CommentsAsync(shared.Slug, "top", 1, 20, null, default);

        // Ties, here the one with none, go newest first.
        Assert.Equal([first.Id, second.Id, third!.Id], top!.Items.Select(c => c.Id));
    }

    [Fact]
    public async Task DeleteComment_TakesItsReactionsWithIt()
    {
        var shared = await Share("d");
        var comment = await fixture.Service.AddCommentAsync(shared.Slug, fixture.AsOther, new("bye", "Rut"), default);
        await fixture.Service.ReactAsync(shared.Slug, comment!.Id, "rip", true, fixture.AsUploader, default);

        Assert.True(await fixture.Service.DeleteCommentAsync(shared.Slug, comment.Id, fixture.AsOther, default));

        Assert.Equal(0, await fixture.Db.RecordingCommentReactions.CountAsync());
    }

    [Fact]
    public async Task Update_AllowsTheUploaderToCorrectTheFilesModWithoutReplacingIt()
    {
        var shared = await fixture.UploadAsync(RecordingFixture.Midway("correct mod"));
        var original = await File.ReadAllBytesAsync(fixture.Storage.RecordingPath(shared.Slug));

        var blocked = await Assert.ThrowsAsync<RecordingRejectedException>(() =>
            fixture.Service.UpdateAsync(shared.Slug, fixture.AsOther, new(Mod: "infantry"), default));
        Assert.Equal(403, blocked.StatusCode);
        await Assert.ThrowsAsync<RecordingRejectedException>(() =>
            fixture.Service.UpdateAsync(shared.Slug, fixture.AsUploader, new(Mod: "../infantry"), default));

        var corrected = await fixture.Service.UpdateAsync(shared.Slug, fixture.AsUploader, new(Mod: " Infantry "), default);
        Assert.Equal("infantry", corrected?.Mod);
        Assert.Equal(shared.Title, corrected?.Title);
        Assert.Equal("infantry", (await fixture.Service.GetAsync(shared.Slug, null, default))?.Mod);
        var cards = await fixture.Service.ListAsync(null, 1, 24, RecordingFilter.None, null, default);
        Assert.Equal("infantry", Assert.Single(cards.Items).Mod);
        Assert.Equal(original, await File.ReadAllBytesAsync(fixture.Storage.RecordingPath(shared.Slug)));
    }

    [Fact]
    public async Task RenameAndDelete_AreTheUploadersOrAnAdmins()
    {
        var shared = await Share("m");

        await Assert.ThrowsAsync<RecordingRejectedException>(
            () => fixture.Service.RenameAsync(shared.Slug, fixture.AsOther, "mine now", default));
        var renamed = await fixture.Service.RenameAsync(shared.Slug, fixture.AsUploader, "  Midway, the carrier run ", default);
        Assert.Equal("Midway, the carrier run", renamed!.Title);
        Assert.False((await fixture.Service.GetAsync(shared.Slug, fixture.AsOther, default))!.CanManage);
        Assert.True((await fixture.Service.GetAsync(shared.Slug, fixture.AsAdmin, default))!.CanManage);

        await fixture.Service.AddCommentAsync(shared.Slug, fixture.AsOther, new("0:10 hi", "Rut"), default);
        Assert.True(await fixture.Service.DeleteAsync(shared.Slug, fixture.AsAdmin, default));
        Assert.False(File.Exists(fixture.Storage.RecordingPath(shared.Slug)));
        Assert.Equal(0, await fixture.Db.RecordingComments.CountAsync());
        Assert.False(await fixture.Service.DeleteAsync(shared.Slug, fixture.AsAdmin, default));
    }

    /// <summary>The feed says of each card whether the one asking may rename or delete it: the
    /// account that shared it, or an admin; nobody signed out.</summary>
    [Fact]
    public async Task List_SaysWhoMayRenameOrDeleteEachCard()
    {
        var mine = await Share("mine");
        var theirs = await ShareAsRut("theirs");

        async Task<(bool Mine, bool Theirs)> SeenBy(RecordingActor? actor)
        {
            var items = (await fixture.Service.ListAsync(null, 1, 24, RecordingFilter.None, actor, default)).Items;
            return (items.Single(i => i.Slug == mine.Slug).CanManage, items.Single(i => i.Slug == theirs.Slug).CanManage);
        }

        Assert.Equal((false, false), await SeenBy(null));
        Assert.Equal((true, false), await SeenBy(fixture.AsUploader));
        Assert.Equal((false, true), await SeenBy(fixture.AsOther));
        Assert.Equal((true, true), await SeenBy(fixture.AsAdmin));
        Assert.Equal((false, false), await SeenBy(fixture.AsUnlinked));
    }

    [Fact]
    public async Task SetThumbnail_WritesAFreshJpegAndVersionsItsLink()
    {
        var shared = await Share("t");
        using var frame = new Image<Rgba32>(1280, 720, new Rgba32(40, 60, 90, 255));
        await using var png = new MemoryStream();
        await frame.SaveAsPngAsync(png);
        png.Position = 0;

        var detail = await fixture.Service.SetThumbnailAsync(shared.Slug, fixture.AsUploader, png, default);

        Assert.StartsWith($"/stats/recordings/{shared.Slug}.jpg?v=", detail!.ThumbnailUrl, StringComparison.Ordinal);
        var written = await File.ReadAllBytesAsync(fixture.Storage.ThumbnailPath(shared.Slug));
        Assert.Equal([0xFF, 0xD8, 0xFF], written[..3]);
        var info = Image.Identify(written);
        Assert.Equal(RecordingThumbnails.Width, info.Width);
        Assert.Equal(360, info.Height);
        Assert.Equal(written.Length, (await fixture.Db.Recordings.AsNoTracking().SingleAsync()).ThumbnailBytes);
    }

    /// <summary>The cover job's frame (scripts/recording-covers.mjs) is the cover of a
    /// recording that has none, and never writes over one somebody picked.</summary>
    [Fact]
    public async Task SetFilmedThumbnail_CoversARecordingWithNone_AndLeavesACoverAlone()
    {
        var shared = await Share("t");
        using var frame = new Image<Rgba32>(640, 360, new Rgba32(40, 60, 90, 255));
        await using var jpeg = new MemoryStream();
        await frame.SaveAsJpegAsync(jpeg);
        jpeg.Position = 0;

        var detail = await fixture.Service.SetFilmedThumbnailAsync(shared.Slug, jpeg, default);

        Assert.StartsWith($"/stats/recordings/{shared.Slug}.jpg?v=", detail!.ThumbnailUrl, StringComparison.Ordinal);
        var first = await File.ReadAllBytesAsync(fixture.Storage.ThumbnailPath(shared.Slug));
        Assert.Equal(first.Length, (await fixture.Db.Recordings.AsNoTracking().SingleAsync()).ThumbnailBytes);

        jpeg.Position = 0;
        var again = await Assert.ThrowsAsync<RecordingRejectedException>(
            () => fixture.Service.SetFilmedThumbnailAsync(shared.Slug, jpeg, default));
        Assert.Equal(409, again.StatusCode);
        Assert.Equal(first, await File.ReadAllBytesAsync(fixture.Storage.ThumbnailPath(shared.Slug)));
        Assert.Null(await fixture.Service.SetFilmedThumbnailAsync("zzzzzzzzzz", jpeg, default));
    }

    [Fact]
    public async Task SetThumbnail_RefusesAStrangerAndWhatIsNotAnImage()
    {
        var shared = await Share("t");
        await using var text = new MemoryStream("not an image"u8.ToArray());

        var stranger = await Assert.ThrowsAsync<RecordingRejectedException>(
            () => fixture.Service.SetThumbnailAsync(shared.Slug, fixture.AsOther, text, default));
        text.Position = 0;
        var notImage = await Assert.ThrowsAsync<RecordingRejectedException>(
            () => fixture.Service.SetThumbnailAsync(shared.Slug, fixture.AsUploader, text, default));

        Assert.Equal(403, stranger.StatusCode);
        Assert.Equal(400, notImage.StatusCode);
        Assert.False(File.Exists(fixture.Storage.ThumbnailPath(shared.Slug)));
    }

    [Fact]
    public async Task Views_CountOncePerViewerPerWindow()
    {
        var shared = await Share("v");
        var id = (await fixture.Db.Recordings.SingleAsync()).Id;
        var counter = new RecordingViewCounter(
            new ServiceCollection().AddSingleton(fixture.Db).BuildServiceProvider().GetRequiredService<IServiceScopeFactory>(),
            fixture.Clock, fixture.Options, NullLogger<RecordingViewCounter>.Instance);

        Assert.Equal(2, await counter.FlushAsync([(id, "a:1"), (id, "a:1"), (id, "u:7")], default));
        fixture.Clock.Now += Duration.FromHours(1);
        Assert.Equal(0, await counter.FlushAsync([(id, "a:1")], default));
        fixture.Clock.Now += Duration.FromHours(6);
        Assert.Equal(1, await counter.FlushAsync([(id, "a:1"), (id + 99, "a:1")], default));

        fixture.Db.ChangeTracker.Clear();
        Assert.Equal(3, (await fixture.Service.GetAsync(shared.Slug, null, default))!.ViewCount);
    }

    [Fact]
    public async Task AccountErasure_TakesTheirRecordingsAndCommentsWithIt()
    {
        var theirs = await Share("theirs");
        var others = await fixture.UploadAsync(RecordingFixture.Midway("others"), actor: fixture.AsOther,
            meta: new RecordingUploadMeta("Rut's round", "Rut", null, null, null, null, null, null, null, null));
        await fixture.Service.AddCommentAsync(others.Slug, fixture.AsUploader, new("0:05 nice", "skandia"), default);
        await fixture.Service.AddCommentAsync(others.Slug, fixture.AsOther, new("ty", "Rut"), default);
        await fixture.Service.AddCommentAsync(theirs.Slug, fixture.AsOther, new("wow", "Rut"), default);
        var ty = (await fixture.Service.CommentsAsync(others.Slug, null, 1, 20, null, default))!.Items.Single(c => c.Content == "ty");
        await fixture.Service.ReactAsync(others.Slug, ty.Id, "love", true, fixture.AsUploader, default);
        await fixture.Service.ReactAsync(others.Slug, ty.Id, "like", true, fixture.AsAdmin, default);
        var accounts = new AccountService(fixture.Db, NullLogger<AccountService>.Instance, fixture.Storage);

        var export = await accounts.ExportAsync(fixture.Uploader.Id);
        Assert.Single(export!.SharedRecordings!);
        Assert.Contains(export.Comments, c => c.Kind == "recording" && c.Content == "0:05 nice");
        Assert.Equal([("love", "ty")], export.CommentReactions!.Select(r => (r.Kind, r.CommentContent)));

        var summary = await accounts.DeleteAsync(fixture.Uploader.Id);

        Assert.Equal(1, summary!.RecordingsRemoved);
        Assert.Equal(1, summary.ReactionsRemoved);
        // Their love goes; the admin's like stays.
        Assert.Equal(["like"], await fixture.Db.RecordingCommentReactions.Select(r => r.Kind).ToListAsync());
        Assert.False(File.Exists(fixture.Storage.RecordingPath(theirs.Slug)));
        fixture.Db.ChangeTracker.Clear();
        var left = await fixture.Db.Recordings.SingleAsync();
        Assert.Equal(others.Slug, left.Slug);
        Assert.Equal(1, left.CommentCount);
        Assert.Equal(1, await fixture.Db.RecordingComments.CountAsync());
    }
}
