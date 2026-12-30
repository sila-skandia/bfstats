using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using api.Bflist.Models;
using Microsoft.Extensions.Logging;

namespace api.Bflist;

/// <summary>Discovers query endpoints from the community master and reads live GameSpy status.</summary>
public sealed class Bf1942MasterServerProvider(
    IHttpClientFactory httpClientFactory,
    ILogger<Bf1942MasterServerProvider> logger)
{
    public const string HttpClientName = "Bf1942Master";
    private const string MasterIndex = "http://master.bf1942.org/json/";
    private const int MaxServers = 512;
    private const int QueryConcurrency = 24;
    private const int MaxFragments = 64;
    private static readonly byte[] StatusRequest = "\\status\\"u8.ToArray();
    private static readonly Encoding WireEncoding = CodePagesEncodingProvider.Instance.GetEncoding(1252)!;

    public async Task<Bf1942ServerInfo[]> FetchAsync()
    {
        using var client = httpClientFactory.CreateClient(HttpClientName);
        var index = await client.GetByteArrayAsync(MasterIndex);
        var endpoints = ParseEndpoints(index);

        var responses = new ConcurrentBag<Bf1942ServerInfo>();
        await Parallel.ForEachAsync(endpoints, new ParallelOptions { MaxDegreeOfParallelism = QueryConcurrency },
            async (endpoint, stoppingToken) =>
            {
                try
                {
                    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
                    timeout.CancelAfter(TimeSpan.FromSeconds(1.5));
                    var response = await QueryAsync(endpoint, timeout.Token);
                    if (response != null)
                    {
                        responses.Add(response);
                    }
                }
                catch (OperationCanceledException) when (!stoppingToken.IsCancellationRequested)
                {
                    logger.LogDebug("GameSpy query timed out for {Endpoint}", endpoint);
                }
                catch (SocketException ex)
                {
                    logger.LogDebug("GameSpy query failed for {Endpoint}: {Error}", endpoint, ex.SocketErrorCode);
                }
            });

        if (endpoints.Length > 0 && responses.IsEmpty)
        {
            throw new HttpRequestException("No BF1942 servers returned a complete GameSpy status response.");
        }

        var servers = responses.OrderBy(s => s.Ip, StringComparer.Ordinal)
            .ThenBy(s => s.Port)
            .ThenBy(s => s.QueryPort)
            .ToArray();

        logger.LogDebug("Received {ServerCount} GameSpy replies from {EndpointCount} BF1942 master listings",
            servers.Length, endpoints.Length);
        return servers;
    }

    private static IPEndPoint[] ParseEndpoints(byte[] index)
    {
        using var document = JsonDocument.Parse(index);
        var endpoints = new HashSet<IPEndPoint>();
        if (document.RootElement.ValueKind != JsonValueKind.Array || document.RootElement.GetArrayLength() > MaxServers)
        {
            throw new InvalidDataException("Unexpected BF1942 master index format or size.");
        }

        foreach (var row in document.RootElement.EnumerateArray())
        {
            if (row.ValueKind != JsonValueKind.Array || row.GetArrayLength() != 2 ||
                row[0].ValueKind != JsonValueKind.String || !IPAddress.TryParse(row[0].GetString(), out var ip) ||
                !IsPublicIpv4(ip) || row[1].ValueKind != JsonValueKind.Number ||
                !row[1].TryGetInt32(out var port) || port is < 1 or > 65535)
            {
                continue;
            }

            endpoints.Add(new IPEndPoint(ip, port));
        }

        if (endpoints.Count == 0 && document.RootElement.GetArrayLength() != 0)
        {
            throw new InvalidDataException("The BF1942 master index contains no valid query endpoints.");
        }

        return endpoints.ToArray();
    }

    private static bool IsPublicIpv4(IPAddress address)
    {
        if (address.AddressFamily != AddressFamily.InterNetwork)
        {
            return false;
        }

        // The public master index is served over HTTP. Restrict queries to public hosts.
        var octets = address.GetAddressBytes();
        return octets[0] is not (0 or 10 or 127 or >= 224)
            && !(octets[0] == 100 && octets[1] is >= 64 and <= 127)
            && !(octets[0] == 169 && octets[1] == 254)
            && !(octets[0] == 172 && octets[1] is >= 16 and <= 31)
            && !(octets[0] == 192 && octets[1] == 168)
            && !(octets[0] == 198 && octets[1] is 18 or 19);
    }

    private static async Task<Bf1942ServerInfo?> QueryAsync(IPEndPoint endpoint, CancellationToken cancellationToken)
    {
        using var socket = new UdpClient(AddressFamily.InterNetwork);
        socket.Connect(endpoint);
        await socket.SendAsync(StatusRequest.AsMemory(), cancellationToken);
        var reply = new StatusReply();

        while (true)
        {
            var packet = await socket.ReceiveAsync(cancellationToken);
            var result = reply.AddPacket(packet.Buffer, endpoint);
            if (result != null)
            {
                return result;
            }

            if (reply.IsComplete)
            {
                return null;
            }
        }
    }

    internal sealed class StatusReply
    {
        private readonly Dictionary<int, string[]> _fragments = new();
        private string? _queryId;
        private int? _lastPart;
        public bool IsComplete { get; private set; }

        public Bf1942ServerInfo? AddPacket(byte[] packet, IPEndPoint endpoint)
        {
            const string queryTrailer = "\\queryid\\";
            const string finalTrailer = "\\final\\";
            var message = WireEncoding.GetString(packet).TrimEnd('\0');
            var queryAt = message.LastIndexOf(queryTrailer, StringComparison.Ordinal);
            if (queryAt < 1 || message[0] != '\\')
            {
                return null;
            }

            var id = message[(queryAt + queryTrailer.Length)..];
            var separator = id.IndexOf('.');
            if (separator < 1 || !int.TryParse(id.AsSpan(separator + 1), NumberStyles.None,
                    CultureInfo.InvariantCulture, out var part) || part is < 1 or > MaxFragments)
            {
                return null;
            }

            var queryId = id[..separator];
            _queryId ??= queryId;
            if (_queryId != queryId)
            {
                return null;
            }

            var payload = message[..queryAt];
            if (payload.EndsWith(finalTrailer, StringComparison.Ordinal))
            {
                _lastPart = part;
                payload = payload[..^finalTrailer.Length];
            }

            // Each datagram starts with a key, even when one player's fields span datagrams.
            _fragments.TryAdd(part, payload.Length == 0 ? [] : payload[1..].Split('\\'));
            if (_lastPart is not int last || !Enumerable.Range(1, last).All(_fragments.ContainsKey))
            {
                return null;
            }

            IsComplete = true;
            var fields = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (var index = 1; index <= last; index++)
            {
                var fragment = _fragments[index];
                for (var field = 0; field + 1 < fragment.Length; field += 2)
                {
                    var key = fragment[field];
                    if (!key.StartsWith("keyhash_", StringComparison.OrdinalIgnoreCase))
                    {
                        fields[key] = fragment[field + 1];
                    }
                }
            }

            return MapStatus(fields, endpoint);
        }
    }

    private static Bf1942ServerInfo? MapStatus(Dictionary<string, string> fields, IPEndPoint endpoint)
    {
        string Read(string key) => fields.GetValueOrDefault(key, "");
        int Number(string key) => int.TryParse(Read(key), NumberStyles.Integer, CultureInfo.InvariantCulture, out var value)
            ? value : 0;

        var port = Number("hostport");
        var name = Read("hostname");
        if (!Read("gamename").Equals("bfield1942", StringComparison.OrdinalIgnoreCase) ||
            port is < 1 or > 65535 || string.IsNullOrWhiteSpace(name))
        {
            return null;
        }

        var teams = new[]
        {
            new TeamInfo { Index = 1, Label = TeamLabel(Read("teamname_0"), "Axis"), Tickets = Number("tickets1") },
            new TeamInfo { Index = 2, Label = TeamLabel(Read("teamname_1"), "Allied"), Tickets = Number("tickets2") }
        };

        var players = new SortedDictionary<int, PlayerInfo>();
        foreach (var (key, value) in fields)
        {
            var separator = key.IndexOf('_');
            if (separator < 0 || string.IsNullOrWhiteSpace(value) ||
                !int.TryParse(key.AsSpan(separator + 1), NumberStyles.None, CultureInfo.InvariantCulture, out var index) ||
                !(key.StartsWith("playername_", StringComparison.OrdinalIgnoreCase) ||
                    key.StartsWith("player_", StringComparison.OrdinalIgnoreCase)))
            {
                continue;
            }

            var team = Number($"team_{index}");
            players[index] = new PlayerInfo
            {
                Name = value,
                Score = Number($"score_{index}"),
                Kills = Number($"kills_{index}"),
                Deaths = Number($"deaths_{index}"),
                Ping = Number($"ping_{index}"),
                Team = team,
                TeamLabel = teams.FirstOrDefault(t => t.Index == team)?.Label ?? ""
            };
        }

        var address = $"{endpoint.Address}:{port}";
        var population = Math.Max(0, Number("numplayers"));
        return new Bf1942ServerInfo
        {
            Guid = BfListCompatibleGuid(endpoint),
            Ip = endpoint.Address.ToString(),
            Port = port,
            QueryPort = endpoint.Port,
            Name = name,
            NumPlayers = population,
            MaxPlayers = Number("maxplayers"),
            MapName = Read("mapname"),
            Password = Number("password") != 0,
            GameType = Read("gametype"),
            GameVersion = Read("gamever"),
            GameMode = Read("gamemode"),
            AverageFps = Number("averageFPS"),
            ContentCheck = Number("content_check") != 0,
            Dedicated = Number("dedicated"),
            GameId = Read("gameId"),
            MapId = Read("mapId"),
            ReservedSlots = Number("reservedslots"),
            RoundTime = Number("roundTime"),
            RoundTimeRemain = Number("roundTimeRemain"),
            Status = Number("status"),
            Anticheat = Number("sv_punkbuster") != 0,
            Tickets1 = teams[0].Tickets,
            Tickets2 = teams[1].Tickets,
            UnpureMods = Read("unpure_mods"),
            JoinLink = $"bf1942://{address}",
            JoinLinkWeb = $"https://joinme.click/g/bf1942/{address}",
            Teams = teams,
            // BF1942 can return stale rows past the advertised population.
            Players = players.Values.Take(population).GroupBy(p => p.Name, StringComparer.Ordinal)
                .Select(group => group.MaxBy(p => p.Score)!)
                .ToArray()
        };
    }

    // BFList's public server IDs encode the IPv4 address and query port.
    // Match them so every provider writes to the same server history.
    private static string BfListCompatibleGuid(IPEndPoint endpoint) =>
        string.Join("-", endpoint.Address.GetAddressBytes().Select(octet =>
        {
            var shifted = octet + 2L;
            return (shifted * shifted * endpoint.Port / 8).ToString("x", CultureInfo.InvariantCulture);
        }));

    private static string TeamLabel(string reported, string fallback) =>
        string.IsNullOrWhiteSpace(reported) ? fallback : CultureInfo.InvariantCulture.TextInfo.ToTitleCase(reported);
}
