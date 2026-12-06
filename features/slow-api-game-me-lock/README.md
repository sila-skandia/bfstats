# Slow `GET /stats/game/me` — LastUsedAt vs hourly writer

Seq signal `bfstats/Slow as fuck (>= 10 seconds)` at 07:11 UTC 2026-12-06.
The same window's Exceptions page is collection SQLITE_BUSY 1/3 (known ignore).

## Trace

BF1942 Remastered (`BF42Remastered/0.3.7`) on `bfstats.io`. Pod
`bf42-stats-6cf8445f96-rddjm`. TraceId `be3d53681ad036c0b2ef78ce6afffa71`.
ActionName is the game-token scheme on `GameSignInController.Me`.

| span | cost | SQL |
|---|---|---|
| `SELECT GameTokens WHERE TokenHash` (join Users) | 2ms | read |
| `UPDATE GameTokens SET LastUsedAt` | **42,920ms** | write |
| `SELECT Users` / `SELECT UserPlayerNames` | 0–2ms | read |
| HTTP | **200 / 42,930ms** | |

WAL already let the token lookup through. The UPDATE waited for the hourly writer.
No SQLITE_BUSY on this TraceId (the driver retried until the lock dropped);
HTTP 200; it was the only Slow hop in the window.

Holder: hourly incremental. `Aggregate calculation: 47901 records … in 93958ms`
at 07:11:12 (started ~07:09:38). Collection cycle #5816 hit SQLITE_BUSY 1/3 at
07:10:49 (known ignore) and same-trace retried bflist 07:10:51 (85 / 208ms).
Ranking 06:52:08. Gami Processed 07:08:37 7, no skip. Cheap `GET /stats/shorts`
153ms / 24 / total 69. Live lastUpdated 07:13:45, 84 servers.

## Cause

SQLite allows one writer. `GameTokens.LastUsedAt` lives in `playertracker.db`
with the stats tables. A Remastered `GET /stats/game/me` (and any other
game-token request whose last use is older than five minutes) then waits
behind the hourly DELETE+INSERT. `Default Timeout=5` on the connection string
is overridden by EF `CommandTimeout(60)`, so Microsoft.Data.Sqlite's BUSY
retry parks the request until the writer yields (43s this time). The Slow
signal fires at 10s. The game is frozen on a profile read that already
succeeded.

No index helps a one-row UPDATE that is only waiting for the writer.
LastUsedAt is not required to authenticate. The process-wide 60s stays: the
hourly scans need it.

Closed **PR #101** 503'd Start / poll / approve on the same lock. That turns
a slow success into a fast failure on SIGN IN, and the poll's claim-then-token
writes are not one transaction. This change does not reopen it. Do not fold
this into **#86** (login LastLoggedIn).

## Change

`AuthenticateAsync` sets `CommandTimeout` to 2s for the LastUsedAt UPDATE and
skips it on `SQLITE_BUSY`. The token is already loaded; GET `/stats/game/me`
(and upload / sign-out) still returns 200. The next call five minutes later
tries again. The process-wide 60s stays.

Hop log: `Skipping game token last-used write after {ElapsedMs}ms; database is locked`.

Do not lower the global EF `CommandTimeout(60)`. Do not reschedule the hourly.
Do not reopen **PR #101**. Do not live-probe `GET /stats/game/me` or
`POST /stats/game/link` until a request emits that hop log without a 43s
UPDATE on the same TraceId. A Me whose LastUsedAt UPDATE is already
sub-second and is still >=10s in the SELECTs / SQLITE_BUSY / 5xx is a new bug.
