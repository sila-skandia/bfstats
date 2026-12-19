# Slow data-explorer server-map drill-in (rounds COUNT + PlayerMapStats)

Seq signal `bfstats/Slow as fuck (>= 10 seconds)` at 17:00 UTC 2026-12-18.

## Traces

Chrome Linux, not a bot. Host `bfstats.io`. Pod `bf42-stats-6d8fc4fc9c-wmldm`.
Same page load of MoonGamers (`7b3a63-12e36b3-6dac2c-8c0a76c`) / bocage.

| request | TraceId | HTTP | elapsed |
|---|---|---|---|
| `GET /stats/rounds?...&serverGuid=…&mapName=bocage` pageSize=5 | `86d1927b19c0d3f567105a131f4457fe` | 200 | **38,936ms** |
| `GET /stats/data-explorer/servers/…/maps/bocage?days=60` | `10bdae27ab23b15816819811ce3fd180` | 200 | **19,113ms** |

Hourly last completed 16:07:29. Collection `#1210` at 16:59:22 (10th-cycle Information) finished before the rounds COUNT. Not writer overlap.

### Rounds listing

| span | cost | SQL |
|---|---|---|
| COUNT | **38,868ms** | `SELECT COUNT(*) FROM Rounds WHERE ServerGuid = @g AND MapName = @m` |
| page LIMIT 5 | 1ms | same filter `ORDER BY StartTime DESC` |
| top players / recordings | 0–1ms | IN-list of 5 ids |

PR #36 equality is live — no `instr()`. SQLite walked `(ServerGuid, StartTime)` for every MoonGamers round and heap-filtered MapName. The page then stopped after five bocage hits (recent rotation), so LIMIT was free once COUNT had already paid for the scan.

Closed PR #46 indexed `(ServerGuid, MapName)` for this COUNT hop (18s on a different busy server, 2026-09-25) and never merged. Closed PR #71 added StartTime for the inverse hop (COUNT 6ms, page 22s). Open PR #88 is global StartTime. Open PR #89 is MapName+StartTime without a server. Neither covers `ServerGuid + MapName`.

### Data-explorer map detail

| span | cost | SQL |
|---|---|---|
| ServerMapStats activity | 9ms | PK `(ServerGuid, MapName, Year, Month)` |
| PlayerMapStats leaderboard | **17,503ms** | `WHERE ServerGuid = @g AND MapName = @m AND year/month GROUP BY PlayerName HAVING SUM(TotalRounds) >= 3` |
| PlayerAchievements gold wins | 1,435ms | server+map+type+tier |
| hourly patterns | 64ms | covering |

`IX_PlayerMapStats_ServerGuid_MapName` seeks the pair but is not covering, so each player-month is a random row fetch on the Hetzner volume.

## Change

- `IX_Rounds_ServerGuid_MapName_StartTime` so COUNT and `ORDER BY StartTime LIMIT n` walk only that server+map slice.
- `IX_PlayerMapStats_ServerMap_Leaderboard` covering the leaderboard SUMs so GROUP BY PlayerName stays off the table.
- Count Rounds before applying ORDER BY.
- Information hops: `Rounds listing server {guid} map {map} (count …ms, page …ms, total …)` and `Server-map detail {guid}/{map} (activity …ms, players …ms, wins …ms)`.

No pragma change. First start after migrate will be slow while SQLite builds the indexes.

Do not live-probe `/stats/rounds?...&mapName=` or `/stats/data-explorer/servers/…/maps/…` until a request emits those hops. After they are live, a still >=10s COUNT whose hop is still >=10s is a new bug — do not re-add these indexes.

Do not fold this into open PR #88 or #89. Do not reopen closed #46 or #71.
