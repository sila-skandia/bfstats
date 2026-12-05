# Community maps

A community map is a level made for the stock game, not for a mod: its
archive goes in vanilla's `Mods/bf1942/Archives/bf1942/levels/`, it binds the
vanilla kits and vehicles, and its `Menu/Init.con` says `game.setMapId
"BF1942"`. The viewer lists such levels under their own entry in the Custom
Game picker, **Community Maps**, instead of mixing them into vanilla's Instant
Battle list.

## How it works

Community Maps is a *view* of vanilla's tree, not a tree of its own.

* **The bake** is vanilla's: `extract_maps_all.py --levels <level>` writes
  `viewer/maps/<level>/` and a row in vanilla's `maps.json`, like any vanilla
  level. `mod_pipeline.py` has no vanilla config; the extra artefacts it
  writes for a mod (kits, loadouts, rigs, voices) are vanilla's already.
* **The menu row**: `extract_menu_layout.py` (vanilla) re-reads the levels
  folder, so its `menu-levels.json` gains the level's title, teams and
  thumbnail (`thumbnails/<level>.png`, the map's own menu art).
* **The registry**: `build_mods_manifest.py` writes a `community` row in
  `models/mods.json` whenever vanilla's `maps.json` holds a level outside
  `RETAIL_LEVELS` (the 23 a 1.61 install ships). The row has vanilla's paths,
  `tree: "bf1942"`, `levels: [...]`, counts on the Maps tab only, version
  1.61, `https://bfstats.io` and the stats site's sigil as its icon
  (`viewer/icons/mods/community.png`, from `ui/src/assets/clippy_my_boi.webp`).
  Vanilla's Maps count leaves the community levels out.
* **The pages** (`viewer/mods.js`):
  * `treeOf(mod)` is the tree an id reads: the HUD pack, menu theme,
    background movie and music, and the vanilla checks use it, so the view
    looks exactly like vanilla.
  * `menuLevels(mod, mods, rows)` filters a menu list: the view keeps only its
    `levels`, and vanilla drops the levels a view claims. Instant Battle
    (`play/skirmish.js`) and Create Game (`play/multiplay.js`) use it.
  * `map.html` does not filter. It loads any level in its tree, which a
    recording of a community map needs: the game records it as `bf1942`.
  * `trees(mods)` drops views from the recording level lists
    (`recording-inspect.js`, `replay-open.js`), whose levels are already in
    vanilla's list.

## Adding one

```bash
cp <map>.rfa [<map>_003.rfa] "$HOME/.wine/drive_c/EA Games/Battlefield 1942/Mods/bf1942/Archives/bf1942/levels/"
cd tools/bf1942-models
python3 extract_maps_all.py --levels <map> -j 4    # from a clean worktree at HEAD
python3 extract_menu_layout.py                     # the menu row and thumbnail
python3 extract_loading_assets.py --mod bf1942 --levels <map>   # loading block + the map's own picture
python3 extract_loadouts.py --maps viewer/maps/maps.json --delta  # the level's kits row
python3 extract_viewmodel.py --mod bf1942 --maps viewer/maps/maps.json \
  --level-skins-only --delta --out viewer/models/viewmodels   # its first-person and pad paint
python3 build_mods_manifest.py                     # the community row
```

The kits a community map deals are vanilla's, but `loadouts.json` is keyed by
level: a level with no row there deals the page's fallback kits. Strasbourg
had none until 2026-10-21 (`audit_mod.py --mod bf1942 --audit loadouts`,
`loadout-level-missing`); `--delta` reads only the levels the file lacks.

`extract_maps_all.py` writes the scene only. The `loading` block in
`maps.json` (title, picture, music) comes from `extract_loading_assets.py`,
which reads the level's own `Menu/Init.con` `game.setLoadPicture`. A row
without one loads behind the page's fallback picture (Omaha's): Strasbourg
did until it ran, though its archive ships `Menu/Texture/Load/strasbourg.tga`.
Run it with `--levels`: a full run also rewrites vanilla's shared loading
chrome and music, and its MP3 transcode is not byte-stable.

`extract_maps_all.py` paints the scene with the level's own textures (its
`Texture/` folder and its `textureManager.alternativePath` list, ledger
LOAD-3), but what the page mounts at run time over the scene (the arms and
cockpit rigs, the soldiers, a pad's vehicle that drives off) is painted by the
skins pass: `viewmodels/skins.json` and `skins/<level>.skin.glb`. Until
2026-11-29 the recipe above had no skins step, and none of the 77 community
levels had a row (`skins.json` `considered` held the 23 retail levels): the
Spitfire at 7:17 of a Strasbourg replay (wj6jp56xzw) had a green camouflaged
outside, from Strasbourg's own `Texture/spitfire_a.dds`, and the vanilla tan
wing root inside its cockpit (T-0012.3). The pass reads the level's archive
from the install and its scene, rigs and soldiers from the local tree
(`expected_level_skins`), so it runs where the level was baked, with the
archive still in the levels folder. Strasbourg's row was built on 2026-11-29
from its archive through an overlay of the install (the archive linked into a
copy of the levels folder, `--game-dir` at the copy) over a header-only stage
of the live vanilla tree, which reproduced the live Berlin, Caen, Battle of
Britain and El Alamein rows exactly: six entries, its own `spitfire_a` and
Pak40 set. The other 76 were decided the same way, their archives linked in
from `community-mappack-by-michaels/`: all 76 read, and 17 repaint something
a page mounts (Giza, Koh, Highway Tampa and the jeep races from
`Texture/Africa`, BerlinJeeps from `Russia`, Oahu and King of the Hill from
`Pacific`, the rest from their own folders: Bomberfight's cockpits, the
stunt maps' first-person Willys). `skins.json` now considers all 100 rows of
the vanilla tree and carries 36.

A `_003.rfa` beside the level is a patch archive. The game, and the bake, read
it over the base archive (Strasbourg's replaces Conquest's spawners).

## Levels

| Level | Source | Added | Published |
|---|---|---|---|
| strasbourg | `Strasbourg Fix 28-12-2021.zip` plus `strasbourg_003.rfa` (Conquest spawner patch) | 2026-10-20 | 2026-10-20 |
| 76 levels, listed below | `community-mappack-by-michaels/` (78 archives) | 2026-11-09 | 2026-11-09 |
| strasbourg_day_two | `Strasbourg Day Two/strasbourg_day_two.rfa` (2024-09-03 release, renamed from `strasbourg_day2.rfa`) | 2026-12-05 | 2026-12-05 |
| strasbourg_day_three | `Strasbourg Day Three/strasbourg_day_three.rfa` (2024-09-03 release) | 2026-12-05 | 2026-12-05 |

The michaels pack holds 78 archives. `Invasion_of_the_Philippines.rfa` is
byte-identical to retail's (same SHA-1) and was left out, and
`shigaisen_A_001.rfa` is a patch to `shigaisen_A`. Every other archive is one
level with `game.setMapId "bf1942"`. Nine of them carry single-player data and
so also show in Instant Battle: `a_sliver_of_hope`, `attack_on_pearl_harbor`,
`berlinjeeps`, `giza`, `highway_tampa`, `makin_atol`, `oahu`, `tiger_ace`,
`xhaos_kart_race`. 24 deal their own copies of vanilla kits (`levelKits` in
`loadouts.json`).

`_o_jka__`, `_o_jka__big`, `a_sliver_of_hope`, `air_attack`, `arena_tl`,
`attack_on_pearl_harbor`, `beinbrekkbakken`, `berlinjeeps`, `bomberfight`,
`bomberfight_big`, `bowling_for_bad_guys`, `densloe_practice`,
`downhill_to_the_beach_two`, `dsfootball`, `giza`, `happy_saint_patrick_s_day`,
`highway_tampa`, `hop`, `jeep_bowl`, `jeep_only`, `jeep_race___`,
`jeep_racing`, `jeeprace`, `kingof_thehill`, `knife_championship`,
`knife_fight`, `koh`, `long_hurdles`, `makin_atol`, `matrix`, `oahu`,
`omaturi_channel_air`, `omaturi_channel_airmini`,
`omaturi_channel_battleship`, `omaturi_channel_cannon`,
`omaturi_channel_knife`, `omaturi_channel_sniper`,
`omaturi_channel_sniper_day2`, `omaturi_channel_submarine`,
`omaturi_channel_tank`, `parcours_challenge`, `parcours_challenge_simplified`,
`quest_for_adventure`, `rallyrace`, `rennpiste_gebirge`, `shigaisen_a`,
`shigaisen_b`, `shigaisen_c`, `shigaisen_d`, `shigaisen_g`, `short_hurdles`,
`sniper_challenge`, `tank_bowl`, `tanquilizer`, `team_liberation_air_race`,
`the_airport`, `the_bridge`, `the_corridor`, `the_dungeon`, `the_fortress`,
`the_maze`, `the_room`, `the_street`, `the_street_day2`, `the_street_g`,
`tiger_ace`, `tl_plane_training`, `tl_race`, `tsukuba_circuit`, `umi`,
`umi_s`, `up_and_down`, `vxf_stunts_one`, `waterworld`, `xhaos_kart_race`,
`xhaos_lake`.

Findings from the bake, all in the maps' own data:

* `umi` and `omaturi_channel_submarine` place no statics (`objects.placed`
  0): they are open sea, and their ships are the levels' own vehicle templates
  laid by 24 and 20 object spawners.
* Unresolved templates are mostly ambient-sound objects whose samples bake
  through the sounds path anyway (`happydaysde*`, `PHSiren`, `cricket`). The
  rest name nothing the archives declare: `Coastline` (berlinjeeps, oahu),
  `AlliedBase`/`AxisBase` (both parcours levels), `pyramidbase` (giza),
  `iraq_flag`/`us_flag` (shigaisen_g).
* A few textures are missing: an empty `texture/` name, `sherW2_f`,
  `B17Win_L`, `RUBBLE_5`, `it_house01_rubble`, `pf_w2_r`.

### The behaviour pass (2026-11-09)

`audit_behaviour.mjs --quick` over all 76 levels tested 345 vehicles, 742 kits
and 647 spawn points. It ran two levels at a time against a local
`serve_viewer.py` in remote mode, from a worktree whose `viewer/maps` was the
published bake. On the GPU (`gpu_args.mjs`) a level takes 12 to 150 s, and the
whole pass took 31 min. Fixed on the way:

* **Jeep_Racing's jeeps could not be driven.** The level's own Willy writes
  `setEngineType c_ETcar`, and every reader compares `c_ETCar`, so the page
  took the driver's seat, which carries the level's boost guns, for a gun seat.
  `bf42/con.py` now stores the engine's own spelling (`ENGINE_TYPES`; an
  install-wide scan found no other level spelling a known type another way).
  Re-baked and republished.
- **vxf_stunts_one's terrain failed to compile.** The level names an empty
  terrain texture, so some patches bake with no `map`, and the detail layer
  (`level-shading.js` `bindTerrainDetail`) referenced `vMapUv` on them. Those
  patches now keep their colour without the detail.

What stays open is the maps' own data, not ours:

* High spawns that fall: sniper_challenge's Axis base is a
  `setSpawnAsParaTroper 1` sky drop at 721 m, and the audit's tester never
  opens a parachute, so his kits read as no fire and no reload.
  quest_for_adventure, vxf_stunts_one's `deep_base`, The_Dungeon and
  Omaturi_Channel_Airmini's air-start point stand where the author put them.
- Vehicles placed off anything (`veh.off-its-pad`): waterworld's rafts 190 to
  290 m under the sea, sniper_challenge's B17s at 747 m, vxf_stunts_one's
  Corsairs between stacked bridges. Physics drops them in retail too.
- Silent engines: Pearl Harbor's own `Enterprise` declares no engine sound, and
  beinbrekkbakken's own KettenKrad loads `Sounds/KettenKradEngine.ssc`, which
  its archive does not ship.
- `veh.no-steer`: a vanilla KettenKrad (downhill_to_the_beach_two) and Willy
  (sniper_challenge) turn less than a degree in 2.5 s on those levels' ground.
  Both turn elsewhere, so this is the levels' surfaces and slopes.
- `veh.gun-silent`: shigaisen_g's Elco80Raft "guns" are boosts (`dbsjumper`,
  `dbsNO2`) with no sound.
- Bots stall on Oahu and XhAOS_KART_RACE. Most other levels ship no AI data,
  so retail puts no bot on them either (`bots.no-ai-data`).

A spawn that "does nothing on Done" was reported on Attack on Pearl Harbor.
It did not reproduce on the live site by the map link (both sides, Conquest),
by Instant Battle (CoOp with bots, Done and Enter), or in the pass (10 kits on
both sides). Open until it is seen again.

## Strasbourg Day Two (2026-12-05)

A separate level from `strasbourg`, not a patch to it: its own folder
(`bf1942/levels/strasbourg_day_two/`), its own textures and Pak40 set, and its
own spawners. The 2024 changelog moves the Axis light-tank pads at the
Cathedral and Hotel off the Allied ones, drops the team locks, puts back
`trainmark01`, shrinks the combat area and swaps a Priest for a Sherman in the
Allied main base. It is also the first level in vanilla's tree that lays kits on
pads (`loadouts.json` `pads`: `GB_Assault`, `GB_Scout`, `German_Assault`,
`German_Scout`).

It ran the 2026-11-09 recipe from a root seeded off the live volume
(`~/.cache/community-bake-sdt`). The scene bake took about 3 min (142 MB of glb
down to 29 MB). Only the level folder, `maps.json`, `loadouts.json`,
`menu-levels.json` with its thumbnail, the skin, `skins.json` and `mods.json`
were published, through a second root that held nothing else. The bake's
vehicle-sound, sonar and spotting tables, `_shared/load/` and every shared
sample were already live and identical.

**The skins pass from the live volume.** The Mac's models tree is partial, and
its glbs now live in the content-addressed `glbs/` store, so the pass ran over
a header-only stage: every glb the pass reads (each `models.json` row's `glb`,
`cockpit` and variants by `sha`, the rigs and poses by their index's `sha`,
the soldier skins, the kit and deployable glbs, `_shared/effects.glb`) was
written as its 20-byte header plus its JSON chunk, fetched by HTTP range. That
was 703 files in 49 s. The stage reproduced the live Berlin and El Alamein rows
exactly. Battle of Britain matched too, apart from the letter case of its
archive paths. Day Two's row repaints the Pak40's five textures from its own
`Texture/`. Unlike `strasbourg`, it ships no `spitfire_a.dds`, so its Spitfire
keeps vanilla's paint.

**The duplicate `community` row.** Live `mods.json` held two `community` rows.
The second came from `scan()`, which described an empty
`maps/mods/community/_shared` folder (left by an on-demand fetch) as a tree of
its own, with no levels and zero counts. `scan()` now skips that id
(`tests/test_community_maps.py` `test_a_community_folder_is_not_a_tree`), and
the republished registry has one row with 78 levels.

**Verified live** on replay `kxe59z8qxv` (3:07, 29 Nov 2026).
`audit_replay_assets.mjs` played the whole replay. All 31 vehicles were drawn,
the page raised no errors and no asset was unpublished. The one "gap" is
`assets.json`, the optional prefetch list that no level on the volume has yet.
`spot_check_live.mjs` spawned at German Barracks with the SG44 rig, boarded a
Sherman and drove it 36 m.

## Strasbourg Day Three (2026-12-05)

Day Two's town with the additions from the 2024 changelog, all present in the
bake:

* two more control points beside the city-bridge flags, `Railroads` (Axis at
  start) and `Crossroads` (neutral);
* a Priest, a Sherman and a Willy/Kubelwagen pad at Crossroads;
* five Allied paratrooper spawns, about 100 m above Crossroads (spawn group 9).

It ran the same way as Day Two, from `~/.cache/community-bake-sdth`, with the
skins pass over a fresh header-only stage. Its archive ships its own
`spitfire_a.dds` as Strasbourg's does. Neither Day Two nor Day Three spawns a
Spitfire (their air pads became an M10 and a Tiger), so that texture paints
nothing a page mounts, and the skin row holds only the five Pak40 textures.
Every texture the bake wrote was already on the volume, from Day Two. The publish
sent the level folder and the registries only, so the registry now lists 79
levels.

No recording of the level exists yet (the feed's 82 recordings hold none).
`spot_check_live.mjs` played it live from both sides: Axis at German Barracks
with the SG44 rig, Allies at Allied Main Base with the BAR. Each side boarded a
Sherman and drove it 36 m, with no page errors. The only 404 was the optional
`assets.json`.

## A batch from a machine without vanilla's tree (2026-11-09)

The owner's Mac had no local copy of vanilla's tree: `viewer/maps` held only
what `serve_viewer.py` had fetched on demand, and there was no `maps.json`.
Every step here read-modify-writes a manifest, so a run there would have
written registries holding only the new levels. The batch ran into a separate
root seeded from the live volume instead, and only that root was published:

```bash
R=~/.cache/community-bake            # {maps,models,textures}
for p in maps/maps.json maps/_shared/loadouts.json maps/_shared/damage.json \
         maps/_shared/hud/hud.json maps/_shared/hud/soldier-icons.json models/mods.json; do
  mkdir -p $R/$(dirname $p); curl -s -o $R/$p "https://mesh.bfstats.io/$p?cb=$(date +%s)"
done
python3 extract_maps_all.py --levels <names> -j 8 --out $R/maps
python3 extract_menu_layout.py --out $R/menu-out --hud-pack $R/maps/_shared/hud
python3 extract_loading_assets.py --mod bf1942 --output-dir $R/maps --levels <names>
python3 extract_loadouts.py --maps $R/maps/maps.json --delta --out $R/maps/_shared/loadouts.json
```

Then, by hand: the new rows of `menu-out/menu-levels.json` and their
thumbnails added to the live `menu-levels.json`, and the live `mods.json`'s
`community` row replaced with `build_mods_manifest.describe_community` over
the merged `maps.json`. Before publishing, take out of the root what the bake
rewrote vanilla-wide and production already holds. That means
`vehicle-sounds*.json`, sonar, spotting, `_shared/load/`, `_shared/music/`,
and every shared sample the volume has under the same name. A bare sample
name is the archive's own wav, so a size difference there is only a different
LAME build. Then `publish-mesh-delta.py textures maps --root $R` and `models`
last.

* **Seed `damage.json` too.** The bake merges each level's rounds into the
  file it finds. Unseeded, the 2026-11-09 run dropped
  `spitfirecannon_projectile` and `bf109cannonprojectile`, which only the
  levels not baked there declare, and the live table was merged back in
  before the send (76 rounds, plus 7 from the pack).
* **A level archive's suffix can be upper case** (`giza.RFA`,
  `vxf_stunts_one.RFA`, `A_Sliver_of_Hope.RFA`). The game and the bake load
  them, but `extract_menu_layout.level_archives` globbed `*.rfa` and left them
  off the menu list. It now matches the suffix in any case
  (`tests/test_menu_layout.py` `LevelArchiveSuffixTests`).

Timings on the M5 Max (18 cores, 48 GB): the smoke test of `The_Room` took
24 s alone, and the other 75 levels took 7 min 52 s wall, including the vehicle
sound tables and `optimise_mesh` (2.2 GB of glbs down to 782 MB). `-j 8` started
only 7 workers. `memory_capped_jobs` gives each level 2 GiB (`PER_LEVEL_BYTES`)
against `vm_stat`'s free, inactive and speculative pages, which on macOS are
about 21 of the 48 GB, less a 4 GiB reserve. Any `-j` above 8 gets 8 there.
Measured alone, `parcours_challenge` took 93 s at 0.59 GB peak RSS and `oahu`
110 s at 0.77 GB, each on one core (user time equals wall time). A vanilla
level is therefore about a third of the budget, and the cap, not the cores,
bounds a vanilla batch on this machine.

## Open

* Publishing a single level still follows the batch recipe above: a
  hard-linked or seeded root, registry last. A tree-wide send also carries
  vanilla's `menu-layout.json` regenerated by current code, which was left
  local on 2026-10-20 and again on 2026-11-09.
* `PER_LEVEL_BYTES` is one number for every mod. Vanilla levels peak at 0.6
  to 0.8 GB, so a per-mod figure (or `vm_stat`'s compressed and purgeable
  pages counted as available on macOS) would let a vanilla batch use the
  cores.
