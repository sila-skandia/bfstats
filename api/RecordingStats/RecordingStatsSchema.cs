using System.Text.Json;
using api.RecordingStats.Models;
using Microsoft.Data.Sqlite;

namespace api.RecordingStats;

// A projection, not a second event parser: only retained, allowlisted observation fields.
internal sealed record RecordingObservationScalars(string? PlayerName, string? VictimName,
    string? Weapon, string Type, double? TimeSeconds)
{
    public static RecordingObservationScalars From(RecordingObservation row) => new(row.PlayerName, row.VictimName,
        WeaponFor(row.EventType, row.Weapon, row.EvidenceJson), row.EventType.Discriminator(),
        double.IsFinite(row.TimeSeconds) && row.TimeSeconds >= 0 ? row.TimeSeconds : null);

    public static RecordingObservationScalars FromJson(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            var kind = RecordingObservationEvents.FromKind(Text(root, "Kind"));
            var time = Property(root, "TimeSeconds");
            return new(Text(root, "PlayerName"), Text(root, "VictimName"),
                WeaponFor(kind, Text(root, "Weapon"), Text(root, "EvidenceJson")), kind.Discriminator(),
                time.ValueKind == JsonValueKind.Number && time.TryGetDouble(out var seconds)
                    && double.IsFinite(seconds) && seconds >= 0 ? seconds : null);
        }
        catch (JsonException) { return new(null, null, null, RecordingObservationEvent.Unknown.Discriminator(), null); }
    }

    private static string? WeaponFor(RecordingObservationEvent kind, string? weapon, string? evidence)
    {
        if (weapon is not null || evidence is null
            || kind is not (RecordingObservationEvent.Shot or RecordingObservationEvent.HitIndicator or RecordingObservationEvent.DamageCredit)) return weapon;
        try
        {
            using var doc = JsonDocument.Parse(evidence);
            return Text(doc.RootElement, "weapon");
        }
        catch (JsonException) { return null; }
    }

    internal static JsonElement Property(JsonElement root, string name) =>
        root.ValueKind == JsonValueKind.Object && root.TryGetProperty(name, out var value) ? value : default;
    internal static string? Text(JsonElement root, string name) =>
        Property(root, name) is { ValueKind: JsonValueKind.String } value ? value.GetString() : null;

    internal void Bind(SqliteParameterCollection parameters)
    {
        parameters["$player"].Value = (object?)PlayerName ?? DBNull.Value;
        parameters["$victim"].Value = (object?)VictimName ?? DBNull.Value;
        parameters["$weapon"].Value = (object?)Weapon ?? DBNull.Value;
        parameters["$type"].Value = Type;
        parameters["$time"].Value = TimeSeconds.HasValue ? TimeSeconds.Value : DBNull.Value;
    }

    internal static void AddParameters(SqliteParameterCollection parameters)
    {
        parameters.Add("$player", SqliteType.Text);
        parameters.Add("$victim", SqliteType.Text);
        parameters.Add("$weapon", SqliteType.Text);
        parameters.Add("$type", SqliteType.Text);
        parameters.Add("$time", SqliteType.Real);
    }
}

internal static class RecordingStatsSchema
{
    // Dedicated side-store version only. Never EF/primary DB migrations.
    private const long Version = 1;

    public static async Task EnsureAsync(SqliteConnection db, CancellationToken ct, int? userId = null)
    {
        using var cmd = db.CreateCommand();
        cmd.CommandText = "PRAGMA user_version";
        var version = (long)(await cmd.ExecuteScalarAsync(ct))!;
        if (version == Version) return; // Steady-state reads must not acquire a writer lock.
        if (version > Version) throw new InvalidOperationException("Recording stats schema is newer than this application.");
#pragma warning disable CA1849 // Recheck version under SQLite's cross-connection writer lock.
        using var tx = db.BeginTransaction(deferred: false);
#pragma warning restore CA1849
        cmd.Transaction = tx;
        version = (long)(await cmd.ExecuteScalarAsync(ct))!;
        if (version == Version) { await tx.CommitAsync(ct); return; }
        if (version > Version) throw new InvalidOperationException("Recording stats schema is newer than this application.");
        if (userId is { } user)
        {
            cmd.CommandText = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='DeletedUploaders'";
            if (await cmd.ExecuteScalarAsync(ct) is not null)
            {
                cmd.CommandText = "SELECT 1 FROM DeletedUploaders WHERE UserId=$user";
                cmd.Parameters.AddWithValue("$user", user);
                if (await cmd.ExecuteScalarAsync(ct) is not null)
                    throw new api.Recordings.RecordingRejectedException("This account's recording stats have been erased.", 410);
            }
        }
        // Minimum preflight only, not an estimate/guarantee for all retained JSON and indexes.
        // The existing max_page_count remains a hard ceiling throughout actual migration/rollback.
        cmd.CommandText = "PRAGMA max_page_count";
        var ceiling = (long)(await cmd.ExecuteScalarAsync(ct))!;
        cmd.CommandText = "PRAGMA page_count";
        var pages = (long)(await cmd.ExecuteScalarAsync(ct))!;
        cmd.CommandText = "PRAGMA freelist_count";
        var freePages = (long)(await cmd.ExecuteScalarAsync(ct))!;
        cmd.CommandText = "PRAGMA page_size";
        var pageSize = (long)(await cmd.ExecuteScalarAsync(ct))!;
        if ((ceiling - pages + freePages) * pageSize < 64 * 1024)
            throw new api.Recordings.RecordingRejectedException("Recording stats schema upgrade needs at least 64 KiB available within its configured database limit. Account erasure remains available.", 507);
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS DeletedUploaders (UserId INTEGER PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS Imports (
                Id TEXT PRIMARY KEY, UserId INTEGER NOT NULL, Hash TEXT NOT NULL, Receipt TEXT NOT NULL,
                UNIQUE(UserId, Hash));
            CREATE INDEX IF NOT EXISTS IX_Imports_User ON Imports(UserId);
            CREATE TABLE IF NOT EXISTS Observations (
                ImportId TEXT NOT NULL, Sequence INTEGER NOT NULL, Json TEXT NOT NULL,
                PRIMARY KEY(ImportId, Sequence));
            ALTER TABLE Observations ADD COLUMN PlayerName TEXT COLLATE BINARY;
            ALTER TABLE Observations ADD COLUMN VictimName TEXT COLLATE BINARY;
            ALTER TABLE Observations ADD COLUMN Weapon TEXT COLLATE BINARY;
            ALTER TABLE Observations ADD COLUMN Type TEXT COLLATE BINARY NOT NULL DEFAULT 'unknown';
            ALTER TABLE Observations ADD COLUMN ServerGuid TEXT COLLATE BINARY;
            ALTER TABLE Observations ADD COLUMN RoundId TEXT COLLATE BINARY;
            ALTER TABLE Observations ADD COLUMN TimeSeconds REAL;
            CREATE INDEX IX_Observations_Player_Type_Weapon ON Observations(PlayerName,Type,Weapon);
            CREATE INDEX IX_Observations_Server_Player_Type_Weapon ON Observations(ServerGuid,PlayerName,Type,Weapon);
            CREATE INDEX IX_Observations_Victim_Type ON Observations(VictimName,Type);
            CREATE INDEX IX_Observations_Round_Time ON Observations(RoundId,TimeSeconds);
            """;
        await cmd.ExecuteNonQueryAsync(ct);
        await BackfillAsync(db, tx, ct);
        cmd.CommandText = "PRAGMA user_version=1";
        await cmd.ExecuteNonQueryAsync(ct);
        await tx.CommitAsync(ct);
    }

    private static async Task BackfillAsync(SqliteConnection db, SqliteTransaction tx, CancellationToken ct)
    {
        using var read = db.CreateCommand();
        read.Transaction = tx;
        read.CommandText = """
            SELECT rowid,ImportId,Json FROM Observations WHERE rowid>$after ORDER BY rowid LIMIT 256
            """;
        var after = read.Parameters.AddWithValue("$after", long.MinValue);
        using var receipt = db.CreateCommand();
        receipt.Transaction = tx;
        receipt.CommandText = "SELECT Receipt FROM Imports WHERE Id=$import";
        var import = receipt.Parameters.Add("$import", SqliteType.Text);
        string? lastImport = null;
        (string? RoundId, string? ServerGuid) identity = (null, null);
        using var update = db.CreateCommand();
        update.Transaction = tx;
        update.CommandText = """
            UPDATE Observations SET PlayerName=$player,VictimName=$victim,Weapon=$weapon,Type=$type,
                TimeSeconds=$time,RoundId=$round,ServerGuid=$server WHERE rowid=$row
            """;
        RecordingObservationScalars.AddParameters(update.Parameters);
        update.Parameters.Add("$round", SqliteType.Text);
        update.Parameters.Add("$server", SqliteType.Text);
        update.Parameters.Add("$row", SqliteType.Integer);
        while (true)
        {
            var batch = new List<(long RowId, string ImportId, string Json)>();
            using (var rows = await read.ExecuteReaderAsync(ct))
                while (await rows.ReadAsync(ct)) batch.Add((rows.GetInt64(0), rows.GetString(1), rows.GetString(2)));
            if (batch.Count == 0) return;
            foreach (var row in batch)
            {
                RecordingObservationScalars.FromJson(row.Json).Bind(update.Parameters);
                // Do not duplicate a potentially large receipt 256 times in the migration batch.
                if (!string.Equals(lastImport, row.ImportId, StringComparison.Ordinal))
                {
                    import.Value = row.ImportId;
                    identity = ReceiptIdentity(await receipt.ExecuteScalarAsync(ct) as string);
                    lastImport = row.ImportId;
                }
                update.Parameters["$round"].Value = (object?)identity.RoundId ?? DBNull.Value;
                update.Parameters["$server"].Value = (object?)identity.ServerGuid ?? DBNull.Value;
                update.Parameters["$row"].Value = row.RowId;
                await update.ExecuteNonQueryAsync(ct);
            }
            after.Value = batch[^1].RowId;
        }
    }

    private static (string? RoundId, string? ServerGuid) ReceiptIdentity(string? receipt)
    {
        if (receipt is null) return (null, null);
        try
        {
            using var doc = JsonDocument.Parse(receipt);
            var match = RecordingObservationScalars.Property(doc.RootElement, "RoundMatch");
            var round = RecordingObservationScalars.Text(match, "Status") == "matched-inferred"
                ? RecordingObservationScalars.Text(match, "RoundId") : null;
            var server = RecordingObservationScalars.Text(match, "ServerResolution") is "exact-server-name" or "matched-round"
                ? RecordingObservationScalars.Text(match, "ServerGuid") : null;
            return (round, server);
        }
        catch (JsonException) { return (null, null); }
    }
}
