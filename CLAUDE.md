## Verification & Testing

After making any code changes, you **must** run the verification script. This script runs API unit tests and containerized Playwright E2E tests.

- **Full Verification**: `./scripts/verify.sh` (or `mise run e2e`)
- **Fast Logic Check**: `./scripts/verify.sh --skip-e2e`
- **Targeted E2E**: `./scripts/verify.sh e2e/relevant-test.spec.ts --project=chromium`
- **Everything, whatever changed**: `./scripts/verify.sh --all` (CI always does this)

Each suite runs only when the change since `origin/main` (working tree included)
can reach it: the BF1942 tool tests that reference a changed file, the API tests
for `api/` changes, E2E for `ui/` and `api/` changes. `python3
scripts/select_model_tests.py --explain` says why each tool test was picked. A
new test that scans a folder (`glob`, `iterdir`, `readdirSync`) runs on every
change until it carries a `# watches: <paths>` comment. See
`features/verify-test-selection/README.md`.

In a **fresh worktree**, run `./scripts/bootstrap-worktree.sh` (or `mise run
bootstrap`) once first. `git worktree add` gives you the source and nothing
else, and it installs `ui/node_modules`, generates the throwaway JWT signing key
the E2E API needs, starts the `bf1942-redis` container, downloads the real-data
fixture from the `e2e-fixture` release, and pre-pulls the Playwright image. It is
idempotent and it is the same script CI runs, so a local pass and a CI pass mean
the same thing. See `features/worktree-pre-pr-verification/README.md`.

E2E binds unique API/UI ports and a slim sqlite copy per worktree, so two
checkouts can verify at once without sharing `playertracker.db` or colliding
on `:9222` / `:5173`. See `features/isolated-e2e-worktrees/README.md`.
Interactive `dotnet run` / `npm run dev` is unchanged.

If `~/.cache/bfstats-e2e/template.db` exists, every run starts from a copy of
that real-data fixture (real players, servers and aggregates) instead of the
7-player synthetic seed — `E2eDatabaseSeed` still runs on top, so keep asserting
against its fixed handles rather than real player names. `E2E_NEO4J=1` also gives
the run a private graph on `7690+slot`. Get both artifacts with
`gh release download e2e-fixture --dir ~/.cache/bfstats-e2e --clobber && zstd -d
~/.cache/bfstats-e2e/*.zst --rm` — the SQLite half is republished by the
`bfstats-backup-both` runbook in home-server-mgr on every production backup, and
the graph by `scripts/make-e2e-graph.sh` + `scripts/publish-e2e-fixture.sh`. See
`features/e2e-real-data-fixtures/README.md`.

### Feature to Test Mapping
- **Players/Search**: `e2e/player-search.spec.ts`, `e2e/players-extended.spec.ts`
- **Servers/Landing**: `e2e/landing.spec.ts`, `e2e/server-details.spec.ts`
- **Responsive/Mobile**: `e2e/responsive-mobile.spec.ts`
- **Data Explorer**: `e2e/data-explorer.spec.ts`
- **Replays on server/player pages**: `e2e/stats-page-replays.spec.ts`
- **Shorts on server/player pages**: `e2e/stats-page-shorts.spec.ts`
- **Dogfights on server/player pages, media beside landing servers**: `e2e/stats-page-dogfights.spec.ts`, the media tests in `e2e/landing.spec.ts` and `e2e/responsive-mobile.spec.ts`
- **Tournament Management**: `e2e/tournament-management.spec.ts`, `e2e/tournament-management-deep.spec.ts`
- **App sign-in (Allow page, Signed-in apps)**: `e2e/app-sign-in.spec.ts`; against a live local API, `node scripts/app-sign-in-e2e.mjs`
- **Password reset (forgot form, emailed link)**: `e2e/password-reset.spec.ts`
- **Discord callback (spent OAuth code)**: `e2e/discord-callback.spec.ts`

If E2E tests fail, view the report on your host with: `npx playwright show-report ui/playwright-report`

---

## Folder Structure Convention

We use a **feature-first organization** pattern rather than type-based organization (no `/Services`, `/Controllers`, `/Models` at the root level).

### Pattern

**Feature folders** are organized by domain/feature with the following structure:
```
/FeatureName/
  ├── FeatureController.cs          (API endpoints, if applicable)
  ├── FeatureService.cs             (Business logic)
  ├── IFeatureService.cs            (Interface)
  ├── Models/
  │   ├── FeatureModel.cs
  │   └── ...
  └── [optional subfolders for cross-cutting concerns within the feature]
```

### Key Rules

1. **Feature folders are named by domain** (e.g., `Bflist`, `Gamification`, `PlayerStats`, `ServerStats`, `Caching`, `PlayerTracking`)
2. **Controllers go directly in the feature folder** - NOT in `/Controllers`
3. **Services and service implementations go directly in the feature folder** - NOT in `/Services`
4. **Models go in a `/Models` subfolder** within the feature
   - **Each DTO class should be in its own file** (e.g., `UserDto.cs`, `LoginRequest.cs`)
   - **Exception**: Small related value objects can be grouped if they form a cohesive domain concept
5. **Avoid root-level type-based folders** like `/Services`, `/Controllers`, `/Models`
6. **Shared/cross-cutting concerns** like `Telemetry` and `Caching` can be in their own feature folders
7. **Migrations and build artifacts** stay in their special folders (`/Migrations`, `/bin`, `/obj`, etc.)

### Example Structure

```
junie-des-1942stats/
├── Bflist/                         # BFList API integration feature
│   ├── BfListApiService.cs
│   ├── ServerFilteringConfig.cs
│   ├── LiveServersController.cs
│   ├── PlayerInfo.cs
│   └── Models/
│       ├── Bf1942ServerInfo.cs
│       ├── ServerSummary.cs
│       └── ...
├── Gamification/                   # Tournaments and achievements feature
│   ├── GamificationService.cs
│   ├── GamificationController.cs
│   ├── AdminTournamentController.cs
│   ├── Services/
│   │   ├── TeamRankingCalculator.cs
│   │   ├── TournamentMatchResultService.cs
│   │   └── ...
│   └── Models/
│       ├── Achievement.cs
│       ├── KillStreak.cs
│       ├── BadgeDefinition.cs
│       └── ...
├── PlayerStats/                    # Player statistics feature
│   ├── PlayerStatsService.cs
│   ├── PlayersController.cs
│   └── Models/
│       ├── PlayerBasicInfo.cs
│       ├── PlayerFilters.cs
│       ├── ServerInfo.cs
│       └── ...
├── Auth/                           # Authentication feature
│   ├── TokenService.cs
│   ├── RefreshTokenService.cs
│   ├── DiscordAuthService.cs
│   ├── AuthController.cs
│   └── Models/
│       └── ...
├── Telemetry/                      # Cross-cutting concern
├── Caching/                        # Cross-cutting concern
├── Migrations/                     # Database migrations (special folder)
└── ...
```

### Benefits

- **Fast navigation**: Feature name matches folder name
- **Cohesion**: Related code lives together
- **Discoverability**: Easy to find all code related to a feature
- **Scalability**: Features can grow independently with their own services, controllers, models
- **DTO Organization**: Individual DTO files improve file discoverability and keep file sizes manageable

---

## Deployment constraints

**Production is a single Hetzner node: 4000m CPU, 7741Mi memory.** Everything runs on it — API,
UI, Seq, Neo4j, Redis, notifications, ingress. There is nowhere for a workload to spill over to.

Host-level tuning that no manifest captures — volume readahead, SQLite planner statistics,
and the measured I/O characteristics of the network-attached data volume — is documented in
`deploy/NODE_TUNING.md`. Read it before changing anything I/O-related, and update it when you
change a host setting; a node rebuild restores none of it.

Things that have actually broken production — and the settings that caused them — are in
`deploy/PRODUCTION_ISSUES.md`. Read it before touching the SQLite connection string, any
PRAGMA, or a container's resource limits. Add an entry whenever an incident is resolved.

Manifests live in `deploy/app/`. Every container has `requests` and `limits`; keep it that way.
An unbounded container here is a node outage waiting to happen, and one carrying
`priorityClassName: 1942-services` doubly so — top scheduling priority means the kubelet evicts
*everything else* first while the offender keeps growing.

The invariant to preserve: **the sum of all memory limits must leave ~1.5Gi for the OS, kubelet
and k3s system pods.** CPU limits may oversubscribe — CPU is compressible, so the scheduler
throttles rather than kills.

To check the budget before changing a limit:

```bash
grep -A6 -r "resources:" deploy/app/ --include="*.yaml" --include="*.yml"
```

### Before raising any memory-sized setting

Ask what multiplies it, then do the arithmetic against 7741Mi. Two multipliers bite here:

- **SQLite pragmas are per connection, and connections are pooled.** `PRAGMA cache_size` is not a
  process-wide budget — it is a per-connection reservation, so the real cost is the value times
  however many connections the pool holds (10–30 is normal between request concurrency and the
  background jobs). `mmap_size` likewise maps per connection, and mapped pages count toward the
  container's RSS and so against its cgroup limit.
- **.NET sizes its GC heap from the cgroup limit** (~75% by default). A container's memory limit
  is therefore also its GC back-pressure; removing the limit removes the back-pressure.

This is not hypothetical. `cache_size = -262144` (256 MiB) plus `mmap_size = 1GiB` were added to
`SqliteConnectionInterceptor` in Aug 2026 to speed up whole-table aggregate scans. Per connection,
across an unbounded pool, on an unbounded container, that took the node into memory-pressure
thrash and required a hard power-cycle. Reverted in `a1c5cfb`; limits added in `48c552d`.

Note that `SqliteConnectionInterceptor` applies to **every** connection in the process, so a
tuning change made for one feature lands on all of them, including the hourly
`AggregateCalculationService` and `RankingCalculationService` loops that sweep most of an 18GB
database.

---

## Finish the job

Work the owner asked for is done when it is done, not when a first pass
exists. Fix every bug and every shortcoming you find, in the session, without
asking.

- **Never ask whether to fix something.** Not as a question at the end of a
  turn, not as a yes/no button, not as a "new task" card, not as "want me
  to...?". A bug, a defect in your own output (a frame in the ground, a dark
  hill, a missing sky) or a limit of what you built is fixed, verified and
  committed, then reported as done.
- **No "known, not fixed" and no "what's next" hand-backs** for anything
  inside the task. A README's "what looks worse" or "next" list is a work
  queue for this session, not a summary for the owner: work through it.
- **Keep going until the queue is empty.** Do not stop after a milestone to
  report and wait. Report once, at the end, with what was fixed.
- The only things that still wait for the owner: destructive or
  outward-facing actions (kubectl, applying manifests, deleting volume
  content, see "Conventions"), and a brand-new feature nobody asked for. A
  shortcoming of a feature the owner did ask for is not a new feature.

## Conventions

- When we document our decisions or iterate on a design, we store the outcomes / tasklist / progress in a markdown file in `features/<feature-name>` where feature name is a brief descriptive name of the feature separated by hyphens. A new folder also gets its line in `features/README.md`, and a unit test fails until it has one.
- The `bf1942-knowledge` skill maps how retail BF1942 behaves to where the repo records it: the ledger rows, subsystem notes and feature folders for each topic, and which copy wins when they disagree. Load it before researching or building anything that depends on the real game.
- Use the latest C# language features, e.g. primary constructors, collection expressions Tiers = ["bronze"] instead of Tiers = new[] { "bronze" }, and other features like range expressions and pattern matching.
- Use record types for DTOs and data structures that are primarily data carriers.
- All timestamp properties use NodaTime Instant type—must configure HasConversion() in OnModelCreating() with InstantPattern.ExtendedIso for EF Core mapping.
- Confirm every time you run a kubectl command, even if I've approved a kubectl command in the same chat, unless I explicitly say otherwise.
- **Exception — BF1942 asset extraction and publishing.** Extracting assets out of the
  game archives and uploading them to the assets volume is routine work that proceeds
  without asking. Run the extraction scripts, upload through the filebrowser/API pod,
  verify what landed, and report once at the end. New assets a feature needs are part of
  delivering that feature — do not finish with the extraction step handed back as a
  suggestion. Replacing files under the mesh asset tree (`/mnt/assets/mesh/{models,maps}`)
  with re-baked ones is part of this and needs no confirmation either. Scaling
  deployments, applying manifests, and deleting volume content are still confirm-first.
  - **Mod scope — extract only the three vanilla packs unless asked.** Asset
    extraction covers `bf1942` (vanilla), `xpack1` (Road to Rome) and `xpack2`
    (Secret Weapons) only. The other installed mods (EoD, FH, FHSW, DC, BG42,
    bf1918, GCMOD, FinnWars, Pirates, Interstate, ...) are out of extraction
    scope: their trees already exist where built, but re-extracting them takes
    hours (EoD alone is ~1.5 h per full pass) and they are not part of routine
    work. Reading other mods' archives to check the exporter *supports* their
    assets (a census, a parse survey, a spot extraction to prove a code path)
    is in scope and needs no permission — building out their trees is not.
    Work on a non-vanilla mod happens only when the owner explicitly requests
    that mod by name. One standing exception (2026-09-27): the service record's
    poses-only trees for DC, DC Final, FH, FHSW, GCMOD, bf1918, Pirates and
    Interstate. A change that moves `extract_kits.py` or `extract_pose.py
    --kit-poses` output re-runs them: ten minutes for all eight, 1.15 GB
    (`features/service-record/README.md`, "The mod trees").
  - **A fix to the exporter is not done until every layer it touches is rebuilt in
    every tree and live.** A change that only moves con-derived values in `scene.json`
    (control points, spawns, tickets and modes, fog and lighting, damage, sounds, AI)
    is a layer: rewrite it with `tools/bf1942-models/patch_scene.py --layer <name>
    --mod <M> --all` in every tree (seconds, no glb touched) and publish with
    `scripts/publish-mesh-delta.py maps --hash`. Anything the glb draws or places is
    the `scene` layer and needs the full re-bake below. The map of change -> layer ->
    command is `features/level-bake-layers/README.md`. `bf42/gltf.py`, `bf42/assemble.py`, `bf42/rs.py` and the `extract_*.py`
    scripts feed four trees: `viewer/models`, `viewer/models/mods/<mod>`, the level bakes
    under `viewer/maps` and `viewer/maps/mods/<mod>` (placed vehicles and statics are baked
    into every `scene.glb`), and each tree's `_shared/effects.glb`. Measure the blast
    radius (parse the glb JSON chunks for the material or extras field the fix changes),
    re-extract every affected file in every tree, publish with
    `scripts/publish-mesh-delta.py`, and confirm the live sizes. **"Every tree" means
    the levels already exported, never the installed game.** A tree's exported set is the
    rows of its `maps.json` (for FHSW and FHSWEurope, the rows carrying a `loading` block).
    Measure the blast radius against that set and re-bake, patch, extract and publish only
    within it; a level the install ships but nobody exported is out of scope for any
    maintenance fix, even when it places the affected template. Exporting is its own
    decision, made only when the owner asks ("export 10 levels", "export all levels").
    On 2026-10-14 a rebake scoped by scanning FHSWEurope's archives baked 36 levels nobody
    had exported (and 24 for FHSW), which were then published: 6 GB of the live volume
    for levels no page links to. "The models are fixed, the
    levels still carry the bug, here is the command" is the failure mode — the owner has
    said, twice, that running that command is the job, not a hand-off (2026-09-15,
    2026-09-23). A bake writes self-contained glbs; before publishing, run
    `tools/bf1942-models/optimise_mesh.py` over what it wrote, which moves their
    textures into the shared `viewer/textures/` store (lossless, about half the
    bytes; `features/mesh-asset-size`) and writes the `.glb.gz` beside each glb
    that nginx sends gzipped. The publisher sends `textures/` first, and refuses a
    glb whose `.gz` is missing or stale. Budget for it: every layer patched is ~10 s a tree; a full level pass is ~5-9 min vanilla, ~15 min for the two
    expansion packs, ~1.5 h for EoD; the publisher moves ~5 MB/s.

### Server and player name rendering

Server and player names are stored as raw mojibake (some clients/servers send cp1251 bytes that BFlist decodes as cp1252). We do **not** migrate the DB — `Player.Name` is the PK and `Server.Name` is used for queries. Names are decoded for display only.

- **Vue templates**: use `$pn(name)` (registered globally in `ui/src/main.js`). Example: `{{ $pn(server.name) }}`, `{{ $pn(player.playerName) }}`, `:title="$pn(server.name)"`, `:aria-label="$pn(player.playerName)"`.
- **`<script setup>` / TS**: `import { decodePlayerName, decodeServerName } from '@/utils/playerName'` and call directly (e.g. for chart `label`, computed display strings, `charAt(0)` initials).
- **C# server-rendered output** (banner images, Discord embeds, any other path that paints a name for human eyes): `api.Utils.PlayerNameDecoder.Decode(name)`.
- **Do NOT decode** for: `router.push` / `:to=` URLs, search query strings, dictionary/Set keys, FK joins, `v-for :key`, or anything compared against a stored name. Those paths must keep using the raw name.
- When adding a new component or template that surfaces a server or player name, default to `$pn(...)` unless the value is being used as an identifier.

### No Emojis Policy
- **NEVER use emojis anywhere in the codebase.** Emojis are a lazy shortcut for visual effects.
- Always use a considered CSS approach with advanced animations, refined color palettes, typography, SVG vectors, or icon fonts (e.g. PrimeIcons `pi pi-*`).
- **One exception: a country flag that marks where a row of data is** - a server's location in a table or list (the landing page's server table, the MULTIPLAY server list). There the flag conveys the country at a glance and stays. A flag used as decoration in copy, headings or prose is still out; use a styled ISO badge (`<span class="mm-country-badge">US</span>`) there.
- Replace emoji icons with SVGs or PrimeIcons.
- Replace emoji streak/status indicators with CSS keyframe glows, pulses, and badges.
- Keep copyable/shareable strings clean and structured with plain text symbols (e.g., `[+]`, `[-]`, `[WIN]`, `[MATCH]`) instead of emojis.

## Committing and pushing

Commit and push to `main` without asking once a change is finished and
verified (`./scripts/verify.sh` passes, or every failure is shown to be
another session's work in progress). Do not ask "commit and push?" at the
end of a turn: do it, then say what was pushed.

- Commit only your own changes: `git commit --only <paths>`, after `git add`
  for new files. The main checkout often holds other sessions' uncommitted
  work; never stage, commit, stash or revert it.
- Push with a plain `git push origin main`. Never force-push, rewrite
  history, or push another session's branch.
- A change that adds an EF migration, touches `deploy/`, or changes a
  production setting still says so in the summary, since pushing deploys it.
- Still ask first for anything destructive or outside git: kubectl,
  applying manifests, deleting volume content (see "Conventions").