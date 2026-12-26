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
        var state = new Scan(options.ObservationLimit);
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
        return new(inspection.ContentHash, inspection.Level, state.Server, inspection.GameMode, inspection.Start,
            state.Utc, inspection.DurationSeconds,
            state.RoundEnded ? "round-end-observed-partial-coverage" : state.Closed ? "closed-file-partial-round" : "partial-file-partial-round", "client-unverified",
            state.Players.Order(StringComparer.Ordinal).ToArray(), state.Rows, state.MultipleRounds || state.LevelChanges > 1);
    }

    private static void Append(ArrayBufferWriter<byte> line, ReadOnlySpan<byte> part)
    {
        if (line.WrittenCount + part.Length > RecordingInspector.MaxLineBytes) throw TooBig();
        line.Write(part);
    }
    private static RecordingRejectedException TooBig() => new("Recording stats resource limit exceeded.", 413);

    private sealed class Scan(int max)
    {
        private readonly Dictionary<int, string> names = [];
        private bool playing = true;
        private bool sawHeader;
        private readonly HashSet<(double Time, int Pid, int Generation, int Victim, int VictimGeneration, string? Weapon, int? Kind)> kills = [];
        private readonly Dictionary<int, int> generations = [];
        private readonly Dictionary<(int Pid, int Generation, string Stat, int Tid, string Template), int> tallies = [];
        public bool RoundEnded { get; private set; }
        public List<RecordingObservation> Rows { get; } = [];
        public HashSet<string> Players { get; } = new(StringComparer.Ordinal);
        public string Server { get; private set; } = "";
        public string? Utc { get; private set; }
        public bool Closed { get; private set; }
        public int RoundStarts { get; private set; }
        public bool MultipleRounds { get; private set; }
        public int LevelChanges { get; private set; }

        public void Line(ReadOnlyMemory<byte> line)
        {
            if (line.Span.Trim(" \t\r"u8).IsEmpty) return;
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
                if (Number(r, "t") is not { } t || t < 0 || t > 86400) return;
                var historical = r.TryGetProperty("ago", out _);
                var pid = Pid(r, "pid");
                var e = Text(r, "e");
                if (k == "roster" && Array(r, "p") is { } roster)
                {
                    if (roster.GetArrayLength() > 256) throw TooBig();
                    foreach (var row in roster.EnumerateArray())
                    {
                        if (row.ValueKind != JsonValueKind.Array || row.GetArrayLength() < 4) continue;
                        var id = Int(row[0]);
                        if (id is not (>= 0 and <= 255) || row[3].ValueKind != JsonValueKind.String) continue;
                        Name(id.Value, row[3].GetString(), t);
                    }
                }
                else if (k == "e")
                {
                    switch (e)
                    {
                        case "serverName": Server = Text(r, "name", 256) ?? ""; break;
                        case "setLevel": if (!historical) LevelChanges++; break;
                        case "createPlayer" when pid is { } id:
                            Name(id, Text(r, "name", 128), t); break;
                        case "destroyPlayer" when pid is { } id: names.Remove(id); generations[id] = generations.GetValueOrDefault(id) + 1; break;
                        case "gameStatus":
                            var status = IntField(r, "status");
                            if (!historical)
                            {
                                if (status == 1) { if (RoundEnded) MultipleRounds = true; playing = true; RoundStarts++; }
                                else if (status is 2 or 3 or 5) { playing = false; if (status == 2) RoundEnded = true; }
                            }
                            Add("game-status", t, pid, JsonSerializer.Serialize(new { status }), historical: historical); break;
                        case "roundStats" when pid is { } id:
                            Tally(r, id, t, historical); break;
                        case "score" when pid is not null:
                            var kind = IntField(r, "kind");
                            if (kind is not (>= 0 and <= 9)) break;
                            var victim = Pid(r, "victim");
                            var category = kind == 3 && victim != pid && victim is not null && playing && !historical ? "kill"
                                : kind == 6 && playing && !historical ? "teamkill" : "score-event";
                            if (category is "kill" or "teamkill" && victim is { } killed
                                && !kills.Add((t, pid.Value, generations.GetValueOrDefault(pid.Value), killed, generations.GetValueOrDefault(killed), Text(r, "weaponName", 96), kind)))
                                category = "duplicate-kill";
                            RowsAdd(new(Rows.Count, category, t, pid, names.GetValueOrDefault(pid.Value), victim,
                                victim is { } v ? names.GetValueOrDefault(v) : null, Text(r, "weaponName", 96),
                                JsonSerializer.Serialize(new { kind, weapon = IntField(r, "weapon"), bodypart = IntField(r, "bodypart") }), historical)); break;
                    }
                }
                else if (k == "tk" && Array(r, "v") is { } tickets && tickets.GetArrayLength() >= 2
                    && Int(tickets[0]) is { } a && Int(tickets[1]) is { } b)
                    Add("tickets", t, null, JsonSerializer.Serialize(new { team1 = a, team2 = b }));
                else if (k == "ps" && Array(r, "ps") is { } scores)
                {
                    if (scores.GetArrayLength() > 256) throw TooBig();
                    foreach (var row in scores.EnumerateArray())
                    {
                        if (row.ValueKind != JsonValueKind.Array || row.GetArrayLength() < 5 || Int(row[0]) is not (>= 0 and <= 255)) continue;
                        Add("scoreboard", t, Int(row[0]), JsonSerializer.Serialize(new { score = Int(row[1]), kills = Int(row[2]), deaths = Int(row[3]), ping = Int(row[4]) }));
                    }
                }
                else if (k is "f" or "hm" or "hg")
                    Add(k == "f" ? "shot" : k == "hm" ? "hit-indicator" : "damage-credit", t, pid,
                        JsonSerializer.Serialize(new { weapon = Text(r, "w", 96), local = IntField(r, "local"), at = Number(r, "at"), tid = IntField(r, "tid") }));
            }
        }
        private void Tally(JsonElement r, int pid, double t, bool historical)
        {
            var stat = Text(r, "stat");
            if (historical || stat is not ("fired" or "hit" or "destroyed") || Array(r, "rows") is not { } rows) return;
            if (rows.GetArrayLength() > 10) throw TooBig();
            foreach (var row in rows.EnumerateArray())
            {
                if (row.ValueKind != JsonValueKind.Object || IntField(row, "tid") is not { } tid
                    || Text(row, "tmpl", 96) is not { } template || IntField(row, "n") is not (>= 0 and var n)) continue;
                var key = (pid, generations.GetValueOrDefault(pid), stat, tid, template);
                if (tallies.TryGetValue(key, out var old))
                {
                    if (old != n) Add("tally-conflict", t, pid, JsonSerializer.Serialize(new { stat, tid, template, first = old, conflicting = n }));
                    continue;
                }
                tallies[key] = n;
                RowsAdd(new(Rows.Count, "round-tally", t, pid, names.GetValueOrDefault(pid), Weapon: template,
                    EvidenceJson: JsonSerializer.Serialize(new { stat, tid, n, scope = RoundEnded ? "round-end" : "unconfirmed-round-phase" })));
            }
        }
        private void Name(int pid, string? name, double t)
        {
            if (string.IsNullOrEmpty(name) || name.Length > 128) { names.Remove(pid); return; }
            if (Players.Count >= 1024 && !Players.Contains(name)) throw TooBig();
            if (names.TryGetValue(pid, out var previous) && previous != name) generations[pid] = generations.GetValueOrDefault(pid) + 1;
            names[pid] = name;
            Players.Add(name);
            // Roster evidence is reduced too: never retain extra attacker-supplied array data.
            Add("identity", t, pid, "{}");
        }
        private void Add(string kind, double t, int? pid, string evidence, bool historical = false) =>
            RowsAdd(new(Rows.Count, kind, t, pid, pid is { } id ? names.GetValueOrDefault(id) : null, EvidenceJson: evidence, Historical: historical));
        private void RowsAdd(RecordingObservation row)
        {
            if (Rows.Count >= max) throw TooBig();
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
