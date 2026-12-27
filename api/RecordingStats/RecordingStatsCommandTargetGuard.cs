using System.Data.Common;
using Microsoft.EntityFrameworkCore.Diagnostics;

namespace api.RecordingStats;

/// <summary>Also protects caller-supplied already-open connections; a weak cache avoids per-row schema reads.</summary>
internal sealed class RecordingStatsCommandTargetGuard : DbCommandInterceptor
{
    internal static readonly RecordingStatsCommandTargetGuard Instance = new();
    private static void Validate(DbCommand command, CommandEventData eventData) =>
        RecordingStatsTargetGuard.Validate(command.Connection!, eventData.Context!);

    public override InterceptionResult<int> NonQueryExecuting(DbCommand command, CommandEventData eventData, InterceptionResult<int> result)
    {
        Validate(command, eventData);
        return result;
    }
    public override ValueTask<InterceptionResult<int>> NonQueryExecutingAsync(DbCommand command, CommandEventData eventData,
        InterceptionResult<int> result, CancellationToken cancellationToken = default)
    {
        Validate(command, eventData);
        return ValueTask.FromResult(result);
    }
    public override InterceptionResult<object> ScalarExecuting(DbCommand command, CommandEventData eventData, InterceptionResult<object> result)
    {
        Validate(command, eventData);
        return result;
    }
    public override ValueTask<InterceptionResult<object>> ScalarExecutingAsync(DbCommand command, CommandEventData eventData,
        InterceptionResult<object> result, CancellationToken cancellationToken = default)
    {
        Validate(command, eventData);
        return ValueTask.FromResult(result);
    }
    public override InterceptionResult<DbDataReader> ReaderExecuting(DbCommand command, CommandEventData eventData, InterceptionResult<DbDataReader> result)
    {
        Validate(command, eventData);
        return result;
    }
    public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(DbCommand command, CommandEventData eventData,
        InterceptionResult<DbDataReader> result, CancellationToken cancellationToken = default)
    {
        Validate(command, eventData);
        return ValueTask.FromResult(result);
    }
}
