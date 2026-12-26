# Private recording stats

A separate enrichment store for authenticated BF1942 client observations. It never updates
master player/round totals, creates a replay/feed entry, or uses kept-recording quota.

## Integration

In `api/Program.cs` (integration owner):

```csharp
using api.RecordingStats;
// Alongside the existing recordings/game-token registrations:
builder.Services.AddRecordingStats(builder.Configuration);
```

Controllers are discovered by the existing `MapControllers`. Existing game-token authentication,
`GameTokenAuthenticationHandler.StatsUploadPolicy` (`GameStatsUpload`, `stats:upload`), NodaTime
JSON serialization and the `RecordingsController.UploadLimit` rate-limit policy are reused.
Old game tokens without the new explicit automatic-upload consent cannot use this API.

Configure **a dedicated file**, never the master database:

```json
{
  "RecordingStats": {
    "Path": "private-recording-stats/observations.db"
  }
}
```

An empty path disables ingestion and private reads with 503. No deployment settings were added.
The feature initializes only its own SQLite schema; there are no primary-database migrations.

Optional explicit-public-upload hook, only after that upload commits and only with the user's
consent for private extraction:

```csharp
await recordingStats.ImportAsync(seekableNdjsonOrGzipStream, authenticatedUserId, ct);
```

The caller owns the stream. Never pass uploader identity from multipart metadata. Hook failures
must not undo an already committed public upload. No existing uploads are backfilled automatically.

Account deletion hook (invoke before deleting the primary account):

```csharp
await recordingStatsStore.DeleteUploaderAsync(userId, ct);
```

This transaction deletes that uploader's receipts and observations and adds a durable uploader
tombstone; previously authorized/in-flight uploads cannot repopulate the erased account (410).
The tombstone is created even when there were no imports. Other uploaders' evidence is not deleted. No cross-database FK or implicit account-ID claim from the client is used.

## Private HTTP contract

All routes require the game Bearer scheme and `GameStatsUpload` policy. Responses are `no-store`.

- `POST /stats/game/recording-stats`: `multipart/form-data`, **exactly one** `recording` part,
  raw NDJSON or gzip. No `meta`, uploader, thumbnail or server-log parts. Returns 200 with a receipt;
  a retry of identical decompressed bytes by the same account returns the same ID and
  `duplicate: true`. Account identity comes exclusively from the authenticated server principal.
- `GET /stats/game/recording-stats?take=20`: newest own receipts, take clamped to 1..50. Large
  `weaponKills` and `finalWeaponTallies` arrays are omitted as empty lists in this summary route.
- `GET /stats/game/recording-stats/{id}`: own full receipt, 404 for another account's ID.
- `GET /stats/game/recording-stats/{id}/observations?after=-1&take=200`: own observations,
  keyset pagination by `sequence`, take clamped to 1..500; use the final returned sequence for
  `after`. Empty page ends enumeration. Another account's ID returns 404.

A receipt contains `id`, `duplicate`, `importedAt` (NodaTime Instant), decompressed `contentHash`,
level/server/duration, `coverage`, `trust`, `roundMatch`, observation counts, observed weapon kills,
final weapon tallies and an explicit accuracy-timeline-unavailable explanation. No uploader account
IDs, tokens, addresses, chat, raw packets or full raw lines are returned or retained.

400 malformed/unsupported input; 401/403 unauthenticated/unconsented; 408 processing deadline;
410 account-erasure tombstone;
413 input/observation resource bound; 429 concurrent ingestion/storage busy or upload rate limit;
503 not configured; 507 storage/account/lifetime quota. Retry 429 with backoff; do not retry 4xx
format failures indefinitely.

## Evidence semantics

- Supported structured browser/bf42plus/Unreal NDJSON uses existing `RecordingInspector` validation,
  gzip integrity, decompression-ratio and format checks. Legacy `e:raw` packet payloads are not
  decoded here: absent structured evidence remains absent, not reconstructed.
- `score` kind 3 is an observed kill; kind 6 is a separate teamkill. Historical `ago` scores and
  scores after non-playing status are not weapon kills. Exact same-time kill repeats for the same
  player/victim generations and weapon become `duplicate-kill`, not extra kills.
- Player names remain byte-for-character strings: no trimming, decoding, case folding or alias
  joins. PIDs have generations across destroy/reuse/name changes. Names are attached at observation
  time, not retrospectively taken from the final roster.
- `ps` provides timestamped scoreboard counters, `tk` tickets, `f` shot observations, `hm` coalesced
  hit indicators, `hg` damage credits. `e:fire` trigger presses are not counted as shots. Missing
  weapon/victim attribution is never filled from a nearby event.
- `roundStats` fired/hit/destroyed chunks are retained **after** round-over, at their arrival time.
  Chunks contain up to ten templates. Equal duplicate template tallies are suppressed; conflicting
  counts are flagged and never summed. `destroyed` means destroyed vehicles, not player kills.
- Final weapon fired/hit counts yield `finalHitRatio` only when both are explicitly present,
  fired > 0, hit <= fired, round-end status was observed and no conflict exists. A missing hit
  tally is unknown, not zero. This is a derived final hit ratio, **not a measured accuracy
  timeline**; no retrospective scaling or invented intermediate percentages are produced.
- `end` means clean file closure, not a completed round. It is terminal: any later nonblank
  content is rejected, including malformed trailing records, kills, round-end status, tallies or
  another header. A second header anywhere is rejected. These are structural checks only and do
  not authenticate the client's claims. Round-end tallies legitimately arrive after `gameStatus`
  round-over but must still precede `end`. Coverage stays partial even when an explicit round end is seen. Files restarting after round-end or with multiple level events are
  quarantined from round matching and summary aggregation; their raw derived observations remain
  privately inspectable.
- Round matching reads the primary DB with `AsNoTracking` only. It requires one exact server,
  compatible level/mode/time and at least three exact-name roster overlaps with a 60% minimum
  smaller-roster overlap. Close alternatives remain `ambiguous`. Legacy local clocks use the
  existing quarter-hour zone-window conventions; inferred zone is returned only if unique.
  Optional header `startUtc` is treated as a client claim, not authenticated time. `_ClientID_0`
  session IDs are never round IDs. The bounded candidate scan fails closed at its limits.
- Every import is `client-unverified`, even if round-matched or uploaded by a server-looking
  recorder. SHA-256 deduplicates bytes, **not authenticity**. Neither same-account uploads nor
  independently authenticated accounts are promoted to verified/corroborated evidence.

## Resource and retention policy

Hard ceilings (options may lower them): 64 MiB upload plus 16 KiB multipart framing, 256 MiB raw,
8 MiB per line (existing inspector limit), 50,000 retained observations per import, 1,024 distinct
raw names, 256 PIDs, two-minute ingestion deadline, one process-wide active import, one commit.
Multipart file spooling is exclusive, random-named and delete-on-close; no raw replay is retained.

SQLite uses private cache, no connection pool, 2 MiB per-connection page cache, no mmap and a
2-second driver busy timeout; it does not inherit the master's connection interceptor. Default
journal behavior is retained. `max_page_count` bounds the dedicated database to 512 MiB by default;
rollback-journal/temporary-upload overhead must also fit the filesystem. `MaxDatabaseBytes` may
lower that bound (minimum 1 MiB). `MaxImportsPerAccount` defaults/caps at 1,000;
`MaxTotalObservations` defaults/caps at 1,000,000 lifetime retained rows. Quota rejections are atomic:
`SaveAsync` acquires SQLite's non-deferred write transaction before tombstone, duplicate, account
and global quota reads, and keeps checks plus all inserts in that transaction. The process-local
gate only bounds admission; it is not relied upon for cross-process quota correctness. All store
reads/writes translate bounded SQLite BUSY/LOCKED (primary codes 5/6) to retryable 429, including
schema opening, transaction admission, queries and commit. Read controllers preserve that response
rather than allowing a translated rejection to become 500. Transaction disposal rolls back any
receipt/observation writes if commit cannot obtain its lock.

Receipts/observations remain until account erasure; there is no automatic raw-file retention or
silent quota eviction. Deleted pages are reusable; no request runs VACUUM/ANALYZE. Quotas are keyed
by account, not token, so token rotation/re-sign-in does not evade them. A raw player name in another
uploader's retained observation is not an account-ownership assertion.

## Verification

```sh
DOTNET_ROLL_FORWARD=Major dotnet test tests/api/api.tests.csproj \
  --filter FullyQualifiedName~api.tests.RecordingStats \
  --artifacts-path "$TMPDIR/recording-stats-build"
```

The roll-forward is only needed on a host with .NET 11 but no .NET 10 runtime. Tests were developed
RED→GREEN for parsing, identity generations, tally conflicts/final ratios, duplicates, quarantine,
private durable storage, account/lifetime quotas, deletion, round matching and multipart integration.

Run the environment-gated actual-local-file ingestion check (otherwise explicitly skipped):

```sh
BFSTATS_RECORDING_STATS_SAMPLE="$REPLAY_FILE" \
BFSTATS_RECORDING_STATS_RECEIPT="$TMPDIR/recording-stats-receipt.json" \
DOTNET_ROLL_FORWARD=Major dotnet test tests/api/api.tests.csproj \
  --filter FullyQualifiedName~RecordingStatsLocalSampleTests \
  --artifacts-path "$TMPDIR/recording-stats-build" --logger 'console;verbosity=detailed'
```

This reads only the named local sample, creates a throwaway separate SQLite DB and isolated test
primary DB, imports twice, checks idempotency/no public rows, and writes a receipt. No production
DB, production file store, network service or deployment is involved. Actual run receipts are in
`receipts/`; DBs were removed after verification. Main integration owner runs repository-wide checks.

Verified locally: the recordings + enrichment test selection returned **367 passed, 1 environment-
gated skip**. The actual-file test was then enabled explicitly and passed separately for both
samples below (each imported twice with the same receipt ID):

| Sample | Observed kills | Ticket rows | Final tally entries | Final weapon groups | Explicit final hit ratios |
|---|---:|---:|---:|---:|---:|
| `replay_20261224-004143_bocage.ndjson` | 697 | 964 | 485 | 309 | 161 |
| `replay_20260915-210619.ndjson` | 0 | 0 | 0 | 0 | 0 |

The Bocage file's 93 source tally chunks comprise 37 fired, 33 hit and 23 destroyed chunks;
PID 0 has 11 fired templates, including templates split across chunks. Its isolated DB was
11,395,072 bytes. The legacy file had only three structured retained observations and no
structured level evidence; it correctly remained `missing-evidence` rather than inventing stats.
No live primary data was used; Bocage consequently remained unmatched against the empty local
master test fixture. Positive and ambiguous matching are separately exercised against seeded
local master rounds.

Existing recordings tests discover fixture paths by walking upward from their assembly directory.
For that combined selection, use ordinary in-repository build output under the shared dotnet
lock, not an artifacts path outside the repository; outside-repository artifacts falsely fail
those existing fixture lookups. Only the preexisting SixLabors Debug-license warnings remained.

Fresh-review regressions: **34 focused tests passed with the actual Bocage sample enabled**.
Terminal-content/header rejection was observed RED (seven accepted-invalid-input failures) before
fixing the parser. Legitimate extra fixture events now precede `end`. Independent assembly-load
contexts load the real API twice, proving distinct static gates; an external RESERVED lock
reproduced both account/global quota races (two successful imports). After moving the non-deferred
transaction ahead of the reads, each case admits exactly one import and returns 507 for the other.
External EXCLUSIVE-lock tests initially leaked SQLite exceptions, then returned bounded 429 for
save, account erasure, all three store reads and all three read-controller actions. A retained
external SHARED reader also forces a busy COMMIT: the test observes the rollback journal proving
writes occurred, then verifies neither the failed receipt nor its observations survived rollback.

Integrated verification in a clean worktree passed 1,512 API tests (the environment-gated local
sample check skipped in that run), 131 selected tool tests (three asset-fixture skips), and both
Chromium consent/private-profile pipeline journeys. The pipeline used the real application DI,
device-code approval, scoped game authentication, exact alias creation, private upload, receipt
readback, duplicate import and revocation. Both real recording samples were exercised separately;
the actual Bocage acceptance check also passed after the parser corrections. Logs and local
receipts are retained under ignored `artifacts/local-evidence/player-profile-api/`.
The clean fixture included the existing untracked `features/infantry-extraction/README.md` because
the pre-existing tracked feature index references it. The shared checkout's unrelated missing
radio assets were not treated as feature regressions. Tests targeted net10.0 while executing on
the installed .NET 11 runtime with explicit `DOTNET_ROLL_FORWARD=Major`.
