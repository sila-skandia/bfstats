# Slow `GET /stats/game/me` — LastUsedAt vs hourly writer

Seq signal `bfstats/Slow as fuck (>= 10 seconds)` at 07:11 UTC 2026-12-06.

## Trace

`GET /stats/game/me` from BF1942 Remastered (`BF42Remastered/0.3.7`), `is_bot=false`.

TraceId `be3d53681ad036c0b2ef78ce6afffa71` at 2026-12-06 07:10:22–07:11:05Z. HTTP 200, **42.9s**. Host `bfstats.io`. Pod `bf42-stats-6cf8445f96-rddjm`.

| span | cost | SQL |
|---|---|---|
| token SELECT | **2ms** | `GameTokens JOIN Users WHERE TokenHash` |
| LastUsedAt | **42,920ms** | `UPDATE GameTokens SET LastUsedAt WHERE Id` |
| Users / public name | 0ms / 2ms | PK lookups after the UPDATE |

No HTTP 5xx. Collection cycle `#5816` SQLITE_BUSY 1/3 at 07:10:49 on a different TraceId (known ignore).

Holder: hourly `Aggregate calculation: 47901 records … in 93958ms` at **07:11:12**. Started ~07:09:38, still holding the one SQLite writer when `/me` tried to note the use.

## Cause

`AuthenticateAsync` writes `GameTokens.LastUsedAt` at most every five minutes. That UPDATE lives in the same SQLite file as the stats tables. One writer. WAL already served the token SELECT; the UPDATE waited on EF `CommandTimeout(60)`, which overrides `Default Timeout=5`. LastUsedAt is display-only (Connected games). The account JSON does not need it.

This is not leftover closed **PR #101** (`POST /stats/game/link` INSERT of `GameDeviceCodes`, 503 on SIGN IN, ClaimedAt-then-token hole). That PR was rejected. Do not re-implement it. Do not 503 `/me`. Do not fold this into **#86**.

## Change

The LastUsedAt write sets `CommandTimeout` to 1s for that statement only (process-wide 60s stays) and skips on SQLITE_BUSY. The token SELECT is unchanged, so `/me` still 200s with the account. Hop log: `Game token last-used: {ElapsedMs}ms` / `Game token last-used locked after {ElapsedMs}ms; continuing`.

No new index and no pragma change. Do not chunk the hourly aggregate from this page. Do not live-probe `GET /stats/game/me` until a request emits that hop.
