---
name: bf1942-mod-pipeline
description: >
  The one way to get a Battlefield 1942 mod, or more of its levels, into the
  map viewer and the play front end complete: models, level bakes, kits, poses,
  loadouts, first-person rigs and their level paint, sounds, voices, HUD pack,
  loading screens, bot data, thumbnails and the registry, in order, with gates.
  Use it whenever the task is to extract, bake or add maps or levels for any
  mod or pack (FHSW, FH, Desert Combat, DC Final, EoD, Road to Rome, Secret
  Weapons, bf1918, GC, Interstate, Pirates), in any phrasing: "extract the
  next ten FHSW maps", "bake Kharkov", "get Operation Goodwood into the
  viewer", "add these levels", "re-extract after the exporter fix", "finish
  the FHSW tree", "run the pipeline". Use it too when a baked level is missing
  something a bake alone never writes: soldiers spawn bare-handed or silent,
  no hands in first person, a winter level in summer gloves, vanilla kits on a
  mod's deploy screen, no loading screen, no thumbnails, bots that never board
  a vehicle, a registry count that does not match. Do NOT run extract_maps_all.py,
  extract_kits.py or any extract_*.py by hand for this: run mod_pipeline.py.
---

# Extracting a mod, or more of its levels

A level in the viewer is not a `scene.glb`. It is the scene plus about twenty
other artefacts that other extractors write from the same install: the kits
the level binds and what each kit puts in a soldier's hands, the first-person
rigs and the level's own paint on them, the soldier poses, the loadouts, the
weapon and soldier sounds, the vehicle tables, the voices, the HUD pack with
the level's own vehicle icons, the loading screen and its music, the bot
names and the vehicles a bot may board, the collision meshes, the effects,
the thumbnails, and the registry that makes the mod appear in the dropdown.
`extract_maps_all.py --levels X` writes the scene and nothing else. Every
"the kits are missing" report of October 2026 was a level baked that way.

`tools/bf1942-models/mod_pipeline.py` is the recipe as code: 28 ordered steps,
each with the files it must produce, resumable, and since 2026-10-13 aware of
its inputs, so a step recorded `done` runs again when the level set it reads
has grown. The full table and the gates are in
`features/mod-extraction-pipeline/README.md`. Run it from `tools/bf1942-models`.

## The command, by situation

| You were asked to | Run |
|---|---|
| Add the next N levels of a mod, chosen by the pipeline ("the next ten FHSW maps") | `python3 mod_pipeline.py pick --mod FHSW --pick 10` to see the choice, then `run --mod FHSW --pick 10 -j 12 --no-gates`. The pick is the mod's own levels not yet baked, the ones with single-player data first (the game's own Instant Battle rule, and the only levels a bot can be put on), the rest at random; `--pick-random` drops the preference, `--seed` repeats a choice. The choice is printed and recorded in the state file |
| Add named levels ("bake Kharkov and Karelia") | `python3 mod_pipeline.py run --mod FHSW --levels Kharkov_Winter-1941 Karelia -j 12 --no-gates` |
| Bring a whole new mod in | add a `ModConfig` to `MODS` in `mod_pipeline.py` (id, install folder, `kit_flags`, `level_all`), then `run --mod <Mod> --all-own-levels -j 12 --no-gates` |
| Finish a tree someone baked by hand (kits, skins, loading, registry missing) | `run --mod <Mod> -j 12 --no-gates`: with no `--levels` the baked set is read from `maps.json`, `levels` skips scenes that exist, and every step whose input set changed runs. A tree built before the pipeline has no state record, so the plan says `would-run (no state record; outputs already present)` for every step, `models` included; when the models are known current, `--from-step levels` |
| Re-bake after an exporter change (`bf42/gltf.py`, `assemble.py`, `rs.py`, `extract_map.py`) | `<affected>` is drawn from the tree's exported levels (`maps.json` rows; FHSW and FHSWEurope: the rows with a `loading` block), never from a scan of the install's archives. Then `run --mod <Mod> --levels <affected> --force-steps --only-steps levels flag_cloth optimise`, then `run --mod <Mod> --no-gates` to let the rest catch up. A change that reaches only `scene.json` is a layer: `patch_scene.py --layer <L> --mod <id> --all` (`features/level-bake-layers/README.md`) |
| Check what a run just added | nothing more: the run's own verify steps already checked its levels and the model files it wrote. To re-check later, `verify --mod <Mod> --last-run --no-gates --state-file <the run's>` (the state file's `last_run`), or `verify --mod <Mod> --levels <names> --no-gates` |
| Say what state a whole tree is in (maintenance, not after every run) | `verify --mod <Mod> --no-gates`: with no levels, the full pass over every baked level and every model file (the seven verification steps, `v_static` and `v_harness` included; nothing written). On a big tree it is minutes and several GB; run it after an exporter or pipeline change, before a publish of the whole tree, or when asked. `gates --mod <Mod> --scorecard-dir ../../features/mod-extraction-pipeline/scorecards` for the audits and tier |

Level names are the archive names as the install spells them
(`Kharkov_Winter-1941`, not the lower-case directory). `--levels` with a name
the mod does not ship is an error from `extract_maps_all.py`, not a silent skip.

Always `--dry-run` first and read the plan. Each step prints `up-to-date`,
`would-run`, or `would-run (inputs changed: viewer/maps/mods/fhsw/maps.json)`.
A plan where only `levels` would run is the mistake this skill exists for: it
means the state file is from another tree or the pipeline is older than
2026-10-13. Paste the plan into your report.

```bash
cd tools/bf1942-models
python3 mod_pipeline.py run --mod FHSW --levels <names> --dry-run --no-gates
```

## The prompt that gets a complete result

When briefing an agent, name the skill, the mod and either the count or the
level names, and ask for the two artefacts that prove completeness:

```
Add the next ten FHSW levels to the map viewer, complete, with the
bf1942-mod-pipeline skill: let the pipeline pick them (--pick 10,
single-player levels first), run mod_pipeline.py and no extract_*.py by
hand, run the preflight first and stop if another extractor is writing the
tree, run from a detached worktree with the asset trees linked and the state
file in the main checkout. Report the picked levels, the --dry-run plan, the
step results with any done-with-findings, the v_behaviour_new verdict on the
new levels, and the run's own verify steps (v_outputs .. v_harness, scoped to
the new levels) with every one passing. Do not run a whole-mod verify after
each batch. Then publish both trees with
the bfstats-mesh-assets skill, staging only your own files, and confirm three
live URLs with a cache-buster.
```

Drop the last sentence to play-test locally first; add `gates --mod fhsw
--levels <the ten>` for a scorecard tier (15 to 45 min a level).

## Before you start

`bash .claude/skills/bf1942-mod-pipeline/scripts/preflight.sh <Mod>` prints
all of this in one go. By hand:

1. **Nobody else is writing the tree.** `pgrep -af 'extract_|audit_|shoot.mjs|mod_pipeline'`.
   `viewer/maps` and `viewer/models` are one shared untracked tree every
   worktree writes; a second extractor's `promote()` replaces whole level
   directories under you. Wait, or coordinate.
2. **Run the code you mean to run.** The main checkout usually has other
   sessions' half-written edits under `tools/bf1942-models/` (`git status`
   shows them). Extract from a detached worktree at a commit, with the asset
   trees linked in, and keep the state file in the main checkout:
   ```bash
   git worktree add --detach ~/.cache/pipeline-wt HEAD
   tools/bf1942-models/link_viewer_assets.sh ~/.cache/pipeline-wt
   ln -s "$PWD/ui/node_modules" ~/.cache/pipeline-wt/ui/node_modules   # shoot.mjs needs Playwright
   cd ~/.cache/pipeline-wt/tools/bf1942-models
   python3 mod_pipeline.py run --mod FHSW --levels ... --no-gates \
     --state-file /home/skandia/projects/skandia/bfstats/tools/bf1942-models/out/mod-pipeline/fhsw/state.json
   ```
   Step logs then land under the worktree's `out/mod-pipeline/<id>/logs/`.
3. **Disk.** `df -h /home`. The disk guard kills a step below 15 GB free
   (`--min-free-gb`). A `--level-all` models pass on a big mod is archive GB
   times six; FHSW's filled the disk to zero on 2026-09-30 and is off in its
   `ModConfig`.
4. **Ports and the browser.** Never `--port 5273`, the owner plays there (the
   pipeline refuses it). Thumbnails take `flock /tmp/claude-1000/chromium.lock`;
   one headless Chromium at a time on this PC, and a long audit in another
   session can hold the lock for an hour. `ls -la /tmp/claude-1000/chromium.lock`
   and `fuser` it.
5. **The install.** The mod's folder under `~/.wine/drive_c/EA Games/Battlefield 1942/Mods/`
   has `Archives/` (case varies) with the sound archive and
   `Archives/bf1942/levels/*.rfa`. A level archive whose size is an exact
   multiple of 64 KiB is truncated and skips. FHSW on this PC is 0.81 with 143
   levels; an earlier half-synced copy produced bakes that are void.

6. **The tree is whole here.** A machine that never extracted the mod (the
   owner's Mac holds most published trees only as manifests, with the rest
   served from mesh.bfstats.io) cannot extend it: the delta steps and the
   store merge into manifests from what is on disk, and a publish would take
   every level they could not see off the site. A `--dry-run` showing
   `output short: viewer/models/mods/<id>/*.glb 934 < 4091` or a
   `loadouts.json` far smaller than the live one is that. Hydrate, then adopt:
   ```bash
   python3 hydrate_tree.py --mod <id> --take-newer -j 48     # read-only listing; downloads only
   python3 mod_pipeline.py adopt --mod <Mod> -j <the run's -j> --state-file <main checkout's>
   ```
   `features/mod-extraction-pipeline/README.md`, "A thin checkout", has why
   and which install-reading steps a level addition must force.

Run it detached (`nohup ... > out/mod-pipeline/<id>-run.log 2>&1 &`), not under
a foreground timeout. FHSW (2026-10-13 numbers, before the seat-pose change): `collision` is
about 5 min at `-j 20`, `kits` 2.5 min, a level bake 1 to 3 min per level.
The sound table inside `levels` was 31 min single-process and is about 4 min
at 12 workers (`extract_vehicle_sounds.py -j`). The `viewmodels` pass is parallel
per rig now; its full-pass time at `-j 20` is not measured yet (69 min at `-j 4`
before). The `models` step went from 77.6 min at `-j 4` to 70.8 min at `-j 20`,
most of the rest being the seat-pose pass, now parallel. The thumbnails are about
a minute per hundred models. `features/mod-extraction-pipeline/README.md`,
"Parallel steps and CPU use", has the measurements.

## When it stops

The run stops at the first failed step and says so. Re-issuing the same
command skips what is done. Read the step's log (`out/mod-pipeline/<id>/logs/<step>.log`)
before touching anything:

* `failed-outputs` with `rc=0`: the extractor ran and wrote too little. Usually
  a `--mod` spelling (install folder, not tree id). The voice steps no longer
  depend on a language table (2026-10-17): every language the chain's soldiers
  declare with `setRadioLanguage` is extracted (`chain_languages`), from the
  path the mod's own script loads it from, so a new mod's tongue is never
  skipped. A soldier whose language the install ships no line of is listed
  under `unvoiced` in `voices/languages.json`; in the game he is silent.
* `done-with-findings`: the extractor exited non-zero for a fact about the mod
  and finished anyway (FHSW's sixteen grenade pairs with no first-person
  clip). The findings are the lines in the log; carry them into the report.
* `failed-disk`: free space under the guard. Clear space, re-run.
* A step killed by a sibling's Chromium or a lost lock: re-run.

Do not work around a failed step by running its extractor by hand into the
tree. A subset `extract_models.py --out viewer/models/...` rewrites
`models.json` to that subset and strips every thumb key; the pipeline's
`reextract_models_subset` exists for that: `python3 mod_pipeline.py reextract
--mod <Mod> <templates>` (or `--templates-file`), which also optimises what it wrote. Nothing else in the recipe is safe
to run by hand either, because nothing else records that it ran.

## Fix what the run finds, in the same run

When a step log, `verify`, or the state file shows a defect, fix it and re-run
the affected steps. Do not stop to ask whether to fix it: an extract request
includes the fixes it needs. Stop only for a decision the owner has to make
(which levels, what to publish), not for a bug.

Classify each finding first, then fix at the owning layer:

- **A registry does not know the tree** (`unknown tree`, a tool's `MODS` map
  lacks the id): add the id to every tool's registry (`mod_pipeline.MODS`,
  `patch_flag_cloth.MODS`, and any other map a step names the tree in).
- **A parser raises on one malformed level** (`IndexError` in a `bf42/` reader):
  scan the whole chain for every failing level first. Keep the shared
  parser's raise contract. Catch the exception at the caller that owns the
  level, use that caller's documented no-data fallback, and print one warning
  naming the level. Other callers (`kit.py` already skips a malformed layer) are
  not affected.
- **A kit names a template no `.con` in the chain defines** (`no such weapon
  template`): first search the level archives, not only the chain's
  `objects.rfa`. A level declares weapons and kit parts of its own, with
  meshes in its `StandardMesh/` and states in its `animations/`: 86 of the
  first 90 FHSWEurope findings were that (203 Hill's `GrenadeRus`, drawn as a
  bare third-person cylinder with no hands). `extract_viewmodel` now builds
  such a rig through the level's load and `extract_kits` builds such a part
  with its level's archives (2026-10-15). What is left after that is a
  dangling reference in the mod's data: the log counts it apart
  (`N pairs name a weapon template nothing declares`).
- **A missing sample** a sound script names: check the whole chain's archives.
  If it is absent from all of them, it is the mod's data; record it as a finding.

Then re-run only the steps the fix touches, for example
`run --mod <Mod> --only-steps hud viewmodels manifest manifest_final --force-steps --no-gates`,
and run `verify` again. Work in the detached worktree. Edit the main checkout's
copy of a file only when no other session has uncommitted edits to it;
otherwise say which checkout still needs the fix. Record each fixed defect
class with its guard in the pipeline README's regression corpus the same day.

## The static pass (`v_static`)

`run` and `verify` run the fast static audits themselves, as the step
`v_static`, with no browser. A run that names its levels (`--levels`,
`--pick`) audits those levels and the model files it wrote, and nothing else
of the tree: a few minutes whatever the tree's size. The full pass over every
baked level and model file is `verify --mod <Mod>` with no levels, or any
command with `--static-full`; it is the maintenance tool, not a per-run
check. Either way the audits start as memory allows (each one's measured peak
against what is free, at most six at a time, each in a capped scope), never
all at once: thirteen whole-tree audits at once ran the 62 GB PC out of memory
twice on 2026-10-20. Read its rows top down.

* **Play-breaking rows come first and fail the step.** These are no kit look
  (`kit-worn-part-not-built`), cannot use the weapon (`kit-weapon-no-rig`,
  `kit-level-weapon-no-rig`), cannot toggle (`vehicle-held-key-axis-missing`)
  and cannot fire or drive (`vehicle-part-missing`). Each names its owning
  script. Fix it in the same run.
* **The other rows are counts.** They are the majors, the cosmetic blockers
  and the accepted mod data.
* **The full findings** are in `out/mod-pipeline/<id>/static/<audit>.json`.
* **The scope it ran with** is its `scope` row (levels, and model files
  "written since" the run's start or "all").
* **Running one audit by hand:** `python3 audit_mod.py --mod <id> --audit kits
  vehicles words --levels <names>`; leave out `--levels` only for the full
  pass, and run it under `systemd-run --user --scope -p MemoryMax=12G`.

## After the run

1. **The run's own verify steps must pass**, all seven, which the run prints
   last (`[pass] v_outputs` .. `[pass] v_harness`). They check the levels the
   run named: `v_levels` names, per level, what a bake alone never writes (a
   loading block, a kit that binds it, a `loadouts.json` entry, first-person
   paint in `viewmodels/skins.json`, a fresh `scene.glb.gz`), and a level in
   any of its lists is not done; `v_static` reads those levels and the model
   files the run wrote; `v_counts` and `v_harness` (25 s) are mod-wide and
   cheap. Do not follow a run with `verify --mod <Mod>` over the whole tree:
   that is the maintenance pass, and after each 25-level FHSWEurope batch it
   repeated the whole-tree audit the run had just done. To re-check a run
   later, `verify --mod <Mod> --last-run --no-gates`.
2. **The run's last step, `v_behaviour_new`, must pass.** It drives the levels
   this run baked in a headless page (`audit_behaviour.mjs --quick`, 5 to 10
   min a level, its own server on 5350-5359, under the Chromium lock): kits,
   spawns, seat spawns, flags, one vehicle of each kind, 20 s of bots, page
   errors and 404s. It fails on any open blocker or major, and on a run that
   could not be staged (exit 2). The report lists play-breaking causes first.
   Fix them in the same run, like `v_static`'s. The set stays pending in the
   state file until a check passes, so re-issuing the run re-checks it. The
   findings are in `out/mod-pipeline/<id>/gates/behaviour-new.json`.
   `--no-behaviour-new` defers the check and is not done.
3. `gates --mod <Mod> --levels <new ones> --scorecard-dir ../../features/mod-extraction-pipeline/scorecards`
   runs the six audits over the new levels and writes the tier. The behaviour
   gate drives every vehicle and kit in a headless page and is 15 to 45 min a
   level; `--behaviour-quick` is a sample and can never earn a tier. Read the
   scorecard's `blocked` rows: each names its cause and the owning script.
4. **The stats site's half.** The viewer's tree is not the whole of a level:
   the stats site resolves a live server's map onto a dossier, a thumbnail and
   kit icons under `tournament-images/`, a different volume path. Run from the
   repo root, for the mod in hand, and publish only the changed files
   (`features/map-dossier/README.md`, "Regenerating"):
   ```bash
   python3 scripts/extract_map_dossiers.py --mods <Install> --force
   python3 .claude/skills/bf1942-map-images/scripts/extract_map_images.py --mods <id> --out ./maps   # skill bf1942-map-images
   python3 scripts/extract_hud_assets.py            # kit icons, per mod
   ```
   The completeness audit (`audit_mod.py --mod <id> --audit completeness`)
   reports a mod whose dossiers lag its baked levels as `site-dossier-missing`.
5. **Publish.** Skill `bfstats-mesh-assets`: `scripts/publish-mesh-delta.py
   models maps --dry-run` and read the count, then the real send, manifests
   last. Other sessions' unpublished work rides along with a tree-wide send;
   when that is not wanted, hard-link exactly your files into a staging root
   (`~/.cache/<name>/{models,maps,textures}`, the textures the glbs point at
   too) and pass `--root`. The publisher refuses a glb without a fresh
   `.glb.gz`. Check live with `?cb=$(date +%s)`: a bare probe caches a 404 at
   the edge for a day.
6. **Record.** The level list and the scorecard tier go in the mod's tracker
   (table below); a defect class fixed on the way goes in the pipeline README's
   regression corpus the day it is fixed, with its guard.

## Done means

* The run's verify steps pass, `v_levels` and `v_static` included, for the
  levels it added. The whole tree is checked by the maintenance pass
  (`verify --mod <Mod>` with no levels) when an exporter or pipeline change
  could have moved levels the run did not touch, or before a whole-tree
  publish.
* `models/mods.json` counts equal the tree (`v_counts`), and the mod's levels
  open at `map.html?mod=<id>&map=<Level>` on a local `serve_viewer.py` with a
  soldier who has hands and a weapon, the level's loading screen, and the
  mod's kits on the deploy screen.
* `v_behaviour_new` passed for the new levels: no open blocker or major in the
  quick behaviour run, and `behaviour_new.pending` in the state file is empty.
* The new levels have a scorecard tier, and the `blocked` rows are either
  fixed or in the tracker with their cause.
* The dossiers and thumbnails exist for the new levels, and what changed is
  on the volume.
* The report says which steps ran, which were up to date, what
  `done-with-findings` found, and what is left.

## Triaging a report on a mod level

The owner play-tests and reports in a sentence ("the kits are missing on Desert
Rose", "the rifle spins on reload", "the tank's MG sounds like a car horn").
Measure before theorising; each row is the tool that turns the sentence into a
finding with a cause, run from `tools/bf1942-models`.

| The report | Measure with |
|---|---|
| Kits missing, vanilla kits, bare-handed soldiers, no loading screen, no thumbnails, bots never board | `python3 mod_pipeline.py verify --mod <id> --levels <Level> --no-gates` (`v_levels`), then `python3 audit_mod.py --mod <id> --audit completeness --levels <Level>` for the owning script |
| A weapon fires the wrong round, a magazine or reload rule is off, a declared word nothing reads | `python3 conformance_weapons.py --mod <id> --levels <l1,l2>`; `python3 census_weapon_words.py --mod <M>` for FireArms words the reader has no branch for |
| A first-person rig spins, drops a part, does not return to the aim | `python3 audit_viewmodel_motion.py --mod <id>`; the fix class is `features/viewmodel-motion-audit` |
| White, magenta, black or untextured objects; floating, buried or stacked placements; silent guns or engines; a sound under another weapon's script | `python3 audit_mod.py --mod <id> --audit textures placement sound models data animation --levels <Level>` |
| A vehicle will not drive, fly or fire; a kit cannot spawn; a flag cannot be taken | `flock /tmp/claude-1000/chromium.lock node audit_behaviour.mjs --mod <id> --levels <Level> --port 5310 --json <out>` (15 to 45 min a level, one Chromium) |
| A gun sounds like a car horn, a drone, a honk | skill `bf1942-mod-extraction` section 11 first: the coherence invariant and its two guards, then `sound_coherence_measure.cjs` |
| A pose or animation reads wrong against the real game | the kit poses are `extract_pose.py --kit-poses` (state rules ANIM-16 and the ledger `ANIM` rows); `features/soldier-locomotion-animation`, `bot-body-animation`; a retail capture or a bf42plus recording settles it (skill `bf1942-server-lab`) |
| A hull placed in or on a building floor jumps, flips or sinks when entered or left (a plane in a hangar) | `python3 audit_mod.py --mod <id> --audit placement` (cause `hull-sunk-in-static`); `node surveys/census_hulls_on_statics.mjs --trees <id> --levels <l>` for what each hull stands on. The rule is `viewer/static-settle.js` (`features/fhswe-mechanics-audit`, item 1) |
| A building looks right close up and streaked, flat or wrong past some distance | its LOD rungs: `python3 surveys/census_lod_chains.py --trees <id>`; a lightmapped mesh keeps LOD 0 alone (ledger LOD-6, `features/fhswe-mechanics-audit`, item 2) |
| The behaviour audit says a gun neither aims nor fires (`veh.gun-no-fire` with `veh.yaw-no-response` 0 -> 0) | Rerun that template alone (`--vehicle <name>`) first. A gun that passes alone was a wreck: an earlier test's round burst on it (203 Hill's Vickers under the 155 mm battery; `surveys/census_rest_fire_neighbours.mjs`). The audit now tests a standing instance and the page refuses a wreck's seat (SEAT-28; `features/fhswe-mechanics-audit`, item 13) |
| A seat spawn shows the kit's weapon, a round selector or a ramp springs back on release, or a selector does nothing at all | `node audit_behaviour.mjs --mod <id> --levels <l> --only spawns,vehicles` (causes `spawn.seat-shows-kit`, `veh.selector-springs-back`, `veh.selector-dead`); `surveys/census_seat_spawns.py`, `surveys/census_held_axes.py`. A gun with no wheels (a towed or emplaced gun's W/S selector) is `surveys/census_springless_held_axes.py`: its model glb lost the lever until 2026-10-15 (`patch_held_axes.py --mod <id>` restores it in place) and its seat never stepped one (`turret-rig.js` `keyAxes`; `features/fhswe-mechanics-audit`, item 12) |
| A gunner's sight missing in one view or on some seats; a mod's own map symbol missing (a dot, the plain arrow) | `surveys/census_seat_sights.py --vehicles`, `surveys/census_minimap_icons.py -v` (`features/fhswe-mechanics-audit`, items 5 and 6) |
| The tank school (`tanks.html?mod=<id>`) shows a mod's tanks with an empty DRIVE table or "not measured" steadiness | the tree's `_shared/tank-school.json` is missing or older than its models or AI data: `python3 mod_pipeline.py run --mod <Mod> --only-steps tank_school --no-gates` (about a second a tank; FHSWEurope's 461 in five minutes), then `scripts/publish-mesh-delta.py maps`. A tank missing from the sheet is named on stderr with why (no glb, not a land drive) (`features/battle-schools/tank-matchup.md`) |
| A seaplane loses hit points parked on the water or sinks; a boat will not leave a dock or shoal it floats over | `surveys/census_seaplanes.py`, `surveys/census_ship_undersides.py`. Only a `hasMobilePhysics 1` part meets the sea (ledger HP-21; the tree's `_shared/part-mobility.json` from `extract_part_mobility.py`, about 15 s, must exist), a hull floats on its `FloatingBundle`s, and a ship grounds on her col0 vertices (`features/fhswe-mechanics-audit`, items 7 and 8). A torpedo bursting at the bow in shallow water is retail: it runs 6.58 m deep (FLOAT-1) |
| A hole or pit in the ground in one game mode only | `surveys/census_mode_cut_covers.py`: a heightmap cut covered only by another mode's statics. Check the level's own `<mode>.con` first: Omaha Charlie sector's CoOp pits are retail data, and the exporter now covers such a cut on purpose (`extract_map.py` `cut_cover_modes`, `scene.json` `objects.modeStatics.cutCovers`; a re-bake of the level) |
| A plane or vehicle rearms or repairs where it should not, or a depot never stops | `surveys/census_held_depots.py`: a depot inside a held object lives only as long as that object, and one authored at or under its own `criticalDamage` burns down (`viewer/supply.js` `heldObjectLife`; `features/fhswe-mechanics-audit` item 9) |
| Bombs or rockets land off their sight, curve or float | `surveys/census_round_attitude.py`; a round's motor pushes along the Engine's own `setRotation`, and one with every part on its centre keeps its launch attitude (`features/fhswe-mechanics-audit` item 10). Measure the impact against the sight from the camera's eye before changing anything |
| What the engine does, before any of the above is "fixed" | skill `bf1942-knowledge`: the ledger row wins; `python3 .claude/skills/bf1942-knowledge/scripts/find.py <words>` |

A defect fixed on the way goes into the pipeline's regression corpus with its
guard the same day (`features/mod-extraction-pipeline/README.md`); a finding
left open goes in the mod's tracker below with its evidence.

## Where each mod's work is tracked

| Tree id | Install folder | Tracker and open issues | Scorecard |
|---|---|---|---|
| `fhsw` | `FHSW` (0.81, chain FHSW -> FH -> bf1942) | `features/fh-fhsw-open-issues/README.md` (FHX, FHV, FHR rows); `features/fhsw-random-kit-items` | `features/mod-extraction-pipeline/scorecards/fhsw.md` |
| `fh` | `FH` | `features/fh-mod-extraction/` (README, AUDIT, BEHAVIOUR, COMPLETENESS, MECHANICS); `features/fh-fhsw-open-issues` | `scorecards/fh.md` |
| `fhsweurope` | `FHSWEurope` (0.84, chain FHSWEurope -> FHSW -> FH -> bf1942; ships its own partial `standardmesh.rfa` and `texture.rfa`) | `features/fhsweurope-extraction/README.md` (fixed, measured and open items with their owners) | none yet |
| `desertcombat`, `dc_final` | `DesertCombat`, `DC_Final` | `features/desert-combat-parity/README.md` (paused 2026-10-07), `bot-desert-combat`, `dc-engine-reads`, `dc-mortar-and-kit-pads`, `con-reader-spellings` | none yet |
| `xpack1`, `xpack2` | `XPack1`, `XPack2` | `features/swrtr-asset-audit`, `features/sw-rtr-behaviour`; never `extract_all --own` alone, the pack tree must hold the whole chain's templates | none yet |
| `eod` | `EoD` | `features/mesh-mod-assets/README.md` (the pilot); parked until the vanilla bot issues close (owner, 2026-09-24) | none yet |
| `bf1942` (vanilla) | `bf1942` | `features/bf1942-parity-round-2026-09-19` is the open list | |

Every mod tree lives at `viewer/models/mods/<id>` and `viewer/maps/mods/<id>`;
vanilla at `viewer/models` and `viewer/maps`. The layout and the registry are
`features/mesh-mod-assets/README.md`. What each extractor reads and the
formats are skill `bf1942-mod-extraction`.

## Traps that cost a day each

* **Level names with apostrophes** (EoD's `charlie_don't_surf`) break a
  `--levels` list spliced into a generated shell script; write the names to a
  file and `mapfile -t`. The pipeline passes them as argv and is safe.
* **A pack or mod tree holds only what the mod adds** unless the models step
  ran over the whole chain. A replay or map on Road to Rome drew no vanilla
  jeep until the pack trees were re-extracted with the chain (2026-10-11).
* **`extract_hud_pack.py --mod M` run directly** writes a complete pack of 135
  inherited PNGs into the mod tree; the `hud` step runs `extract_hud_mods.py`,
  which keeps only what differs from vanilla.
* **A full level re-bake replaces each level directory**, taking with it
  anything another session wrote there from unlanded code. Diff against the
  volume before publishing a re-bake.
* **Inherited levels.** `extract_maps_all.py --mod XPack1` with no `--levels`
  bakes the 23 vanilla levels the pack inherits as the pack's. The pipeline's
  `--all-own-levels` is the mod's own archives only.
* **The same-size manifest.** A `mods.json` whose counts change by equal digit
  width is skipped by the publisher's size compare; publish it with `--hash`.
* **`CreateInvisible` drops the subtree, not just the draw** (fixed 2026-10-14,
  `bf42/assemble.py` `build_node`). A rotational turret or a cannon that is
  `CreateInvisible` took its children with it: FHSWEurope's T-34 and OT-34 drove
  as hulls and the IS-2 had no cannon, HUD or camera. The engine withholds only
  the object's own draw (ledger PHY-24). A glb with the turret or the cannon
  missing is this bug before it is anything else: count the subtree's nodes.
* **An RLE TGA with the origin bit clear reads as stored** (fixed 2026-10-14,
  `extract_loading_assets.py`). PIL flips it; the engine does not. Loading
  pictures, and any art a mod authors as RLE, look upside down under PIL. Check
  the descriptor byte before blaming the art (`bf42/meshtga.py` has the rule).
* **A mod's own partial archives.** FHSWEurope's `standardmesh.rfa` (103 MB) and
  `texture.rfa` (365 MB) are partial; FHSW's `_001` patches hold the rest. Read
  the chain in order, patches first, as `ArchivePool.add_dir` does. A reader that
  opens only the mod's own archives loses the chain's content silently.
* **A plank bridge has no ride surface** (fixed in the viewer, 2026-10-14).
  `viewer/collision-meshes.js` `DRIVABLE_TOP_RE` names the ride surfaces; a
  `longPlanks_m1` deck matched none of them and cars fell through it. A new
  bridge that a wheel drops through is a name gate before it is geometry.
* **Clones take the summer art.** The baked level keeps its own alt-path skins
  (snow on the Soviet side) but the viewer's clones of a registry model use the
  summer copies. Open: `viewer/level-statics.js` `loadPadVariants`
  (`features/fhsweurope-extraction/README.md`, item 6).
* **A spawn's Y is the model origin.** Pad vehicles are not ground-settled, so a
  tank's tracks can sit 0.8 m above the ground. Open:
  `viewer/level-statics.js` around the pad placement (item 7 of the same file).
* **The mod's `ModConfig` may be an uncommitted edit.** `fhsweurope` was added to
  `mod_pipeline.MODS` in the main checkout's working tree only. A detached
  worktree at HEAD does not know the tree; commit the registry before a worktree
  run, or copy the one-line `ModConfig` in by hand.
* **The silent voice fallback.** A soldier with no voice entry plays `voices/us`
  in the viewer, with no warning. A missing nation looks like a wrong nation.
* **Remote-only levels are baked, not missing.** A level whose `scene.glb` /
  `.gz` / `.br` were evicted after publishing (`evict_levels.py`) keeps
  `scene.json`, its `maps.json` row and a `scene.remote.json` marker. The
  pipeline counts it as baked: `--skip-existing`, the outputs counts and
  `v_levels` (`features/mesh-asset-size`, "Local eviction"). Its audits and
  probes skip it with a count, and its first-person paint keeps the published
  row. An exporter fix's blast radius still includes it. The patchers and the
  optimiser cannot touch it and name it on stderr, so for those levels run
  `evict_levels.py restore --mod <id> <levels>` first, or force a re-bake.
  Never "fix" a missing scene by re-baking every level it lists.
* **Maintenance respects what is exported, not what is installed.** Exporting
  levels is the owner's call and is asked for explicitly ("export 10 levels",
  "export all levels"). Every other job, a rebake after an exporter fix, a layer
  patch, a re-extract, a relight, a publish, works on the levels the tree already
  exports and nothing else. A blast-radius scan over the mod's level archives
  finds levels nobody exported; intersect it with `maps.json` before acting. If
  the set you are about to bake or publish is larger than the exported set, stop
  and ask. (2026-10-14: an archive scan re-baked 36 unexported FHSWEurope levels
  and 24 FHSW ones, and they were published; 6 GB live that no page links to. Since imported and completed, 2026-10-15: the incident's lesson is the scoping, not the current state.)
* **A bake registers every level it writes.** `levels` read-modify-writes
  `maps.json`, so a rebake over a wider affected set adds rows for levels nobody
  imported (2026-10-14: 36 FHSWEurope and 24 FHSW). The imported set is the rows
  that carry a `loading` block (FHSWEurope 10, FHSW 70). After a rebake, restore
  the registry to the imported rows before the completion run, and list the
  rest in the tree's feature doc (`features/fhsweurope-extraction/README.md`,
  "Pending imports"). Scope the rebake to what gets tested, or accept that the
  pending levels need the same completion before import.
* **The completion run is not one command.** A bake writes scenes only. The
  rows it registers still need `loading`, `kits`, `loadouts` and `viewmodels`
  (and `manifest` for the counts). Run `run --mod X --from-step kits` after any
  rebake, then `verify`. A killed step stays `running` in the state file; the
  planner treats that as unfinished and may start a full re-extraction, so mark
  the step by hand before a resume, and say so in the state note.
* **The room server reads a level's collision itself** (`server/glb-scene.mjs`),
  not through GLTFLoader. Until 2026-10-15 it read primitive 0 of each mesh
  only and lost half a level's collision triangles (176,247 of 331,495 on
  Operation Da), among them the hangar floor under a P-40. A census or gate
  that runs in node through `server/level-load.mjs` is only as good as that
  reader: compare a node count against the page before trusting a zero.
* **A level script can place a static at 1e22 m** (FHSWEurope tigerpass-1943,
  `italianhouse05_closed_m1`). It stretched the collision index past what an
  array holds and the level never finished loading. `static-index.js` now
  drops a mesh farther than 1e6 m out; a level stuck on its loading screen
  with no console error is this before anything else.
* **Kill a pipeline run by its process group, not its shell.** Killing the
  `sh -c` and `mod_pipeline` processes by name left `extract_models.py` running
  as an orphan under `systemd --user` for an hour (2026-10-14). Its children are
  `/usr/bin/python3` with a forkserver, so name patterns miss them. It wrote
  6,116 model glbs straight into the shared tree, because `extract_all` writes
  there and the copy-with-guard step never ran. Check `ps -o ppid` for orphans
  after any stop, and expect the `.glb.gz` of anything it rewrote to be stale.
* **Soldier animation is baked from a list, not the whole state machine.**
  Models, levels and textures come out of the archives whole, but
  `extract_pose.py` bakes only the `Lb_*` / `Ub_*` states its tables name
  (`STANCE_TRANSITIONS`, `UPPER_ACTIONS`, `LOWER_ACTIONS`, `HIT_STATES`). A
  state the engine plays and the tables miss has no clip in any tree, and
  nothing fails: the replay draws the nearest base gait instead. Until
  2026-10-29 there was no jump, backward run, weapon draw or hit flinch, so a
  jump drew the run and a hurt soldier did nothing (8t224pppqe, BF6's report;
  `features/soldier-locomotion-animation/README.md` section 10). A recorded
  state that draws as something else is a missing table row before it is a
  viewer bug: dump the replay's `anim` table, compare it with the bundle's
  clip names (`gaits/*.gait.glb`), and add what is missing to the table, with
  rates and loop flags read through `bf42/animstates.py`, never typed in. Then
  re-bake the gait bundles in every exported tree. A grip only a level
  declares (FHSWEurope has eleven, fhsw one) is not seen by `--gaits-only`;
  re-bake it through that level's load (`extract_pose.level_rig_context`, then
  `merge_level_gaits`), choosing a level from the tree's `maps.json`.
