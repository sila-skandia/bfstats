using System.Buffers;
using System.IO.Compression;
using System.Text.Json;
using api.Recordings;
using api.RecordingStats.Models;

namespace api.RecordingStats;

public static class RecordingStatsParser
{
    public static async Task<ParsedRecordingStats> ParseAsync(Stream stream, RecordingStatsOptions options, CancellationToken ct)
    {
        if (!stream.CanSeek) throw new ArgumentException("A bounded seekable temporary file is required.", nameof(stream));
        stream.Position = 0;
        // Reuse all existing format/gzip-integrity/expansion checks; no stored replay is produced.
        var inspection = await RecordingInspector.InspectAsync(stream, null, options.RawLimit, ct, combatOnly: true);
        if (inspection.Game != RecordingGames.Bf1942) throw new RecordingRejectedException("Recording stats currently accept BF1942 only.");
        stream.Position = 0;
        var magic = new byte[2];
        var read = await stream.ReadAtLeastAsync(magic, 2, false, ct);
        stream.Position = 0;
        await using var gzip = read == 2 && magic[0] == 31 && magic[1] == 139 ? new GZipStream(stream, CompressionMode.Decompress, leaveOpen: true) : null;
        var state = new Scan(options.ObservationLimit, options.ProcessedEventLimit);
        var content = (Stream?)gzip ?? stream;
        var chunk = ArrayPool<byte>.Shared.Rent(64 * 1024);
        var line = new ArrayBufferWriter<byte>();
        long total = 0;
        try
        {
            while ((read = await content.ReadAsync(chunk.AsMemory(0, 64 * 1024), ct)) != 0)
            {
                total += read;
                if (total > options.RawLimit) throw TooBig();
                var start = 0;
                for (var i = 0; i < read; i++)
                {
                    if (chunk[i] != 10) continue;
                    Append(line, chunk.AsSpan(start, i - start));
                    state.Line(line.WrittenMemory);
                    line.Clear();
                    start = i + 1;
                }
                Append(line, chunk.AsSpan(start, read - start));
            }
            if (line.WrittenCount > 0) state.Line(line.WrittenMemory);
        }
        finally { ArrayPool<byte>.Shared.Return(chunk); }
        state.Complete();
        return new(inspection.ContentHash, inspection.Level, state.Server, inspection.GameMode, inspection.Start,
            state.Utc, inspection.DurationSeconds,
            state.RoundEnded ? "round-end-observed-partial-coverage" : state.Closed ? "closed-file-partial-round" : "partial-file-partial-round", "client-unverified",
            state.Players.Order(StringComparer.Ordinal).ToArray(), state.Rows, state.MultipleRounds || state.LevelChanges > 1,
            state.ConflictingServerNames, Mod: inspection.Mod is { Length: > 0 } mod ? mod : null);
    }

    private static void Append(ArrayBufferWriter<byte> line, ReadOnlySpan<byte> part)
    {
        if (line.WrittenCount + part.Length > RecordingInspector.MaxLineBytes) throw TooBig();
        line.Write(part);
    }
    private static RecordingRejectedException TooBig() => new("Recording stats resource limit exceeded.", 413);

    private sealed class Scan(int max, int maxWork)
    {
        private readonly Dictionary<int, string> names = [];
        private bool playing = true;
        private bool segmentEnded;
        private bool sawHeader;
        private readonly HashSet<(double Time, int Pid, int Generation, int? Victim, int? VictimGeneration, string? Weapon, int? Kind)> kills = [];
        private readonly Dictionary<int, int> generations = [];
        private readonly RecordingWeaponTotals totals = new(max);
        private int work;
        private int segment;
        public bool RoundEnded { get; private set; }
        public List<RecordingObservation> Rows { get; } = [];
        public HashSet<string> Players { get; } = new(StringComparer.Ordinal);
        public string Server { get; private set; } = "";
        private string? firstServerName;
        private string? firstAuthoritativeMod;
        public bool ConflictingServerNames { get; private set; }
        public string? Utc { get; private set; }
        public bool Closed { get; private set; }
        public int RoundStarts { get; private set; }
        public bool MultipleRounds { get; private set; }
        public int LevelChanges { get; private set; }

        public void Line(ReadOnlyMemory<byte> line)
        {
            if (line.Span.Trim(" \t\r"u8).IsEmpty) return;
            Work();
            if (Closed) throw new RecordingRejectedException("Recording stats cannot contain records after end.");
            JsonDocument doc;
            try { doc = JsonDocument.Parse(line); }
            catch (JsonException) { return; } // Inspector permits only a final crash-cut line.
            using (doc)
            {
                var r = doc.RootElement;
                if (r.ValueKind != JsonValueKind.Object) return;
                var k = Text(r, "k");
                if (k == "h")
                {
                    if (sawHeader) throw new RecordingRejectedException("Recording stats require a single header.");
                    sawHeader = true;
                    Utc = Text(r, "startUtc");
                    return;
                }
                if (k == "end") { Closed = true; return; }
                // Inspector reads serverInfo metadata independently of combat timestamps.
                if (k == "e" && Text(r, "e") == "serverInfo")
                {
                    var mod = RecordingText.Id(Text(r, "mod", RecordingInspector.MaxLineBytes));
                    // Inspector resolves provisional campaignEntry fallbacks; only authoritative changes conflict.
                    if (mod.Length > 0 && Text(r, "modSource") != "campaignEntry")
                    {
                        if (firstAuthoritativeMod is not null && firstAuthoritativeMod != mod)
                            throw new RecordingRejectedException("Recording stats require one consistent recorded mod.");
                        firstAuthoritativeMod ??= mod;
                    }
                    return;
                }
                if (Number(r, "t") is not { } t || t < 0 || t > 86400) return;
                var historical = r.TryGetProperty("ago", out _);
                var pid = Pid(r, "pid");
                var e = Text(r, "e");
                if (k == "roster" && Array(r, "p") is { } roster)
                {
                    if (roster.GetArrayLength() > 256) throw TooBig();
                    foreach (var row in roster.EnumerateArray())
                    {
                        Work();
                        if (row.ValueKind != JsonValueKind.Array || row.GetArrayLength() < 4) continue;
                        var id = Int(row[0]);
                        if (id is not (>= 0 and <= 255) || row[3].ValueKind != JsonValueKind.String) continue;
                        Name(id.Value, row[3].GetString());
                    }
                }
                else if (k == "e")
                {
                    switch (e)
                    {
                        case "serverName":
                            Server = Text(r, "name", 256) ?? "";
                            if (Server.Length > 0)
                            {
                                if (firstServerName is not null && !string.Equals(firstServerName, Server, StringComparison.Ordinal))
                                    ConflictingServerNames = true;
                                firstServerName ??= Server; // Constant-space detection of two distinct nonempty raw names.
                            }
                            break;
                        case "setLevel": if (!historical && ++LevelChanges > 1) { segment++; segmentEnded = false; } break;
                        case "createPlayer" when pid is { } id:
                            Name(id, Text(r, "name", 128)); break;
                        case "destroyPlayer" when pid is { } id: names.Remove(id); generations[id] = generations.GetValueOrDefault(id) + 1; break;
                        case "gameStatus":
                            var status = IntField(r, "status");
                            if (!historical)
                            {
                                if (status == 1) { if (RoundEnded) { MultipleRounds = true; segment++; } playing = true; segmentEnded = false; RoundStarts++; }
                                else if (status is 2 or 3 or 5) { playing = false; if (status == 2) { RoundEnded = true; segmentEnded = true; } }
                            }
                            break;
                        case "roundStats" when pid is { } id:
                            Tally(r, id, t, historical); break;
                        case "score" when pid is not null:
                            var kind = IntField(r, "kind");
                            if (kind is not (>= 0 and <= 9)) break;
                            if (!playing || historical) break;
                            if (kind == 0)
                            {
                                // Retail score callbacks can carry stale last-kill victim/weapon fields.
                                RowsAdd(new(Rows.Count, RecordingObservationEvent.Capture.Discriminator(), t, pid,
                                    names.GetValueOrDefault(pid.Value), EvidenceJson: "{\"kind\":0,\"provenance\":\"score-kind-0\"}"));
                                break;
                            }
                            var victim = Pid(r, "victim");
                            if (kind is not (3 or 6) || victim == pid || kind == 3 && victim is null) break;
                            if (!kills.Add((t, pid.Value, generations.GetValueOrDefault(pid.Value), victim,
                                victim is { } killed ? generations.GetValueOrDefault(killed) : null, Text(r, "weaponName", 96), kind))) break;
                            var category = kind == 3 ? RecordingObservationEvent.Kill : RecordingObservationEvent.Teamkill;
                            RowsAdd(new(Rows.Count, category.Discriminator(), t, pid, names.GetValueOrDefault(pid.Value), victim,
                                victim is { } victimId ? names.GetValueOrDefault(victimId) : null, Text(r, "weaponName", 96),
                                JsonSerializer.Serialize(new { kind, weapon = IntField(r, "weapon"), bodypart = IntField(r, "bodypart") }))); break;
                    }
                }

            }
        }
        private void Tally(JsonElement r, int pid, double t, bool historical)
        {
            var stat = Text(r, "stat");
            if (historical || !segmentEnded || playing || stat is not ("fired" or "hit" or "destroyed") || Array(r, "rows") is not { } rows) return;
            if (rows.GetArrayLength() > 10) throw TooBig();
            foreach (var row in rows.EnumerateArray())
            {
                Work();
                if (row.ValueKind != JsonValueKind.Object || IntField(row, "tid") is not { } tid
                    || Text(row, "tmpl", 96) is not { } template || IntField(row, "n") is not (>= 0 and var n)) continue;
                totals.Add(segment, pid, generations.GetValueOrDefault(pid), names.GetValueOrDefault(pid),
                    tid, template, stat, n, t, RoundEnded && !playing, Rows.Count);
            }
        }
        private void Name(int pid, string? name)
        {
            if (string.IsNullOrEmpty(name) || name.Length > 128) { names.Remove(pid); return; }
            if (Players.Count >= 1024 && !Players.Contains(name)) throw TooBig();
            if (names.TryGetValue(pid, out var previous) && previous != name) generations[pid] = generations.GetValueOrDefault(pid) + 1;
            names[pid] = name;
            Players.Add(name);

        }
        public void Complete() => Rows.AddRange(totals.Observations(Rows.Count, MultipleRounds || LevelChanges > 1));
        private void Work() { if (++work > maxWork) throw TooBig(); }
        private void RowsAdd(RecordingObservation row)
        {
            if (Rows.Count + totals.Count >= max) throw TooBig();
            Rows.Add(row with { Generation = row.Pid is { } id ? generations.GetValueOrDefault(id) : 0 });
        }
        private static string? Text(JsonElement r, string key, int max = 128) => r.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String && v.GetString() is { } s && s.Length <= max ? s : null;
        private static JsonElement? Array(JsonElement r, string key) => r.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.Array ? v : null;
        private static int? Int(JsonElement v) => v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var n) ? n : null;
        private static int? IntField(JsonElement r, string key) => r.TryGetProperty(key, out var v) ? Int(v) : null;
        private static int? Pid(JsonElement r, string key) => IntField(r, key) is >= 0 and <= 255 and var n ? n : null;
        private static double? Number(JsonElement r, string key) => r.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetDouble(out var n) && double.IsFinite(n) ? n : null;
    }
}
