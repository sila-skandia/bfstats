# FinnWars extraction

FinnWars 1.92d (finnwarsmod.fi), the Winter War, Continuation War and Lapland
War mod, brought into the map viewer and the play front end so its shared
recordings play on play.bfstats.io.

## Why now

The newest public recording on 2026-11-29 was a FinnWars round:
`bk5xrteput`, "Casemate on finnwarsmod.fi 1.92d" (Jan Paul, 2026-11-28, 1090 s,
10 players, recorder bf42plus 2.0 built Oct 18 2026). The recording itself
carries no mod version, only `"mod":"finnwars"`. The 1.92d comes from the
server's name, which matches the installer's `init.con`
(`game.setCustomGameVersion 1.92d`). No FinnWars tree existed, so the replay
had nothing to draw.

## The install

- `Mods/FinnWars` in the CrossOver `BF1942` bottle, reached through
  `~/.wine/drive_c/EA Games/Battlefield 1942` (a symlink). Installed from
  `finnwars_1.92d.exe`, a Wise installer. CrossOver's command-line `wine`
  could not run it silently (`/s` exits 255 without output), so it was
  installed through its GUI.
- Chain: FinnWars -> bf1942 (`init.con`), 3.2 GB.
- 72 levels in `Archives/bf1942/levels`, most with `_001`..`_003` and `_010`
  patch archives. No level archive is truncated (none is a multiple of 64 KiB).

## Registration

- `tools/bf1942-models/mod_pipeline.py` `MODS`: `ModConfig("finnwars", "FinnWars")`,
  defaults (`--level-all` on).
- `tools/bf1942-models/build_mods_manifest.py`: `MOD_NAMES` and `MOD_INFO`
  (version, URL and info line from the mod's own `init.con`).
- `patch_flag_cloth.MODS` and the API's resolvers already knew `finnwars`.

## Mechanics

`MECHANICS.md` lists the mechanics FinnWars has that retail and our other mods
do not, each with its evidence, our code's state and a test.

## Run log (2026-11-29)

- `mod_pipeline.py run --mod finnwars --all-own-levels -j 14 --no-gates`: all
  72 levels, 266 models (674 MB), 1.6 GB of maps. Models 4.6 min, levels 8.7
  min on the M5 Max. Every verify step passes (`v_outputs` .. `v_harness`).
- `poses_kit` stopped on a division by zero: FinnWars authors upper-body
  states at speed 0. Fixed (`extract_pose.clip_period`, a 1 s hold like
  `clip_timeline`'s; `tests/test_pose.py` `ClipPeriodTest`).
- Boulders, log walls and anti-tank obstacles were not drawn. FinnWars places
  them as bare `ObjectSpawner`s in `StaticObjects.con` (`siirtolohkare2` holds
  `siirtolohkare2_PCO`), and Hanko Peninsula's pads hold a spawner that holds
  the boulder. The bake listed them under `objects.skipped`. Fixed in
  `extract_map.py` (`static_spawner_held`, `_place_static`, and the pad path):
  Cold_Bullet went from 1,184 to 1,328 placements (116 boulders, 28 obstacles).
  The engine stands the held object up at round start; the Casemate recording
  shows `createObject siirtolohkare2_PCO` at t=20.8. The same rule draws FH's
  and FHSW's barbed-wire vehicles on Omaha Charlie Sector (139 and 126 more
  pieces), FHSW's `ActiveBank` objects and FHSWEurope's invisible Gela death-icon
  box. The ten affected exported levels in those trees were re-baked; their
  published `scene.json` is the live one with the new `objects` report, so the
  live generated bot layers (Operation Varsity, Warsaw Uprising) are kept.
- The skis ran away downhill (85 to 335 m/s, `veh.no-steer`). Their hull
  geometry `Kubelwagen_Hull_M1` is `TestiBoxi` at `scale 0.0001`, a mesh with no
  collision, so `collision-meshes.json` dropped it and the drive had no drag
  box. Retail reads the `.sm` header box, unscaled (SM-13, COL-14). Fixed:
  `extract_collision_meshes.py` writes `headerBoxes` for geometries with no
  collision, and `viewer/ship-spec.js` `headerGeometryBox` reads it
  (`tests/test_ground.py`). Honkaniemi and Frozen_Morning now pass. The
  header boxes were added to every tree's live table (vanilla, the two packs,
  DC, DC Final, EoD, FH, FHSW, FHSWEurope, bf1918; GCMOD has none), on top of
  the live file rather than a fresh rebuild: the live tables and a fresh build
  also differ in `rootRadius`, `staticCoarse` and `mobility`, which is other
  work and was not published here.
- Published 2026-11-29: both FinnWars trees, the ten re-baked FH, FHSW and
  FHSWEurope levels, `models/mods.json`, and 2,409 new textures (5.7 GB). The
  Casemate recording `bk5xrteput` plays on play.bfstats.io: FinnWars kits and
  weapons (M27 rifle, SVT-38, PPD-34, AVS-36, DP) and the recorded animation
  states (2,885 in its table) are drawn.
- Data findings (retail draws nothing either): Salla's pads name `snowmobile`,
  which no `.con` declares; Stalingrad's `lighttankspawner`, `ScoutCarSpawner`
  and `PreCache.con`'s `PanzerIV` are single-player leftovers.

## The behaviour gate's findings (2026-11-29)

What the first `v_behaviour_new` run left open, and what each turned out to be:

| Finding | Levels | Verdict and fix |
|---|---|---|
| `veh.no-steer` Kubelwagen (the skis) | 8 | Fixed: the drag box (see the run log). |
| `air.diverges` I-153, I-153p | Crossing_the_River, Invasion_of_Suursaari, Summa, The_Lake, Podporoze | Harness. Released at 1.3 lift-off speeds (36 m/s) the light biplane dives through its first phugoid trough, 263 m in 7 s, and pulls out of it (nose 0.31 up and climbing at 15 s). The verdict's 250 m arm now counts only a fall the hull does not come out of (`audit_verdicts.mjs` `airDiverges`, `tests/test_audit_verdicts.mjs`). All three levels pass. |
| `veh.off-its-pad` Sb-2_autofly | Olonets_Karelia, Raatteentie | Fixed. The unmanned SB-2 has no seat and one `c_ETRocket` engine, which starts itself and pins its own throttle (PHY-20), so in retail it flies off its pad 200 m up; `automaticPitchStabilization` does nothing (GUN-17). The load settle dropped four of five onto the ground and nothing stepped an empty hull. Now `vehicle-instance.js` `selfFlyingRoot` / `VehicleRegistry.launchUnmanned` fly it from its pad on the coasting list with its engine running (`vehicle-wrecks.js` `launchSelfFlyers`), the settle leaves it at its pad (`hull-bodies.js`), and the audit no longer reads it as drifting or off its pad. All five on Raatteentie fly in formation, level, 24 m/s. Its `Bombstrike_Spawner` bomb is no longer drawn welded under the belly (`spawned-craft.js`, `notYetSpawned`; the only such craft in any baked tree); the bomb run itself (ten bombs from 8 s, 1 s apart, MECHANICS.md item 2) is not built. Guards: `tests/test_vehicle_instance.py`, `tests/test_hull_held_craft.py`. |
| `veh.immobile` 203h | Bloody_Trails_to_North | Retail-faithful, accepted: authored to crawl (torque 0.5, differential 0.5, 25 t; 1.9 m/s on flat ground) and both pads stand inside `sandbagu_m1` emplacements. |
| `ship.immobile`, `veh.no-engine-sound` Elco80 | Suomenlahti | Retail-faithful, accepted: the level's own copy comments out the Engine's throttle binding (`rem ObjectTemplate.setInputToRoll c_PIThrottle`), and its `Sounds/` script path resolves beside that copy, where the level ships no sounds (CON-14). |
| `spawn.not-on-ground` | Cold_Bullet `Command_post_Spawn3` | Fixed: the spawn stands on a static face 0.9 mm over the engine's terrain, which the ground probe's 1 mm ray restart stepped over; the resolve's upward contact now counts as ground (`soldier-resolve.js` `settleFeet`, `tests/test_physics.py`). |
| `spawn.not-on-ground` | Vuoksi `New_Control_Point1_Spawn1` | Retail-faithful, accepted: inside a house whose ground floor (72.23) is under the 74 m water, 0.77 m past the swim entry depth. |
| `harness.phase-aborted` | Invasion_of_Tornio | Harness: the deploy screen refuses a spawn between spawn waves, and the audit tried every flag inside the gap after a death. `spawn()` now waits for the wave (`audit_behaviour.mjs`). Both phases run, no finding. |

A second gate pass over the pending levels raised two more, both harness or release effects:

| Finding | Levels | Verdict and fix |
|---|---|---|
| `flag.law-mismatch` Tornio | Invasion_of_Tornio | Harness, shown once the spawn phase ran: every flag but Kemi (at sea) is team 2's, the team-1 tester stood up at one and became team 2, and the stand compared his own flag holding with team 1's law. The flag stand now asks the law for the side he stands on (`audit_behaviour.mjs` `flagPhase`). No finding. |
| `air.diverges` Gloster_Gladiator | Summa | Retail-faithful release, accepted: its ground roll lifted off at 17.3 m/s, so it was released at the 30 m/s floor at 500 m (half the air), and its first phugoid trough reached the ground before the pull-out. From 70 m/s on the other levels it flies (105 m in 7 s, nose -0.15). |

The accepted rows are in `tools/bf1942-models/audit_behaviour_accepted.json`
with their evidence.
