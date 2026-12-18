# Slow `GET /stats/rounds` — ServerGuid+MapName COUNT

Seq signal `bfstats/Slow as fuck (>= 10 seconds)` at 17:00 UTC 2026-12-18.

## Trace

`GET /stats/rounds?page=1&pageSize=5&sortBy=startTime&sortOrder=desc&includeTopPlayers=true&onlySpecifiedPlayers=false&serverGuid=7b3a63-12e36b3-6dac2c-8c0a76c&mapName=bocage`

TraceId `86d1927b19c0d3f567105a131f4457fe`. HTTP 200, **38,936ms**. Chrome Linux,
not a bot. Host `bfstats.io`. Pod `bf42-stats-6d8fc4fc9c-wmldm` (Application
started 2026-12-18T06:27:47Z). Request started 16:59:27Z.

| span | cost | SQL |
|---|---|---|
| COUNT | **38,868ms** | `SELECT COUNT(*) FROM Rounds WHERE ServerGuid = @g AND MapName = @m` |
| page | **1ms** | same filter + `ORDER BY StartTime DESC LIMIT 5` + Servers join |
| top players | 0ms | `PlayerSessions` for the 5 round ids |
| recordings IN-list | 1ms | `Recordings` for the 5 round ids |

Caller is the data-explorer server-map drill-in (`fetchServerMapSessions`,
limit 5). MapName equality is live — COUNT has no `instr(MapName)`.

No hourly overlap. Collection #1210 at 16:59:22 was 90 / 4,844ms and had
already finished. Ranking last 15:42:17. 0 SQLITE_BUSY.

Closed PR #71 indexed `(ServerGuid, MapName, StartTime)` for a page hop that
was 22s (COUNT 6ms) on 2026-10-18 and never landed (`e2e:failed`, 2840
commits). Do not reopen it. Closed PR #46 indexed `(ServerGuid, MapName)` for
COUNT and also never landed.

## Sibling hop (not this covering)

Same Chrome session, 19s earlier: `GET /stats/data-explorer/servers/…/maps/bocage?days=60`
TraceId `10bdae27ab23b15816819811ce3fd180`, HTTP 200, **19,113ms**. The slow
statement is `PlayerMapStats` GROUP BY PlayerName (**17,503ms**); map activity
was 9ms, placement wins 1,435ms, hourly patterns 64ms. `IX_PlayerMapStats_ServerGuid_MapName`
already exists. Do not fold a PlayerMapStats covering index into this change.

## Cause

`IX_Rounds_ServerGuid_StartTime` satisfies the guid filter. COUNT still has to
visit every round for that server and heap-filter `MapName`. The LIMIT 5 page
can stop after five recent bocage matches (1ms). COUNT cannot stop early, so
on the Hetzner volume it is tens of seconds.

`IX_Rounds_MapName` can COUNT every bocage round globally, then heap-filter
ServerGuid — also a full slice of a popular vanilla map.

Open **PR #88** is global `StartTime` / `ParticipantCount`. Open **PR #89** is
`(MapName, StartTime)` for a map filter with no server. Neither covers
ServerGuid+MapName COUNT.

## Change

- `IX_Rounds_ServerGuid_MapName_StartTime` so COUNT stays on the B-tree and
  `ORDER BY StartTime LIMIT n` walks only that server+map slice.
- Count before applying ORDER BY.
- Information hop: `Rounds listing minParticipants {MinParticipants} serverGuid {ServerGuid} map {MapName}: {TotalCount} rows in {ElapsedMs}ms (count {CountMs}ms, page {PageMs}ms)`.

No pragma change. First start after migrate builds the index.

Do not live-probe `GET /stats/rounds?...&mapName=` on a busy server until a
request emits that hop. After it is live, a still >=10s page whose new log
shows `count` or `page` still >=10s is a new bug — do not re-add this index.
A slow page with no new log is the old image.

Do not reopen closed PR #71, #46 or #47. This is not leftover PR #88 (global
listing) or PR #89 (global mapName page).
