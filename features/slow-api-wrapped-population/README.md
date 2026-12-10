# Slow `GET /stats/wrapped/player/{name}` — population snapshot on the request path

Seq signal `bfstats/Slow as fuck (>= 10 seconds)` at 12:05 UTC 2026-12-05.

## Trace

`GET /stats/wrapped/player/you are full of shit?year=2026`

TraceId `0d65255bdea7308d2f3ee7ceb7026a28` at 2026-12-05 12:04:03–32Z. HTTP 200, **28.9s**.
Pod `bf42-stats-6cf8445f96-rddjm`. Firefox. Cache miss on `PlayerWrappedCaches`.

Hourly last **11:42:20 39153 / 91976ms** (not overlapping). Ranking last **11:34:00**.
Collection `#3570` **12:05:18 85 / 4004ms**. 0 SQLITE_BUSY, 0 HTTP 5xx in the window.

| span | cost |
|---|---|
| `WrappedPopulationStatsBuilder` | **28,553ms** (50,390 players, 174,297 kill streaks) |
| per-player reads (monthly, map, achievements, sessions, rankings) | 0–5ms each |
| `INSERT PlayerWrappedCaches` | 230ms |

The per-player work after the snapshot is ~380ms, matching
`features/wrapped-crunch-performance`. The request is slow because the snapshot is rebuilt
**on the request path**.

## Recurrence

Same shape five times in three days. Every one is a `PlayerWrappedCaches` miss whose year has
no in-memory snapshot (the 1-hour TTL expired, or the process had restarted):

| when | player | snapshot | total |
|---|---|---|---|
| 2026-12-03 19:09 | FEER GAZA | 29,096ms | 29.4s |
| 2026-12-03 21:00 | betman | 33,103ms | 33.2s |
| 2026-12-03 22:53 | (MSG)You Order Chinese | 29,969ms | 30.2s |
| 2026-12-04 01:13 | Merry LandingDeductions | 27,393ms | 27.5s |
| 2026-12-05 12:04 | you are full of shit | 28,553ms | 28.9s |

Gaps of ~2 hours: the previous 1-hour TTL had expired and nobody else had rebuilt it. The
12:04 page is 30 hours after the 06:03 12-04 rollout, same idle-eviction, not a restart race.

## Cause

`WrappedPopulationStatsProvider` single-flighted (good) then **evicted** the snapshot after
one hour and made the next `GetAsync` rebuild synchronously. Wrapped ranks are "how many
players beat this number"; that aggregate is identical for every player in a year and is a
handful of whole-table `GROUP BY`s. On the Hetzner volume that is ~28s. The mmap / 256 MiB
`cache_size` pragmas that used to hide it are gone — they took the node down
(`deploy/PRODUCTION_ISSUES.md` #3). No index removes a `GROUP BY PlayerName` over the year.

A player the crunch has not reached yet is still calculated on demand. That is by design.
The snapshot must not be.

This is the same class of bug as `features/arcade-trivia-performance` (29s trivia pool on a
20-minute `IMemoryCache` eviction).

## Change

No new index and no pragma change.

`WrappedPopulationStatsProvider` now matches `ArcadeTriviaPoolCache`:

- **Single flight** still, via a per-year `SemaphoreSlim`.
- **Serve stale, refresh behind.** Fresh for 1 hour, servable for 12 hours. A stale hit
  returns the snapshot immediately and rebuilds in a fresh DI scope. A request pays the
  build only when nothing is cached at all.
- `?refresh=true` still drops the snapshot and rebuilds synchronously, so a trace of the
  same player twice still shows the work.

`WrappedPopulationWarmupBackgroundService` closes the remaining gap: a pod that has just
started has no snapshot. It waits 45s (clear of startup migrations), builds the current
year, then every 45 minutes rebuilds only if the snapshot is stale. Gated with
`DISABLE_BACKGROUND_PROCESSING` so a maintenance copy sees an idle database.

`PlayerWrappedCaches` is unchanged. A player the crunch has not reached still calculates on
demand; with a warm snapshot that is hundreds of milliseconds, not 28 seconds.

## Not done

- Persisting the snapshot across process restarts (Redis / a `WrappedPopulationCaches` row).
  The warmup's 45s delay plus the ~28s build is the remaining window where a visitor can
  still wait, and only right after a rollout. Five of five Seq pages were idle TTL
  eviction, which this removes.
- Speeding up the build itself. 28s is the cost of those `GROUP BY`s on this volume without
  the reverted pragmas. Do not put `cache_size` / `mmap_size` back.
