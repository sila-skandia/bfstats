# The level bake in layers (Brief S, 2026-09-24)

A level bake writes `scene.glb` and `scene.json`. Most of `scene.json` is read
straight out of the level's con files and has nothing to do with the geometry,
yet until now the only way to deliver a change to it was a full re-bake: Brief P
changed five control point settings and re-baked every tree, and because the
glb's document `extras` carried the whole report, every `scene.glb` changed and
the publisher sent 2.17 GB of unchanged geometry.

Now `scene.json` is composed of named layers (`tools/bf1942-models/scene_layers.py`).
Each con-derived layer is recomputed on its own by `patch_scene.py`, which
rewrites only that layer's keys in each published `scene.json`. The glb carries
only `{"level": <name>}` in its document extras, so a con value cannot reach it,
and the bake is deterministic, so an unchanged glb is never sent.

## The layers

| Layer | `scene.json` keys (and per-mode keys under `modes.<mode>`) | Side files it writes | Reads |
|---|---|---|---|
| `controlPoints` | `controlPoints`; `modes.*.controlPoints` | none | `<mode>/ControlPoint*.con`, the placed-flag list from `objects.placedControlPoints` |
| `spawns` | `soldierSpawns`, `vehicleSoldierSpawns`, `objectSpawns`; the same under `modes.*` | none | `SoldierSpawn*.con`, `ObjectSpawn*.con`, the template of every object a spawner places and the bundles it adds, found by name wherever declared (`extract_map.TemplateIndex`: ships, DC's buildings and AC-130), `Game/GlobalSpawnGroups.con`, the control points |
| `game` | `gameplayMode`, `combatArea`, `tickets`, `gameTypes`, `briefing`; `modes.*.gameTypes/tickets/combatArea` | none | each game type's script (the level's root `<Mode>.con`, which the server runs; `GameTypes/*.con` says which exist), `Init.con`, `Menu/Init.con`, the chain's `lexiconAll.dat` |
| `environment` | `waterLevel`, `fogColor`, `fogStart`, `fogEnd`, `sunDirection`, `camera`, `lighting` (with `animatedMeshAmbient`, `animatedMeshDiffuseFactor`), `drawDistance` | none | `Init.con`, `Init/SkyAndSun.con`, `Init/Terrain.con` |
| `materials` | `depthWriteOff`, `materialDiffuse`, `alphaBlend`, `alphaLodDistance`, `textureFadeMaxDist` | none | every `.rs` of the level's chain: the object scripts' `Art/` overrides, then the chain's `StandardMesh/`, then the level's own archive, then the other levels' archives for names nothing nearer declares (the order a mesh's shader file is found in, `ArchivePool.add_level_meshes`). `depthWrite false` (ledger DL-8) and the lit materials whose `materialDiffuse` is not white, grouped by colour (DL-9); the `transparent true` materials that also name an alpha test, and each geometry's `alphaLodDistance` where an object script sets one (DL-12), and its `textureFadeMaxDist` likewise (DL-13; 200 m in the viewer where unset) |
| `damage` | `damage` | `<tree>/_shared/damage.json` | `Game.rfa` MaterialManager, the projectile templates |
| `sounds` | `sounds` | new samples in `<tree>/_shared/sounds`; `<tree>/_shared/vehicle-sounds.json` (once per run, when the tree has one) | the level's sound scripts, the vehicles' `.ssc`, `sound.rfa` |
| `ai` | `ai` | `<level>/pathfinding/` | `AI.con`, `AI/*.con`, the placed statics' cover values |
| `heightmap` | `heightmap` (`image`, `dim`, `spacing`, `heightUnits`) | `<level>/terrain/heightmap.png` | the level's `Heightmap.raw` (`load_level`'s `Heightmap`, borrowed terrain included) |
| `terrainMaterials` | `terrain.materials` (`image`, `dim`, `spacing`, `histogram`, `labels`): the one key inside the glb pass's `terrain` block, replaced in place | `<level>/terrain/materials.png` | the level's `Materialmap.raw`, each byte's low nibble (ledger TERR-18), labelled by `Game.rfa`'s MaterialManager |
| `terrainShade` | `terrainShade` (`image`, `dim`, `cell`, `bits`, `bitsBytes`, `shaded`, `ambient`, `fadeTime`, `cullY`, `cullBox`); absent on a level with no shadow bits | `<level>/terrain/shade.png`, `<level>/terrain/shadowbits.png` | `Textures/LightmapShadowBits.lsb`, the `Tx` tiles (DXT1 only, as the client reads them), `Terrain.*` in `Init.con` and `Init/Terrain.con` (ledger DL-10, DL-11) |
| `terrainDetail` | `terrainDetail` (`image`, `repeats`); absent on a level with no detail texture | `<level>/terrain/detail.png` | `GeometryTemplate.detailTexName` in `Init/Terrain.con` and the file it names (ledger TERR-15). A named texture the archives do not hold is warned about. The geometry pass keeps only `terrain.detail`, a yes or no; a tree baked before 2026-10-12 carries the image under `terrain.detailTexture`, which the viewer still reads |
| `meshCull` | `meshCull`, by lower-case geometry name: `cullFactor`, `scale` (the largest component), `lod0`, each only where a script moves it off the constructor's; every geometry that is no StandardMesh as `{kind}` | none | the level's object library (`GeometryTemplate.cullFactor`, `scale`, `setLodDistance 0`). What retail's small-mesh cull reads that the glb does not carry (`features/mesh-lod-chains`, "Retail's small-mesh cull"); a level without the key keeps the plain distance swap and no cull |
| `collisionGroups` | `collisionGroups`, by lower-case template name: the `addToCollisionGroup` mask of every template that joined a group | none | the level's object library (`con.ObjectTemplate.collision_groups`, ledger FF-2). A round flies through a part whose mask has `c_CGProjectiles` (barbed wire, fences, palms; `features/barbed-wire-parity`, "Rounds fly through wire"); a level without the key has every part stop a round |
| `fireOnce` | `fireOnce`, a list of lower-case `FireArms` template names | none | the level's object library (`ObjectTemplate.fireOnce 1` on a `FireArms`; a `HandFireArms` is left out). One round a press (ledger GUN-22): the horns, vanilla's Elco80 and Type38 torpedoes, Desert Combat's artillery calls. `viewer/gun-groups.js` latches a seat gun named here; a glb baked since 2026-11-10 also says it in its own `fireArms.fireOnce`, and this list is what reaches a tree baked before |
| `scene` (full bake only) | `level`, `worldSize`, `terrain`, `objects`, `skybox`, `sky`, `water`, `envmap`, `lensFlare`, `minimap` | `scene.glb`, textures, lightmaps, sky, water, minimap | everything the geometry needs |

`controlPoints` implies `spawns`: an object spawn's `controlPointIndex` is the
nearest flag within `max(60, 4 * radius)`, and a soldier spawn's `team` is the
flag whose `spawnGroupId` matches its group. `patch_scene.py` recomputes it
alongside; nothing is written if it did not move.

A change of a level's mode SET (a new `Ctf/` directory) rebuilds `modes`, so it
needs `--layer controlPoints spawns game` together; the tool refuses otherwise.

## Which change goes where

| The change | Files it reaches | Command |
|---|---|---|
| A control point setting the glb does not draw (`timeToGetControl`, `radius`, `team`, the capture law's fields) | each level's `scene.json` | `patch_scene.py --layer controlPoints --mod M --all` |
| Soldier spawn points, their groups, `OnlyForAI` / `OnlyForHuman`, ship deck spawns | `scene.json` | `--layer spawns` |
| Tickets, game types, combat area | `scene.json` | `--layer game` |
| Which files a game type's script runs (a CoOp layer composed from two directories) | `modes.<type>.*` AND the glb's per-mode node tags | full bake of the levels whose composed layer moved (the 2026-09-27 root-script change: all 6 XPack1 levels, 5 XPack2) |
| Fog, sun, lighting, draw distance. The fog range is the client's after the scripts have run in order (ledger FOG-4), not the words as written | `scene.json` | `--layer environment` |
| The terrain's detail texture (the ground's grain up close) | `scene.json` + `terrain/detail.png` | `--layer terrainDetail` |
| Which `.rs` materials write no depth (`depthWrite false`) | `scene.json` | `--layer materials` |
| A `.rs` material's `materialDiffuse` (the scale of its sun term) | `scene.json` | `--layer materials` |
| Which materials blend up close, a geometry's `alphaLodDistance` | `scene.json` | `--layer materials` |
| Where a `textureFade` doorway plane turns solid, a geometry's `textureFadeMaxDist` | `scene.json` | `--layer materials` |
| A geometry's `cullFactor`, `scale` or `setLodDistance 0` (when a small mesh stops being drawn, `StandardMesh_selectLod`) | `scene.json` | `--layer meshCull` |
| Which templates joined which collision group (`addToCollisionGroup`): what a round flies through | `scene.json` | `--layer collisionGroups` |
| The shade an unlightmapped static takes from the ground (`Terrain.ShadowAmbient`, the shadow bits) | `scene.json` + `terrain/shade.png` + `terrain/shadowbits.png` | `--layer terrainShade` |
| The MaterialManager tables, the projectile table (the proximity fuse, `timeToLive`) | `_shared/damage.json` + each `scene.json` | `--layer damage` (one level per mod is enough for the shared file) |
| Vehicle engine and weapon sounds, ambience, the flag flap | `scene.json` + new samples + `_shared/vehicle-sounds.json` | `--layer sounds` |
| The strategic AI scripts, search maps, cover values | `scene.json` + `pathfinding/` | `--layer ai` |
| The terrain the colliders stand on (`terrain/heightmap.png`, every sample, drawn patch or not) | `scene.json` + `terrain/heightmap.png` | `--layer heightmap` |
| The terrain's material ids (what a ground hit, a wheel's friction and the combat area's material 7 read) | `scene.json` `terrain.materials` + `terrain/materials.png` | `--layer terrainMaterials` |
| Anything drawn or placed: a flag's or a spawner's position, which vehicle a spawner makes, which modes a placement is in, whether a flag is drawn at all, a static, the terrain, textures, the exporter (`bf42/gltf.py`, `assemble.py`, `rs.py`) | `scene.glb` and its side files | full bake: `extract_maps_all.py --mod M` |
| The statics a mode script places beyond `StaticObjects.con` (`GameType.objects` -> `union_mode_statics`: Secret Weapons' `AdditionalStaticObjects`) | the glb (the nodes, tagged `extras.modes`) and `objects.modeStatics`; their emitters' `sounds.areas[].modes` and cover values ride the `sounds` and `ai` layers | full bake of the levels that have any: in vanilla and the two packs, XPack2's Hellendoorn, Kbely_Airfield, Mimoyecques and Telemark (`features/mode-script-statics/`) |
| An ObjectSpawner's respawn window | `scene.json` (`objectSpawns`) AND the glb (the spawner node's `extras.spawner`, which `viewer/vehicle-wrecks.js` prefers) | full bake |
| The water level | `waterLevel` AND the water mesh and depth map | full bake |
| The reflection cube (`envmap`, and `skybox` where the level has no sky mesh): `sky/<face>.png` from the `.rcm` that `ShaderManager.setTextureParam envmap` names, its faces resolved through every level archive of the chain | `scene.json` + `<level>/sky/` | `patch_sky.py --mod M --all` (a second a level; only levels whose `envmap` is null unless `--force`). Part of the `scene` layer otherwise: a full bake writes it too (`features/level-reflection-cube-and-water-depth/`) |
| The EffectBundles a level's own scripts declare (a ruined objective, Battle of Britain's dish scrap), or the effect bake itself (`bake_effect_library`, `bf42/effects.py`) | `<level>/effects.glb` + `effects.report.json`, `<level>/effects.sounds.json` with its samples in `_shared/sounds`, and the level's `maps.json` row (`effects`, `effectSounds`) | `extract_effects.py --mod M --levels` (seconds a level, optimises what it wrote; `features/level-effects/`). Not a scene layer: a full bake neither writes nor removes it, and `extract_maps_all.py` keeps the row keys and the files they name |
| The tree's shared collision file (`extract_collision_meshes.py`: a mesh, a geometry alias, a part's mobility, group or root radius), or what a level stands up: the templates it places, spawns or flies (statics, flags, spawners, a random child's `<name>1..N`), the geometries its bake's nodes carry, and the models the page parks with it at the load (its pads' vehicles, what its guns' rounds stand up) | each level's `<level>/collision-meshes.json` (the share of `_shared/collision-meshes.json` those reach) and its `maps.json` row (`collision`) | `extract_level_collision.py --mod M` after the shared file and the bake (the pipeline's `level_collision` step; it reads a level's bake and models from the tree, else from the live site; `features/replay-performance`, "A phone's memory"). Not a scene layer: a full bake neither writes nor removes it. A level whose file is stale reads the shared file for a mesh the file lacks (`viewer/collision-table.js`), but not for one it carries whose parts moved: re-run it after every shared re-extract, and after a re-bake or model re-extract that changes what a level places or parks |
| A placed object's armour block (`extras.armor`: hit points, tiers, the after-death clock's `timeToLiveAfterDeath` words) | the placed node in `scene.glb`, and the model glbs | full bake, and the model extract; a spawned object's block rides its effects glb (`extract_effects.py`) |
| A template a game type's script reopens (`ObjectTemplate.active <hull>` then `addTemplate`, a speed, an armour word): the library reads the default layer's reopened blocks after the mod's `objects/` (ledger LOAD-9, `bf42/level.py` `mode_template_edits`). FHSW's ObjectiveMode ships gain the depot that holds the round open this way | every placed node of that template in `scene.glb` | full bake. Baked with it: FHSW's Monster des Stahles (2026-10-12). Not re-baked: the other 119 FHSW levels whose mode scripts reopen a template, which still play their hulls as the mod's `objects/` declares them. Vanilla and the two packs reopen nothing the library reads, so their trees are as they were |

Rule of thumb: if the viewer draws it, it is in the glb; if the viewer only
reads it, it is a layer.

`--mod` takes `bf1942`, `XPack1`, `XPack2` and `EoD` (parked: accepted, not run
in this brief). `--all` takes the levels that already have a `scene.json` in the
tree, so a pack's tree is never widened with the vanilla levels its archives
inherit. The old names still work: `patch_ai_extras.py` is `--layer ai`,
`extract_map.py <L> --sounds-only` is `--layer sounds` (now the whole `sounds`
block, not only `sounds.vehicles`), `extract_map.py <L> --damage-only` is
`--layer damage`.

Then publish with `scripts/publish-mesh-delta.py maps --hash`: a layer patch
often keeps a file's length (`10.0` -> `20.0`), which the size compare cannot
see.

## The mod's vehicle sound table (2026-09-27)

`sounds.vehicles` answers only for the templates the level's own spawners
place. A round replay shows whatever the server spawned: the MoonGamers Midway
recording's Elco80 and Type38 PT boats, their rafts, Kubelwagens,
`Stationary_mg42`s and a B17 had models and no sound. `<tree>/_shared/vehicle-sounds.json`
is `{"mod", "vehicles": [...]}`, one `sounds.vehicles` entry per vehicle
template of the whole mod chain (the model catalogue's land, air, sea and
emplacement templates, every template a level's ObjectSpawner names, and the
hulls those carry on spawners of their own), made by the same
`extract_map.extract_vehicle_sounds`, with the same `../_shared/sounds/x.mp3`
paths. `template` is the declared name; match it case-insensitively. A
template a level declares in its own archive (Battle of Britain's Ju88A, Coral
Sea's carriers, vanilla Caen's Pak40) is left to that level's `scene.json`,
and a pickup kit a spawner lays down (XPack2's `GermanElite_*`) is no hull.

    python3 tools/bf1942-models/extract_vehicle_sounds.py --mod bf1942   # or XPack1, XPack2

`patch_scene.py --layer sounds` refreshes it once per run when the tree has
one, and `extract_maps_all.py` writes it after its levels, so it moves with the
levels' entries: every entry of a global hull a level places equals that
level's (`tests/test_extract_vehicle_sounds.py`; 358 vanilla, 462 XPack1 and
486 XPack2 level entries compared equal on 2026-09-27). Vanilla has 64 entries
(893 KB), XPack1 73, XPack2 81; XPack2's `Jetpack`, `ParatrooperSpawner` and
`Wasserfall` have no engine or gun script.

## Timing (vanilla, 23 levels)

Measured 2026-09-24 on the workstation, a fresh bake into a scratch tree and
then each layer patched over it (`--all`, one process, levels in sequence):

| Operation | Wall time | Writes |
|---|---|---|
| Full bake, `extract_maps_all.py -j 8` | 543 s (9 min) | 1.3 GB: every glb, texture, lightmap, report |
| `--layer controlPoints` (with `spawns`) | 1.3 s | only the `scene.json` files whose keys moved |
| `--layer spawns` | 1.3 s | same |
| `--layer game` | 0.8 s | same |
| `--layer environment` | 0.8 s | same |
| `--layer damage` | 6.6 s | `_shared/damage.json` if it moved, plus the reports |
| `--layer sounds` | 7.8 s | reports; a sample that is new costs one LAME transcode (about a second) on top |
| `--layer ai` | 4.9 s | reports, `pathfinding/` files that moved |
| `--layer all` | 9.0 s | all of the above |

Since 2026-10-19 the optimise step after a bake also writes a `.glb.br`
beside every scene the bake changed (brotli q11, roughly 2 s per MB of glb,
parallelised by `-j` like the rest; an unchanged scene costs nothing --
`features/mesh-asset-size`, phase 2b). A layer patch touches no glb, so it
still costs none of this.

All eight patch runs over that fresh bake wrote nothing (0 of 23 files): the
bake and the patch agree on every layer of every vanilla level. The same bake's
23 `scene.glb` files match the live tree's byte for byte in the binary chunk
and in every glTF key except the document `extras`, which are now just the
level name. So the first full-bake publish after this change sends every glb
once (the extras shrink); after that an unchanged glb is never sent.

## How the patch stays confined

* `patch_scene.py` checks the file re-dumps to its own bytes with `indent=2`
  before touching it (all 38 vanilla and pack reports do), replaces only the
  layer's keys in place, and writes nothing when the text is unchanged.
* A control point's `visible` is `template visible and placed in the glb`. The
  placed set comes from `objects.placedControlPoints` (written by every bake
  since this change) or, for an older bake, from the entries it already marks
  visible. A flag the con newly makes visible is a new placement, and the tool
  warns that it needs a full bake.
* The full bake computes its report through the same layer functions, from the
  same pools. `tests/test_scene_layers.py` bakes Berlin twice and pins: the two
  bakes byte-identical (glb included); the glb extras hold only the level name;
  every layer patched back over the bake changes no byte; each layer, set to a
  stale value, is patched back to exactly the bake's bytes; a synthetic change
  (`AxisBase_1_Cpoint timeToGetControl 10 -> 20` in a scratch copy of the
  install, via a `Berlin_999.rfa` patch archive written by `bf42/rfa.write_rfa`)
  changes only `controlPoints` and `modes.Conquest.controlPoints`, leaves the
  file the same size, and the publisher's dry run lists only that `scene.json`.

## Determinism

Two concurrent bakes of Berlin and of Wake (separate processes, so different
`PYTHONHASHSEED`s) were byte-identical in every file, and a fresh bake of Wake
matched the live tree's `scene.glb` byte for byte. So the glb bake was already
deterministic: no timestamps, temp names or hash-ordered sets reach it (writes
go through `os.getpid()` temp names that are renamed away; archive and level
lists are sorted). The one source of glb difference between two bakes of the
same geometry was the report embedded in the glb's document extras, which is
what made Brief P's five fields a 2.17 GB publish. That is gone.

## Found while doing this

* The live vanilla tree's `ai` block is behind the code on 19 of 23 levels: it
  lacks `ai.searchTypes` (added to `bf42/ai_level.py` after the tree was last
  patched). `patch_scene.py --layer ai --mod bf1942 --all` delivers it; not run
  here, since the brief confined writes to the no-op control point patch.
* Between 298b1cd1 (2026-10-01) and the LOAD-8 fix (2026-10-06) the object
  library dropped every `/ai/` script, so `--layer ai` and any full bake wrote
  `ai.coverValues` empty (El Alamein 26 -> 0) and `extract_loadouts.py` lost
  the bots' weapon AI. Every `coverValue` and `weaponTemplate` is in such a
  script, and the engine runs them on an AI level, which the viewer's game is
  (`extract_models.load_order`). A bake or `--layer ai` patch made in that
  window needs re-running; `tests/test_ai_cover_values.py` pins the count.

## The heightmap layer (2026-10-07)

The viewer's colliders (the page's `level-terrain.js`, the headless runner,
the room server) built their height lattice off the drawn terrain tiles, so a
patch the bake does not draw had no ground: the sea floor of 41 of the five in-scope trees' 167 levels
(Midway 240 of 256 patches, Guadalcanal 192, Tobruk 182), and a hull on the
bed that reached one was lifted onto the sea. The engine collides against the
whole heightmap. The `heightmap` layer writes it whole:
`terrain/heightmap.png`, the u16 samples as RGB (high byte red, low byte
green, each scan line PNG filter Up; Guadalcanal 232 KB, Midway 41 KB,
Medina Ridge 60 KB), and `scene.json` `heightmap` with `dim`, `spacing` and
`heightUnits` (`256 * yScale`). The viewer's `heightfieldFromSamples` rounds
`raw / 65535 * heightUnits` to float32 as the glb does, so where a tile is
drawn the lattice is the tile snap to the bit; a tree without the layer falls
back to the snap (`features/viewer-ground-hull-collision`, "Terrain contact,
2026-10-07").

It is a layer rather than part of the `scene` bake because nothing drawn
moves: about a second a level, no glb touched. The full bake writes it too
(`scene_layers.compute` runs every layer), last in `REPORT_ORDER`, so a tree
patched now and its next full bake put the key in the same place.
`tests/test_scene_layers.py` bakes Berlin and patches every layer back over it
(the heightmap among them: nothing moves); `tests/test_terrain_heightmap.py`
pins the PNG and the lattice.

To deliver it, every tree:

    cd tools/bf1942-models
    for m in bf1942 XPack1 XPack2 DesertCombat DC_Final; do
      python3 patch_scene.py --layer heightmap --mod $m --all
    done
    # EoD (241 levels, parked) and FHSW (263) have level trees too; the
    # other mod trees hold only _shared
    python3 ../../scripts/publish-mesh-delta.py maps --hash

The `--mod` spelling is the game's folder name (`tree_for` lower-cases it for
the tree).

## The terrain materials layer (2026-10-28)

The server keeps four bits of each `Materialmap.raw` byte (ledger TERR-18),
and the bake shipped the whole byte, so a sample above 15 read as an id no
MaterialManager row has. `terrainMaterials` writes `terrain/materials.png`
with each byte's low nibble and the `terrain.materials` block (histogram and
labels) beside it; the full bake runs it like any other layer, so the glb
pass no longer writes the block itself. It is the only layer that owns a key
inside another (`"terrain.materials"` in `LAYERS`): `merge` and `compose`
replace the child and keep the rest of `terrain` and its order.

Census of the exported levels (rows of each tree's `maps.json`; FHSW and
FHSWEurope rows with a `loading` block), samples whose byte is above 15:

| tree | levels | levels that change | samples |
|---|---|---|---|
| bf1942, xpack1, xpack2, fh | 24, 29, 32, 10 | 0 | 0 |
| fhsw | 140 | crete-1941 2120, soletschnogorsk-1941 76, fht_operation_dracula-1945 1 | 2197 |
| fhsweurope | 275 | the same three, and fht_storm_of_steel 4 | 2201 |
| desertcombat, dc_final (not patched) | 35, 48 | dc_medina_ridge 607 | 607 |
| eod (parked, not patched) | 239 | badmoonrising, eclipse, hill937, hill937-night, khe_sanh, we_were_soldiers_once | 1,131,560 |

On crete-1941, 1883 of the samples become material 7, the combat area's
"outside" (CA-5). Patched and published 2026-10-28: the seven FHSW and
FHSWEurope levels (`patch_scene.py --layer terrainMaterials --mod FHSW
--levels ...`, the same for FHSWEurope; 14 files through
`publish-mesh-delta.py maps --root <staging> --hash`, checked live with
`?cb=` and sha256). Not patched: Desert Combat's Medina Ridge and EoD. EoD's
eclipse and hill937 are 0x77 almost everywhere, which the server reads as
material 7 inside a 2048 m combat area: by the binary that bleeds a soldier
on 79 % of eclipse. That is surprising enough to check on the lab before EoD
is patched (EoD is parked). No `.con` in EoD's archives sets
`materialToGiveDamage`.

`tests/test_terrain_materials.py` transcribes the server's packing and read
and checks the decoder against it, and the nested merge.
