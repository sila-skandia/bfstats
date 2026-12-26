using System.Security.Claims;
using System.Text;
using api.GameSignIn;
using api.RecordingStats;
using api.tests.Recordings;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace api.tests.RecordingStats;

[Collection("RecordingStats")]
public sealed class RecordingStatsUploadTests : IDisposable
{
    private readonly string folder = Path.Combine(Path.GetTempPath(), "recording-stats-upload-" + Guid.NewGuid().ToString("N"));
    public void Dispose() { if (Directory.Exists(folder)) Directory.Delete(folder, true); }

    [Fact]
    public async Task Stats_only_multipart_uses_authenticated_identity_has_no_public_side_effects_and_discards_temp_files()
    {
        using var fixture = new RecordingFixture();
        var options = Options.Create(new RecordingStatsOptions { Path = Path.Combine(folder, "stats.db") });
        var store = new RecordingStatsStore(options);
        var service = new RecordingStatsService(store, new RecordingStatsRoundMatcher(fixture.Db, fixture.Clock), fixture.Clock, options);
        using var multipart = new MultipartFormDataContent("stats-boundary");
        multipart.Add(new ByteArrayContent(Encoding.UTF8.GetBytes(RecordingStatsParserTests.Sample)), "recording", "replay.ndjson");
        var body = await multipart.ReadAsStreamAsync();
        var controller = new RecordingStatsController(service, store) { ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() } };
        controller.Request.ContentType = multipart.Headers.ContentType!.ToString();
        controller.Request.Body = body;
        Assert.IsType<UnauthorizedResult>(await controller.Upload(default));
        controller.HttpContext.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "7")], GameTokenAuthenticationHandler.SchemeName));
        var response = Assert.IsType<OkObjectResult>(await controller.Upload(default));
        Assert.NotNull(response.Value);
        Assert.Single(await store.ListAsync(7, 10, default));
        Assert.Empty(await store.ListAsync(8, 10, default));
        Assert.Empty(fixture.Db.Recordings);
        Assert.DoesNotContain(Directory.GetFiles(folder), p => p.EndsWith(".incoming", StringComparison.Ordinal));
        var policy = Assert.Single(typeof(RecordingStatsController).GetCustomAttributes(typeof(AuthorizeAttribute), true).Cast<AuthorizeAttribute>());
        Assert.Equal(GameTokenAuthenticationHandler.StatsUploadPolicy, policy.Policy);
    }
}
