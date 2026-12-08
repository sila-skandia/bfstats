using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using api.PlayerTracking;
using api.Recordings;
using api.Shorts;
using api.tests.Recordings;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using NodaTime;
using MsOptions = Microsoft.Extensions.Options.Options;

namespace api.tests.Shorts;

/// <summary>
/// A Short whose files are already on disk is recorded on the next SaveChanges when the
/// hourly writer holds the lock (features/shorts-commit-sqlite-busy). Without the retry,
/// CommandTimeout expires, the catch deletes the files, and the uploader gets 499/500.
/// </summary>
public sealed class ShortCommitBusyTests : IDisposable
{
    private const string RecordingSlug = "abcdefghjk";
    private static readonly byte[] Mp4 = [0, 0, 0, 0x18, (byte)'f', (byte)'t', (byte)'y', (byte)'p', (byte)'i', (byte)'s', (byte)'o', (byte)'m', 1, 2, 3, 4];
    private static readonly byte[] Jpeg = [0xFF, 0xD8, 0xFF, 0xE0, 9, 9, 0xFF, 0xD9];

    private readonly string dbPath = Path.Combine(Path.GetTempPath(), $"bfstats-shorts-busy-{Guid.NewGuid():N}.db");
    private readonly string directory = Path.Combine(Path.GetTempPath(), $"bfstats-shorts-busy-files-{Guid.NewGuid():N}");
    private readonly string bfvDirectory = Path.Combine(Path.GetTempPath(), $"bfstats-shorts-busy-bfv-{Guid.NewGuid():N}");
    private readonly SqliteConnection connection;
    private readonly PlayerTrackerDbContext db;
    private readonly ShortStorage storage;
    private readonly CollectingLogger logger = new();
    private readonly ShortService service;

    public ShortCommitBusyTests()
    {
        connection = new SqliteConnection($"Data Source={dbPath};Default Timeout=1;Mode=ReadWriteCreate");
        connection.Open();
        db = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>()
            .UseSqlite(connection, o => o.CommandTimeout(1)).Options);
        db.Database.EnsureCreated();
        var recordingOptions = MsOptions.Create(new RecordingsOptions { Path = directory, MinFreeBytes = 0, MinFreeFraction = 0 });
        var recordings = new RecordingStorage(recordingOptions);
        Directory.CreateDirectory(bfvDirectory);
        storage = new ShortStorage(recordings,
            new RecordingStores(recordings, new RecordingStorage(bfvDirectory, long.MaxValue, 0, 0, guarded: true)));
        service = new ShortService(db, storage, new TestClock(Instant.FromUtc(2026, 12, 8, 18, 0)),
            MsOptions.Create(new ShortsOptions()), logger);
    }

    public void Dispose()
    {
        db.Dispose();
        connection.Dispose();
        try { File.Delete(dbPath); } catch (IOException) { }
        try { Directory.Delete(directory, recursive: true); } catch (IOException) { }
        try { Directory.Delete(bfvDirectory, recursive: true); } catch (IOException) { }
    }

    [Fact]
    public async Task Upload_RetriesSaveChanges_WhenAnotherConnectionHoldsTheWriteLock()
    {
        await using var locker = new SqliteConnection($"Data Source={dbPath};Mode=ReadWrite");
        await locker.OpenAsync();
        await using var begin = locker.CreateCommand();
        begin.CommandText = "BEGIN IMMEDIATE";
        await begin.ExecuteNonQueryAsync();

        var upload = UploadAsync();
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (!logger.HasWarning("hit a database lock on attempt 1"))
        {
            if (DateTime.UtcNow > deadline)
            {
                throw new TimeoutException("first SaveChanges did not hit SQLITE_BUSY");
            }
            await Task.Delay(50);
        }
        await using var commit = locker.CreateCommand();
        commit.CommandText = "COMMIT";
        await commit.ExecuteNonQueryAsync();

        var result = await upload;

        Assert.True(result.Created);
        Assert.Equal(1, await db.ReplayShorts.CountAsync());
        Assert.True(File.Exists(storage.VideoPath(result.Short.Slug)));
        Assert.True(File.Exists(storage.PosterPath(result.Short.Slug)));
        Assert.True(logger.HasInformation("Short commit succeeded on attempt 2 after database lock"));
    }

    private async Task<api.Shorts.Models.ShortUploadResult> UploadAsync()
    {
        var meta = new
        {
            recordingSlug = RecordingSlug,
            killTime = 132.456,
            victimPid = 4,
            kind = ShortKinds.AirToAir,
            title = "Mustang downs BF109",
            killer = "skandia",
            victim = "Rut",
            weapon = "M2",
            killerVehicle = "P51",
            lengthSeconds = 12.5,
            level = "midway",
            mod = "bf1942",
        };
        var content = new MultipartFormDataContent();
        content.Add(new StringContent(JsonSerializer.Serialize(meta), Encoding.UTF8, "application/json"), "meta");
        var video = new ByteArrayContent(Mp4);
        video.Headers.ContentType = new MediaTypeHeaderValue("video/mp4");
        content.Add(video, "video", "short.mp4");
        var poster = new ByteArrayContent(Jpeg);
        poster.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg");
        content.Add(poster, "poster", "short.jpg");
        var bytes = await content.ReadAsByteArrayAsync();
        return await service.UploadAsync(content.Headers.ContentType!.ToString(), new MemoryStream(bytes), bytes.Length, CancellationToken.None);
    }

    private sealed class CollectingLogger : ILogger<ShortService>
    {
        private readonly object gate = new();
        private readonly List<string> informations = [];
        private readonly List<string> warnings = [];

        public bool HasInformation(string text)
        {
            lock (gate) return informations.Any(m => m.Contains(text, StringComparison.Ordinal));
        }

        public bool HasWarning(string text)
        {
            lock (gate) return warnings.Any(m => m.Contains(text, StringComparison.Ordinal));
        }

        public IDisposable BeginScope<TState>(TState state) where TState : notnull => NullScope.Instance;
        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            var message = formatter(state, exception);
            lock (gate)
            {
                if (logLevel == LogLevel.Information) informations.Add(message);
                else if (logLevel == LogLevel.Warning) warnings.Add(message);
            }
        }

        private sealed class NullScope : IDisposable
        {
            public static readonly NullScope Instance = new();
            public void Dispose() { }
        }
    }
}
