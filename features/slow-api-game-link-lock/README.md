# Slow `POST /stats/game/link` — GameDeviceCodes INSERT vs hourly writer

Seq signal `bfstats/Slow as fuck (>= 10 seconds)` at 15:49 UTC 2026-12-05.

## Trace

BF1942 Remastered (`BF42Remastered/0.3.7`) on `bfstats.io`. Pod
`bf42-stats-6cf8445f96-rddjm`. TraceId `31eee579d1c81517b6677c04bfdddb11`.
ActionName `GameSignInController.Start`.

| span | cost | SQL |
|---|---|---|
| Sweep `SELECT GameDeviceCodes ORDER BY Id LIMIT 100` | 1ms | read |
| `SELECT EXISTS (UserCodeHash)` | 1ms | read |
| `INSERT INTO GameDeviceCodes … RETURNING Id` | **27,421ms** | write |
| HTTP | **200 / 27,445ms** | |

WAL already let the two reads through. The INSERT waited for the hourly writer.
No SQLITE_BUSY on this TraceId (the driver retried until the lock dropped);
HTTP 200; 0 later Slow through 15:55.

Holder: hourly incremental. `Aggregate calculation: 43098 records … in 111060ms`
at 15:48:54 (started ~15:47:03). Collection cycle #4010 hit SQLITE_BUSY 1/3 at
15:48:19 (known ignore) and finished 15:48:55 / 100411ms. Ranking 15:37:53.
Gami Processed 15:39:30 42, no skip. Cheap `GET /stats/shorts` 441ms / 24 /
total 115. Live lastUpdated 15:51:15, 87 servers.

## Cause

SQLite allows one writer. `GameDeviceCodes` lives in `playertracker.db` with the
stats tables. Starting a Remastered sign-in then waits behind the hourly
DELETE+INSERT. `Default Timeout=5` on the connection string is overridden by
EF `CommandTimeout(60)`, so Microsoft.Data.Sqlite's BUSY retry parks the
request until the writer yields (27s this time; 60s then 500 the next). The
Slow signal fires at 10s. The game is frozen on SIGN IN until the code
arrives.

No index helps a one-row INSERT that is only waiting for the writer. The
process-wide 60s stays: the hourly scans need it.

## Change

Start's INSERT (and the other GameSignIn writes) set `CommandTimeout` to 5s.
A lock on Start, the poll's token INSERT, or approve/deny maps to HTTP 503
`{ error: "temporarily_unavailable", message: "The stats database is busy
updating; try again in a minute" }` instead of a 27–60s hang. Sweep, poll
`LastPolledAt`, and token `LastUsedAt` skip on `SQLITE_BUSY` so housekeeping
does not block the request.

Hop logs: `Game link {Hop} locked after {ElapsedMs}ms` (`start` / `sweep` /
`poll` / `token` / `last-used`).

Do not lower the global EF `CommandTimeout(60)`. Do not reschedule the hourly.
Do not put mmap/`cache_size` back. Do not live-probe `POST /stats/game/link`
until a request emits `Game link start locked` without a 27s INSERT on the
same TraceId. A Start whose INSERT is already sub-second and is still >=10s
is a new bug.
