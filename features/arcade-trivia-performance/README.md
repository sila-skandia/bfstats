# Arcade trivia performance

Work driven by a production trace of `GET /stats/arcade/trivia/quiz` that took **29.2s**
(2026-09-05 22:40:16Z). The endpoint caches its question pool for 20 minutes, so this was not
a rare pathological request — it was what one visitor every 20 minutes experienced.

## Where the 29.2s went

| segment | cost | cause |
|---|---|---|
| roster load #1 | 19.4s | cache-bypassing call, see below |
| ├ `PlayerStatsMonthly` GROUP BY | 2.50s | whole-table aggregate, not indexable |
| ├ `PlayerMapStats` GROUP BY | 2.58s | whole-table aggregate, not indexable |
| ├ `PlayerServerStats` read | 2.13s | non-covering index → row fetch per row |
| └ badge `DISTINCT` read | **12.04s** | non-covering; fetched every badge to keep one per player |
| roster load #2 (duplicate) | 1.33s | cache miss caused by load #1 never seeding the cache |
| period-scoped questions | 1.32s | one `PlayerStatsMonthly` query per month, 16 of them |
| achievement leader tallies | 6.80s | 4 queries the planner could not seek `PlayerName` on |
| everything else | 0.42s | fine |

The signature of the two big reads is `Execute << Read` — the command returns in milliseconds
and the *reader* takes seconds. That is row fanout with a per-row table fetch, not a
scan-before-first-row. On the network-attached volume each of those fetches is a ~1.38ms round
trip (see `deploy/NODE_TUNING.md`), so ~8,700 of them is 12 seconds.

## Changes

### 1. Duplicate roster load — `ArcadeService.cs`

`GetGlobalTriviaPoolAsync` called `LoadGlobalRosterFromDbAsync` directly. That bypasses the
`GetArcadeRosterAsync` memory cache *and* never seeds it, so the first question builder that
asked for the roster missed and rebuilt all six queries. Now goes through
`GetArcadeCandidatesAsync`.

### 2. Signature badge picked in SQL — `LoadSignatureBadgesAsync`

Was: select every distinct `(PlayerName, AchievementName)` pair for 150 players, then keep an
arbitrary one each. Now: `GROUP BY PlayerName` with `MIN(AchievementName)`, covered by a new
index. The chosen badge was already arbitrary and is now merely deterministic — it feeds the
Mystery Soldier "Signature Badge" clue, not trivia.

### 3. Per-month N+1 — `AddPeriodScopedTriviaQuestionsAsync`

One query per month became one query for all of them. The filter is a **range** over
`(Year, Month)`, not an `IN` list of packed `Year*100+Month` keys: the arithmetic expression is
opaque to the planner and would scan the table, while the range seeks
`IX_PlayerStatsMonthly_Year_Month`.

### 4. Covering indexes — `20260906030330_AddArcadeTriviaCoveringIndexes`

- `PlayerAchievements(PlayerName, AchievementName)`
- `PlayerAchievements(AchievementType, PlayerName, AchievementId)`
- `PlayerServerStats(PlayerName, ServerGuid, TotalRounds)`

The second is the interesting one. `IX_PlayerAchievements_AchievementType_ServerGuid_PlayerName_AchievedAt`
looks like it should serve `AchievementType = ? AND PlayerName IN (…)`, but `ServerGuid` sits at
position 2 unconstrained, which puts `PlayerName` out of reach for seeking. Verified on a
synthetic 600k-row copy at production cardinality with `ANALYZE` run:

```
before: SEARCH USING COVERING INDEX …_AchievementType_ServerGuid_PlayerName_AchievedAt (AchievementType=?)
        + USE TEMP B-TREE FOR GROUP BY
after:  SEARCH USING COVERING INDEX …_AchievementType_PlayerName_AchievementId (AchievementType=? AND PlayerName=?)
```

It was seeking on the type alone and walking every row of it. Warm local timings on that copy
were 9–34x faster; the production gain should be larger, because what the indexes remove is
precisely the random row fetches that cost a network round trip each.

**Rollout note:** three index builds over full tables, run by `Database.MigrateAsync()` before
the API serves traffic. The rollout that picks this up starts slowly.

### 5. Keeping the build off the request path

`ArcadeTriviaPoolCache` (singleton) + `ArcadeTriviaWarmupBackgroundService`.

The two whole-table `GROUP BY`s are ~5s and **no index removes them** — the only fix is that no
user waits on them. The cache:

- **single-flights** builds per key, so N concurrent cold requests cause one build, not N
  (the old behaviour was N, which is the worst possible thing to do to a 691-IOPS volume);
- **serves stale and refreshes behind** — fresh for 30 min, servable for 12 h;
- is warmed for the global pool at startup and every 30 min, so the only synchronous build is
  a pod with a completely empty cache.

Server-scoped pools are not warmed — one per tracked server, much cheaper, and warming them all
would be a burst of full-table work. They use the serve-stale path.

**On cache duration and repetition:** question *selection* is a fresh
`RandomNumberGenerator` shuffle over the entire pool on every request
(`SelectDiverseTriviaQuestions`), so a long-lived pool cannot cause repetitive quizzes. Only a
small pool can, and the global pool holds ~695 questions. The roster TTL went 30 min → 6 h for
the same reason. The only cost of a stale pool is stat drift, and these are monthly and career
aggregates.

## Server-scoped quiz — 11.1s (2026-12-10 19:13:16Z)

The UI requires a server before any minigame loads, so every real `GET /stats/arcade/trivia/quiz`
is `?serverGuid=`. The 29.2s work above took the *global* build off the request path; a Chrome
visitor of `FHSW 0.81+FHSWeu0.84` (picker rank 22, 30 regulars, 9,735 player-map facts) still
paid **11,147ms / HTTP 200** on a cold server key. Global warmup had run at 18:58Z in 4.4s.
Hourly aggregates had finished at 18:48Z. TraceId `388bbcc8b03cd3ea1debd588577c272d`.

| segment | cost | cause |
|---|---|---|
| `ServerPlayerRankings` seed names | 9ms | covering index, fine |
| `PlayerServerStats` SUM for those 150 names | **2,655ms** | week-by-week row fetch; TotalScore/Kills/Deaths/PlayTime are not in `IX_PlayerServerStats_PlayerName_ServerGuid_TotalRounds` |
| `PlayerMapStats` GROUP BY PlayerName, MapName | **5,452ms** | same 150 IN-list; combinatorial trivia then kept the top 40 by kills |
| signature-badge `MIN(AchievementName)` | 924ms | 150 names |
| `round_placement_1` COUNT | 948ms | 150 names |
| compose + the other server questions | ~0.2s | fine |

### 6. Career totals from `ServerPlayerRankings`

`LoadServerCareerRowsAsync` now groups the rankings table (the 9ms query, with the SUM columns
it already stores) and only falls back to `PlayerServerStats` when a server has no ranking
rows — the in-memory tests.

### 7. Map snapshots and badges for the top 40 by kills

`PlayerMapFactsFromRoster` already discarded everyone outside `TriviaTopPlayerCount`. The
expensive reads now use that same 40-name list. Higher/Lower career matchups still see the
full 150; shared-map matchups and Mystery badges follow the soldiers trivia actually asks
about. A unit test seeds 45 high-score / 1-kill "bench warmers" with a bogus map that must
not appear in the quiz.

### 8. Warm the arcade picker's first eight servers

`ArcadeTriviaWarmupBackgroundService` still rebuilds the global pool every 30 minutes. After
that it walks `GetArcadeServersAsync` (playtime order, same ranking as the Popular pills) and
calls `RefreshAsync` for the first eight keys that `HasUsablePool` says are empty. It does
**not** rebuild a retained server pool on the 30-minute tick — that would be eight cold loads
against the volume every half hour. Rank 22 is outside the eight; it relies on (6) and (7)
plus serve-stale after the first visitor. Hop logs:

- `Arcade trivia server pool for {ServerGuid} built in {ElapsedMs}ms ({QuestionCount} questions)`
- `Arcade trivia server pool {ServerGuid} warmed in {ElapsedMs}ms`

A still >=10s page whose new log shows the build itself >=10s is a new bug. A slow page with
no new log is the old image.

## UI — `MmArcadeLoader.vue`

All three arcade games first replaced their spinner with a shimmer skeleton that traced the
real layout (`MmArcadeSkeleton.vue`). On 2026-11-05 that gave way to the game's own loading
scenes (`BfGameLoader`, see `features/replay-shorts/README.md`, "The loaders on the stats
site"), the same ones the landing page, a server's page and the round report play.

- `MmArcadeLoader` frames one scene in the box the question, matchup or dossier lands in, with
  the game's words: "Loading the questions", "Loading the matchup", "Loading the mystery
  soldier". `data-testid="arcade-loading"`.
- A scene never flashes up between questions: Field Lore loads once per quiz, Mystery Soldier
  once per mission, and Higher/Lower's next matchup arrives with the answer, so each game
  fetches only when a round starts.
- Field Lore's top bar keeps a dimmed pending pip per question while the quiz loads
  (`trivia-pending-pips`), so the bar does not jump when it lands. The count is the last quiz's,
  seeded with five, what the endpoint always returns. The old quiz's correct and wrong marks
  never sit beside a loading body.

Accessibility: the scene's root is a `role="status"` live region carrying the words; reduced
motion shows its still picture.

## Expected result

~29.2s → ~5.5s to build, and ~0ms perceived, since the build no longer happens on a request.

## Verification

`./scripts/verify.sh` — 245 API unit tests pass, 136 E2E pass. Three E2E failures
(`leaderboard.spec.ts:792`, `leaderboard.spec.ts:843`, `server-details.spec.ts:498`) are
pre-existing and were confirmed failing on a clean tree with these changes stashed.

Two E2E tests in `e2e/arcade.spec.ts` hold the quiz and matchup responses open and assert
the loading scene is up with the game's words, and is gone once content lands.
