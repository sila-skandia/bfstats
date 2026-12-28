# Recording stats EF Core persistence

## Scope and reset decision

`RecordingStatsDbContext` exclusively owns the private observations side file. Its only entities are `RecordingStatsImport`, `RecordingStatsObservation`, `RecordingStatsDeletedUploader` and `RecordingStatsRound` (compact closure markers). The primary `PlayerTrackerDbContext`, primary migrations, replay files and authentication are unchanged. The additive cutoff fields on private receipts are documented in [the HTTP/write-window contract](README.md#fourteen-day-input-mutation-window).

This feature is new and the owner explicitly chose **fresh EF data**, not migration/adoption of the experimental manual schema. There is no `user_version` migration runner, history seeding, legacy bridge, automatic deletion or reimport on startup. A pre-EF file fails clearly before tuning/DDL; an operator must stop its writers and remove **only the explicitly approved side file and its SQLite sidecars** to start fresh. Never delete a directory, a primary file, or a replay file. The application never calls `EnsureDeleted` or `EnsureCreated`.

## Standard EF workflow

The project and global `dotnet-ef` tool use **10.0.11**. Install a matching tool if needed; ensure its directory is on PATH. On a host with only .NET 11, export `DOTNET_ROLL_FORWARD=Major` (the target remains net10.0); an apphost may also need `DOTNET_ROOT` pointing to the inspected SDK installation.

From the repository root:

```sh
# Safe context-specific discovery: uses the design-time factory, not Program.
dotnet ef dbcontext info --project api --context RecordingStatsDbContext

dotnet ef migrations add DescribeRecordingStatsChange --project api \
  --context RecordingStatsDbContext --output-dir RecordingStats/Migrations

dotnet ef migrations has-pending-model-changes --project api \
  --context RecordingStatsDbContext

dotnet ef migrations list --project api --context RecordingStatsDbContext --no-connect

# Supply an explicitly selected, dedicated file; the factory defaults to :memory:.
dotnet ef database update --project api --context RecordingStatsDbContext \
  --connection "Data Source=$RECORDING_STATS_DB;Pooling=False;Default Timeout=2"
```

Always specify `--context` in this multi-context project. Primary changes instead use `--context PlayerTrackerDbContext` and the existing primary migration directory; never scaffold them under RecordingStats. Broad `dbcontext list` discovers both contexts but EF may evaluate the main host to discover the primary context; prefer the explicit side-context `info` command above when avoiding application startup/configuration access.

`RecordingStatsDesignTimeFactory` supplies only an in-memory SQLite connection. It reads no configuration, user secrets or live database and never starts Program. A real file is opened only when an operator explicitly supplies `database update --connection`. The context's connection interceptor remains active for that override.

## Ownership and safety

- The actual generated initial migration is `20261227043811_InitialRecordingStats`, with its generated designer and `RecordingStatsDbContextModelSnapshot` under `api/RecordingStats/Migrations`. `__EFMigrationsHistory` is the sole migration ledger. Runtime initialization uses `Database.MigrateAsync`; future changes are normal EF migrations.
- The target guard rejects the primary `DB_PATH`, any `playertracker.db` filename, primary/foreign tables and unknown/foreign EF history. It reads bounded `sqlite_master`/history metadata only, not primary rows. Rejection precedes page-quota/cache PRAGMAs and migration DDL; it also protects direct EF CLI connection overrides. Experimental manual files are refused, not adopted or silently rebuilt.
- EF's SQLite provider migration lock serializes initial and future migrations across processes. Once no migration is pending, reads do not invoke Migrate or take its writer lock. Automatic HTTP initialization has a two-second cancellation budget because EF's logical migration-lock polling is otherwise longer than SQLite's native busy timeout; exceeding it returns 429, while caller cancellation propagates. Future expensive migrations should be applied explicitly with the standard CLI before serving traffic. No per-request schema repair or custom migration loop exists.
- Ordinary CRUD uses LINQ, tracked entities, `SaveChangesAsync` and `ExecuteUpdate/DeleteAsync`. Admission checks, replacement, erasure and tombstones remain in a single non-deferred SQLite transaction attached to the context. Observation tracking is cleared in 256-row batches without committing partial imports. Busy/locked maps to 429; SQLite FULL maps to 507, including SaveChanges provider exceptions.
- Indexed public reads, their native SQLite progress budget, coherent deferred read snapshot and the bounded receipt-summary JSON projection remain SQL on context-owned connections/transactions. They are not replaced with unbounded LINQ materialization. Raw names, receipts, observation JSON, IDs, sequence, timestamps, collations and index predicates retain their wire semantics.
- Account erasure deletes observations/imports before inserting the tombstone, reusing freed pages inside the same transaction. Tombstone failure rolls deletion back; successful erasure cannot be resurrected by an already-authorized upload. There is no cross-database FK or primary mutation.
- Generated `Down` is a destructive operator rollback of this new side schema; application downgrade never invokes it automatically. `database update 0` removes private side data and tombstones and must not be used against retained data. No production reset/deployment is part of this change.

## Retained-data mod upgrade

`20261227060905_AddRecordingMod` was generated with **dotnet-ef 10.0.11**, using the existing safe side-context design-time factory. Its Up contains only two nullable BINARY TEXT additions, `Imports.Mod` and `Observations.Mod` (max length 64); the generated designer and snapshot accompany it. The original initial migration is unchanged. Existing IDs, alternate/composite keys, observation/raw receipt JSON and tombstones are retained; pre-change rows stay null/unknown. No table reset/recreation, data relabelling, manual migration SQL or additional version runner is introduced. Only explicit admin replacement reprocesses originals; see [backfill](backfill.md#recording-mod-re-extraction).

No mod filter is added. The public reader still discovers exact players through existing player/victim indexes and reduces one entire canonical-round source in memory; adding `(PlayerName,Mod,Type,Weapon)` would not serve a new SQL predicate here, so no redundant index is added. Existing real `EXPLAIN QUERY PLAN` tests continue to exercise the production discovery and import-key validation/reduction queries.

For isolated CLI scaffolding/checks after `dotnet build api/api.csproj --artifacts-path "$PWD/artifacts/recording-stats-mod"`, use the same `UseArtifactsOutput=true ArtifactsPath="$PWD/artifacts/recording-stats-mod"` environment with `--no-build`. On this host the tool apphost also needs `DOTNET_ROOT=/opt/homebrew/Cellar/dotnet/11.0.100/libexec` and `DOTNET_ROLL_FORWARD=Major`; only .NET 11 is installed, the application still targets net10.0. `dbcontext info --context RecordingStatsDbContext` reported the factory's `:memory:` target without starting Program. Generated-model CLI check reported no changes since the last migration.

## Retained-data mutation-window upgrade

`20261228124305_AddRecordingStatsMutationWindow` was generated by **dotnet-ef 10.0.11**
from the real side-context model/factory, with its generated designer and snapshot. Up adds
nullable `Imports.RecordedRoundId` plus its lookup index, and creates `RecordedRounds` with
server-assigned logical ID, nullable uniquely indexed BINARY `MasterRoundId`, NodaTime
`AnchorUtc`/`MutationDeadline` mapped with `InstantPattern.ExtendedIso`, explicit anchor provenance
and an irreversible closure flag. There is no primary migration, table rebuild/reset, data purge,
hand-maintained schema runner or startup reprocessing. Receipt JSON retains source matching context;
old JSON/observations are not rewritten to guess missing mode or UTC values.

Normal store transactions lazily recognize existing matched EF imports (including zero-event
receipts) before historical-first admission, and can backfill their logical link without rewriting
receipt/evidence bytes. Erasure similarly preserves otherwise-unadopted canonical closure identity
before removing its last source, using freed pages for the marker and uploader tombstone together.
Closure has no FK that could prevent erasure. Only a primary association shares identity across
files; unmatched sources remain source-local. See [window/fallback semantics](README.md#fourteen-day-input-mutation-window).

## Verification

Real-provider tests cover fresh migration/history, no pending model changes, only the four allowed side entities, no FKs, idempotent reruns, concurrent initial migrations, and a test-only nontrivial future migration (add column, populate existing data, create index). An injected backfill trigger failure rolls back DDL/data/history, releases EF's migration lock and succeeds on retry. Existing quota, duplicate/replacement, tombstone, independent assembly/process admission, blocked-COMMIT, busy-response and indexed/public-budget tests remain exercised. Legacy upgrade tests were removed because the explicitly approved fresh-data decision superseded that behavior; fresh FULL/erasure and tombstone-rollback coverage replaces their applicable safety requirements.

CLI verification separately exercised fresh creation, repeat update, three simultaneous independent EF processes and refusal of a misnamed primary fixture and an explicit `DB_PATH` target, with fixture bytes unchanged. Only disposable artifacts were used. The CLI's SQLite database creator selected WAL on a fresh file; runtime-first initialization retains SQLite's DELETE default. No application code switches journal mode, and page/journal filesystem headroom is still required.

Initial focused verification passed **182 tests with zero failures/skips**, including both actual Bocage sample tests, account-deletion integration and retained backfill/public/quota/lock coverage. Final review added **12 externally reopened-connection regressions**: retargeting a validated connection or replacing the file at the same path cannot carry schema approval across open lifetimes. Synthetic refused targets remain byte-identical.

Final integrated verification passed `./scripts/verify.sh --skip-e2e`: **1,640 API tests, zero failures/skips**, plus **131 selected tool tests with three fixture-dependent skips**. Three separate real Chromium/application journeys passed consent, private upload/readback and admin backfill import/skip/replace using retained Bocage, Midway and partial Kursk recordings. Disposable test stores were fresh EF databases; no production data was used. The net10.0 target ran on installed .NET 11 with `DOTNET_ROLL_FORWARD=Major`. Generated-model check returned **“No changes have been made to the model since the last migration.”** Build warnings were existing Six Labors Debug-license notices. Ignored integration evidence is under `artifacts/local-evidence/recording-stats-efcore/`; focused/provider/CLI artifacts are under `artifacts/recording-stats-ef/` and `artifacts/target-guard/`.

The approved local reset removed only `.local/recording-stats/observations.db` after its writers stopped. The main `api/playertracker.db` and any sidecars had identical fingerprints immediately before/after that deletion; original recordings were not removed. The restarted local API created the EF migration history and an empty side store, verified over HTTP and read-only SQL. API and UI returned 200. No production file reset, Kubernetes command or deployment-manifest change was performed.
