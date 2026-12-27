using System.Diagnostics;
using api.Recordings;
using Microsoft.Data.Sqlite;

namespace api.RecordingStats;

// Microsoft.Data.Sqlite executes sqlite3_step synchronously even through ExecuteReaderAsync.
// Use SQLitePCLRaw's existing provider hook, not a Task timeout that leaves native work running.
internal sealed class RecordingPublicReadBudget : IDisposable
{
    private readonly SqliteConnection db;
    private readonly CancellationToken cancellation;
    private readonly long start = Stopwatch.GetTimestamp();
    private readonly int maxRows, maxBytes, maxSteps, milliseconds;
    private long rows, bytes, steps;
    private bool exhausted;

    public RecordingPublicReadBudget(SqliteConnection db, RecordingStatsOptions settings, CancellationToken cancellation)
    {
        this.db = db;
        this.cancellation = cancellation;
        maxRows = Math.Clamp(settings.PublicReadMaxInspectedRows, 1, 100_000);
        maxBytes = Math.Clamp(settings.PublicReadMaxInspectedBytes, 1, 64 * 1024 * 1024);
        maxSteps = Math.Clamp(settings.PublicReadMaxVmSteps, 1000, 20_000_000);
        milliseconds = Math.Clamp(settings.PublicReadTimeoutMilliseconds, 1, 2000);
        SQLitePCL.raw.sqlite3_progress_handler(db.Handle!, 1000, _ => Progress(), null!);
    }

    private int Progress()
    {
        steps += 1000;
        if (steps > maxSteps || Stopwatch.GetElapsedTime(start).TotalMilliseconds >= milliseconds) exhausted = true;
        // Never throw across the native callback boundary. The caller translates SQLITE_INTERRUPT.
        return cancellation.IsCancellationRequested || exhausted ? 1 : 0;
    }

    public void Consume(long inspectedRows, long inspectedBytes)
    {
        checked { rows += inspectedRows; bytes += inspectedBytes; }
        if (rows > maxRows || bytes > maxBytes) exhausted = true;
        Check();
    }

    public void Check()
    {
        cancellation.ThrowIfCancellationRequested();
        if (Stopwatch.GetElapsedTime(start).TotalMilliseconds >= milliseconds) exhausted = true;
        if (exhausted) throw new RecordingRejectedException("Recording-derived query work/deadline budget exceeded; totals are not truncated.", 422);
    }

    public void Dispose() => SQLitePCL.raw.sqlite3_progress_handler(db.Handle!, 0, null!, null!);
}
