# Manual stored-recording stats backfill

## Integration contract (frozen route and JSON field names)

The feature owns `api/RecordingStats/RecordingStatsBackfillController.cs`; do not add duplicate actions to AdminJobsController. Existing `AddRecordingStats(configuration)` registers the singleton hosted worker and its manual API; it resolves normal scoped imports/primary contexts only for an explicit run. No new Program.cs registration is needed.

- `POST /stats/admin/jobs/recording-stats-backfill?afterId=0`: optional JSON body `{ "replace": false }` (omitted defaults false); returns **202** with the status snapshot, **409** if queued/running, **503** if disabled/stopping, **400** for a negative cursor. `replace:true` rebuilds only each eligible source's original uploader+content-hash import atomically after successful validation; it is NOT a database wipe. Unrelated native/private imports remain intact. A failed replacement preserves the old receipt/observations.
- `GET /stats/admin/jobs/recording-stats-backfill`: **200** status snapshot, including idle before any launch.
- `DELETE /stats/admin/jobs/recording-stats-backfill`: requests cancellation; **202** snapshot (idempotent).
- All actions use the existing website `[Authorize(Policy = "Admin")]`, `Cache-Control: no-store`. No public or game-token authorization changes.
- Status camelCase fields: `replace` (bool), `replaced` (count), `ignoredTooLate` (count), `message` (fixed safe state/reason code), `discovered` (alias of scanned), `processed` (terminal outcomes, including replaced and ignoredTooLate), `runId` (nullable string), `state` (`idle`, `queued`, `running`, `completed`, `limited`, `cancelled`, `failed`), `startedAt`/`finishedAt` (nullable Instant), `afterId`, `lastRecordingId`, `upperBoundId`, `scanned`, `imported`, `alreadyPresent`, `missing`, `rejected`, `unmatched`, `ineligible`, `changed`, `busyRetries`, `busySkipped`, `stopReason` (nullable fixed safe code), `hasMore` (bool).
- `unmatched` is a subset of successful imports/duplicates whose receipt lacks an inferred canonical round, not an additional outcome bucket. `scanned` counts primary metadata rows visited; each has exactly one terminal outcome except the current cancelled/fatal row.
- Poll while queued/running. For a limited run, continue with `?afterId=<lastRecordingId>`. Rerunning from zero uses existing per-owner content-hash deduplication. Status is process-local, reset on restart; receipts are durable.

## Mutation cutoff

The [fourteen-day write cutoff](README.md#fourteen-day-input-mutation-window) also applies to
manual imports and `replace:true`. Too-late evidence is a successful expected ignore, counted as
`ignoredTooLate`, never `replaced`, rejected or retried. The original observations and all
metric-affecting receipt values remain unchanged. Normal reruns still fast-skip existing hashes;
first historical sources may establish a previously empty canonical identity once, then seal it.
Queued job admission is not per-file stats admission; files reach the transactional cutoff when
actually processed. There is no accepted stats-evidence queue to discard, no automatic purge, no
new scheduler, and original replay publication/downloads remain independent. Replacement does not
move an established unmatched source into a public canonical round or reopen a closed identity.

## Recording mod re-extraction

The additive `AddRecordingMod` EF migration preserves populated imports/observations/tombstones and leaves pre-change mod unknown (`null`); it does not infer or relabel historical data. A normal rerun still fast-skips those sources, without opening files. An explicitly confirmed admin body `{ "replace": true }` (worker `Replace=true`) rereads the original eligible files and fills canonical `serverInfo.mod` into receipt, import and observations together, preserving import IDs. Missing/invalid original metadata remains null. Conflicting valid mod values reject the source and preserve its previous evidence. Replacement failure rolls back mod as well as receipt/observation changes; unrelated rows and uploader tombstones remain intact. This is client-unverified recording provenance, never current-server GameId or official historical round metadata. See [public mod semantics](public-read-contract.md#recording-mod-dimension).

## Eligible scope

Only retained primary-metadata BF1942 rows with `Visibility == Public`, `FileMissing == false`, a valid slug, and an existing active, non-tombstoned original uploader are imported. Unlisted historic shares have no assumed stats consent and are excluded. No directory enumeration, private historic expansion, primary writes, canonical identity override, recurring timer or startup sweep. Files and replay metadata remain unchanged.

## Execution and safety

Persistence is owned by `RecordingStatsDbContext` and its separate [EF migrations](EFCORE.md).
Backfill/replacement reprocesses recording content; it is not schema migration or a database reset.
Experimental pre-EF files are rejected and require the explicitly approved offline side-file reset;
no backfill job changes primary schema, adopts migration history or deletes a database.

- The worker captures the primary maximum recording ID when the run starts, then reads projected metadata in **64-row keyset pages** using `Id > cursor && Id <= upperBound`. Arrivals after that high-water mark wait for the next manual run. It never loads a filesystem listing or an unbounded receipt list.
- Default limits: **10,000 scanned metadata rows**, **30 minutes per run**, **2 minutes per source**, **250 ms yield between sources**, **3 busy retries** with 1/2/3-second delays. A limited run exposes the last completed cursor; continue using `afterId`. Busy-skipped sources need a later rerun from zero. The feature is not included in any recurring schedule or the existing run-all endpoint.
- Server-only `RecordingStats:Backfill` settings: `MaxRecordings` (1–50,000), `DelayMilliseconds` (10–10,000), `MaxBusyRetries` (0–5), `RetryMilliseconds` (25–10,000; multiplied by attempt number), `FileTimeoutMilliseconds` (100–120,000), `RunTimeoutMilliseconds` (100–1,800,000). All are clamped; clients cannot alter budgets.
- Normal mode first checks current public metadata and active original uploader, then looks up the actual owner+hash receipt (with tombstone denial). An existing source is counted `alreadyPresent` **without opening/parsing its recording file**. This intentionally does not audit already-imported source bytes; use replace for re-extraction/integrity checking. It does not manufacture a duplicate count from an unchanged ID.
- New imports and replacements validate the slug and plain-file status, copy only that one source into a bounded delete-on-close snapshot beside the side database, then reuse the existing import gate/parser/matcher/store. Compressed bytes are capped by the existing upload limit and decoded bytes/events by existing parser limits. `ImportStoredAsync` checks the parsed content hash against the metadata before persistence. Native uploads retain the same shared nonwaiting import gate; the worker yields and retries rather than holding that gate across sources.
- Public metadata, unchanged slug/hash/owner/update timestamp, and active non-tombstoned original account are revalidated immediately before import and again **after parsing/matching, before saving**, including on busy retries. The databases are separate: no cross-database transaction can make arbitrary visibility changes atomic with side-store commits. Account erasure is stronger: its durable side-store tombstone is checked inside the same non-deferred SQLite writer transaction as imports/replacements, so an erasure racing after primary validation cannot resurrect that owner.
- Replacement targets only the validated original owner+content hash. While the identity is open, it preserves import ID and established round association, recomputes retention/observations, subtracts prior rows for quota admission, and commits receipt update + observation rebuild atomically. Parse/hash/owner/quota/cancellation or SQL failures leave prior data intact. It does not wipe unrelated native-only imports, private uploads, or other accounts. Changed public projections invalidate event pagination with the existing **409** revision behavior; identical public projections keep their existing revision.
- A missing/invalid source is skipped, with bounded aggregate outcome counters only. No recording paths, raw JSON, names, receipts, or exception internals appear in job status. Disabled/unavailable storage and exhausted quotas stop the run with safe fixed codes. Cancellation and host shutdown are joined through the hosted service; no fire-and-forget tasks survive it. Startup only starts an idle waiter.

## Verification

Strict RED → GREEN was exercised for missing hosted registration, missing manual admission, fast owner/hash skip, source replacement, run limits/cursor continuation, HTTP middleware route/auth behavior, post-parse account/visibility races, and real SQLite busy retries. New tests use real SQLite primary fixtures, a real file-backed side store, real source files, and real Kestrel HTTP middleware (a synthetic website authentication handler only). SQL rollback coverage forces a real trigger failure after old rows were deleted inside replacement; the old receipt and observations survive.

Focused verification command (runtime 10 is absent locally, so this executes using the installed .NET 11 runtime):

```sh
DOTNET_ROLL_FORWARD=Major dotnet test tests/api/api.tests.csproj \
  --artifacts-path "$TMPDIR/recording-backfill-artifacts" \
  --filter 'FullyQualifiedName~api.tests.RecordingStats' --nologo -v m
```

Focused result on frozen backend source: **168 passed, 0 failed, 2 skipped** (170 total). The two existing opt-in local-recording sample tests skipped because their sample environment variable was not set; they are not claimed as executed. All 24 new backfill/replacement/HTTP/projection tests passed. `git diff --check` passed. Build output has the pre-existing Six Labors Debug license warning.

## Parent integration proof

- Full API suite on the isolated frozen checkout: **1,617 passed, zero failed or skipped**, including the actual Bocage sample tests with `BFSTATS_RECORDING_STATS_SAMPLE` set.
- Native-host Chromium: **15 UI regressions passed** (job endpoints mocked, real seeded login). Covers polling, replacement confirmation, continuation, timeout including stalled authentication, and stale/unmounted callbacks.
- Real application pipeline without request interception: **3 journeys passed** for consent, ordinary private ingestion, and public-upload → admin backfill → normal rerun → confirmed replace. The backfill test binds completion to the POST's run ID, not a previous completed run.
- A separate genuine-recording browser proof used retained Bocage, Midway and partial Kursk NDJSON files. First run imported **3**, next run skipped **3**, replacement rebuilt **3** with stable receipt IDs. SQL readback found **1,114 kills, 26 teamkills, zero captures and 535 weapon-total rows** from those three sources. The additional one-kill private fixture stayed intact; original replay download hashes were unchanged.
- These real sources remained **unmatched** in the disposable primary history. That is expected, not fabricated canonical association: extracted observations exist, while public canonical-round totals exclude them.
- The persistent local stack was restarted and its admin status/start/readback, public feed and observations endpoint verified. Its stored public library is empty, so its completed manual run correctly scanned **0**. Existing separately uploaded private observations were retained. Production files/databases were not accessed or backfilled.
- Disposable public-upload proofs kept the absolute 8 GiB disk reserve and used a 128 MiB library ceiling with the fractional disk reserve disabled for that isolated test process only. Production defaults were unchanged.

- `./scripts/verify.sh --skip-e2e` was exercised after the official worktree bootstrap: **1,458 tool tests, 3 failures, 24 skips**, stopping before the API stage. The remaining unchanged baseline failures are the proving-range return-tab assertion and two replay model-fallback expectations; relevant tests and production viewer inputs are identical to the base revision. An initial missing local `three` package was corrected by bootstrap and its exact test passed; an initial armoury scroll timing failure did not recur. These failures were not hidden or fixed by weakening unrelated assertions. The full API and real browser results above were run independently.

Ignored evidence is under `artifacts/local-evidence/backfill-integration/` in the owned verification checkout and `artifacts/local-evidence/recording-stats-backfill/` in the main checkout. Auth traces stay private. API execution intentionally used .NET 11 major roll-forward for the net10 target. The repository-wide verification entry point's unrelated tool failures are recorded separately; scoped/API/browser passes do not relabel it green.