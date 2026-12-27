# Public read checkpoint verification

Owned worktree: `hermes/recording-stats-player-reads`, based on `bc2f0a45f`. Only `api/RecordingStats/`, `tests/api/RecordingStats/` and these feature documents changed. Main checkout, user devstack, UI, Program.cs, ingestion policy, primary schema and deployment were not changed.

## Executed checks

The target remains .NET 10; the installed runtime is .NET 11.0.0, intentionally selected with `DOTNET_ROLL_FORWARD=Major`. Outputs are isolated under this worktree's local `.artifacts/public-reads` (generated results are not committed).

```sh
DOTNET_ROLL_FORWARD=Major \
BFSTATS_RECORDING_STATS_SAMPLE=/Users/dylan/projects/skandia/bfstats-unreal/unreal/Saved/Replays/replay_20261224-004143_bocage.ndjson \
dotnet test tests/api/api.tests.csproj \
  --artifacts-path .artifacts/public-reads \
  --filter FullyQualifiedName~api.tests.RecordingStats \
  --no-restore --logger 'console;verbosity=minimal' \
  --logger 'trx;LogFileName=recording-stats.trx' \
  --results-directory .artifacts/public-reads/results
```

Result: **117 passed, 0 failed, 0 skipped**, including **49 public-read tests**. The local TRX contains both real-file tests and production-query-plan output. Standard analyzers run with warnings-as-errors; the only build warnings are existing Six Labors Debug-build licensing warnings. No baseline full-repository run was measured here; parent owns final full verification/integration.

Tracer RED/GREEN slices were actually executed: absent public route (404→200), cross-round representative reduction (0→expected counts), pagination revision (empty→public digest plus stale rejection), paired accuracy (unavailable→correct complete-pair aggregation), conflicting import-wide identity (incorrect winner→safe fallback), candidate bound before round filtering (200→422), malformed legacy scalar safety (including overflow/500→unavailable), opaque names (whitespace/encoded slash failures→exact round-trip), row bounds including unattributed events (200→422), explicit self-target/same-name roles, and empty revision validation. Subsequent regression matrices cover ranking/ties/erasure, cross-account/hash-different overlap, final-tally conflicts/PID generations/early exits, privacy allowlists, cancellation, disabled/busy reads, and anonymous middleware behavior while private GET/POST routes still require authentication.

The HTTP tests start actual Kestrel on isolated loopback ephemeral ports, use the real MVC/auth middleware and `AddRecordingStats`, and use fresh real side-store SQLite files. Even an authenticated fallback policy does not close the explicitly anonymous reads. They do not start the full production Program.cs service graph; parent owns that integration check.

## Actual Bocage evidence (not fabricated counts)

`replay_20261224-004143_bocage.ndjson` was parsed/imported twice idempotently, associated by the existing matcher against an isolated **synthetic canonical round/server/roster fixture**, then read anonymously over HTTP. The primary fixture was `PRAGMA query_only=ON` during matching/import/reads. Association scaffolding is synthetic; all retained event/tally counts are from the unmodified real recording. No public replay was created.

* Recording: 697 retained normal kills.
* Exact `skandia`: 47 kills, 14 other-player deaths, KD 3.357142857142857, 1 teamkill, 0 teamkill deaths, **0 attributed captures**.
* 17 final tally evidence groups, 9 valid paired groups: paired fired 4271, paired hit 414, ratio 0.0969328026223367, `partial: true`.
* Combined standalone `fired`, `hit`, `destroyedVehicles` remain **null**, because evidence is incomplete; no incomplete halves were combined.
* Detail returned 62 sanitized events. Raw weapon keys and null unknown keys were retained.

## Actual production SQL plans

The tests run `EXPLAIN QUERY PLAN` against the exact production constants, not a similar query. Candidate discovery searches `IX_Observations_Player_Type_Weapon (PlayerName=?)` and `IX_Observations_Victim_Type (VictimName=?)`; normalized row lookup searches `sqlite_autoindex_Observations_1 (ImportId=? AND Sequence=?)`; import lookup searches `sqlite_autoindex_Imports_1 (Id=?)`; import-wide consistency and selected-source events/tallies search `sqlite_autoindex_Observations_1 (ImportId=?)`. SQLite uses bounded-query temporary B-trees for UNION/grouping/ordering. No new schema/index migration was needed.

## Integration boundaries

See `public-read-contract.md` for every response field, selection rule, route/query bound and error status. There are no outstanding focused-test failures. V1 intentionally does not union disjoint slices, authenticate client observations, provide lifetime totals, recover unknown legacy evidence, or publish private receipts/files/rosters/account identities. Revisions hash only the public projection; identical public replacements remain pageable. Erasure immediately removes/reselects evidence without materialized caches. Full application/native/UI/consent verification remains the parent's separate work.
