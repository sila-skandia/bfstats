#!/usr/bin/env python3
"""Extract a Battlefield 1942 level as a textured glTF scene you can fly.

    python3 extract_map.py Tobruk --out ./viewer/maps
    python3 extract_map.py Tobruk --terrain-only

This is the full bake. `scene.json` is composed of layers (`scene_layers.py`):
the geometry pass's own `scene` layer, which only this writes, and the
con-derived ones (`controlPoints`, `spawns`, `game`, `environment`, `damage`,
`sounds`, `ai`), which `patch_scene.py` rebuilds in a published tree without
touching a glb. The glb carries none of them, and two bakes of one level are
byte-identical, so a layer change never re-sends geometry.

Terrain tiles come from the level archive; patches without a shipped tile are
painted with the level's `terrainDefault.dds` the way the engine paints them.
Buildings, sandbags and vegetation are the same object templates the vehicle
extractor already assembles; TreeMesh plants are included. Object lightmaps
are written next to the glb and multiplied in the viewer.

The sky is the real thing: the `SkyBox` StandardMesh named in
`Init/SkyAndSun.con` with its six 512px faces from `texture.rfa`, rotated by
`Sky.setRotAngle`, plus the scrolling cloud layer's texture and parameters.
Water exports its two scrolling layers, normal map, and a depth map derived
from the heightmap so the viewer can reproduce the engine's shore-alpha and
deep-colour ramps. `textureManager.alternativePath` (Texture/Africa on the
desert maps) is honoured, which is what turns spawned vehicles desert-yellow.
Open `viewer/map.html` through the model-viewer launch config.

Sound is deduplicated and compressed. Samples go to `<out>/_shared/sounds` as
MP3 (LAME -V2) rather than to a per-level `sounds/` directory as wav, and
`scene.json` references them relatively — `../_shared/sounds/x.mp3`. 239 EoD
levels shipped 8,828 wav files that were only 260 distinct payloads, 3.24 GB of
the same ambient beds and engine layers copied once per level. MP3 specifically
because it is the only candidate that survives a loop: measured through
Chromium's own `decodeAudioData`, it returns *exactly* the source sample count,
where Vorbis retains up to 12.3 ms of encoder padding inside every loop and AAC
does not decode at all. That property lives in LAME's Xing header, so nothing
downstream may rewrite or strip ID3/Xing tags. `--audio-format wav` opts out;
see `features/mesh-mod-assets/audio-compression.md` for the measurements.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import struct
import subprocess
import sys
import weakref
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from extract_models import (  # noqa: E402
    DEFAULT_GAME_DIR,
    available_bytes,
    build_library,
    build_pools,
    discover_level_textures,
    forked_workers,
    load_damage_tables,
    load_order,
    memory_capped_jobs,
    mod_chain,
)

from bf42 import gltf, stdmesh  # noqa: E402
from bf42 import baf as baf_mod  # noqa: E402
from bf42 import con as con_mod  # noqa: E402
from bf42 import rs as rs_mod  # noqa: E402
from bf42 import ske as ske_mod  # noqa: E402
from bf42.assemble import Assembler, Report  # noqa: E402
# The flag cloth is a skinned mesh, and the pose extractor already knows how to
# build one; these two are the whole of what that needs.
from extract_pose import _match_skn_vertices, read_skin  # noqa: E402
from bf42.level import (  # noqa: E402
    LevelFiles,
    script_objects,
    StaticInstance,
    LevelInfo,
    index_object_lightmaps,
    object_lightmap_palette,
    decode_heightmap,
    add_objective_targets,
    compose_game_type_layers,
    decode_material_map,
    discover_level_sounds,
    find_gameplay_modes,
    find_level_archives,
    init_spawn_groups,
    is_gameplay_kind,
    merge_spawn_groups,
    parse_spawn_point_groups,
    SpawnGroupSettings,
    load_game_types,
    load_gameplay_objects,
    borrowed_levels,
    load_level_files,
    patch_grid,
    terrain_file,
    tile_in_window,
    load_tickets,
    parse_cubemap_rcm,
    parse_init_con,
    read_init_script,
    parse_sound_scripts,
    # Re-exported: `load_gameplay_objects` reads the ObjectSpawn files itself
    # now, but other modules import this name from here.
    parse_spawn_templates,
    parse_ssc,
    parse_static_objects,
    parse_terrain_con,
    parse_soldier_spawn_templates,
    SoldierSpawnTemplate,
    tickets_for_mode,
    _commands,
    _opt_int,
    resolve_ssc_path,
    spawn_vehicle,
)
from bf42.rfa import DEFAULT_TEXTURE, ArchivePool, find_archives_dir  # noqa: E402
from bf42.ai_level import load_level_ai, add_cover_values, write_level_search_maps  # noqa: E402
from bf42.terrain import (  # noqa: E402
    DETAIL_REPEATS,
    default_patches,
    depth_map,
    patch_mesh,
    sky_primitives,
    tile_mesh,
    water_mesh,
)

sys.path.insert(0, str(Path.home() / ".claude/skills/bf1942-map-images/scripts"))
from extract_map_images import decode_dds, downscale, encode_png  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from extract_hud_assets import decode_tga  # noqa: E402

# Only consulted when vanilla `texture.rfa` is genuinely absent (an interrupted
# DataField42 sync once removed it — see the README). With the real archive on
# disk these mods are never registered: a Forgotten Hope palm under a vanilla
# basename is itself a parity bug.
TEXTURE_GAP_MODS = ("WarFront", "FH", "bf1918", "bg42", "FinnWars")



_RUNS_A_FILE = re.compile(r"^\s*(run|include)\s+\S", re.IGNORECASE | re.MULTILINE)

def _mod_dirs(game_dir: Path, names: list[str]) -> list[Path]:
    mods = game_dir / "Mods"
    if not mods.is_dir():
        return []
    by_lower = {d.name.lower(): d for d in mods.iterdir() if d.is_dir()}
    out: list[Path] = []
    seen: set[str] = set()
    for name in names:
        hit = by_lower.get(name.lower())
        if hit is None or hit.name.lower() in seen:
            continue
        seen.add(hit.name.lower())
        out.append(hit)
    return out


def chain_level_archives(chain: list[Path]) -> list[Path]:
    """Every level archive the mod chain mounts, in first-wins order.

    The nearest mod first, and each level's numbered patches (highest first)
    ahead of its base, the way `game.addModPath` and the patch overlay
    resolve one path. A parent's copy of a level still answers for the files
    the nearer copy does not ship (DC Final's `DC_Basrah_Nights.rfa` carries
    four files; Desert Combat's carries the level).
    """
    from bf42.roster import level_patches
    from bf42.rfa import find_levels_dir
    out: list[Path] = []
    for mod_dir in chain:
        archives = find_archives_dir(mod_dir)
        levels_dir = find_levels_dir(archives) if archives is not None else None
        if levels_dir is None:
            continue
        found = sorted((p for p in levels_dir.iterdir()
                        if p.is_file() and p.suffix.lower() == ".rfa"),
                       key=lambda p: p.name.lower())
        stems = {p.stem.lower() for p in found}
        for child in found:
            base, sep, suffix = child.stem.rpartition("_")
            if sep and suffix.isdigit() and base.lower() in stems:
                continue                    # a patch: listed with its base
            out.extend([*level_patches(child), child])
    return out


# The first folder of a script the pipeline reads with a reader of its own,
# not as object templates: the level's settings (`Init.con`,
# `Init/SkyAndSun.con`, `Init/Terrain.con`), its sound scripts and its menu.
_SCRIPTS_READ_ELSEWHERE = ("init", "sound", "sounds", "menu")


def _run_walk(files: "LevelFiles", order: list[str], found: dict[str, str]) -> None:
    """Walk `Init.con`'s run graph the way a host runs it: comments and
    untaken `if` arms dropped (`_host_lines`), each `run`/`include` resolved
    from the running file (`_resolve_run`). Every reached path is appended to
    `order` (lower case, `Init.con` first); every reached path but `Init.con`
    itself is recorded in `found` with its first level-relative folder."""
    from bf42.level import _INCLUDE_LINE, _host_lines, _level_relative, _resolve_run
    init = files.find("Init.con")
    if init is None:
        return
    seen: set[str] = set()

    def walk(path: str, depth: int) -> None:
        if path.lower() in seen or depth > 12:
            return
        seen.add(path.lower())
        order.append(path.lower())
        rel = _level_relative(files, path).replace("\\", "/").lower()
        head = rel.split("/", 1)[0] if "/" in rel else ""
        if depth:
            found[path.lower()] = head
        text = files.read(path).decode("latin-1", "replace")
        for line in _host_lines(text, []):
            match = _INCLUDE_LINE.match(line)
            if match:
                target = _resolve_run(files, path, match.group(1))
                if target is not None:
                    walk(target, depth + 1)

    walk(init, 0)


def level_run_order(files: LevelFiles) -> list[str]:
    """Every script the level's `Init.con` runs, in the order a host enters
    them, as lower-case archive paths, `Init.con` first.

    `Game::load` runs the level's `Init.con` (lnxded 0x0805b785) and nothing
    else of the level archive: `loadAllConFiles("objects/")` (0x0805bc39)
    lists the mod's `objects/` tree, and a level's scripts sit under
    `bf1942/levels/<L>/`. A script the run graph never reaches declares
    nothing. FHSW's Fall of Berlin ships `Objects/lightingfix/`, 16 of FH's
    market stall, stair and ruin pole geometries redeclared against `*_fix`
    meshes no archive holds, and its `Objects.con` has `rem run
    lightingfix/go`; the engine draws FH's (125 placed objects).
    """
    order: list[str] = []
    _run_walk(files, order, {})
    return order


def _run_graph(files: LevelFiles) -> dict[str, str]:
    """Every script the level's `Init.con` runs, keyed by its lower-case
    archive path, valued with its first level-relative folder (lower case,
    "" at the level root). `Init.con` itself is left out."""
    found: dict[str, str] = {}
    _run_walk(files, [], found)
    return found


def level_run_scripts(files: LevelFiles) -> list[str]:
    """Every object script the level's `Init.con` runs, `Objects/` included,
    in the order it runs them.

    These are the only level scripts a level load runs. `Game::load` runs the
    level's `Init.con` (lnxded 0x0805b785) and then `loadAllConFiles
    ("objects/")` (0x0805bc39), which lists every `.con` of the archives
    mounted under the key `objects` (`FileManager::findFiles` 0x0841e5d0,
    `findAllMatchingArchives` 0x0841fff0): each mod's `Objects.rfa`, never a
    level archive, which is mounted as `bf1942/levels/<L>` (LOAD-5). So a
    script in a level's `Objects/` that nothing runs declares nothing: DC
    Final's Lost Village ships the nochute kits Lost Village nopara runs, and
    runs none of them itself. Returned as lower-case archive paths for
    `ArchivePool.add_level_objects(runs=)`; the scripts other readers own
    (`Init/`, `Sound(s)/`, `Menu/`) are left out. The order is a host's,
    depth first (a `run` executes before the line after it), which is the
    order `LevelFirst` gives a load's own declarations: Lost Village nopara
    declares `Bacpac_Big_ger` in its HeavyAssault and its Support kit files,
    and the first run owns it (LOAD-1).
    """
    return [path for path, head in _run_graph(files).items()
            if head not in _SCRIPTS_READ_ELSEWHERE]


_CREATE_KIND = re.compile(r"(?im)^\s*ObjectTemplate\.create\s+(\S+)\s+(\S+)")


def level_declared_kinds(files: LevelFiles) -> dict[str, str]:
    """Every template the level's `Init.con` run graph creates, name (lower
    case) to kind, the first `create` of a name winning (LOAD-1), in run
    order. Its sound and menu scripts too, which the object pool leaves to
    their own readers (`level_run_scripts`) but the load declares all the
    same: BF1918 Liberation_of_Roeselare's `Sounds/Harbour.con` creates the
    SimpleObject `Harbour` before Conquest's flag of that name
    (`drop_shadowed_control_points`)."""
    out: dict[str, str] = {}
    for path in level_run_order(files):
        try:
            text = files.read(path).decode("latin-1", "replace")
        except KeyError:
            continue
        for kind, name in _CREATE_KIND.findall(con_mod.strip_comments(text)):
            out.setdefault(name.lower(), kind)
    return out


def level_object_scripts(files: LevelFiles) -> set[str]:
    """The object scripts the level's `Init.con` runs outside its `Objects/`.

    Most levels keep them under `Objects/` (`run objects/objects`); some do
    not: Al Nas runs a root `objects.con` (its bridges, bridge huts and market
    stands), Twin Rivers another, and Coastal Hammer `CustomObjects/INIT` (its
    houses, sidewalk blocks and planks). `level_run_scripts` without the
    `Objects/` ones, for `add_level_objects(extra=)`.
    """
    return {path for path, head in _run_graph(files).items()
            if head not in _SCRIPTS_READ_ELSEWHERE and head != "objects"}


# The `Init/` scripts whose declarations other readers own outright: the terrain
# object (`parse_terrain_con`) and the sun's lens flare (`parse_init_con`).
_INIT_SCRIPTS_NOT_OBJECTS = ("init/terrain.con", "init/skyandsun.con")


def level_init_scripts(files: LevelFiles) -> set[str]:
    """`Init.con` and the `Init/` scripts it runs, as lower-case archive
    paths, for `add_level_objects(extra=)`: the templates a level declares in
    them are as real as its `Objects/` ones, because `Game::load` runs
    `Init.con` before anything else (lnxded 0x0805b785).

    `level_run_scripts` leaves them out, as scripts read elsewhere (lighting,
    terrain, kits), and so did the object pool until 2026-12-08. Begleitgrenadier
    (24th CM festival pack, FHSW) declares its cottages, sheds, fences and sandbag
    roofs in `Init.con` itself, 20 templates placed 1,300-odd times, and baked
    without them. Across the 1,066 exported levels of every installed tree no
    other level refers to a template only its `Init` scripts declare, nor to
    one they redeclare, apart from the terrain object and the sun, whose
    scripts are left out here. They rank in run order (`level_run_order`,
    `Init.con` first), as the engine declares them."""
    from bf42.level import _level_relative
    out: set[str] = set()
    for path in level_run_order(files):
        rel = _level_relative(files, path).replace("\\", "/").lower()
        if rel in _INIT_SCRIPTS_NOT_OBJECTS:
            continue
        if rel == "init.con" or rel.startswith("init/"):
            out.add(path.lower())
    return out


def add_level_run_objects(objects: ArchivePool, chain: list[Path],
                          level: str) -> list[str]:
    """Register in `objects` what loading `level` declares, and nothing else
    of its archives: the scripts its `Init.con` runs (`level_run_scripts`),
    from every copy of the level down the mod chain, nearest mod and newest
    patch first. Returns those scripts (empty for a level with no
    `Init.con`). The kit extractors' level load; a bake does the same through
    `scene_layers.LevelContext.pools`."""
    game_dir = chain[0].parent.parent if chain else Path()
    paths = find_level_archives(game_dir, chain[0].name, level, chain=chain)
    if not paths:
        return []
    files = load_level_files(paths, level)
    runs = level_run_scripts(files)
    inits = level_init_scripts(files)
    for path in reversed(paths):
        objects.add_level_objects(path, label=f"{level} objects", runs=runs,
                                  extra=inits)
    return runs


def _vanilla_texture_rfa_present(chain: list[Path]) -> bool:
    for mod_dir in chain:
        if mod_dir.name.lower() != "bf1942":
            continue
        archives = find_archives_dir(mod_dir)
        if archives is None:
            continue
        for child in archives.iterdir():
            if child.is_file() and child.name.lower() == "texture.rfa":
                return True
    return False


def write_object_lightmaps(files, out_dir: Path) -> dict[tuple[str, int, int, int], str]:
    indexed = index_object_lightmaps(files)
    if not indexed:
        return {}
    dest = out_dir / "lightmaps"
    dest.mkdir(parents=True, exist_ok=True)
    # The client colours the 8-bit atlases through the level's palette, not
    # the files' own grey maps (ledger LM-5).
    palette = object_lightmap_palette(files)
    mapping: dict[tuple[str, int, int, int], str] = {}
    for key, src in indexed.items():
        stem, x, y, z = key
        png_name = f"{stem}_{x}-{y}-{z}.png"
        try:
            raw = files.read(src)
            if src.lower().endswith(".dds"):
                width, height, rgba = decode_dds(raw)
            else:
                width, height, rgba = decode_tga(raw, palette)
            data = encode_png(width, height, rgba, drop_alpha=True)
            target = dest / png_name
            if not target.is_file() or target.read_bytes() != data:
                target.write_bytes(data)
            mapping[key] = f"lightmaps/{png_name}"
        except Exception:
            continue
    return mapping


def _read_text(files, relative: str) -> str:
    return files.read(relative).decode("latin-1")


def _gameplay_objects(files, level: str, mode: str | None = None):
    """A mode's gameplay layer. A script line the strict reader refuses (a
    position command with no argument: FHSWEurope telemark-1943's ten
    unpositioned spawners) costs that command, not the level: the object
    stays at its creation default, where the engine leaves it, with one
    warning. The kit census reads the same files strictly (bf42/kit.py)."""
    try:
        return load_gameplay_objects(files, mode)
    except IndexError:
        print(f"warning: {level}: {mode or 'the default mode'} has a position or rotation "
              "command with no argument; those objects stay at the origin", file=sys.stderr)
        return load_gameplay_objects(files, mode, strict=False)


def load_level(game_dir: Path, mod: str, level: str,
               chain: list[Path] | None = None, *, terrain: bool = True) -> tuple:
    """`(files, info, heightmap, paths)` for one level. With `terrain` False
    a level whose archives ship no `Init/Terrain.con` or heightmap still
    loads, for a reader that wants only its templates (statics, flags,
    spawners): its terrain is the default one and its heightmap None. Some
    FHSW and FHSWEurope levels on this Mac's install are like that (their
    terrain is on the Linux PC's, features/bf1918-extraction)."""
    paths = find_level_archives(game_dir, mod, level, chain=chain)
    if not paths:
        sys.exit(f"no level archive for {mod}/{level}")
    files = load_level_files(paths, level)
    terrain_text = (_read_text(files, "Init/Terrain.con")
                    if terrain or files.find("Init/Terrain.con") else "")
    info = LevelInfo(name=level, terrain=parse_terrain_con(terrain_text))
    borrowed = borrowed_levels(info.terrain, level)
    if borrowed:
        underlay = [p for other in borrowed
                    for p in find_level_archives(game_dir, mod, other, chain=chain)]
        files = load_level_files(paths, level, underlay)
    # `include` runs its file inline (`read_init_script`): Montblainville's
    # SkyAndSun.con includes `Lenz.con` after its own `TSun`.
    if files.find("Init.con"):
        parse_init_con(read_init_script(files, "Init.con"), info)
    if files.find("Init/SkyAndSun.con"):
        parse_init_con(read_init_script(files, "Init/SkyAndSun.con"), info)
    _load_extra_lens_flares(files, info)
    statics_path = files.find("StaticObjects.con")
    if statics_path:
        statics_text = _read_text(files, "StaticObjects.con")
        if _RUNS_A_FILE.search(con_mod.strip_comments(statics_text)):
            # The file runs others (BF1918: `SPStaticObjects.con` or
            # `MPStaticObjects.con` by game mode, `TrainGuideRails.con`):
            # walk it as a host runs it, following each `run`.
            info.static_objects = script_objects(files, statics_path).objects
        else:
            info.static_objects = parse_static_objects(statics_text)
    # Conquest is what every stock level ships and what these paths assumed,
    # but a mod map may only carry Ctf or ObjectiveMode — asking for the mode
    # the level actually has is what gets those their vehicles and flags.
    info.gameplay = _gameplay_objects(files, level)
    info.game_types = load_game_types(files)
    # Every layer the archive ships, not just the default one. `default` keeps
    # the old fallback exactly: a level with no control points and no soldier
    # spawns anywhere still reads its vehicles out of `Conquest/`.
    default = info.gameplay.mode or "Conquest"
    ordered = find_gameplay_modes(files)
    if default not in ordered:
        ordered.insert(0, default)
    for mode in ordered:
        info.modes[mode] = (info.gameplay if mode == info.gameplay.mode
                            else _gameplay_objects(files, level, mode))
    # And a layer of its own for each game type whose `run` lines straddle two
    # directories, keyed by the game type's name — see `compose_game_type_layers`.
    # Appended after the directory layers, so the default stays first.
    compose_game_type_layers(files, info.game_types, info.modes, strict=False)
    # ObjectiveMode's objects to destroy (ledger OBJ-2): its scripts place the
    # pads that stand them up outside the seven layer files, so the layer its
    # game type loads gains them as vehicle pads.
    for gt in info.game_types.values():
        if gt.objectives is not None and gt.mode in info.modes:
            add_objective_targets(info.modes[gt.mode], gt.objectives)
    # The groups the level's own object scripts bind (`init_spawn_groups`,
    # FHR-2) sit under every layer's `spawnPointManagerSettings.con`: the
    # engine runs them first. FH Omaha's landing craft are the Allies' only
    # spawn at the start of the round and bind their groups there.
    scripts = []
    for path in level_run_order(files):
        try:
            scripts.append(files.read(path).decode("latin-1", "replace"))
        except KeyError:
            continue
    bound = init_spawn_groups(scripts)
    if bound:
        seen_layers: set[int] = set()
        for layer in [info.gameplay, *info.modes.values()]:
            if id(layer) in seen_layers:
                continue
            seen_layers.add(id(layer))
            layer.spawn_groups = merge_spawn_groups(bound, layer.spawn_groups)
            layer.spawn_group_teams = {n: g.team for n, g in layer.spawn_groups.items()
                                       if g.team is not None}
    # The default mode's vehicle layer, under the names every caller already
    # uses. `load_gameplay_objects` reads these two files itself now.
    info.spawn_templates = info.modes[default].object_spawn_templates
    info.spawn_objects = info.modes[default].object_spawns
    # After the layers, because a mode script's statics are tagged by them.
    # Without the object library this can only match the level's own area
    # sounds; `scene_layers.LevelContext.library` redoes it with the library.
    info.sounds = discover_level_sounds(files, info.static_objects,
                                        mode_statics=union_mode_statics(info),
                                        spawned=union_spawned_objects(info))
    heightmap_path = terrain_file(files, info.terrain.heightmap_file, "Heightmap.raw")
    if heightmap_path is None:
        if not terrain:
            return files, info, None, paths
        raise KeyError(f"no heightmap: {info.terrain.heightmap_file or 'Heightmap.raw'}")
    heightmap = decode_heightmap(
        files.read(heightmap_path), info.terrain.world_size, info.terrain.y_scale,
    )
    return files, info, heightmap, paths


def _to_gltf_vec(vec: tuple[float, float, float]) -> list[float]:
    x, y, z = vec
    return [x, y, -z]


SOUND_ARCHIVES = ("sound", "sound_001")


# `@RTD` is the sample-rate directory the engine substitutes for the current
# sound-quality setting. Ambient beds are heard from hundreds of metres away and
# 22 kHz is indistinguishable there, but a cockpit engine layer is heard from
# four metres, so vehicle sound asks for the 44 kHz masters first.
AMBIENT_RATES = ("22khz", "44khz", "11khz")
VEHICLE_RATES = ("44khz", "22khz", "11khz")


def resolve_sound(ref: str, level_files: LevelFiles | None,
                  sounds: ArchivePool,
                  rates: tuple[str, ...] = AMBIENT_RATES) -> tuple[str, bytes] | None:
    clean = ref.replace("\\", "/").strip()
    if clean.lower().startswith("@root/"):
        clean = clean[6:]
    clean = clean.lstrip("/")
    basename = Path(clean).name

    # 1. Check level_files if available
    if level_files is not None:
        for candidate in [clean, f"Sound/{basename}", f"Sounds/{basename}",
                          *(f"Sound/{r}/{basename}" for r in rates),
                          *(f"Sounds/{r}/{basename}" for r in rates)]:
            hit = level_files.find(candidate)
            if hit is not None:
                return basename, level_files.read(candidate)

    # 2. Check sounds pool. The rate folders are tried in `rates` order, but
    # the mod chain comes first: a mod's `Sound/44kHz/English/Attack1.wav`
    # beats vanilla's `Sound/22kHz/English/Attack1.wav`, the way the engine's
    # `game.addModPath` chain resolves `@RTD`. Eve of Destruction ships every
    # voice at 44 kHz only, and with the rates outermost its sides spoke
    # vanilla's lines.
    if "@rtd" in clean.lower():
        candidates = [re.sub(r"@rtd", r, clean, flags=re.IGNORECASE) for r in rates]
        candidates += [f"Sounds/{r}/{basename}" for r in rates]
    else:
        candidates = [clean, *(f"Sound/{r}/{basename}" for r in rates),
                      *(f"Sounds/{r}/{basename}" for r in rates)]
    hit = _nearest(candidates, sounds)
    if hit is not None:
        return basename, sounds.read(hit)
    return None


def _nearest(candidates: list[str], sounds: ArchivePool) -> str | None:
    """The first of `candidates` held by the nearest archive in `sounds`;
    among one archive's, the earliest candidate. A pool without `rank`
    (a test double) falls back to plain candidate order."""
    rank = getattr(sounds, "rank", None)
    best: tuple[int, int, str] | None = None
    for i, candidate in enumerate(candidates):
        if candidate not in sounds:
            continue
        depth = rank(candidate) if rank is not None else None
        key = (depth if depth is not None else 0, i, candidate)
        if best is None or key < best:
            best = key
    return best[2] if best else None


# The sound-detail tier to extract for vehicles. HIGH is what the game plays on
# a desktop: the three-band RPM core, the start and stop one-shots, the mid- and
# far-distance timbre layers, the dive scream, and the two cockpit whine voices.
# Note the trap the research doc records — `#templateLevel HIGH/MEDIUM/LOW` is
# the Options -> Sound quality setting, NOT an RPM band. All three tiers carry
# the same three-band crossfade; the tier only decides how many layers ride on
# top of it (LOW 3 voices, MEDIUM 9, HIGH 11).
VEHICLE_SOUND_LEVEL = "high"


def _child_template(library, ref):
    """The template a child ref instantiates, for a sound-script walk.

    `setRandomGeometries N` names a family, not a template: FH's GMC adds
    `lodgmc` and the library holds `lodgmc1` and `lodgmc2` (`con.
    instance_template_name` has the same rule for the geometry walk). A walk
    that looked the bare name up dead-ended there, so the truck's engine, which
    sits two levels below, was never found and the GMC drove silent.
    """
    child = library.objects.get(ref.template.lower())
    if child is None and ref.random_geometries:
        child = library.objects.get(f"{ref.template}1".lower())
    return child


def engine_script_candidates(library, objects: ArchivePool, template: str):
    """Every `.ssc` bound to an Engine under a vehicle, in walk order:
    `(archive path, engine name)` each. `find_engine_script` is the first.

    Two hops, because `loadSoundScript` binds to a *template*, not to a vehicle:
    walk the vehicle's template tree for its `Engine` children, then read the
    `.con` that declared one and take the script bound to it by name. A
    Corsair's `Physics.con` binds four different scripts to four different
    children (engine, two wing creaks, landing gear); matching on the engine's
    own name is what picks the right one.

    The walk keeps going past an Engine that binds nothing rather than stopping
    at the first one it meets. A vehicle may carry several: EoD's Loach declares
    five (`LoachTailEngine`, two dummies, two hover engines) and binds
    `Sounds/HueyEngine.ssc` to exactly one of them, `LoachDummyEngine1`, which
    is not the one BFS reaches first — so stopping at the first Engine reported
    the helicopter as having no engine sound at all. Same for the Mi4T/Mi8T,
    the Hawk and the SA2. Order is otherwise unchanged, so a vehicle whose
    first Engine is the one with the script (every vanilla one) resolves
    exactly as before.
    """
    root = library.objects.get(template.lower())
    if root is None:
        return
    seen: set[str] = set()
    queue = [root]
    while queue:
        node = queue.pop(0)
        key = node.name.lower()
        if key in seen:
            continue
        seen.add(key)
        if node.kind.lower() == "engine":
            script = _bound_script(objects, node)
            if script is not None:
                yield resolve_ssc_path(node.source, script), node.name
        for ref in node.children:
            child = _child_template(library, ref)
            if child is not None:
                queue.append(child)
    return None


def find_engine_script(library, objects: ArchivePool,
                       template: str) -> tuple[str, str] | None:
    """The first of `engine_script_candidates`, or None.

    A vehicle can carry several Engines that bind different scripts, and the
    first may be unusable: FH's Ju 52 binds `Ju52Engine.ssc` on its first
    engine, a script that `#include`s `High/EngineHigh.ssc`, a file the mod
    never shipped, and `Ju52Engine1.ssc` (which works) on the other two. The
    extraction asks the candidates in turn until one yields a layer
    (`extract_vehicle_sounds`).
    """
    return next(iter(engine_script_candidates(library, objects, template)), None)


def find_weapon_scripts(library, objects: ArchivePool,
                        template: str) -> list[tuple[str, str, str]]:
    """Every `.ssc` bound to a FireArms under a vehicle.

    The same two hops `find_engine_script` makes, with two differences. A
    vehicle has one Engine but several guns — a Corsair carries `CorsairGuns`
    and `CorsairBombDummy` — so the walk collects rather than stops at the
    first hit. And the script is bound to the FireArms template itself
    (`Weapons.con` puts `loadSoundScript Sounds/CorsairMG.ssc` directly on
    `CorsairGuns`), not to a child of it.

    Returns `(fire arms name, archive path, script path, from the projectile)`
    per gun that has one; the last element says the script came off the round
    rather than off the weapon, which is what `_firing_patch`'s `release` mode
    keys on.

    A bomb rack declares none of its own, and used to "simply not appear" here —
    which was gap G-5: the release thump and the falling whistle are one
    `loadSoundScript ../air/common/Sounds/Bomb.ssc` on the **projectile**
    (`DiveBomberBomb` and its two siblings, `Objects/Vehicles/Common/
    Weapons.con`), not on the FireArms, and `projectileTemplate` is not a child
    ref so the walk below never reached it. The rack's projectile is now asked
    too, and the script is reported under the RACK's name: the viewer keys its
    weapon audio on the FireArms node, and a bomb whose sound arrived under
    `DiveBomberBomb` would belong to nothing on screen. A gun whose own script
    is present keeps it — the projectile is consulted only as a fallback, so no
    machine gun's `Projectile.ssc` (a ricochet script, three of them in vanilla)
    can displace the gun's own fire patch.
    """
    root = library.objects.get(template.lower())
    if root is None:
        return []
    seen: set[str] = set()
    queue = [root]
    found: list[tuple[str, str, str]] = []
    while queue:
        node = queue.pop(0)
        key = node.name.lower()
        if key in seen:
            continue
        seen.add(key)
        if node.kind.lower() == "firearms":
            hit = _weapon_script(objects, node)
            projectile_sourced = False
            if hit is None and node.projectile_template:
                projectile = library.objects.get(
                    node.projectile_template.lower())
                if projectile is not None:
                    hit = _weapon_script(objects, projectile)
                    projectile_sourced = hit is not None
            if hit is not None:
                found.append((node.name, hit[0], hit[1], projectile_sourced))
        for ref in node.children:
            child = _child_template(library, ref)
            if child is not None:
                queue.append(child)
    return found


# The part classes whose own `.ssc` a vehicle carries besides its Engine and
# its FireArms, which the viewer plays by the class's own rule (`vehicle-
# audio.js` `PART_RULES`): a RotationalBundle while it turns (ledger SND-20),
# a LandingGear's two patches while it travels up or down (SND-21), and the
# classes that never touch their sound after it is built, which play from
# creation for good (SND-19, SND-22): a Wing (an aircraft's flap creak), an
# AnimatedBundle (DC's tank tracks) and a PlayerControlObject (the M-109's
# gunner seat carries its tracks).
PART_SOUND_KINDS = ("rotationalbundle", "landinggear", "wing",
                    "animatedbundle", "playercontrolobject")


def find_part_scripts(library, template: str) -> list[tuple[str, str, str]]:
    """`(part name, its class, script path)` for every part under a vehicle
    whose class is one of `PART_SOUND_KINDS` and that binds a script.

    The walk `find_weapon_scripts` makes. A part template met twice (a
    destroyer's identical mounts) is listed once, and the viewer sounds the
    first node of its name. The script is the template's own
    `loadSoundScript`, resolved against the file that declared it (CON-14).
    """
    root = library.objects.get(template.lower())
    if root is None:
        return []
    seen: set[str] = set()
    queue = [root]
    found: list[tuple[str, str, str]] = []
    while queue:
        node = queue.pop(0)
        key = node.name.lower()
        if key in seen:
            continue
        seen.add(key)
        if node.kind.lower() in PART_SOUND_KINDS and node.sound_script and node.source:
            found.append((node.name, node.kind,
                          resolve_ssc_path(node.source, node.sound_script)))
        for ref in node.children:
            child = _child_template(library, ref)
            if child is not None:
                queue.append(child)
    return found


def _bound_script(objects: ArchivePool, node) -> str | None:
    """The path `node`'s own `loadSoundScript` names, as its script wrote it
    (relative to the folder of the file that declared the template, CON-14).

    Read from the declaring file where the archive holds one, as it always
    was. Where it holds none the template's own field answers, which the
    library filled as it read the script: FHSW packs a folder of vehicles into
    one `!_PACK_*/Compressed.con` (`rem folder =` / `rem sauce =` markers), the
    library files each template under the `Physics.con` or `Weapons.con` it
    was packed from, and no archive holds a file of that name. Asking the
    archive alone left 193 of FHSW 0.81's vehicles with no engine sound and
    659 of their guns with none (the static audit's
    `engine-script-ok-but-no-layers` and `weapon-script-ok-but-not-in-table`).

    And a packed template is never asked of the archive, because the name its
    markers give can be a real file's: FHSW's `Stationary_Weapons/!_PACK_COMMON`
    packs `MG42_unlimited1` under `rem folder = MG42_unlimited`, and
    `Stationary_Weapons/MG42_unlimited/Objects.con` is still in the archive,
    the older copy that declares `MG42_unlimited` and nothing of that name.
    Reading it said the gun binds no script, `find_weapon_scripts` fell back
    to the round's, and a Berlin MG42 fired with the bullet's fly-by
    (`projectile.ssc`, `bulletair*.wav`) for a report. 64 FireArms and 6
    Engines of FHSW 0.81 lost their script that way, and where the older file
    binds the same name its script was taken for the pack's: 121 hulls of the
    table ran another engine script than the pack names (the 7TP its own
    `7tpEngine.ssc` for `Engines/Sounds/White160AXEngine.ssc`).
    """
    if not node.source:
        return None
    con_hit = None if getattr(node, "packed", False) else objects.find(node.source)
    if con_hit is None:
        return getattr(node, "sound_script", None) or None
    scripts = parse_sound_scripts(objects.read(con_hit).decode("latin-1"))
    entry = scripts.get(node.name.lower())
    return entry[1] if entry is not None else None


def _weapon_script(objects: ArchivePool, node) -> tuple[str, str] | None:
    """`(archive path, resolved .ssc path)` for `node`'s own `loadSoundScript`."""
    script = _bound_script(objects, node)
    if script is None:
        return None
    return node.source, resolve_ssc_path(node.source, script)


# `silence.wav` is how a gun script says "this patch is not used". Every vanilla
# weapon script declares the full six-patch set — Fire, Reload, Release, Shell
# Bounce, MG distance, Fire Loop. Aircraft MGs leave the middle slots silent,
# so "first sounding patch" lands on Fire Loop; stationary MG42 / Browning fill
# Release and MG-distance with one-shots *before* the loop, so that rule alone
# ships a distant report instead of the sustained fire the viewer gain-gates.
_SILENCE = "silence.wav"


def _non_silence(samples):
    return [s for s in samples
            if not s.file.replace("\\", "/").lower().endswith(_SILENCE)]


# The two slots a round triggers. `FireArms::Fire` (lnxded 0x0828a090, client
# 0x0053d8c2..0x0053d8e4) calls the weapon's sound `trigger(0)` then
# `trigger(5)` on every round it lets out, Fire and Fire Loop (ledger SND-13).
FIRE_SLOT = 0
FIRE_LOOP_SLOT = 5
# And the slots `FireArms::updateSound` (lnxded 0x0828cc10, client 0x00539fb0)
# triggers once the rounds stop: Release and Shell Bounce every time, MG
# distance at most once per 0.5..1.5 s. "Stopped" is no round for
# 1 / `Sound.soundStreamUpdateFrequency` (`Settings/Default.con` sets 20, the
# `SoundSetup` default 0x14), so a single shot's release lands that far behind it.
RELEASE_SLOTS = (2, 3, 4)
RELEASE_AFTER = 1 / 20
# And the slot a magazine change triggers, once, as it starts: `FireArms::
# Reload` (lnxded 0x08289d80, client 0x00539c80, the call at 0x00539cdf;
# ledger SND-17), which every reload goes through (AI-133).
RELOAD_SLOT = 1


def _firing_patch(patches, release=False):
    """The patch a held trigger plays.

    Prefer a patch that carries a looping sample (the Fire Loop). Fall back to
    the first sounding patch for single-shot weapons whose Fire slot is the
    report. When the Fire Loop wins, keep only its looping layers — that patch
    also stacks shell-eject and distance one-shots the continuous gain-gate
    path cannot play.

    A Fire Loop with nothing looping in it is still the voice of the round
    when the Fire slot is silence. DC Final took `loop` off its machine guns'
    and autocannons' Fire Loop samples (`mg_temp.wav`, `autocannon_loop_*`,
    `bmp-2_*`: one shot and its tail each), and "first sounding patch" then
    landed on the Shell Bounce slot, so an MG42 played only its casings and an
    M2A3 only `tigerrev`. The engine triggers slot 5 every round whatever it
    holds, and a patch with no looping sample is not latched, so each trigger
    starts every sample again on a new voice while the last one plays out
    (ledger SND-13, SND-14): a one-shot per round, which is what the viewer's
    `trigger()` already does with a gun patch's one-shots.

    With the Fire and Fire Loop slots both silent, what a single shot is heard
    by is its release: Release, Shell Bounce and MG distance together
    (`RELEASE_SLOTS`), never the Reload slot "first sounding" would reach. DC's
    grenade launchers keep their report there (`extract_weapon_sounds.
    fire_sample`), and a bystander heard the M203 reload on every round.

    `release` inverts that preference, and a bomb rack is why. A rack's script
    is the PROJECTILE's `Bomb.ssc`, whose first sounding patch is the falling
    bomb's in-flight whistle — three looping samples, `shellair`, `Shellwhine`
    and `haxxar`. Taking the loop there would hang a for-ever whistle on a
    momentary trigger; the release thump (`bmbreal1` / `bmbreal3`, `randomPlay`,
    `relativePosition 0/0/2`, `dopplerOff`) is the second patch and is the
    one-shot the viewer's per-round trigger wants. So: a weapon whose sound came
    off its own projectile takes the first ONE-SHOT patch instead of the first
    looping one.

    **And when the projectile's script has no one-shot at all, the weapon has
    no sound** (`[]`). A rocket launcher whose round loads a motor script of
    loops alone (the Flettner's `FlettnerRocketProjectile.ssc`, the Calliope's,
    Raid on Agheila's Krupp and rocket platform, all four samples `rcktlp1`,
    `rcktlp2` twice and `haxxar`) has nothing of its own to play at the muzzle:
    in the engine those loops belong to the ROUND and start when it is created
    (ledger SND-19, SND-25), so they follow it away. Falling back to "the first
    sounding patch" bound them to the launcher, where the rack held them on for
    `holdSound`'s 1.5 rounds at the launcher's rate of fire (6 s for the
    Flettner's 0.25 rounds a second), a rocket motor roaring in the cockpit of a
    helicopter with the rocket long gone: "a strange noise when the missiles
    are fired". The round's flight is `extract_effects.flight_sound_names`.
    """
    first = None
    for patch in patches:
        samples = _non_silence(patch.samples)
        if not samples:
            continue
        if first is None:
            first = samples
        wanted = [s for s in samples if bool(s.loop) is not release]
        if wanted:
            return wanted
    if not release and patches and not _non_silence(patches[FIRE_SLOT].samples):
        if len(patches) > FIRE_LOOP_SLOT:
            fire_loop = _non_silence(patches[FIRE_LOOP_SLOT].samples)
            if fire_loop:
                return fire_loop
        released = [s for index in RELEASE_SLOTS if index < len(patches)
                    for s in _non_silence(patches[index].samples)]
        if released:
            return released
    # A weapon whose sound is its projectile's takes only that script's
    # one-shots; its loops are the round's own flight, not the muzzle's.
    return [] if release else (first or [])


def _heard_at_launcher(sample, velocity: float | None) -> bool:
    """Whether a ROUND's layer can be heard where the round was let go.

    `find_weapon_scripts` hands a gun with no script of its own its round's,
    for a bomb rack's release thump, and the table plays it at the gun. The
    script is still the round's (ledger SND-25): it starts when the round is
    created and rides with it. A layer behind a `Volume <- Time` gate starts
    when the patch's clock reaches the gate (SND-33), and by then the round is
    `velocity` x gate from the muzzle; where its `Volume <- Distance` ramp has
    already closed at that range, nobody at the gun hears it. That is every
    bullet's fly-by: `Common/Sounds/Projectile_High.ssc` gates `bulletair1..7`
    at 0.075 s and cuts them at 10 m, and a 755 m/s round is 57 m out. Played
    at the gun it was a ricochet a round out of FHSW's `MG42_unlimited2`, the
    second, scriptless FireArms of the stationary MG42's pair. A bomb's thump
    has no gate and stays.
    """
    if not velocity:
        return True
    gate, reach = 0.0, math.inf
    for effect in sample.effects:
        params = effect.params
        if (effect.destination != "volume" or effect.envelope != "ramp"
                or len(params) < 4):
            continue
        if effect.source == "time" and params[2] <= 0:
            gate = max(gate, params[0])
        elif effect.source == "distance" and params[2] + params[3] <= 0:
            reach = min(reach, params[1])
    return velocity * gate < reach


def _trigger_slots(patches, chosen, from_round=False):
    """What a burst plays besides its rounds: `(press, release)`.

    `chosen` is `_firing_patch`'s pick, the layers every round triggers.
    `press` is the rest of the latched patch it came from: a patch with a
    `loop` sample starts once per press and ignores the rounds after it until
    it stops sounding (ledger SND-14), so its one-shots play once a burst.
    DC Final's miniguns put `avenger_spinup.wav` there beside the spinning
    loop; `_firing_patch` keeps the loops, which dropped the spin-up.

    `release` is `{slot: samples}` for the patches `FireArms::updateSound`
    triggers when the rounds stop: Release (2) and Shell Bounce (3) every
    time, MG distance (4) at most once per 0.5..1.5 s (SND-12, SND-16). The
    spin-down, the casings and every `*_release.wav` tail live there. None
    for a weapon whose rounds are already heard out of those slots (a grenade
    launcher's report, `_firing_patch`'s last resort) or whose script came off
    its projectile (a bomb's whistle and release thump, `from_round`).
    """
    home = None
    for index, patch in enumerate(patches):
        if chosen and any(sample is chosen[0] for sample in patch.samples):
            home = index
            break
    press = []
    if (home in (FIRE_SLOT, FIRE_LOOP_SLOT)
            and any(bool(sample.loop) for sample in chosen)):
        press = [sample for sample in _non_silence(patches[home].samples)
                 if not sample.loop]
    release = {}
    if not from_round and home not in RELEASE_SLOTS:
        for index in RELEASE_SLOTS:
            if index < len(patches):
                samples = _non_silence(patches[index].samples)
                if samples:
                    release[index] = samples
    return press, release


def _modulator_report(effect) -> dict:
    # `Extern #map<Engine::Rpm>` is flattened to a plain source name: the viewer
    # only ever needs to know which control channel to feed the curve, and the
    # two vanilla maps (Engine, Effect) have no overlapping channel names.
    source = effect.extern.lower() if effect.source == "extern" else effect.source
    report = {
        "dest": effect.destination,
        "source": source,
        "envelope": effect.envelope,
        "params": effect.params,
    }
    # The effect a `trigger Volume` flagged (ledger SND-37), only when set, so
    # every other modulator's record is unchanged.
    if getattr(effect, "trigger", False):
        report["trigger"] = True
    return report


def ffmpeg_available() -> bool:
    try:
        return subprocess.run(["ffmpeg", "-version"],
                              capture_output=True).returncode == 0
    except (OSError, FileNotFoundError):
        return False


class TranscodeError(RuntimeError):
    """ffmpeg could not encode a sample.

    Raised rather than quietly writing the wav instead. A fallback would ship
    the format this pipeline exists to stop shipping, and it would do it
    invisibly — a run that lost its encoder would still report success while
    producing the 3.2 GB tree the shared directory was built to avoid. It also
    would not help: ffmpeg failing on a sample means a corrupt source (EoD's
    `objects.rfa` has LZO entries that overrun their window), so the wav
    written in its place is corrupt too.

    One level failing is already a handled outcome — `extract_maps_all.py`
    counts it, finishes the rest and lists it for a re-run.
    """


def transcode_to_mp3(data: bytes, dest: Path) -> None:
    """PCM wav bytes to MP3 -V2 at `dest`, atomically. Raises on failure.

    `-q:a 2` is LAME's -V2. Measured against this corpus (see
    features/mesh-mod-assets/audio-compression.md) it beat Opus on every file
    and, unlike Vorbis, comes back from Chromium's `decodeAudioData`
    sample-exact — the encoder delay is carried in LAME's Xing header and
    honoured, so a two-second engine layer loops without a tick. That property
    is the whole reason for MP3 here, and it lives entirely in that header:
    **nothing downstream may rewrite or strip ID3/Xing tags.**

    Written to a temp file and `os.replace`d because levels are extracted in
    parallel and several will resolve the same sample at once; a half-written
    file in the shared directory would be served to a browser as a truncated
    buffer.
    """
    tmp_wav = dest.with_suffix(dest.suffix + f".{os.getpid()}.wav")
    tmp_mp3 = dest.with_suffix(dest.suffix + f".{os.getpid()}.part")
    try:
        tmp_wav.write_bytes(data)
        result = subprocess.run(
            # `-f mp3` is not optional: ffmpeg picks the muxer from the output
            # extension, and the atomic temp name deliberately does not end in
            # `.mp3`, so without it every transcode fails with "unable to
            # choose an output format".
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
             "-i", str(tmp_wav), "-codec:a", "libmp3lame", "-q:a", "2",
             "-f", "mp3", str(tmp_mp3)],
            capture_output=True)
        if result.returncode != 0 or not tmp_mp3.is_file():
            detail = result.stderr.decode("utf-8", "replace").strip().splitlines()
            raise TranscodeError(
                f"ffmpeg failed on {dest.name}: "
                f"{detail[-1] if detail else f'exit {result.returncode}'}")
        os.replace(tmp_mp3, dest)
    except OSError as exc:
        raise TranscodeError(f"ffmpeg could not run for {dest.name}: {exc}") from exc
    finally:
        tmp_wav.unlink(missing_ok=True)
        tmp_mp3.unlink(missing_ok=True)


def sample_writer(shared_dir: Path, rel_base: Path, audio_format: str = "mp3",
                  sounds: ArchivePool | None = None):
    """The `(basename, bytes) -> relative path` sink every sound report writes
    through.

    Lifted out of `extract_sounds` so the sounds-only patch path
    (`--sounds-only`) writes its samples with byte-identical naming and LAME
    settings. Nothing about the dedupe holds if two callers disagree about
    either: a second encoder setting is a second copy of the same sample under
    the same name, and a second naming rule is a 404 for every level that
    already points at the first.

    `sounds` is the mod's sound archive pool, which `SampleNames` reads to tell
    two different wavs of one name apart. Every caller writing into a mod's
    shared directory passes it; without it every sample keeps its bare name.
    """
    seen: dict[tuple[str, str], str] = {}
    names = SampleNames(sounds)

    def write(resolved: tuple[str, bytes]) -> str:
        basename, data = resolved
        key = (basename, hashlib.sha1(data).hexdigest())
        if key in seen:
            return seen[key]
        shared_dir.mkdir(parents=True, exist_ok=True)
        stem = names.stem(basename, data)
        if audio_format == "mp3":
            target = shared_dir / (stem + ".mp3")
            # Another level may have transcoded it already: this directory is
            # shared across every level in the mod and across runs.
            if not target.is_file():
                transcode_to_mp3(data, target)
        else:
            target = shared_dir / (stem + Path(basename).suffix)
            if not target.is_file():
                tmp = shared_dir / f"{target.name}.{os.getpid()}.part"
                tmp.write_bytes(data)
                os.replace(tmp, target)
        rel = os.path.relpath(target, rel_base).replace(os.sep, "/")
        seen[key] = rel
        return rel

    return write


class SampleNames:
    """The file stem a sample ships under: its wav's, unless that is ambiguous.

    Samples are named for the wav (`Helicopter_far.wav` -> `Helicopter_far.mp3`)
    in one directory the whole mod shares, and a file already there is never
    re-encoded. So two *different* wavs with one file name shared one mp3, the
    first writer's. Desert Combat keeps its vehicles' samples in folders of
    their own and reuses names across them: DC Final's `Helicopter_far.wav` is
    four recordings (AH-64, Mi-24, UH-60 ...), and every helicopter played
    whichever one a level happened to transcode first; `enginewhine.wav` is
    three, and every jet played the F-14's.

    So a wav keeps its bare stem when it is the only wav of that name at its
    sample rate in the sound archives, or is the one at the root of the rate
    directory (`Sound/44kHz/<name>.wav`, what a script's `@RTD/<name>.wav`
    names), or is byte-identical to one of those. Any other wav of the name
    (a folder's own recording, a level's own copy that matches none of the
    archives') is qualified with the first eight hex digits of its SHA-1:
    `Helicopter_far~1a2b3c4d`. Two copies of one wav always get one name, so
    the page still decodes them into one buffer and the coherent-twin guards
    (`ssc-coherent.js`) still see them as twins. The rule reads only the
    archives and the bytes, never what is on disk, so it answers the same in
    every level, every run and every process of a parallel bake.
    """

    def __init__(self, sounds: ArchivePool | None) -> None:
        self.sounds = sounds if isinstance(sounds, ArchivePool) else None
        self._by_name: dict[str, list[str]] | None = None
        self._groups_by_name: dict[str, dict[str, dict[str, bool]]] = {}

    def stem(self, basename: str, data: bytes) -> str:
        stem = Path(basename).stem
        groups = self._groups(Path(basename).name.lower())
        if not groups:
            return stem
        digest = hashlib.sha1(data).hexdigest()
        for group in groups.values():
            if digest in group and (len(group) == 1 or group[digest]):
                return stem
        return f"{stem}~{digest[:8]}"

    def _groups(self, name: str) -> dict[str, dict[str, bool]]:
        """`{rate directory: {sha1: whether a copy sits at the rate root}}`."""
        if self.sounds is None:
            return {}
        if name in self._groups_by_name:
            return self._groups_by_name[name]
        if self._by_name is None:
            self._by_name = {}
            for path in self.sounds.names():
                key = path.replace("\\", "/").lower()
                self._by_name.setdefault(key.rsplit("/", 1)[-1], []).append(key)
        groups: dict[str, dict[str, bool]] = {}
        for path in self._by_name.get(name, []):
            data = self.sounds.try_read(path)
            if data is None:
                continue
            parts = path.split("/")
            rate = parts[1] if len(parts) > 2 and parts[0] == "sound" else ""
            digest = hashlib.sha1(data).hexdigest()
            group = groups.setdefault(rate, {})
            group[digest] = group.get(digest, False) or len(parts) == 3
        self._groups_by_name[name] = groups
        return groups


def extract_sounds(info: LevelInfo, level_files: LevelFiles,
                   sounds: ArchivePool, out_dir: Path,
                   library=None, objects: ArchivePool | None = None,
                   vehicles: list[str] | None = None,
                   shared_dir: Path | None = None,
                   audio_format: str = "mp3",
                   final_dir: Path | None = None) -> dict:
    """Extract referenced sounds and produce the sounds report dict.

    Samples land in `shared_dir` rather than the level's own `sounds/`, and
    `scene.json` points at them relatively (`../_shared/sounds/x.mp3`). 239 EoD
    levels shipped 8,828 wav files that were only 260 distinct payloads —
    3.24 GB of the same ambient beds and engine layers re-copied per level.
    Sharing costs nothing at playback: the viewer builds
    `${MAPS_BASE}/${dir}/${relPath}` and a relative path resolves as a URL, so
    a sample now also arrives as one browser cache entry and one decode across
    every level that uses it.

    The directory is per-mod, not global, even though 67 of vanilla's payloads
    are byte-identical to EoD's. `viewer/maps/mods/<id>/` has to stay a
    self-contained subtree or publishing a mod stops being one recursive upload
    of one directory — which the mod layout leans on. Duplicating 67 files
    across two mods is the cheaper half of that trade.
    """
    sound_report: dict = {"ambient": None, "areas": [], "vehicles": []}
    if shared_dir is None:
        shared_dir = out_dir.parent / "_shared" / "sounds"
    # Paths in scene.json are relative to where the level will *live*, which is
    # not where it is being written when a batch run stages each level in its
    # own directory and moves it afterwards. Computing against `out_dir` there
    # yields the staging depth — `../../../_shared/...` for a path that needs
    # to be `../_shared/...`, pointing outside the published tree.
    rel_base = final_dir or out_dir
    write = sample_writer(shared_dir, rel_base, audio_format, sounds)

    if info.sounds.ambient is not None:
        resolved = resolve_sound(info.sounds.ambient.file, level_files, sounds)
        if resolved is not None:
            sound_report["ambient"] = {
                "file": write(resolved),
                "volume": info.sounds.ambient.volume,
            }

    for area in info.sounds.areas:
        # The emitter's declaring script can hold several `load` lines, and
        # the first can be a wav the mod ships nowhere (`Bird_sings_1.wav`);
        # the real sample is often the next `load` in the same script
        # (`Bird_sings_3.wav` in FHSW's `sound/44khz/`). Take the first
        # sample the archives actually hold, so a level's ambience emitter is
        # baked even when an earlier sample is missing. Drop the area only if
        # every sample of the declaring script fails to resolve.
        resolved = None
        if area.patch is not None:
            for smp in area.patch.samples:
                got = resolve_sound(smp.file, level_files, sounds)
                if got is not None:
                    resolved = got
                    break
        if resolved is None:
            resolved = resolve_sound(area.file, level_files, sounds)
        if resolved is None:
            continue
        if resolved is not None:
            entry = {
                "name": area.name,
                "file": write(resolved),
                "kind": area.kind,
                "loop": area.loop,
                "volume": area.volume,
                "minDistance": area.min_distance,
                "distanceVolume": area.distance_volume,
                "nearDistance": area.near_distance,
                "farDistance": area.far_distance,
                "points": area.points,
            }
            # AreaObjects only: the engine stops the voice beyond it.
            if area.trigger_radius is not None:
                entry["triggerRadius"] = area.trigger_radius
            # A one-shot's `randomPlay` list: every sample, one per play (the
            # barbed wire's three scrapes). `file` stays the first, so a
            # viewer that predates the field still has a sample to play.
            if area.random_play:
                picks = []
                for name in area.random_play:
                    got = resolve_sound(name, level_files, sounds)
                    if got is not None:
                        picks.append(write(got))
                if len(picks) > 1:
                    entry["randomPlay"] = picks
            # And its per-play pitch jitter (one-shots only: a bed's loop is
            # started once and the field would change nothing it plays).
            if area.random_start_pitch is not None and not area.loop:
                entry["randomStartPitch"] = list(area.random_start_pitch)
            # An emitter on a static only some layers have (a mode script's,
            # `union_mode_statics`) is heard only in those: the page drops it
            # like `pruneToMode` drops the node (`viewer/game-modes.js`).
            if area.modes:
                entry["modes"] = list(area.modes)
            # An emitter on an object a pad stands up names the pad (ledger
            # SND-32): the voice is that object's, not the level's.
            if area.spawner:
                entry["spawner"] = area.spawner
            sound_report["areas"].append(entry)

    if library is not None and objects is not None and vehicles:
        sound_report["vehicles"] = extract_vehicle_sounds(
            library, objects, sounds, vehicles, write, level_files)

    if objects is not None and info.gameplay.control_points:
        flags = extract_flag_sound(info, objects, sounds, write)
        if flags is not None:
            sound_report["flags"] = flags

    return sound_report


# `AnimatedFlag` carries `loadSoundScript Sounds/flag.ssc`, whose one patch is
# a looping `flag.wav` with a distance-to-volume ramp. Same script for every
# flag on every level, so it is read from the object pool by its own path
# rather than hunted per template.
FLAG_SOUND_SCRIPT = "Objects/Items/Flag/Sounds/flag.ssc"


def extract_flag_sound(info: LevelInfo, objects: ArchivePool,
                       sounds: ArchivePool, write) -> dict | None:
    """The flap, and where each flag flies it.

    One sample and one set of emitter positions rather than a patch per flag:
    the engine instantiates the same script at every flag, and the viewer only
    needs to know where to stand them up. `randomStartPitch` is carried
    through because without it a row of flags beats in unison.
    """
    def read_script(path: str) -> str | None:
        hit = objects.find(path)
        return objects.read(hit).decode("latin-1") if hit else None

    text = read_script(FLAG_SOUND_SCRIPT)
    if text is None:
        return None
    patches = parse_ssc(text, level=VEHICLE_SOUND_LEVEL,
                        include=read_script, source=FLAG_SOUND_SCRIPT)
    samples = patches[0].samples if patches else []
    if not samples:
        return None
    sample = samples[0]
    resolved = resolve_sound(sample.file, None, sounds, rates=VEHICLE_RATES)
    if resolved is None:
        return None

    # Only the flags that actually fly a cloth make the noise; a bare pole on a
    # neutral point has nothing to flap, and a zone-only point has no pole.
    positions = []
    for inst in info.gameplay.control_points:
        tpl = info.gameplay.template_for(inst)
        if tpl is None or not tpl.visible:
            continue
        team = inst.team if inst.team is not None else tpl.team
        if not tpl.flag_mesh(team):
            continue
        positions.append(_to_gltf_vec((
            inst.position[0] + tpl.flag_offset[0],
            inst.position[1] + tpl.flag_offset[1],
            inst.position[2] + tpl.flag_offset[2])))
    if not positions:
        return None

    # `controlDestination Volume / controlSource Distance / envelope Ramp`
    # with params (near, far, at-near, at-far).
    ramp = next((e.params for e in sample.effects
                 if e.destination == "volume" and e.source == "distance"
                 and e.envelope == "ramp" and len(e.params) >= 2), None)
    entry = {
        "file": write(resolved),
        "loop": bool(sample.loop),
        "volume": sample.volume,
        "minDistance": sample.min_distance,
        "randomStartPitch": sample.random_start_pitch,
        "positions": positions,
    }
    if ramp:
        entry["nearDistance"], entry["farDistance"] = ramp[0], ramp[1]
        if len(ramp) >= 4:
            # Every param: p5/p6 are the curve and its exponent (SSC-7).
            entry["distanceVolume"] = [float(v) for v in ramp[:6]]
    return entry


def _script_reader(objects: ArchivePool):
    """`path -> the script text in the archives, or None`, latin-1 as the engine reads it."""
    def read_script(path: str) -> str | None:
        hit = objects.find(path)
        return objects.read(hit).decode("latin-1") if hit else None
    return read_script


def _vehicle_entry(template: str, *, library, objects: ArchivePool,
                   sounds: ArchivePool, write, level_files) -> dict | None:
    """One vehicle template's row of the sound table, or None when it sounds
    nothing. A pure function of its inputs: the archives, the library and the
    writer decide every name and byte, so a worker process gets the same row."""
    read_script = _script_reader(objects)
    entry: dict | None = None
    for script_path, engine_name in engine_script_candidates(
            library, objects, template):
        if entry is not None:
            break
        text = read_script(script_path)
        if text is not None:
            patches = parse_ssc(text, level=VEHICLE_SOUND_LEVEL,
                                include=read_script, source=script_path)
            # An Engine is a single-patch object: triggered while it runs,
            # released when it stops. Anything past the first patch is not
            # engine sound.
            samples = patches[0].samples if patches else []
            layers = _sound_layers(samples, sounds, write,
                                   level_files, patches)
            if layers:
                engine_tmpl = library.objects.get(engine_name.lower())
                entry = {
                    "template": template,
                    "engine": engine_name,
                    "script": script_path,
                    "level": VEHICLE_SOUND_LEVEL,
                    "layers": layers,
                    # SND-1: heard at the listener while he sits Inside
                    # this hull's PlayerControlObject.
                    "attachToListener": bool(
                        engine_tmpl and engine_tmpl.attach_to_listener),
                }
    # The guns ride along with the vehicle that carries them — or alone,
    # for a furniture mount that has no drivetrain voice of its own.
    weapons: list[dict] = []
    for arms_name, _, arms_script, from_round in find_weapon_scripts(
            library, objects, template):
        arms_text = read_script(arms_script)
        if arms_text is None:
            continue
        arms_patches = parse_ssc(arms_text, level=VEHICLE_SOUND_LEVEL,
                                 include=read_script, source=arms_script)
        chosen = _firing_patch(arms_patches, release=from_round)
        arms_tmpl = library.objects.get(arms_name.lower())
        if from_round:
            velocity = getattr(arms_tmpl, "velocity", None)
            chosen = [sample for sample in chosen
                      if _heard_at_launcher(sample, velocity)]
        arms_layers = _sound_layers(
            chosen, sounds, write, level_files, arms_patches)
        if not arms_layers:
            continue
        weapon = {
            "fireArms": arms_name,
            "script": arms_script,
            "layers": arms_layers,
            "attachToListener": bool(
                arms_tmpl and arms_tmpl.attach_to_listener),
        }
        # The burst's own edges: the latched patch's one-shots once a
        # press (a minigun's spin-up), and the slots a stop triggers
        # (its spin-down, the casings, the `*_release` tail).
        press, release = _trigger_slots(arms_patches, chosen, from_round)
        press_layers = _sound_layers(press, sounds, write, level_files,
                                     arms_patches)
        if press_layers:
            weapon["press"] = press_layers
        release_layers = {
            str(index): layers for index, samples in release.items()
            if (layers := _sound_layers(samples, sounds, write,
                                        level_files, arms_patches))}
        if release_layers:
            weapon["release"] = release_layers
        # The magazine change's own patch (SND-17): DC's TOW and Spandrel
        # launchers carry one, no vanilla gun does. Not when the rounds
        # already play it (`_firing_patch`'s last resort), and not off a
        # projectile's script, whose slot 1 is something else.
        reload_samples = (_non_silence(arms_patches[RELOAD_SLOT].samples)
                          if len(arms_patches) > RELOAD_SLOT and not from_round
                          else [])
        if reload_samples and not any(s is chosen[0] for s in reload_samples):
            reload_layers = _sound_layers(reload_samples, sounds, write,
                                          level_files, arms_patches)
            if reload_layers:
                weapon["reload"] = reload_layers
        weapons.append(weapon)
    # The parts that sound by their own class's rule (`PART_SOUND_KINDS`):
    # turrets, gun elevation and ramps, landing gear, flaps, tracks. Every
    # patch ships, in script order and silent ones as `[]`, because a
    # LandingGear tells its two apart by index (SND-21).
    parts: list[dict] = []
    for part_name, kind, part_script in find_part_scripts(library, template):
        part_text = read_script(part_script)
        if part_text is None:
            continue
        part_patches = parse_ssc(part_text, level=VEHICLE_SOUND_LEVEL,
                                 include=read_script, source=part_script)
        patch_layers = [_sound_layers(_non_silence(p.samples), sounds, write,
                                      level_files, part_patches)
                        for p in part_patches]
        if not any(patch_layers):
            continue
        part_tmpl = library.objects.get(part_name.lower())
        parts.append({
            "node": part_name,
            "kind": kind,
            "script": part_script,
            "patches": patch_layers,
            "attachToListener": bool(
                part_tmpl and part_tmpl.attach_to_listener),
        })
    if entry is None and (weapons or parts):
        entry = {
            "template": template,
            "engine": None,
            "script": None,
            "level": VEHICLE_SOUND_LEVEL,
            "layers": [],
        }
    if entry is None:
        return None
    if weapons:
        entry["weapons"] = weapons
    if parts:
        entry["parts"] = parts
    return entry


def extract_vehicle_sounds(library, objects: ArchivePool, sounds: ArchivePool,
                           vehicles: list[str], write,
                           level_files: LevelFiles | None = None, *,
                           jobs: int = 1) -> list[dict]:
    """Per-vehicle engine sound: the layered patch, and its wavs on disk.

    What ships is the parsed script rather than a baked recipe. Every layer
    keeps its own modulator list, so the viewer evaluates the same curves the
    engine does and a Zero or a Spitfire needs no new code — only its own
    `.ssc`. The one interpretation baked in here is the coordinate flip on
    `relativePosition`, which is the exporter's own Z mirror, so the viewer
    never has to know Refractor is left-handed.

    Templates with FireArms but no Engine (Stationary MG42 / Browning) still
    get an entry: empty `layers`, weapons filled. The viewer looks those up by
    template the same way it looks up a tank's guns.

    `level_files` is the level archive, searched ahead of the mod's shared
    `Sound*.rfa` exactly as the ambient and area paths already search it, and
    exactly as the engine resolves a path. Without it a sample a level ships for
    itself resolved to nothing and `_sound_layers` dropped the layer in silence:
    Liberation of Caen's Pak40 keeps `pak40fireST.wav` and `pak40fire.wav`
    inside its own archive, so the anti-tank gun shipped with its muzzle blast
    missing and nothing audible until the 0.85 s reverb tail. Those two are the
    only vanilla casualties — swept across all 23 levels, 2 samples dropped and
    0 whose level-local copy differs from the shared one, so consulting the
    level first cannot change any sample already published.

    With `jobs` above one the vehicles are read in forked workers, one
    vehicle each. A row depends only on the archives, the library and the
    sample writer's names and bytes (`SampleNames`), and the encoder writes
    atomically (`transcode_to_mp3`), so the table is the one a serial run
    writes; the rows come back in `vehicles` order.
    """
    state = {"library": library, "objects": objects, "sounds": sounds,
             "write": write, "level_files": level_files}
    workers = memory_capped_jobs(jobs, len(vehicles), VEHICLE_WORKER_BYTES,
                                 available_bytes())
    if workers > 1:
        with forked_workers(workers, _init_vehicle_worker, (state,)) as executor:
            rows = list(executor.map(_vehicle_task, vehicles))
    else:
        rows = [_vehicle_entry(template, **state) for template in vehicles]
    return [row for row in rows if row is not None]


# One vehicle's read: the chain's archives, shared with the parent by fork.
VEHICLE_WORKER_BYTES = 300 << 20
_vehicle_state: dict = {}


def _init_vehicle_worker(state: dict) -> None:
    """A forked worker's start: a file handle of its own on each archive it reads."""
    _vehicle_state.clear()
    _vehicle_state.update(state)
    pools = [state["objects"]]
    if state["sounds"] is not state["objects"]:
        pools.append(state["sounds"])
    for pool in pools:
        pool.reopen()


def _vehicle_task(template: str) -> dict | None:
    return _vehicle_entry(template, **_vehicle_state)



def _sound_layers(samples, sounds: ArchivePool, write,
                  level_files: LevelFiles | None = None,
                  patches=None) -> list[dict]:
    """One `.ssc` patch's samples as the viewer's layer dicts, wavs written.

    Shared by the engine and the guns because a layer is a layer: the viewer
    evaluates whatever modulators come with it, so nothing here needs to know
    which one it is looking at.

    `patches` is the parsed script the samples came out of. A layer whose patch
    says `randomPlay 1` carries `patch`, `randomPlay`, and its `slot` among
    the patch's `slots` loads, the keys `bf42/effects.py` already ships: every
    trigger of such a patch plays ONE of its loads, `rand() % slots` (client
    0x008030a0), and a `silence.wav` load is a slot like any other that plays
    nothing (0x00802db0). Without them a bomb release played `bmbreal1` and
    `bmbreal3` together. A patch without it gets no new key, so no other layer
    changes.
    """
    home: dict[int, tuple[int, object]] = {}
    for index, patch in enumerate(patches or []):
        for sample in patch.samples:
            home[id(sample)] = (index, patch)
    layers: list[dict] = []
    for sample in samples:
        resolved = resolve_sound(sample.file, level_files, sounds,
                                 VEHICLE_RATES)
        if resolved is None:
            continue
        index, patch = home.get(id(sample), (None, None))
        picked = {}
        if patch is not None and patch.random_play:
            picked = {"patch": index, "randomPlay": True,
                      "slot": next(i for i, s in enumerate(patch.samples)
                                   if s is sample),
                      "slots": len(patch.samples)}
        layers.append({
            "file": write(resolved),
            **picked,
            "loop": sample.loop,
            "volume": sample.volume,
            "minDistance": sample.min_distance,
            "priority": sample.priority,
            "trigger": sample.trigger or None,
            "stop": sample.stop or None,
            "stereo": sample.stereo,
            "doppler": not sample.doppler_off,
            "randomStartPitch": (list(sample.random_start_pitch)
                                 if sample.random_start_pitch else None),
            "relativePosition": (_to_gltf_vec(sample.relative_position)
                                 if sample.relative_position else None),
            "modulators": [_modulator_report(e) for e in sample.effects],
        })
    return layers


def _load_level_dds(files, stem: str):
    stem = stem.replace("\\", "/")
    leaf = stem.rsplit("/", 1)[-1]
    for candidate in (stem, f"Textures/{leaf}", leaf):
        path = candidate if candidate.lower().endswith(".dds") else candidate + ".dds"
        if files.find(path):
            return decode_dds(files.read(path))
    return None


def _terrain_detail_image(files, info):
    """The level's detail texture as `(width, height, rgba)`, or None when
    `Terrain.con` names none or the file it names is not in the archives."""
    if not info.terrain.detail_tex:
        return None
    try:
        return _load_level_dds(files, info.terrain.detail_tex)
    except Exception:  # noqa: BLE001 - an unreadable dds is a missing one
        return None


def write_terrain_detail(files, info, level_dir: Path) -> dict | None:
    """Write `<level>/terrain/detail.png` and return the `terrainDetail` key.

    The terrain's second stage (ledger TERR-15): the viewer tiles the image
    over each patch and adds it to the colour tile, which is the whole of the
    ground's grain up close. A level that names a detail texture the archives
    do not hold is said out loud: the ground then draws as its 4 texels a
    metre and nothing else, which is how Battle of Foy and Battle of the
    Bulge went smooth (their `detailTexName` is quoted, and the quotes were
    read into the path until 2026-10-12)."""
    detail = _terrain_detail_image(files, info)
    if detail is None:
        if info.terrain.detail_tex:
            print(f"warning: {info.name}: detail texture "
                  f"{info.terrain.detail_tex!r} not found; the terrain has no "
                  "detail stage", file=sys.stderr)
        return None
    width, height, rgba = detail
    data = encode_png(width, height, rgba, drop_alpha=True)
    dest = level_dir / "terrain"
    dest.mkdir(parents=True, exist_ok=True)
    target = dest / "detail.png"
    if not target.is_file() or target.read_bytes() != data:
        target.write_bytes(data)
    # Repeats across one patch, so the viewer needs no world scale.
    return {"image": "terrain/detail.png", "repeats": DETAIL_REPEATS}


def _decode_pool_image(textures, stem: str, engine: bool = False):
    """Decode `texture/X` from the pool, probing `.dds` then `.tga`.

    `engine`: a texture a mesh's shader names, which the client opens through
    its TextureManager with the level up (`ArchivePool.engine_texture`), and
    draws with `texture/defaultTexture` when nothing answers."""
    if engine:
        resolved = (textures.engine_texture(stem)
                    or textures.engine_texture(DEFAULT_TEXTURE))
    else:
        resolved = textures.resolve_ext(stem, (".dds", ".tga"))
    if resolved is None:
        return None
    raw = textures.read(resolved)
    if resolved.lower().endswith(".tga"):
        return decode_tga(raw)
    return decode_dds(raw)


def prepare_sky(info: LevelInfo, meshes, textures):
    """The engine's sky box as `(material, primitive, image)` triples.

    `Init/SkyAndSun.con` names the mesh; its `.rs` maps each one-quad material
    to a `texture/Sky_<level>_NN` face, which the client opens like any
    material's texture, the level's alternative paths first: FHSW's Battle
    for Ortona repaints `texture/Sky_IwoJima_NN` from its own
    `texture/Special_Sky/` folder. Faces are kept at native size (512px)
    regardless of `--max-texture` — the sky is the single most visible texture
    in the scene and the terrain budget does not apply to six images.
    """
    if not info.sky.mesh:
        return None
    stem = f"standardmesh/{info.sky.mesh}"
    sm_name = meshes.find(f"{stem}.sm")
    if sm_name is None:
        return None
    mesh = stdmesh.parse(meshes.read(sm_name), name=sm_name)
    shaders = {}
    rs_name = meshes.find(f"{stem}.rs")
    if rs_name:
        shaders = rs_mod.parse(meshes.read(rs_name).decode("latin-1"))
    faces = []
    for material_name, primitive in sky_primitives(mesh, info.sky.rot_angle):
        image = None
        shader = rs_mod.lookup(shaders, material_name)
        if shader and shader.base_texture:
            try:
                image = _decode_pool_image(textures, shader.base_texture, engine=True)
            except Exception:
                image = None
        faces.append((material_name, primitive, image))
    if not any(image for _, _, image in faces):
        return None
    return faces


def _load_extra_lens_flares(files, info: LevelInfo) -> None:
    """Pick up `LensFlare` templates declared outside the two init files this
    extractor reads.

    The engine `run`s every script `Init.con` names; this reader deliberately
    only parses `Init.con` and `Init/SkyAndSun.con`, which is where all 23
    vanilla levels put theirs. Mods do not: bfheroes' `Coastal_Clash_Winter`
    declares an eleven-flare, four-corona sun in `Init/Lenz.con`, and FHSW's
    `On_the_moon-1969` puts car headlight flares under `objects/LensFlares/`.

    So the extra files are scanned for flares ONLY, into a throwaway
    `LevelInfo` whose other fields are discarded. Parsing them wholesale
    would let a stray `renderer.fogEnd` in some mod's init chain override the
    fog the two authoritative files set, which is a regression risk this
    change has no reason to take.
    """
    for name in files.names():
        key = name.lower()
        if not key.endswith(".con"):
            continue
        if key.endswith("init.con") or key.endswith("init/skyandsun.con"):
            continue
        if "/init/" not in f"/{key}" and "/lensflares/" not in f"/{key}":
            continue
        try:
            text = _read_text(files, name)
        except Exception:
            continue
        if "lensflare" not in text.lower():
            continue
        scratch = LevelInfo(name=info.name, terrain=info.terrain)
        try:
            parse_init_con(text, scratch)
        except Exception:
            continue
        for template, flare in scratch.lens_flares.items():
            info.lens_flares.setdefault(template, flare)
        for obj, template in scratch.flare_objects.items():
            info.flare_objects.setdefault(obj, template)


def _flare_element_json(element, written: dict[str, str | None]) -> dict:
    out: dict = {"texture": element.texture or None,
                 "file": written.get(element.texture.lower()) if element.texture else None}
    for key, value in (("size", element.size), ("size2", element.size2),
                       ("scale", element.scale), ("rot", element.rot),
                       ("distFadeScale", element.dist_fade_scale),
                       ("fadeAngleFactor", element.fade_angle_factor)):
        if value is not None:
            out[key] = value
    if element.color is not None:
        out["color"] = list(element.color)
    if element.color2 is not None:
        out["color2"] = list(element.color2)
    if element.src_blend:
        out["srcBlend"] = element.src_blend
    if element.dest_blend:
        out["destBlend"] = element.dest_blend
    return out


def write_lens_flare(info: LevelInfo, files, textures, out_dir: Path) -> dict | None:
    """The level's sun lens flare: `ObjectTemplate.create LensFlare` and the
    ~16 `setFlare*` / `setCorona*` verbs under it, resolved to the template
    `Sky.setSun` actually points at, with each sprite's texture written out
    where it can be found.

    21 of the 23 vanilla levels declare a flare (Midway and Coral Sea do not).
    **Vanilla ships none of the textures.** Searched every one of the 1,775
    `.rfa` archives in this installation by stem: `ring3`, `ring4`, `ring5`,
    `sunflare7` and `sunflare9` exist only in `Mods/bfheroes/Archives/
    Texture.rfa` (as `.tga`) and inside `Mods/bf1918/Archives/bf1942/levels/
    montblainville.rfa` (as `.dds`). Substring searches for `sunflare` and
    `/ring` across `Mods/bf1942`, `Mods/XPack1` and `Mods/XPack2` return
    nothing; the only flare-related entry vanilla has at all is the vertex
    shader `Archives/shaders.rfa :: shaders/FlareShader.vso`.

    So the data is emitted whether or not the art resolves, with `file: null`
    on the sprites whose texture is missing and the missing names listed. The
    client's getTexture binds `texture/defaultTexture` for a miss and the
    flare pass (0x005707d0) draws the sprite with it, so the viewer paints
    those in the default texture's grey (`lens-flare.js` `DEFAULT_TEXTURE`).
    A mod level that ships its own flare art
    (bf1918's montblainville is the case in point) gets a drawn flare from the
    same code path with no special casing.
    """
    template_name = info.flare_objects.get(info.sun_object) or ""
    flare = info.lens_flares.get(template_name)
    if flare is None:
        # A level may declare the template and never name an object for it;
        # with exactly one declared, that one is unambiguous.
        if len(info.lens_flares) != 1:
            return None
        template_name, flare = next(iter(info.lens_flares.items()))
    if not flare.flares and not flare.coronas:
        return None

    dest = out_dir / "flare"
    written: dict[str, str | None] = {}
    missing: list[str] = []
    for element in list(flare.ordered("flare")) + list(flare.ordered("corona")):
        name = element.texture
        if not name or name.lower() in written:
            continue
        stem = name.rsplit(".", 1)[0]
        image = None
        # `setFlareTexture` / `setCoronaTexture` (executes 0x00527860,
        # 0x005287f0) hand the template's setter (0x0056fb10) the word, which
        # asks getTexture (0x00643040) for "texture/" + word (0x008fc97c): the
        # client's walk (`ArchivePool.engine_texture`), and nothing by bare
        # stem, under `Textures/` or from the level archive by basename. What
        # getTexture binds for a miss is the default texture, which the flare
        # pass draws (0x005707d0); a miss stays `file: null` and is listed,
        # and the viewer paints the default texture itself.
        found = textures.engine_texture(f"texture/{stem}")
        if found:
            try:
                image = _decode_face(textures, found)
            except Exception:
                image = None
        if image is None:
            written[name.lower()] = None
            missing.append(name)
            continue
        width, height, rgba = image
        dest.mkdir(parents=True, exist_ok=True)
        rel = f"flare/{stem.lower()}.png"
        (out_dir / rel).write_bytes(encode_png(width, height, rgba, drop_alpha=False))
        written[name.lower()] = rel

    out = {
        "template": template_name or None,
        "object": info.sun_object or None,
        "flareCount": flare.flare_count,
        "backFlareCount": flare.back_flare_count,
        "coronaCount": flare.corona_count,
        "flares": [_flare_element_json(e, written) for e in flare.ordered("flare")],
        "coronas": [_flare_element_json(e, written) for e in flare.ordered("corona")],
    }
    if flare.visibility_angle_deg is not None:
        out["visibilityAngleDeg"] = flare.visibility_angle_deg
    if flare.flare_fade_all is not None:
        out["flareFadeAll"] = flare.flare_fade_all
    if flare.corona_fade_all is not None:
        out["coronaFadeAll"] = flare.corona_fade_all
    if missing:
        out["missingTextures"] = missing
    return out


def write_cloud_assets(info: LevelInfo, meshes, textures, out_dir: Path) -> dict | None:
    """The scrolling cloud layer's texture and parameters, or None.

    `Sky.addCloud` alone is not enough: the layer draws the cloud geometry
    template, and vanilla REMs that template out on every map (and ships no
    cloud mesh at all), so the engine never renders clouds there — the clouds
    visible in-game are painted into the Sky_*_m1 faces. Only levels with an
    active cloud GeometryTemplate (mods) get the layer, and the texture comes
    from that mesh's own .rs material rather than a guessed name.
    """
    if not (info.sky.has_cloud and info.sky.cloud_mesh):
        return None
    texture_stem = info.sky.cloud_texture
    rs_name = meshes.find(f"standardmesh/{info.sky.cloud_mesh}.rs")
    if rs_name:
        try:
            shaders = rs_mod.parse(meshes.read(rs_name).decode("latin-1"))
            for shader in shaders.values():
                if shader.base_texture:
                    texture_stem = shader.base_texture
                    break
        except Exception:
            pass
    try:
        # The layer draws the cloud mesh, whose `.rs` texture the client
        # fetches like any sub-shader's (getTexture through the 0x005c0500
        # ctor, 0x005c0b5a): the level's alternative paths, and the default
        # texture for a name nothing answers. `Cloud.setTexture` only stores
        # its string (0x005dfa90 -> 0x005bd940); it stays the fallback for a
        # mesh whose `.rs` names no texture.
        image = _decode_pool_image(textures, texture_stem, engine=True)
    except Exception:
        image = None
    if image is None:
        return None
    width, height, rgba = image
    dest = out_dir / "sky"
    dest.mkdir(parents=True, exist_ok=True)
    (dest / "cloud.png").write_bytes(encode_png(width, height, rgba, drop_alpha=False))
    return {
        "texture": "sky/cloud.png",
        "speed": list(info.sky.cloud_speed),
        "texScale": info.sky.cloud_tex_scale,
        "height": info.sky.cloud_height,
        "ofsHeight": info.sky.cloud_ofs_height,
        "dist": info.sky.cloud_dist,
    }


def projectile_materials(library) -> dict[str, dict]:
    """`projectileTemplate -> attacker material`, for the impact-effect lookup.

    The effect table is keyed `(attacker material, defender material)`, and a
    viewer holding a round in flight knows only the round's *template* name —
    `fireArms.projectile.template` in the node extras. `ObjectTemplate.material`
    on the Projectile is the attacker id (236 for an allied tank gun, 218 for a
    rifle), `material2` is the separate id its splash pass uses, and `radius`
    is that pass's extent. All three are already parsed by `con.py`, so this
    costs one walk of a library that is built anyway.
    """
    if library is None:
        return {}
    out: dict[str, dict] = {}
    for name, template in library.objects.items():
        if template.kind.lower() != "projectile":
            continue
        entry: dict = {}
        if template.material is not None:
            entry["material"] = template.material
        # The round's lifetime as the engine draws it, per round
        # (`Projectile::activate` lnxded 0x0831e120 samples the CRD through
        # `getContinuousRandom`). The baked `fireArms.projectile.timeToLive`
        # carries only the first number, so a `CRD_UNIFORM/0.8/1.4/0` flak
        # shell burst at 240 m every time. Only a real range is written: a
        # `CRD_NONE` is already exactly what the baked number says.
        crd_ttl = template.time_to_live_crd
        if crd_ttl and crd_ttl[0] != "n":
            entry["timeToLive"] = crd_ttl
        # What the end of that lifetime does (`Projectile::handleMessage`
        # 0x0831e8f0, ledger PROX-7): `detonate` for a round that sets
        # `hasOnTimeEffect`, a silent `resetProjectile` for one that does not.
        # The constructor default is 0 (0x0831f9ec). Written resolved for every
        # round, so a table without it is a table baked before it existed.
        entry["hasOnTimeEffect"] = bool(template.has_on_time_effect)
        # The round's `gravityModifier` when it declares one; a row without it
        # (in a table that has `hasOnTimeEffect`) is the constructor's 1.0
        # (IMP-7). The baked projectile block already carries the gun's own
        # round's; this is for the TRACER, a round of its own that a weapon
        # glb names but never bakes the words of, so Desert Combat's falling
        # tracers reach the viewer with the damage layer and no re-bake.
        if template.gravity_modifier is not None:
            entry["gravity"] = template.gravity_modifier
        # The proximity fuse (`Projectile::handleUpdate` 0x0831e940, ledger
        # PROX-1..PROX-6). Off unless the distance is positive (the engine's
        # own `0 < +0x168` gate), so the default -1 is never written.
        distance = template.explode_near_enemy_distance
        if distance is not None and distance > 0:
            entry["explodeNearEnemyDistance"] = distance
            if template.proximity_fuse_primer is not None:
                entry["proximityFusePrimer"] = template.proximity_fuse_primer
            # The fuse ignores anything not heavier than the round itself
            # (0x0831ec65); undeclared is the template default 1.0
            # (`SimpleObjectTemplate` ctor 0x081dbceb), which the viewer
            # assumes when this is absent.
            if template.mass is not None:
                entry["mass"] = template.mass
        # The push its blast gives a soldier (`viewer/knockback.js`, ledger
        # KNOCK-4, KNOCK-7): only a declared one, the constructor's 150 being
        # what the viewer assumes when this is absent.
        if template.force_on_explosion is not None:
            entry["forceOnExplosion"] = template.force_on_explosion
        # `noFFSound 1` (`ProjectileTemplate+0x14f`, the gate at lnxded
        # 0x0831efe6, FF-6): a teammate's round that meets a soldier never
        # draws the friendly-fire call-out. Grenades, the pack, the landmine
        # and the rifle grenade. Written only when set; the constructor's 0
        # is what the viewer assumes when it is absent.
        if template.no_ff_sound:
            entry["noFFSound"] = True
        # `useMMOnEndEffect 1` (`ProjectileTemplate+0x14e`, read at lnxded
        # 0x0831f602): the end-of-life effect is the MaterialManager's for the
        # round's material against the surface it last struck, or water.
        # Written only when set (`viewer/round-impact.js` `detonate`).
        if template.use_mm_on_end_effect:
            entry["useMMOnEndEffect"] = True
        # `projectileType` (`ProjectileTemplate+0x1d4`, constructor -1): the
        # client lights `ShowMineIcon` for a friendly round of type 1 that
        # `addToProjectileList 1` filed in the projectile map
        # (`viewer/mine-icon.js`). Written only for a listed round that
        # declares a type; vanilla's one is `LandmineProjectile`, 1.
        if template.add_to_projectile_list and template.projectile_type is not None \
                and template.projectile_type >= 0:
            entry["projectileType"] = template.projectile_type
        if entry:
            out[name] = entry
    return out


# `SimpleObjectTemplate::SimpleObjectTemplate` (lnxded 0x081dbc70): what an
# Armor's death blast is when its template writes none of the four words
# (0x081dbdf4 `0x41700000` 15.0, 0x081dbdfe `0x41200000` 10.0, 0x081dbe08
# 204, 0x081dbe12 `0x43160000` 150.0), the two push words beside them
# (0x081dc0ac 1.0, 0x081dc0b2 300.0). `viewer/vehicle-damage.js`
# `ARMOR_EXPLOSION_DEFAULTS` holds the same six.
ARMOR_EXPLOSION_DEFAULTS = {
    "explosionRadius": 15.0, "explosionDamage": 10.0, "explosionMaterial": 204,
    "explosionForce": 150.0, "explosionForceMod": 1.0, "explosionForceMax": 300.0,
}


def armor_explosions(library) -> dict[str, dict]:
    """`template -> {its declared explosion words}` for every template that
    carries an Armor (`hasArmor 1`, HFD-11), lower case.

    Two mechanics read them. A destroyed object's own blast: `Armor::status`
    (lnxded 0x081739e0) calls `handleExplosion` at the object's position with
    `explosionRadius`, `explosionMaterial`, `explosionDamage` and
    `explosionForce` whenever the damage is above 0.001 (0x08173d6b), so a
    hull that writes none of them blows with the constructor's 10 over 15 m
    (vanilla's Daihatsu and LCVP do). And any blast's push on a hull
    (KNOCK-4): the victim's `explosionForceMod` times the blast's force over
    its radius, held under `explosionForceMax`. Only the words a template
    declares are written; the viewer fills the rest from
    `ARMOR_EXPLOSION_DEFAULTS`, so a template missing from a table that has
    the key is one with no Armor. Written into `damage.json` beside the
    projectile table, the `damage` layer, so no glb is re-baked for it.
    """
    if library is None:
        return {}
    out: dict[str, dict] = {}
    for name, template in sorted(library.objects.items()):
        if not template.has_armor:
            continue
        out[name] = {key: value for key, value in {
            "explosionRadius": template.armor_explosion_radius,
            "explosionDamage": template.armor_explosion_damage,
            "explosionMaterial": template.armor_explosion_material,
            "explosionForce": template.armor_explosion_force,
            "explosionForceMod": template.explosion_force_mod,
            "explosionForceMax": template.explosion_force_max,
        }.items() if value is not None}
    return out


def weapon_ammo_types(library) -> dict[str, int]:
    """`weapon template -> ammoType`, the tag a depot row's id must equal.

    `SupplyDepot::reloadAmmo` (lnxded 0x08323770) gives a gun only the units
    of the row whose id equals `FireArms::getAmmoType` (0x0828d4c0, the
    compare at 0x08323995): `FireArmsTemplate+0x238`, written by
    `ObjectTemplate.ammoType` (0x082c98be) and 0 from the constructor
    (0x0828d614). Every FireArms and HandFireArms that writes the word, lower
    case; one that does not is 0, which `viewer/fire-state.js` `ammoTypeOf`
    assumes for a weapon missing from a table that exists. Written into
    `damage.json` beside the projectile table, so both a kit item and a seat
    gun reach it by template name without a re-bake (SUP-2).
    """
    if library is None:
        return {}
    return {name: template.ammo_type
            for name, template in sorted(library.objects.items())
            if template.kind.lower() in ("firearms", "handfirearms")
            and template.ammo_type is not None}


def write_damage_tables(tables, shared_dir: Path, rel_base: Path,
                        projectiles: dict | None = None,
                        ammo_types: dict | None = None,
                        armors: dict | None = None) -> dict | None:
    """`damage.json` in the shared directory, plus the path to reach it.

    The MaterialManager tables are mod-wide, so they are written once beside
    the deduplicated sounds and referenced from each level's `scene.json` by a
    relative path — the same arrangement, and for the same reason, as
    `../_shared/sounds/*.mp3`.
    """
    if tables is None:
        return None
    shared_dir.mkdir(parents=True, exist_ok=True)
    target = shared_dir / "damage.json"
    payload = tables.as_dict()
    # The projectile table is the mod's, but each bake reads it from its own
    # level's library, which holds the chain's rounds and that level's own.
    # Written as it came, the file kept only the last level baked's: 203
    # Hill's `GrenadeRusProjectile`, Latakia's `RPG-7Projectile` and the
    # other rounds only a level declares fell out of it with the next bake,
    # and their CRD lifetime, fuse and blast push with them (audit_sides
    # `round-not-in-damage-table`, 2026-10-21). So the rows already there
    # stay, and this level's own win where both have one.
    merged: dict = {}
    merged_ammo: dict = {}
    merged_armors: dict = {}
    if target.is_file():
        try:
            previous = json.loads(target.read_text())
            merged = dict(previous.get("projectiles") or {})
            merged_ammo = dict(previous.get("ammoTypes") or {})
            merged_armors = dict(previous.get("armors") or {})
        except (OSError, ValueError, AttributeError):
            merged, merged_ammo, merged_armors = {}, {}, {}
    merged.update(projectiles or {})
    payload["projectiles"] = merged
    # The weapons' depot tags (`weapon_ammo_types`), merged the same way: a
    # weapon only one level declares keeps its row. Always written, an empty
    # table included, so the page can tell "no weapon of this mod writes the
    # word" (every weapon 0) from a file written before the word was read.
    if ammo_types is not None:
        merged_ammo.update(ammo_types)
        payload["ammoTypes"] = merged_ammo
    # The Armors' explosion words (`armor_explosions`), merged the same way.
    # Always written when given, so the page can tell "this template has no
    # Armor" from a file written before the table existed (which leaves every
    # hull's death blast off rather than guessing).
    if armors is not None:
        merged_armors.update(armors)
        payload["armors"] = merged_armors
    text = json.dumps(payload, separators=(",", ":"))
    # Rewritten only when it differs, so a layer patch that changes nothing
    # leaves the file (and its mtime) alone.
    if not target.is_file() or target.read_text() != text:
        tmp = target.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_text(text)
        os.replace(tmp, target)
    return {
        "path": os.path.relpath(target, rel_base).replace(os.sep, "/"),
        "materials": len(payload["materials"]),
        "modifiers": sum(len(row) for row in payload["modifiers"].values()),
        "effects": sum(len(row) for row in payload["effects"].values()),
        "projectiles": len(payload["projectiles"]),
        "effectTemplates": sorted({
            name for row in payload["effects"].values() for name in row.values()}),
    }


def write_terrain_heightmap(heightmap, out_dir: Path) -> dict:
    """The whole `Heightmap.raw` as `terrain/heightmap.png` (`heightmap_png`):
    the ground every collider meets, drawn patch or not. A metre is
    `sample / 65535 * heightUnits`, the expression `Heightmap.height_at` and
    so every drawn tile vertex uses, and the viewer rounds it to float32 as
    the glb's positions are, so the two agree to the bit where a tile exists.
    The `heightmap` layer (`scene_layers.py`); seconds a level."""
    from bf42.level import HEIGHT_UNITS
    from bf42.terrain import heightmap_png
    dest = out_dir / "terrain"
    dest.mkdir(parents=True, exist_ok=True)
    data = heightmap_png(heightmap)
    target = dest / "heightmap.png"
    if not target.is_file() or target.read_bytes() != data:
        target.write_bytes(data)
    return {
        "image": "terrain/heightmap.png",
        "dim": heightmap.dim,
        "spacing": heightmap.spacing,
        "heightUnits": HEIGHT_UNITS * heightmap.y_scale,
    }


def write_terrain_materials(files, info: LevelInfo, out_dir: Path,
                            damage_tables=None) -> dict | None:
    """`Materialmap.raw` as a lossless image, so a ground hit knows its surface.

    One byte per heightmap sample, written into the red channel of a PNG at the
    map's own resolution — 512x512 on nearly every vanilla level, which
    compresses to a couple of kilobytes because the ids come in large flat
    regions. Nothing is resampled and nothing is scaled: a nearest sample at
    `(x / spacing, z / spacing)` gives back the id the server reads, and a
    filtered read would invent ids that are not in the table. That id is the
    byte's low nibble (`decode_material_map`, TERR-18): the server keeps four
    bits a sample, so a stray 119 in a mod's map is written as 7.

    The `terrainMaterials` bake layer (`scene_layers.py`); seconds a level.

    Green and blue carry the same value so the file is legible as a greyscale
    map when a human opens it; the viewer only ever reads red.

    The labels ride along because the ids alone are unreadable — the viewer
    shows "Dry sand" in a hit readout, not "10".
    """
    entry = terrain_file(files, info.terrain.material_map, "Materialmap.raw")
    if entry is None:
        return None
    try:
        materials = decode_material_map(files.read(entry), info.terrain.world_size)
    except ValueError:
        return None
    dest = out_dir / "terrain"
    dest.mkdir(parents=True, exist_ok=True)
    rgba = bytearray(materials.dim * materials.dim * 4)
    for i, value in enumerate(materials.ids):
        rgba[i * 4:i * 4 + 4] = bytes((value, value, value, 255))
    data = encode_png(materials.dim, materials.dim, bytes(rgba), drop_alpha=True)
    target = dest / "materials.png"
    if not target.is_file() or target.read_bytes() != data:
        target.write_bytes(data)
    histogram = materials.histogram()
    labels: dict[str, str] = {}
    if damage_tables is not None:
        for ident in histogram:
            material = damage_tables.materials.get(ident)
            if material is not None and material.label:
                labels[str(ident)] = material.label
    return {
        "image": "terrain/materials.png",
        "dim": materials.dim,
        "spacing": materials.spacing,
        "histogram": {str(k): v for k, v in histogram.items()},
        "labels": labels,
    }


def write_water_assets(info: LevelInfo, heightmap, textures, out_dir: Path,
                       max_texture: int) -> dict | None:
    """The engine water's inputs: scroll layers, normal map, depth ramp.

    The depth map is the heightmap re-expressed as metres of water above each
    sample, normalised to its own maximum — the viewer multiplies back by
    `maxDepth`. It covers world 0..worldSize on both axes so the shader can
    sample it straight from world position.
    """
    w = info.water
    depth = depth_map(heightmap, info.terrain.water_level)
    if not w.declared and depth is None:
        return None
    dest = out_dir / "water"
    dest.mkdir(parents=True, exist_ok=True)
    written: dict[str, str] = {}
    for key, stem in (("layer1", w.tex_layer1), ("layer2", w.tex_layer2),
                      ("normal", w.normal_map)):
        if not stem:
            continue
        # The water's setters (texLayer1 0x00652320, texLayer2, normalmap:
        # PatchTerrain shader vt+0xc8 and on) ask getTexture (0x00643040) for
        # the name only to size a new texture of its format (renderer
        # vt+0xb4), then fill it with `loadSurface(name, texture)` (vt+0xc,
        # 0x00641880): the name's own path in the archives or the level
        # folder, the codec extensions probed, no alternative path and no
        # basename (`ArchivePool.engine_surface`). A name that does not load
        # leaves the created texture unfilled, not drawn with the default
        # texture's pixels: XPack2 Essen's `texture/wsdaater01`. The viewer
        # then drops the layer pair (`level-sky.js` HAS_LAYERS).
        found = textures.engine_surface(stem)
        try:
            image = _decode_face(textures, found) if found else None
        except Exception:
            image = None
        if image is None:
            continue
        width, height, rgba = image
        (dest / f"{key}.png").write_bytes(encode_png(width, height, rgba, drop_alpha=True))
        written[key] = f"water/{key}.png"
    max_depth = 0.0
    if depth is not None:
        dim, rgba, max_depth = depth
        if max_texture and dim > max_texture:
            dim2, _, rgba = downscale(dim, dim, rgba, max_texture)
            dim = dim2
        (dest / "depth.png").write_bytes(encode_png(dim, dim, rgba, drop_alpha=True))
        written["depth"] = "water/depth.png"
    base = w.color or w.shallow_color or info.water_color
    return {
        "level": info.terrain.water_level,
        # Gap 17: `water.envmapColor` tints the reflected cube and
        # `GeometryTemplate.waveHeight` drives the vertical swell (level-sky.js).
        # Null/0 when undeclared; nonzero only on Santo_Croce and Eagles_Nest.
        "envmapColor": list(w.envmap_color) if w.envmap_color else None,
        "waveHeight": info.terrain.wave_height,
        "color": list(base),
        "deepColor": list(w.deep_color or base),
        "shallowColor": list(w.shallow_color or base),
        "shallowAlpha": w.shallow_alpha,
        "alphaDepth": w.alpha_depth,
        "colorDepth": w.color_depth,
        "scrollDir1": list(w.scroll_dir1),
        "scrollDir2": list(w.scroll_dir2),
        "scrollDirNormal": list(w.scroll_dir_normal),
        "scroll1": w.scroll1,
        "scroll2": w.scroll2,
        "scrollNormal": w.scroll_normal,
        "tile1": w.tile1,
        "tile2": w.tile2,
        "tileNormal": w.tile_normal,
        "specular": w.specular,
        "specularColor": list(w.specular_color),
        "streakFactor": w.streak_factor,
        "lightDirection": _to_gltf_vec(w.light_direction),
        "maxDepth": max_depth,
        "worldSize": info.terrain.world_size,
        "textures": written,
    }


# A `.baf` stores frame counts, never a rate, so the playback speed is a viewer
# choice. 30 fps puts `FlagBlow`'s 49 frames at 1.63 s a cycle, which reads as
# a steady breeze rather than a flutter or a flap.
FLAG_FPS = 30.0

# Every flag on every level shares one skeleton and one clip; parse them once.
_FLAG_RIG: dict[str, object] = {}


def _flag_skeleton(meshes):
    if "ske" not in _FLAG_RIG:
        raw = meshes.try_read("animations/flag.ske")
        try:
            _FLAG_RIG["ske"] = ske_mod.parse(raw) if raw else None
        except Exception:
            _FLAG_RIG["ske"] = None
    return _FLAG_RIG["ske"]


def _flag_clip(meshes):
    if "clip" not in _FLAG_RIG:
        raw = meshes.try_read("animations/Flag/FlagBlow.baf")
        try:
            _FLAG_RIG["clip"] = baf_mod.parse(raw) if raw else None
        except Exception:
            _FLAG_RIG["clip"] = None
    return _FLAG_RIG["clip"]


def flag_cloth_variants(tpl, team: int | None) -> tuple[str | None, list[tuple[str, tuple[int, ...]]]]:
    """Every cloth mesh a control point can wear, and which teams wear it.

    Retail swaps the WHOLE mesh per owner (`ObjectTemplate.setTeamGeometry
    <team> <mesh>`; `bf42/con.py` `ControlPointTemplate.team_geometry`), and
    a nation's flag is its own mesh -- `flagfr_m1` and `flagit_m1` bind their
    own textures and span a whole sheet, not a cell of the `flags_o` atlas --
    so a viewer that repaints UVs inside one atlas can fly six nations at most.
    Returns `(initial, alternates)`: `initial` is the starting owner's mesh
    (None for a neutral point that declares no team-0 geometry: pole only,
    as retail) and `alternates` the other distinct meshes with the teams
    that wear each. Two teams on one mesh share one cloth.
    """
    wanted: dict[str, tuple[str, list[int]]] = {}
    for owner, mesh in sorted(tpl.team_geometry.items()):
        if not mesh:
            continue
        wanted.setdefault(mesh.lower(), (mesh, []))[1].append(owner)
    initial = tpl.flag_mesh(team) or None
    alternates = [(mesh, tuple(owners)) for key, (mesh, owners) in wanted.items()
                  if not initial or key != initial.lower()]
    return initial, alternates


def _build_flag_cloth(builder, assembler, meshes, library, geometry_name: str | None,
                      offset, report, name: str,
                      alternates=(), teams: tuple[int, ...] = ()):
    """A control point's flag: skinned to the flag skeleton and flapping.

    The cloth is not a StandardMesh, which is what the level's `addTemplate`
    makes it look like. `Objects/Items/Flag/Geometries.con` declares every flag
    as `GeometryTemplate.create AnimatedMesh` with
    `setSkin animations/flag.skn`, and the `AnimatedFlag` bundle adds
    `createSkeleton animations/flag.ske` and `setAnimationState FlagBlow`.
    Drawn from its raw `.sm` the cloth sits in its authoring pose — a flat
    sheet centred on its own origin — so at the declared `0/8.2/0` it straddles
    the top of an 8.52 m pole and reads upside down. Posed through the skeleton
    it hangs off one side and below the attachment, which is what the engine
    draws.

    Returns `(anchor node, [(mesh node, geometry, owners), ...])`. The anchor
    carries the flag offset and is the caller's to parent under the control
    point, so the joints inherit the placement. Each mesh node must go to the
    scene root untouched: glTF ignores a skinned mesh node's own transform.
    The first mesh is `geometry_name`'s (kind `flagCloth`, named `<name>
    cloth`) when one was asked for; every `alternates` entry
    (`(geometry, owners)`, from `flag_cloth_variants`) follows as a
    `flagClothAlt` node `<name> cloth <geometry>` over the SAME skin, which the
    viewer shows when one of its `owners` holds the point and hides otherwise.

    The bind pose is recovered rather than solved. Every vertex carries exactly
    one influence at weight 1.0, so a bone's bind *rotation* is unconstrained —
    which is why `pose.refine_binds`, which needs three points per bone, finds
    nothing here. Any consistent choice works, and identity is the simplest:
    with `bind = (I, rest - offset)` the inverse bind takes a vertex to its
    bone-local offset, and glTF's `jointWorld * inverseBind * v` reduces to
    `posed_world * offset` — exactly what `pose.skinned_positions` computes.
    """
    skeleton = _flag_skeleton(meshes)
    clip = _flag_clip(meshes)
    if skeleton is None or clip is None:
        return None

    def read_variant(geometry: str | None):
        if not geometry:
            return None
        geom = library.geometry(geometry)
        if geom is None or not geom.skin:
            return None
        entry = meshes.resolve_ext(f"standardMesh/{geom.mesh_file}", (".sm",))
        skn = read_skin(meshes, geom.skin)
        if not entry or skn is None:
            return None
        try:
            mesh = stdmesh.parse(meshes.read(entry), entry)
        except Exception:
            return None
        if not mesh.lods:
            return None
        return geom, mesh, skn

    # The main cloth first (`kind: flagCloth`, the starting owner's), then each
    # other team's own mesh. One skin serves them all: every flag is the same
    # `animations/flag.skn` sheet, so the joints and inverse binds come off the
    # first mesh that reads and a variant on another skin is dropped.
    wanted: list[tuple[str, tuple[int, ...], bool]] = []
    if geometry_name:
        wanted.append((geometry_name, tuple(teams), True))
    wanted += [(g, tuple(o), False) for g, o in alternates]
    variants = []
    for geometry, owners, main in wanted:
        got = read_variant(geometry)
        if got is None:
            continue
        if variants and got[0].skin.lower() != variants[0][1][0].skin.lower():
            continue
        variants.append((geometry, got, owners, main))
    if not variants:
        return None
    skn = variants[0][1][2]

    identity = ((1.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 0.0, 1.0))
    bind_by_bone: dict[str, tuple] = {}
    for vertex in skn.vertices:
        for inf in vertex.influences:
            key = ske_mod.canonical(skn.bones[inf.bone])
            if key in bind_by_bone:
                continue
            bind_by_bone[key] = (identity, tuple(
                vertex.rest[i] - inf.offset[i] for i in range(3)))

    joint_bones = [b.name for b in skeleton.bones]
    slot = {ske_mod.canonical(b): i for i, b in enumerate(joint_bones)}
    if not any(ske_mod.canonical(b) in bind_by_bone for b in joint_bones):
        return None

    # Frame 0 as the node hierarchy's own pose, so a viewer that ignores
    # animations still shows a correctly hung flag rather than the sheet.
    anchor = builder.add_node(gltf.Node(
        name=f"{name} flag", translation=tuple(offset),
        extras={"kind": "flagAnchor"}))
    locals_map = clip.local_pose(0)
    joint_nodes: dict[str, int] = {}
    children_of: dict[int, list[int]] = {}
    order: list[tuple[int, int]] = []
    for index, bone in enumerate(skeleton.bones):
        key = ske_mod.canonical(bone.name)
        rotation, translation = locals_map.get(
            key, (bone.rotation, bone.translation))
        node = builder.add_node(gltf.Node(
            name=f"{name} {bone.name}", translation=translation,
            rotation=gltf.quat_from_matrix(rotation), extras={"joint": True}))
        joint_nodes[key] = node
        order.append((index, node))
        if 0 <= bone.parent < index:
            children_of.setdefault(bone.parent, []).append(node)
    for bone_index, node_index in order:
        builder._nodes[node_index].children = children_of.get(bone_index, [])
    builder._nodes[anchor].children = [
        node for index, node in order if skeleton.bones[index].parent < 0]

    def vertex_slots(skn_vertex_index: int):
        joints, weights = [], []
        for inf in skn.vertices[skn_vertex_index].influences:
            key = ske_mod.canonical(skn.bones[inf.bone])
            if key not in slot:
                continue
            joints.append(slot[key])
            weights.append(inf.weight)
        if not joints:
            joints, weights = [0], [1.0]
        total = sum(weights) or 1.0
        weights = [w / total for w in weights]
        return ((joints + [0, 0, 0, 0])[:4], (weights + [0.0, 0.0, 0.0, 0.0])[:4])

    skin_index = builder.add_skin(
        [joint_nodes[ske_mod.canonical(b)] for b in joint_bones],
        [bind_by_bone.get(ske_mod.canonical(b), (identity, (0.0, 0.0, 0.0)))
         for b in joint_bones],
        name=name)

    cloths: list[tuple[int, str, tuple[int, ...]]] = []
    triangles = 0
    for geometry, (geom, mesh, _own_skn), owners, main in variants:
        primitives = []
        for material in mesh.lods[0].materials:
            tris = material.triangles()
            if not tris:
                continue
            positions = material.positions()
            slots = [vertex_slots(i) for i in _match_skn_vertices(positions, skn)]
            triangles += len(tris)
            primitives.append(gltf.Primitive(
                positions=positions,
                normals=material.normals(),
                uvs=material.uvs(),
                indices=[i for tri in tris for i in tri],
                material=assembler.material_for(
                    builder, geometry, material.name, report),
                joints=[s[0] for s in slots],
                weights=[s[1] for s in slots],
            ))
        if not primitives:
            continue
        extras = {"kind": "flagCloth" if main else "flagClothAlt",
                  "point": name, "mesh": geometry, "teams": list(owners)}
        mesh_node = builder.add_node(gltf.Node(
            name=f"{name} cloth" if main else f"{name} cloth {geometry}",
            mesh=builder.add_mesh(geom.mesh_file, primitives),
            skin=skin_index, extras=extras))
        cloths.append((mesh_node, geometry, owners))
    if not cloths:
        return None

    # `FlagBlow`, the state the flag bundle declares, over this flag's own
    # joints so a mixer playing every clip animates every flag.
    times = tuple(f / FLAG_FPS for f in range(clip.frames))
    frames = [clip.local_pose(f) for f in range(clip.frames)]
    tracks = []
    for bone in skeleton.bones:
        key = ske_mod.canonical(bone.name)
        node = joint_nodes.get(key)
        if node is None:
            continue
        rest = (bone.rotation, bone.translation)
        tracks.append((node, times, [f.get(key, rest) for f in frames]))
    if tracks:
        builder.add_animation(f"FlagBlow {name}", tracks)
    report.parts += 1
    report.triangles += triangles
    return anchor, cloths


def _layers(info: LevelInfo) -> list:
    """The level's gameplay layers, each once, the default first."""
    seen: set[int] = set()
    out = []
    for layer in [info.gameplay, *info.modes.values()]:
        if id(layer) not in seen:
            seen.add(id(layer))
            out.append(layer)
    return out


def flag_template_scripts(info: LevelInfo) -> list[str]:
    """Every layer's `ControlPointTemplates` scripts, the default layer's
    first, each once: what the bake's object library reads its flags from.

    A layer's flags live in its own directory, and another game type may
    declare a flag the default never does: FHSW's Battle_of_Ferihegy and
    Road_To_Ramelle-1944 declare their SinglePlayer bases only in
    `SinglePlayer/ControlPointTemplates.con`, and vanilla Wake its Ctf
    `Allies_Base` only in `Ctf/`. With the default's file alone those
    placements resolved to nothing and stood no pole in their mode: 63
    exported levels in eleven trees had one (2026-12-08). The first `create`
    of a name owns it, as in a load, so the default's flags keep theirs.
    """
    out: dict[str, str] = {}
    for layer in _layers(info):
        for path in layer.control_point_template_files:
            out.setdefault(path.lower(), path)
    return list(out.values())


def drop_shadowed_control_points(info: LevelInfo, earlier: dict[str, str],
                                 library=None) -> list[str]:
    """Take out of every layer the control point templates whose name a
    script the load ran before the game type's already created as something
    else, and return their names.

    `earlier` maps each template name the level's `Init.con` reach and the
    mod's `objects/` declare (lower case) to its kind: what the load declared
    before any game type's script (`level_declared_kinds`, then the library). A later `create` of a taken name makes nothing and
    configures nothing (ledger LOAD-1), so `Object.create <name>` in the
    layer's `ControlPoints.con` makes the earlier object, and no flag. Three
    exported levels do it (2026-12-08): BF1918 Liberation_of_Roeselare's
    Conquest `Harbour` is the level's own harbour sound
    (`Sounds/Harbour.con`), FHSWEurope adak_race's Conquest `USbase` is
    vanilla's CTF flag base, and BF1918 Desert_Winds' Tdm and SinglePlayer
    `mine` the Minensuchboot's sea-mine projectile. The placement stands as
    that object in its layers instead (`union_mode_statics`).

    With `library`, a flag template that took such a name there is taken out
    again: when the owner is a script only another reader holds (Roeselare's
    sound), the flag's `create` was the library's first, and the load never
    made it.
    """
    dropped: set[str] = set()
    for layer in _layers(info):
        for name in list(layer.control_point_templates):
            kind = earlier.get(name)
            if kind is not None and kind.lower() != "controlpoint":
                del layer.control_point_templates[name]
                layer.shadowed_control_points[name] = kind
                dropped.add(name)
    if library is not None:
        for name in dropped:
            obj = library.objects.get(name)
            if obj is not None and obj.kind.lower() == "controlpoint":
                del library.objects[name]
    return sorted(dropped)


def detach_flag_cloth(library, info: LevelInfo) -> int:
    """Strip the `AnimatedFlag` child off every control point template any
    layer places.

    The cloth is a skinned mesh and `_build_flag_cloth` builds it separately;
    left in place the assembler would also emit it as a rigid child at its
    authoring pose, which is the flat sheet straddling the pole. The pole
    itself — the template's own `geometry` — is untouched, so a control point
    whose cloth cannot be built still gets its pole. Every layer, not only the
    default: a flag only another game type places is baked too
    (`union_control_points`), and FHSWEurope gv_grodno-1939 and
    slovak_uprising, ARENA_TL and shigaisen_C each kept one sheet (a 24
    triangle part) when only the default's were stripped.

    Returns how many templates were stripped.
    """
    stripped = 0
    for layer in _layers(info):
        for inst in layer.control_points:
            tpl = layer.template_for(inst)
            if tpl is None or not tpl.flag_child:
                continue
            obj = library.objects.get(inst.template.lower())
            if obj is None or not obj.children:
                continue
            wanted = tpl.flag_child.lower()
            keep = [c for c in obj.children if c.template.lower() != wanted]
            if len(keep) != len(obj.children):
                obj.children = keep
                stripped += 1
    return stripped


def write_minimap(files, out_dir: Path, max_size: int = 512) -> dict | None:
    """The level's own map art — the same image the HUD minimap and the
    fullscreen map both draw, at different on-screen sizes.

    There is no separate full-map texture and no separate grid overlay: the
    grid letters and numbers are painted into this one image. Neither the size
    nor the extension can be assumed — 1193 of the installed levels ship
    512x512 `.dds`, but 42 ship 1024 or 2048 and 8 ship `.tga` — so the decoded
    dimensions are taken from the file and the extension is probed.
    """
    for stem in ("Textures/InGameMap", "Texture/InGameMap", "Textures/Minimap"):
        for ext in (".dds", ".tga"):
            path = files.find(stem + ext)
            if not path:
                continue
            try:
                raw = files.read(path)
                if ext == ".dds":
                    width, height, rgba = decode_dds(raw)
                else:
                    width, height, rgba = decode_tga(raw)
            except Exception:
                continue
            if max_size and max(width, height) > max_size:
                width, height, rgba = downscale(width, height, rgba, max_size)
            dest = out_dir / "minimap"
            dest.mkdir(parents=True, exist_ok=True)
            (dest / "minimap.png").write_bytes(
                encode_png(width, height, rgba, drop_alpha=True))
            return {
                "image": "minimap/minimap.png",
                "pixels": [width, height],
                "source": path,
            }
    return None


def _world_to_image(info: LevelInfo) -> list[float]:
    """The affine mapping glTF world metres onto the level's map art, 0..1.

        u = m[0]*x + m[1]*z + m[2]
        v = m[3]*x + m[4]*z + m[5]

    The art frames the level's **active combat area**, not the world. Most
    levels declare none and the two coincide, which is why `x / worldSize`
    looked right for so long — but 142 of the 1018 installed levels declare a
    sub-world one and every marker lands wrong on them. Berlin's is
    `1536 1536 512 512` against a 2048 world: a 4x error per axis.

    Refractor's combat area is declared as origin plus size, not as two
    corners. `x` is east and needs no sign work. The `v` row carries two
    inversions that cancel to a positive scale, which is easy to get backwards:

        Refractor    v = 1 - (z_ref - minZ) / sizeZ      image V runs down
        glTF         z_gltf = -z_ref                     the exporter negates Z
        substituting v = 1 + z_gltf / sizeZ + minZ / sizeZ
    """
    world = info.terrain.world_size or 1.0
    if info.combat is not None and info.combat.size_x and info.combat.size_z:
        min_x, min_z = info.combat.min_x, info.combat.min_z
        size_x, size_z = info.combat.size_x, info.combat.size_z
    else:
        min_x = min_z = 0.0
        size_x = size_z = world
    return [1.0 / size_x, 0.0, -min_x / size_x,
            0.0, 1.0 / size_z, 1.0 + min_z / size_z]


def _control_point_report(info: LevelInfo, placed: set[str] | None,
                          gameplay=None) -> list[dict]:
    """`placed` is the set of templates that actually assembled into the glb,
    or None when objects were not built at all (`--terrain-only`).

    The distinction matters: a terrain-only run has placed nothing, and
    reporting every control point as invisible would tell the viewer these
    levels are all zone-only. Without an assembler the template's own reading
    is the best answer available.

    `gameplay` is the layer to report; the default mode when omitted.

    A placement of a template the layer never defines is left out
    (`GameplayObjects.created_control_points`): the engine makes nothing of
    it, so it has no marker, no bar segment and no index to bind a spawner.
    """
    gameplay = info.gameplay if gameplay is None else gameplay
    out: list[dict] = []
    for inst in gameplay.created_control_points():
        tpl = gameplay.template_for(inst)
        entry = {
            "name": inst.template,
            "position": _to_gltf_vec(inst.position),
            "rotation": list(inst.rotation),
            # A placement may override the template's starting owner.
            "team": inst.team if inst.team is not None else tpl.team,
            "displayName": tpl.display_name or inst.template,
            "radius": tpl.radius,
            "areaValue": tpl.area_value,
            "spawnGroupId": tpl.spawn_group_id,
            "secondSpawnGroupId": tpl.second_spawn_group_id,
            "objectSpawnerId": tpl.object_spawner_id,
            "unableToChangeTeam": tpl.unable_to_change_team,
            "timeToGetControl": tpl.time_to_get_control,
            # The rest of the control-point law's settings (bf42/level.py
            # `ControlPointTemplate`); null where the level keeps the
            # template ctor's default, which the viewer holds
            # (bot-referee.js `controlPointSettings`).
            "timeToLoseControl": tpl.time_to_lose_control,
            "disableIfEnemyInsideRadius": tpl.disable_if_enemy_inside_radius,
            "disableWhenLosingControl": tpl.disable_when_losing_control,
            "loseControlWhenEnemyClose": tpl.lose_control_when_enemy_close,
            "loseControlWhenNotClose": tpl.lose_control_when_not_close,
            "minNrToTakeControl": tpl.min_nr_to_take_control,
            "onlyTakeableByTeam": tpl.only_takeable_by_team,
            "flagMesh": tpl.flag_mesh(),
            "flagHeight": tpl.flag_offset[1],
            # False for a capture zone the level deliberately left invisible.
            "visible": bool(tpl.visible
                            and (placed is None or inst.template.lower() in placed)),
        }
        out.append(entry)
    return out


def _soldier_spawn_report(info: LevelInfo, gameplay=None) -> list[dict]:
    gameplay = info.gameplay if gameplay is None else gameplay
    out: list[dict] = []
    for inst in gameplay.soldier_spawns:
        tpl = gameplay.soldier_spawn_templates.get(inst.template.lower())
        group = tpl.group if tpl else None
        out.append({
            "name": inst.template,
            "position": _to_gltf_vec(inst.position),
            "rotation": list(inst.rotation),
            "group": group,
            "spawnId": tpl.spawn_id if tpl else None,
            # A spawn point declares no team; it inherits from the flag whose
            # spawnGroupId matches its setGroup.
            "team": gameplay.team_of_group(group),
            # `setSpawnAsParaTroper` — this one puts you in the air under a
            # chute, so an on-foot mode has to skip it.
            "paratrooper": bool(tpl and tpl.paratrooper),
        })
        _stamp_seat(out[-1], tpl)
        _stamp_audience(out[-1], gameplay.spawn_groups.get(group))
    return out


def _stamp_seat(entry: dict, tpl) -> None:
    """`setEnterOnSpawn` / `setAIEnterOnSpawn`, when either is set.

    The point seats whoever spawns on it, a human by the first word and a
    bot by either, and is on only while a free seat's door is in reach
    (`BFSpawnPoint::getActive` 0x08163dd0, ledger SPAWN-25). Written only
    when true, like the audience keys below, so a tree extracted before a
    word was read keeps meaning "a plain point".
    """
    if tpl is None:
        return
    if tpl.enter_on_spawn:
        entry["enterOnSpawn"] = True
    if tpl.ai_enter_on_spawn:
        entry["aiEnterOnSpawn"] = True


def _stamp_audience(entry: dict, settings) -> None:
    """`spawnPointManager.OnlyForAI` / `OnlyForHuman`, when either is set.

    The engine filters a whole spawn GROUP by who is asking, and the filter is
    load-bearing rather than cosmetic: Battle of Britain declares each radar
    tower twice, `OnlyForAI 1` for a single point at the building's own origin
    and `OnlyForHuman 1` for the five spread around it outside. The AI point
    is inside the bunker, under a 2.25 m ceiling — a player handed it spawns
    in a room and cannot get out. Written only when true, so the key's absence
    keeps meaning "no filter" in every tree extracted before this.

    `groupEnableToChangeTeam 0` rides along as `changeTeam: false`, also
    only when set: the end of a round asks whether a side could ever take a
    group of another side's (`canTeamGetAnySpawnGroup`, ledger TKT-8), and
    DC Weapon Bunkers' two groups say it never can.
    """
    if settings is None:
        return
    if settings.only_for_ai:
        entry["onlyForAI"] = True
    if settings.only_for_human:
        entry["onlyForHuman"] = True
    if not settings.enable_to_change_team:
        entry["changeTeam"] = False


def _pose_key(inst) -> tuple:
    """Two placements are the same pad when the pose matches to a centimetre.

    Authored coordinates are copied between a level's mode files verbatim, so
    an exact match is the common case; the rounding only absorbs the handful
    of files that were re-exported with a different float precision.
    """
    return (round(inst.position[0], 2), round(inst.position[1], 2),
            round(inst.position[2], 2), round(inst.rotation[0], 2),
            round(inst.rotation[1], 2), round(inst.rotation[2], 2))


def _modes_report(info: LevelInfo, placed_flags: set[str] | None,
                  combat_area: dict | None,
                  vehicle_soldier_spawns: dict[str, list[dict]]) -> dict[str, dict]:
    """`scene.json.modes` — one entry per gameplay layer the archive ships.

    The terrain, the statics, the lightmaps and the glb are shared between
    modes; only these six keys differ, so a level with four layers costs four
    small blocks of json and nothing else. Measured on Wake: 47 KB against a
    42 MB scene.

    The top-level `controlPoints` / `soldierSpawns` / `objectSpawns` /
    `vehicleSoldierSpawns` / `tickets` / `combatArea` stay the default layer's
    and are not touched, so a reader that knows nothing about modes reads what
    it always did — and `modes[default]` is the same data again, which is what
    makes "no `?mode=`" and "before this change" the same picture.
    """
    out: dict[str, dict] = {}
    for name, layer in info.modes.items():
        out[name] = {
            # Which of the menu's game types load this layer. Empty for a
            # layer directory the archive ships but no GameTypes script runs
            # (Wake's `Tdm/`, and 73 other levels across the installed mods).
            "gameTypes": sorted(gt.name for gt in info.game_types.values()
                                if gt.mode.lower() == name.lower()),
            "controlPoints": _control_point_report(info, placed_flags, layer),
            "soldierSpawns": _soldier_spawn_report(info, layer),
            "objectSpawns": _object_spawn_report(info, layer),
            "vehicleSoldierSpawns": vehicle_soldier_spawns.get(name, []),
            "tickets": _tickets_report(tickets_for_mode(info.game_types, name)),
            # No level in any installed mod declares `game.setActiveCombatArea`
            # inside a mode directory or a GameTypes script — measured over all
            # 1,301 level archives — so this is the level-wide area every time.
            # It is written per mode anyway so the merge is one uniform rule
            # and a mod that does scope one has somewhere to put it.
            "combatArea": combat_area,
        }
    return out


def _tickets_report(data) -> dict | None:
    """A `TicketInfo` as scene.json carries it, or None when it declares none."""
    if data is None or (data.team1 is None and data.team2 is None):
        return None
    out: dict = {"mode": data.mode}
    if data.team1 is not None:
        out["team1"] = data.team1
    if data.team2 is not None:
        out["team2"] = data.team2
    if data.loss_per_min_team1 is not None or data.loss_per_min_team2 is not None:
        out["lossPerMin"] = {}
        if data.loss_per_min_team1 is not None:
            out["lossPerMin"]["team1"] = data.loss_per_min_team1
        if data.loss_per_min_team2 is not None:
            out["lossPerMin"]["team2"] = data.loss_per_min_team2
    # The script's own `game.maxNrOfPlayers`, the count its round's starting
    # tickets scale by (`viewer/round-state.js` `roundPlayers`). Only written
    # when set, so every other level's record keeps its bytes.
    if data.max_players is not None:
        out["maxPlayers"] = data.max_players
    return out


def _tag_modes(builder, node: int, modes: list[str],
               every: int | None = None) -> None:
    """Mark a scene node as belonging to just these game modes.

    The viewer detaches any node whose `modes` excludes the active one. A node
    without the key is in every mode, which is also how every scene glb built
    before modes existed reads — that is the backward-compatible default and
    it must stay that way.

    So a node that *is* in every mode is left untagged: `every` is how many
    layers the level has, and a node in all of them already reads correctly
    without the key. That is not only fewer bytes — it is what makes a
    single-layer level's glb byte-identical to one built before any of this
    existed, so 309 of the 1,301 installed levels need no re-publish at all.
    """
    if every is not None and len(modes) >= every:
        return
    placed = builder.node(node)
    extras = dict(placed.extras) if isinstance(placed.extras, dict) else {}
    extras["modes"] = list(modes)
    placed.extras = extras


def union_object_spawns(info: LevelInfo) -> list[tuple]:
    """Every vehicle pad any mode places, once, tagged with the modes it is in.

    The scene glb holds one node per pad, not one per mode: the terrain,
    statics and lightmaps are mode-independent and so is a Sherman parked on
    the same slab in Conquest and in Tdm. Measured over the 1,301 level
    archives of the 18 installed mods, the union is 89,128 pads against
    81,263 for the default mode alone — 9.7% more nodes, and the meshes
    behind them are shared in the buffer either way.

    Yields `(inst, vehicle, spec, modes, windows)`, default mode first and in
    its own file order, so the nodes the viewer sees with no `?mode=` are the
    ones it saw before modes existed. `windows` is mode -> respawn window and
    is only populated when two modes disagree about it — 1,674 pads do across
    the installed mods (32 in vanilla, and 307 in bf1918 alone), which is why
    the window cannot simply be stamped once per pad. Counted by sweeping
    every archive through this function; 2,123 was an earlier figure and does
    not reproduce.
    """
    order: list[tuple] = []
    index: dict[tuple, int] = {}
    for mode, gameplay in info.modes.items():
        # Two spawners one layer places on the same spot are two objects in
        # the engine, and each needs its own node: Medina Ridge's `ofk` and
        # `cfk` both stand a `flagkill` on Outpost Pass, one for each side
        # (ledger SPAWN-2, SPAWN-12). So the k-th placement of a pose in a
        # layer is the k-th pad there, matched across layers by that count.
        seen: dict[tuple, int] = {}
        for inst in gameplay.object_spawns:
            vehicle = spawn_vehicle(inst.template, inst.team,
                                    gameplay.object_spawn_templates)
            if vehicle is None:
                continue
            spec = gameplay.object_spawn_templates.get(inst.template.lower())
            window = spec.respawn_window() if spec else None
            pose = (vehicle.lower(), *_pose_key(inst))
            nth = seen.get(pose, 0)
            seen[pose] = nth + 1
            key = (*pose, nth)
            at = index.get(key)
            if at is None:
                index[key] = len(order)
                order.append((inst, vehicle, spec, [mode], {mode: window}))
                continue
            _, _, _, modes, windows = order[at]
            modes.append(mode)
            windows[mode] = window
    out: list[tuple] = []
    for inst, vehicle, spec, modes, windows in order:
        # A pad every mode agrees on needs no per-mode table.
        differs = len(set(windows.values())) > 1
        out.append((inst, vehicle, spec, modes, windows if differs else {}))
    return out


def spawned_vehicle_templates(info: LevelInfo, library=None) -> list[str]:
    """Every vehicle template the scene can ever contain, deduped.

    The sound list has to answer for the *scene*, and the scene is built from
    `union_object_spawns` — every pad any mode places. Two narrower readings
    each dropped vehicles the viewer then found itself sitting in with no
    `sounds.vehicles` entry, which `setupEngineAudio` reports as "no engine
    sound for X" and which also takes the guns down with it:

    1. **One mode.** The list used to walk `info.spawn_objects`, which is the
       default mode's spawners alone (`load_level`). Berlin parks its Tiger in
       a mode that is not Conquest, Wake its Chi-ha, Ho-Ha, BlackMedal and
       flak38; 16 vanilla vehicles were missing this way.
    2. **One team.** `spawn_vehicle` answers the narrower question the scene
       builder asks — which single vehicle stands on this pad *now* — so it
       returns one team's template, preferring team 2. A pad whose flag changes
       hands swaps to the other team's vehicle with no node moving, so the
       sound the viewer needs for that pad is not decided by the pose alone.
       Both halves are listed — including for a spawner carrying
       `teamOnVehicle`, which is a bool about stamping the team onto the
       spawned object and locks the pad to nothing (see `SpawnTemplate`). The
       earlier reading took it for an owner team and dropped the other half,
       which is what left Midway's fleet with no fletcher or enterprise sound.

    Order is deliberately the old one first — default mode, `spawn_vehicle`'s
    pick — and the additions appended, so an existing `scene.json` grows rather
    than being reshuffled. Case-insensitive, because `ObjectSpawnTemplates.con`
    is.
    """
    out: list[str] = []
    seen: set[str] = set()

    def add(template: str | None) -> None:
        if not template or template.lower() in seen:
            return
        seen.add(template.lower())
        out.append(template)

    for inst in info.spawn_objects:
        add(spawn_vehicle(inst.template, inst.team, info.spawn_templates))
    for gameplay in info.modes.values():
        for inst in gameplay.object_spawns:
            spec = gameplay.object_spawn_templates.get(inst.template.lower())
            if spec is None:
                continue
            add(spawn_vehicle(inst.template, inst.team,
                              gameplay.object_spawn_templates))
            for template in spec.vehicles.values():
                add(template)
    # 3. **Held children.** A vehicle can carry `ObjectSpawner` children of its
    #    own -- Wake's Hatsuzuki holds its Daihatsus (`HatsuzukiDaihatsuSpawner`),
    #    a carrier its deck aircraft -- which `assemble.build_node` bakes into
    #    the scene as held hulls. No level spawner names them, so without this
    #    walk the landing craft a bot drives off the destroyer had no
    #    `sounds.vehicles` entry: no engine for bots or the player. Both teams'
    #    halves, as for a level pad; appended, so existing entries keep their
    #    order.
    if library is not None:
        visited: set[str] = set()

        def walk(name: str | None) -> None:
            if not name or name.lower() in visited:
                return
            visited.add(name.lower())
            template = library.object(name)
            if template is None:
                return
            if template.is_spawner:
                for held in template.spawner_vehicles.values():
                    add(held)
                    walk(held)
                return
            for ref in template.children:
                walk(con_mod.instance_template_name(ref, library.object))

        for template in list(out):
            walk(template)

        # 4. **The level's own spawners.** A spawner the level declares in
        #    its own `objects/` and no pad names still fields what it holds:
        #    a kit's deploy weapon fires a round that carries one (FHSW
        #    Europe's Iwo Jima: `MortarFlareDeploy` -> its round ->
        #    `MortarFlareDeploySpawner` -> `DeployedMortarFlare`, all
        #    declared in the level). A hull declared in the mod lives in the
        #    tree's `_shared/vehicle-sounds.json` (its rule 4), but a level's
        #    own exists only while the level is loaded and that table leaves
        #    level objects out, so without this the deployed mortar's
        #    `MortarFlare.ssc` reached nothing and it fired silent. A
        #    mod-declared hull such a spawner holds is already in that table
        #    (its rule 2 reads the levels' own spawners), so only the level's
        #    own hulls are added. Kits, soldiers and hand weapons are not
        #    hulls (`_NOT_HULLS`).
        declared = getattr(library, "objects", None)
        for template in list(declared.values() if isinstance(declared, dict) else []):
            if not template.is_spawner or not _level_declared(template):
                continue
            for held in template.spawner_vehicles.values():
                hull = library.object(held)
                if (hull is None or hull.kind.lower() in _NOT_HULLS
                        or not _level_declared(hull)):
                    continue
                add(hull.name)
                walk(hull.name)
    return out


# Kinds a spawner can hold that are never a hull (`extract_vehicle_sounds`
# `NOT_HULLS`): a pickup kit's knife is a FireArms with a script, and it is
# the soldier's business, not a vehicle's.
_NOT_HULLS = frozenset({"kit", "bfsoldier", "handfirearms"})


def _level_declared(template) -> bool:
    """Whether `template` was declared in a level archive (mounted as
    `bf1942/levels/<L>/`, LOAD-5) rather than in the mod's objects."""
    source = (getattr(template, "source", "") or "").lower().replace("\\", "/")
    return source.startswith("bf1942/levels/")


def union_spawned_objects(info: LevelInfo) -> list[tuple]:
    """The objects the level's ObjectSpawners stand up, once each, with the
    layers they stand in: `(inst, modes, spawner)`.

    `inst` is the spawned template at its spawner's pose (`spawn_vehicle`
    picks the hull by the placement's team, as the pad report does). `modes`
    lists layer names in `info.modes` order, or is None when every layer has
    the pad. For `discover_level_sounds`, which looks under each for the
    level's own sound objects: Forgotten Hope's Midway hangs its siren under
    a hangar a pad places (ledger SND-32).
    """
    layers = list(info.modes)
    order: list[tuple] = []
    index: dict[tuple, int] = {}
    for layer, gameplay in info.modes.items():
        for inst in gameplay.object_spawns:
            vehicle = spawn_vehicle(inst.template, inst.team,
                                    gameplay.object_spawn_templates)
            if vehicle is None:
                continue
            key = (vehicle.lower(), inst.template.lower(), *_pose_key(inst))
            at = index.get(key)
            if at is None:
                index[key] = len(order)
                order.append((StaticInstance(template=vehicle,
                                             position=inst.position,
                                             rotation=inst.rotation),
                              inst.template, {layer}))
            else:
                order[at][2].add(layer)
    out: list[tuple] = []
    for inst, spawner, found in order:
        modes = [name for name in layers if name in found]
        out.append((inst, None if len(modes) == len(layers) else modes, spawner))
    return out


def _static_key(inst) -> tuple:
    return (inst.template.lower(), *_pose_key(inst), inst.scale, inst.color)


def union_mode_statics(info: LevelInfo, library=None) -> list[tuple]:
    """The statics a round's mode script places beyond `StaticObjects.con`,
    once each, with the layers they stand in.

    `StaticObjects.con` is what every mode shares. A mode script can add to
    it through a file it runs (`GameType.objects`): Secret Weapons'
    Hellendoorn, Kbely Airfield and Mimoyecques run
    `Conquest/AdditionalStaticObjects` from their Conquest, CoOp, Ctf and Tdm
    scripts (four V2s, two prototypes, three V3 shafts) and Telemark a
    root-level `AdditionalStaticObjects` (its two turbines). Their
    ObjectiveMode scripts run none of it: there the same spots hold the
    destroyable objective an `ObjectiveSpawners` pad makes. So a static is
    tagged with the layers whose game types create it, and a layer no game
    type loads -- Hellendoorn's `SinglePlayer/`, which its composed CoOp
    script only borrows spawns from -- gets none of them.

    Yields `(inst, modes)`, in the order the game types make them. `modes`
    lists layer names in `info.modes` order, or is None when the static is in
    every layer (its node is then untagged, like a `StaticObjects.con` one).
    Left out: a game type whose layer the level does not ship (the page falls
    back to the default layer for it, and must not show its statics there), a
    template of a gameplay kind (`is_gameplay_kind`: by what the chain
    declares, else by the library's template), and a placement that repeats a
    `StaticObjects.con` one exactly.
    """
    layers = list(info.modes)
    by_lower = {name.lower(): name for name in layers}
    shared = {_static_key(inst) for inst in info.static_objects}
    order: list[tuple] = []
    index: dict[tuple, int] = {}
    for gt in info.game_types.values():
        layer = by_lower.get(gt.mode.lower())
        if layer is None:
            continue
        for inst in gt.objects:
            name = inst.template.lower()
            kind = gt.declared.get(name)
            if kind is None and library is not None:
                template = library.object(inst.template)
                kind = template.kind if template is not None else None
            if is_gameplay_kind(kind):
                continue
            key = _static_key(inst)
            if key in shared:
                continue
            at = index.get(key)
            if at is None:
                index[key] = len(order)
                order.append((inst, {layer}))
            else:
                order[at][1].add(layer)
    if library is not None:
        # A `ControlPoints.con` placement whose template the layer does not
        # make a point of, but the load knows as scenery, is that scenery:
        # `Object.create` makes whatever owns the name
        # (`drop_shadowed_control_points`: Desert_Winds' sea mine, and
        # Roeselare's harbour sound, which only the sound reader holds).
        for layer_name, layer in info.modes.items():
            for inst in layer.control_points:
                if layer.template_for(inst) is not None:
                    continue
                template = library.object(inst.template)
                kind = (template.kind if template is not None
                        else layer.shadowed_control_points.get(inst.template.lower()))
                if kind is None or is_gameplay_kind(kind):
                    continue
                key = _static_key(inst)
                if key in shared:
                    continue
                at = index.get(key)
                if at is None:
                    index[key] = len(order)
                    order.append((inst, {layer_name}))
                else:
                    order[at][1].add(layer_name)
    out: list[tuple] = []
    for inst, found in order:
        modes = [name for name in layers if name in found]
        out.append((inst, None if len(modes) == len(layers) else modes))
    return out


# A heightmap sample is a CUT under a static when it lies CUT_GAP m or more
# below the static's origin and CUT_DROP m or more below the rim (the highest
# sample within CUT_RING m of the static), with the origin no more than
# CUT_GAP over that rim: a pit the static is seated in, not one it flies over.
# The ring is wide because FH's pits are: Omaha's run 100 m across, and a
# trench in the middle of one is seated in it all the same.
CUT_GAP = 2.0
CUT_DROP = 5.0
CUT_RING = 64.0
CUT_DEFAULT_HALF = 4.0
CUT_MAX_HALF = 16.0


def _static_half_extent(inst, assembler) -> float:
    """Half the larger horizontal extent of a static's own geometry box,
    generous (rotation ignored), or a default for a geometry-less root."""
    template = assembler.library.object(inst.template) if assembler is not None else None
    geometry = getattr(template, "geometry", None)
    box = assembler._geometry_box(geometry) if geometry else None
    if not box:
        return CUT_DEFAULT_HALF
    return min(CUT_MAX_HALF, max(box[0], box[2]) / 2)


def _cut_cells(heightmap, inst, half: float) -> set[tuple[int, int]]:
    """The heightmap samples under `inst`'s footprint that are a cut it is
    seated in (CUT_GAP, CUT_DROP, CUT_RING)."""
    if heightmap is None:
        return set()
    x, y, z = inst.position
    sp = heightmap.spacing
    cx, cz = round(x / sp), round(z / sp)
    reach = max(1, round((CUT_RING + half) / sp))
    rim = max(heightmap.height_at(cx + a, cz + b)
              for a in range(-reach, reach + 1) for b in range(-reach, reach + 1))
    if y > rim + CUT_GAP:
        return set()
    cells = set()
    for iz in range(int((z - half) // sp), int((z + half) // sp) + 2):
        for ix in range(int((x - half) // sp), int((x + half) // sp) + 2):
            if abs(ix * sp - x) > half or abs(iz * sp - z) > half:
                continue
            h = heightmap.height_at(ix, iz)
            if h > y - CUT_GAP or rim - h < CUT_DROP:
                continue
            cells.add((ix, iz))
    return cells


def cut_cover_modes(info: LevelInfo, heightmap, assembler,
                    mode_statics: list[tuple]) -> tuple[list[tuple], int]:
    """`union_mode_statics`' list with a cut cover added to the layers that
    would otherwise leave its cut open.

    A DELIBERATE DEPARTURE FROM RETAIL, made on the owner's request
    (2026-10-15, `features/fhswe-mechanics-audit`, "Omaha Charlie sector"):
    FHSWEurope's Omaha cuts its heightmap 42 m down behind the bunkers and
    covers the pits with trenches its `Conquest/AdditionalStaticObjects.con`
    alone places; its `Coop.con` runs `SinglePlayer/AdditionalStaticObjects`,
    which has none, so retail's CoOp shows open pits (TKT-3). Here a
    mode-tagged static seated in a cut also stands in every layer of the level
    where no static of that layer (a `StaticObjects.con` one, or one tagged
    with it) is over the same cut. Returns the new list and how many statics
    it widened (`scene.json` `objects.modeStatics.cutCovers`).
    """
    layers = list(info.modes)
    if not mode_statics or heightmap is None or len(layers) < 2:
        return mode_statics, 0
    sp = heightmap.spacing

    def footprint(inst):
        half = _static_half_extent(inst, assembler)
        x, _, z = inst.position
        return {(ix, iz)
                for iz in range(int((z - half) // sp), int((z + half) // sp) + 2)
                for ix in range(int((x - half) // sp), int((x + half) // sp) + 2)
                if abs(ix * sp - x) <= half and abs(iz * sp - z) <= half}

    shared = set()
    for inst in info.static_objects:
        shared |= footprint(inst)
    covered = {layer: set(shared) for layer in layers}
    cuts = []
    for inst, modes in mode_statics:
        cells = footprint(inst)
        for layer in (modes or layers):
            covered[layer] |= cells
        cuts.append(_cut_cells(heightmap, inst, _static_half_extent(inst, assembler))
                    if modes else set())
    out, widened = [], 0
    for (inst, modes), cut in zip(mode_statics, cuts):
        if not modes or not cut:
            out.append((inst, modes))
            continue
        extra = [layer for layer in layers if layer not in modes and not cut <= covered[layer]]
        if not extra:
            out.append((inst, modes))
            continue
        wider = [layer for layer in layers if layer in modes or layer in extra]
        out.append((inst, None if len(wider) == len(layers) else wider))
        widened += 1
    return out, widened


def union_control_points(info: LevelInfo) -> list[tuple]:
    """Every control point any mode places, once, tagged with its modes.

    Keyed on the starting owner as well as the pose, because the cloth baked
    onto the pole is chosen by team: Wake's `The_beach` opens Japanese in
    Conquest and American in Tdm, which is two different flags on one spot.
    Only one of them is ever in the scene at a time.
    """
    order: list[tuple] = []
    index: dict[tuple, int] = {}
    for mode, gameplay in info.modes.items():
        for inst in gameplay.control_points:
            tpl = gameplay.template_for(inst)
            team = inst.team if inst.team is not None else (tpl.team if tpl else 0)
            key = (inst.template.lower(), team, *_pose_key(inst))
            at = index.get(key)
            if at is None:
                index[key] = len(order)
                order.append((inst, tpl, [mode]))
                continue
            order[at][2].append(mode)
    return order


# `ObjectSpawnerTemplate::ObjectSpawnerTemplate` (lnxded 0x08314a70): the
# abandoned clock's words where a template sets none (ledger SPAWN-9,
# SPAWN-17).
SPAWNER_TIME_TO_LIVE = 30.0
SPAWNER_DISTANCE = 100.0
SPAWNER_DAMAGE_WHEN_LOST = 1.0


def _object_spawn_report(info: LevelInfo, gameplay=None) -> list[dict]:
    """Per-pad ObjectSpawner record: vehicle + respawn window + world pose.

    The viewer matches these to the baked spawner nodes by vehicle name and
    nearest position, then uses Min/MaxSpawnDelay (or SpawnDelay) after a wreck
    clears so the pad is walkable until the vehicle returns.
    """
    spawns = info.spawn_objects if gameplay is None else gameplay.object_spawns
    spawner_specs = (info.spawn_templates if gameplay is None
                     else gameplay.object_spawn_templates)
    out: list[dict] = []
    layer = gameplay if gameplay is not None else info.gameplay
    # The list `_control_point_report` writes, so `controlPointIndex` indexes
    # it; a placement of a template the layer never defines binds no pad.
    control_points = layer.created_control_points()
    for inst in spawns:
        vehicle = spawn_vehicle(inst.template, inst.team, spawner_specs)
        if vehicle is None:
            continue
        spec = spawner_specs.get(inst.template.lower())
        window = spec.respawn_window() if spec else None
        entry: dict = {
            "spawner": inst.template,
            "vehicle": vehicle,
            "team": inst.team,
            "position": _to_gltf_vec(inst.position),
            "rotation": list(inst.rotation),
        }
        # ObjectSpawner pads do not carry the control-point name in their own
        # ObjectSpawns record. The authored control point owns the nearest pad
        # cluster; retaining that relationship lets the viewer hide neutral
        # vehicles and re-enable them when the flag changes hands.
        nearest = None
        nearest_distance = float("inf")
        for index, point in enumerate(control_points):
            distance = math.hypot(
                inst.position[0] - point.position[0],
                inst.position[2] - point.position[2],
            )
            limit = max(60.0, layer.template_for(point).radius * 4.0)
            if distance <= limit and distance < nearest_distance:
                nearest = (index, point.template)
                nearest_distance = distance
        if nearest is not None:
            entry["controlPointIndex"] = nearest[0]
            entry["controlPointName"] = nearest[1]
        if window is not None:
            entry["minSpawnDelay"] = window[0]
            entry["maxSpawnDelay"] = window[1]
        if spec and spec.spawn_delay_at_start is not None:
            entry["spawnDelayAtStart"] = spec.spawn_delay_at_start
        # The abandoned hull's clock (ledger SPAWN-13): `spawnObject` arms
        # every vehicle it places with the template's `TimeToLive`, which runs
        # while the hull stands farther than `Distance` from its spawner with
        # nobody in or beside it, and then bills `damageWhenLost` a second.
        # Written for every pad, the ctor's 30 / 100 / 1.0 where the template
        # sets none (SPAWN-9, SPAWN-17), so a scene that has them says the
        # clock is the engine's and a scene that lacks them predates it.
        if spec:
            entry["timeToLive"] = (spec.time_to_live if spec.time_to_live is not None
                                   else SPAWNER_TIME_TO_LIVE)
            entry["distance"] = (spec.distance if spec.distance is not None
                                 else SPAWNER_DISTANCE)
            entry["damageWhenLost"] = (spec.damage_when_lost if spec.damage_when_lost is not None
                                       else SPAWNER_DAMAGE_WHEN_LOST)
        # The engine's own join of a pad to its flag: `Object.setOSId` against
        # the control point's `objectSpawnerId`. `CPEnable` / `CPDisable`
        # (lnxded 0x082840e0 / 0x08284200) give the spawner the point's team
        # and switch it on and off, and the team picks the `setObjectTemplate`
        # entry (SPAWN-2). The nearest-point guess above stays for the pads a
        # level files under no id.
        if inst.os_id is not None and inst.os_id > 0:
            entry["osId"] = inst.os_id
        # Both sides' entries when they differ (DC Final's Lost Village hands
        # out `Iraq_AA` to team 1 and `US_AA` to team 2 from one pad), or when
        # a side has none (that side's pad spawns nothing), so the side that
        # holds the pad's flag gets its own; `vehicle` is the entry for the
        # placement's own team, as before. Absent: both sides get `vehicle`.
        if spec and (len({name.lower() for name in spec.vehicles.values()}) > 1
                     or set(spec.vehicles) != {1, 2}):
            entry["templates"] = {str(team): name
                                  for team, name in sorted(spec.vehicles.items())}
        out.append(entry)
    return out


def _global_spawn_group_teams(game) -> dict[int, int]:
    """`Game.rfa`'s GlobalSpawnGroups.con: which side each ship-borne spawn
    group lists under. Read once per level; a mod without the file (or a
    game pool that could not open it) yields an empty map.
    """
    try:
        text = game.read("Bf1942/Game/GlobalSpawnGroups.con").decode("latin-1")
    except Exception:
        return {}
    from bf42.level import parse_spawn_point_manager
    return parse_spawn_point_manager(text)


class _Block:
    """One `ObjectTemplate.create` block: its kind, its children, for a
    `SpawnPoint` the words the spawn report reads, and for an `ObjectSpawner`
    the object each side gets."""

    __slots__ = ("name", "kind", "source", "order", "children", "spawn", "spawns",
                 "shuts_spawns")

    def __init__(self, name: str, kind: str | None, source: str, order: int) -> None:
        self.name = name
        self.kind = kind
        self.source = source
        self.order = order
        # [child (lower), (x, y, z), yaw] per `addTemplate`, in the order added.
        self.children: list[list] = []
        self.spawn: SoldierSpawnTemplate | None = None
        # team -> object, an ObjectSpawner's `setObjectTemplate` lines.
        self.spawns: dict[int, str] = {}
        # `disableSpawnPointsOnEnter` on a PlayerControlObject (SPAWN-39).
        self.shuts_spawns = False


class LevelFirst:
    """An objects pool whose `names()` list its scripts in the engine's load order.

    On a level load the engine empties the template namespace
    (`Game::load` 0x0805b4b0 calls `ObjectTemplateManager::deleteAll`,
    vtable +0x2c, at 0x0805b77b), runs the level's `Init.con` and the object
    scripts it runs (0x0805b785..), and only then every `.con` under
    `objects/` (`Game::loadAllConFiles` at 0x0805bc39), in case-insensitive
    path order (LOAD-5, `extract_models.load_order`); the client loads in
    the same order (BF1942.exe 0x00410d2a..0x00410e5c, then `objects/` at
    0x00410fba). A `create` of a name already declared makes nothing, for an
    ObjectTemplate (`ObjectTemplateManager::createTemplate` 0x081d5a30) and a
    GeometryTemplate alike (`GeometryTemplateManager::createTemplate`
    0x0838ad40: the name is found, the active template is set to none). So a
    template a level declares beats the mod's own of the same name: Basrah
    Nights' street lamp (its own mesh, its own alpha-tested light cone) over
    Desert Combat's, Operation Bragg's cockpits, Twin Rivers' fences.

    `run_order` is the level's run graph (`level_run_order`): the level's
    scripts it reaches go first, in the order they run, and the ones it never
    reaches go last, where they only fill a name nothing else declares (the
    rule before LOAD-2 was read). Without it every level script goes first.
    The library and the `TemplateIndex` read the pool in this order; the
    pool's paths keep their own rule (`ArchivePool.add_level_objects`).

    `ai_level` is `Game::getIsAiLevel`: the `objects/` half keeps its `/ai/`
    scripts (weapon AI, cover values) only on an AI level, which the
    viewer's game with bots is (LOAD-8, `extract_models.load_order`).
    """

    # `build_library` takes `names()` as they are, not re-sorted.
    in_load_order = True

    def __init__(self, pool, run_order: list[str] | None = None,
                 ai_level: bool = True) -> None:
        self._pool = pool
        self._run_order = run_order
        self._ai_level = ai_level

    def names(self) -> list[str]:
        names = self._pool.names()
        own = [n for n in names if n.lower().startswith("bf1942/levels/")]
        rest = load_order([n for n in names if not n.lower().startswith("bf1942/levels/")],
                          ai_level=self._ai_level)
        # The run order the caller computed, or the one the pool recorded
        # when it took the level's scripts (`add_level_objects(runs=)`).
        run_order = self._run_order
        if run_order is None:
            run_order = getattr(self._pool, "run_order", None) or None
        if run_order is None:
            return own + rest
        by_path: dict[str, str] = {}
        for name in own:
            by_path.setdefault(name.lower(), name)
        reached = [by_path[p] for p in run_order if p in by_path]
        ran = {n.lower() for n in reached}
        return reached + rest + [n for n in own if n.lower() not in ran]

    def __getattr__(self, name: str):
        return getattr(self._pool, name)


class TemplateIndex:
    """Every ObjectTemplate an objects pool declares, found by name.

    The engine keeps one template namespace. A level's `Init.con` runs its own
    object scripts (`run objects/objects`, DC Final's `run CustomObjects/INIT`)
    and the server then runs every `.con` under `objects/`
    (`Game::loadAllConFiles` 0x0805a830, called from `Game::load` at
    0x0805bc39), and an `addTemplate` names a child that may be declared in any
    of those files: No Fly Zone Day 2's hangars (level folder
    `air_hangar_bunker_m1`) add `Opp_Airbase_Spawn`, a bundle its own file
    `Opp_Airbase_Spawn_group/Opp_Airbase_Spawn.con` declares, which adds the
    `SpawnPoint` that is the Iraqi side's only way onto the map. Urban Siege's
    Nimitz is `Nimitz_Static_Heli_UrbS` in folder `objects/Nimitz`. Guessing
    the file from the template's name found neither.

    A second `create` of a name already declared makes nothing:
    `ObjectTemplateManager::createTemplate` 0x081d5a30 finds the name and
    returns with no active template, so the lines that follow configure
    nothing. The first file to declare a name owns it, in the order the
    engine runs them (`LevelFirst`: the level's own scripts, then the mod's
    `objects/` in case-insensitive path order). `active <name>` reopens a
    template wherever it was declared.
    """

    def __init__(self, objects) -> None:
        self.blocks: dict[str, _Block] = {}
        self._carried: dict[str, list] = {}
        # The spawn groups the mod's `objects/` scripts bind, in their run
        # order (`object_spawn_groups`).
        self.spawn_groups: dict[int, SpawnGroupSettings] = {}
        seen: set[str] = set()
        ordered = objects if isinstance(objects, LevelFirst) else LevelFirst(objects)
        for name in ordered.names():
            lower = name.lower()
            if not lower.endswith(".con") or lower in seen:
                continue
            seen.add(lower)
            blob = objects.try_read(name)
            if blob is None:
                continue
            text = blob.decode("latin-1", "replace")
            folded = text.lower()
            if "objecttemplate" in folded:
                self._add(name, text)
            # A level's own scripts bind theirs through `init_spawn_groups`
            # (the ones its `Init.con` runs; the rest never run, LOAD-8).
            if "spawnpointmanager" in folded and not lower.startswith("bf1942/levels/"):
                self.spawn_groups = merge_spawn_groups(
                    self.spawn_groups, parse_spawn_point_groups(text))

    def _add(self, source: str, text: str) -> None:
        current: _Block | None = None
        last: list | None = None
        for ns, cmd, args in _commands(text):
            if ns != "objecttemplate":
                continue
            tokens = args.split()
            if cmd == "create":
                last = None
                current = None
                if len(tokens) < 2:
                    continue
                key = tokens[1].lower()
                block = self.blocks.get(key)
                if block is None:
                    block = self.blocks[key] = _Block(
                        key, tokens[0].lower(), source, len(self.blocks))
                elif block.kind is not None:
                    continue            # declared already: this one makes nothing
                else:                   # reopened by `active` before its create
                    block.kind, block.source = tokens[0].lower(), source
                current = block
                if block.kind == "spawnpoint":
                    block.spawn = SoldierSpawnTemplate(name=tokens[1])
            elif cmd in ("active", "activesafe"):
                last = None
                current = None
                if tokens:
                    key = tokens[-1].lower()
                    current = self.blocks.setdefault(
                        key, _Block(key, None, source, len(self.blocks)))
            elif current is None:
                continue
            elif cmd == "setobjecttemplate" and current.kind == "objectspawner":
                if len(tokens) >= 2 and tokens[0].isdigit() and tokens[1].lower() != "none":
                    current.spawns[int(tokens[0])] = tokens[1]
            elif cmd == "addtemplate":
                last = [tokens[0].lower(), (0.0, 0.0, 0.0), 0.0] if tokens else None
                if last is not None:
                    current.children.append(last)
            elif cmd in ("setposition", "setrotation"):
                # The child the last `addTemplate` added, and nothing else
                # (`BundleTemplate::setPosition`, see `ObjectLibrary.add_con`).
                if last is None:
                    continue
                try:
                    values = tuple(float(v) for v in args.split("/")[:3])
                except ValueError:
                    continue
                if len(values) != 3:
                    continue
                if cmd == "setposition":
                    last[1] = values
                else:
                    last[2] = values[0]
            elif cmd == "disablespawnpointsonenter":
                # A bool read as a float (ConsoleClass510 0x082f4920: `!= 0`).
                try:
                    current.shuts_spawns = bool(tokens) and float(tokens[0]) != 0.0
                except ValueError:
                    pass
            elif current.spawn is not None:
                spawn = current.spawn
                if cmd == "setspawnid":
                    spawn.spawn_id = _opt_int(tokens)
                elif cmd == "setgroup":
                    spawn.group = _opt_int(tokens)
                elif cmd == "setspawnasparatroper":
                    spawn.paratrooper = bool(tokens) and tokens[0].lower() not in ("0", "c_false")
                elif cmd == "setenteronspawn":
                    spawn.enter_on_spawn = bool(tokens) and tokens[0].lower() not in ("0", "c_false")
                elif cmd == "setaienteronspawn":
                    spawn.ai_enter_on_spawn = bool(tokens) and tokens[0].lower() not in ("0", "c_false")

    def get(self, name: str) -> _Block | None:
        block = self.blocks.get(name.lower())
        return block if block is not None and block.kind is not None else None

    def spawn_points(self, root: str) -> list[tuple[_Block, tuple[float, float, float]]]:
        """Every `SpawnPoint` in `root`'s tree, with its offset in root's frame.

        Children are followed by name into whatever file declares them, one
        `addTemplate` at a time, composing each one's `setPosition` and yaw:
        most ships add their deck points one level down (`Enterprise` ->
        `lodEnterprise` -> `EnterpriseComplex`), No Fly Zone's hangars two
        (hangar -> `Opp_Airbase_Spawn` -> `Airbase_SoldierSpawn`), and a
        template added twice yields one entry per add. Only root's own tree
        counts: one Objects.con holds several complete hulls (the fletcher
        file creates `Fletcher`, `FletcherStatic` and `Fletcher2`), and their
        points are theirs. Grouped by spawn template in declaration order, each
        template's points in the order the walk meets them.
        """
        found: dict[str, list[tuple[float, float, float]]] = {}

        def walk(block: _Block, origin: tuple[float, float, float], yaw: float,
                 stack: tuple[str, ...]) -> None:
            cos_y, sin_y = math.cos(math.radians(yaw)), math.sin(math.radians(yaw))
            for child, (lx, ly, lz), child_yaw in block.children:
                # The same con-frame yaw the hull's own pose applies below.
                pos = (origin[0] + lx * cos_y + lz * sin_y,
                       origin[1] + ly,
                       origin[2] - lx * sin_y + lz * cos_y)
                sub = self.get(child)
                if sub is None:
                    continue
                if sub.spawn is not None:
                    found.setdefault(child, []).append(pos)
                elif sub.children and child not in stack and len(stack) < 16:
                    walk(sub, pos, yaw + child_yaw, stack + (child,))

        top = self.get(root)
        if top is None:
            return []
        walk(top, (0.0, 0.0, 0.0), 0.0, (top.name,))
        out = []
        for name in sorted(found, key=lambda n: self.blocks[n].order):
            out.extend((self.blocks[name], pos) for pos in found[name])
        return out


# Per objects pool, built on first use: a level's report asks once per mode.
    def carried_spawners(self, root: str) -> list[tuple[_Block, str, tuple[float, float, float], float]]:
        """Every `ObjectSpawner` in `root`'s tree that names an object:
        `(spawner, object, offset, yaw)` in root's frame, composed the way
        `spawn_points` composes. A ship's landing craft, and FH's "flying
        spawn": a static whose turning part carries a spawner 300 m up on a
        140 m arm (ledger FHR-10). The object is team 2's, else team 1's,
        the rule a child spawner's hull is baked by (`Assembler.build_node`).
        """
        cached = self._carried.get(root.lower())
        if cached is not None:
            return cached
        out: list[tuple[_Block, str, tuple[float, float, float], float]] = []

        def walk(block: _Block, origin, yaw: float, stack: tuple[str, ...]) -> None:
            cos_y, sin_y = math.cos(math.radians(yaw)), math.sin(math.radians(yaw))
            for child, (lx, ly, lz), child_yaw in block.children:
                pos = (origin[0] + lx * cos_y + lz * sin_y,
                       origin[1] + ly,
                       origin[2] - lx * sin_y + lz * cos_y)
                sub = self.get(child)
                if sub is None:
                    continue
                if sub.kind == "objectspawner":
                    held = sub.spawns.get(2) or sub.spawns.get(1)
                    if held:
                        out.append((sub, held, pos, yaw + child_yaw))
                elif sub.children and child not in stack and len(stack) < 16:
                    walk(sub, pos, yaw + child_yaw, stack + (child,))

        top = self.get(root)
        if top is not None:
            walk(top, (0.0, 0.0, 0.0), 0.0, (top.name,))
        self._carried[root.lower()] = out
        return out


_template_indexes: "weakref.WeakKeyDictionary[object, TemplateIndex]" = \
    weakref.WeakKeyDictionary()


def template_index(objects) -> TemplateIndex:
    index = _template_indexes.get(objects)
    if index is None:
        index = _template_indexes[objects] = TemplateIndex(objects)
    return index


def bind_object_spawn_groups(info: LevelInfo, objects, *layers) -> None:
    """Lay the groups the mod's `objects/` scripts bind under every layer.

    `Game::loadAllConFiles("objects/")` runs every `.con` of the mod's
    `objects.rfa` (LOAD-5, LOAD-8), and a `spawnPointManager.group N` /
    `groupTeam T` line in one is a console command like any other: it writes
    the one group table (SPAWNGRP-1). It runs after `GlobalSpawnGroups.con`
    and the level's `Init.con` and before the mode script (LOAD-15), so a
    layer's `spawnPointManagerSettings.con` (and a control point) still
    overrides it, and it overrides the global file. BF1918's
    `Vehicles/Air/ZeppelinL30/Objects.con` is the only binder of the
    Zeppelin's groups 41/42 (`groupTeam 1`): without it the Axis had no
    spawn on their airship. Ledger SPAWNGRP-14.

    The level's `Init.con` scripts are already merged into each layer
    (`init_spawn_groups`), and they run before `objects/`; where both bind
    one group the earlier run wins here. No installed mod does both.
    Idempotent: a layer is bound once (`layers` names any the info does
    not hold).
    """
    bound = template_index(objects).spawn_groups
    if not bound:
        return
    for layer in [getattr(info, "gameplay", None),
                  *(getattr(info, "modes", None) or {}).values(), *layers]:
        if layer is None or getattr(layer, "_object_groups_bound", False):
            continue
        layer._object_groups_bound = True
        layer.spawn_groups = merge_spawn_groups(bound, layer.spawn_groups)
        layer.spawn_group_teams = {n: g.team for n, g in layer.spawn_groups.items()
                                   if g.team is not None}


def _vehicle_soldier_spawn_report(info: LevelInfo, objects, game,
                                  gameplay=None) -> list[dict]:
    """The spawn points the spawned objects carry, from their templates.

    A ship's template adds `SpawnPoint` children — Wake's carrier carries
    three groups (the helm point and the deck points by the boats and the
    aircraft), its destroyer two — and `Game/GlobalSpawnGroups.con` binds each
    group to a side, so a team with no flag of its own still has somewhere to
    spawn: Wake's Japanese round opens on their ships. A building an
    ObjectSpawner places does the same: every spawn point of No Fly Zone Day
    2 is inside a hangar, tower or radar dome (bundles such as
    `Opp_Airbase_Spawn`, groups 97..99, the level's `SoldierSpawns.con` is
    empty), and Weapon Bunkers' Iraqis spawn only in their bunkers. Each
    child is `addTemplate`-ed into the object's bundle with its own
    `setPosition` offset, so the points are spread down the deck the way the
    spawn screen draws them, and the world position here is the spawner's pad
    pose with that offset rotated through it. The children are found by name
    wherever they are declared (`TemplateIndex`).
    """
    global_teams = _global_spawn_group_teams(game)
    bind_object_spawn_groups(info, objects, gameplay)
    layer_groups = (info.gameplay if gameplay is None else gameplay).spawn_groups
    spawns = info.spawn_objects if gameplay is None else gameplay.object_spawns
    spawner_specs = (info.spawn_templates if gameplay is None
                     else gameplay.object_spawn_templates)
    index = template_index(objects)
    out: list[dict] = []
    seen_pads = set()

    def carried(vehicle, origin, yaw):
        """The craft `vehicle`'s own spawners hold, at their pose in the world:
        `(vehicle, spawner, origin, yaw)` each."""
        ox, oy, oz = origin
        cos_y, sin_y = math.cos(math.radians(yaw)), math.sin(math.radians(yaw))
        for spawner, held, (lx, ly, lz), child_yaw in index.carried_spawners(vehicle):
            yield (held, spawner.name,
                   (ox + lx * cos_y + lz * sin_y, oy + ly, oz - lx * sin_y + lz * cos_y),
                   yaw + child_yaw)

    # Every object that can carry a point: what a pad stands up, what that
    # object's own spawners hold (a destroyer's landing craft), and what a
    # static's spawner holds (FH's flying spawn, ledger FHR-10).
    carriers: list[tuple] = []
    for inst in spawns:
        vehicle = spawn_vehicle(inst.template, inst.team, spawner_specs)
        if vehicle is None:
            continue
        yaw = inst.rotation[0] or 0.0
        carriers.append((vehicle, inst.template, tuple(inst.position), yaw, list(inst.rotation)))
        carriers.extend((*c, None) for c in carried(vehicle, inst.position, yaw))
    for inst in getattr(info, "static_objects", ()):
        if not index.carried_spawners(inst.template):
            continue
        carriers.extend((*c, None) for c in carried(
            inst.template, inst.position, inst.rotation[0] or 0.0))

    for vehicle, spawner_name, (ox, oy, oz), yaw, rotation in carriers:
        # None: a craft a spawner holds, not a pad's own object.
        held = rotation is None
        # Each SpawnPoint instance in this object's tree, in its local frame.
        # A SpawnPoint declared beside it that it never adds is another
        # object's, and gets no entry.
        points = index.spawn_points(vehicle)
        if not points:
            continue
        # One transform per pad: the ships spawn at their spawner's pose.
        yaw_rad = math.radians(yaw)
        cos_y, sin_y = math.cos(yaw_rad), math.sin(yaw_rad)
        pad = (vehicle, round(ox, 3), round(oy, 3), round(oz, 3))
        if pad in seen_pads:
            continue
        seen_pads.add(pad)
        pad_id = len(seen_pads)   # stable within one level report
        for block, (lx, ly, lz) in points:
            tpl, name = block.spawn, block.name
            if tpl.group is None:
                continue
            # A live `setEnterOnSpawn 1` is a seat-entry point, not a place to
            # stand: `BFSpawnPoint::getActive` wants a free seat within reach
            # and the spawn seats the player (ships research 3.3, step 6).
            # Kept and flagged (`enterOnSpawn`): FH's Hellcat, LVT and LCVP
            # are spawned into this way and no other (ledger FHR-10). Dropped
            # until 2026-10-11, when the page had no way to seat a spawn.
            # Mirror the offset's z into the viewer's frame BEFORE rotating
            # it. The pad origin is mirrored at output (`-oz` below) and the
            # hull node carries `Ry(-yaw_con)` (`gltf.quat_from_ypr`), so
            # rotating an unmirrored offset by `+yaw_con` and then mirroring
            # the sum applies the flip twice and inverts both cross terms.
            # This is `shipNode.localToWorld(lx, ly, -lz)` written out:
            # rotating (lx, -lz) by -yaw_con.
            #
            # It put 26 of Midway's 26 deck spawns off their own hull, 21 of
            # them over open water, which is why selecting a ship on the
            # spawn screen dropped the soldier into the sea at the water
            # level. Hatsuzuki's driver pad moved 41 m. Pad 8 appeared to
            # work only because its yaw is 88.19 degrees, where cos is 0.03
            # and the mis-signed term is worth under a metre.
            vx = lx * cos_y + lz * sin_y
            vz = lx * sin_y - lz * cos_y
            # The LEVEL's own `spawnPointManagerSettings.con` first.
            # `Game/GlobalSpawnGroups.con` binds the 64..77 range to the
            # fleet's decks, and a level is free to reuse those numbers
            # for something else entirely — Battle of Britain gives all
            # four of its radar towers a group in that range and declares
            # every one of them `groupTeam 2`. Reading the global file
            # alone put three of the four on the German side of the
            # spawn screen, which is the wrong end of the English Channel.
            settings = layer_groups.get(tpl.group)
            team = (settings.team if settings and settings.team is not None
                    else global_teams.get(tpl.group))
            # A group neither file binds keeps the engine's -1 and no side
            # can spawn on it (ledger SPAWNGRP-2), so it is not a spawn;
            # the spawner's own team is not a stand-in.
            if team is None:
                continue
            entry = {
                "vehicle": vehicle,
                "spawner": spawner_name,
                "pad": pad_id,
                "name": name,
                "group": tpl.group,
                "team": team,
                "position": [round(ox + vx, 3), round(oy + ly, 3),
                             round(-oz + vz, 3)],
                "rotation": rotation if rotation is not None else [yaw, 0.0, 0.0],
            }
            if tpl.paratrooper:
                entry["paratrooper"] = True
            if held or tpl.enter_on_spawn:
                # The point in its carrier's own frame (the viewer's, z
                # mirrored): a held craft is wherever its spawner is now, so
                # the page places the point off the craft, not off this bake.
                # A seat point's too, wherever its hull is: it is on only
                # while a door is within 5 m of it (ledger SPAWN-25), and a
                # hull the page floats or settles off its pad would leave
                # the bake's point behind.
                entry["carrierLocal"] = [round(lx, 3), round(ly, 3), round(-lz, 3)]
            # SPAWN-39: the carrier's `disableSpawnPointsOnEnter`. Its points
            # are off while someone holds its own seat. Written only when set.
            carrier_block = index.get(vehicle)
            if carrier_block is not None and carrier_block.shuts_spawns:
                entry["disableOnEnter"] = True
            _stamp_seat(entry, tpl)
            _stamp_audience(entry, settings)
            out.append(entry)
    return out


def static_spawner_held(library, name: str) -> tuple[str, dict] | None:
    """What a static placement of an `ObjectSpawner` puts in the world when
    the round starts: `(held template, extras.spawner stamp)`, or None.

    FinnWars places its boulders, log walls and anti-tank obstacles as bare
    spawners in `StaticObjects.con` (`Object.create siirtolohkare2`, a spawner
    holding `siirtolohkare2_PCO`, 73 on Cold_Bullet alone), so each can be
    destroyed and respawn. The engine spawns the held object at round start
    unless the spawner says `spawnDelayAtStart 1`: the Casemate recording
    `bk5xrteput` shows `createObject siirtolohkare2_PCO` at t=20.8. Before
    2026-11-29 the bake listed these under `objects.skipped` and drew none.
    The held object is chosen as a level spawn's is (team 2, then team 1).
    """
    if library is None:
        return None
    tpl = library.objects.get(name.lower())
    if tpl is None or not tpl.is_spawner or tpl.spawner_delay_at_start:
        return None
    held = tpl.spawn_vehicle_name()
    if not held or held.lower() == name.lower():
        return None
    stamp = {"name": tpl.name}
    if tpl.spawner_min_spawn_delay is not None:
        stamp["minSpawnDelay"] = tpl.spawner_min_spawn_delay
    if tpl.spawner_max_spawn_delay is not None:
        stamp["maxSpawnDelay"] = tpl.spawner_max_spawn_delay
    return held, stamp


def _place_static(assembler: Assembler, builder, inst, report,
                  seen_fail: set[str]) -> int | None:
    """A `StaticObjects.con` (or mode script) placement: its own template, or,
    when that is a bare `ObjectSpawner`, the object it holds at round start
    (`static_spawner_held`), stamped with the spawner it came from."""
    node = _place_template(assembler, builder, inst.template, inst, report,
                           seen_fail)
    if node is not None:
        return node
    held = static_spawner_held(getattr(assembler, "library", None), inst.template)
    if held is None:
        return None
    node = _place_template(assembler, builder, held[0], inst, report, seen_fail)
    if node is None:
        return None
    placed = builder.node(node)
    extras = dict(placed.extras) if isinstance(placed.extras, dict) else {}
    extras["spawner"] = held[1]
    placed.extras = extras
    return node


def _place_template(assembler: Assembler, builder, name: str, inst, report,
                     seen_fail: set[str]) -> int | None:
    key = name.lower()
    if key in seen_fail:
        return None
    node = assembler.build_node(
        builder, name, report,
        position=inst.position, rotation=inst.rotation,
        world_origin=inst.position,
    )
    if node is None:
        seen_fail.add(key)
        return None
    # `Object.geometry.scale` is a per-placement stretch, so it belongs to
    # the placed instance, not the shared template — stamped on the root
    # node after assembly so every child inherits it.
    if getattr(inst, "scale", None):
        builder.node(node).scale = inst.scale
    # Per-placement foliage tint — carried as node extras so a re-extract
    # does not need a material clone per tree; the viewer multiplies it in.
    if getattr(inst, "color", None):
        n = builder.node(node)
        extras = dict(n.extras or {})
        extras["color"] = list(inst.color)
        n.extras = extras
    return node


def level_assembler(meshes: ArchivePool, textures: ArchivePool,
                    objects: ArchivePool, library: con_mod.ObjectLibrary, *,
                    max_texture: int, include_collision: bool,
                    lightmaps: dict[tuple[str, int, int, int], str],
                    install_mod: str | None = None) -> Assembler:
    """The assembler a level bake builds its placements with.

    Collision hulls ride along. They are never drawn — `map.html` hides
    anything carrying `extras.collision` on load — and they are what a round in
    flight tests against. The budget is small because the hulls are per
    *geometry*, not per placement: El Alamein's 898 statics resolve to about 5k
    unique collision triangles, roughly 0.3 MB of buffer against a 40 MB scene.

    A level is also the one export that ships each mesh's LOD chain
    (`lod_chains`, Gap 11): the level loader swaps the rungs by distance
    (`liftLods` in viewer/level-statics.js), and nothing that loads a model
    glb does.
    """
    assembler = Assembler(meshes, textures, objects, library,
                          lod=0, max_texture=max_texture,
                          include_collision=include_collision,
                          lod_chains=True,
                          lightmaps=lightmaps,
                          install_mod=install_mod)
    # A level is spawned, so its `setRandomGeometries` children roll (KIT-2):
    # DC's Ladas and Pickups come in their three paints, in placement order.
    assembler.random_counter = 1
    # A level is loaded, so a material's texture is what the client opens
    # with this level up (`ArchivePool.engine_texture`: the chain, the level
    # folder, the alternative paths over a name the game has), and a name
    # none of those holds is drawn with `texture/defaultTexture`, as retail
    # draws it. `mount_level_pools` must have run on `textures`.
    assembler.engine_textures = True
    return assembler


def build_scene(files, info: LevelInfo, heightmap, assembler: Assembler | None,
                 *, max_texture: int, include_objects: bool,
                 out_dir: Path | None = None,
                 lightmaps: dict[tuple[str, int, int, int], str] | None = None,
                 sky_faces: list | None = None,
                 textures=None,
                 ) -> tuple[bytes, dict]:
    """The glb, and the `scene` layer of the report: what the geometry pass
    itself found (`terrain`, `objects`, `minimap`). Every con-derived key is
    a layer of its own (`scene_layers.py`), composed by `main`.

    The glb's own document `extras` carry only the level's name. Until
    2026-09-24 they carried the whole report, so a change to any con value
    (five control point settings, Brief P) changed every `scene.glb` and sent
    2.17 GB of unchanged geometry to the volume. Nothing reads a level glb's
    document extras (`level-load.js` and the headless runner read
    `scene.json`).
    """
    builder = gltf.GlbBuilder(generator="bfstats bf1942 level extractor")
    roots: list[int] = []
    tiles = files.tiles()
    terrain_report = {"tiles": len(tiles), "triangles": 0, "missingTiles": [],
                      "detail": False, "defaultTiles": 0}
    # The engine's patch: 64 heightmap samples, one Tx tile each (TERR-1).
    # 256 m on every vanilla level; Medina Ridge's 512-sample heightmap over
    # 1024 m makes 128 m, and drawing its 8x8 tiles at 256 m stretched the
    # top-left quadrant over the whole map and dropped the other 48.
    per_axis, patch = patch_grid(info.terrain.world_size, heightmap.dim)

    # The detail pass is a *stage*, not something to bake into the colour map.
    # Baking caps the grain at the tile map's own resolution: a 256 m patch at
    # 1024px is 4 texels/m, and --max-texture 512 halves that again, against the
    # 32 texels/m the engine gets by tiling a 512px detail map 16 times across
    # the same patch. The image and the key the viewer reads are the
    # `terrainDetail` layer's (`write_terrain_detail`, `scene_layers.py`); the
    # geometry pass only says whether the level has one.
    terrain_report["detail"] = _terrain_detail_image(files, info) is not None

    for col, row, entry in tiles:
        # A shipped file outside the engine's window is never drawn (TERR-2);
        # it is reported like a tile that lands off the heightmap, which is
        # what every such file in vanilla (Kbely_Airfield's ninth row) is.
        drawn = (tile_in_window(info.terrain.tex_offset_x, col, per_axis)
                 and tile_in_window(info.terrain.tex_offset_y, row, per_axis))
        primitive = tile_mesh(heightmap, info.terrain, col, row, patch) if drawn else None
        if primitive is None:
            terrain_report["missingTiles"].append(f"Tx{col:02d}x{row:02d}")
            continue
        material = None
        try:
            width, height, rgba = decode_dds(files.read(entry))
            if max_texture and max(width, height) > max_texture:
                width, height, rgba = downscale(width, height, rgba, max_texture)
            tex = builder.add_image_png(
                encode_png(width, height, rgba, drop_alpha=False),
                name=f"Tx{col:02d}x{row:02d}",
            )
            material = builder.add_material(
                name=f"Tx{col:02d}x{row:02d}", texture=tex, double_sided=False)
        except Exception as exc:
            terrain_report["missingTiles"].append(f"Tx{col:02d}x{row:02d} ({exc})")
        primitive.material = material
        terrain_report["triangles"] += len(primitive.indices) // 3
        mesh = builder.add_mesh(f"Tx{col:02d}x{row:02d}", [primitive])
        roots.append(builder.add_node(gltf.Node(
            name=f"Tx{col:02d}x{row:02d}", mesh=mesh, extras={"kind": "terrain"})))

    # Patches with no shipped tile are sea floor and out-of-area ground the
    # engine paints with the level's default texture, not holes. A level
    # shipping its own terrainDefault.dds fills everything with it; a level
    # that ships none borrows the shared texture/defaultTexture.dds from the
    # texture pool (engine xrefs 0x00642f09/0x0064316d) and fills DRY ground
    # only (level-content.md Gap 12): the wet sea floor stays unrendered,
    # invisible under the water plane.
    default_image = None
    default_kind = "terrainDefault"
    try:
        default_image = _load_level_dds(files, "terrainDefault")
    except Exception:
        default_image = None
    if default_image is None and textures is not None:
        default_image = _decode_pool_image(textures, "texture/defaultTexture")
        if default_image is not None:
            default_kind = "textureDefault"
    if default_image is not None:
        width, height, rgba = default_image
        tex = builder.add_image_png(
            encode_png(width, height, rgba, drop_alpha=False), name=default_kind)
        default_material = builder.add_material(
            name=default_kind, texture=tex, double_sided=False)
        dry_only = default_kind == "textureDefault"
        for col, row in default_patches(info.terrain, [(c, r) for c, r, _ in tiles], patch):
            primitive = patch_mesh(heightmap, col, row, patch)
            if primitive is None:
                continue
            if dry_only and max(p[1] for p in primitive.positions) <= info.terrain.water_level + 0.5:
                # The shared fallback texture fills DRY out-of-area ground only
                # (level-content.md Gap 12: the 84 dry patches on Bulge, Caen
                # and Tobruk). Wet sea floor stays unrendered, invisible under
                # the water plane, and it keeps the payload off Berlin, Wake
                # and the Pacific maps. Levels shipping their own
                # terrainDefault.dds keep today's full fill.
                continue
            primitive.material = default_material
            terrain_report["triangles"] += len(primitive.indices) // 3
            terrain_report["defaultTiles"] += 1
            mesh = builder.add_mesh(f"Fill{col:02d}x{row:02d}", [primitive])
            roots.append(builder.add_node(gltf.Node(
                name=f"Fill{col:02d}x{row:02d}", mesh=mesh,
                extras={"kind": "terrain"})))

    if sky_faces:
        prims = []
        half = 0.0
        for material_name, primitive, image in sky_faces:
            material = None
            if image is not None:
                width, height, rgba = image
                tex = builder.add_image_png(
                    encode_png(width, height, rgba, drop_alpha=True),
                    name=material_name)
                material = builder.add_material(
                    name=material_name, texture=tex, double_sided=True)
            primitive.material = material
            prims.append(primitive)
            half = max(half, *(abs(c) for p in primitive.positions for c in p))
        mesh = builder.add_mesh("sky", prims)
        roots.append(builder.add_node(gltf.Node(
            name="sky", mesh=mesh,
            extras={"kind": "sky", "halfExtent": half,
                    "heightOffset": info.sky.height_offset})))

    # The engine's water covers the world grid, not just textured patches —
    # Wake's lagoon and outer sea are mostly over default-tile sea floor.
    water = water_mesh(
        info.terrain, [(c, r) for c, r, _ in tiles],
        bounds=(0.0, 0.0, info.terrain.world_size, info.terrain.world_size))
    if water is not None:
        r, g, b = info.water_color
        water.material = builder.add_material(
            name="water",
            base_color=(r, g, b, 0.65),
            blend=True,
            double_sided=True,
        )
        mesh = builder.add_mesh("water", [water])
        roots.append(builder.add_node(gltf.Node(
            name="water", mesh=mesh, extras={"kind": "water"})))

    object_report = {
        "placed": 0,
        "skipped": [],
        "spawners": 0,
        "controlPoints": 0,
        "soldierSpawns": len(info.gameplay.soldier_spawns),
        "parts": 0,
        "triangles": 0,
        "texturesResolved": 0,
        "texturesMissing": [],
    }
    # None until the object pass runs, so a terrain-only extract is not
    # mistaken for a level whose flags all failed to assemble.
    placed_flags: set[str] | None = None
    if include_objects and assembler is not None:
        placed_flags = set()
        report = Report(root=info.name, configuration="complex", lod=0)
        seen_fail: set[str] = set()
        # `build_node` gathers `setContinousRotationSpeed` parts as it walks,
        # but only `Assembler.export` bakes them — and a level never calls it,
        # because the scene owns the builder. Bracket the object pass so the
        # level gets its clips too, or every windmill, watermill, radar bunker
        # and ship radar in it stands still.
        assembler.begin_animations()
        for inst in info.static_objects:
            node = _place_static(assembler, builder, inst, report, seen_fail)
            if node is None:
                if inst.template not in object_report["skipped"]:
                    object_report["skipped"].append(inst.template)
                continue
            roots.append(node)
            object_report["placed"] += 1
        # And the ones a mode script adds, tagged with the layers that have
        # them (`union_mode_statics`). Their count and files are reported on
        # their own, so `placed` -- and every `maps.json` row -- stays the
        # StaticObjects.con count it has always been.
        mode_placed = 0
        mode_files: list[str] = []
        mode_statics, cut_covers = cut_cover_modes(
            info, heightmap, assembler, union_mode_statics(info, assembler.library))
        for inst, modes in mode_statics:
            node = _place_static(assembler, builder, inst, report, seen_fail)
            if node is None:
                if inst.template not in object_report["skipped"]:
                    object_report["skipped"].append(inst.template)
                continue
            if modes:
                _tag_modes(builder, node, modes)
            roots.append(node)
            mode_placed += 1
            if inst.source and inst.source not in mode_files:
                mode_files.append(inst.source)
        if mode_placed:
            object_report["modeStatics"] = {"placed": mode_placed,
                                            "files": mode_files}
            if cut_covers:
                object_report["modeStatics"]["cutCovers"] = cut_covers
        spawn_fail: set[str] = set()
        spawner_nodes: list[int] = []
        # How many layers there are, so a node in all of them stays untagged
        # and a single-layer level's glb is byte-identical to a pre-modes one.
        every_mode = len(info.modes) or 1
        # An ObjectSpawner whose template is unknown, or that spawns nothing
        # for either side, yields no vehicle at all — reported the same way
        # whichever mode it came from.
        for mode_layer in info.modes.values():
            for inst in mode_layer.object_spawns:
                if spawn_vehicle(inst.template, inst.team,
                                 mode_layer.object_spawn_templates) is None \
                        and inst.template not in object_report["skipped"]:
                    object_report["skipped"].append(inst.template)
        for inst, vehicle, spec, modes, windows in union_object_spawns(info):
            node = _place_template(
                assembler, builder, vehicle, inst, report, spawn_fail)
            if node is None:
                # A pad whose object is itself a spawner (FinnWars' Hanko
                # Peninsula: `siirtolohkare2_spawner` holds `siirtolohkare2`,
                # the spawner that holds the boulder `siirtolohkare2_PCO`):
                # the inner spawner stands its object up in turn.
                inner = static_spawner_held(
                    getattr(assembler, "library", None), vehicle)
                if inner is not None:
                    node = _place_template(
                        assembler, builder, inner[0], inst, report, spawn_fail)
            if node is None:
                if vehicle not in object_report["skipped"]:
                    object_report["skipped"].append(vehicle)
                continue
            # Respawn timing lives on the ObjectSpawner, not the vehicle. Stamp
            # it onto the placed node so a map that never rewrote scene.json
            # still carries the window in the glb extras.
            window = spec.respawn_window() if spec else None
            placed = builder.node(node)
            extras_node = placed.extras if isinstance(placed.extras, dict) else {}
            extras_node = dict(extras_node)
            if len(modes) < every_mode:
                extras_node["modes"] = list(modes)
            if window is not None:
                stamp = {
                    "name": inst.template,
                    "minSpawnDelay": window[0],
                    "maxSpawnDelay": window[1],
                }
                if windows:
                    stamp["byMode"] = {
                        name: (None if pair is None else
                               {"minSpawnDelay": pair[0], "maxSpawnDelay": pair[1]})
                        for name, pair in windows.items()
                    }
                extras_node["spawner"] = stamp
            # Only when there is something to say: an empty `extras` is not the
            # same bytes as no `extras`, and a single-layer level with no
            # respawn window has nothing to add.
            if extras_node:
                placed.extras = extras_node
            spawner_nodes.append(node)
            object_report["spawners"] += 1
        if spawner_nodes:
            roots.append(builder.add_node(gltf.Node(
                name="spawners",
                children=spawner_nodes,
                extras={"kind": "spawners"},
            )))
        flag_nodes: list[int] = []
        flag_fail: set[str] = set()
        for inst, tpl, modes in union_control_points(info):
            if tpl is None or not tpl.visible:
                continue
            node = _place_template(
                assembler, builder, inst.template, inst, report, flag_fail)
            if node is None:
                # The fourth zone-only mechanism: a geometry that resolves but
                # carries no drawable primitive (Interstate 82's 53-byte
                # `nothing.sm`). Only the assembler can see that.
                continue
            _tag_modes(builder, node, modes, every_mode)
            flag_nodes.append(node)
            placed_flags.add(inst.template.lower())
            object_report["controlPoints"] += 1
            # The cloth, skinned and animated. Its joints hang under the
            # control point node so they inherit its placement; the mesh node
            # goes to the scene root because glTF ignores a skinned mesh
            # node's own transform.
            team = inst.team if inst.team is not None else tpl.team
            # Retail swaps the whole mesh per owner, so the point carries
            # every cloth any owner can wear (`flag_cloth_variants`), skinned
            # to one set of joints; the viewer shows the holder's and hides
            # the rest. A neutral point with no team-0 mesh bakes the anchor
            # and joints and no starting cloth.
            cloth_mesh, alternates = flag_cloth_variants(tpl, team)
            if not cloth_mesh and not alternates:
                continue          # no mesh for any owner: pole only
            built = _build_flag_cloth(
                builder, assembler, assembler.meshes, assembler.library,
                cloth_mesh, tpl.flag_offset, report, inst.template,
                alternates=alternates,
                teams=tuple(sorted(o for o, m in tpl.team_geometry.items()
                                   if m and cloth_mesh and m.lower() == cloth_mesh.lower())))
            if built is None:
                object_report.setdefault("flagsUnskinned", []).append(
                    cloth_mesh or alternates[0][0])
                continue
            anchor, cloths = built
            builder._nodes[node].children.append(anchor)
            for mesh_node, _geometry, _owners in cloths:
                # The cloth sits at the scene root, not under the pole, so it
                # needs the tag in its own right or a mode switch would leave
                # it flying over a pole that is no longer there.
                _tag_modes(builder, mesh_node, modes, every_mode)
                roots.append(mesh_node)
            object_report["flagCloths"] = object_report.get("flagCloths", 0) + 1
            if len(cloths) > 1 or not cloth_mesh:
                object_report["flagClothAlts"] = (
                    object_report.get("flagClothAlts", 0)
                    + len(cloths) - (1 if cloth_mesh else 0))
        if flag_nodes:
            roots.append(builder.add_node(gltf.Node(
                name="controlPoints",
                children=flag_nodes,
                extras={"kind": "controlPoints"},
            )))
        # After every placement, so one clip covers every instance sharing a
        # period — the level's nine radar-bunker dishes turn on one timeline.
        object_report["rotatingParts"] = assembler.flush_animations(builder)
        object_report["parts"] = report.parts
        object_report["triangles"] = report.triangles
        object_report["texturesResolved"] = len(report.resolved_textures)
        object_report["texturesMissing"] = sorted(set(report.missing_textures))
        object_report["unresolvedTemplates"] = sorted(set(report.unresolved_templates))
        object_report["missingMeshes"] = sorted(set(report.missing_meshes))
        object_report["lightmaps"] = len(lightmaps or {})
        # The hull budget, so the viewer can size its index before it walks the
        # scene and a load bar can account for it. These are the *unique* hulls
        # in the glb buffer — one per geometry, shared by every placement of it
        # — which is why the number is two orders smaller than the world-space
        # triangle count the viewer ends up holding.
        if assembler.include_collision:
            object_report["collision"] = {
                "parts": report.collision_parts,
                "triangles": report.collision_triangles,
                "materials": sorted(set(report.collision_materials)),
                "fromOtherLod": sorted(set(report.collision_makeup)),
            }

    if placed_flags is not None:
        # Which flags assembled, so a layer patch can rebuild each control
        # point's `visible` without the glb (`scene_layers.placed_from_report`).
        object_report["placedControlPoints"] = sorted(placed_flags)
    extras = {
        "level": info.name,
        "worldSize": info.terrain.world_size,
        "terrain": terrain_report,
        "objects": object_report,
        "skybox": None,
        "sky": None,
        "water": None,
        # `image` is filled in by `write_minimap` once the art is decoded; the
        # projection is known from the con files alone and stands on its own.
        "minimap": {"image": None, "worldToImage": _world_to_image(info)},
    }
    if not roots:
        raise ValueError("nothing renderable in this level")
    return builder.build(roots, extras={"level": info.name}), extras


# What another level's archive answers in the mesh pool, by full path: its
# StandardMeshes and their shaders, and its TreeMeshes. FHSWEurope's Apennines
# places `italy_en1_m1`, a TreeMesh whose file is
# `../bf1942/levels/battle_for_ortona-1943/CustomMeshes/Italy_en1_m1`; with
# `.tm` left out, every placement was skipped as a missing mesh.
LEVEL_MESH_EXTS = (".sm", ".rs", ".tm")


def mount_level_pools(ctx) -> None:
    """Put the level's own textures and meshes, and every other level
    archive of the chain, into the context's texture and mesh pools, the way
    the engine mounts them for this level. Once per bake, before anything
    resolves a texture or a mesh; a second call does nothing.
    """
    if getattr(ctx, "_level_pools_mounted", False):
        return
    ctx._level_pools_mounted = True
    meshes, textures, _objects, _game = ctx.pools
    info, paths = ctx.info, ctx.paths
    textures.absorb_images(meshes)
    # The level's own archives before any other level's, nearest mod and
    # newest patch first (`paths` is farthest first, and the pool keeps the
    # first registration): a texture two levels ship is this level's. Then the
    # other levels, which only fill gaps.
    for path in reversed(paths):
        textures.add_level(path, label=info.name)
    for level_name, level_path in discover_level_textures(ctx.chain):
        textures.add_level(level_path, label=level_name)
    # Every `textureManager.alternativePath`, probed in the order declared.
    textures.set_alternative_paths(info.texture_alternative_paths)
    # The level folder `Game::load` puts on the FileManager's search path
    # (`addPath`, client 0x00410ccf), for `engine_texture`.
    textures.set_level_folder(info.name)
    # And its own meshes: the level's `StandardMesh/` and `TreeMesh/` answer
    # `standardMesh/x` and `treeMesh/x` where the chain has no such file
    # (the `addPath` fallback, `ArchivePool.add_level_meshes`).
    for path in reversed(paths):
        meshes.add_level_meshes(path, label=f"{info.name} meshes")
    # Every level archive of the chain is mounted at its own path, so a level
    # can name another's files: No Fly Zone Day 2's airbase is
    # `../bf1942/levels/DC_No_Fly_Zone/standardMesh/...` and its
    # `alternativePath` is that level's `Textures/`. Tree meshes too: Ortona's
    # olive trees are `GeometryTemplate.file
    # ../bf1942/levels/Battle_for_ortona-1943/CustomMeshes/Italy_en3_m1`,
    # opened as `TreeMesh/../bf1942/levels/...` (client `0x0064b2f0`).
    for level_path in chain_level_archives(ctx.chain):
        # A truncated archive (four of FHSW's in this install end before
        # their index) is one level the game could not load either, not a
        # reason to fail every other level's bake.
        try:
            textures.mount_level(level_path, (".dds", ".tga"))
            meshes.mount_level(level_path, LEVEL_MESH_EXTS)
        except (OSError, struct.error, ValueError) as exc:
            print(f"  skipping unreadable level archive {level_path.name}: {exc}",
                  file=sys.stderr)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("level", help="level folder name, e.g. Tobruk")
    ap.add_argument("--game-dir", type=Path, default=DEFAULT_GAME_DIR)
    ap.add_argument("--mod", default="bf1942")
    ap.add_argument("--out", type=Path,
                    default=Path(__file__).resolve().parent / "viewer" / "maps")
    # 1024 is the largest texture the three retail packs ship (153 of 2492
    # .dds files; 651 more are 512), so this default is lossless for them. It
    # was 512: every 1024 terrain tile and every 1024 vehicle texture a level
    # placed was halved, against retail's own tiles at 4 texels a metre
    # (features/retail-look-parity).
    ap.add_argument("--max-texture", type=int, default=1024)
    ap.add_argument("--terrain-only", action="store_true",
                    help="skip StaticObjects (faster, for judging the ground)")
    ap.add_argument("--texture-fallback", action="append", default=[],
                    help="mod folder to borrow object textures from (repeatable)")
    ap.add_argument("--no-collision", action="store_true",
                    help="leave the collision hulls out of the glb. They are "
                         "never drawn and cost about one percent of the scene, "
                         "but a consumer that only wants pictures does not "
                         "need them, and this reproduces the older export.")
    ap.add_argument("--shared-sounds", type=Path, default=None,
                    help="directory every level's samples are deduplicated "
                         "into (default: <out>/_shared/sounds). scene.json "
                         "references it relatively, so it must stay inside the "
                         "tree that gets published.")
    ap.add_argument("--final-out", type=Path, default=None,
                    help="the maps root this level will live under once it is "
                         "published, when that differs from --out (default: "
                         "--out). Only affects the relative sound paths "
                         "written into scene.json — `extract_maps_all.py` "
                         "stages each level in its own directory and moves it "
                         "afterwards, so the write location is the wrong base "
                         "to measure those paths from.")
    ap.add_argument("--audio-format", choices=("mp3", "wav"), default="mp3",
                    help="mp3 (default) transcodes samples to LAME -V2, which "
                         "measured sample-exact through decodeAudioData so "
                         "engine layers still loop seamlessly; wav keeps the "
                         "raw PCM at roughly 8x the bytes")
    ap.add_argument("--sounds-only", action="store_true",
                    help="alias for `patch_scene.py <level> --layer sounds`: "
                         "rewrite only the `sounds` key of the published "
                         "<out>/<level>/scene.json (new samples go to the shared "
                         "directory). The glb and every other key are untouched.")
    ap.add_argument("--damage-only", action="store_true",
                    help="alias for `patch_scene.py <level> --layer damage`: "
                         "rewrite the mod's <out>/_shared/damage.json (the "
                         "MaterialManager tables and the projectile table) and "
                         "the level's `damage` key, exactly as a full bake would.")
    args = ap.parse_args()

    # Checked before any extraction rather than at the first sample: a level is
    # minutes of work, and a batch run is hours of it. Failing at the point the
    # encoder is missing — instead of after the terrain, objects and lightmaps
    # are already built — is the difference between a one-line fix and a
    # wasted run.
    if args.audio_format == "mp3" and not ffmpeg_available():
        sys.exit("ffmpeg is not on PATH, so samples cannot be transcoded.\n"
                 "Install it, or pass --audio-format wav to keep raw PCM "
                 "(roughly 8x the bytes).")

    game_dir = args.game_dir.expanduser()
    if args.damage_only or args.sounds_only:
        import patch_scene
        layer = "damage" if args.damage_only else "sounds"
        return patch_scene.main([
            args.level, "--layer", layer, "--mod", args.mod,
            # This script's --out is the tree the level folders sit in.
            "--game-dir", str(game_dir), "--tree", str(args.out),
            "--audio-format", args.audio_format,
            *(["--shared-sounds", str(args.shared_sounds)] if args.shared_sounds else []),
        ])

    import scene_layers
    # One context for the whole bake: the geometry below uses its pools and
    # library, and the report's con-derived layers are computed from the same
    # objects by the same functions `patch_scene.py` runs on a published tree.
    ctx = scene_layers.LevelContext(
        game_dir, args.mod, args.level, out=args.out, final_out=args.final_out,
        shared_sounds=args.shared_sounds, audio_format=args.audio_format,
        texture_fallback=args.texture_fallback,
        include_objects=not args.terrain_only)
    files, info, heightmap, paths = ctx.files, ctx.info, ctx.heightmap, ctx.paths
    print(f"level:    {info.name}  ({', '.join(p.name for p in paths)})", file=sys.stderr)
    print(f"world:    {info.terrain.world_size:g} m, yScale {info.terrain.y_scale}, "
          f"heightmap {heightmap.dim}x{heightmap.dim}", file=sys.stderr)
    print(f"tiles:    {len(files.tiles())}", file=sys.stderr)
    print(f"objects:  {len(info.static_objects)} placed, "
          f"{len(info.spawn_objects)} spawners", file=sys.stderr)

    assembler = None
    lightmaps: dict[tuple[str, int, int, int], str] = {}
    out_dir = ctx.level_dir()
    out_dir.mkdir(parents=True, exist_ok=True)

    meshes, textures, objects, game = ctx.pools
    # `Game.rfa` is the MaterialManager (`ctx.damage_tables`): what every
    # material is worth, what a round of material X does to a surface of
    # material Y, and which authored EffectBundle the impact plays. The
    # `damage` and `terrainMaterials` layers read it.
    mount_level_pools(ctx)
    # The library carries the level's own templates and its control point
    # templates with the flag cloth detached (`LevelContext.library`).
    library = ctx.library
    if not args.terrain_only:
        lightmaps = write_object_lightmaps(files, out_dir)
        assembler = level_assembler(
            meshes, textures, objects, library,
            max_texture=args.max_texture,
            include_collision=not args.no_collision,
            lightmaps=lightmaps,
            install_mod=args.mod)

    sky_faces = prepare_sky(info, meshes, textures)
    glb, extras = build_scene(
        files, info, heightmap, assembler,
        max_texture=args.max_texture, include_objects=not args.terrain_only,
        lightmaps=lightmaps, sky_faces=sky_faces, out_dir=out_dir,
        textures=textures,
    )
    if sky_faces:
        extras["sky"] = {
            "mesh": info.sky.mesh,
            "rotAngle": info.sky.rot_angle,
            "heightOffset": info.sky.height_offset,
            "clouds": write_cloud_assets(info, meshes, textures, out_dir),
        }
    # The ENVMAP_G_.rcm faces are the engine's water/glass reflection source
    # (`ShaderManager.setTextureParam envmap`), exported always. Without a sky
    # box they double as the background, which is at least the right palette.
    extras["envmap"], envmap_texture = write_envmap(
        textures, out_dir, info.envmap_rcm, info.envmap_alternative_paths)
    # What fills the slot: the `.rcm`, or `texture/defaultTexture` where the
    # cube fails to load (its six faces are then that one colour).
    extras["envmapTexture"] = envmap_texture
    if not sky_faces:
        # Only a cube that loaded doubles as the background.
        extras["skybox"] = (extras["envmap"] if envmap_texture != DEFAULT_TEXTURE
                            else None)
    extras["lensFlare"] = write_lens_flare(info, files, textures, out_dir)
    extras["water"] = write_water_assets(
        info, heightmap, textures, out_dir, args.max_texture)
    # The terrain's material ids (`terrain.materials`, `terrain/materials.png`)
    # are the `terrainMaterials` layer's, computed with the others below and
    # merged into the terrain block: they are addressed on the heightmap's own
    # grid, so they belong with the thing they index.
    # Merge rather than replace: `build_scene` already put the projection in,
    # and a level that ships no art still needs it so markers can be drawn on
    # a blank grid.
    if (minimap := write_minimap(files, out_dir)) is not None:
        extras["minimap"].update(minimap)

    # Every con-derived key: control points, spawns, game, environment,
    # damage, sounds and the AI scripts, through `scene_layers`.
    ctx.placed_flags = (None if args.terrain_only else {
        name.lower() for name in extras["objects"].get("placedControlPoints", [])})
    top, modes = scene_layers.compute(ctx, list(scene_layers.LAYERS))
    extras = scene_layers.compose(extras, top, modes)

    (out_dir / "scene.glb").write_bytes(glb)
    (out_dir / "scene.json").write_text(scene_layers.dump(extras))
    maps_index = args.out / "maps.json"
    listing = []
    if maps_index.is_file():
        try:
            listing = json.loads(maps_index.read_text())
        except json.JSONDecodeError:
            listing = []
    # Keep prior `loading` (and any other keys) from extract_loading_assets —
    # rewriting the whole entry here used to drop every map back to the
    # Western beach fallback in progress.js.
    prior = next(
        (e for e in listing if e.get("name", "").lower() == info.name.lower()),
        None,
    )
    listing = [e for e in listing if e.get("name", "").lower() != info.name.lower()]
    entry = {
        "name": info.name,
        "mod": args.mod,
        "glb": f"{info.name.lower()}/scene.glb",
        "report": f"{info.name.lower()}/scene.json",
        "worldSize": info.terrain.world_size,
        "tiles": extras["terrain"]["tiles"],
        "objects": extras["objects"]["placed"],
    }
    if isinstance(prior, dict):
        for key, value in prior.items():
            if key not in entry:
                entry[key] = value
    listing.append(entry)
    listing.sort(key=lambda e: e["name"].lower())
    maps_index.write_text(json.dumps(listing, indent=2))

    obj = extras["objects"]
    sky = extras.get("sky")
    water = extras.get("water")
    snd = extras.get("sounds") or {}
    amb = snd.get("ambient")
    areas = snd.get("areas") or []
    print(f"  terrain {extras['terrain']['triangles']} tris, "
          f"{len(files.tiles())} tiles"
          f" + {extras['terrain'].get('defaultTiles', 0)} default"
          f"{' + detail' if extras['terrain'].get('detail') else ''}; "
          f"objects {obj['placed']} placed ({obj.get('spawners', 0)} spawners), "
          f"{obj.get('lightmaps', 0)} lightmaps, "
          f"{len(obj['skipped'])} skipped, "
          f"{len(obj.get('texturesMissing') or [])} tex missing; "
          f"{len(glb) // 1024} KB -> {out_dir / 'scene.glb'}", file=sys.stderr)
    print(f"  sky:    {sky['mesh'] if sky else 'env cubemap fallback'}"
          f"{' + clouds' if sky and sky.get('clouds') else ''}; "
          f"water:  "
          f"{'layers ' + '/'.join(sorted(water['textures'])) if water else 'flat colour'}",
          file=sys.stderr)
    engines = snd.get("vehicles") or []
    print(f"  sounds: ambient {amb['file'] if amb else 'none'}, "
          f"{len(areas)} area/emitter sound(s), "
          f"{len(engines)} vehicle engine(s) "
          f"({sum(len(v['layers']) for v in engines)} layers), "
          f"{sum(len(v.get('weapons') or []) for v in engines)} weapon(s) "
          f"({sum(len(w['layers']) for v in engines for w in v.get('weapons') or [])}"
          " layers)", file=sys.stderr)
    return 0


# Mirroring the world in Z does not just swap the two Z faces of a cube map --
# it mirrors the *contents* of all six, each along whichever of its own axes
# tracks world Z. Swap alone leaves every face internally back-to-front against
# its neighbours, so the four side faces no longer agree along the edges they
# share and the cube reads as six separate pictures. It is invisible while the
# cube is only ever drawn as a distant background, which is why it survived
# until the sky moved onto its own SkyBox mesh and the cube was left reflecting
# off the water, where a discontinuity is a hard line across the bay.
#
# With `dir = (1, -v, -u)` for +X and `(u, 1, v)` for +Y (the glTF/GL
# convention), substituting `M = diag(1, 1, -1)` gives: the X faces and the two
# swapped Z faces mirror in u, and the Y faces mirror in v.
_FACE_MIRROR = {"px": "u", "nx": "u", "py": "v", "ny": "v", "pz": "u", "nz": "u"}


def _mirror_rgba(width: int, height: int, rgba: bytes, axis: str) -> bytes:
    out = bytearray(len(rgba))
    for y in range(height):
        src_row = (height - 1 - y) if axis == "v" else y
        base_dst = y * width * 4
        base_src = src_row * width * 4
        for x in range(width):
            src_x = (width - 1 - x) if axis == "u" else x
            out[base_dst + x * 4: base_dst + x * 4 + 4] = \
                rgba[base_src + src_x * 4: base_src + src_x * 4 + 4]
    return bytes(out)


_CUBE_FACES = ("px", "nx", "py", "ny", "pz", "nz")


def resolve_envmap(textures, rcm: str | None,
                   alternative_paths: list[str] | None = None):
    """What the client binds as the level's reflection cube, without decoding.

    `ShaderManager.setTextureParam envmap <path>` converts its texture
    argument as the line runs (`ITexture*`, 0x005a82c9 -> 0x005a42d0), through
    `TextureManager::getTexture` (vt+0x10, 0x00643040): the `.rcm` as written
    first, then the codec extensions, each through the alternative paths
    declared so far (`ArchivePool.engine_texture_candidates`). The RCM codec
    (0x00644640) reads the six `PositiveX = <path>` lines and loads each face
    with `loadSurface` (vt+0xc, 0x00641880; `ArchivePool.engine_surface`): no
    alternative path and no basename, so a face under a misspelt folder
    (Coral Sea's `Corall_sea`, Truk's `Piti`) or another mod's is missing,
    and one missing face fails the cube as a whole. A name nothing loads is
    `texture/defaultTexture` (0x00643040), the 2D texture the StandardMesh
    envmap stage then samples (`write_envmap`).

    Returns `(rcm, faces)`: the `.rcm` entry and its six glTF-axis faces, the
    archive path of each, or `(None, None)` where the slot holds the default
    texture. `rcm` None (the level never sets the param) returns
    `(None, None)` too; the caller tells the two apart.
    """
    if not rcm or textures is None:
        return None, None
    for name in textures.engine_texture_candidates(rcm, alternative_paths):
        if not name.lower().endswith(".rcm"):
            # A 2D image under the cube's name would be bound as it is; no
            # shipped level does this (the census in
            # features/level-reflection-cube-and-water-depth).
            continue
        try:
            mapping = parse_cubemap_rcm(textures.read(name).decode("latin-1"))
        except Exception as exc:  # noqa: BLE001 - a damaged entry fails its codec
            print(f"  cubemap {name}: {exc}", file=sys.stderr)
            continue
        faces = {face: textures.engine_surface(mapping[face])
                 for face in _CUBE_FACES if face in mapping}
        missing = [face for face in _CUBE_FACES if not faces.get(face)]
        if missing:
            print(f"  cubemap {name}: face {missing[0]} "
                  f"({mapping.get(missing[0], 'not named')}) does not load; "
                  f"the client draws {DEFAULT_TEXTURE}", file=sys.stderr)
            continue
        return name, faces
    return None, None


def write_envmap(textures, out_dir: Path, rcm: str | None,
                 alternative_paths: list[str] | None = None
                 ) -> tuple[list[str] | None, str | None]:
    """The level's reflection cube as `sky/<face>.png`, and the texture that
    fills the slot.

    Returns `(faces, texture)`: `texture` is the `.rcm` that loaded, or
    `DEFAULT_TEXTURE` where the cube failed (`resolve_envmap`); `(None, None)`
    when the level never names one, which leaves the StandardMesh draw
    context's +0x18 null and the envmap stage off (0x005bfa8b).

    The default texture is one 128 x 128 colour (76, 72, 74), so the stage's
    lookup of a 2D texture through the camera-space reflection vector
    (TEXCOORDINDEX 0x30000, COUNT3, 0x005bfaf7) reads that colour wherever it
    lands; six faces of it are the same draw as a cube.
    """
    if not rcm:
        return None, None
    name, mapping = resolve_envmap(textures, rcm, alternative_paths)
    decoded: dict[str, tuple[int, int, bytes]] = {}
    if mapping is not None:
        for face in _CUBE_FACES:
            try:
                decoded[face] = _decode_face(textures, mapping[face])
            except Exception as exc:  # noqa: BLE001
                # A face the codec cannot read fails the cube like a missing
                # one (0x00644640 returns 0 on the first face that does not
                # load).
                print(f"  cubemap {name}: face {face} ({mapping[face]}): {exc}; "
                      f"the client draws {DEFAULT_TEXTURE}", file=sys.stderr)
                decoded, name = {}, None
                break
    if not decoded:
        found = textures.engine_texture(DEFAULT_TEXTURE)
        if found is None:
            return None, None
        image = _decode_face(textures, found)
        decoded = dict.fromkeys(_CUBE_FACES, image)
        name = DEFAULT_TEXTURE
    sky_dir = out_dir / "sky"
    sky_dir.mkdir(parents=True, exist_ok=True)
    written: list[str] = []
    for face in _CUBE_FACES:
        width, height, rgba = decoded[face]
        rgba = _mirror_rgba(width, height, rgba, _FACE_MIRROR[face])
        (sky_dir / f"{face}.png").write_bytes(
            encode_png(width, height, rgba, drop_alpha=True))
        written.append(f"sky/{face}.png")
    return written, name


def _decode_face(textures, name: str) -> tuple[int, int, bytes]:
    raw = textures.read(name)
    if name.lower().endswith(".tga"):
        return decode_tga(raw)
    return decode_dds(raw)


if __name__ == "__main__":
    # Every glb this wrote moves its textures into the shared store
    # (optimise_mesh.py, features/mesh-asset-size); `--no-optimise` opts out.
    from optimise_mesh import run_then_optimise
    raise SystemExit(run_then_optimise(main, Path(__file__).resolve().parent / "viewer" / "maps"))
