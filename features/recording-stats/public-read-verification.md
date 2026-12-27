# Public read checkpoint verification

## Recording mod checkpoint (base c05749a93)

The mod contract is in [public-read-contract.md](public-read-contract.md#recording-mod-dimension). Strict observed RED → GREEN slices covered dropped parsed mod (8 expected failures), conflicting valid `serverInfo.mod` metadata (including untimed metadata), absent receipt/scalar persistence and missing upgrade, same-weapon cross-mod merging (4 expected rows vs 2), and inconsistent/canonical/empty mod projections. No `h.mod` assumption, weapon/server inference, expansion-ID collapse or round+mod representative grouping was introduced.

Final focused run: **228 passed, 0 failed, 0 skipped**, verified against the actual TRX result count. This includes both opt-in real Bocage ingestion/public-read tests, actual populated initial-EF-schema → new migration → rerun preservation, SQL query plans/budgets, atomic null-mod replacement/rollback, duplicate fast-skip, overlap selection, ambiguous PID accuracy and account erasure/tombstones. The real file propagated `mod: bf1942` through parsed model, receipt, persisted scalar/JSON observations and anonymous round/weapon responses. Source counts remained **697 kills, 20 teamkills, 309 weapon-total rows**; no captures were fabricated. Canonical association in the public real-file test is explicitly a synthetic isolated fixture, not a claim about deployed history.

```sh
BFSTATS_RECORDING_STATS_SAMPLE="$UNREAL/unreal/Saved/Replays/replay_20261224-004143_bocage.ndjson" \
DOTNET_ROLL_FORWARD=Major dotnet test tests/api/api.tests.csproj \
  --artifacts-path "$PWD/artifacts/recording-stats-mod" \
  --filter FullyQualifiedName~RecordingStats --no-restore \
  --logger 'trx;LogFileName=recording-stats-mod.trx' \
  --results-directory "$PWD/artifacts/recording-stats-mod/results"
```

Ignored evidence: `artifacts/recording-stats-mod/final.log`, `results/recording-stats-mod.trx`, `bocage-receipt.json`, `mod-upgrade.sql`. The generated SQL is just two nullable `ALTER TABLE ... ADD Mod` operations plus EF history in a transaction; no table rebuild/reset. `dotnet-ef --version` returned **10.0.11**; side-context `has-pending-model-changes --no-build` returned **“No changes have been made to the model since the last migration.”** Initial migration files are unchanged. Existing Six Labors Debug-license warnings remain. The net10 target executed on installed .NET 11 with major roll-forward. All builds used repo-local isolated artifacts, never shared normal bin/obj.

## Parent mod integration and campaign-precedence correction

Merged current recording-library changes at `138a3ac2d`; the first integration review found that treating `campaignEntry` fallbacks as authoritative conflicts rejected supported recorder metadata upgrades. Correction `465c9fd91` follows the inspector's precedence while still rejecting two distinct authoritative mods. Fourteen real-parser RED cases reproduced the rejected fallback sequences; all 24 added regression cases are GREEN. The final focused RecordingStats suite is **252 passed, zero failures/skips**, including both actual Bocage tests.

Final repository entry point on corrected source:

- **131 tool tests ran successfully, with three explicit asset-fixture skips.** The initial missing `infantry-extraction` catalogue fixture was resolved by copying the genuine existing feature README into the disposable checkout; it was not fabricated or committed.
- **1,697 API tests passed, zero failures/skips.** Target net10 executed with intentional .NET 11 major roll-forward.
- **Three containerized Chromium application journeys passed**: public-derived-stat consent, linked aliases/private uploads/public reads/revocation, and manual backfill with repeat skips and explicit replacement.
- Separate native Chromium mod proof passed against the corrected normal build: three isolated canonical rounds with No4 produce `(bf1942, No4)`, `(dc, No4)` and `(null, No4)` weapon rows with 1/2/3 kills while the global summary remains six kills/three rounds. Both fallback-before-authority and fallback-after-authority are exercised through real auth, consent, uploads, deduplication and anonymous reads. That same proof was first RED on HTTP 400 before the correction, not on authentication or missing seed data.
- Its standard-suite discovery is explicitly fixture-gated; default skip is not counted as acceptance. The owned runner activates `BFSTATS_MOD_CANONICAL_FIXTURE=1` only after guarded disposable canonical seeding, and verifies unchanged inputs plus stopped processes/closed ports.
- Earlier repository browser failure remains recorded: the laptop had only 26 GiB free on a 1.8 TiB disk, below the normal recording-storage free-fraction guard, so a test upload correctly returned 507. The successful run set free-fraction zero only for bounded, disposable test storage with a 256 MiB quota. No production setting, threshold or assertion was changed.

Current evidence: `artifacts/local-evidence/recording-stats-mod/integration/verify-campaign-corrected.log`, `red-campaign-upgrade/`, and `green-campaign-corrected/`. The first old-build mod-only RED and earlier passes are retained separately. Browser traces and disposable databases contain test auth material and remain ignored. Fresh-context source and correction reviews passed. No primary schema changes, database reset, persistent-data reprocessing, cluster commands or running-stack changes were performed. The additive EF migration leaves historical mod unknown until the admin explicitly runs Replace.

## Earlier public-read checkpoint

Owned worktree: `hermes/recording-stats-player-reads`, based on `bc2f0a45f`. Only `api/RecordingStats/`, `tests/api/RecordingStats/` and these feature documents changed. Main checkout, user devstack, UI, Program.cs, ingestion policy, primary schema and deployment were not changed.

## Executed checks

The target remains .NET 10; the installed runtime is .NET 11.0.0, intentionally selected with `DOTNET_ROLL_FORWARD=Major`. Outputs are isolated under this worktree's local `.artifacts/public-reads` (generated results are not committed). Set `UNREAL` to the sibling Unreal checkout containing the retained recording.

```sh
DOTNET_ROLL_FORWARD=Major \
BFSTATS_RECORDING_STATS_SAMPLE="$UNREAL/unreal/Saved/Replays/replay_20261224-004143_bocage.ndjson" \
dotnet test tests/api/api.tests.csproj \
  --artifacts-path .artifacts/public-reads \
  --filter FullyQualifiedName~api.tests.RecordingStats \
  --no-restore --logger 'console;verbosity=minimal' \
  --logger 'trx;LogFileName=recording-stats-corrected.trx' \
  --results-directory .artifacts/public-reads/results
```

Corrected checkpoint result: **146 passed, 0 failed, 0 skipped**, including **78 public-read tests**. The public-read-only command was independently re-executed with `--filter FullyQualifiedName~RecordingStatsPublicReadTests --no-build --no-restore` and also returned **78 passed, 0 failed, 0 skipped**. This supersedes the initial f0ec52 checkpoint's 117/49 counts and incomplete validation/identity/work-bound assumptions. The local corrected TRX contains both real-file tests and production-query-plan output. Standard analyzers run with warnings-as-errors; the only build warnings are existing Six Labors Debug-build licensing warnings. No baseline full-repository run was measured here; parent owns final full verification/integration.

Tracer RED/GREEN slices were actually executed: absent public route (404→200), cross-round representative reduction (0→expected counts), pagination revision (empty→public digest plus stale rejection), paired accuracy (unavailable→correct complete-pair aggregation), conflicting import-wide identity (incorrect winner→safe fallback), candidate bound before round filtering (200→422), malformed legacy scalar safety (including overflow/500→unavailable), opaque names (whitespace/encoded slash failures→exact round-trip), row bounds including unattributed events (200→422), explicit self-target/same-name roles, and empty revision validation. Subsequent regression matrices cover ranking/ties/erasure, cross-account/hash-different overlap, final-tally conflicts/PID generations/early exits, privacy allowlists, cancellation, disabled/busy reads, and anonymous middleware behavior while private GET/POST routes still require authentication.

The HTTP tests start actual Kestrel on isolated loopback ephemeral ports, use the real MVC/auth middleware and `AddRecordingStats`, and use fresh real side-store SQLite files. Even an authenticated fallback policy does not close the explicitly anonymous reads. They do not start the full production Program.cs service graph; parent owns that integration check.

## Review corrections: actual RED/GREEN proof

* R1: the scalar-only/JSON-only actor, victim, weapon and timestamp mutations, historical flag, missing/invalid/self PIDs, capture fields, tally projection disagreements, and impossible named nullable-teamkill victim were first observed failing. They now produce unavailable/excluded evidence and round 404. Positive fixtures now explicitly construct valid recorder PIDs/victims; `Save` does not repair evidence. Bulk fixtures keep their JSON sequences/weapons consistent rather than bypassing validation.
* R2: missing second-participant tallies, two complete tallies, PID-generation reuse, and different-weapon participant scopes first returned invented name-level accuracy. All four regressions now keep combat counts but return null standalone counts/ratio, zero paired contributions and partial coverage at weapon/player/summary levels. Unambiguous single-participant control data still returns fired 10, hit 2 and ratio 0.2. A separate unambiguous round remains additive; ambiguous groups never enter its numerator/denominator.
* R3: dense 20,001-row exact-name queries first ignored each configured row/byte/VM/deadline limit (200), and discovery initially had receipt/JSON/group/order work ahead of the cap. They now return 422 for each real work limit. Candidate-overflow tests and exact production SQL plans verify separate bounded discovery before receipt validation. Oversized legacy private IDs first returned 200 and now return 422 without materializing the oversized ID. Two individually readable rounds exceed a shared cumulative row budget when combined. Native SDK tests execute long real recursive SQLite statements and observe **SQLITE_INTERRUPT (9)** for both VM and 1 ms deadline limits, translate to 422, dispose the progress hook, and successfully execute a fresh `SELECT 1` on that connection. There is no detached/background native query.

The installed Microsoft.Data.Sqlite exposes `Handle`; installed SQLitePCLRaw exposes `sqlite3_progress_handler`. The code uses that established provider API, with no new package or native P/Invoke. Its callback never throws across the native boundary and is unregistered before the nonpooled connection is disposed.

## Actual Bocage evidence (not fabricated counts)

`replay_20261224-004143_bocage.ndjson` was parsed/imported twice idempotently, associated by the existing matcher against an isolated **synthetic canonical round/server/roster fixture**, then read anonymously over HTTP. The primary fixture was `PRAGMA query_only=ON` during matching/import/reads. Association scaffolding is synthetic; all retained event/tally counts are from the unmodified real recording. No public replay was created.

* Recording: 697 retained normal kills.
* Exact `skandia`: 47 kills, 14 other-player deaths, KD 3.357142857142857, 1 teamkill, 0 teamkill deaths, **0 attributed captures**.
* 17 final tally evidence groups, 9 valid paired groups: paired fired 4271, paired hit 414, ratio 0.0969328026223367, `partial: true`.
* Combined standalone `fired`, `hit`, `destroyedVehicles` remain **null**, because evidence is incomplete; no incomplete halves were combined.
* Detail returned 62 sanitized events. Raw weapon keys and null unknown keys were retained.

## Actual production SQL plans

The tests run `EXPLAIN QUERY PLAN` against all five exact production query constants, not similar queries. The corrected streaming DISTINCT candidate discovery searches `IX_Observations_Player_Type_Weapon (PlayerName=?)` and `IX_Observations_Victim_Type (VictimName=?)`, with no receipt join, GROUP BY or ORDER BY ahead of the cap. A bounded distinct-set temporary B-tree is permitted; dense duplicate scans are bounded by the native VM/deadline budget. Separate import metadata lookup searches `sqlite_autoindex_Imports_1 (Id=?)`; bounded import-wide validation and selected-source events/tallies search `sqlite_autoindex_Observations_1 (ImportId=?)`. No new schema/index migration was needed.

## Integration boundaries

See `public-read-contract.md` for every response field, selection rule, route/query bound and error status. There are no outstanding focused-test failures. V1 intentionally does not union disjoint slices, authenticate client observations, provide lifetime totals, recover unknown legacy evidence, or publish private receipts/files/rosters/account identities. Revisions hash only the public projection; identical public replacements remain pageable. Erasure immediately removes/reselects evidence without materialized caches. Parent application/UI verification is recorded below.

## Parent integration verification

- Main source commits `91a79a520` and `31acfde32` are byte-identical to the reviewed worker's API/test inputs at `837d6c1a2`.
- Full API suite: **1,593 passed, zero failures/skips**, with the actual retained Bocage file enabled. Target net10 intentionally ran on installed net11 with major roll-forward.
- Two native-host Chromium application journeys passed in **7.0 seconds**, using actual Program.cs registration, real website/device auth, alias writes, private upload/idempotency/receipt readback, anonymous derived reads and token revocation. No route interception or fabricated API responses. Inputs stayed unchanged and owned servers stopped.
- The new application-pipeline assertion was first observed RED against the old assembly: expected public-read 200, received 404. It is GREEN against the candidate. The unmatched upload correctly contributes no public totals.
- `scripts/verify.sh` remains **failed**, not passed: its tool stage ran 1,457 tests, with five failures and 24 skips, before API/E2E. The owned missing `shared-profile-ui` catalog row was fixed; both catalog tests pass. Each of the other four failures was reproduced against unchanged baseline `bc2f0a45f`: armoury scrolling, proving-ground return-tab wiring, and two model-fallback expectations. Relevant browser/tool sources are unchanged by this feature. No unrelated assertions were weakened.
- Fresh-context correction review passed with no remaining findings. Private evidence/DTO boundaries, identity ambiguity and bounded SQLite VM/deadline cleanup were reviewed.

Local proof is under `artifacts/local-evidence/public-reads-integration/` in the owned verification checkout; browser traces/databases contain test authentication material and remain ignored/private. These results do not claim production deployment or a green full-repository entry point.
