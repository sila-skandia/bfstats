# Private recording stats

A separate enrichment store for authenticated BF1942 client observations. It never updates
master player/round totals, creates a replay/feed entry, or uses kept-recording quota.

## Local development stack

From the repository root, with the existing local auth configuration and UI dependencies installed:

```sh
DOTNET_ROLL_FORWARD=Major \
GameSignIn__VerificationUri=http://localhost:5173/link ./scripts/dev.sh
```

The API runs at `http://localhost:9222/stats`, the UI at `http://localhost:5173/`, and
local device approval at `http://localhost:5173/link`. `DOTNET_ROLL_FORWARD=Major` is
needed only when the net10.0 app runs on a newer installed runtime without .NET 10.
Check readiness from another terminal:

```sh
curl -fsS http://localhost:9222/health
curl -fsS -o /dev/null http://localhost:5173/
docker compose -f docker-compose.dev.yml ps --services --status running
```

Only `scripts/dev.sh` defaults `RecordingStats__Path` to the absolute path of
`.local/recording-stats/observations.db` in this checkout. It creates the directory,
not the database; the store initializes on first use. The directory and SQLite sidecars
are gitignored and survive Ctrl+C/restarts. No shared/production configuration or
user secrets are changed.
An explicitly set `RecordingStats__Path` is passed unchanged (relative paths resolve
from `api/`); an explicitly empty value disables ingestion. Overrides must identify a
separate local observations file, never `api/playertracker.db` or any primary DB.

Configure the Unreal client to use this local API and complete the
[local game device-code flow](../game-sign-in/README.md) with current private-upload
consent (`stats:upload`). Use an actual local NDJSON/gzip recording and the private
`POST /stats/game/recording-stats` contract below (one `recording` multipart part).
Do not use `/stats/game/recordings`, which publishes a replay. Read the returned ID
through `GET /stats/game/recording-stats/{id}` with the same local game token; repeat
the upload to check `duplicate: true` and the same ID. Unauthenticated 401 is expected,
not evidence that ingestion is configured; a consented upload/readback is the real check.
A recording may correctly have no matched round or no captures/final tallies if source
evidence or local primary history is absent. Keep tokens and raw recordings out of git/logs.

After a successful import, inspect only the dedicated side-store, read-only:

```sh
sqlite3 -readonly .local/recording-stats/observations.db \
  'SELECT Type, COUNT(*) FROM Observations GROUP BY Type ORDER BY Type;'
```

Use your override path instead when set. The Compose SQLite browser is opt-in and
reads a standalone, read-only snapshot of the primary DB, never the live WAL files
or these private observations. See the root README for snapshot export and refresh.
No additional HTTP browser or exposed port is needed for the side-store.
Ctrl+C stops only the launcher's API/UI trees and Compose services it
started, preserving already-running shared Redis and other dependencies. The launcher
exports the host UID/GID for FileBrowser's bind mount (explicit environment overrides
are retained), so macOS does not fall back to Linux UID/GID 1000. Do not chown the host
asset directory to work around a container identity mismatch. When invoking Compose
directly, supply the host identity as in the root README.

Seq health uses the image's installed `curl` against `/health` (`/api/health` is not
its health endpoint). The SQLite browser probes `127.0.0.1`, avoiding `localhost`
resolving to IPv6 while Flask listens only on IPv4. Allow startup time: the SQLite
browser installs its packages on every recreation, then health updates every 30 seconds.

Neo4j is not required for private recording-stat/profile ingestion. On the local
linux-amd64/QEMU setup, Neo4j 5 Community's Java 21 JIT has crashed with SIGSEGV in
`Unsafe.getIntUnaligned`. That optional graph failure is separate from API/UI/private
upload readiness; no JVM workarounds or Docker-context changes are applied here.

The launcher/config regression tests use fake executables in disposable directories,
without starting Docker services, the API or UI:

```sh
python3 -m unittest discover -s tools/bf1942-models/tests -p test_dev_stack.py -v
bash -n scripts/dev.sh
shellcheck scripts/dev.sh
docker compose -f docker-compose.dev.yml config --quiet
```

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
The dedicated `RecordingStatsDbContext` initializes only its own SQLite schema with EF Core migrations; there are no primary-database changes. See [EF ownership, target protection and CLI workflow](EFCORE.md).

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

## Manual recording-library backfill

Admin → Cron → **Recording stats backfill** processes existing public BF1942
recordings in the server's configured library. Normal runs skip owner/content-hash
imports already present. **Replace existing** requires confirmation and atomically
rebuilds each eligible recording's derived data; failed rebuilds retain the previous
stats, and unrelated native/private imports remain unchanged. Replay files are never
modified. Progress, outcomes and bounded-run continuation are shown in the admin row.
There is no automatic schedule or startup sweep.

The admin-only route is `POST /stats/admin/jobs/recording-stats-backfill`, with optional
`{"replace":true}`. GET returns status and DELETE cancels the current run. See
[scope, limits and replacement safety](backfill.md). This job runs where the existing
recording library and dedicated observations database are mounted; a local empty
library cannot backfill the production library.

## Public recording-derived reads

The new anonymous prefix is `/stats/recording-stats`, separate from authenticated
collection and owner receipts under `/stats/game/recording-stats`:

- `GET /stats/recording-stats/players/{playerName}`: observed totals across qualifying
  canonical rounds, with weapon breakdown and explicit coverage.
- `GET /stats/recording-stats/rounds/{roundId}/players/{playerName}`: the player's
  observed round metrics and sanitized, revision-bound event pagination.

Both read only this side database, preserve exact raw player names, and return
`no-store`. One representative recording supplies all metrics for each player/round;
overlapping uploads are not summed. Unmatched/quarantined evidence is excluded.
Accuracy uses only unambiguous explicit final tallies; unknown or ambiguous counts
stay unavailable. Master-server totals and public replay sharing are unchanged.
Recording files, uploader/account identity, private receipts and raw evidence JSON
are not exposed. See [the exact contract](public-read-contract.md) and
[verification](public-read-verification.md).

## Evidence semantics (new-import retention version 2)

- New imports retain **only `kill`, `teamkill`, `capture`, and `weapon-totals`** observations.
  A kill contains actor and a distinct valid victim; teamkills also retain actor/weapon when the
  victim is missing or unavailable, with null victim PID/name. Explicit self-targets are excluded
  for both types, and type-3 scores without a valid distinct victim are not kills. Exact-repeat
  deduplication supports null teamkill victims. Deaths to other players are queried through known
  `VictimName`; there is no duplicate `death` row. Suicides, generic score changes, historical
  `ago` events and scores while non-playing are excluded. Exact repeated kill/teamkill events
  are suppressed rather than stored as extra kills.
- `score` kind 3 is a kill; kind 6 is a teamkill; kind 0 while playing and nonhistorical is an
  explicitly attributed capture. Capture rows retain only their actor, timestamp and kind-0
  provenance: **victim PID/name and weapon are null**, even if the callback contains last-kill
  values. Control-point ownership, proximity and team state never identify a capturer.
- No movement, transforms, replay state, chat, raw packets, shot/hit/damage indicators, tickets,
  scoreboard snapshots, generic score events, identity rows or game-status rows are persisted
  for new imports. Roster/lifecycle/status are transient inputs for name generations, matching,
  coverage and tally finality. The original recording is not modified or uploaded publicly.
- Player names, weapon names, round IDs and canonical server IDs are opaque exact strings:
  no trimming, case folding, decoding or alias joins. Actor/victim names are attached at event
  time; unavailable values remain null. PID reuse/name changes separate generations.
- Explicit `roundStats` fired/hit/destroyed chunks are consolidated into **one `weapon-totals`
  observation per PID generation/raw weapon/round segment**, not a row per packet, shot or stat.
  Equal duplicate counts are not summed. Different template IDs for the same raw weapon are
  recorded in `TemplateIds`; contradictory counts set `Conflicting` and retain the first count
  plus the first contrary count per stat, rather than choosing or summing a supposedly final
  answer. Missing counts remain null, not zero. `destroyed` means vehicles, not deaths.
- Totals detail includes `Fired`, `Hit`, `DestroyedVehicles`, `Conflicting`, `ConflictingCounts`,
  `TemplateId` (first/compatibility ID), `TemplateIds`, `Scope`, `Provenance=client-roundStats`,
  `RoundSegment`, and nullable `FinalHitRatio`. `TimeSeconds` is the last tally arrival time, not an invented round-end
  timestamp. Totals are appended after combat events, so use the time index for timeline order,
  not sequence order. `FinalWeaponTallies` remains available in full receipts, one entry per
  weapon group. A `finalHitRatio` requires explicit round-end confirmation for every present
  count, no conflict, fired > 0 and 0 <= hit <= fired. It is not an accuracy timeline.
- `end` closes a file, not a round. Later nonblank content and repeated headers are rejected.
  Coverage stays partial even with explicit round-over. Multi-round/restarted files are
  quarantined from canonical round association and receipt weapon summaries; totals stay in
  separate segments with `Scope=quarantined-multi-round`, never summed across rounds.
- Server identity lookup runs inside the authenticated upload/service path, before the side-store
  save, using only read-only primary `Servers`/`Rounds`/`PlayerSessions` queries. It never makes
  an HTTP request to itself, writes primary data, or accepts a claimed GUID from the recording
  or multipart metadata. A unique exact **bf1942** server name resolves even without time,
  map, sufficient roster or a matching round. `roundMatch.serverGuid` and `serverResolution`
  are independent of round association: `exact-server-name`, `matched-round`,
  `missing-server-name`, `server-not-found`, or `ambiguous-server-name`.
  Two distinct nonempty raw `serverName` values anywhere in the recording quarantine its entire
  server/round association: `status=quarantined-server-name-conflict`,
  `serverResolution=conflicting-server-names`, GUID and round ID null on receipt and all rows.
  Comparison is ordinal (case/whitespace preserved); empty names and exact repeats do not create
  a conflict. The last-name display field is retained for compatibility but is not identity proof.
  Neither a final-name match nor an otherwise strong canonical round overrides this conflict.
- Round association still requires compatible level/mode/time and at least three exact roster
  overlaps with a 60% minimum smaller-roster overlap. A single strong canonical round can
  disambiguate duplicate server names and supply that round's `ServerGuid`; close alternatives
  leave GUID null when the name itself is ambiguous. Scans fail closed at candidate limits.
  Legacy local clocks retain quarter-hour zone conventions. `_ClientID_0` is not a round ID.
- Every import remains `client-unverified`. Neither GUID resolution, round matching, uploader
  authentication nor byte-hash deduplication establishes event authenticity, tamper verification
  or independent corroboration. No cross-recording aggregation/deduplication is implemented.

## EF-owned queryable side-store schema

The separate `RecordingStatsDbContext` owns its generated initial migration, designer,
model snapshot and `__EFMigrationsHistory` under `api/RecordingStats/Migrations`.
The owner chose a fresh database for this new feature: experimental pre-EF files are
rejected, not adopted or automatically deleted. There is no `user_version` runner.
A context-level target guard refuses primary/foreign files before tuning or DDL,
including EF CLI connection overrides. Primary tables and primary migrations remain
untouched. Runtime initialization uses `Database.MigrateAsync`; ordinary CRUD uses EF,
while indexed public SQL and bounded JSON projections retain their existing budgets.
Steady-state reads skip Migrate and its writer lock. See [the exact EF commands and
one-time, side-file-only operator reset policy](EFCORE.md).

The mapped observation schema retains these exact query semantics (column order is
provider-generated, not an API):

```sql
CREATE TABLE Observations (
  ImportId TEXT NOT NULL, Sequence INTEGER NOT NULL, Json TEXT NOT NULL,
  PlayerName TEXT COLLATE BINARY, VictimName TEXT COLLATE BINARY,
  Weapon TEXT COLLATE BINARY,
  Type TEXT COLLATE BINARY NOT NULL DEFAULT 'unknown',
  ServerGuid TEXT COLLATE BINARY, RoundId TEXT COLLATE BINARY, TimeSeconds REAL,
  PRIMARY KEY (ImportId, Sequence)
);
CREATE INDEX IX_Observations_Player_Type_Weapon
  ON Observations(PlayerName, Type, Weapon);
CREATE INDEX IX_Observations_Server_Player_Type_Weapon
  ON Observations(ServerGuid, PlayerName, Type, Weapon);
CREATE INDEX IX_Observations_Victim_Type ON Observations(VictimName, Type);
CREATE INDEX IX_Observations_Round_Time ON Observations(RoundId, TimeSeconds);
```

`PlayerName` is actor/killer, `VictimName` is the other player killed. `Type` is a descriptive
string, **never a numeric enum ordinal**. `RecordingObservationEvent`'s explicit `EnumMember`
values are the single discriminator catalog; parsing and scalar projection use its mapping.
The existing observation JSON `Kind` field/constructor and original `Json` detail remain
compatible; unknown legacy kind strings stay unchanged in JSON and project to `Type='unknown'`.

| Enum | Stored discriminator | New imports? |
|---|---|---|
| `Unknown` | `unknown` | only malformed/unknown legacy projection |
| `Kill` | `kill` | yes |
| `Teamkill` | `teamkill` | yes |
| `Capture` | `capture` | yes |
| `WeaponTotals` | `weapon-totals` | yes |
| `Identity` | `identity` | legacy only |
| `GameStatus` | `game-status` | legacy only |
| `ScoreEvent` | `score-event` | legacy only |
| `DuplicateKill` | `duplicate-kill` | legacy only |
| `Tickets` | `tickets` | legacy only |
| `Scoreboard` | `scoreboard` | legacy only |
| `Shot` | `shot` | legacy only |
| `HitIndicator` | `hit-indicator` | legacy only |
| `DamageCredit` | `damage-credit` | legacy only |
| `TallyConflict` | `tally-conflict` | legacy only |
| `RoundTally` | `round-tally` | legacy only |

New imports project allowlisted scalars in their atomic EF transaction. Unknown kind
strings remain unchanged in JSON and project to `Type='unknown'`; no migration reads
recording files or infers canonical identities. Manual backfill is a separate explicit
job, not a schema upgrade.

A later authenticated reimport repeats current primary lookup. It may fill a previously null GUID
on the same receipt/rows transactionally, keeping its ID, import timestamp, original event JSON,
retention version and duplicate semantics. An existing round must agree with the current matched
round before enrichment; conflicting or previously resolved identities are not otherwise rewritten.
If reimport of the exact same bytes now detects conflicting raw server names, it atomically clears
any earlier last-name-only GUID/round association in the receipt and rows, preserves the receipt
ID/time, original event JSON and retention version, and returns the explicit conflict reason.
This is correction of that exact recording's unsafe attribution, not a GUID-merge redirect. Ordinary reimport does not delete/reduce existing observations. New receipts carry `retentionVersion: 2`;
legacy receipts without the field deserialize as 0. A later primary server merge may require an
explicit side-store reconciliation; no permanent GUID redirects or automatic merge job are invented.

Use exact parameterized predicates (add uploader ownership through `Imports` in application reads):

```sql
SELECT o.* FROM Observations o JOIN Imports i ON i.Id=o.ImportId
WHERE i.UserId=$user AND o.PlayerName=$player AND o.Type='kill' AND o.Weapon=$weapon;
-- Example requested predicate: PlayerName='skandia' AND Type='kill' AND Weapon='Mp40'
SELECT * FROM Observations
WHERE ServerGuid=$server AND PlayerName=$player AND Type='kill' AND Weapon=$weapon;
SELECT * FROM Observations WHERE VictimName=$player AND Type IN ('kill','teamkill');
SELECT * FROM Observations WHERE RoundId=$round AND TimeSeconds >= $from AND TimeSeconds < $to;
```

The underlying receipts/observations remain private. The separate sanitized public
player/round projection above does not expose these raw rows or replace account/
public-alias APIs; existing import-owned HTTP pagination is unchanged. Seeded SQLite tests
prove the exact skandia/Mp40 predicate returns one row (excluding case/whitespace variants,
teamkills, duplicates, unknown types, missing weapons and other weapon case variants). Actual
`EXPLAIN QUERY PLAN` output proves all four indexes are used, e.g.:

```text
SEARCH Observations USING INDEX IX_Observations_Player_Type_Weapon (PlayerName=? AND Type=? AND Weapon=?)
SEARCH Observations USING INDEX IX_Observations_Server_Player_Type_Weapon (ServerGuid=? AND PlayerName=? AND Type=? AND Weapon=?)
SEARCH Observations USING INDEX IX_Observations_Victim_Type (VictimName=? AND Type=?)
SEARCH Observations USING INDEX IX_Observations_Round_Time (RoundId=? AND TimeSeconds>? AND TimeSeconds<?)
```

### Final shots/hits/accuracy contract

Full receipt JSON keeps `finalWeaponTallies[]` with `pid`, `generation`, `playerName`, `templateId`,
`weapon`, nullable `fired`, nullable `hit`, nullable `destroyedVehicles`, nullable `finalHitRatio`,
`conflicting`, `scope`, and additive nullable `provenance` (new totals: `client-roundStats`; absent
legacy provenance stays null). UI labels may call `fired` **shots** and `hit` **landed shots / hits**;
these are the explicit client-reported roundStats counters, not reconstructed shot-by-shot rows
or a guarantee that every projectile was independently observed. These metrics are opportunistic:
only explicit packets after observed round-over are admitted as new totals. An early exit or file
without final packets still imports kills/captures, but has no final weapon groups for absent
packets (or null fields for missing counters). Pre-final chunks are not substituted. There is no
geometry/replay loading, inferred shot count, scaled timeline or reconstruction/backfill fallback.
`finalHitRatio` is a 0..1 fraction,
not a percentage field, and remains null for missing counts, zero fired, conflicts, hit > fired or
unconfirmed finality. No accuracy timeline, browser heuristic denominator, or zero-fill is stored.

For example, actual local Bocage receipt data (not a fabricated fixture):

```json
{
  "pid": 0, "generation": 0, "playerName": "skandia", "templateId": 1379,
  "weapon": "Sg44", "fired": 141, "hit": 26, "destroyedVehicles": null,
  "finalHitRatio": 0.18439716312056736,
  "conflicting": false, "scope": "round-end", "provenance": "client-roundStats"
}
```

The same file reports BF109 fired=1600/hit=146/ratio=0.09125; K98 fired=9 but hit=null and
ratio=null. These are per-player/weapon totals within this import's observed round segment, not
sums across uploads or proof of canonical-round completeness. The canonical `RoundId` may be null.
Summary-list receipts still intentionally return `finalWeaponTallies: []`; read the full receipt
for these groups. Observation pagination retains its existing `kind` and `evidenceJson` fields.
The **string** `evidenceJson` for `kind=weapon-totals` contains the PascalCase detail fields listed
above, including `Fired`, `Hit`, `FinalHitRatio`, `Scope` and `Provenance`. They are also queryable
from retained `Json` in SQLite without storing shot rows:

```sql
SELECT PlayerName, Weapon, RoundId,
  json_extract(json_extract(Json, '$.EvidenceJson'), '$.Fired') AS Shots,
  json_extract(json_extract(Json, '$.EvidenceJson'), '$.Hit') AS LandedShots,
  json_extract(json_extract(Json, '$.EvidenceJson'), '$.FinalHitRatio') AS FinalHitRatio,
  json_extract(json_extract(Json, '$.EvidenceJson'), '$.Provenance') AS Provenance
FROM Observations WHERE PlayerName=$player AND Type='weapon-totals';
```

## Fourteen-day input mutation window

This is a restricted write-cutoff slice, **not** the proposed raw-inbox → canonical deduplication →
aggregate redesign or always-on native capture. Existing v1 reads still select one representative
per exact player/canonical round. Different accepted sources for an open round keep those existing
semantics; their observations are not cross-client merged.

- A newly accepted source persists its raw server name, safely resolved GUID (if available),
  map/mod, mode, coverage, source local timestamp and explicit timestamp/boundary provenance.
  `source.observedStartUtc`/`observedEndUtc` are present only for a valid explicit client
  `startUtc` and bounded duration. They describe an **unverified recording observation interval**,
  not true round boundaries; a late join, early exit or file `end` cannot establish those.
  Unknown timezone remains unknown, even when round matching inferred a possible offset.
- Each new source has a server-assigned `recordedRoundId` and a nullable official round association.
  Only an existing conservative primary-round match shares a closure identity across sources.
  No SessionId, roster, local counter or guessed cross-client fingerprint is used. Unmatched or
  quarantined sources have separate source-local identities: different files cannot reliably be
  recognized as the same round without a canonical association. This slice does not solve that limit.
- The normal `mutationDeadline` is the read-only primary round end UTC **plus exactly 14 days**.
  Admission at or after the deadline is too late. Unknown actual end/timezone uses the first
  server admission instant +14 days as an explicitly labelled, bounded fallback, **not guessed
  end UTC**. Previously accepted EF imports count as existing data, including zero-event imports;
  their earliest retained admission supplies that fallback. Later uploads/coverage/client clocks
  never extend the deadline. A newly established primary end may only shorten it; a closed marker
  never reopens. Existing known-round imports can refresh the primary end even if the file can no
  longer independently rematch. No primary schema or official totals are changed.
- Closure checks, uploader tombstones, first-source admission, receipt and observation writes run
  in the same non-deferred SQLite writer transaction. The injected `IClock` is read after taking
  the reservation, not merely in the controller. The unique canonical ID index serializes
  competing first historical uploads across processes. A historical round with **no existing
  stats** may establish one source once and seal immediately. Existing old data is not granted a
  second historical-first import after upgrade. Failed commits roll back evidence and closure.
- Private POSTs return HTTP **200**, `outcome: "ignored-too-late"` for late new evidence or explicit
  replace/backfill, rather than a retryable cutoff error. An identical accepted-upload retry
  remains `duplicate: true`, `outcome: "accepted"`, with its original ID. Accepted receipt JSON,
  normalized observations and evidence JSON stay unchanged after cutoff. A late source reuses an
  **owned** receipt for that round when one exists; GET still returns its original stored receipt,
  not rewritten late-file metadata. Otherwise a metric-empty owned acknowledgement is stored.
  At most one acknowledgement per uploader/closed round is needed; it may exceed the accepted-
  import account cap, but the side-file capacity limit still applies. Receipt IDs remain GUIDs;
  another uploader's ID/evidence is never returned.
- No late association or source replacement moves an established source to a different public
  round. Unmatched evidence is not silently made public. Within an open identity, replacement
  still re-extracts source observations/mod under existing validation and quota rules.
- Public replay sharing remains independent and may publish a late recording normally. No new
  normal-sharing extraction hook, consent expansion or retroactive token grant is installed.
  The optional consented extraction hook and explicit admin backfill use this same cutoff.
  Backfill reports late attempts in `ignoredTooLate`, not `replaced` or failure/retry counters.
- Upload stats extraction is synchronous; no accepted-evidence inbox/processing queue exists.
  The existing manually queued backfill run is not per-file admission: a file is admitted when
  it reaches the store. Nothing admitted under the write reservation is purged at the deadline.
- **All accepted observations are retained for now**, including weapon-total evidence, for future
  feature rebuilds. There is **no automatic purge/compaction, timer, raw inbox or aggregate worker**.
  Small closure markers survive erasure; account deletion remains allowed and deletes only that
  uploader's imports/observations while preserving tombstones. Legacy canonical identities are
  adopted before their last source is erased, using freed pages for markers/tombstones atomically.

Structured store events: 4200 `RecordingStatsAccepted` (Information), 4201
`RecordingStatsTooLate` (Information), 4202 `RecordingStatsRetry` (Debug). Templates correlate
logical/canonical round and import IDs (and trace ID on admission/ignore), without raw recordings,
credentials or rosters. Partial versus fuller coverage is not a conflict or warning.

## Resource and retention policy

Hard ceilings (options may lower them): 64 MiB upload plus 16 KiB multipart framing, 256 MiB raw,
8 MiB per line (existing inspector limit), 50,000 retained observations per import, 1,024 distinct
raw names, 256 PIDs, two-minute ingestion deadline and one process-wide active import. New parsing
also caps nonblank records plus visited roster/tally entries at 1,000,000 processing units
(`MaxProcessedEvents` may lower it). Retained combat events plus transient weapon groups share the
50,000 observation bound; distinct group/template-ID associations are also capped at 50,000.
Thus filtering packets no longer bypasses memory/work bounds. Store admission remains one
transaction; EF migration is a separate provider-managed transaction on first access.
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

Migration and store capacity stay within the configured page ceiling. SQLite FULL returns
507; transactional DDL/data writes roll back. No request raises the quota, runs VACUUM,
repairs a foreign schema or silently deletes another uploader's data. Lowering a limit
does not shrink an already larger file; journal/filesystem space is required separately.

Account erasure uses EF bulk deletes followed by a durable tombstone inside one
non-deferred transaction. Deleted pages can fund the tombstone at the quota ceiling;
a failed tombstone rolls the deletions back. Saves check the tombstone before duplicate
and quota reads under the same writer lock, so erased uploaders cannot resurrect rows.
There is no legacy-schema emergency migration path because experimental manual databases
are deliberately unsupported and must be explicitly reset offline.

Receipts/observations remain until account erasure; there is no automatic raw-file retention or
silent quota eviction. Deleted pages are reusable; no request runs VACUUM/ANALYZE. Quotas are keyed
by account, not token, so token rotation/re-sign-in does not evade them. A raw player name in another
uploader's retained observation is not an account-ownership assertion.

## Verification

### Mutation-window slice

The new cutoff assertions were exercised RED before implementation (inclusive boundary, retained
upgrade, source context, stale-clock/primary-end fallback, late quota acknowledgement, backfill
outcome, legacy erasure, association preservation, primary-end refresh, target guard and timestamp
bounds), then GREEN. Further real-provider acceptance covers competing historical-first uploads
through independent API assembly/static gates and SQLite connections, blocked-COMMIT rollback of
both closure and evidence, no sliding with different coverage, exact accepted retry/readback,
sealed-round erasure/tombstones, and zero-event populated EF upgrades. The Kestrel journey uses the
real native token service/authentication/policies: consent-scope denial, authenticated multipart
upload, exact cutoff, owned GUID receipt GET/404 isolation, ignored retry, byte-identical accepted
receipt and anonymous public-stat readback, independent replay publication and token revocation.
No production files/databases or fabricated missing fixtures were used.

On the owned cutoff worktree, target net10.0 executed on the only installed runtime (.NET 11.0.0)
with `DOTNET_ROLL_FORWARD=Major` and `TMPDIR="$HOME/.hermes/cache/scratch"`:

```sh
DOTNET_ROLL_FORWARD=Major dotnet test tests/api/api.tests.csproj --nologo -v m
DOTNET_ROLL_FORWARD=Major dotnet test tests/api/api.tests.csproj --no-build \
  --filter 'FullyQualifiedName~RecordingStats|FullyQualifiedName~AccountRecordingStats' --nologo -v m
DOTNET_ROLL_FORWARD=Major ./scripts/verify.sh
```

- Full API: **1,726 passed, 0 failed, 2 intentionally skipped** (1,728 total).
- Recording-stats/account-erasure selection: **275 passed, 0 failed, 2 skipped** (277 total).
  The skips are the opt-in local NDJSON and actual-file canonical/public proof without a configured
  structured local sample. Separately enabling `RecordingStatsLocalSampleTests` against the
  checked-in genuine `replay_20260915-210619.ndjson` passed **1/1**: idempotent private import,
  honest missing-evidence/unknown-mod result, **zero selected combat/tally observations**.
  This is not a claim of positive structured-combat or real-file canonical matching.
- EF generated-model check: **no changes since the last migration**. `git diff --check` passed.
- Both normal `verify.sh` and `--skip-e2e` stopped in the tool stage: **131 tests run, 1 failure,
  3 skips**. `test_features_catalogue.test_every_entry_exists` references the absent unrelated
  `infantry-extraction` folder. The exact test was rerun against a genuine `git archive` of
  base `dbda943346e9d4a439d11b50790bd263f25eb32d` and failed identically (1 failed, 1 passed).
  No placeholder folder was manufactured and no unrelated feature catalogue was changed.
  Therefore the normal verifier did **not** reach its API/E2E stages; the full API pass above
  was run independently, not relabelled as an entry-point pass.

Ignored evidence is under `artifacts/recording-window/`: RED/GREEN and full/focused API TRX files,
`verify-final.log`, `baseline-catalogue.log`, and the legacy sample receipt. Build warnings remained
the existing Six Labors Debug-license notices; tool tests retained their existing resource warnings.

### Parent acceptance after independent review

Final reviewed executable source was tested at local evidence commit `5dba9d44122bfa039253f573783758bdc38feba8`. Publication squashes the local review history and removes a machine-specific documentation path; executable, test and UI inputs are identical. The independent review found a legacy-erasure fallback issue: deleting a later uploader first could extend the shared round deadline. A separate fix context reproduced both the missing-marker and later-existing-marker cases RED, then corrected the set-based lookup to consider all accepted sources and only shorten deadlines. The final fresh-context review passed with no remaining findings.

The normal repository entry point then completed with exit **0** on this source:

- **131 selected tool tests ran successfully, with three explicit asset-fixture skips.** The genuine existing `features/infantry-extraction/README.md` was temporarily copied byte-for-byte from the main checkout to satisfy its tracked catalogue entry, verified at SHA-256 `a98dd9ef696e68969833e290cb13b0cb01527b56647dce6eb3d56dc3cfce2e63`, then removed from the owned worktree. No placeholder or unrelated catalogue edit was committed.
- **1,734 API tests passed, zero failures/skips**, with the actual retained Bocage NDJSON sample enabled. The target remained net10.0 with intentional .NET 11 major roll-forward.
- **Three containerized Chromium application journeys passed** through normal Program.cs, website/device consent, scoped private ingestion/receipt readback, public reads, revocation and manual backfill/replacement. No fake API responses or cutoff assertion weakening was used.
- Owned API/UI listeners on ports 9302/5275 were closed after cleanup. Executable/test/UI inputs stayed unchanged through verification. Verified API assembly SHA-256: `5f339a007df8e3c942ce45091ac6c6b122be191b74df5a8af652392ab44be986`.

The first parent browser run is retained as failed: the test environment omitted `RecordingStats:Path`, so private ingestion correctly returned 503. The passing rerun set an explicit dedicated side-store path, isolated replay storage and bounded quotas only under this worktree's `.e2e/`; production configuration and stores were not changed. The runner and complete successful log are `artifacts/recording-window-parent/verify-final.sh` and `verify-final.log`; the first report is preserved under `first-e2e/`.

This verifies the fourteen-day write-cutoff slice only. It does not claim deployment, canonical cross-client merging, a new raw-input inbox/aggregate worker, automatic purge or always-on native capture.

The following retention/backfill reports are historical. Current EF conversion proof
and commands are in [EFCORE.md](EFCORE.md); earlier manual-schema adoption/upgrade
claims below describe the superseded implementation, not current supported behavior.

```sh
DOTNET_ROLL_FORWARD=Major dotnet test tests/api/api.tests.csproj \
  --filter FullyQualifiedName~api.tests.RecordingStats \
  --artifacts-path "$TMPDIR/recording-stats-build"
```

Current retention-v2/queryability verification: **68 focused tests passed, zero skips**, with the
actual Bocage file enabled, targeting net10.0 on .NET 11 with `DOTNET_ROLL_FORWARD=Major` and isolated
artifacts. The first queryability run was RED (8 assertion/SQLite failures: missing enum, columns,
server identity, migration/version/rollback). New retention and duplicate-identity enrichment
then went RED (3 failures) before implementation. Existing cross-instance quota, tombstone,
exclusive-lock/read busy and blocked-COMMIT rollback tests still pass. New tests exercise exact
predicates and all four query plans, canonical round/GUID consistency with primary SQLite
`query_only=ON`, no-round/ambiguous identities, migration idempotence/concurrency, malformed and
orphan legacy data, batch boundaries, and injected rollback after earlier rows were updated.

Final-review regressions were first exercised RED (10 failures, 2 passing controls) in a separate
worktree copied from the frozen RecordingStats source, without building against edited main
production files. The corrected suite proves changing raw server identities cannot stamp a GUID,
even with a matched canonical round, and reimport corrects prior unsafe identity without changing
events. It proves legacy erasure remains available after both headroom rejection and actual
SQLite FULL, including a missing tombstone table, atomic rollback on tombstone failure, no schema
upgrade during erasure, and 410 against repopulation. Missing-victim teamkills retain exact actor/
weapon and deduplicate without inventing a victim; unattributed type-3 kills remain excluded.

Actual Bocage v2 import (twice, same receipt ID): **697 kills, 20 teamkills, 309 consolidated
weapon groups, 161 explicit final hit ratios, 831,488-byte disposable database**. SQL over the new
columns returns `skandia`/`Sg44` = 8 kills, `skandia` as victim = 14 observed deaths, and
`skandia`/`Mp40` = 0 (the exact predicate is separately proven positive against seeded rows).
The isolated primary fixture contains only a synthetic `local-sample-canonical` identity named
from the file: GUID resolves by exact name while `RoundId` correctly remains null. No deployed
primary database or public recording rows were accessed/created.

**Capture-source limitation:** this actual file contains zero score-kind-0 events (its source
kinds are 1/3/4/5/6/7), so it truthfully produces **zero captures**. Synthetic structured input
proves positive capture attribution and clearing stale victim/weapon values. A real file with
kind-0 evidence is needed for a nonzero real-file capture acceptance check; no control-point
ownership/proximity inference or sample fabrication is substituted. The local acceptance report
includes source-kind counts, exact SQL results and the actual index query plan.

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

### Integrated retention-v2 acceptance

Final frozen-source verification passed **1,515 API tests with zero skips** (the real
Bocage sample was enabled), plus **137 selected tool tests with three explicit asset
skips**. Both unchanged consent/alias/private-ingestion browser journeys passed in
native macOS Chromium against an isolated API/SQLite fixture: **2 passed in 5.3 s**.
The emulated amd64 Docker browser run is preserved as failed: its consent journey
exceeded 90 seconds even though the application reached the expected done state;
its pipeline journey passed. No further timeout increase or assertion weakening was used.
The broad shared-checkout run also retains unrelated missing-radio-asset failures;
these scoped passes are not a claim that every repository test is green.

The running local development stack separately imported **Bocage, Midway and partial
Kursk** through real authenticated HTTP, read receipts back, repeated imports with
identical receipt IDs, queried the indexed scalar columns and verified original file
bytes were retained. The first two resolve the canonical server GUID, but all three
remain round-unmatched because the local primary fixture lacks eligible round history.
Partial Kursk has no final accuracy totals; none were reconstructed. Receipts, native
browser traces and failed Docker reports are in ignored
`artifacts/local-evidence/player-profile-v2-api/`.

### Historical verification (retention v1)

The following runs predate retention v2. Their ticket/identity/tally-packet counts are not the
current new-import shape. These reports predate the explicit fresh-EF-data reset decision.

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