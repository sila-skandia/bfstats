using api.Recordings;
using api.RecordingStats.Models;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Options;
using Microsoft.Net.Http.Headers;
using NodaTime;

namespace api.RecordingStats;

public sealed class RecordingStatsService(RecordingStatsStore store, RecordingStatsRoundMatcher matcher,
    IClock clock, IOptions<RecordingStatsOptions> options)
{
    private static readonly SemaphoreSlim ImportGate = new(1, 1);

    /// <summary>Hook for a successfully committed authenticated public upload. The caller owns
    /// the stream; this keeps no raw replay and changes no public rows.</summary>
    public async Task<RecordingStatsReceipt> ImportAsync(Stream seekableRecording, int authenticatedUserId, CancellationToken ct)
    {
        if (!await ImportGate.WaitAsync(0, ct)) throw Busy();
        try { return await ImportCoreAsync(seekableRecording, authenticatedUserId, ct); }
        finally { ImportGate.Release(); }
    }

    /// <summary>Admin library-only hook. Expected primary hash is checked on parsed bytes before any store write.</summary>
    internal async Task<RecordingStatsReceipt> ImportStoredAsync(Stream recording, int userId, string expectedHash,
        bool replace, Func<CancellationToken, Task> revalidate, CancellationToken ct)
    {
        if (!await ImportGate.WaitAsync(0, ct)) throw Busy();
        try { return await ImportCoreAsync(recording, userId, ct, expectedHash, replace, revalidate); }
        finally { ImportGate.Release(); }
    }

    private async Task<RecordingStatsReceipt> ImportCoreAsync(Stream recording, int userId, CancellationToken ct,
        string? expectedHash = null, bool replace = false, Func<CancellationToken, Task>? revalidate = null)
    {
        if (userId <= 0) throw new RecordingRejectedException("Not signed in.", 401);
        _ = store.DatabasePath; // Refuse disabled feature before parsing.
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromMinutes(2));
        var parsed = await RecordingStatsParser.ParseAsync(recording, options.Value, timeout.Token);
        if (expectedHash is not null && !string.Equals(expectedHash, parsed.ContentHash, StringComparison.Ordinal))
            throw new RecordingRejectedException("Stored recording content does not match its metadata.");
        var match = await matcher.MatchAsync(parsed, timeout.Token);
        var existing = await store.FindByHashAsync(userId, parsed.ContentHash, timeout.Token);
        if (!parsed.ConflictingServerNames && existing?.RoundMatch is { Status: "matched-inferred", RoundId: { } knownId } known
            && (match.RoundId != knownId || match.CanonicalEndUtc is null))
            match = known with { CanonicalEndUtc = await matcher.KnownRoundEndAsync(knownId, timeout.Token) ?? known.CanonicalEndUtc };

        if (revalidate is not null) await revalidate(timeout.Token);
        return await store.SaveStoredAsync(parsed, userId, match, clock.GetCurrentInstant(), replace, timeout.Token);
    }

    public async Task<RecordingStatsReceipt> UploadAsync(string? contentType, Stream body, long? contentLength,
        int authenticatedUserId, CancellationToken ct)
    {
        if (authenticatedUserId <= 0) throw new RecordingRejectedException("Not signed in.", 401);
        var path = store.DatabasePath;
        if (!MediaTypeHeaderValue.TryParse(contentType, out var type) || !type.MediaType.Equals("multipart/form-data", StringComparison.OrdinalIgnoreCase))
            throw new RecordingRejectedException("Send multipart/form-data with one recording field.");
        var boundary = HeaderUtilities.RemoveQuotes(type.Boundary).Value;
        if (string.IsNullOrEmpty(boundary) || boundary.Length > 128) throw new RecordingRejectedException("Invalid multipart boundary.");
        var limit = options.Value.UploadLimit;
        if (contentLength > limit + 16 * 1024) throw TooBig();
        if (!await ImportGate.WaitAsync(0, ct)) throw Busy();
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromMinutes(2));
            var token = timeout.Token;
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            var temporary = Path.Combine(Path.GetDirectoryName(path)!, Guid.NewGuid().ToString("N") + ".incoming");
            await using var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None,
                64 * 1024, FileOptions.Asynchronous | FileOptions.DeleteOnClose);
            await using var bounded = new BoundedBody(body, limit + 16 * 1024);
            var reader = new MultipartReader(boundary, bounded)
            {
                HeadersCountLimit = 8, HeadersLengthLimit = 8 * 1024, BodyLengthLimit = limit
            };
            var section = await reader.ReadNextSectionAsync(token);
            if (section is null || !ContentDispositionHeaderValue.TryParse(section.ContentDisposition, out var disposition)
                || !disposition.DispositionType.Equals("form-data", StringComparison.OrdinalIgnoreCase)
                || HeaderUtilities.RemoveQuotes(disposition.Name).Value != "recording")
                throw new RecordingRejectedException("Send exactly one recording field and no metadata.");
            var buffer = new byte[64 * 1024];
            long received = 0;
            int read;
            while ((read = await section.Body.ReadAsync(buffer, token)) != 0)
            {
                received += read;
                if (received > limit) throw TooBig();
                await file.WriteAsync(buffer.AsMemory(0, read), token);
            }
            if (await reader.ReadNextSectionAsync(token) is not null) throw new RecordingRejectedException("Send exactly one recording field and no metadata.");
            await file.FlushAsync(token);
            return await ImportCoreAsync(file, authenticatedUserId, token);
        }
        catch (InvalidDataException) { throw new RecordingRejectedException("Invalid or oversized multipart recording.", 400); }
        finally { ImportGate.Release(); }
    }

    private static RecordingRejectedException Busy() => new("Recording stats ingestion is busy. Retry later.", 429);
    private static RecordingRejectedException TooBig() => new("Recording stats upload limit exceeded.", 413);

    private sealed class BoundedBody(Stream inner, long max) : Stream
    {
        private long total;
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => total; set => throw new NotSupportedException(); }
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            var read = await inner.ReadAsync(buffer, cancellationToken);
            total += read;
            if (total > max) throw TooBig();
            return read;
        }
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) => ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override void Flush() => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
