using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace api.StatsCollectors;

internal static class SqliteBusy
{
    public const int MaxAttempts = 3;

    /// <summary>How long a handled lock waits before the next SaveChanges. Collection uses
    /// the same 1s; a Short's commit holds the upload semaphore for this plus CommandTimeout.</summary>
    public static readonly TimeSpan RetryDelay = TimeSpan.FromSeconds(1);

    public static bool IsBusy(Exception ex)
    {
        if (ex is Microsoft.Data.Sqlite.SqliteException sqliteEx &&
            (sqliteEx.SqliteErrorCode is 5 or 6 ||
             sqliteEx.Message.Contains("database is locked", StringComparison.OrdinalIgnoreCase)))
        {
            return true;
        }

        if (ex is AggregateException aggregate)
        {
            return aggregate.InnerExceptions.Any(IsBusy);
        }

        return ex.InnerException != null && IsBusy(ex.InnerException);
    }

    public static string Describe(Exception ex)
    {
        for (var current = ex; current != null; current = current.InnerException)
        {
            if (current is Microsoft.Data.Sqlite.SqliteException sqliteEx)
            {
                return $"SQLITE {sqliteEx.SqliteErrorCode}/{sqliteEx.SqliteExtendedErrorCode}";
            }

            if (current is AggregateException aggregate)
            {
                foreach (var inner in aggregate.InnerExceptions)
                {
                    var described = Describe(inner);
                    if (described.StartsWith("SQLITE ", StringComparison.Ordinal))
                    {
                        return described;
                    }
                }
            }
        }

        return ex.GetType().Name;
    }

    /// <summary>
    /// Saves, and on SQLITE_BUSY waits <see cref="RetryDelay"/> and tries again, up to
    /// <see cref="MaxAttempts"/>. Seq's Exceptions signal matches <c>@Exception is not null</c>,
    /// so retries log the SQLITE codes and not the exception. The last busy still throws so the
    /// caller can put files back and answer the uploader.
    /// </summary>
    public static async Task SaveChangesWithRetriesAsync(
        DbContext db, ILogger logger, string what, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                await db.SaveChangesAsync(ct);
                if (attempt > 1)
                {
                    logger.LogInformation(
                        "{What} succeeded on attempt {Attempt} after database lock",
                        what, attempt);
                }
                return;
            }
            catch (Exception ex) when (attempt < MaxAttempts && IsBusy(ex))
            {
                logger.LogWarning(
                    "{What} hit a database lock on attempt {Attempt}/{MaxAttempts} ({SqliteError}); retrying in 1s...",
                    what, attempt, MaxAttempts, Describe(ex));
                await Task.Delay(RetryDelay, ct);
            }
        }
    }
}
