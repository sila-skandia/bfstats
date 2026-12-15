using System.Net;
using api.Auth;
using api.Caching;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using NSubstitute;

namespace api.tests.Auth;

/// <summary>
/// Discord's token endpoint 400 invalid_grant is a spent or expired one-time
/// code. That must log Warning, not Error, so Seq bfstats/Exceptions does not page.
/// </summary>
public class DiscordAuthServiceTests
{
    private sealed class ListLogger<T> : ILogger<T>
    {
        public List<(LogLevel Level, string Message)> Entries { get; } = [];
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
            => Entries.Add((logLevel, formatter(state, exception)));
    }

    private sealed class StaticHandler(HttpStatusCode status, string body) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(new HttpResponseMessage(status)
            {
                Content = new StringContent(body, System.Text.Encoding.UTF8, "application/json")
            });
    }

    private static DiscordAuthService Service(HttpMessageHandler handler, ListLogger<DiscordAuthService> logger)
    {
        var factory = Substitute.For<IHttpClientFactory>();
        factory.CreateClient(Arg.Any<string>()).Returns(new HttpClient(handler));
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DiscordOAuth:ClientId"] = "client",
            ["DiscordOAuth:ClientSecret"] = "secret",
        }).Build();
        return new DiscordAuthService(configuration, logger, Substitute.For<ICacheService>(), factory);
    }

    [Fact]
    public async Task InvalidGrant_LogsWarningNotError()
    {
        var logger = new ListLogger<DiscordAuthService>();
        var service = Service(
            new StaticHandler(HttpStatusCode.BadRequest, """{"error":"invalid_grant","error_description":"Invalid \"code\" in request."}"""),
            logger);

        var ex = await Assert.ThrowsAsync<UnauthorizedAccessException>(
            () => service.ExchangeCodeForUserAsync("spent", "https://bfstats.io/auth/discord/callback"));

        Assert.Contains("invalid_grant", ex.Message, StringComparison.Ordinal);
        Assert.Contains(logger.Entries, e => e.Level == LogLevel.Warning && e.Message.Contains("invalid_grant"));
        Assert.DoesNotContain(logger.Entries, e => e.Level == LogLevel.Error);
    }

    [Fact]
    public async Task Discord5xx_LogsError()
    {
        var logger = new ListLogger<DiscordAuthService>();
        var service = Service(new StaticHandler(HttpStatusCode.InternalServerError, "upstream"), logger);

        await Assert.ThrowsAsync<UnauthorizedAccessException>(
            () => service.ExchangeCodeForUserAsync("code", "https://bfstats.io/auth/discord/callback"));

        Assert.Contains(logger.Entries, e => e.Level == LogLevel.Error && e.Message.Contains("InternalServerError"));
    }
}
