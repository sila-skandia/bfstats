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

## Open

Behaviour gate (`v_behaviour_new`, `--quick`) majors still open after the fixes
above, with what is known:

| Finding | Levels | What is known |
|---|---|---|
| `air.diverges` I-153, I-153p | Crossing_the_River, Invasion_of_Suursaari, Summa, The_Lake, Podporoze | Alone too: hands off at full throttle from 36 m/s it falls 263 m in 7 s, nose 18 deg up. The drag box is the header box (8.3 x 2.2 x 4.5 m). Engine 0.5 m above the root (FHX-47's pattern pitches the nose down, this one comes up) |
| `veh.off-its-pad` Sb-2_autofly | Olonets_Karelia, Raatteentie | The unmanned rocket-pushed SB-2 (MECHANICS.md item 2); not built |
| `veh.immobile` 203h | Bloody_Trails_to_North | 1.9 m/s top speed on flat ground in node (`census_ground_drive.mjs`); 0.2 m/s on the level |
| `ship.immobile`, `veh.no-engine-sound` Elco80 | Suomenlahti | Not looked at yet |
| `spawn.not-on-ground` | Cold_Bullet `Command_post_Spawn3`, Vuoksi `New_Control_Point1_Spawn1` | The spawn is on the terrain among trench (`jhauta_*`) and log-wall statics; the soldier neither falls nor sinks but is never grounded |
| `harness.phase-aborted` | Invasion_of_Tornio | The tester's respawn is refused |
