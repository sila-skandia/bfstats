using System.Data;
using System.Data.Common;
using System.Runtime.CompilerServices;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace api.RecordingStats;

/// <summary>Protects the primary DB even when EF CLI overrides the factory's connection string.</summary>
internal sealed class RecordingStatsTargetGuard : DbConnectionInterceptor
{
    internal static readonly RecordingStatsTargetGuard Instance = new();
    private static readonly ConditionalWeakTable<DbConnection, ValidationState> ValidationStates = new();

    private sealed class ValidationState
    {
        // EF connection interceptors do not observe closes/reopens performed by an external owner.
        internal ValidationState(DbConnection connection) => connection.StateChange += (_, _) => IsValidated = false;
        internal bool IsValidated { get; set; }
    }

    internal static void Validate(DbConnection connection, DbContext context, bool reopened = false)
    {
        CheckPath(connection);
        var state = ValidationStates.GetValue(connection, static c => new ValidationState(c));
        if (!reopened && state.IsValidated && connection.State == ConnectionState.Open) return;
        state.IsValidated = false;
        CheckSchema(connection, context);
        state.IsValidated = connection.State == ConnectionState.Open;
    }

    public override InterceptionResult ConnectionOpening(DbConnection connection, ConnectionEventData eventData, InterceptionResult result)
    {
        CheckPath(connection);
        return result;
    }
    public override ValueTask<InterceptionResult> ConnectionOpeningAsync(DbConnection connection, ConnectionEventData eventData,
        InterceptionResult result, CancellationToken cancellationToken = default)
    {
        CheckPath(connection);
        return ValueTask.FromResult(result);
    }
    public override void ConnectionOpened(DbConnection connection, ConnectionEndEventData eventData) => Validate(connection, eventData.Context!, reopened: true);
    public override Task ConnectionOpenedAsync(DbConnection connection, ConnectionEndEventData eventData, CancellationToken cancellationToken = default)
    {
        Validate(connection, eventData.Context!, reopened: true);
        return Task.CompletedTask;
    }

    private static void CheckPath(DbConnection connection)
    {
        var settings = new SqliteConnectionStringBuilder(connection.ConnectionString);
        if (settings.Mode == SqliteOpenMode.Memory) return;
        CheckFilePath(settings.DataSource);
    }

    internal static void CheckFilePath(string source)
    {
        if (source is "" or ":memory:") return;
        var path = Path.GetFullPath(source);
        var primary = Path.GetFullPath(Environment.GetEnvironmentVariable("DB_PATH") ?? Path.Combine(Directory.GetCurrentDirectory(), "playertracker.db"));
        if (string.Equals(Path.GetFileName(path), "playertracker.db", StringComparison.OrdinalIgnoreCase)
            || string.Equals(path, primary, StringComparison.OrdinalIgnoreCase)) throw Rejected();
    }

    // Only bounded sqlite_master/history metadata reads. No PRAGMA settings, data scans, startup or config reads.
#pragma warning disable CA1849 // The synchronous EF interceptor has the same guard; SQLite metadata executes synchronously in either API.
    private static void CheckSchema(DbConnection connection, DbContext context)
    {
        using var cmd = connection.CreateCommand();
        cmd.CommandText = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 16";
        var tables = new HashSet<string>(StringComparer.Ordinal);
        using (var rows = cmd.ExecuteReader())
            while (rows.Read()) tables.Add(rows.GetString(0));
        if (tables.Any(t => t is not ("Imports" or "Observations" or "DeletedUploaders" or "RecordedRounds" or "__EFMigrationsHistory" or "__EFMigrationsLock"))) throw Rejected();
        cmd.CommandText = "PRAGMA user_version";
        if ((long)cmd.ExecuteScalar()! != 0) throw Rejected();
        var applied = new List<string>();
        if (tables.Contains("__EFMigrationsHistory"))
        {
            cmd.CommandText = "SELECT MigrationId FROM __EFMigrationsHistory ORDER BY MigrationId LIMIT 1024";
            using var rows = cmd.ExecuteReader();
            while (rows.Read()) applied.Add(rows.GetString(0));
        }
        var known = context.GetService<IMigrationsAssembly>().Migrations.Keys.ToArray();
        if (!applied.SequenceEqual(known.Take(applied.Count), StringComparer.Ordinal)
            || applied.Count == 1024
            || applied.Count == 0 && tables.Overlaps(["Imports", "Observations", "DeletedUploaders", "RecordedRounds"])) throw Rejected();
    }
#pragma warning restore CA1849

    private static InvalidOperationException Rejected() => new(
        "Refusing recording-stats database target: primary/foreign or pre-EF database. Use a separate fresh recording-stats file; reset only that explicitly approved side file offline. No automatic deletion or adoption is performed.");
}
