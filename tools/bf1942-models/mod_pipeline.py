#!/usr/bin/env python3
"""The per-mod extraction recipe as code, with gates that fail closed.

    python3 mod_pipeline.py steps --mod FH                  # the ordered recipe for a mod
    python3 mod_pipeline.py run --mod FH --all-own-levels   # extract, then gate
    python3 mod_pipeline.py pick --mod FHSW --pick 10       # the next ten: single-player first, then random
    python3 mod_pipeline.py run --mod FHSW --pick 10 --no-gates   # extract those ten, complete
    python3 mod_pipeline.py run --mod FH --dry-run          # plan + read-only gates
    python3 mod_pipeline.py verify --mod FH                 # idempotent verification only
    python3 mod_pipeline.py gates --mod FHSW                # scorecard from the gates alone
    python3 mod_pipeline.py prose --write-readme            # regenerate the README step table

One source of truth. `STEPS` below is the recipe: each step names its command,
the files it needs, the files it must produce (with a minimum count), and the
steps it has to follow. `~/.cache/mod-bake/mod.sh` and the memory notes are
replaced by this list; the README table is generated from it.

Properties the throwaway script did not have:

* resumable and idempotent: a state file records each step's status; a step
  that is `done`, whose outputs still verify and whose command is unchanged,
  is skipped (`--force-steps` redoes them);
* a step's outputs are checked, not assumed: an extractor that exits 0 and
  wrote nothing is a failed step;
* a subset model re-extract never rewrites `models.json`: it runs into a
  scratch directory and copies only the changed `.glb`/`.gz`/`.report.json`
  (`reextract_models_subset`), and a full `extract_all` run has its thumb keys
  put back afterwards (`ThumbGuard`);
* a free-disk guard kills a step's process group below `--min-free-gb`;
* a step that opens a browser runs under `flock /tmp/claude-1000/chromium.lock`
  against a viewer server on its own port (never 5273, the owner's);
* after extraction the audits run as subprocesses and their JSON is merged
  into a per-level, per-mod scorecard whose tiers fail closed: a gate that did
  not run, or is not installed, can only produce `unverified`.

Nothing here publishes. Publishing is `scripts/publish-mesh-delta.py`, by hand.
"""

from __future__ import annotations

import argparse
import collections
import copy
import datetime as _dt
import fnmatch
import glob as _glob
import hashlib
import json
import os
import random
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Iterable

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
from bf42 import remote_scene  # noqa: E402  (stdlib only: remote-only levels)
from bf42 import portable  # noqa: E402  (stdlib only: locks, temp paths, process trees)
from bf42.gamedir import DEFAULT_GAME_DIR  # noqa: E402  ($BF42_GAME_DIR, else the Wine prefix)
VIEWER = HERE / "viewer"
CHROMIUM_LOCK = portable.chromium_lock_path()   # POSIX: /tmp/claude-1000/chromium.lock, as `flock` jobs use
OWNER_PORT = 5273
DEFAULT_PORT = 5312
DEFAULT_MIN_FREE_GB = 15.0
OUT_ROOT = HERE / "out" / "mod-pipeline"
GUARD_POLL_S = 10.0   # how often a running step is checked against the free-disk floor

# ---------------------------------------------------------------------------
# per-mod configuration
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ModConfig:
    """What differs between mods. Everything else is the same recipe."""

    id: str                      # tree id: viewer/{models,maps}/mods/<id>
    install: str                 # folder under the game's Mods/
    kit_flags: tuple[str, ...] = ()   # extra extract_kits.py flags
    level_all: bool = True       # pass --level-all to extract_all (30k reskin glbs on a big mod)
    pose_matrix: bool = False    # DC mods: also the soldier x weapon matrix export
    level_variants: bool = False  # a level of the mod re-declares a vehicle the chain declares (`--redeclared`)
    note: str = ""


MODS: dict[str, ModConfig] = {m.id: m for m in (
    ModConfig("fh", "FH", note="first customer; six levels baked 2026-10-10"),
    # FHSW and FHSWEurope export their kit pickups (2026-10-17): `--no-pickups`
    # came over from the service record's poses-only tree, and left every
    # dropped kit invisible in the map page. One glb a distinct bag
    # (`extract_kits.pickup_holders`): 189 for FHSW's 1,185 kits.
    ModConfig("fhsw", "FHSW", level_all=False,
              note="--level-all wrote 60,433 files and filled the disk (2026-09-30)"),
    ModConfig("fhsweurope", "FHSWEurope", level_all=False,
              note="FHSW + FH pack; chain FHSWEurope -> FHSW -> FH -> bf1942; registered 2026-10-13, no levels baked yet"),
    ModConfig("eod", "EoD", level_all=False, note="~1.5 h per full pass; parked"),
    ModConfig("desertcombat", "DesertCombat", pose_matrix=True,
              note="Iraqi voices: LANGUAGE_NATIONS keeps its `iraq` folder"),
    ModConfig("dc_final", "DC_Final", pose_matrix=True),
    ModConfig("bf1918", "bf1918", level_all=False),
    ModConfig("gcmod", "GCMOD"),
    ModConfig("interstate", "interstate"),
    ModConfig("pirates", "Pirates"),
    ModConfig("finnwars", "FinnWars",
              note="1.92d (finnwarsmod.fi); chain FinnWars -> bf1942; 72 levels; registered 2026-11-29"),
    ModConfig("infantry", "Infantry",
              note="1.3 changes kits and level spawns, including Berlin and Stalingrad"),
    ModConfig("xpack1", "XPack1"),
    ModConfig("xpack2", "XPack2", level_variants=True,
              note="Raid on Agheila re-declares Willy as the SAS jeep (rear M1919A4 seat)"),
)}


def resolve_mod(arg: str) -> ModConfig:
    """`--mod` takes a tree id (`fh`) or an install folder (`FH`), any case."""
    key = arg.lower()
    for cfg in MODS.values():
        if key in (cfg.id.lower(), cfg.install.lower()):
            return cfg
    raise SystemExit(f"unknown mod {arg!r}; configured: "
                     + ", ".join(f"{c.id} ({c.install})" for c in MODS.values())
                     + ". Add a ModConfig to mod_pipeline.MODS.")


# ---------------------------------------------------------------------------
# the recipe
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Step:
    """One recipe step.

    `cmds` are argv templates. Tokens: `{M}` install name, `{id}` tree id,
    `{models}`, `{maps}`, `{shared}` tree roots (relative to this folder),
    `{jobs}`, `{port}`, `{scratch}`; a token that is exactly `{levels...}`,
    `{kit_flags...}`, `{level_all...}`, `{redeclared...}`, `{skip_existing...}` or
    `{soldiers...}` expands to several arguments. `{skip_existing...}` is `--skip-existing`
    unless the run is `--force-steps`: a `run` over a tree whose levels were
    baked by hand bakes only the levels that have no scene yet, and a deliberate
    re-bake (an exporter fix) says so with `--force-steps`.

    `needs` are paths that must exist before the step may run. `inputs` are
    manifests whose SET (the levels of `maps.json`, the kits of `kits.json`,
    the names of `models.json`) is part of the step's up-to-date check: a step
    recorded `done` runs again when a level was added to the tree, even though
    its command did not change. This is how adding levels to a baked mod
    re-runs kits, loadouts, viewmodels, loading screens and the registry
    instead of skipping them as finished (FHSW, 2026-10-13: 17 of 50 levels
    had no first-person skins). `outputs` are
    `(glob, minimum)` pairs a finished step must satisfy; the minimum is an
    int or the name of a context count (`levels`, `models`). `after` names the
    steps that must precede it in the list (checked by the tests, not only
    documented). `fixes` is the defect class that goes unnoticed without it.
    """

    name: str
    title: str
    cmds: tuple[tuple[str, ...], ...] = ()
    needs: tuple[str, ...] = ()
    inputs: tuple[str, ...] = ()
    outputs: tuple[tuple[str, int | str], ...] = ()
    after: tuple[str, ...] = ()
    kind: str = "extract"            # extract | verify
    chromium: bool = False
    disk_guard: bool = False
    touches_models: bool = False     # may rewrite models.json: thumb keys are kept
    when: str = ""                   # config attribute that must be truthy
    action: str = ""                 # python hook instead of (or after) cmds
    fixes: str = ""
    tolerate_rc: tuple[int, ...] = ()   # exit codes that are findings, not a failure ...
    done_marker: str = ""               # ... when the log holds this line (the extractor's own summary)
    # A step's own pipeline-gap exit (poses_kit's 2) that is judged by the findings the run printed: when every
    # one of them matches `gap_pattern` (a gap in the mod's own data, e.g. a weapon with no third-person clip)
    # the step is done, the gaps are recorded in its state row (`gaps`) and reported, and the next run skips it.
    gap_rc: tuple[int, ...] = ()
    gap_marker: str = ""                # the log line that starts one gap, e.g. "level weapon unposed:"
    gap_pattern: str = ""               # the only reasons that are the mod's data, not the pipeline's
    # The extractor's own incremental flag (`--delta`), appended when the step
    # last finished with this very command and is re-run only because an input
    # set or an output moved (`wants_delta`): the extractor then builds only
    # what is missing and merges its indexes. Never on --force-steps, a changed
    # command, or a step that failed or never ran — those take the full pass.
    delta_flag: str = ""
    # What `run --refresh` (the named levels' own archives changed) does to the step: "force" re-runs it in full
    # (the level bake itself; kits, a few minutes), "delta" re-runs it incrementally even though its input sets are
    # unchanged (an edited level keeps maps.json's set the same). `refresh_arg` names the levels to re-read.
    refresh: str = ""
    refresh_arg: str = ""
    memory_gb: float = 0.0             # its scope's memory cap; 0 is STEP_MEMORY_GB


T = tuple


def _s(*a, **k) -> Step:
    return Step(*a, **k)


STEPS: tuple[Step, ...] = (
    _s("models", "Vehicle, weapon, soldier and kit-part models",
       cmds=(("python3", "extract_all.py", "--mod", "{M}", "{level_all...}",
              "--configuration-all", "--cockpit", "-j", "{jobs}", "--out", "{models}"),),
       outputs=(("{models}/models.json", 1), ("{models}/*.glb", "models")),
       disk_guard=True, touches_models=True,
       fixes="missing templates; a subset re-run would strip thumbs (see ThumbGuard)"),
    _s("ctf_props", "Capture the Flag pole and flag cloths, in the mod's own flag atlas",
       cmds=(("python3", "extract_ctf_props.py", "--mod", "{id}"),),
       outputs=(("{models}/FlagPole.glb", 1), ("{models}/FlagPole.glb.gz", 1)),
       after=("models",), touches_models=True,
       fixes="a CTF level flew vanilla's flags (DC Final's Al Nas: the Soviet flag "
             "where DesertCombat's atlas has the Iraqi one)"),
    _s("level_variants", "A level's own placed objects and its re-declared vehicles, as models of the level",
       cmds=(("python3", "extract_level_variants.py", "--mod", "{M}", "--levels", "{levels...}",
              "{redeclared...}", "--out", "{scratch}", "--install", "{models}"),),
       needs=("{models}/models.json",), after=("models",),
       touches_models=True,
       fixes="a replay on the level draws the chain's vehicle: Raid on Agheila's SAS Willy "
             "(rear gunner, M1919A4) was vanilla's jeep; a replay drew nothing for a template "
             "the level declares alone and places (Leyte of Kamikaze's hangars and fortress gun, "
             "75 templates on 19 levels in seven trees, 2026-12-08)"),
    _s("levels", "Level bakes: scene.glb, scene.json, terrain, sky, sounds, vehicle tables",
       cmds=(("python3", "extract_maps_all.py", "--mod", "{M}", "--levels", "{levels...}",
              "{skip_existing...}", "-j", "{jobs}", "--out", "{maps}"),),
       needs=("{models}/models.json",),
       refresh="force",
       outputs=(("{maps}/maps.json", 1), ("{maps}/*/scene.json", "levels"),
                ("{maps}/*/scene.glb", "levels"), ("{maps}/*/scene.glb.gz", "levels"),
                ("{shared}/vehicle-sounds.json", 1)),
       after=("models",), disk_guard=True,
       fixes="inherited vanilla levels baked as the mod's; promote wiping load.webp"),
    _s("flag_cloth", "Pose vehicle and static flag cloths in the baked glbs",
       inputs=('{maps}/maps.json',),
       cmds=(("python3", "patch_flag_cloth.py", "--mod", "{id}"),),
       after=("models", "levels"),
       fixes="flags drawn as upside-down sheets at the origin of a mast"),
    _s("optimise", "Move glb textures into the shared store, write .glb.gz",
       inputs=('{maps}/maps.json',),
       cmds=(("python3", "optimise_mesh.py", "{models}", "{maps}", "-j", "{jobs}"),),
       outputs=(("{maps}/*/scene.glb.gz", "levels"),),
       after=("levels", "flag_cloth"),
       fixes="a re-bake or a failed pair skips the optimise pass; the publisher refuses a stale .gz"),
    _s("kits", "Kits: classes, nations, loadouts, pickups, worn parts",
       inputs=('{maps}/maps.json',),
       cmds=(("python3", "extract_kits.py", "--mod", "{M}", "{kit_flags...}",
              "--maps", "{maps}/maps.json", "-j", "{jobs}", "--out", "{models}"),),
       refresh="force",
       needs=("{maps}/maps.json",), outputs=(("{models}/kits.json", 1),),
       after=("levels",), touches_models=True,
       fixes="without --maps the inherited vanilla levels bind vanilla armies onto the kits page; "
             "a pickup-only kit a placed object's own spawners lay (FHSW's cola machines) was in "
             "no kits.json and a replay drew its 404'd model as a hull (2026-10-19)"),
    _s("loadouts", "What each level deals each side, and what each kit puts in hand",
       inputs=('{maps}/maps.json',),
       cmds=(("python3", "extract_loadouts.py", "--mod", "{M}",
              "--maps", "{maps}/maps.json", "--out", "{shared}/loadouts.json"),),
       needs=("{maps}/maps.json",),
       outputs=(("{shared}/loadouts.json", 1),), after=("levels",),
       delta_flag="--delta", refresh="delta", refresh_arg="--refresh",
       fixes="soldiers spawn bare-handed and silent; a level addition re-runs it with --delta: "
             "only the new levels are read and merged (FHSWEurope 24 -> 39 min over three "
             "25-level batches as the tree grew, 2026-10-20)"),
    _s("poses_kit", "Soldier poses a player of the mod is ever seen in",
       inputs=('{maps}/maps.json', '{models}/kits.json', '{shared}/loadouts.json'),
       cmds=(("python3", "extract_pose.py", "--mod", "{M}", "--kit-poses",
              "--kits", "{models}/kits.json", "--maps", "{maps}/maps.json",
              "--loadouts", "{shared}/loadouts.json",
              "--out", "{models}/poses", "-j", "{jobs}"),),
       needs=("{models}/kits.json", "{maps}/maps.json", "{shared}/loadouts.json"),
       outputs=(("{models}/poses/*.pose.glb", 1),),
       after=("kits", "loadouts"), disk_guard=True,
       tolerate_rc=(1,), done_marker="kit-pose findings:",
       gap_rc=(2,), gap_marker="level weapon unposed:", gap_pattern=r"no \S+ state with a 3P clip",
       delta_flag="--delta", refresh="delta",
       fixes="bots hold the Colt where the kit's weapon has no pose; the player's third person "
             "keeps the previous weapon when he raises an item with none (FHSWEurope's SVT40Bay, "
             "RDG33); a weapon a level declares and hands out with no pose exits 2 and stops "
             "it (203 Hill's Arisaka30, 2026-10-15); a kit whose items the install gives no "
             "stand-aim clip exits 1 and is a finding; a level addition re-runs it with --delta: "
             "only the missing poses are exported and the matrix merges"),
    _s("poses_shared", "Shared gait, parachute, swim, death and explosion clips",
       inputs=('{models}/kits.json',),
       cmds=(("python3", "extract_pose.py", "--mod", "{M}", "--shared-assets",
              "--out", "{models}/poses"),),
       needs=("{models}/kits.json",), outputs=(("{models}/poses/gaits/*", 1),),
       after=("poses_kit",)),
    _s("poses_stances", "Each soldier's skeleton in the three stances (poses/stances.json)",
       inputs=('{models}/kits.json',),
       cmds=(("python3", "extract_stances.py", "{models}"),),
       needs=("{models}/poses/index.json",), outputs=(("{models}/poses/stances.json", 1),),
       after=("poses_shared",),
       fixes="the room server and the headless runner meet a soldier on a stand-in sphere and "
             "aim the bots at its centre, where the page hits and aims at the drawn skeleton: "
             "the bot judges then score another fight than the one a player meets"),
    _s("poses_faces", "Each soldier's animated head, its face clips and poses/faces/faces.json",
       inputs=('{models}/kits.json',),
       cmds=(("python3", "extract_pose.py", "--mod", "{M}", "--faces",
              "--out", "{models}/poses"),),
       needs=("{models}/kits.json",), outputs=(("{models}/poses/faces/faces.json", 1),),
       after=("poses_shared",),
       fixes="a new tree had no faces/: the page fetched faces.json, 404'd on every level and "
             "drew rigid heads with no blinks or lip-sync (soldier-face.js, 2026-11-13; the "
             "first tree built after it, dc_final, 2026-11-27)"),
    _s("poses_matrix", "Soldier x weapon matrix export (replay poses for non-kit weapons)",
       inputs=('{models}/kits.json',),
       cmds=(("python3", "extract_pose.py", "--mod", "{M}", "--matrix", "--export",
              "--split-only", "--soldiers", "{soldiers...}", "--out", "{models}/poses",
              "-j", "{jobs}"),),
       needs=("{models}/kits.json",), after=("poses_shared",), when="pose_matrix",
       disk_guard=True),
    _s("effects", "Shared effect library (effects.glb) and its sounds",
       cmds=(("python3", "extract_effects.py", "--mod", "{M}", "--out", "{shared}"),),
       outputs=(("{shared}/effects.glb", 1),), after=("levels",)),
    _s("loading", "Loading screens, chrome and music; loading block in maps.json",
       inputs=('{maps}/maps.json',),
       cmds=(("python3", "extract_loading_assets.py", "--output-dir", "{maps_root}",
              "--mod", "{id}"),),
       outputs=(("{shared}/load/*", 1),), after=("levels",), touches_models=False,
       fixes="levels with no loading screen along the mod chain"),
    _s("weapon_sounds", "Weapon fire, reload and bolt sounds",
       cmds=(("python3", "extract_weapon_sounds.py", "--mod", "{M}", "--out", "{models}/sounds"),),
       outputs=(("{models}/sounds/*.mp3", 1),), after=("models",)),
    _s("soldier_sounds", "Soldier bail-out sounds and soldier.json",
       cmds=(("python3", "extract_soldier_sounds.py", "--mod", "{M}", "--out", "{models}"),),
       outputs=(("{models}/sounds/soldier.json", 1),), after=("weapon_sounds",)),
    _s("collision", "Collision meshes",
       cmds=(("python3", "extract_collision_meshes.py", "--mod", "{M}", "-j", "{jobs}",
              "--out", "{shared}"),),
       outputs=(("{shared}/collision-meshes.json", 1),), after=("models",)),
    _s("level_collision", "Each level's own share of the collision file (<level>/collision-meshes.json)",
       cmds=(("python3", "extract_level_collision.py", "--mod", "{M}", "--tree", "{maps}",
              "-j", "{jobs}", "{levels...}"),),
       outputs=(("{maps}/*/collision-meshes.json", "levels"),),
       after=("models", "collision", "levels", "flag_cloth", "optimise"),
       fixes="a phone reading the mod's whole collision file (FHSWEurope's 108 MB) for one level"),
    _s("part_mobility", "Which vehicle parts meet the sea (hasMobilePhysics)",
       cmds=(("python3", "extract_part_mobility.py", "--mod", "{M}", "--out", "{shared}"),),
       outputs=(("{shared}/part-mobility.json", 1),), after=("models",),
       fixes="a seaplane drowned by its own pontoon, a static part wetting a hull"),
    _s("vehicle_ai", "Which vehicles and fixed guns a bot may board",
       cmds=(("python3", "extract_vehicle_ai.py", "--mod", "{M}",
              "--out", "{shared}/vehicle-ai.json"),),
       outputs=(("{shared}/vehicle-ai.json", 1),), after=("levels",),
       fixes="bots never board a vehicle on the mod's levels"),
    _s("tank_school", "Tank school sheet: each tank driven and fired on flat ground "
       "(drive, steadiness and their traces)",
       inputs=('{models}/models.json', '{shared}/collision-meshes.json',
               '{shared}/part-mobility.json', '{shared}/vehicle-ai.json', '{shared}/damage.json',
               '{models}/damage.json'),
       cmds=(("node", "surveys/tank_school_sheet.mjs", "--mod", "{id}",
              "--models", "{models}", "--maps", "{maps}",
              "--out", "{shared}/tank-school.json"),),
       needs=("{models}/models.json",),
       outputs=(("{shared}/tank-school.json", 1),),
       after=("models", "levels", "collision", "part_mobility", "vehicle_ai"),
       fixes="the tank school's DRIVE and HOW STEADY panels empty for the mod "
             "(Desert Combat, 2026-11-09); a re-extract or AI change leaves the sheet "
             "describing the old tanks"),
    _s("trees", "Tree billboard cards",
       cmds=(("python3", "extract_tree_billboards.py", "--mod", "{M}", "--out", "{shared}"),),
       outputs=(("{shared}/trees.json", 1),), after=("levels",),
       fixes="trees.json 404"),
    _s("bot_names", "Names a server gives bots per level",
       cmds=(("python3", "extract_bot_names.py", "--mod", "{M}",
              "--out", "{shared}/bot-names.json"),),
       outputs=(("{shared}/bot-names.json", 1),), after=("levels",)),
    _s("menu_music", "The mod's own menu loop",
       cmds=(("python3", "extract_menu_music.py", "--mod", "{id}", "--out", "{maps_root}"),),
       outputs=(("{shared}/music/menu.mp3", 1),), after=("levels",),
       fixes="the play front end plays vanilla's menu loop"),
    _s("menu_movie", "The front-end background movie",
       cmds=(("python3", "extract_menu_movie.py", "--mod", "{id}", "--out", "{maps_root}"),),
       outputs=(("{shared}/movies/*", 1),), after=("levels",)),
    _s("hud", "HUD pack: scoreboard, main menu, controls, scopes, soldier and minimap icons",
       inputs=('{maps}/maps.json',),
       cmds=(("python3", "extract_hud_mods.py", "--mod", "{M}"),),
       outputs=(("{shared}/hud/pack.json", 1),), after=("levels",),
       fixes="a mod with no HUD pack draws vanilla's"),
    _s("voices", "Radio menu, capture announcer and soldier voices",
       cmds=(("python3", "extract_radio.py", "--mod", "{M}", "--out", "{scratch}"),
             ("python3", "extract_capture_voices.py", "--mod", "{M}", "--out", "{scratch}"),
             ("python3", "extract_soldier_voices.py", "--mod", "{M}", "--out", "{scratch}")),
       outputs=(("{shared}/voices/languages.json", 1),), after=("levels",),
       action="copy_voices",
       fixes="silent radio; a language its soldiers declare, or a voice folder its scripts name, read from vanilla's place"),
    _s("ctf_voices", "Capture the Flag announcer, per nation (voices/ctf-sounds.json)",
       cmds=(("python3", "extract_ctf_voices.py", "--mod", "{M}", "--out", "{shared}"),),
       outputs=(("{shared}/voices/ctf-sounds.json", 1),), after=("voices",),
       fixes="a CTF round with no announcer"),
    _s("deployables", "Hand weapons whose round puts an object in the world",
       cmds=(("python3", "extract_deployables.py", "--mod", "{M}", "--out", "{models}"),),
       outputs=(("{models}/deployables.json", 1),), after=("models",),
       fixes="DC's mortar fired nothing; deployables.json missing (FH 2026-10-11)"),
    _s("dynamic_shadows", "Which templates cast a dynamic shadow (hasDynamicShadow)",
       cmds=(("python3", "extract_dynamic_shadows.py", "--mod", "{M}",
              "--out", "{models}/dynamic-shadows.json"),),
       outputs=(("{models}/dynamic-shadows.json", 1),), after=("models",),
       fixes="a mod's own vehicles and soldiers cast no shadow with SHADOWS on: the page "
             "falls back on vanilla's list, which names none of them"),
    _s("viewmodels", "First-person arms rigs and index.json",
       inputs=('{maps}/maps.json', '{models}/kits.json', '{shared}/loadouts.json'),
       cmds=(("python3", "extract_viewmodel.py", "--mod", "{M}",
              "--kits", "{models}/kits.json", "--maps", "{maps}/maps.json",
              "--loadouts", "{shared}/loadouts.json",
              "--out", "{models}/viewmodels", "-j", "{jobs}"),),
       needs=("{models}/kits.json", "{maps}/maps.json", "{shared}/loadouts.json"),
       outputs=(("{models}/viewmodels/index.json", 1),
                ("{models}/viewmodels/*.fp.glb", 1)),
       after=("kits", "levels", "loadouts"), disk_guard=True,
       tolerate_rc=(1,), done_marker="skins.json:",
       delta_flag="--delta", refresh="delta",
       fixes="weapons float in first person with no hands; a failed pair skips the optimise pass; "
             "a winter level's gloves and sleeves drawn in the mod's summer paint; a pair whose "
             "clip the install does not hold (FHSW's GeballteLadung, 16 pairs) exits 1 and is a "
             "finding, not a stopped recipe; a weapon a level declares and hands out with no rig "
             "exits 2 and stops it (203 Hill's GrenadeRus, 2026-10-15); a level addition re-runs "
             "it with --delta: only the missing rigs and stale level skins are built and the "
             "indexes merge; nation twins export one rig per (weapon, body) with the rest as "
             "painted index rows, and the skins decision pass skips levels whose inputs did not "
             "move (features/mesh-asset-size, phase 5 step 4)"),
    _s("dogfight_arenas", "Each level's aircraft by team, for the dogfight school's arenas",
       inputs=('{maps}/maps.json', '{models}/models.json',),
       cmds=(("python3", "extract_dogfight_arenas.py", "{maps}", "--models", "{models}"),),
       outputs=(("{maps}/dogfight-arenas.json", 1),), after=("models", "levels"),
       fixes="BF1918's WWII-sided catalogue paired no fighters, so the school had no WWI arena "
             "(features/dogfight-doctrine)"),
    _s("manifest", "Registry models/mods.json, so thumbs render the mod's models",
       inputs=('{maps}/maps.json', '{models}/models.json',),
       cmds=(("python3", "build_mods_manifest.py"),),
       outputs=(("{models_root}/mods.json", 1),),
       after=("models", "levels", "kits", "viewmodels"),
       fixes="thumbs before the manifest render vanilla's 99 models"),
    _s("thumbs", "Browse thumbnails, stamped into models.json",
       inputs=('{models}/models.json',),
       cmds=(("node", "shoot.mjs", "--thumbs", "--url", "http://127.0.0.1:{port}/?mod={id}",
              "--out", "{models}/thumbs", "--manifest", "{models}/models.json",
              "-j", "2", "--skip-existing"),),
       outputs=(("{models}/thumbs/*", "models"),), after=("manifest",),
       chromium=True, touches_models=True,
       fixes="a re-run of extract_all strips the thumb keys"),
    _s("manifest_final", "Registry again: counts are stale after any later re-bake",
       inputs=('{maps}/maps.json', '{models}/models.json',),
       cmds=(("python3", "build_mods_manifest.py"),),
       outputs=(("{models_root}/mods.json", 1),), after=("thumbs",)),
)
# The quick behaviour check of the levels this run baked: after EVERY extract
# step, since the page it drives reads what all of them write (loadouts,
# collision, voices, HUD, the registry).
STEPS = (*STEPS, _s(
    "v_behaviour_new", "Quick behaviour audit (audit_behaviour.mjs --quick, headless Chromium "
    "under flock, its own server on 5350-5359) over the levels this run baked: kits, spawns, "
    "flags, one vehicle of each kind, 20 s of bots, page errors and 404s",
    kind="verify", action="run_behaviour_new", after=tuple(s.name for s in STEPS),
    fixes="a level that bakes and verifies but cannot be played: no weapon in hand, a "
          "vehicle that will not drive, a page error on load; never earns a tier (`gates` "
          "does); off with --no-behaviour-new"))

# Extractors that are deliberately not steps, with the step or script that runs them.
# `tests/test_mod_pipeline.py` fails on any `extract_*.py` that is neither a step
# nor listed here, so a new extractor cannot be forgotten.
NOT_A_STEP: dict[str, str] = {
    "extract_models.py": "run by extract_all.py (step models); subsets go through reextract_models_subset",
    "extract_map.py": "run by extract_maps_all.py (step levels); also writes pathfinding/",
    "extract_search_maps.py": "extract_map.py writes the same folder on a full bake; a repair tool",
    "extract_vehicle_sounds.py": "extract_maps_all.py writes it after its levels (step levels)",
    "extract_vehicle_sonar.py": "extract_maps_all.py writes it after its levels (step levels)",
    "extract_vehicle_spotting.py": "extract_maps_all.py writes it after its levels (step levels)",
    "extract_hud_pack.py": "extract_hud_mods.py (step hud)",
    "extract_spawn_layout.py": "extract_hud_mods.py (step hud)",
    "extract_hud_layout.py": "extract_hud_mods.py (step hud)",
    "extract_menu_layout.py": "extract_hud_mods.py (step hud)",
    "extract_main_menu_layout.py": "extract_hud_mods.py (step hud)",
    "extract_controls_menu_layout.py": "extract_hud_mods.py (step hud)",
    "extract_scoreboard_layout.py": "extract_hud_mods.py (step hud)",
    "extract_debriefing_layout.py": "extract_hud_mods.py (step hud)",
    "extract_console_font.py": "extract_hud_mods.py (step hud)",
    "extract_score_settings.py": "extract_hud_mods.py (step hud)",
    "extract_tooltips.py": "extract_hud_mods.py (step hud)",
    "extract_general_options_layout.py": "extract_hud_mods.py (step hud)",
    "extract_custom_game_layout.py": "vanilla front-end chrome, not per mod (build_mods_manifest.MOD_INFO carries the mod's text)",
    "extract_profile_controls.py": "vanilla profile/controls defaults, not per mod",
    "extract_campaign.py": "vanilla's single-player campaign (campaign.json), not per mod "
                           "(features/single-player-campaign)",
}

# Verification steps: idempotent and read-only on the tree (they may rewrite a
# file to the bytes it already holds). `verify` runs exactly these, then the
# gates. Each is a callable in VERIFY_HOOKS; they are listed here so the README
# table and the ordering tests see them.
VERIFY_STEPS: tuple[Step, ...] = (
    _s("v_outputs", "Every step's declared outputs exist with their minimum counts",
       kind="verify", action="check_all_outputs"),
    _s("v_counts", "mods.json counts equal models.json / maps.json / poses on disk",
       kind="verify", action="check_registry_counts"),
    _s("v_gz", "Every glb has a fresh .glb.gz beside it (the publisher refuses otherwise)",
       kind="verify", action="check_gz_pairs"),
    _s("v_thumbs", "Every models.json entry names a thumb that exists",
       kind="verify", action="check_thumb_keys"),
    _s("v_levels", "Every baked level has its kits, loadouts, loading block, first-person "
       "skins and a fresh scene.glb.gz: what a level bake alone never writes",
       kind="verify", action="check_level_coverage"),
    _s("v_static", "The fast static audits (audit_mod.py: kits, vehicles, words, data, models, sound, "
       "completeness, animation, placement, textures, hud, poses, levels; no browser, one process each) finish, and "
       "no play-breaking finding is open: no kit, cannot use a weapon, cannot toggle, cannot drive",
       kind="verify", action="check_static_audits"),
    _s("v_harness", "The viewer's fast node harnesses (flight, collision, control points, audio, "
       "hand fire, seats; HARNESS_TESTS, about 25 s) pass",
       kind="verify", action="check_node_harnesses"),
)


def step_by_name(name: str) -> Step:
    for s in (*STEPS, *VERIFY_STEPS):
        if s.name == name:
            return s
    raise KeyError(name)


# ---------------------------------------------------------------------------
# context: paths, levels, template expansion
# ---------------------------------------------------------------------------


def tree_paths(mod_id: str) -> dict[str, Path]:
    """Roots for a tree id. Vanilla (`bf1942`) lives in `models/` and `maps/`."""
    if mod_id == "bf1942":
        models, maps = VIEWER / "models", VIEWER / "maps"
    else:
        models, maps = VIEWER / "models" / "mods" / mod_id, VIEWER / "maps" / "mods" / mod_id
    return {"models": models, "maps": maps, "shared": maps / "_shared",
            "models_root": VIEWER / "models", "maps_root": VIEWER / "maps"}


def default_jobs() -> int:
    """Every CPU this process may use: the steps are CPU-bound, and each
    extractor caps its own workers by free memory (`memory_capped_jobs`)."""
    return len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else (os.cpu_count() or 1)


@dataclass
class Context:
    cfg: ModConfig
    jobs: int = field(default_factory=lambda: default_jobs())
    port: int = DEFAULT_PORT
    levels: list[str] = field(default_factory=list)       # level directory names (lower case)
    level_names: list[str] = field(default_factory=list)  # level names, as extract_maps_all takes them
    scratch: Path | None = None
    game_dir: Path | None = None
    paths: dict[str, Path] = field(default_factory=dict)
    min_free_gb: float = DEFAULT_MIN_FREE_GB
    level_all_ok: bool = True
    behaviour_args: list[str] = field(default_factory=list)   # e.g. ["--quick"]
    reuse: bool = False      # merge gate outputs a previous run left, instead of re-running
    rerun_behaviour: list[str] = field(default_factory=list)  # level names to re-stage only
    force: bool = False      # --force-steps: redo done steps, and re-bake levels that have a scene
    refresh: list[str] = field(default_factory=list)   # run --refresh: these levels' own archives changed
    pick: dict | None = None   # what --pick chose, recorded in the state file
    # v_static: the fast static audits run in `verify` and after `run`. Off for
    # a Context built by hand (tests) and for --dry-run / --no-static; on from
    # the CLI.
    static_audits: bool = False
    # v_behaviour_new: the quick behaviour audit over the levels this run baked
    # (`behaviour_new_plan`). Off for a Context built by hand, --dry-run and
    # --no-behaviour-new.
    behaviour_new: bool = False
    new_levels: list[str] = field(default_factory=list)
    # --behaviour-shards N: that many headless pages at once, one level a job.
    behaviour_shards: int = 1
    # v_static's scope: the levels an incremental run named (`--levels`,
    # `--pick`, `verify --last-run`) and the time it started, so the audits
    # read those levels and the model files the run wrote. None is the full
    # pass over the tree (`verify` with no levels, or `--static-full`).
    static_levels: list[str] | None = None
    static_since: float | None = None

    def __post_init__(self):
        if not self.paths:
            self.paths = tree_paths(self.cfg.id)

    # counts a step's minimum may name
    def count(self, key: str) -> int:
        if key == "levels":
            return len(self.levels)
        if key == "models":
            mp = self.paths["models"] / "models.json"
            try:
                return max(1, len(json.loads(mp.read_text())))
            except (OSError, ValueError):
                return 1
        raise KeyError(key)

    def soldiers(self) -> list[str]:
        try:
            kits = json.loads((self.paths["models"] / "kits.json").read_text())["kits"]
        except (OSError, ValueError, KeyError):
            return []
        names = {s for k in kits for s in k.get("soldiers", [])}
        return sorted(names)


def _rel(p: Path) -> str:
    try:
        return str(p.relative_to(HERE))
    except ValueError:
        return str(p)


def expand(template: str, ctx: Context, identity: bool = False) -> str:
    """`template` with the run's values in. With `identity` the worker count
    and the viewer port stay as `{jobs}` and `{port}` (`recipe_hash`)."""
    out = template
    for key in ("models", "maps", "shared", "models_root", "maps_root"):
        out = out.replace("{" + key + "}", _rel(ctx.paths[key]))
    if not identity:
        out = out.replace("{jobs}", str(ctx.jobs)).replace("{port}", str(ctx.port))
    return (out.replace("{M}", ctx.cfg.install).replace("{id}", ctx.cfg.id)
            .replace("{scratch}", str(ctx.scratch or "<scratch>")))


def _level_all_flags(ctx: Context) -> list[str]:
    """`--level-all`, scoped to the levels the tree actually bakes.

    The discovery pass still reads every reskinning archive in the chain, so a
    template a level alone declares resolves; `--variant-levels-from` keeps the
    exported *variants* to the tree's own `maps.json`. Maintenance works on the
    exported set, not the install (CLAUDE.md): unscoped, FH's models step wrote
    1,993 variant glbs, 10.9 GB, for the 70 of its 80 level archives nobody has
    baked.
    """
    if not (ctx.cfg.level_all and ctx.level_all_ok):
        return []
    maps_json = ctx.paths["maps"] / "maps.json"
    if not maps_json.is_file():
        return ["--level-all"]
    return ["--level-all", "--variant-levels-from", _rel(maps_json)]


# The recipe's scripts that take the install folder, and the flag each calls it.
# `tests/test_mod_pipeline.py` checks the set against the scripts' own parsers.
GAME_DIR_FLAGS: dict[str, str] = {
    **{name + ".py": "--game-dir" for name in (
        "extract_all", "extract_ctf_props", "extract_level_variants", "extract_maps_all",
        "patch_flag_cloth",
        "extract_kits", "extract_loadouts", "extract_pose", "extract_effects",
        "extract_weapon_sounds", "extract_soldier_sounds", "extract_collision_meshes",
        "extract_part_mobility", "extract_tree_billboards", "extract_bot_names",
        "extract_hud_mods", "extract_radio", "extract_capture_voices",
        "extract_soldier_voices", "extract_ctf_voices", "extract_deployables",
        "extract_dynamic_shadows", "extract_viewmodel", "extract_vehicle_ai",
        "extract_loading_assets")},
    "extract_menu_music.py": "--bf1942-dir",
    "extract_menu_movie.py": "--bf1942-dir",
}


def set_game_dir(ctx: Context, game_dir: str | os.PathLike) -> None:
    """Use `game_dir` as the install everywhere: the steps get `--game-dir`, and
    anything that reads the default (`bf42.gamedir`) gets `$BF42_GAME_DIR`."""
    ctx.game_dir = Path(game_dir).expanduser()
    os.environ["BF42_GAME_DIR"] = str(ctx.game_dir)


def build_argv(step: Step, ctx: Context, game_dir: bool = True,
               identity: bool = False) -> list[list[str]]:
    """Every command of the step as a concrete argv, one per entry of `cmds`.
    With `ctx.game_dir` set (`--game-dir`), each command whose script takes the
    install folder gets it (`game_dir=False` leaves it out: the resume hash).
    `identity` leaves the worker count and the port as placeholders
    (`recipe_hash`)."""
    multi: dict[str, list[str]] = {
        "{levels...}": list(ctx.level_names or ctx.levels),
        "{kit_flags...}": list(ctx.cfg.kit_flags),
        "{level_all...}": _level_all_flags(ctx),
        "{redeclared...}": ["--redeclared"] if ctx.cfg.level_variants else [],
        "{skip_existing...}": [] if ctx.force else ["--skip-existing"],
        "{soldiers...}": ctx.soldiers(),
    }
    argvs = []
    for cmd in step.cmds:
        argv: list[str] = []
        for tok in cmd:
            if tok in multi:
                argv.extend(multi[tok])
            else:
                argv.append(expand(tok, ctx, identity))
        flag = GAME_DIR_FLAGS.get(argv[1]) if len(argv) > 1 and argv[0] == "python3" else None
        if game_dir and ctx.game_dir and flag:
            argv += [flag, str(ctx.game_dir)]
        argvs.append(argv)
    return argvs


def command_hash(argvs: list[list[str]]) -> str:
    return hashlib.sha1(json.dumps(argvs).encode()).hexdigest()[:12]


def recipe_hash(step: Step, ctx: Context) -> str:
    """What a step is, as the state file records it: its commands without the
    install's place (`--game-dir`), the worker count or the viewer port. Those
    say how a run went, not what it makes. With `-j` in, a run at `-j 8` after
    one at the default planned FHSW's 70-minute models pass and every other
    done step again (2026-12-08)."""
    return command_hash(build_argv(step, ctx, game_dir=False, identity=True))


def same_recipe(recorded: str | None, step: Step, ctx: Context, h: str) -> bool:
    """True when a recorded hash is this step's recipe: `h` itself, or what a
    pipeline from before 2026-12-08 recorded for it, the command as run with
    its `-j` value in (any worker count up to 128, the port as this run has
    it)."""
    if not recorded:
        return False
    if recorded == h:
        return True
    template = build_argv(step, ctx, game_dir=False, identity=True)
    port = str(ctx.port)
    return any(recorded == command_hash([[tok.replace("{jobs}", str(jobs)).replace("{port}", port)
                                          for tok in argv] for argv in template])
               for jobs in range(1, 129))


def manifest_set(path: Path) -> list[str]:
    """The set a manifest defines, as a sorted list: the level directories of
    a `maps.json`, the kits (with the levels each binds) of a `kits.json`, the
    names of a `models.json`. Anything else is its bytes' hash. A manifest's
    OTHER keys (a `loading` block, a `thumb`) are not part of it, so a step
    that rewrites them does not make every reader of the file stale."""
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return []
    name = path.name
    if name == "maps.json" and isinstance(data, list):
        return sorted((r.get("report") or r.get("glb") or "").split("/")[0].lower()
                      for r in data if isinstance(r, dict))
    if name == "kits.json" and isinstance(data, dict) and isinstance(data.get("kits"), list):
        return sorted(f"{k.get('name', '')}:" + ",".join(sorted(str(x).lower() for x in k.get("levels") or []))
                      for k in data["kits"] if isinstance(k, dict))
    if name == "models.json" and isinstance(data, list):
        return sorted(str(e.get("name", "")) for e in data if isinstance(e, dict))
    return [hashlib.sha1(path.read_bytes()).hexdigest()]


def input_fingerprint(step: Step, ctx: Context) -> str:
    """One hash over the sets of every `inputs` manifest; empty for a step
    with none. A missing manifest fingerprints as absent, so a step first run
    before its input existed is redone once the input appears."""
    if not step.inputs:
        return ""
    parts = {expand(i, ctx): manifest_set(HERE / expand(i, ctx)) for i in step.inputs}
    return hashlib.sha1(json.dumps(parts, sort_keys=True).encode()).hexdigest()[:12]


def glob_outputs(full: Path) -> tuple[int, int]:
    """(files a pattern finds, how many of them are remote-only scenes).

    A level whose scene glbs were evicted to the volume (`evict_levels.py`,
    `bf42/remote_scene.py`) still has its `scene.glb` / `.gz` / `.br`, as far
    as a step's outputs go: counting only what is on disk would make every
    full-tree run re-bake (and fail) the evicted levels."""
    found = set(_glob.glob(str(full)))
    remote = 0
    if full.name in remote_scene.SCENE_FILES:
        for level_dir in _glob.glob(str(full.parent)):
            hit = str(Path(level_dir) / full.name)
            if hit not in found and remote_scene.has_file(Path(level_dir), full.name):
                remote += 1
    return len(found) + remote, remote


def check_outputs(step: Step, ctx: Context) -> list[dict]:
    """Each declared output with what was found and whether it meets its minimum."""
    rows = []
    for pattern, minimum in step.outputs:
        need = ctx.count(minimum) if isinstance(minimum, str) else minimum
        full = HERE / expand(pattern, ctx)
        found, remote = glob_outputs(full)
        row = {"pattern": expand(pattern, ctx), "found": found,
               "minimum": need, "ok": found >= need}
        if remote:
            row["remote"] = remote
        rows.append(row)
    return rows


def check_needs(step: Step, ctx: Context) -> list[str]:
    return [expand(n, ctx) for n in step.needs if not (HERE / expand(n, ctx)).exists()]


# ---------------------------------------------------------------------------
# levels
# ---------------------------------------------------------------------------


def baked_levels(ctx: Context) -> tuple[list[str], list[str]]:
    """(directory names, level names) listed in the tree's maps.json."""
    mp = ctx.paths["maps"] / "maps.json"
    try:
        rows = json.loads(mp.read_text())
    except (OSError, ValueError):
        return [], []
    dirs, names = [], []
    for r in rows:
        d = (r.get("report") or r.get("glb") or "").split("/")[0]
        if d:
            dirs.append(d)
            names.append(r.get("name") or d)
    return dirs, names


def is_level_archive(archive: Path) -> bool:
    """Whether a `levels/*.rfa` is a level: it carries the level's `Init.con`.
    FHSW's `_TEXTURE_GENERAL`, `_TEXTURE_SPECIAL` and `_TEXTURE_GENERAL_GER`
    sit beside the levels and are texture packs the levels draw from; the
    picker offered them as levels to bake. An unreadable archive is kept, so
    the bake reports it rather than the picker hiding it."""
    sys.path.insert(0, str(HERE))
    from bf42.rfa import RfaArchive  # noqa: PLC0415
    try:
        names = RfaArchive(archive).entries
    except Exception:  # noqa: BLE001 - the bake says what is wrong with it
        return True
    return any(str(n).lower().endswith("/init.con") for n in names)


def own_level_archives(ctx: Context) -> list[tuple[str, Path]]:
    """(name, archive) for every level the mod's own archives hold
    (`discover_levels` on the mod alone, not its parents), texture packs
    left out (`is_level_archive`)."""
    sys.path.insert(0, str(HERE))
    from extract_models import DEFAULT_GAME_DIR, discover_levels, mod_chain  # noqa: PLC0415
    chain = mod_chain(ctx.game_dir or DEFAULT_GAME_DIR, ctx.cfg.install)
    return [(n, a) for n, a in discover_levels(chain[:1]) if is_level_archive(a)]


def own_levels(ctx: Context) -> list[str]:
    """Level names the mod's own archives hold: the set `--all-own-levels` bakes."""
    return [n for n, _ in own_level_archives(ctx)]


def level_has_singleplayer(archive: Path) -> bool:
    """Whether a level archive ships single-player data (a `SinglePlayer/`
    layer, `SinglePlayerAllied.con` or `SinglePlayerAxis.con`): the game's own
    rule for listing a level under Instant Battle, and the levels a bot can be
    put on. A truncated archive reads as no."""
    sys.path.insert(0, str(HERE))
    from bf42.rfa import RfaArchive  # noqa: PLC0415
    try:
        names = RfaArchive(archive).entries
    except Exception:  # noqa: BLE001 - an unreadable archive is simply not single-player
        return False
    return any("singleplayer" in n.lower() for n in names)


def pick_levels(own: list[tuple[str, Path]], baked: set[str], n: int, *,
                has_sp: Callable[[Path], bool] = level_has_singleplayer,
                prefer_sp: bool = True, seed: int | None = None) -> dict:
    """The next `n` levels to bake: the mod's own levels not yet in the tree,
    those with single-player data first (alphabetical), the rest in a random
    order seeded by `seed` so the choice can be repeated. `baked` is lower-case
    directory names."""
    candidates = [(name, path) for name, path in own if name.lower() not in baked]
    sp = sorted(name for name, path in candidates if prefer_sp and has_sp(path))
    rest = [name for name, _ in candidates if name not in set(sp)]
    rng = random.Random(seed)
    rng.shuffle(rest)
    chosen = (sp + rest)[:n]
    return {"chosen": chosen,
            "singleplayer": [c for c in chosen if c in sp],
            "random": [c for c in chosen if c not in sp],
            "candidates": len(candidates), "seed": seed}


def estimate_level_all_gb(ctx: Context) -> float:
    """Raw size of a `--level-all` models pass: archive GB x ~6 (FHSW 2026-09-30).

    Only the levels a variant is exported for count, which is the tree's
    `maps.json` (`_level_all_flags`). Measuring the whole install instead would
    disable `--level-all` on a mod that bakes ten of eighty levels.
    """
    sys.path.insert(0, str(HERE))
    try:
        from extract_models import DEFAULT_GAME_DIR, discover_levels, mod_chain  # noqa: PLC0415
        chain = mod_chain(ctx.game_dir or DEFAULT_GAME_DIR, ctx.cfg.install)
        levels = discover_levels(chain[:1])
        maps_json = ctx.paths["maps"] / "maps.json"
        if maps_json.is_file():
            exported = {row["name"].lower() for row in json.loads(maps_json.read_text())}
            levels = [(n, p) for n, p in levels if n.lower() in exported]
        total = sum(p.stat().st_size for _n, p in levels)
    except Exception:  # noqa: BLE001 - an estimate must never stop a run
        return 0.0
    return total / 1e9 * 6


def free_gb(path: Path = VIEWER) -> float:
    return shutil.disk_usage(path).free / 1e9


# ---------------------------------------------------------------------------
# thumbs and subset re-extracts: models.json is never rewritten by a subset
# ---------------------------------------------------------------------------

THUMB_KEYS = ("thumb",)


class ThumbGuard:
    """Snapshot the thumb keys of models.json and put back any a step dropped.

    `extract_all` rewrites models.json without them; `shoot.mjs --thumbs`
    stamps them. A step that touches models.json runs inside this guard so the
    keys survive whatever it does, as long as the thumb file is still on disk.
    """

    def __init__(self, models_dir: Path):
        self.dir = models_dir
        self.saved: dict[str, dict] = {}

    def __enter__(self):
        mp = self.dir / "models.json"
        try:
            for e in json.loads(mp.read_text()):
                kept = {k: e[k] for k in THUMB_KEYS if k in e}
                if kept:
                    self.saved[e["name"]] = kept
        except (OSError, ValueError, TypeError):
            pass
        return self

    def __exit__(self, *exc):
        if exc[0] is None:
            self.restore()
        return False

    def restore(self) -> int:
        mp = self.dir / "models.json"
        if not self.saved or not mp.is_file():
            return 0
        entries = json.loads(mp.read_text())
        n = 0
        for e in entries:
            for k, v in self.saved.get(e.get("name"), {}).items():
                if k not in e and (self.dir / v).is_file():
                    e[k] = v
                    n += 1
        if n:
            mp.write_text(json.dumps(entries, indent=2))
        return n


#: What an `extract_models.py` run writes for the whole tree, not for the
#: templates it was given: a subset run's copy never replaces the tree's.
TREE_WIDE_OUTPUTS = frozenset({"models.json", "damage.json"})


def copy_changed(scratch: Path, tree: Path) -> list[str]:
    """Copy files from a scratch extract into the tree where the bytes differ.

    Only per-template outputs move: `models.json`, `damage.json` (the whole
    chain's table, which every run writes) and anything in a subdirectory stay
    behind. Returns the names written. A subset run once replaced four trees'
    `damage.json` with the table of an install the tree was not built from
    (2026-12-08); the table is the models step's alone.
    """
    written = []
    for src in sorted(scratch.iterdir()):
        if not src.is_file() or src.name in TREE_WIDE_OUTPUTS:
            continue
        dst = tree / src.name
        if dst.is_file() and dst.read_bytes() == src.read_bytes():
            continue
        tmp = dst.with_name(f".{dst.name}.{os.getpid()}.tmp")
        shutil.copyfile(src, tmp)
        os.replace(tmp, dst)
        written.append(src.name)
    return written


def merge_manifest(tree_models_json: Path, scratch_models_json: Path) -> int:
    """Update the tree's entries from a scratch manifest for the templates it
    holds, keeping thumb keys and every entry the scratch run did not touch."""
    tree = json.loads(tree_models_json.read_text())
    fresh = {e["name"]: e for e in json.loads(scratch_models_json.read_text())}
    n = 0
    for i, e in enumerate(tree):
        new = fresh.pop(e.get("name"), None)
        if new is None:
            continue
        merged = dict(new)
        for k in THUMB_KEYS:
            if k in e:
                merged[k] = e[k]
        if merged != e:
            tree[i] = merged
            n += 1
    for new in fresh.values():  # a template the tree did not have yet
        tree.append(new)
        n += 1
    if n:
        tree_models_json.write_text(json.dumps(tree, indent=2))
    return n


def reextract_models_subset(ctx: Context, templates: list[str], *, dry_run: bool = False) -> dict:
    """Re-extract some templates without ever rewriting the tree's models.json.

    The extractor runs into a scratch directory; only changed per-template
    files are copied across and only those templates' manifest rows merged.
    """
    models = ctx.paths["models"]
    OUT_ROOT.mkdir(parents=True, exist_ok=True)
    scratch = Path(tempfile.mkdtemp(prefix=f"subset-{ctx.cfg.id}-", dir=str(OUT_ROOT)))
    argv = [portable.python_cmd(), "extract_models.py", "--mod", ctx.cfg.install, "--configuration-all",
            "--cockpit", "-j", str(ctx.jobs), "--out", str(scratch), *templates]
    if dry_run:
        shutil.rmtree(scratch, ignore_errors=True)
        return {"argv": argv, "written": [], "merged": 0, "scratch": str(scratch)}
    subprocess.run(argv, cwd=HERE, check=True)
    guard = ThumbGuard(models)
    with guard:
        written = copy_changed(scratch, models)
        merged = merge_manifest(models / "models.json", scratch / "models.json")
    shutil.rmtree(scratch, ignore_errors=True)
    return {"argv": argv, "written": written, "merged": merged,
            "then": "run optimise_mesh.py over the tree to move textures to the shared store"}


# ---------------------------------------------------------------------------
# state file
# ---------------------------------------------------------------------------


class State:
    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.RLock()   # steps record themselves from worker threads
        try:
            self.data = json.loads(path.read_text())
        except (OSError, ValueError):
            self.data = {"steps": {}}

    def get(self, name: str) -> dict:
        with self.lock:
            return self.data["steps"].get(name, {})

    def set(self, name: str, **kw):
        with self.lock:
            self.data["steps"].setdefault(name, {}).update(kw)
            self.save()

    def save(self):
        with self.lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.data, indent=2, sort_keys=True))
            os.replace(tmp, self.path)


def now() -> str:
    return _dt.datetime.now().isoformat(timespec="seconds")


# ---------------------------------------------------------------------------
# running steps
# ---------------------------------------------------------------------------


def last_run_log(text: str) -> str:
    """The log text of the latest run: step logs are appended to, each run opening with an `=== <iso time> <argv>`."""
    parts = re.split(r"(?m)^(?==== \d{4}-\d\d-\d\dT)", text)
    return parts[-1] if parts else text


def known_gaps(s: Step, rc: int, log_text: str) -> list[str] | None:
    """The gap lines of a run that exited `rc` when the step may count them as done, else None. Every line the run
    printed under `gap_marker` must give a reason matching `gap_pattern` (the mod's data lacks the clip); one that
    gives any other reason is the pipeline's own failure and the step stays failed."""
    if rc not in s.gap_rc or not s.gap_marker:
        return None
    lines = [l.strip() for l in last_run_log(log_text).splitlines() if s.gap_marker in l and not l.startswith("===")]
    if not lines:
        return None
    pat = re.compile(s.gap_pattern) if s.gap_pattern else None
    if pat and not all(pat.search(l) for l in lines):
        return None
    return lines


class DiskGuardTripped(Exception):
    pass


class MemoryCapTripped(Exception):
    pass


# Every command the pipeline starts runs in a systemd scope inside one slice.
# The slice is capped at the machine's memory less PIPELINE_RESERVE_GB, so the
# pipeline as a whole can never take the desktop down with it; each step's own
# scope is capped at STEP_MEMORY_GB (or its `Step.memory_gb`), so one runaway
# is killed early and alone. 2026-10-20: the static pass ran the 62 GB PC out
# of memory twice, a hard freeze and an OOM kill of the desktop session.
PIPELINE_SLICE = "bf42-pipeline.slice"
PIPELINE_RESERVE_GB = 12.0
STEP_MEMORY_GB = 24.0
_slice_ready: bool | None = None


def mem_total_gb() -> float:
    """MemTotal, GB; a large number where /proc/meminfo is absent."""
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemTotal:"):
                return int(line.split()[1]) / 1048576
    except (OSError, ValueError, IndexError):
        pass
    return 1e9


def memory_scoped() -> bool:
    """Whether commands run in capped scopes: systemd-run is present and the
    slice could be capped (a session with no user manager runs them bare)."""
    global _slice_ready
    if os.environ.get("BF_PIPELINE_NO_SCOPE") == "1" or shutil.which("systemd-run") is None:
        return False
    if _slice_ready is None:
        cap = max(4.0, mem_total_gb() - PIPELINE_RESERVE_GB)
        try:
            p = subprocess.run(["systemctl", "--user", "set-property", "--runtime", PIPELINE_SLICE,
                                f"MemoryMax={cap:.0f}G", "MemorySwapMax=0"],
                               capture_output=True, text=True, timeout=20)
            _slice_ready = p.returncode == 0
        except (OSError, subprocess.SubprocessError):
            _slice_ready = False
        if not _slice_ready:
            print("warning: could not cap the pipeline slice; commands run without "
                  "memory scopes", file=sys.stderr)
    return _slice_ready


def scoped_argv(argv: list[str], cap_gb: float) -> list[str]:
    """`argv` inside a memory-capped scope of the pipeline slice."""
    cap = min(cap_gb, max(4.0, mem_total_gb() - PIPELINE_RESERVE_GB))
    return ["systemd-run", "--user", "--scope", "--quiet", f"--slice={PIPELINE_SLICE}",
            "-p", f"MemoryMax={cap:.0f}G", "-p", "MemorySwapMax=0", *argv]


def killed_at_cap(rc: int) -> bool:
    """A scoped command the kernel's OOM killer ended at its cap: SIGKILL."""
    return portable.killed_by_sigkill(rc)


class chromium_lock:
    """The same advisory lock `flock /tmp/claude-1000/chromium.lock <cmd>` takes
    (POSIX; `msvcrt.locking` on Windows), held by this process, so a step's
    timeout starts when it has the browser and not while it queues behind
    someone else's run."""

    def __enter__(self):
        self.lock = portable.FileLock(CHROMIUM_LOCK)
        self.lock.acquire()
        # Another session films on the GPU while this flag exists; wait for it.
        flag = portable.gpu_busy_flag_path()
        while flag.exists():
            print(f"chromium: waiting, {flag} exists", file=sys.stderr, flush=True)
            time.sleep(30)
        return self

    def __exit__(self, *exc):
        self.lock.release()
        return False


def run_argv(argv: list[str], *, log: Path, guard: bool, min_free_gb: float,
             chromium: bool, env: dict | None = None,
             memory_gb: float = STEP_MEMORY_GB) -> int:
    """Run one command in its own process group, in a memory-capped scope
    (`scoped_argv`); kill the group if free disk on the tree's volume falls
    below `min_free_gb`. A command killed at its memory cap raises
    `MemoryCapTripped`."""
    if chromium:
        with chromium_lock():
            return run_argv(argv, log=log, guard=guard, min_free_gb=min_free_gb,
                            chromium=False, env=env, memory_gb=memory_gb)
    log.parent.mkdir(parents=True, exist_ok=True)
    scoped = memory_scoped()
    argv = portable.native_argv(argv)
    launch = scoped_argv(argv, memory_gb) if scoped else argv
    with open(log, "ab") as fh:
        fh.write(f"=== {now()} {' '.join(argv)}\n".encode())
        fh.flush()
        proc = subprocess.Popen(launch, cwd=HERE, stdout=fh, stderr=subprocess.STDOUT,
                                env={**os.environ, **(env or {})}, **portable.group_popen_kwargs())
        try:
            while True:
                try:
                    rc = proc.wait(timeout=GUARD_POLL_S)
                    break
                except subprocess.TimeoutExpired:
                    if guard and free_gb() < min_free_gb:
                        fh.write(f"=== GUARD: free disk {free_gb():.1f} GB < {min_free_gb} GB, "
                                 "killing the step\n".encode())
                        portable.terminate_tree(proc)
                        time.sleep(5)
                        # Gone already is fine (`terminate_tree` swallows it).
                        portable.terminate_tree(proc, force=True)
                        proc.wait(timeout=10)
                        raise DiskGuardTripped(f"free disk below {min_free_gb} GB")
        except KeyboardInterrupt:
            portable.terminate_tree(proc)
            raise
        fh.write(f"=== rc={rc} {now()}\n".encode())
        if scoped and killed_at_cap(rc):
            fh.write(f"=== MEMORY: killed at its {memory_gb:.0f} GB cap (the pipeline "
                     f"slice keeps {PIPELINE_RESERVE_GB:.0f} GB for the desktop)\n".encode())
            raise MemoryCapTripped(f"killed at its {memory_gb:.0f} GB memory cap")
    return rc


def viewer_remote_args(mod: str) -> list[str]:
    """What the pipeline's viewer server may fetch from the volume: store
    blobs always (`evict_glbs.py`), and for a mod's run vanilla's files too.
    Vanilla's own run keeps its tree local only, so a file its bake missed is
    an asset.404 there. `BF42UE_NO_NETWORK=1` (the Mod Workbench sets it: the modder's mod is unpublished and their
    PC may not reach the site) serves local files only, and a file the tree lacks is a 404 the audits report."""
    if (os.environ.get("BF42UE_NO_NETWORK", "").strip().lower() not in ("", "0", "false", "no")
            or os.environ.get("BF_VIEWER_REMOTE", "").lower() in ("0", "off", "no", "false")):
        return ["--no-remote"]
    return ["--remote-store-only"] if mod == "bf1942" else ["--remote-vanilla"]


class ViewerServer:
    """`serve_viewer.py` on a port of the pipeline's own, stopped on exit.

    `mod` is the tree under audit. For any tree but vanilla's the server
    also fetches vanilla's missing files from the volume (`--remote-vanilla`):
    a mod's page reads vanilla's HUD layout, fonts and pose index, which a
    machine may hold only in part, and the mod's own tree stays local only."""

    def __init__(self, port: int, mod: str = "bf1942"):
        if port == OWNER_PORT:
            raise SystemExit("port 5273 is the owner's: pick another with --port")
        self.port = port
        self.mod = mod
        self.proc: subprocess.Popen | None = None

    def __enter__(self):
        import socket
        # A server already on the port is another run's: ours would fail to
        # bind while the probe below answered from theirs, and the steps would
        # shoot a server that stops when that run does.
        with socket.socket() as s:
            s.settimeout(0.2)
            if s.connect_ex(("127.0.0.1", self.port)) == 0:
                raise SystemExit(f"port {self.port} is already serving (another "
                                 "pipeline run or audit?): pick another with --port")
        self.proc = subprocess.Popen(
            # The tree under audit is local files only: a remote-only level is
            # skipped by the audits with a count, never fetched into the cache
            # behind their back (`viewer_remote_args`).
            [portable.python_cmd(), "serve_viewer.py", str(self.port), *viewer_remote_args(self.mod)],
            cwd=HERE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            **portable.group_popen_kwargs())
        for _ in range(50):
            if self.proc.poll() is not None:
                break
            with socket.socket() as s:
                s.settimeout(0.2)
                if s.connect_ex(("127.0.0.1", self.port)) == 0:
                    return self
            time.sleep(0.1)
        self.__exit__()
        raise RuntimeError(f"viewer server did not come up on {self.port}")

    def __exit__(self, *exc):
        if self.proc and self.proc.poll() is None:
            portable.terminate_tree(self.proc)
            self.proc.wait(timeout=10)
        return False

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"


# step hooks ---------------------------------------------------------------


def copy_voices(ctx: Context) -> None:
    """Copy ONLY `<scratch>/voices/` into `_shared/voices/`: `hud/` belongs to
    the HUD pack step."""
    src = ctx.scratch / "voices"
    dst = HERE / expand("{shared}/voices", ctx)
    if not src.is_dir():
        raise RuntimeError(f"extract_radio wrote no voices/ under {src}")
    dst.mkdir(parents=True, exist_ok=True)
    shutil.copytree(src, dst, dirs_exist_ok=True)


def check_all_outputs(ctx: Context) -> list[dict]:
    rows = []
    for s in STEPS:
        if s.when and not getattr(ctx.cfg, s.when, False):
            continue
        for r in check_outputs(s, ctx):
            rows.append({"step": s.name, **r})
    return rows


def check_registry_counts(ctx: Context) -> list[dict]:
    """mods.json's counts for this mod against what `build_mods_manifest.scan`
    would write now (the same code the manifest step runs, read-only)."""
    sys.path.insert(0, str(HERE))
    import build_mods_manifest  # noqa: PLC0415
    try:
        reg = json.loads((ctx.paths["models_root"] / "mods.json").read_text())["mods"]
        entry = next(m for m in reg if m["id"] == ctx.cfg.id)
    except (OSError, ValueError, StopIteration, KeyError):
        return [{"what": "registry entry", "ok": False, "detail": "no entry in mods.json"}]
    fresh = next((e for e in build_mods_manifest.scan(VIEWER) if e["id"] == ctx.cfg.id), None)
    if fresh is None:
        return [{"what": "tree", "ok": False, "detail": "scan found no tree"}]
    return [{"what": f"counts.{k}", "registry": entry.get("counts", {}).get(k), "disk": v,
             "ok": entry.get("counts", {}).get(k) == v} for k, v in fresh["counts"].items()]


def check_gz_pairs(ctx: Context) -> list[dict]:
    missing = []
    for root in (ctx.paths["models"], ctx.paths["maps"]):
        for p in root.rglob("*.glb"):
            gz = p.with_name(p.name + ".gz")
            if not gz.is_file():
                missing.append(str(p.relative_to(VIEWER)))
    return [{"what": "glb without .glb.gz", "count": len(missing), "examples": missing[:5],
             "ok": not missing}]


def check_thumb_keys(ctx: Context) -> list[dict]:
    mp = ctx.paths["models"] / "models.json"
    try:
        entries = json.loads(mp.read_text())
    except (OSError, ValueError):
        return [{"what": "models.json", "ok": False, "detail": "unreadable"}]
    no_key = [e["name"] for e in entries if not e.get("thumb")]
    no_file = [e["name"] for e in entries
               if e.get("thumb") and not (ctx.paths["models"] / e["thumb"]).is_file()]
    return [{"what": "entries without a thumb key", "count": len(no_key),
             "examples": no_key[:5], "ok": not no_key},
            {"what": "thumb keys naming no file", "count": len(no_file),
             "examples": no_file[:5], "ok": not no_file}]


def check_level_coverage(ctx: Context) -> list[dict]:
    """Per baked level, the artefacts other steps owe it. A level added with
    `extract_maps_all.py --levels` alone has a scene and nothing else: no kit
    binds it, loadouts.json has no entry, the first-person rigs have no paint
    for it, maps.json has no loading block. Each row lists the levels short."""
    maps_dir, models_dir, shared = ctx.paths["maps"], ctx.paths["models"], ctx.paths["shared"]
    try:
        rows = json.loads((maps_dir / "maps.json").read_text())
    except (OSError, ValueError):
        return [{"what": "maps.json", "ok": False, "detail": "unreadable"}]
    levels = {(r.get("report") or r.get("glb") or "").split("/")[0].lower(): r
              for r in rows if isinstance(r, dict)}
    levels.pop("", None)

    def lower_keys(path: Path, key: str | None = None) -> set[str] | None:
        try:
            data = json.loads(path.read_text())
        except (OSError, ValueError):
            return None
        if key and isinstance(data, dict) and isinstance(data.get(key), dict):
            data = data[key]
        return {k.lower() for k in data} if isinstance(data, dict) else set()

    kit_levels: set[str] | None = None
    try:
        kits = json.loads((models_dir / "kits.json").read_text())["kits"]
        kit_levels = {str(x).lower() for k in kits for x in (k.get("levels") or [])}
    except (OSError, ValueError, KeyError, TypeError):
        pass
    loadout_levels = lower_keys(shared / "loadouts.json", "levels")
    skins_path = models_dir / "viewmodels" / "skins.json"
    skin_levels = lower_keys(skins_path, "levels") if skins_path.is_file() else None
    if skin_levels is not None:
        # a level that repaints nothing has no row but was considered; a
        # skins.json from before `considered` existed fails closed on it
        try:
            considered = json.loads(skins_path.read_text()).get("considered") or []
        except (OSError, ValueError, AttributeError):
            considered = []
        skin_levels |= {str(k).lower() for k in considered}

    def row(what, missing, *, present=True):
        missing = sorted(missing)
        return {"what": what, "count": len(missing), "examples": missing[:8],
                "ok": present and not missing}

    out = [
        row("levels without a loading block in maps.json",
            [l for l, r in levels.items() if not r.get("loading")]),
        row("levels no kit binds (kits.json)",
            [l for l in levels if kit_levels is not None and l not in kit_levels],
            present=kit_levels is not None),
        row("levels with no loadouts.json entry",
            [l for l in levels if loadout_levels is not None and l not in loadout_levels],
            present=loadout_levels is not None),
    ]
    if skin_levels is not None:
        out.append(row("levels with no first-person paint (viewmodels/skins.json)",
                       [l for l in levels if l not in skin_levels]))
    stale, remote = [], []
    for l in levels:
        if remote_scene.is_remote(maps_dir / l):
            # Evicted after publishing, with the volume holding both at the
            # sizes the marker records: neither missing nor stale.
            remote.append(l)
            continue
        glb, gz = maps_dir / l / "scene.glb", maps_dir / l / "scene.glb.gz"
        if not glb.is_file() or not gz.is_file() or gz.stat().st_mtime < glb.stat().st_mtime:
            stale.append(l)
    out.append(row("levels whose scene.glb.gz is missing or older than scene.glb", stale))
    if remote:
        out.append({"what": "remote-only levels (scene glbs on the volume, evict_levels.py)",
                    "count": len(remote), "examples": sorted(remote)[:8], "ok": True})
    return out


# The static audits `v_static` runs, one process each: file parsing only, no
# browser (features/static-validation-coverage). They run as many at a time as
# memory and `STATIC_MAX_PROCS` allow (`run_static_audits`), not all at once.
FAST_STATIC_AUDITS = ("kits", "vehicles", "words", "data", "models", "sound", "completeness",
                      "animation", "placement", "textures", "hud", "poses", "levels",
                      "loadouts", "armoury", "nations", "flagcloth")
STATIC_TIMEOUT_S = 1800
# Peak memory of each audit, GB, measured alone over FHSWEurope's whole tree of
# 160 levels (2026-10-20, `~/.cache/eu-run/audit-mem`), rounded up. A scoped
# pass costs less; the chain-library ones (words, sound, data, completeness)
# do not shrink with the scope. `placement` was the one that took the PC down:
# one node process over every level, killed at a 40 GB cap; it now runs ten
# levels to a process and the level that blew it up is fixed
# (`viewer/collision-meshes.js` OUT_OF_WORLD), about 2.5 GB. An audit not
# listed is assumed STATIC_DEFAULT_GB.
# `kits` 2.0: one level's load is built for each level with a bag that has no
# glb (FHSWEurope 1.9 GB peak, 2026-10-21; holding them all was killed at 4).
STATIC_AUDIT_GB = {"kits": 2.0, "vehicles": 1.0, "words": 1.0, "data": 1.4, "models": 1.6,
                   "sound": 2.6, "completeness": 1.4, "animation": 1.5, "placement": 2.5,
                   "textures": 5.5, "hud": 2.0, "poses": 0.5, "levels": 2.0,
                   # audit_sides (2026-10-21, estimated): the chain library, a level's
                   # own load only for a level-declared weapon with no glb
                   "loadouts": 2.0, "armoury": 2.5, "nations": 0.5, "flagcloth": 1.5}
STATIC_DEFAULT_GB = 3.0
STATIC_MAX_PROCS = int(os.environ.get("BF_STATIC_MAX_PROCS", "6"))   # the PC's share: ~6 cores
STATIC_RESERVE_GB = 8.0       # never start an audit that would leave less than this free
STATIC_AUDIT_JOBS = 2         # workers inside an audit that fans out (animation)


def mem_available_gb() -> float:
    """MemAvailable, GB; a large number where /proc/meminfo is absent."""
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) / 1048576
    except (OSError, ValueError, IndexError):
        pass
    return 1e9


def static_audit_argv(ctx: Context, audit: str, js: Path) -> list[str]:
    """One audit's command: scoped to `ctx.static_levels` (and the model files
    written since `ctx.static_since`) when the pass is a run's own."""
    argv = [portable.python_cmd(), "audit_mod.py", "--mod", ctx.cfg.id, "--audit", audit,
            "--json", str(js), "-j", str(STATIC_AUDIT_JOBS)]
    if ctx.static_levels:
        argv += ["--levels", *ctx.static_levels]
        if ctx.static_since is not None:
            argv += ["--since", f"{ctx.static_since:.0f}"]
    return argv


def plan_static_launch(pending: list[str], running: int, avail_gb: float,
                       max_procs: int = STATIC_MAX_PROCS,
                       reserve_gb: float = STATIC_RESERVE_GB) -> str | None:
    """The next audit to start, or None to wait: the largest pending one whose
    estimate fits what is free beyond the reserve, at most `max_procs` at a
    time. With nothing running the largest always starts, so a machine short
    of memory runs the pass one audit at a time instead of not at all."""
    if not pending or running >= max_procs:
        return None
    ordered = sorted(pending, key=lambda a: -STATIC_AUDIT_GB.get(a, STATIC_DEFAULT_GB))
    if running == 0:
        return ordered[0]
    for a in ordered:
        if avail_gb - STATIC_AUDIT_GB.get(a, STATIC_DEFAULT_GB) >= reserve_gb:
            return a
    return None


def run_static_audits(ctx: Context, out_dir: Path,
                      audits: Iterable[str] = FAST_STATIC_AUDITS) -> tuple[list[dict], list[dict]]:
    """Run each audit as its own `audit_mod.py` process, as many at a time as
    memory allows (`plan_static_launch`). Returns (per-audit status rows,
    every finding row of the JSON they wrote).

    All thirteen started at once over FHSWEurope's 160 levels ran the 62 GB PC
    out of memory twice (2026-10-20): `placement` alone passed 40 GB. Each
    audit starts only when its measured peak (`STATIC_AUDIT_GB`) fits what is
    free beyond `STATIC_RESERVE_GB`, and, where `systemd-run` is present, in a
    scope capped at three times that, so one that misbehaves is killed alone."""
    out_dir.mkdir(parents=True, exist_ok=True)
    audits = list(audits)
    pending = list(audits)
    running: list[tuple] = []
    done: dict[str, tuple] = {}
    capped = shutil.which("systemd-run") is not None and os.environ.get("BF_STATIC_NO_SCOPE") != "1"
    t_start = time.time()
    while pending or running:
        while True:
            est_running = sum(STATIC_AUDIT_GB.get(r[0], STATIC_DEFAULT_GB) for r in running)
            # what is free, less what the audits already started have yet to reach
            avail = mem_available_gb() - est_running * 0.5
            a = plan_static_launch(pending, len(running), avail)
            if a is None:
                break
            pending.remove(a)
            js, log = out_dir / f"{a}.json", out_dir / f"{a}.txt"
            js.unlink(missing_ok=True)
            fh = open(log, "w")
            argv = static_audit_argv(ctx, a, js)
            if capped:
                cap = max(4.0, 3 * STATIC_AUDIT_GB.get(a, STATIC_DEFAULT_GB))
                argv = scoped_argv(argv, cap) if memory_scoped() else argv
            p = subprocess.Popen(argv, cwd=HERE, stdout=fh, stderr=subprocess.STDOUT)
            running.append((a, p, fh, js, time.time()))
        time.sleep(0.5)
        for r in list(running):
            a, p, fh, js, t0 = r
            if p.poll() is None and time.time() - t0 <= STATIC_TIMEOUT_S:
                continue
            if p.poll() is None:
                p.kill()
                p.wait()
            fh.close()
            running.remove(r)
            done[a] = (p.returncode, js, round(time.time() - t0, 1), round(t0 - t_start, 1))
    status, rows = [], []
    for a in audits:
        rc, js, secs, started = done[a]
        if not js.is_file():
            tail = (out_dir / f"{a}.txt").read_text(errors="replace")[-300:]
            status.append({"audit": a, "ran": False, "seconds": secs, "started_at": started,
                           "rc": rc, "detail": tail})
            continue
        got, _ = _load_rows(js)
        rows.extend(got)
        status.append({"audit": a, "ran": True, "seconds": secs, "started_at": started,
                       "rc": rc, "findings": len(got)})
    return status, rows


def check_static_audits(ctx: Context) -> list[dict]:
    """v_static: the fast static audits, ranked so play-breaking defects (no
    kit, cannot use a weapon, cannot toggle, cannot drive) come first. Fails on
    an audit that did not finish, or on an open blocker; majors and minors are
    listed and do not fail the step. Mod-data findings are `ACCEPTED` in
    `audit_mod.py` / `audit_play.py` with their reason."""
    if not ctx.static_audits:
        return [{"what": "fast static audits", "ok": True,
                 "detail": "not run (--no-static, --dry-run or a Context built by hand)"}]
    t0 = time.time()
    status, raw = run_static_audits(ctx, OUT_ROOT / ctx.cfg.id / "static")
    findings = normalise_static(raw, static_accepted())
    try:
        import audit_mod  # noqa: PLC0415
        breaking = dict(audit_mod.PLAY_BREAKING)
    except Exception:  # noqa: BLE001
        breaking = {}
    out: list[dict] = []
    by_cause: dict[str, list[Finding]] = collections.defaultdict(list)
    for f in findings:
        by_cause[f.cause_key].append(f)
    # 1. play-breaking blockers, biggest first: these fail the step
    visible: collections.Counter = collections.Counter()
    for cause, fs in sorted(by_cause.items(), key=lambda kv: -len(kv[1])):
        open_ = [f for f in fs if f.severity == "blocker" and not f.accepted]
        if not open_:
            continue
        if cause not in breaking:
            visible[cause] = len(open_)
            continue
        lv = sorted({f.level for f in open_ if f.level})
        out.append({"what": f"play-breaking: {breaking[cause]}", "cause": cause,
                    "count": len(open_), "levels": len(lv),
                    "owning_script": open_[0].owning_script,
                    "examples": [f"{f.level + ': ' if f.level else ''}{f.item} {f.evidence[:90]}"
                                 for f in open_[:3]],
                    "ok": False})
    # 2. the rest, counted by severity: listed, not failing
    sev = collections.Counter(f.severity for f in findings)
    out.append({"what": "visible-defect blockers (white, magenta, missing glb; listed, not failing)",
                "count": sum(visible.values()), "causes": dict(visible.most_common(8)), "ok": True})
    majors = collections.Counter(f.cause_key for f in findings if f.severity == "major")
    out.append({"what": "open majors (listed, not failing)", "count": sev.get("major", 0),
                "causes": dict(majors.most_common(8)), "ok": True})
    out.append({"what": "minor / info / accepted", "minor": sev.get("minor", 0),
                "info": sev.get("info", 0), "accepted": sev.get("accepted", 0), "ok": True})
    # 3. every audit must have run
    for s in status:
        out.append({"what": f"audit {s['audit']}", "ok": s["ran"], **{
            k: v for k, v in s.items() if k not in ("audit",)}})
    out.append({
        "what": "scope", "ok": True,
        "levels": (f"{len(ctx.static_levels)} (the run's own)" if ctx.static_levels
                   else "every baked level (the full maintenance pass)"),
        "model files": (f"written since {_dt.datetime.fromtimestamp(ctx.static_since).isoformat(timespec='seconds')}"
                        if ctx.static_levels and ctx.static_since is not None else "all")})
    out.append({"what": "wall time", "seconds": round(time.time() - t0, 1), "ok": True})
    (OUT_ROOT / ctx.cfg.id / "static" / "summary.json").write_text(json.dumps(out, indent=1))
    return out


VERIFY_HOOKS: dict[str, Callable[[Context], list[dict]]] = {
    "check_all_outputs": check_all_outputs,
    "check_registry_counts": check_registry_counts,
    "check_gz_pairs": check_gz_pairs,
    "check_thumb_keys": check_thumb_keys,
    "check_level_coverage": check_level_coverage,
    "check_static_audits": check_static_audits,
    "check_node_harnesses": lambda ctx: check_node_harnesses(ctx),
}


def select_steps(only: list[str] | None, from_step: str | None, cfg: ModConfig) -> list[Step]:
    steps = [s for s in STEPS if not s.when or getattr(cfg, s.when, False)]
    names = [s.name for s in steps]
    if from_step:
        if from_step not in names:
            raise SystemExit(f"--from-step {from_step!r}: no such step; have {', '.join(names)}")
        steps = steps[names.index(from_step):]
    if only:
        bad = [n for n in only if n not in names]
        if bad:
            raise SystemExit(f"--only-steps: unknown {bad}; have {', '.join(names)}")
        steps = [s for s in steps if s.name in only]
    return steps


# Steps that write glbs into a tree, the one that reads them (shoot.mjs renders
# every model), and the ones that write samples into a mod's `_shared/sounds`,
# which every level bake also fills. Two members of one group are never run
# together: each rewrites or reads files the other is rewriting.
GLB_WRITERS = frozenset({
    "models", "level_variants", "levels", "flag_cloth", "optimise", "kits",
    "poses_kit", "poses_shared", "poses_faces", "poses_matrix", "effects", "viewmodels"})
GLB_READERS = frozenset({"thumbs", "level_collision"})
SHARED_SOUND_WRITERS = frozenset({"levels", "effects"})
# A step may start beside others while the cores they keep busy stay within
# the CPU count plus this share. A pool is capped by free memory, not by cores,
# and a single-process step costs little beside one.
OVERSUBSCRIBE = 0.25
OK_STATUSES = frozenset({"done", "done-with-findings", "skipped-done"})


def step_locks(s: Step) -> frozenset[str]:
    """What a step must hold alone: the manifests and glbs it rewrites or reads
    and the single files it writes. Two steps that share a lock run one after
    the other; the rest of the recipe runs side by side (`run_steps`)."""
    locks: set[str] = set()
    paths = [*s.inputs, *s.needs, *(pattern for pattern, _ in s.outputs)]
    if s.touches_models or any(p.endswith("models.json") for p in paths):
        locks.add("models.json")
    if s.name in GLB_WRITERS or s.name in GLB_READERS:
        locks.add("glb")
    if s.name in SHARED_SOUND_WRITERS:
        locks.add("shared-sounds")
    args = [arg for cmd in s.cmds for arg in cmd]
    if any("{maps_root}" in arg for arg in args):
        locks.add("maps-root")
    if any("{models_root}" in arg for arg in args):
        locks.add("models-root")
    locks.update("file:" + pattern for pattern, _ in s.outputs if "*" not in pattern)
    return frozenset(locks)


def step_cores(s: Step, ctx: Context) -> int:
    """The cores a step keeps busy: its `{jobs}`, or one."""
    return ctx.jobs if any("{jobs}" in arg for cmd in s.cmds for arg in cmd) else 1


class _ViewerHolder:
    """The `serve_viewer.py` the chromium steps shoot: started by the first of
    them, stopped when the run ends."""

    def __init__(self, port: int, mod: str = "bf1942"):
        self.port = port
        self.mod = mod
        self.server: ViewerServer | None = None
        self.lock = threading.Lock()

    def ensure(self) -> None:
        with self.lock:
            if self.server is None:
                self.server = ViewerServer(self.port, self.mod).__enter__()

    def close(self) -> None:
        if self.server is not None:
            self.server.__exit__()
            self.server = None


def refresh_force(s: Step, ctx: Context) -> bool:
    """`run --refresh` re-runs this step in full (the edited levels' own bake, or a cheap whole-mod step)."""
    return bool(ctx.refresh) and s.refresh == "force"


def wants_delta(s: Step, *, same_cmd: bool, up_to_date: bool, force: bool) -> bool:
    """Whether a step re-run may pass its extractor's incremental flag.

    Only a step with a `delta_flag` whose prior record is `done` under this
    very command (`same_cmd`) and which re-runs anyway — its input sets moved
    (a level was added), or an output went missing. A forced run, a changed
    command, a failed prior or no prior at all mean the code or the intent
    changed, and those take the full pass: the delta modes reuse existing
    outputs on the strength of their determinism, which only holds while the
    extractor and its chain are the ones that wrote them."""
    return bool(s.delta_flag) and not force and same_cmd and not up_to_date


def _start(s: Step, ctx: Context, state: State, *, force: bool,
           dry_run: bool) -> tuple[dict, str]:
    """A step's row before anything runs, and what to do with it: `plan` (a dry
    run), `skip` (up to date), `fail` (its inputs or disk are missing) or `run`."""
    force = force or refresh_force(s, ctx)
    argvs = build_argv(s, ctx)
    h = recipe_hash(s, ctx)   # the install's place and the worker count are not the recipe
    fp = input_fingerprint(s, ctx)
    missing = check_needs(s, ctx)
    outs = check_outputs(s, ctx)
    prior = state.get(s.name)
    recorded = same_recipe(prior.get("hash"), s, ctx, h)
    if (prior.get("status") == "failed" and prior.get("rc") in s.gap_rc and recorded
            and prior.get("inputs") == fp and prior.get("log") and not dry_run and not force):
        # Recorded failed by a pipeline from before known gaps counted as done: the log it left is judged now, so a
        # finished run that only lacked clips the mod's data never had is not repeated.
        try:
            gaps = known_gaps(s, prior["rc"], (HERE / prior["log"]).read_text(errors="replace"))
        except OSError:
            gaps = None
        if gaps is not None and all(o["ok"] for o in outs):
            state.set(s.name, status="done", gaps=gaps)
            prior = state.get(s.name)
    same_cmd = prior.get("status") == "done" and recorded
    inputs_changed = same_cmd and prior.get("inputs", "") != fp
    up_to_date = same_cmd and not inputs_changed and all(o["ok"] for o in outs)
    row = {"step": s.name, "title": s.title, "argv": [" ".join(a) for a in argvs],
           "needs_missing": missing, "outputs": outs, "hash": h, "inputs": fp}
    if inputs_changed:
        row["reason"] = "inputs changed: " + ", ".join(expand(i, ctx) for i in s.inputs)
    # The hash above is the base command's, delta flag or not, so a delta
    # re-run records the same identity as a full one and the next unchanged
    # run is up to date either way.
    if wants_delta(s, same_cmd=same_cmd, up_to_date=up_to_date, force=force):
        row["delta"] = True
    if ctx.refresh and s.refresh == "delta" and s.delta_flag and same_cmd and not force:
        # An edited level leaves the input sets as they were; its rows are re-read incrementally all the same.
        row["delta"], up_to_date = True, False
        row["reason"] = "refreshed levels: " + ", ".join(ctx.refresh)
    if dry_run:
        present = bool(outs) and all(o["ok"] for o in outs)
        row["status"] = ("up-to-date" if up_to_date and not force else
                         "would-run (forced)" if up_to_date else
                         "blocked-needs" if missing else
                         "would-run (" + row["reason"] + ")" if inputs_changed else
                         "would-run (no state record; outputs already present)"
                         if present and not prior else "would-run")
        if row.get("delta") and row["status"].startswith("would-run"):
            row["status"] += f" [{s.delta_flag}]"
        return row, "plan"
    if up_to_date and not force:
        row["status"] = "skipped-done"
        return row, "skip"
    if missing:
        row["status"] = "failed-needs"
        state.set(s.name, status="failed", reason=f"missing {missing}", at=now())
        return row, "fail"
    if s.disk_guard and free_gb() < ctx.min_free_gb:
        row["status"] = "failed-disk"
        state.set(s.name, status="failed", reason="free disk below guard", at=now())
        return row, "fail"
    return row, "run"


def _execute(s: Step, ctx: Context, state: State, row: dict, log_dir: Path,
             viewer: _ViewerHolder) -> dict:
    """Run one step's commands in its own scratch directory and record the
    outcome. Runs on a worker thread: its context is a copy, so `{scratch}`
    is this step's own."""
    step_ctx = copy.copy(ctx)
    step_ctx.scratch = Path(tempfile.mkdtemp(prefix=f"{s.name}-", dir=str(OUT_ROOT)))
    if refresh_force(s, ctx):
        step_ctx.force = True
    argvs = build_argv(s, step_ctx)
    if row.get("delta") and s.delta_flag:
        extra = [a for lv in ctx.refresh for a in (s.refresh_arg, lv)] if s.refresh_arg else []
        argvs = [[*argv, s.delta_flag, *extra] for argv in argvs]
        row["argv"] = [" ".join(a) for a in argvs]
    log = log_dir / f"{s.name}.log"
    state.set(s.name, status="running", hash=row["hash"], inputs=row["inputs"],
              started=now())
    rc = 0
    try:
        guard_ctx = ThumbGuard(step_ctx.paths["models"]) if s.touches_models else None
        if guard_ctx:
            guard_ctx.__enter__()
        if s.chromium:
            viewer.ensure()
        for argv in argvs:
            rc = run_argv(argv, log=log, guard=s.disk_guard,
                          min_free_gb=ctx.min_free_gb, chromium=s.chromium,
                          memory_gb=getattr(s, "memory_gb", None) or STEP_MEMORY_GB)
            if rc:
                break
        if rc == 0 and s.action:
            globals()[s.action](step_ctx)
        if guard_ctx:
            guard_ctx.restore()
    except DiskGuardTripped as exc:
        rc = 99
        row["error"] = str(exc)
    except MemoryCapTripped as exc:
        rc = 98
        row["error"] = str(exc)
    except Exception as exc:  # noqa: BLE001
        rc = rc or 1
        row["error"] = f"{type(exc).__name__}: {exc}"
    finally:
        shutil.rmtree(step_ctx.scratch, ignore_errors=True)
    outs = check_outputs(s, ctx)
    row["outputs"] = outs
    row["rc"] = rc
    tolerated = (rc in s.tolerate_rc and rc != 0 and s.done_marker
                 and log.is_file() and s.done_marker in log.read_text(errors="replace"))
    gaps = None
    if rc and not tolerated and s.gap_rc and log.is_file():
        gaps = known_gaps(s, rc, log.read_text(errors="replace"))
    ok = (rc == 0 or tolerated or gaps is not None) and all(o["ok"] for o in outs)
    if gaps is not None:
        tolerated = True
        row["gaps"] = gaps
    row["status"] = ("done-with-findings" if ok and tolerated else "done" if ok
                     else "failed-outputs" if rc == 0 else "failed-memory" if rc == 98
                     else "failed")
    if tolerated:
        row["note"] = (f"exit {rc} tolerated: {len(gaps)} known gaps in the mod's own data, see {_rel(log)}"
                       if gaps is not None else
                       f"exit {rc} tolerated: the extractor reported findings, see {_rel(log)}")
    # the inputs are fingerprinted again: this step may have rewritten one
    state.set(s.name, status="done" if ok else "failed", rc=rc, hash=row["hash"],
              inputs=input_fingerprint(s, ctx), finished=now(), log=_rel(log), gaps=gaps or [])
    return row


def run_steps(steps: list[Step], ctx: Context, state: State, *, dry_run: bool,
              force: bool, log_dir: Path) -> list[dict]:
    """Run (or plan) the steps. One result row per step, in recipe order.

    A step starts once every step it is `after` has finished, and never beside
    a step it shares a lock with (`step_locks`). Steps run side by side while
    the cores they keep busy stay within the CPU count plus `OVERSUBSCRIBE`;
    a step that needs every core starts only when nothing else is running. The
    first failure starts nothing new: the steps already running finish and are
    reported. A dry run plans the steps in order and runs none.
    """
    if dry_run:
        return [_start(s, ctx, state, force=force, dry_run=True)[0] for s in steps]
    names = {s.name for s in steps}
    rows: dict[str, dict] = {}
    done: set[str] = set()
    pending = list(steps)
    running: dict = {}
    held: set[str] = set()
    cores = 0
    stopping = False
    viewer = _ViewerHolder(ctx.port, ctx.cfg.id)
    try:
        with ThreadPoolExecutor(max_workers=max(1, len(steps))) as pool:
            while True:
                for s in ([] if stopping else list(pending)):
                    if any(a in names and a not in done for a in s.after):
                        continue
                    locks, need = step_locks(s), step_cores(s, ctx)
                    if locks & held:
                        continue
                    if running and cores + need > ctx.jobs * (1 + OVERSUBSCRIBE):
                        continue
                    pending.remove(s)
                    row, action = _start(s, ctx, state, force=force, dry_run=False)
                    rows[s.name] = row
                    if action == "skip":
                        done.add(s.name)
                        continue
                    if action == "fail":
                        stopping = True
                        break
                    held |= locks
                    cores += need
                    running[pool.submit(_execute, s, ctx, state, row, log_dir,
                                        viewer)] = (s, locks, need)
                    print(f"[{now()}] {s.name}: started ({need} core"
                          f"{'s' if need != 1 else ''})", file=sys.stderr, flush=True)
                if not running:
                    break
                finished, _ = wait(list(running), return_when=FIRST_COMPLETED)
                for future in finished:
                    s, locks, need = running.pop(future)
                    row = future.result()
                    rows[s.name] = row
                    held -= locks
                    cores -= need
                    if row["status"] in OK_STATUSES:
                        done.add(s.name)
                    else:
                        stopping = True
                    print(f"[{now()}] {s.name}: {row['status']}", file=sys.stderr,
                          flush=True)
    finally:
        viewer.close()
    return [rows[s.name] for s in steps if s.name in rows]


def run_verify_steps(ctx: Context, state: State | None, *, record: bool) -> list[dict]:
    rows = []
    for s in VERIFY_STEPS:
        checks = VERIFY_HOOKS[s.action](ctx)
        ok = all(c.get("ok") for c in checks)
        rows.append({"step": s.name, "title": s.title, "status": "pass" if ok else "fail",
                     "checks": checks})
        if record and state:
            state.set(s.name, status="done" if ok else "failed", finished=now())
    return rows


# ---------------------------------------------------------------------------
# gates: audits as subprocesses, merged into findings
# ---------------------------------------------------------------------------

SEVERITIES = ("blocker", "major", "minor", "info", "accepted")
OPEN_BAD = {"blocker", "major"}

# static-audit causes that are a visible defect on their own
BLOCKER_FRAGMENTS = ("opaque-white", "magenta", "1x1", "unreadable", "glb-missing",
                      "texture-not-found", "untextured", "nan-visible", "no-models-json",
                      "variant-glb-missing", "at-origin")
MINOR_CAUSES = {"thumb-not-listed", "glb-on-disk-not-in-manifest", "thumb-without-entry",
                "uv-constant", "voices-nation-missing"}


@dataclass
class Finding:
    gate: str
    check: str
    level: str
    item: str
    severity: str
    cause_key: str
    evidence: str = ""
    retail_faithful: bool | None = None
    owning_script: str = ""
    accepted: bool = False          # accepted with evidence
    accepted_reason: str = ""

    def as_dict(self) -> dict:
        return {k: getattr(self, k) for k in (
            "gate", "check", "level", "item", "severity", "cause_key", "evidence",
            "retail_faithful", "owning_script", "accepted", "accepted_reason")}

    @property
    def open_bad(self) -> bool:
        return self.severity in OPEN_BAD and not self.accepted


OWNING_SCRIPT = {
    "textures": "extract_all.py / bf42/assemble.py / bf42/rs.py",
    "placement": "extract_maps_all.py / extract_map.py / bf42/level.py",
    "sound": "extract_map.py (sounds layer) / extract_vehicle_sounds.py",
    "models": "extract_all.py / extract_kits.py / extract_viewmodel.py",
    "data": "extract_loadouts.py / extract_map.py / extract_kits.py",
}


def static_accepted() -> dict[str, str]:
    """`audit_mod.ACCEPTED`, read by import so the two never disagree."""
    sys.path.insert(0, str(HERE))
    try:
        import audit_mod  # noqa: PLC0415
        return dict(audit_mod.ACCEPTED)
    except Exception:  # noqa: BLE001
        return {}


def normalise_static(rows: list[dict], accepted: dict[str, str]) -> list[Finding]:
    """Rows of `audit_mod.py --json`: the legacy keys (`audit`, `cause`,
    `subject`, `detail`) and, since the common schema, `severity`,
    `owning_script`, `evidence` and a boolean `accepted`. Either shape reads."""
    out = []
    for r in rows:
        cause = r.get("cause_key") or r.get("cause", "")
        acc = bool(r.get("accepted")) or cause in accepted
        sev = str(r.get("severity") or "").lower()
        if acc:
            sev = "accepted"
        elif sev in ("", "major", "info") and any(f in cause for f in BLOCKER_FRAGMENTS):
            sev = "blocker"
        elif sev in ("", "major") and cause in MINOR_CAUSES:
            sev = "minor"
        elif sev not in SEVERITIES:
            sev = "major"
        check = r.get("check") or r.get("audit", "")
        reason = accepted.get(cause) or (r.get("evidence") if acc else "") or ""
        out.append(Finding(
            gate="static", check=check, level=r.get("level", "") or "",
            item=str(r.get("item") or r.get("subject", "")), severity=sev, cause_key=cause,
            evidence=str(r.get("detail") or r.get("evidence") or "")[:300],
            retail_faithful=True if acc else None,
            owning_script=str(r.get("owning_script") or OWNING_SCRIPT.get(check, "audit_mod.py")),
            accepted=acc, accepted_reason=str(reason)[:300]))
    return out


def _norm_sev(value) -> str:
    v = str(value or "major").lower()
    return v if v in SEVERITIES else {"critical": "blocker", "error": "major",
                                      "warning": "minor", "warn": "minor"}.get(v, "major")


def normalise_external(rows: list[dict], gate: str) -> list[Finding]:
    """Behaviour and completeness schemas: {check, level, template_or_kit|item,
    severity, cause_key, evidence, [retail_faithful], [owning_script]}.

    `retail_faithful: true` with non-empty evidence is an accepted exception;
    without evidence it stays open: a claim is not evidence."""
    out = []
    for r in rows:
        evidence = str(r.get("evidence") or "")
        rf = r.get("retail_faithful")
        sev = _norm_sev(r.get("severity"))
        accepted = (bool(rf) or r.get("accepted") is True) and bool(evidence.strip())
        out.append(Finding(
            gate=gate, check=str(r.get("check", "")), level=str(r.get("level") or ""),
            item=str(r.get("template_or_kit") or r.get("item") or ""), severity=sev,
            cause_key=str(r.get("cause_key") or r.get("check") or "unknown"),
            evidence=evidence[:300], retail_faithful=rf if rf is None else bool(rf),
            owning_script=str(r.get("owning_script") or ""),
            accepted=accepted,
            accepted_reason=evidence[:300] if accepted else ""))
    return out


@dataclass
class GateResult:
    name: str
    status: str                      # ran | not-installed | failed-to-run | skipped
    detail: str = ""
    findings: list[Finding] = field(default_factory=list)
    command: str = ""
    seconds: float = 0.0
    levels_covered: list[str] | None = None   # None: the gate covers every level it was given
    extra: dict = field(default_factory=dict)


def _run_capture(argv: list[str], timeout: int = 7200, chromium: bool = False):
    if chromium:
        with chromium_lock():
            return _run_capture(argv, timeout, chromium=False)
    t = time.time()
    p = subprocess.run(argv, cwd=HERE, capture_output=True, text=True, timeout=timeout)
    return p, time.time() - t


def _load_rows(path: Path):
    """A gate's JSON: a list of findings, or {"findings": [...], "levels": [...]}."""
    data = json.loads(path.read_text())
    if isinstance(data, list):
        return data, None
    if isinstance(data, dict):
        rows = data.get("findings")
        lv = data.get("levels")
        if isinstance(lv, list):
            lv = [(x.get("level") if isinstance(x, dict) else x) for x in lv]
            data = {**data, "levels": [str(x) for x in lv if x]}
        if rows is None:
            rows = [r for v in data.values() if isinstance(v, list) for r in v
                    if isinstance(r, dict) and ("cause_key" in r or "cause" in r)]
        return rows, data.get("levels") if isinstance(data.get("levels"), list) else None
    raise ValueError("unexpected JSON shape")


def gate_static(ctx: Context, work: Path) -> GateResult:
    script = HERE / "audit_mod.py"
    if not script.is_file():
        return GateResult("static", "not-installed", "audit_mod.py is absent")
    out = work / "static.json"
    argv = [portable.python_cmd(), "audit_mod.py", "--mod", ctx.cfg.id, "--audit", "textures", "placement",
            "sound", "models", "data", "--json", str(out)]
    if ctx.static_levels:   # `gates --levels`: those levels, not the tree
        argv += ["--levels", *ctx.static_levels]
    if ctx.reuse and out.is_file():
        rows, _ = _load_rows(out)
        return GateResult("static", "ran", "reused " + out.name,
                          normalise_static(rows, static_accepted()), " ".join(argv))
    out.unlink(missing_ok=True)
    try:
        p, secs = _run_capture(argv)
    except subprocess.TimeoutExpired:
        return GateResult("static", "failed-to-run", "timed out", command=" ".join(argv))
    if not out.is_file():
        return GateResult("static", "failed-to-run",
                          f"rc={p.returncode}, no JSON: {p.stderr[-200:]}", command=" ".join(argv))
    rows, _ = _load_rows(out)
    (work / "static.txt").write_text(p.stdout)
    return GateResult("static", "ran", f"rc={p.returncode}", normalise_static(rows, static_accepted()),
                      " ".join(argv), secs)


def gate_completeness(ctx: Context, work: Path) -> GateResult:
    script = HERE / "audit_mod.py"
    if not script.is_file():
        return GateResult("completeness", "not-installed", "audit_mod.py is absent")
    help_text = subprocess.run([portable.python_cmd(), "audit_mod.py", "--help"], cwd=HERE,
                               capture_output=True, text=True).stdout
    if "completeness" not in help_text:
        return GateResult("completeness", "not-installed",
                          "audit_mod.py has no `--audit completeness` section yet")
    out = work / "completeness.json"
    argv = [portable.python_cmd(), "audit_mod.py", "--mod", ctx.cfg.id, "--audit", "completeness",
            "--json", str(out)]
    if ctx.reuse and out.is_file():
        rows, lv = _load_rows(out)
        return GateResult("completeness", "ran", "reused " + out.name,
                          normalise_external(rows, "completeness"), " ".join(argv), 0.0, lv)
    out.unlink(missing_ok=True)
    try:
        p, secs = _run_capture(argv)
    except subprocess.TimeoutExpired:
        return GateResult("completeness", "failed-to-run", "timed out", command=" ".join(argv))
    if not out.is_file():
        return GateResult("completeness", "failed-to-run", f"rc={p.returncode}, no JSON",
                          command=" ".join(argv))
    rows, lv = _load_rows(out)
    return GateResult("completeness", "ran", f"rc={p.returncode}",
                      normalise_external(rows, "completeness"), " ".join(argv), secs, lv)


def merge_behaviour(base: dict, part: dict, levels: list[str]) -> dict:
    """Replace `levels` in a saved behaviour run with a re-run of just those
    levels: their rows in `levels`, `findings` and `tested` swap; others stay."""
    drop = {x.lower() for x in levels}

    def keep(rows, key):
        return [r for r in rows if str(r.get(key, "")).lower() not in drop]
    out = dict(base)
    out["levels"] = keep(base.get("levels", []), "level") + part.get("levels", [])
    out["findings"] = keep(base.get("findings", []), "level") + part.get("findings", [])
    out["tested"] = keep(base.get("tested", []), "level") + part.get("tested", [])
    return out


# A full (not --quick) behaviour level: 15 to 45 min is usual; the longest
# measured is FHSW A_Day_of_Zitadelle, 92 vehicle templates, 6,169 s
# (2026-10-19). Two hours a level is that with room, and still stops a hung page.
BEHAVIOUR_LEVEL_TIMEOUT_S = 7200


def behaviour_timeout(n_levels: int) -> int:
    """The behaviour sweep's budget: a level's worth per level it drives. The
    sweep is one process over the whole list, so a fixed budget is a level
    count in disguise (2026-10-19: 7200 s for the whole run killed FHSW's after
    two levels and FHSWEurope's after six)."""
    return BEHAVIOUR_LEVEL_TIMEOUT_S * max(1, n_levels)


def gate_behaviour(ctx: Context, work: Path, server_url: str, *,
                   levels: list[str] | None = None, out_name: str = "behaviour.json",
                   timeout: int | None = None, log: Path | None = None) -> GateResult:
    """The behaviour sweep over the run's levels (`ctx.level_names`, the levels
    `gates --levels` named or the tree's baked set), or over `levels` (maps.json
    names, one argv entry, so a name with an apostrophe is safe) into
    `work/out_name`. `log`, when given, receives the audit's own output.

    A sweep that runs out of time keeps what it finished: the audit writes its
    JSON after every level, so the levels it completed are scored and the rest
    are not covered (`unverified`), rather than the whole gate failing."""
    script = HERE / "audit_behaviour.mjs"
    if not script.is_file():
        return GateResult("behaviour", "not-installed", "audit_behaviour.mjs is absent")
    out = work / out_name
    scope = list(levels) if levels is not None else list(ctx.level_names)
    if timeout is None:
        timeout = behaviour_timeout(len(scope) or len(ctx.levels))
    argv = ["node", "audit_behaviour.mjs", "--mod", ctx.cfg.id,
            "--levels", ",".join(scope) if scope else "all",
            "--url", server_url, "--json", str(out), *ctx.behaviour_args]
    if ctx.rerun_behaviour and out.is_file() and levels is None:
        part = work / "behaviour.partial.json"
        part.unlink(missing_ok=True)
        pargv = ["node", "audit_behaviour.mjs", "--mod", ctx.cfg.id, "--levels",
                 ",".join(ctx.rerun_behaviour), "--url", server_url, "--json", str(part),
                 *ctx.behaviour_args]
        try:
            p, secs = _run_capture(pargv, timeout=behaviour_timeout(len(ctx.rerun_behaviour)),
                                   chromium=True)
        except subprocess.TimeoutExpired:
            return GateResult("behaviour", "failed-to-run", "re-run timed out",
                              command=" ".join(pargv))
        if not part.is_file():
            return GateResult("behaviour", "failed-to-run", f"re-run rc={p.returncode}, no JSON",
                              command=" ".join(pargv))
        merged = merge_behaviour(json.loads(out.read_text()), json.loads(part.read_text()),
                                 ctx.rerun_behaviour)
        out.write_text(json.dumps(merged, indent=1))
        return _behaviour_result(ctx, out, p, pargv, secs)
    if not ctx.reuse:
        out.unlink(missing_ok=True)
    elif out.is_file():
        p = subprocess.CompletedProcess(argv, 0)
        secs = 0.0
        return _behaviour_result(ctx, out, p, argv, secs, reused=True)
    try:
        p, secs = _run_capture(argv, timeout=timeout, chromium=True)
    except subprocess.TimeoutExpired:
        return _behaviour_timed_out(ctx, out, argv, timeout)
    if log is not None:
        log.parent.mkdir(parents=True, exist_ok=True)
        log.write_text(f"=== {' '.join(argv)}\n{p.stdout or ''}{p.stderr or ''}"
                       f"=== rc={p.returncode} {secs:.0f}s\n")
    if not out.is_file():
        return GateResult("behaviour", "failed-to-run",
                          f"rc={p.returncode}, no JSON: {(p.stderr or p.stdout)[-200:]}",
                          command=" ".join(argv))
    return _behaviour_result(ctx, out, p, argv, secs)


def _behaviour_timed_out(ctx, out: Path, argv: list[str], timeout: int) -> GateResult:
    """A sweep killed at its budget: score the levels its JSON says it finished
    and leave the rest uncovered. No JSON, or no finished level, is a gate that
    did not run."""
    detail = f"timed out after {timeout}s"
    rows_ok = False
    if out.is_file():
        try:
            _rows, lv = _load_rows(out)
            rows_ok = bool(lv)
        except (OSError, ValueError):
            rows_ok = False
    if not rows_ok:
        return GateResult("behaviour", "failed-to-run", detail, command=" ".join(argv))
    res = _behaviour_result(ctx, out, subprocess.CompletedProcess(argv, -9), argv, float(timeout))
    if res.status == "ran":
        res.detail = f"{detail}; {len(res.levels_covered or [])} levels finished, the rest not covered"
    return res


def _behaviour_result(ctx, out, p, argv, secs, reused=False) -> GateResult:
    rows, lv = _load_rows(out)
    status = "partial" if ctx.behaviour_args else "ran"   # a --quick sample never earns a tier
    detail = f"rc={p.returncode}" + (" (--quick: a sample, not a sweep)" if ctx.behaviour_args else "")
    if p.returncode == 2:
        status, detail = "failed-to-run", "audit_behaviour.mjs could not stage the run (rc=2)"
    if lv is not None:
        by_name = {n.lower(): d for n, d in zip(ctx.level_names, ctx.levels)}
        by_name.update({d.lower(): d for d in ctx.levels})
        lv = [by_name.get(str(x).lower(), str(x)) for x in lv]
    return GateResult("behaviour", status, detail + (" (reused)" if reused else ""),
                      normalise_external(rows, "behaviour"), " ".join(argv), secs, lv)


RENDER_HEADER = re.compile(r"rendered (\d+) frames \((\d+) models(?:, (\d+) levels)?\); flagged (\d+)")


def parse_render_output(text: str) -> tuple[dict | None, list[Finding]]:
    """`audit_render.mjs` prints a header and one line per flagged frame."""
    m = RENDER_HEADER.search(text)
    if not m:
        return None, []
    head = {"frames": int(m[1]), "models": int(m[2]),
            "levels": int(m[3] or 0), "flagged": int(m[4])}
    findings = []
    for line in text.splitlines():
        mm = re.match(r"\s{2}(\S.*?): (.+)$", line)
        if not mm or line.startswith("rendered"):
            continue
        name, detail = mm.groups()
        lvm = re.match(r"level:(.+?):cp\d+$", name) or re.match(r"level:(.+)$", name)
        level = lvm.group(1) if lvm else ""
        is_error = not re.search(r"(colours|px),", detail)
        findings.append(Finding(
            gate="render", check="render-frame" if lvm else "render-model", level=level,
            item=name, severity="blocker", cause_key=("render-error" if is_error
                                                      else "render-white-magenta-black"),
            evidence=detail[:300], owning_script="audit_render.mjs / extract_all.py / "
            "extract_maps_all.py"))
    return head, findings


def gate_render(ctx: Context, work: Path, server_url: str) -> GateResult:
    script = HERE / "audit_render.mjs"
    if not script.is_file():
        return GateResult("render", "not-installed", "audit_render.mjs is absent")
    argv = ["node", "audit_render.mjs", "--mod", ctx.cfg.id, "--url", server_url, "--levels",
            "--out", str(work / "render")]
    if ctx.reuse and (work / "render.txt").is_file():
        p = subprocess.CompletedProcess(argv, 0, (work / "render.txt").read_text(), "")
        secs = 0.0
    else:
        try:
            p, secs = _run_capture(argv, chromium=True)
        except subprocess.TimeoutExpired:
            return GateResult("render", "failed-to-run", "timed out", command=" ".join(argv))
        (work / "render.txt").write_text(p.stdout + p.stderr)
    head, findings = parse_render_output(p.stdout)
    if head is None:
        return GateResult("render", "failed-to-run",
                          f"rc={p.returncode}, no summary line: {(p.stderr or p.stdout)[-200:]}",
                          command=" ".join(argv))
    # fail closed on coverage: a baked level that produced no frames is not rendered
    expected = len(ctx.levels)
    detail = f"{head['frames']} frames ({head['models']} models, {head['levels']} levels)"
    status = "ran"
    if head["levels"] < expected:
        status = "failed-to-run"
        detail += f"; only {head['levels']} of {expected} baked levels were rendered"
    return GateResult("render", status, detail, findings, " ".join(argv), secs, extra=head)


# --- rule-level checks ------------------------------------------------------

RULE_FIELDS = {  # scene.json key -> bf42.level template attribute
    "team": "team", "radius": "radius", "areaValue": "area_value",
    "spawnGroupId": "spawn_group_id", "secondSpawnGroupId": "second_spawn_group_id",
    "objectSpawnerId": "object_spawner_id", "unableToChangeTeam": "unable_to_change_team",
    "timeToGetControl": "time_to_get_control", "timeToLoseControl": "time_to_lose_control",
    "disableIfEnemyInsideRadius": "disable_if_enemy_inside_radius",
    "disableWhenLosingControl": "disable_when_losing_control",
    "loseControlWhenEnemyClose": "lose_control_when_enemy_close",
    "loseControlWhenNotClose": "lose_control_when_not_close",
    "minNrToTakeControl": "min_nr_to_take_control",
    "onlyTakeableByTeam": "only_takeable_by_team",
}


def _same(a, b) -> bool:
    if a is None or b is None:
        return (a in (None, 0, False)) and (b in (None, 0, False))
    if isinstance(a, bool) or isinstance(b, bool):
        return bool(a) == bool(b)
    try:
        return abs(float(a) - float(b)) < 1e-4
    except (TypeError, ValueError):
        return a == b


def compare_control_points(scene_cps: list[dict], raw: dict[str, dict]) -> list[tuple[str, str, str]]:
    """(item, cause, evidence) for each disagreement between a scene.json
    control point list and the raw templates (`raw`: name -> {scene key: value})."""
    out = []
    seen = set()
    for cp in scene_cps:
        name = cp["name"]
        seen.add(name)
        want = raw.get(name)
        if want is None:
            out.append((name, "cp-not-in-script", "the scene lists a control point the "
                        "mode script does not create"))
            continue
        for key in RULE_FIELDS:
            if not _same(cp.get(key), want.get(key)):
                out.append((name, "capture-rule-field-differs",
                            f"{key}: scene {cp.get(key)!r} != raw {want.get(key)!r}"))
    for name in raw:
        if name not in seen:
            out.append((name, "cp-not-in-scene", "the mode script creates a control point "
                        "the scene does not list"))
    return out


_TEMPLATE_CREATE = re.compile(rb"(?im)^[ \t]*ObjectTemplate\.(?:create|activeSafe)[ \t]+\S+[ \t]+(\S+)")
_CREATED_CACHE: dict = {}


def _created_names(texts) -> set[str]:
    out: set[str] = set()
    for blob in texts:
        out |= {m.group(1).decode("latin-1").lower() for m in _TEMPLATE_CREATE.finditer(blob)}
    return out


def created_templates(chain: list[Path]) -> set[str]:
    """Lower-cased names of every template an `objects*.rfa` of the chain
    creates, read once per chain."""
    key = tuple(str(c) for c in chain)
    if key not in _CREATED_CACHE:
        from bf42.rfa import RfaArchive, find_archives_dir  # noqa: PLC0415

        def texts():
            for mod_dir in chain:
                ad = find_archives_dir(mod_dir)
                for f in sorted(ad.iterdir()) if ad else ():
                    if f.suffix.lower() == ".rfa" and f.stem.lower().startswith("objects"):
                        arc = RfaArchive(f)
                        for n in arc.entries:
                            if n.lower().endswith((".con", ".inc")):
                                yield arc.read(n)
        _CREATED_CACHE[key] = _created_names(texts())
    return _CREATED_CACHE[key]


def _created_in(files) -> set[str]:
    """Template names a level's own archives (every one along the chain) create."""
    return _created_names(files.read(n) for n in files.names()
                          if n.lower().endswith((".con", ".inc")))


def gate_rules(ctx: Context, work: Path) -> GateResult:
    """Rule-level checks: capture-rule fields and tickets against the ROOT
    scripts, game types that start, loading screen and name resolution."""
    sys.path.insert(0, str(HERE))
    findings: list[Finding] = []
    t0 = time.time()
    try:
        from bf42 import level as lv  # noqa: PLC0415
        from extract_models import DEFAULT_GAME_DIR, mod_chain  # noqa: PLC0415
        game = ctx.game_dir or DEFAULT_GAME_DIR
        if not (game / "Mods").is_dir():
            return GateResult("rules", "not-installed", f"no game install at {game}")
        chain = mod_chain(game, ctx.cfg.install)
    except Exception as exc:  # noqa: BLE001
        return GateResult("rules", "not-installed", f"{type(exc).__name__}: {exc}")

    def add(level, item, sev, cause, ev, owner="extract_map.py / scene_layers.py"):
        findings.append(Finding("rules", "rule-level", level, item, sev, cause, ev,
                                owning_script=owner))

    maps_dir = ctx.paths["maps"]
    try:
        maps_rows = {Path((r.get("report") or "x/").split("/")[0]).name: r
                     for r in json.loads((maps_dir / "maps.json").read_text())}
    except (OSError, ValueError):
        maps_rows = {}
    try:
        models_names = {e["name"].lower().replace("/", "_")
                        for e in json.loads((ctx.paths["models"] / "models.json").read_text())}
    except (OSError, ValueError):
        models_names = set()
    kits_names = set()
    try:
        kits_names = {k["template"].lower() for k in json.loads(
            (ctx.paths["models"] / "kits.json").read_text())["kits"]}
    except (OSError, ValueError, KeyError):
        pass
    try:
        loadouts = json.loads((ctx.paths["shared"] / "loadouts.json").read_text())
    except (OSError, ValueError):
        loadouts = {}

    covered = []
    for d in ctx.levels:
        scene_path = maps_dir / d / "scene.json"
        try:
            scene = json.loads(scene_path.read_text())
        except (OSError, ValueError) as exc:
            add(d, d, "blocker", "scene-unreadable", str(exc)[:120])
            continue
        level_name = scene.get("level", d)
        try:
            paths = lv.find_level_archives(game, ctx.cfg.install, level_name, chain=chain)
            files = lv.load_level_files(paths, level_name)
            gts = lv.load_game_types(files)
        except Exception as exc:  # noqa: BLE001
            add(d, level_name, "major", "level-archive-unreadable",
                f"{type(exc).__name__}: {exc}"[:200], "bf42/level.py")
            continue
        covered.append(d)
        scene_gts = scene.get("gameTypes") or {}
        # game types that actually start: GameTypes/<name>.con exists and a root script runs
        for name in scene_gts:
            if not files.find(f"GameTypes/{name}.con"):
                add(d, name, "blocker", "gametype-not-offered",
                    f"scene bakes {name} but the level has no GameTypes/{name}.con: the "
                    "server never starts it")
            elif name not in gts:
                add(d, name, "major", "gametype-script-unreadable", "no script read for it")
        offered = {rel.rsplit("/", 1)[-1][:-4].lower() for rel in files.under("GameTypes")
                   if rel.lower().endswith(".con")}
        for name in sorted(offered - {n.lower() for n in scene_gts}):
            add(d, name, "info", "gametype-offered-not-baked",
                "the level offers it; the viewer scene does not carry it")
        # capture-rule fields and tickets, from the ROOT script's own layer files
        for mode_key, mode in (scene.get("modes") or {}).items():
            if not mode.get("gameTypes"):
                add(d, mode_key, "info", "mode-layer-not-started",
                    "the layer is baked but no GameTypes/ file runs it (FHR-5): the "
                    "menu never starts it")
                continue
            gt_name = mode["gameTypes"][0]
            gt = gts.get(gt_name)
            if gt is None:
                add(d, mode_key, "major", "mode-has-no-script",
                    f"scene mode {mode_key} names game type {gt_name}, which no script defines")
                continue
            try:
                gp = lv.load_gameplay_objects(files, gt.mode, sources=gt.files or None)
                raw = {}
                for inst in gp.created_control_points():
                    t = gp.template_for(inst)
                    row = {k: getattr(t, a, None) for k, a in RULE_FIELDS.items()}
                    if getattr(inst, "team", None) is not None:
                        row["team"] = inst.team   # a placement may override the template's owner
                    raw[inst.template] = row
            except Exception as exc:  # noqa: BLE001
                add(d, mode_key, "major", "mode-layer-unreadable",
                    f"{type(exc).__name__}: {exc}"[:200], "bf42/level.py")
                continue
            for item, cause, ev in compare_control_points(mode.get("controlPoints", []), raw):
                add(d, f"{mode_key}:{item}", "blocker" if cause == "capture-rule-field-differs"
                    else "major", cause, ev, "scene_layers.py (controlPoints) / patch_scene.py")
            tk = gt.tickets
            st = (mode.get("tickets") or (scene_gts.get(gt_name) or {}).get("tickets") or {})
            if tk is not None and st:
                want = (tk.team1, tk.team2, tk.loss_per_min_team1, tk.loss_per_min_team2)
                lpm = st.get("lossPerMin") or {}
                got = (st.get("team1"), st.get("team2"), lpm.get("team1"), lpm.get("team2"))
                if tuple(want) != tuple(got):
                    add(d, f"{mode_key}:tickets", "blocker", "tickets-differ-from-root-script",
                        f"scene {got} != root script {tuple(want)} (TKT-3)",
                        "scene_layers.py (game)")
        # loading screen resolves along the mod chain
        row = maps_rows.get(d, {})
        loading = row.get("loading") or {}
        bg = loading.get("background")
        if not bg or not (maps_dir / bg).is_file():
            add(d, "loading.background", "major", "loading-screen-unresolved",
                f"maps.json loading.background {bg!r} is not a file in the tree",
                "extract_loading_assets.py")
        music = loading.get("music")
        if music and not (maps_dir / music).is_file():
            add(d, "loading.music", "minor", "loading-music-unresolved",
                f"{music!r} is not a file in the tree", "extract_loading_assets.py")
        # every spawner/vehicle name resolves: the model catalogue, a kit pickup,
        # or a template the level declares itself (a node of its scene.glb)
        unresolved = sorted({(o.get("vehicle") or "") for o in scene.get("objectSpawns", [])
                             if o.get("vehicle")
                             and o["vehicle"].lower().replace("/", "_") not in models_names
                             and o["vehicle"].lower() not in kits_names})
        if unresolved and remote_scene.is_remote(maps_dir / d):
            # The level's own templates are nodes of a scene.glb that is on
            # the volume only: unknowable here, so not a finding.
            add(d, "scene.glb", "info", "scene-remote-only",
                f"{len(unresolved)} spawner names unchecked: the scene is evicted to the "
                "volume (evict_levels.py restore brings it back)", "evict_levels.py")
            unresolved = []
        if unresolved:
            doc = _glb_doc(maps_dir / d / "scene.glb")
            local = set()
            for node in (doc or {}).get("nodes", []):
                ex = node.get("extras") or {}
                for v in (node.get("name"), ex.get("control"), ex.get("sourceTemplate")):
                    if v:
                        local.add(str(v).lower())
            unresolved = [v for v in unresolved if v.lower() not in local]
        for v in unresolved:
            if v.lower() not in created_templates(chain) and v.lower() not in \
                    _created_in(files):
                # nothing in the install creates it: retail spawns nothing
                # either (Java's knil_fortificationsmokemortar)
                findings.append(Finding(
                    "rules", "rule-level", d, v, "major", "spawner-template-undefined-in-install",
                    "objectSpawns names a template no ObjectTemplate.create of the chain's "
                    "objects or of the level's archives defines: the engine spawns nothing",
                    retail_faithful=True, owning_script="extract_all.py / extract_map.py",
                    accepted=True, accepted_reason="no ObjectTemplate.create of it in the install"))
                continue
            add(d, v, "major", "spawner-vehicle-unresolved",
                "objectSpawns names a vehicle that is in no models.json entry, no kit "
                "pickup and no node of the level's scene.glb", "extract_all.py / extract_map.py")
        # every kit the level deals resolves in kits.json
        dealt = {kit for side in (loadouts.get("levels") or {}).get(d, {}).values()
                 for kit in (side.get("slots") or {}).values()}
        if loadouts and kits_names:
            for kit in sorted(dealt):
                if kit.lower() not in kits_names:
                    add(d, kit, "major", "loadout-kit-not-in-kits-json",
                        "the level deals a kit kits.json lacks (--maps missing from "
                        "extract_kits.py?)", "extract_kits.py")
    if not ctx.levels:
        return GateResult("rules", "failed-to-run", "no levels to check")
    return GateResult("rules", "ran", f"{len(covered)} of {len(ctx.levels)} levels read from the "
                      "archives", findings, "in-process (bf42.level)", time.time() - t0,
                      levels_covered=covered)


# --- regression corpus ------------------------------------------------------


@dataclass(frozen=True)
class CorpusEntry:
    """A defect class fixed in the FH work, pinned permanently.

    `guards` are what stops it returning: audit cause keys (static audit),
    unit tests (paths under tests/) and/or a live `probe` over the extracted
    tree. `commit` is the fix. A probe returns (status, evidence) with status
    pass | fail | n/a (the asset is not in this tree)."""

    key: str
    title: str
    commit: str
    audit_causes: tuple[str, ...] = ()
    tests: tuple[str, ...] = ()
    probe: str = ""           # name in PROBES


def _read_json(p: Path):
    return json.loads(p.read_text())


def _glb_doc(p: Path) -> dict | None:
    sys.path.insert(0, str(HERE))
    try:
        from check_recipe import read_glb  # noqa: PLC0415
        return read_glb(p)
    except Exception:  # noqa: BLE001
        return None


def _find(dirpath: Path, name: str) -> Path | None:
    low = name.lower()
    for p in dirpath.glob("*"):
        if p.name.lower() == low:
            return p
    return None


def probe_sound_families(ctx: Context):
    """GMC/Opelblitz/Zis5/Bedford carry their hull as `setRandomGeometries`
    children; the sound walk must still find their engine."""
    return _vehicle_sound_probe(ctx, ("GMC", "Opelblitz", "Zis5", "Bedford"))


def probe_engine_candidates(ctx: Context):
    """B25 and Ju52 name engine scripts by candidate; each must resolve."""
    return _vehicle_sound_probe(ctx, ("B25", "Ju52"))


def _vehicle_sound_probe(ctx: Context, names: tuple[str, ...]):
    from shared_parts import read_packed  # noqa: PLC0415  (stdlib only)
    try:
        # Its repeated parts are written once (shared_parts.py).
        table = read_packed(ctx.paths["shared"] / "vehicle-sounds.json")["vehicles"]
    except (OSError, ValueError, KeyError):
        return "n/a", "no vehicle-sounds.json"
    by = {e["template"].lower(): e for e in table}
    present = [n for n in names if _find(ctx.paths["models"], f"{n}.glb")]
    if not present:
        return "n/a", f"none of {names} in this tree"
    bad = [n for n in present if not by.get(n.lower(), {}).get("layers")]
    return ("fail", f"no engine layers for {bad}") if bad else \
        ("pass", f"{len(present)} templates have engine layers: {present}")


def _placed_in_levels(ctx: Context, template: str) -> list[str]:
    out = []
    for d in ctx.levels:
        try:
            sc = _read_json(ctx.paths["maps"] / d / "scene.json")
        except (OSError, ValueError):
            continue
        if any((o.get("vehicle") or "").lower() == template.lower()
               for o in sc.get("objectSpawns", [])):
            out.append(d)
    return out


def probe_static_stamp(ctx: Context):
    """A stationary gun the level places carries `hasMobilePhysics: false`."""
    checked, bad, remote = [], [], []
    for tmpl in ("Nebelwerfer", "Type88"):
        for d in _placed_in_levels(ctx, tmpl):
            if remote_scene.is_remote(ctx.paths["maps"] / d):
                remote.append(f"{tmpl}@{d}")
                continue
            doc = _glb_doc(ctx.paths["maps"] / d / "scene.glb")
            if doc is None:
                return "fail", f"{d}/scene.glb unreadable"
            ok = False
            for n in doc["nodes"]:
                ex = n.get("extras") or {}
                src = str(ex.get("sourceTemplate") or n.get("name") or "").lower()
                phys = ex.get("physics") or {}
                if src.startswith(tmpl.lower()) and phys.get("hasMobilePhysics") is False:
                    ok = True
                    break
            (checked if ok else bad).append(f"{tmpl}@{d}")
    skipped = f"; {len(remote)} on remote-only levels unchecked" if remote else ""
    if not checked and not bad:
        return "n/a", "Nebelwerfer and Type88 are placed in no local baked level" + skipped
    return (("fail", f"not stamped static: {bad}{skipped}") if bad
            else ("pass", f"stamped: {checked}{skipped}"))


def probe_alpha_floor(ctx: Context):
    """The N1K1 reflector sight's cut-out material exports as MASK."""
    p = _find(ctx.paths["models"], "N1K1.cockpit.glb")
    if p is None:
        return "n/a", "no N1K1.cockpit.glb in this tree"
    doc = _glb_doc(p)
    if doc is None:
        return "fail", "unreadable"
    mats = {m.get("name"): m for m in doc.get("materials", [])}
    m = mats.get("1p_n1k1_m1_Material2")
    if m is None:
        return "fail", "1p_n1k1_m1_Material2 is not in the cockpit glb"
    return ("pass", "MASK") if m.get("alphaMode") == "MASK" else \
        ("fail", f"alphaMode {m.get('alphaMode')!r}: the reticle draws as a block")


def probe_spelled_extension(ctx: Context):
    """SU-76's gun mount names `SU_76MSummer.tga`; the file ships as .dds."""
    reps = [p for p in ctx.paths["models"].glob("*.report.json") if p.name.lower().startswith("su76")
            or p.name.lower().startswith("su-76")]
    if not reps:
        return "n/a", "no SU76 in this tree"
    bad = []
    for p in reps:
        try:
            miss = _read_json(p).get("texturesMissing") or []
        except (OSError, ValueError):
            continue
        bad += [m for m in miss if "su_76" in str(m).lower() or "su76" in str(m).lower()]
    return ("fail", f"still missing: {bad[:3]}") if bad else ("pass", f"{len(reps)} reports clean")


def probe_bolt_clips(ctx: Context):
    """Bolt rifles' first-person rigs carry a `bolt` clip (No.4, K98)."""
    vm = ctx.paths["models"] / "viewmodels"
    names = [p for p in vm.glob("*.fp.glb")
             if re.search(r"__(No4|K98|Kar98)$", p.name.replace(".fp.glb", ""), re.I)]
    if not names:
        return "n/a", "no No4/K98 viewmodel in this tree"
    bad = []
    for p in names:
        doc = _glb_doc(p)
        if doc is None or "bolt" not in {a.get("name") for a in doc.get("animations", [])}:
            bad.append(p.name)
    return ("fail", f"no bolt clip: {bad}") if bad else ("pass", f"{len(names)} rigs have `bolt`")


def probe_spawn_groups(ctx: Context):
    """Omaha's landing craft bind their own spawn groups in object scripts."""
    d = next((x for x in ctx.levels if x.lower().startswith("omaha_charlie")), None)
    if d is None:
        return "n/a", "Omaha_Charlie is not baked in this tree"
    sc = _read_json(ctx.paths["maps"] / d / "scene.json")
    n = len(sc.get("vehicleSoldierSpawns", []))
    return ("pass", f"{n} carried spawns") if n else \
        ("fail", "vehicleSoldierSpawns is empty: no Allied spawn at the start (FHR-2)")


def probe_unable_points(ctx: Context):
    """Prokhorovka's third SS point is unableToChangeTeam with finite timers."""
    d = next((x for x in ctx.levels if x.lower().startswith("prokhorovka")), None)
    if d is None:
        return "n/a", "Prokhorovka is not baked in this tree"
    sc = _read_json(ctx.paths["maps"] / d / "scene.json")
    cp = next((c for c in sc.get("controlPoints", []) if c["name"].startswith("3rd_ss")), None)
    if cp is None:
        return "fail", "3rd_ss point is missing"
    ok = cp.get("unableToChangeTeam") is True and cp.get("timeToGetControl", 9999) < 9999
    return ("pass", "unable with finite timers") if ok else \
        ("fail", f"unable={cp.get('unableToChangeTeam')} get={cp.get('timeToGetControl')}")


def probe_deployables(ctx: Context):
    p = ctx.paths["models"] / "deployables.json"
    if not p.is_file():
        return "fail", "deployables.json is missing from the models tree"
    try:
        d = _read_json(p)
    except ValueError:
        return "fail", "deployables.json is not JSON"
    return ("pass", f"{len(d.get('weapons', []))} weapons, {len(d.get('objects', []))} objects") \
        if isinstance(d, dict) else ("fail", "unexpected shape")


def probe_gait_clips(ctx: Context):
    """The tree's shared leg bundle carries every gait's lower-body clip.
    FHSW's `Lb_RunForward` is a hub handing over to a per-weapon copy, and
    read from the hub alone the FHSW and FHSWEurope bundles had no run, walk,
    crouch-walk or crouch clip: every soldier slid (`extract_pose.py`
    `lower_state_of`)."""
    import audit_bake  # noqa: PLC0415  (the same check runs in v_static: poses)
    missing = audit_bake.gait_clips_missing(ctx.paths["models"])
    if missing is None:
        return "n/a", "no shared gait bundle in this tree"
    return ("fail", f"no {', '.join(missing)}") if missing \
        else ("pass", f"all {len(audit_bake.GAIT_CLIPS)} gait clips")


def probe_lightmapped_rungs(ctx: Context):
    """A lightmapped part ships no LOD rungs, or the viewer hides them
    (ledger LOD-6: the client keeps LOD 0 alone for a lightmapped mesh;
    FHT Golf Hotel's hotel wings drew their rungs as streaks)."""
    import audit_bake  # noqa: PLC0415  (the same check runs in v_static: levels)
    viewer_rule = audit_bake.viewer_hides_lightmap_rungs(HERE / "viewer")
    shipping, levels, remote = 0, 0, 0
    for d in ctx.levels:
        if remote_scene.is_remote(ctx.paths["maps"] / d):
            remote += 1
            continue
        doc = _glb_doc(ctx.paths["maps"] / d / "scene.glb")
        if doc is None:
            continue
        count = audit_bake.lightmapped_rungs(doc)
        shipping += count
        levels += 1 if count else 0
    skipped = f"; {remote} remote-only levels unchecked" if remote else ""
    if not shipping:
        return "pass", "no lightmapped part ships a rung" + skipped
    if viewer_rule:
        return "pass", f"{shipping} lightmapped parts on {levels} levels ship rungs (a bake before LOD-6); the viewer hides them{skipped}"
    return "fail", f"{shipping} lightmapped parts on {levels} levels ship rungs the client never builds (LOD-6){skipped}"


PROBES: dict[str, Callable[[Context], tuple[str, str]]] = {
    "sound_families": probe_sound_families,
    "engine_candidates": probe_engine_candidates,
    "static_stamp": probe_static_stamp,
    "alpha_floor": probe_alpha_floor,
    "spelled_extension": probe_spelled_extension,
    "bolt_clips": probe_bolt_clips,
    "spawn_groups": probe_spawn_groups,
    "unable_points": probe_unable_points,
    "deployables": probe_deployables,
    "lightmapped_rungs": probe_lightmapped_rungs,
    "gait_clips": probe_gait_clips,
}

REGRESSION_CORPUS: tuple[CorpusEntry, ...] = (
    CorpusEntry("random-geometries-sound", "Sound walks follow setRandomGeometries families "
                "(GMC, Opelblitz, Zis5, Bedford)", "6ad6ef10",
                audit_causes=("engine-without-script",), tests=("tests/test_mod_pipeline.py",),
                probe="sound_families"),
    CorpusEntry("engine-script-candidates", "Engine script candidates resolve (B25, Ju52)",
                "d54ebccf", audit_causes=("engine-script-ok-but-no-layers",),
                tests=("tests/test_engine_script_candidates.py",), probe="engine_candidates"),
    CorpusEntry("stationary-guns-static", "Stationary guns are stamped static "
                "(Nebelwerfer, Type88)", "3eed382f",
                tests=("tests/test_assemble.py",), probe="static_stamp"),
    CorpusEntry("engine-alpha-floor", "Opaque materials alpha-test at alpha > 0 "
                "(N1K1 reticle, sprockets)", "dd1c4764",
                tests=("tests/test_assemble.py",), probe="alpha_floor"),
    CorpusEntry("spelled-extension-texture", "A texture ref that spells the wrong extension "
                "resolves by stem (SU-76)", "8a67d497",
                audit_causes=("untextured-texture-absent-from-install", "texture-not-found"),
                tests=("tests/test_rfa.py",), probe="spelled_extension"),
    CorpusEntry("missing-quote-texture-line", "Texture lines with a missing quote parse",
                "d54ebccf", audit_causes=("rs-texture-line-unparsed",),
                tests=("tests/test_audit_mod.py",)),
    CorpusEntry("nan-uvs", "No NaN UV on a drawn triangle", "d54ebccf",
                audit_causes=("uv-nan-visible", "uv-nan-degenerate"),
                tests=("tests/test_audit_mod.py",)),
    CorpusEntry("bolt-operate-state-family", "Bolt rifles cycle the bolt after a shot (No.4)",
                "fcf0fd7f", audit_causes=("bolt-rifle-no-bolt-clip",),
                tests=("tests/test_viewmodel.py",), probe="bolt_clips"),
    CorpusEntry("viewmodel-weapon-weld", "Grip track anchored to the weld (SVT40, G43, Sten)",
                "69f8d1c2", tests=("tests/test_viewmodel.py",)),
    CorpusEntry("rle-bottom-left-tga", "Bottom-left RLE TGAs on mesh materials read in file "
                "order (tank sight)", "7cb36fa6", tests=("tests/test_mesh_tga.py",)),
    CorpusEntry("v-is-coop-arms", "v_is_coop decided as a Conquest host does (kit loadouts, "
                "object scripts)", "333b3630", tests=("tests/test_coop_conditionals.py",)),
    CorpusEntry("object-script-spawn-groups", "Object scripts' spawn groups sit under the "
                "mode layer's (Omaha landing craft)", "333b3630",
                tests=("tests/test_level.py",), probe="spawn_groups"),
    CorpusEntry("unable-to-change-team", "An unableToChangeTeam point runs the law with its "
                "team frozen (Prokhorovka)", "333b3630",
                tests=("tests/test_control_point_law.py",), probe="unable_points"),
    CorpusEntry("deployables-json", "deployables.json is part of the recipe", "937f5054",
                tests=("tests/test_deployables.py",), probe="deployables"),
    CorpusEntry("hull-sunk-in-static", "A hull the level placed into a static floor is lifted "
                "out and let down on it (FHSWEurope Operation Da's P-40 in its hangar)", "ec110fbd",
                audit_causes=("hull-sunk-in-static",),
                tests=("tests/test_stands_on_static.py", "tests/test_hull_static_census.py")),
    CorpusEntry("room-collision-primitives", "The room server keeps every primitive of a "
                "collision mesh (Operation Da's hangar floor)", "ec110fbd",
                tests=("tests/test_glb_scene_primitives.py",)),
    CorpusEntry("static-out-of-any-world", "A static a level script places at 1e22 m stays out "
                "of the collision index (FHSWEurope tigerpass-1943)", "ec110fbd",
                tests=("tests/test_stands_on_static.py",)),
    CorpusEntry("lightmapped-lod-chain", "A lightmapped mesh keeps LOD 0 alone, LOD-6 "
                "(FHT Golf Hotel's hotel wings)", "ec110fbd",
                tests=("tests/test_assemble.py", "tests/test_lift_lods.py"), probe="lightmapped_rungs"),
    CorpusEntry("shared-gait-hubs", "FHSW's leg hub states resolve to their LowerNormal copies: "
                "soldiers run instead of sliding", "6fadff67",
                tests=("tests/test_gaits.py",), probe="gait_clips"),
    CorpusEntry("held-spawn-offset", "A held craft stands at its spawner plus its spawnOffset "
                "(Midway's carrier planes in the deck)", "dcfbaf63",
                tests=("tests/test_held_spawn_offset.py",)),
    CorpusEntry("seat-spawn-late-rig", "A spawn into a seat lands the kit's rig holstered "
                "(FHSWEurope Saipan's B-29 air spawn)", "636c4694",
                tests=("tests/test_seat_spawn_rig.py",)),
    CorpusEntry("held-key-axis", "A RotationalBundle that is not setAutomaticReset holds its "
                "angle: FH's round selectors latch (Ilomantsi's SU-122)", "636c4694",
                tests=("tests/test_held_axis.py",)),
    CorpusEntry("gun-seat-key-levers", "A gun with no wheels keeps its held key levers in its glb "
                "and its seat steps them (al_marj's Flak 18/36 W/S APHE/AA)", "4a6e74b9",
                tests=("tests/test_seats.py", "tests/test_assemble.py", "tests/test_patch_held_axes.py")),
    CorpusEntry("twin-gunner-sights", "Each copy of a twin gunner sight grafts on its own node and "
                "draws by distance in any view (Bombing the Reich's B-40)", "636c4694",
                tests=("tests/test_twin_sights.py", "tests/test_gun_sight.py")),
    CorpusEntry("held-objects-on-the-map", "Held objects are map marks of their own at their declared "
                "size and no seat; .inc icons read (the bombers' attitude indicator)", "636c4694",
                tests=("tests/test_held_map_marks.py", "tests/test_hud_icons_from_includes.py")),
    CorpusEntry("seaplane-floats", "An aircraft with FloatingBundles floats on them and is wet by "
                "its root part, not its pontoon (Biak's Catfish)", "7c745979",
                tests=("tests/test_seaplane_water.py",)),
    CorpusEntry("ship-col0-underside", "A ship grounds on her col0 underside, not her collision "
                "box's bottom face (Biak's PT boats aground in their dock)", "3bdb4998",
                tests=("tests/test_ship_underside.py",)),
    CorpusEntry("held-depot-burn-down", "A held object authored critical burns down and its depot "
                "with it: FHSW's bombers rearm in pulses, not anywhere (Bombing the Reich's A-26)",
                "628d1473", tests=("tests/test_supply.py",)),
    CorpusEntry("round-held-attitude", "A round with every part on its centre keeps its attitude, "
                "its motor pushes along its own row and its fins lift (FHSW's Norden bombs)",
                "628d1473", tests=("tests/test_round_attitude.py",)),
    CorpusEntry("loading-holds-for-the-level", "The loading picture stays up until the level is "
                "built and warmed and the briefing's art is in (the pause after 100%)", "79959d45",
                tests=("tests/test_load_briefing_js.py",)),
    CorpusEntry("mode-cut-covers", "A mode static seated in a heightmap cut also stands in a layer "
                "that leaves the cut open (Omaha Charlie sector's CoOp pits; owner's request)",
                "fb2a37c0", tests=("tests/test_cut_cover_modes.py",)),
    CorpusEntry("ship-col0-vertices", "A ship grounds on her col0 vertices behind checkVsTerrain's "
                "bow-and-stern pre-test, no face grid", "e64b8891",
                tests=("tests/test_ship_underside.py",)),
    CorpusEntry("static-parts-stay-dry", "Only a hasMobilePhysics part meets the sea; a driven hull "
                "on its root (HP-21; Biak's parked Catfish)", "a0a9e1c8",
                tests=("tests/test_seaplane_water.py", "tests/test_part_mobility.py")),
    CorpusEntry("level-declared-kit-content", "A kit weapon or worn part only a level declares "
                "is built through that level (203 Hill's Russian cap and GrenadeRus)", "5865e63e",
                tests=("tests/test_viewmodel_rigs_on_disk.py", "tests/test_kit_worn_glbs_on_disk.py",
                       "tests/test_extract_kits.py", "tests/test_level_mounts.py",
                       "tests/test_kit_poses_on_disk.py", "tests/test_kit_poses.py")),
    CorpusEntry("player-shot-cone", "The player hitscan on the bots draws DEV-9's square in "
                "hundredths of a radian", "b6f6c004", tests=("tests/test_player_shot_cone.py",)),
    CorpusEntry("wreck-has-no-door", "A wreck's seat is refused by the page and the room (SEAT-28), "
                "and the behaviour audit tests a standing instance (203 Hill's Vickers, destroyed "
                "by the battery uphill, neither aimed nor fired)", "6fc436f5",
                tests=("tests/test_vehicle_entry_wreck.py", "tests/test_room.py")),
    CorpusEntry("pickup-only-kit-scope", "A kit only a placed object's own spawners lay has its "
                "kits.json row (pickupOnly), and a replay marks a standing kit by the kit table "
                "rather than 404'ing it as a hull (FHSW's cola machines)", "317b235c",
                tests=("tests/test_kit.py", "tests/test_extract_kits.py",
                       "tests/test_replay_models.py")),
    CorpusEntry("spawn-in-combat-area-damage", "A spawn point standing where the combat area "
                "deals damage is picked only as a last resort (FHSWEurope stashuv_area's "
                "russianhq1, the mod's own singleplayer layer, 1240 m outside the material-7 "
                "pocket: the page's deterministic walk began every team-2 CoOp life there and "
                "the out-of-area damage killed each soldier ~16 s in — read by the behaviour "
                "audit as kit.reload-never-completes x5, death freezing the reload clock)",
                "4e1ce6f1",
                tests=("tests/test_combat_area_spawn_pick.py",)),
    CorpusEntry("menu-side-root-init", "The Instant Battle row's soldier is the one the level's "
                "root Init.con binds, patches over the base, beginrem honoured (Liberation of "
                "Caen's Canadians, Coral Sea's Marines, Eagle's Nest, Telemark, FHSW's River Don)",
                "681c703b", audit_causes=("menu-side-skin-mismatch", "menu-side-nation-mismatch"),
                tests=("tests/test_menu_layout.py", "tests/test_audit_sides.py")),
    CorpusEntry("damage-table-keeps-level-rounds", "The mod's projectile table keeps every "
                "level-declared round across bakes (203 Hill's GrenadeRusProjectile, Latakia's "
                "RPG-7 rounds)", "681c703b", audit_causes=("round-not-in-damage-table",),
                tests=("tests/test_collision.py",)),
    CorpusEntry("level-kit-copy-weapons-modelled", "A weapon only a level's own copy of a stock "
                "kit carries gets its third-person glb (Cairo's FG42Bay, FG42rifle_grenade, "
                "FG42Full_Lay; Kyoshu's Japan10KgExplosive)", "681c703b",
                audit_causes=("weapon-no-model",), tests=("tests/test_extract.py",)),
    CorpusEntry("bot-flies-bodiless-rounds", "A bot flies a fuse round with no body and a round "
                "carrying a depot or spawner (APLandmineT1, Suicidebomb)", "681c703b",
                audit_causes=("thrown-round-not-flown",), tests=("tests/test_bot_weapons.py",)),
    CorpusEntry("level-loadouts-row", "Every exported level has its loadouts.json row and the "
                "level-declared kit copies it deals (Strasbourg; Ulsnes's Milorg kits)",
                "681c703b", audit_causes=("loadout-level-missing", "level-kit-row-stale"),
                tests=("tests/test_audit_sides.py", "tests/test_extract_loadouts.py")),
    CorpusEntry("worn-part-named-level-mesh", "A worn part whose geometry file names another "
                "level's mesh by full path is built from that mesh (Warring States' and Cebu's "
                "Tengu cap, every jetpack backpack and pickup)", "b918cdda",
                tests=("tests/test_extract_kits.py", "tests/test_kit_worn_glbs_on_disk.py")),
    CorpusEntry("stock-items-not-asked-where-replaced", "A kit's stock items are asked for "
                "rigs only on levels that run no items copy of their own (Wolves' "
                "NR_MILORG_HeavyMG: MadsenLMG, never Madsen)", "b918cdda",
                tests=("tests/test_viewmodel.py", "tests/test_viewmodel_rigs_on_disk.py")),
)


def gate_corpus(ctx: Context, work: Path) -> GateResult:
    findings = []
    rows = []
    for e in REGRESSION_CORPUS:
        status, ev = "n/a", "no live probe: guarded by audit cause / unit test"
        if e.probe:
            try:
                status, ev = PROBES[e.probe](ctx)
            except Exception as exc:  # noqa: BLE001
                status, ev = "fail", f"probe raised {type(exc).__name__}: {exc}"
        missing_tests = [t for t in e.tests if not (HERE / t).is_file()]
        rows.append({"key": e.key, "status": status, "evidence": ev,
                     "missing_tests": missing_tests})
        if status == "fail":
            findings.append(Finding("corpus", "regression", "", e.key, "blocker",
                                    f"regression:{e.key}", f"{e.title}: {ev}",
                                    owning_script=f"fix {e.commit}"))
        for t in missing_tests:
            findings.append(Finding("corpus", "guard-missing", "", e.key, "major",
                                    f"guard-missing:{e.key}", f"{t} does not exist",
                                    owning_script="tests/"))
    return GateResult("corpus", "ran", f"{sum(r['status']=='pass' for r in rows)} pass, "
                      f"{sum(r['status']=='n/a' for r in rows)} n/a, "
                      f"{sum(r['status']=='fail' for r in rows)} fail", findings,
                      "in-process (PROBES)", extra={"rows": rows})


# ---------------------------------------------------------------------------
# scorecard
# ---------------------------------------------------------------------------

REQUIRED_GATES = ("static", "render", "behaviour", "completeness", "rules")
# Findings about the mod as a whole that say nothing about a baked level: a level
# nobody extracted yet does not make Gold Beach worse. They set the mod tier only.
MOD_SCOPE_ONLY = {"level-not-extracted"}
TIERS = ("ready", "ready-with-notes", "blocked", "unverified")

GATE_ORDER = ("static", "render", "behaviour", "completeness", "rules", "corpus")


def level_tier(level: str, findings: list[Finding], gates: dict[str, GateResult],
               modwide_open: list[Finding]) -> tuple[str, list[str]]:
    """Fail closed. Nothing is `ready` unless every required gate ran over this
    level. An open blocker/major is `blocked` even when a gate also did not run
    (the known defect is the more useful thing to read, and it is not ready
    either way); the reasons then name the uncovered gates too."""
    uncovered = []
    for g in REQUIRED_GATES:
        gr = gates.get(g)
        if gr is None or gr.status != "ran":
            uncovered.append(f"gate {g}: {gr.status if gr else 'not run'}"
                             + (f" ({gr.detail})" if gr and gr.detail else ""))
        elif gr.levels_covered is not None and level.lower() not in {
                x.lower() for x in gr.levels_covered}:
            uncovered.append(f"gate {g}: did not cover this level")
    bad = [f for f in findings if f.open_bad]
    if bad:
        why = [f"{f.cause_key} ({f.gate}): {f.item} - {f.evidence[:80]}" for f in bad[:6]]
        return "blocked", why + uncovered
    if uncovered:
        return "unverified", uncovered
    notes = [f for f in findings if f.severity == "minor" and not f.accepted]
    if modwide_open:
        return "ready-with-notes", [f"mod-wide open: {c}" for c in
                                    sorted({f.cause_key for f in modwide_open})[:6]]
    if notes:
        return "ready-with-notes", [f"{f.cause_key}: {f.item}" for f in notes[:6]]
    return "ready", []


def _template_names(scene: dict) -> set[str]:
    names = set()
    for o in scene.get("objectSpawns", []):
        for k in ("vehicle", "spawner"):
            if o.get(k):
                names.add(str(o[k]).lower())
    for o in scene.get("vehicleSoldierSpawns", []):
        if o.get("vehicle"):
            names.add(str(o["vehicle"]).lower())
    return names


# Causes that mean "the check did not run here", not "the thing is broken": the
# page or the browser died under the harness. A level with one is not covered.
HARNESS_FAILURE_CAUSES = {"level.harness-failure"}


def apply_harness_failures(gates: dict[str, GateResult], ctx: Context) -> dict[str, GateResult]:
    """Copy of `gates` in which a level a gate could not stage is not covered
    by it (so the level is `unverified`) and the harness failure is `info`."""
    out = {}
    for name, g in gates.items():
        failed = {f.level.lower() for f in g.findings
                  if f.cause_key in HARNESS_FAILURE_CAUSES and f.level}
        if not failed:
            out[name] = g
            continue
        g2 = copy.copy(g)
        universe = list(g.levels_covered) if g.levels_covered is not None else list(ctx.levels)
        by_name = {n.lower(): d for n, d in zip(ctx.level_names, ctx.levels)}
        failed_dirs = {by_name.get(x, x) for x in failed} | failed
        g2.levels_covered = [lv for lv in universe if lv.lower() not in failed_dirs]
        g2.findings = [
            M_replace(f, severity="info") if f.cause_key in HARNESS_FAILURE_CAUSES else f
            for f in g.findings]
        out[name] = g2
    return out


def M_replace(f: "Finding", **kw) -> "Finding":
    d = {**f.__dict__, **kw}
    return Finding(**d)


def _baked_dirs(ctx: Context) -> set[str]:
    """Lower-cased directory names of every level the tree has a scene for."""
    maps = ctx.paths.get("maps") if ctx.paths else None
    try:
        return {p.name.lower() for p in Path(maps).iterdir() if (p / "scene.json").is_file()}
    except (OSError, TypeError):
        return set()


def build_scorecard(ctx: Context, gates: dict[str, GateResult], human: dict[str, list[str]],
                    verify_rows: list[dict] | None = None) -> dict:
    gates = apply_harness_failures(gates, ctx)
    all_findings = [f for g in gates.values() for f in g.findings]
    # attribute mod-wide (level == "") findings to levels that use the item
    scenes = {}
    for d in ctx.levels:
        try:
            scenes[d] = _template_names(_read_json(ctx.paths["maps"] / d / "scene.json"))
        except (OSError, ValueError):
            scenes[d] = set()
    by_level: dict[str, list[Finding]] = {d: [] for d in ctx.levels}
    modwide: list[Finding] = []
    # Findings the tree-wide audits raised on a baked level this run did not
    # gate. They say nothing about the gated levels (a sampan under Pasir
    # Panjang's water is not Java's), so they reach no level and no tier.
    other_levels: list[Finding] = []
    baked = _baked_dirs(ctx)
    lower_levels = {d.lower(): d for d in ctx.levels}
    for name, d in zip(ctx.level_names, ctx.levels):
        lower_levels.setdefault(name.lower(), d)
    for f in all_findings:
        lv = f.level.lower().replace(" ", "_")
        key = lower_levels.get(f.level.lower()) or lower_levels.get(lv)
        if key is not None:
            by_level[key].append(f)
            continue
        if lv and lv in baked:
            other_levels.append(f)
            continue
        if f.level:  # a level the tree has not baked: the mod's business, not a level's
            modwide.append(f)
            continue
        item = re.sub(r"\.(cockpit|wreck|kit|fp|pose)?\.?(glb|report\.json)$", "",
                      f.item, flags=re.I).lower()
        used_by = [d for d, names in scenes.items() if item and item in names]
        if used_by and f.open_bad:
            for d in used_by:
                by_level[d].append(f)
        else:
            modwide.append(f)
    modwide_open = [f for f in modwide if f.open_bad and f.cause_key not in MOD_SCOPE_ONLY]
    levels_out = {}
    for d in ctx.levels:
        tier, reasons = level_tier(d, by_level[d], gates, modwide_open)
        levels_out[d] = {
            "tier": tier, "reasons": reasons,
            "counts": {s: sum(1 for f in by_level[d] if f.severity == s and not f.accepted)
                       for s in ("blocker", "major", "minor", "info")}
            | {"accepted": sum(1 for f in by_level[d] if f.accepted)},
            "findings": [f.as_dict() for f in by_level[d] if not f.accepted],
            "human_checks": human.get(d, []),
        }
    gate_rows = {g: {"status": r.status, "detail": r.detail, "findings": len(r.findings),
                     "command": r.command, "seconds": round(r.seconds, 1), **r.extra}
                 for g, r in gates.items()}
    for g in REQUIRED_GATES:
        gate_rows.setdefault(g, {"status": "not run", "detail": "", "findings": 0})
    tiers = [v["tier"] for v in levels_out.values()]
    # MOD_SCOPE_ONLY (a level nobody exported) is listed, never a tier: what
    # is exported is the owner's call, and maintenance acts on maps.json
    out_of_run = {id(f) for f in other_levels}
    mod_open = [f for f in all_findings if f.open_bad and id(f) not in out_of_run
                and f.cause_key not in MOD_SCOPE_ONLY]
    if mod_open:
        mod_tier = "blocked"
    elif any(gate_rows[g]["status"] != "ran" for g in REQUIRED_GATES) or "unverified" in tiers:
        mod_tier = "unverified"
    elif any(t != "ready" for t in tiers) or modwide_open:
        mod_tier = "ready-with-notes"
    else:
        mod_tier = "ready"
    accepted = [f.as_dict() for f in all_findings if f.accepted]
    return {
        "mod": ctx.cfg.id, "install": ctx.cfg.install, "generated": now(),
        "tier": mod_tier,
        "tier_counts": {t: tiers.count(t) for t in TIERS},
        "gates": gate_rows,
        "levels": levels_out,
        "modwide_open": [f.as_dict() for f in modwide_open],
        "other_levels_open": sum(1 for f in other_levels if f.open_bad),
        "mod_scope": [f.as_dict() for f in all_findings
                      if f.open_bad and f.cause_key in MOD_SCOPE_ONLY],
        "blockers": [f.as_dict() for f in mod_open if f.severity == "blocker"],
        "accepted": accepted,
        "corpus": gates["corpus"].extra.get("rows", []) if "corpus" in gates else [],
        "verify": verify_rows or [],
    }


def _grouped(findings: list[dict]) -> list[dict]:
    """Findings grouped by (cause_key, gate), most frequent first."""
    groups: dict[tuple, list[dict]] = {}
    for f in findings:
        groups.setdefault((f["cause_key"], f["gate"]), []).append(f)
    rows = []
    for (cause, gate), fs in groups.items():
        lv = sorted({f["level"] for f in fs if f["level"]})
        ex = []
        for f in fs:
            tag = f["item"] + (f" ({f['level']})" if f["level"] else "")
            if tag not in ex:
                ex.append(tag)
            if len(ex) == 3:
                break
        rows.append({"cause_key": cause, "gate": gate, "count": len(fs), "levels": len(lv),
                     "owning": next((f["owning_script"] for f in fs if f["owning_script"]), "-"),
                     "examples": "; ".join(ex)[:150],
                     "evidence": (fs[0]["evidence"] or "").replace("\n", " ")[:110],
                     "severity": fs[0]["severity"]})
    return sorted(rows, key=lambda r: -r["count"])


def _findings_table(title: str, findings: list[dict]) -> list[str]:
    if not findings:
        return []
    L = ["", f"## {title}", "",
         "| cause_key | gate | count | levels | owning script | examples | evidence |",
         "|---|---|---|---|---|---|---|"]
    for r in _grouped(findings):
        L.append(f"| {r['cause_key']} | {r['gate']} | {r['count']} | {r['levels'] or '-'} | "
                 f"{r['owning']} | {r['examples']} | {r['evidence']} |")
    return L


def scorecard_markdown(sc: dict) -> str:
    L = [f"# Scorecard: {sc['install']} (`{sc['mod']}`)", "",
         f"Generated {sc['generated']}. Mod tier: **{sc['tier']}**. "
         "Tiers fail closed: a gate that did not run, or is not installed, can only make a "
         "level `unverified`, never `ready`; an open blocker or major makes it `blocked`.", "",
         "Levels: " + ", ".join(f"{n} {t}" for t, n in sc["tier_counts"].items())
         + (f". {sc['other_levels_open']} open findings are on baked levels this run did "
            "not gate; they count toward no tier here" if sc.get("other_levels_open") else ""), "",
         "## Gates", "", "| Gate | Status | Findings | Detail |", "|---|---|---|---|"]
    for g in (*GATE_ORDER, *[k for k in sc["gates"] if k not in GATE_ORDER]):
        r = sc["gates"].get(g)
        if r:
            L.append(f"| {g} | {r['status']} | {r.get('findings', 0)} | "
                     f"{' '.join(str(r.get('detail', '')).split())[:130]} |")
    L += ["", "## Levels", "", "| Level | Tier | Blocker | Major | Minor | Accepted | First reason |",
          "|---|---|---|---|---|---|---|"]
    for d, v in sc["levels"].items():
        c = v["counts"]
        first = (v["reasons"][0] if v["reasons"] else "").replace("|", "/")[:130]
        L.append(f"| {d} | {v['tier']} | {c['blocker']} | {c['major']} | {c['minor']} | "
                 f"{c['accepted']} | {first} |")
    open_level = [f for v in sc["levels"].values() for f in v["findings"]]
    seen = set()
    uniq = []
    for f in open_level + sc["modwide_open"] + sc.get("mod_scope", []):
        k = (f["gate"], f["cause_key"], f["level"], f["item"])
        if k not in seen:
            seen.add(k)
            uniq.append(f)
    L += _findings_table("Blockers", [f for f in uniq if f["severity"] == "blocker"])
    L += _findings_table("Major", [f for f in uniq if f["severity"] == "major"])
    L += _findings_table("Minor (mod-wide and per level)", [f for f in uniq if f["severity"] == "minor"])
    L += ["", "## Accepted exceptions (review these)", "",
          "| cause_key | gate | count | retail-faithful | evidence |", "|---|---|---|---|---|"]
    groups: dict[tuple, list] = {}
    for f in sc["accepted"]:
        groups.setdefault((f["cause_key"], f["gate"]), []).append(f)
    for (cause, gate), fs in sorted(groups.items()):
        L.append(f"| {cause} | {gate} | {len(fs)} | {fs[0]['retail_faithful']} | "
                 f"{(fs[0]['accepted_reason'] or fs[0]['evidence']).replace(chr(10), ' ')[:150]} |")
    if not groups:
        L.append("| (none) | | | | |")
    if sc["corpus"]:
        L += ["", "## Regression corpus", "", "| Defect class | Status | Evidence |", "|---|---|---|"]
        for r in sc["corpus"]:
            L.append(f"| {r['key']} | {r['status']} | {r['evidence'][:120]} |")
    if sc.get("verify"):
        L += ["", "## Verification steps", "", "| Step | Status |", "|---|---|"]
        for r in sc["verify"]:
            L.append(f"| {r['step']} | {r['status']} |")
    generic = set(HUMAN_CHECKS_ALL)
    specific = [(d, [h for h in v["human_checks"] if h not in generic])
                for d, v in sc["levels"].items()]
    specific = [(d, hs) for d, hs in specific if hs]
    L += ["", "## Residual human checks", "",
          "Every level: " + "; ".join(HUMAN_CHECKS_ALL) + "."]
    for d, hs in specific:
        L.append(f"* {d}: " + "; ".join(hs))
    return "\n".join(L) + "\n"


# Residual checks only a person with the real game can judge, per level. These
# are not findings; they are the standing list the README tells the owner to
# walk after the tier reads `ready`.
HUMAN_CHECKS_ALL = ("first spawn feels right", "vehicle handling and recoil feel",
                    "ambience mix against the real game")
HUMAN_CHECKS: dict[str, list[str]] = {
    "gold_beach-1944": ["push map: British beach spawn is the only one at the start, "
                        "group 2 opens only when `front` falls",
                        "landing craft carry the British (LCT groups 67 and 74)"],
    "omaha_charlie-sector-1944": ["Allied round opens on westallied/eastallied landing craft: "
                                  "they draw, move and a soldier can spawn on them",
                                  "neutral beach flag needs two soldiers"],
    "road_to_ramelle": ["mg_nest one-way flag; CoOp-only barn spawn group"],
    "tarawa-1943": ["Allies spawn only on ships (two destroyers, an LCT); pier ratchet"],
    "iwo_jima": ["landing beach 2 s capture; Marines spawn on LCT/LCI(R)"],
    "prokhorovka-1943": ["3rd_ss unable point: spawns switch off while a Russian stands on it"],
}


# ---------------------------------------------------------------------------
# README prose generated from the step list
# ---------------------------------------------------------------------------

PROSE_BEGIN = "<!-- steps:begin (generated by `mod_pipeline.py prose --write-readme`) -->"
PROSE_END = "<!-- steps:end -->"


def steps_markdown() -> str:
    L = ["| # | Step | Command | Needs | Must produce | After | Why it is a step |",
         "|---|---|---|---|---|---|---|"]
    for i, s in enumerate(STEPS, 1):
        cmd = " ; ".join(" ".join(c) for c in s.cmds) or f"(hook {s.action})"
        outs = ", ".join(f"`{p}` >= {m}" for p, m in s.outputs) or "-"
        flag = f" (only when `{s.when}`)" if s.when else ""
        extras = []
        if s.chromium:
            extras.append("headless Chromium under flock")
        if s.disk_guard:
            extras.append("disk guard")
        if s.touches_models:
            extras.append("thumb keys kept")
        why = (s.fixes + ("; " if s.fixes and extras else "") + ", ".join(extras)) or s.title
        needs = [f"`{n}`" for n in s.needs] + [f"`{n}` (its set)" for n in s.inputs]
        L.append(f"| {i} | `{s.name}`{flag}: {s.title} | `{cmd}` | "
                 f"{', '.join(needs) or '-'} | {outs} | "
                 f"{', '.join(s.after) or '-'} | {why} |")
    L += ["", "Verification steps (`verify`, idempotent):", ""]
    for s in VERIFY_STEPS:
        L.append(f"* `{s.name}`: {s.title}")
    return "\n".join(L) + "\n"


def write_readme_steps(readme: Path) -> bool:
    text = readme.read_text()
    block = f"{PROSE_BEGIN}\n\n{steps_markdown()}\n{PROSE_END}"
    if PROSE_BEGIN in text and PROSE_END in text:
        new = re.sub(re.escape(PROSE_BEGIN) + r".*?" + re.escape(PROSE_END), lambda _m: block,
                     text, flags=re.S)
    else:
        raise SystemExit(f"{readme} has no step markers")
    if new != text:
        readme.write_text(new)
        return True
    return False


# ---------------------------------------------------------------------------
# v_behaviour_new: the quick behaviour audit over the levels a run baked
# ---------------------------------------------------------------------------
#
# Owner decision 2026-10-15: every `run` that bakes new levels drives them in a
# headless page (`audit_behaviour.mjs --quick`, 5-10 min a level) and is not
# done while they fail. The full sweep stays under `gates` and is what earns a
# tier; a --quick run never does (`_behaviour_result` reports it `partial`).
# The set is kept in the state file under `behaviour_new.pending` until a check
# of it passes, so a resumed run, or the catch-up `run` after a scoped re-bake,
# still knows which levels are new.

BEHAVIOUR_NEW_STEP = "v_behaviour_new"
BEHAVIOUR_NEW_PORTS = range(5350, 5360)
BEHAVIOUR_NEW_OUT = "behaviour-new.json"
BEHAVIOUR_NEW_LEVEL_TIMEOUT_S = 1800   # --quick takes 5-10 min a level; a hung page does not

# Behaviour causes that stop a player outright, in a player's words. They are
# listed first in the report; every open blocker or major fails the step.
BEHAVIOUR_PLAY_BREAKING: dict[str, str] = {
    "kit.no-weapons": "spawns with no weapons",
    "kit.weapon-not-raised": "cannot raise the weapon",
    "kit.weapon-no-fire": "cannot fire the weapon",
    "kit.no-first-person-rig": "no hands or weapon in first person",
    "kit.reload-never-completes": "cannot reload",
    "spawn.not-on-ground": "spawns off the ground",
    "veh.immobile": "cannot drive the vehicle",
    "veh.no-steer": "cannot steer the vehicle",
    "veh.gun-no-fire": "the vehicle's gun cannot fire",
    "veh.exit-refused": "cannot leave the vehicle",
    "veh.nan-state": "the vehicle's physics turns NaN",
    "veh.selector-dead": "a held W/S selector does nothing",
    "ship.immobile": "the ship cannot move",
    "air.no-throttle": "the aircraft has no throttle",
    "flag.law-mismatch": "a flag does not capture by the level's rule",
    "bots.none-spawned": "no bots spawn",
    "harness.phase-aborted": "the audit could not finish a phase (not a pass)",
}


def _dedupe(names: Iterable[str]) -> list[str]:
    """Names in first-seen order, case-insensitively unique."""
    seen: set[str] = set()
    out = []
    for n in names:
        if n and n.lower() not in seen:
            seen.add(n.lower())
            out.append(n)
    return out


def new_level_set(requested: Iterable[str], baked_before: Iterable[str], *,
                  bakes: bool, force: bool) -> list[str]:
    """The levels a run's `levels` step bakes for the first time: the requested
    names that `maps.json` did not list before the run (a directory is the
    lower-case name). A `--force-steps` re-bake counts every requested level as
    new. A run whose `levels` step does not run bakes nothing."""
    if not bakes:
        return []
    baked = {b.lower() for b in baked_before}
    return [n for n in _dedupe(requested) if force or n.lower() not in baked]


def behaviour_new_plan(args, ctx: Context, state: State, steps: list[Step]) -> list[str]:
    """Before the steps run: which levels `v_behaviour_new` checks. The levels
    this run bakes for the first time, plus any a previous run recorded and no
    check has passed yet. `--only-steps v_behaviour_new --levels L` checks L as
    new without baking it. Recorded in the state file (not on --dry-run)."""
    names = {s.name for s in steps}
    explicit = bool(getattr(args, "levels", None) or getattr(args, "pick", None)
                    or getattr(args, "all_own_levels", False))
    dry = bool(getattr(args, "dry_run", False))
    ctx.behaviour_new = not (getattr(args, "no_behaviour_new", False) or dry)
    ctx.behaviour_shards = max(1, int(getattr(args, "behaviour_shards", 1) or 1))
    baked_dirs, _ = baked_levels(ctx)
    fresh = new_level_set(ctx.level_names, baked_dirs, force=ctx.force,
                          bakes="levels" in names and (explicit or ctx.force))
    if explicit and "levels" not in names and BEHAVIOUR_NEW_STEP in (getattr(args, "only_steps", None) or []):
        fresh = _dedupe(ctx.level_names)
    with state.lock:
        record = dict(state.data.get("behaviour_new") or {})
        pending = _dedupe([*record.get("pending", []), *fresh])
        ctx.new_levels = pending
        if pending:
            # the set to check is not the one a `done` record passed: run again
            state.data["steps"].setdefault(BEHAVIOUR_NEW_STEP, {})["status"] = "pending"
        if not dry and (pending or record):
            state.data["behaviour_new"] = {**record, "pending": pending, "updated": now()}
            state.save()
    if pending and BEHAVIOUR_NEW_STEP in names:
        how = "" if ctx.behaviour_new else (" (deferred: --no-behaviour-new)" if not dry else " (on the real run)")
        print(f"{BEHAVIOUR_NEW_STEP}: quick behaviour check of {len(pending)} new level"
              f"{'s' if len(pending) != 1 else ''}{how}: {', '.join(pending)}", file=sys.stderr)
    return pending


def free_viewer_port(ports: Iterable[int] = BEHAVIOUR_NEW_PORTS) -> int:
    """The first port in `ports` nothing listens on and this process can bind."""
    import socket
    for port in ports:
        if port == OWNER_PORT:
            continue
        with socket.socket() as s:
            s.settimeout(0.2)
            if s.connect_ex(("127.0.0.1", port)) == 0:
                continue
        with socket.socket() as s:
            try:
                s.bind(("", port))
            except OSError:
                continue
        return port
    raise RuntimeError(f"no free viewer port in {ports}")


def _maps_rows(ctx: Context) -> list[dict]:
    try:
        rows = json.loads((ctx.paths["maps"] / "maps.json").read_text())
    except (OSError, ValueError):
        return []
    return [r for r in rows if isinstance(r, dict)]


def resolve_new_levels(wanted: list[str], rows: list[dict]) -> tuple[list[str], list[str]]:
    """(maps.json names to audit, wanted names maps.json does not list). A
    wanted name matches a row's `name` or its directory, case-insensitively."""
    index: dict[str, str] = {}
    for r in rows:
        name = str(r.get("name") or "")
        d = (r.get("report") or r.get("glb") or "").split("/")[0]
        for key in (name, d):
            if key:
                index.setdefault(key.lower(), name or d)
    found, absent = [], []
    for w in wanted:
        hit = index.get(w.lower())
        (found if hit else absent).append(hit or w)
    return _dedupe(found), absent


def behaviour_new_verdict(gate: GateResult, wanted: list[str]) -> dict:
    """Pass or fail for the quick check, with its rows ranked like v_static's:
    play-breaking causes first, then the other open blockers, then the majors.
    Fails on any open blocker or major (accepted ones are those the audit
    matched in `audit_behaviour_accepted.json`, or explained by the static
    audit), on a run that could not be staged (exit 2, no JSON, a timeout), and
    on a wanted level the run never reported."""
    out: dict = {"status": gate.status, "detail": gate.detail, "command": gate.command,
                 "seconds": round(gate.seconds, 1), "levels": list(wanted), "rows": []}
    if gate.status in ("failed-to-run", "not-installed"):
        out.update(ok=False, verdict="failed-to-run")
        return out
    covered = {str(x).lower() for x in (gate.levels_covered or [])}
    missing = [w for w in wanted if w.lower() not in covered]
    open_ = [f for f in gate.findings if f.open_bad]
    by_cause: dict[str, list[Finding]] = collections.defaultdict(list)
    for f in open_:
        by_cause[f.cause_key].append(f)

    def rank(kv):
        cause, fs = kv
        worst = 0 if any(f.severity == "blocker" for f in fs) else 1
        return (0 if cause in BEHAVIOUR_PLAY_BREAKING else 1, worst, -len(fs), cause)
    for cause, fs in sorted(by_cause.items(), key=rank):
        breaking = cause in BEHAVIOUR_PLAY_BREAKING
        out["rows"].append({
            "what": (f"play-breaking: {BEHAVIOUR_PLAY_BREAKING[cause]}" if breaking
                     else "open " + ("blocker" if any(f.severity == "blocker" for f in fs) else "major")),
            "cause": cause, "count": len(fs), "play_breaking": breaking,
            "levels": sorted({f.level for f in fs if f.level}),
            "examples": [f"{f.level}: {f.item} {f.evidence[:120]}".strip() for f in fs[:3]]})
    sev = collections.Counter("accepted" if f.accepted else f.severity for f in gate.findings)
    out["counts"] = {k: sev.get(k, 0) for k in SEVERITIES}
    out["not_covered"] = missing
    ok = not open_ and not missing
    out.update(ok=ok, verdict="pass" if ok else ("not-covered" if not open_ else "fail"))
    return out


def behaviour_new_lines(summary: dict) -> list[str]:
    """The summary as report lines: the verdict, then each row."""
    v = summary.get("verdict") or summary.get("status")
    lines = [f"{BEHAVIOUR_NEW_STEP}: {v}" + (f" ({summary['detail']})" if summary.get("detail") else "")
             + (f", {len(summary.get('levels', []))} level(s) in {summary['seconds']:.0f}s"
                if summary.get("seconds") else "")]
    for r in summary.get("rows", []):
        lines.append(f"    {r['what']} [{r['cause']}] x{r['count']} on {len(r['levels'])} level(s)")
        lines.extend(f"        {e}" for e in r["examples"])
    if summary.get("not_covered"):
        lines.append("    not reported by the audit: " + ", ".join(summary["not_covered"]))
    if summary.get("dropped"):
        lines.append("    not in maps.json, dropped: " + ", ".join(summary["dropped"]))
    if summary.get("counts"):
        c = summary["counts"]
        lines.append("    findings: " + ", ".join(f"{k} {c[k]}" for k in SEVERITIES))
    return lines


def run_behaviour_new(ctx: Context) -> None:
    """The `v_behaviour_new` hook: start a viewer server on a free port in
    5350-5359, run `audit_behaviour.mjs --quick` over the new levels under the
    Chromium lock, stop the server, and raise (failing the step) unless the
    verdict passes. The summary lands beside the JSON for `behaviour_new_finish`."""
    work = OUT_ROOT / ctx.cfg.id / "gates"
    work.mkdir(parents=True, exist_ok=True)
    summary_path = work / "behaviour-new.summary.json"
    summary_path.unlink(missing_ok=True)

    def finish(summary: dict) -> None:
        summary_path.write_text(json.dumps(summary, indent=1))
        if not summary["ok"]:
            first = next(iter(summary.get("rows", [])), None)
            raise RuntimeError(
                f"quick behaviour {summary.get('verdict')}: "
                + (f"{first['what']} [{first['cause']}] x{first['count']}" if first
                   else summary.get("detail") or ", ".join(summary.get("not_covered", [])))
                + f"; see {_rel(summary_path)}")

    if not ctx.new_levels:
        return finish({"status": "nothing-new", "verdict": "nothing new to check", "ok": True,
                       "levels": []})
    if not ctx.behaviour_new:
        return finish({"status": "skipped", "verdict": "skipped (--no-behaviour-new)", "ok": True,
                       "levels": ctx.new_levels})
    names, dropped = resolve_new_levels(ctx.new_levels, _maps_rows(ctx))
    if not names:
        return finish({"status": "failed-to-run", "verdict": "failed-to-run", "ok": False,
                       "detail": "none of the new levels is in maps.json", "levels": [],
                       "dropped": dropped})
    qctx = copy.copy(ctx)
    qctx.behaviour_args, qctx.reuse, qctx.rerun_behaviour = ["--quick"], False, []
    # The static sound audit the behaviour audit cross-references: a hull whose
    # engine or gun script no archive holds is silent in retail too
    # (`audit_behaviour.mjs` `staticExplains`). v_static writes it; a run of
    # this step alone (`--only-steps v_behaviour_new`) makes it here.
    sound = OUT_ROOT / ctx.cfg.id / "static" / "sound.json"
    if not sound.is_file():
        run_static_audits(ctx, sound.parent, audits=("sound",))
    if sound.is_file():
        qctx.behaviour_args = ["--quick", "--static", str(sound)]
    if ctx.behaviour_shards > 1 and len(names) > 1:
        gate, port = sharded_behaviour(qctx, work, names, ctx.behaviour_shards)
    else:
        port = free_viewer_port()
        with ViewerServer(port, ctx.cfg.id) as srv:
            if srv.proc is None or srv.proc.poll() is not None:
                raise RuntimeError(f"serve_viewer.py exited on port {port}")
            gate = gate_behaviour(qctx, work, srv.url, levels=names, out_name=BEHAVIOUR_NEW_OUT,
                                  timeout=BEHAVIOUR_NEW_LEVEL_TIMEOUT_S * len(names),
                                  log=work / "behaviour-new.log")
    summary = behaviour_new_verdict(gate, names)
    summary.update(port=port, dropped=dropped, json=_rel(work / BEHAVIOUR_NEW_OUT))
    finish(summary)


GPU_BUSY_FLAG = portable.gpu_busy_flag_path()   # POSIX: /tmp/bfstats-gpu-busy


def wait_gpu_free(label: str = "") -> None:
    """Hold while another session films on the GPU (it creates the flag file
    for the length of a recording and removes it after)."""
    while GPU_BUSY_FLAG.exists():
        print(f"{label}waiting, {GPU_BUSY_FLAG} exists", file=sys.stderr, flush=True)
        time.sleep(30)


def sharded_behaviour(ctx: Context, work: Path, names: list[str], shards: int):
    """`v_behaviour_new` over `shards` headless pages at once: one viewer server
    per page on the step's own ports, a queue of one level per job, each job its
    own `audit_behaviour.mjs --levels <one>` writing a part JSON, merged into
    `behaviour-new.json` as `merge_behaviour` merges a re-run. Not under the
    Chromium lock (that is the serial sweep's); a job waits while the GPU flag
    exists instead. Returns the gate and the first port."""
    import contextlib
    parts = work / "behaviour-new.parts"
    shutil.rmtree(parts, ignore_errors=True)
    parts.mkdir(parents=True)
    log_path = work / "behaviour-new.log"
    log_path.write_text("")
    queue = list(names)
    lock = threading.Lock()
    done: dict[str, tuple[int, Path, float]] = {}

    def worker(srv: "ViewerServer", slot: int) -> None:
        while True:
            with lock:
                if not queue:
                    return
                level = queue.pop(0)
            wait_gpu_free(f"behaviour shard {slot}: ")
            out = parts / (re.sub(r"[^A-Za-z0-9_.-]", "_", level) + ".json")
            argv = ["node", "audit_behaviour.mjs", "--mod", ctx.cfg.id, "--levels", level,
                    "--url", srv.url, "--json", str(out), *ctx.behaviour_args]
            t = time.time()
            try:
                p, secs = _run_capture(argv, timeout=BEHAVIOUR_NEW_LEVEL_TIMEOUT_S)
                rc, text = p.returncode, (p.stdout or "") + (p.stderr or "")
            except subprocess.TimeoutExpired:
                rc, text, secs = 124, "timed out\n", time.time() - t
            with lock:
                done[level] = (rc, out, secs)
                with log_path.open("a") as fh:
                    fh.write(f"=== [shard {slot}] {' '.join(argv)}\n{text}=== rc={rc} {secs:.0f}s\n")
            print(f"behaviour shard {slot}: {level} rc={rc} {secs:.0f}s", file=sys.stderr, flush=True)

    first_port = None
    with contextlib.ExitStack() as stack:
        servers = []
        for _ in range(min(shards, len(names))):
            port = free_viewer_port()
            srv = stack.enter_context(ViewerServer(port, ctx.cfg.id))
            if srv.proc is None or srv.proc.poll() is not None:
                raise RuntimeError(f"serve_viewer.py exited on port {port}")
            first_port = first_port or port
            servers.append(srv)
        threads = [threading.Thread(target=worker, args=(srv, i), daemon=True)
                   for i, srv in enumerate(servers)]
        for th in threads:
            th.start()
        for th in threads:
            th.join()

    merged: dict = {"levels": [], "findings": [], "tested": []}
    rcs, secs_total = [], 0.0
    for level in names:
        rc, out, secs = done.get(level, (2, parts / "missing", 0.0))
        rcs.append(rc)
        secs_total += secs
        if out.is_file():
            part = json.loads(out.read_text())
            for key, value in part.items():
                if key not in merged:
                    merged[key] = value
            merged = merge_behaviour(merged, part, [level])
    out = work / BEHAVIOUR_NEW_OUT
    out.write_text(json.dumps(merged, indent=1))
    argv = ["node", "audit_behaviour.mjs", "--mod", ctx.cfg.id, "--levels", ",".join(names),
            f"(sharded x{len(servers) if names else 0})", *ctx.behaviour_args]
    rc = 2 if all(r == 2 for r in rcs) else max([r for r in rcs if r != 2] or [0])
    rc = 1 if rc not in (0, 2) else rc
    gate = _behaviour_result(ctx, out, subprocess.CompletedProcess(argv, rc), argv, secs_total)
    return gate, first_port


def behaviour_new_finish(ctx: Context, state: State, results: list[dict], *, dry_run: bool) -> None:
    """After the steps: the levels a check passed leave the pending set (all
    it covered on a pass; on a failure, those with no open finding and not
    left uncovered), a skipped or unstaged check keeps it, and its rows join
    the run's report."""
    row = next((r for r in results if r["step"] == BEHAVIOUR_NEW_STEP), None)
    if row is None or dry_run or row["status"] == "skipped-done":
        return
    summary_path = OUT_ROOT / ctx.cfg.id / "gates" / "behaviour-new.summary.json"
    try:
        summary = json.loads(summary_path.read_text())
    except (OSError, ValueError):
        return
    for line in behaviour_new_lines(summary):
        print(line)
    if summary.get("status") in ("skipped", "failed-to-run", "not-installed"):
        return
    # A failed check still passed the levels with no open finding that it
    # covered: they leave the set, and the next check is the failing ones
    # only (with --behaviour-shards a 130-level check is two hours).
    failing = {lv.lower() for row in summary.get("rows", []) for lv in row.get("levels", [])}
    failing |= {x.lower() for x in summary.get("not_covered", [])}
    if summary.get("ok") or summary.get("levels"):
        state_rows = _maps_rows(ctx)
        checked = {x.lower() for x in summary.get("levels", []) if x.lower() not in failing}
        dropped = {x.lower() for x in summary.get("dropped", [])}

        def cleared(n: str) -> bool:
            hit, _ = resolve_new_levels([n], state_rows)
            return n.lower() in dropped or bool(hit and hit[0].lower() in checked)
        with state.lock:
            record = dict(state.data.get("behaviour_new") or {})
            left = [n for n in record.get("pending", []) if not cleared(n)]
            passed = [n for n in summary.get("levels", []) if n.lower() not in failing]
            if passed:
                record["checked"] = {**record.get("checked", {}),
                                     **{n: now() for n in passed}}
            record.update(pending=left, updated=now())
            state.data["behaviour_new"] = record
            state.save()


# ---------------------------------------------------------------------------
# v_harness: the viewer's fast node harnesses
# ---------------------------------------------------------------------------

# `tests/test_*.py` modules that drive viewer code in node, chosen 2026-10-15
# from the 215 that shell out to node by measured time: each under 10 s, about
# 25 s for the set in one process. Left out: test_nav_baked (146 s) and
# test_sim_vehicles (96 s), and test_mod_pipeline (it tests this file).
HARNESS_TESTS: tuple[str, ...] = (
    # flight
    "test_flight", "test_rocket_flight", "test_seaplane_water",
    # collision and ground
    "test_collision", "test_ground_handling", "test_ground",
    # control points
    "test_control_point_law", "test_capture_only_flags", "test_capture_flag_icon",
    # audio
    "test_engine_audio", "test_vehicle_audio", "test_vehicle_part_sounds", "test_environment_sound",
    "test_effect_audio", "test_area_sound", "test_gunfire_layers", "test_flyby_cracks",
    "test_reload_sound",
    # hand fire
    "test_hand_fire", "test_hand_alt_fire", "test_hand_aim", "test_hand_heat",
    "test_hand_fire_patch_clock", "test_fire_shake", "test_world_fire", "test_friendly_fire",
    "test_fire_approach",
    # seats and held axes
    "test_seats", "test_seat_ik", "test_seat_view", "test_seat_dots", "test_seated_level_switch",
    "test_room_seat_spawn", "test_held_axis",
)
HARNESS_TIMEOUT_S = 300
_RAN = re.compile(r"^Ran (\d+) tests? in ([\d.]+)s", re.M)
_FAILED_TEST = re.compile(r"^(FAIL|ERROR): (\S+) \(([^)]+)\)", re.M)
_SKIPPED = re.compile(r"^(?:OK|FAILED) \(.*?skipped=(\d+)", re.M)


def parse_unittest_output(text: str, rc: int) -> dict:
    """What `python3 -m unittest` printed: tests run, skipped, the failing ids."""
    ran = _RAN.findall(text)
    skipped = _SKIPPED.findall(text)
    failed = [f"{kind} {cls}.{name}" if not cls.endswith(name) else f"{kind} {cls}"
              for kind, name, cls in _FAILED_TEST.findall(text)]
    tests = int(ran[-1][0]) if ran else 0
    return {"tests": tests, "skipped": int(skipped[-1]) if skipped else 0, "failed": failed,
            "ok": rc == 0 and tests > 0 and not failed}


def check_node_harnesses(ctx: Context, tests: Iterable[str] = HARNESS_TESTS) -> list[dict]:
    """v_harness: run HARNESS_TESTS in one unittest process. Fails on a failing
    or erroring test, on node missing (each would skip), or on a timeout. Off
    where v_static is off (--no-static, --dry-run, a Context built by hand)."""
    if not ctx.static_audits:
        return [{"what": "node harnesses", "ok": True,
                 "detail": "not run (--no-static, --dry-run or a Context built by hand)"}]
    if not shutil.which("node"):
        return [{"what": "node harnesses", "ok": False, "detail": "node is not on PATH"}]
    tests = [t for t in tests if (HERE / "tests" / f"{t}.py").is_file()]
    t0 = time.time()
    try:
        p = subprocess.run([sys.executable, "-m", "unittest", *(f"tests.{t}" for t in tests)],
                           cwd=HERE, capture_output=True, text=True, timeout=HARNESS_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        return [{"what": "node harnesses", "ok": False, "detail": f"timed out after {HARNESS_TIMEOUT_S}s"}]
    res = parse_unittest_output(p.stderr + p.stdout, p.returncode)
    return [{"what": f"node harnesses ({len(tests)} modules)", "ok": res["ok"], "tests": res["tests"],
             "skipped": res["skipped"], "failed": res["failed"][:10], "rc": p.returncode,
             "seconds": round(time.time() - t0, 1)}]


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def make_context(args) -> Context:
    cfg = resolve_mod(args.mod)
    ctx = Context(cfg=cfg, jobs=args.jobs, port=args.port, min_free_gb=args.min_free_gb)
    if args.port == OWNER_PORT:
        raise SystemExit("port 5273 is the owner's: pick another with --port")
    ctx.reuse = bool(getattr(args, "reuse", False))
    ctx.static_audits = not (getattr(args, "no_static", False) or getattr(args, "dry_run", False))
    ctx.rerun_behaviour = list(getattr(args, "rerun_behaviour", None) or [])
    if getattr(args, "behaviour_quick", False):
        ctx.behaviour_args = ["--quick"]
    if getattr(args, "game_dir", None):
        set_game_dir(ctx, args.game_dir)
    if args.levels:
        ctx.level_names = list(args.levels)
    elif getattr(args, "pick", None):
        baked_dirs, _ = baked_levels(ctx)
        pick = pick_levels(own_level_archives(ctx), set(baked_dirs), args.pick,
                           prefer_sp=not getattr(args, "pick_random", False),
                           seed=getattr(args, "seed", None))
        if not pick["chosen"]:
            raise SystemExit("--pick: every own level of the mod is already baked")
        ctx.level_names = pick["chosen"]
        ctx.pick = pick
        print(f"picked {len(pick['chosen'])} of {pick['candidates']} unbaked levels: "
              f"{len(pick['singleplayer'])} with single-player data, {len(pick['random'])} at random"
              + (f" (seed {pick['seed']})" if pick["seed"] is not None else ""), file=sys.stderr)
        for name in pick["chosen"]:
            print(f"  {name}" + ("  (single-player)" if name in pick["singleplayer"] else ""),
                  file=sys.stderr)
    elif getattr(args, "all_own_levels", False):
        ctx.level_names = own_levels(ctx)
    else:
        ctx.levels, ctx.level_names = baked_levels(ctx)
    if not ctx.levels:
        ctx.levels = [n.lower() for n in ctx.level_names]
    # Named levels scope v_static to them; a run sets `static_since` too.
    if (args.levels or getattr(args, "pick", None)) and not getattr(args, "static_full", False):
        ctx.static_levels = list(ctx.level_names or ctx.levels)
    return ctx


def run_since(state: "State", levels: list[str], started: float) -> float:
    """When this run's model files began: its own start, or, when the state's
    `last_run` is the same level set and was never verified (a resumed run),
    that run's start, so what the first attempt wrote is still in scope."""
    last = state.data.get("last_run") or {}
    same = sorted(x.lower() for x in last.get("levels") or []) == sorted(x.lower() for x in levels)
    if same and not last.get("verified") and isinstance(last.get("epoch"), (int, float)):
        return float(last["epoch"])
    return started


def run_gates(ctx: Context, work: Path, wanted: Iterable[str], *, need_server: bool) -> dict[str, GateResult]:
    gates: dict[str, GateResult] = {}
    wanted = list(wanted)
    work.mkdir(parents=True, exist_ok=True)
    if "static" in wanted:
        gates["static"] = gate_static(ctx, work)
    if "completeness" in wanted:
        gates["completeness"] = gate_completeness(ctx, work)
    if "rules" in wanted:
        gates["rules"] = gate_rules(ctx, work)
    if "corpus" in wanted:
        gates["corpus"] = gate_corpus(ctx, work)
    browser = [g for g in ("render", "behaviour") if g in wanted]
    if browser:
        with ViewerServer(ctx.port, ctx.cfg.id) as srv:
            if "render" in browser:
                gates["render"] = gate_render(ctx, work, srv.url)
            if "behaviour" in browser:
                gates["behaviour"] = gate_behaviour(ctx, work, srv.url)
    return gates


def emit_scorecard(sc: dict, md_dir: Path | None, json_dir: Path) -> None:
    """JSON stays beside the run's state (untracked); the markdown, which is
    small, goes where the caller asks (the feature folder's scorecards/)."""
    md = scorecard_markdown(sc)
    json_dir.mkdir(parents=True, exist_ok=True)
    (json_dir / f"{sc['mod']}.scorecard.json").write_text(json.dumps(sc, indent=2))
    if md_dir:
        md_dir.mkdir(parents=True, exist_ok=True)
        (md_dir / f"{sc['mod']}.md").write_text(md)
    print(md)


def cmd_steps(args) -> int:
    cfg = resolve_mod(args.mod) if args.mod else MODS["fh"]
    ctx = Context(cfg=cfg, jobs=args.jobs, port=args.port, levels=["<level>", "..."])
    if args.game_dir:
        set_game_dir(ctx, args.game_dir)
    for i, s in enumerate(select_steps(None, None, cfg), 1):
        print(f"{i:2d}. {s.name:15s} {s.title}")
        for argv in build_argv(s, ctx):
            print("      " + " ".join(argv))
        for p, m in s.outputs:
            print(f"      -> {p} >= {m}")
    return 0


def cmd_pick(args) -> int:
    cfg = resolve_mod(args.mod)
    ctx = Context(cfg=cfg)
    if args.game_dir:
        set_game_dir(ctx, args.game_dir)
    baked_dirs, _ = baked_levels(ctx)
    pick = pick_levels(own_level_archives(ctx), set(baked_dirs), args.pick,
                       prefer_sp=not args.pick_random, seed=args.seed)
    print(json.dumps(pick, indent=1))
    return 0


def cmd_reextract(args) -> int:
    """Re-extract named templates into the tree through reextract_models_subset,
    then optimise what it wrote (shared textures, fresh `.glb.gz`). The tree's
    models.json keeps every other row and every thumb key."""
    cfg = resolve_mod(args.mod)
    ctx = Context(cfg=cfg, jobs=args.jobs)
    if args.game_dir:
        set_game_dir(ctx, args.game_dir)
    names = list(args.templates or [])
    if args.templates_file:
        names += [ln.strip() for ln in Path(args.templates_file).read_text().splitlines()
                  if ln.strip() and not ln.startswith("#")]
    if not names:
        raise SystemExit("reextract: name templates, or give --templates-file")
    res = reextract_models_subset(ctx, names, dry_run=args.dry_run)
    print(" ".join(res["argv"]))
    if args.dry_run:
        return 0
    glbs = [str(ctx.paths["models"] / n) for n in res["written"] if n.endswith(".glb")]
    print(f"reextract: {len(res['written'])} files written, {res['merged']} manifest rows merged, "
          f"{len(glbs)} glbs to optimise")
    if glbs:
        subprocess.run([portable.python_cmd(), "optimise_mesh.py", *glbs, "-j", str(ctx.jobs)],
                       cwd=HERE, check=True)
    state = State(Path(args.state_file) if args.state_file else _work_dir(ctx) / "state.json")
    with state.lock:
        state.data.setdefault("reextracts", []).append(
            {"at": now(), "templates": names, "written": len(res["written"]),
             "merged": res["merged"]})
        state.save()
    return 0


def cmd_prose(args) -> int:
    if args.write_readme:
        readme = REPO_ROOT / "features" / "mod-extraction-pipeline" / "README.md"
        changed = write_readme_steps(readme)
        print(f"{readme}: {'updated' if changed else 'already current'}")
    else:
        print(steps_markdown())
    return 0


def _work_dir(ctx: Context) -> Path:
    return OUT_ROOT / ctx.cfg.id


def cmd_run(args) -> int:
    ctx = make_context(args)
    ctx.force = bool(args.force_steps)
    if getattr(args, "refresh", False):
        if not args.levels:
            raise SystemExit("--refresh needs --levels: the levels whose archives changed")
        ctx.refresh = list(ctx.levels)
    if not ctx.levels and not args.only_steps:
        raise SystemExit("no baked levels found: give --levels L1 L2 or --all-own-levels")
    work = _work_dir(ctx)
    OUT_ROOT.mkdir(parents=True, exist_ok=True)
    state = State(Path(args.state_file) if args.state_file else work / "state.json")
    if ctx.pick and not args.dry_run:
        state.data.setdefault("picks", []).append({**ctx.pick, "at": now()})
        state.save()
    # a big mod must not run --level-all into a full disk
    if ctx.cfg.level_all:
        est = estimate_level_all_gb(ctx)
        if est and free_gb() - est < ctx.min_free_gb:
            ctx.level_all_ok = False
            print(f"skipping --level-all: estimated {est:.0f} GB raw, "
                  f"{free_gb():.0f} GB free, guard {ctx.min_free_gb:.0f} GB", file=sys.stderr)
    steps = select_steps(args.only_steps, args.from_step, ctx.cfg)
    behaviour_new_plan(args, ctx, state, steps)
    if ctx.static_levels:
        ctx.static_since = run_since(state, ctx.static_levels, time.time())
        if not args.dry_run:
            state.data["last_run"] = {"levels": list(ctx.static_levels), "epoch": ctx.static_since,
                                      "started": _dt.datetime.fromtimestamp(ctx.static_since)
                                      .isoformat(timespec="seconds"), "verified": False}
            state.save()
    results = run_steps(steps, ctx, state, dry_run=args.dry_run, force=args.force_steps,
                        log_dir=work / "logs")
    for r in results:
        print(f"[{r['status']}] {r['step']}" + (f"  ({r['reason']})" if r.get("reason") and not args.dry_run else ""))
        if args.dry_run or r["status"].startswith("failed"):
            for a in r["argv"]:
                print("    " + a)
            for m in r["needs_missing"]:
                print(f"    needs missing: {m}")
            for o in r["outputs"]:
                if not o["ok"]:
                    print(f"    output short: {o['pattern']} {o['found']} < {o['minimum']}")
            if r.get("error"):
                print(f"    error: {r['error']}")
    behaviour_new_finish(ctx, state, results, dry_run=args.dry_run)
    if any(r["status"].startswith("failed") for r in results) and not args.dry_run:
        print("stopped at the first failed step; fix it and re-run (done steps are skipped)")
        return 2
    if getattr(args, "no_verify", False):
        print("verification not run (--no-verify)")
        return 0
    rc = _gate_phase(args, ctx, work, state, record=not args.dry_run)
    if rc == 0 and ctx.static_levels and not args.dry_run and state.data.get("last_run"):
        state.data["last_run"]["verified"] = True
        state.save()
    return rc


def cmd_adopt(args) -> int:
    """Record the steps a tree already holds as done: a tree that came from the volume.

    A checkout that never ran a mod's pipeline (this Mac's FHSW tree, which
    `hydrate_tree.py` filled from the assets volume) holds the product of full
    runs made elsewhere with no state record of them. Without one every step
    plans a full pass (`no state record`): `viewmodels` rebuilds the mod's every
    rig, `poses_kit` every pose, and a `models` record left `running` by a
    killed run starts the hour-long extraction again. Adopting records each
    extract step whose outputs are all present as `done` under the command and
    input sets this checkout would run now (the baked set of `maps.json`), so
    the next level addition re-runs only what the new levels move, through each
    extractor's `--delta`. A step with an output short is left as it is and
    named. Verification steps and hooks are never recorded. Use `-j` as the run
    will: the command hash carries it."""
    args.levels = None
    args.pick = None
    args.all_own_levels = False
    ctx = make_context(args)
    state = State(Path(args.state_file) if args.state_file else _work_dir(ctx) / "state.json")
    steps = select_steps(args.only_steps, None, ctx.cfg)
    adopted, short = [], []
    for s in steps:
        if s.kind != "extract" or not s.cmds:
            continue
        outs = check_outputs(s, ctx)
        if not all(o["ok"] for o in outs):
            short.append((s.name, [o for o in outs if not o["ok"]]))
            continue
        h = recipe_hash(s, ctx)
        fp = input_fingerprint(s, ctx)
        prior = state.get(s.name)
        if (prior.get("status") == "done" and same_recipe(prior.get("hash"), s, ctx, h)
                and prior.get("inputs", "") == fp):
            continue
        adopted.append(s.name)
        if not args.dry_run:
            state.set(s.name, status="done", hash=h, inputs=fp, rc=0, finished=now(),
                      adopted=f"{now()}: outputs present (a tree brought from the volume); "
                              f"was {prior.get('status') or 'unrecorded'}")
    print(f"{'would adopt' if args.dry_run else 'adopted'} {len(adopted)} step(s): {' '.join(adopted) or '-'}")
    for name, outs in short:
        for o in outs:
            print(f"  not adopted, {name}: {o['pattern']} {o['found']} < {o['minimum']}")
    return 0


def cmd_verify(args) -> int:
    if getattr(args, "last_run", False) and args.levels:
        raise SystemExit("verify: --last-run or --levels, not both")
    work_state = (Path(args.state_file) if getattr(args, "state_file", None)
                  else _work_dir(resolve_mod_ctx(args)) / "state.json")
    state = State(work_state)
    if getattr(args, "last_run", False):
        last = state.data.get("last_run") or {}
        if not last.get("levels"):
            raise SystemExit(f"verify --last-run: {work_state} records no run with named levels")
        args.levels = list(last["levels"])
    ctx = make_context(args)
    if getattr(args, "last_run", False) and ctx.static_levels:
        ctx.static_since = float(state.data["last_run"]["epoch"])
    elif getattr(args, "since", None) is not None and ctx.static_levels:
        ctx.static_since = float(args.since)
    return _gate_phase(args, ctx, _work_dir(ctx), state, record=True)


def resolve_mod_ctx(args) -> Context:
    return Context(cfg=resolve_mod(args.mod))


def _gate_phase(args, ctx, work, state, *, record) -> int:
    verify_rows = run_verify_steps(ctx, state, record=record)
    for r in verify_rows:
        print(f"[{r['status']}] {r['step']}")
        for c in r["checks"]:
            if not c.get("ok"):
                print("    " + json.dumps(c)[:200])
    if getattr(args, "no_gates", False):
        print("gates not run (--no-gates); run `gates --mod M` for the scorecard")
        return 0 if all(r["status"] == "pass" for r in verify_rows) else 1
    wanted = [g for g in (args.gates or GATE_ORDER) if g in GATE_ORDER]
    gates = run_gates(ctx, work / "gates", wanted, need_server=True)
    human = {d: HUMAN_CHECKS.get(d.lower(), []) + list(HUMAN_CHECKS_ALL) for d in ctx.levels}
    sc = build_scorecard(ctx, gates, human, verify_rows)
    emit_scorecard(sc, Path(args.scorecard_dir) if args.scorecard_dir else None, work)
    return 0 if sc["tier"] in ("ready", "ready-with-notes") else 1


def cmd_gates(args) -> int:
    ctx = make_context(args)
    return _gate_phase(args, ctx, _work_dir(ctx), State(_work_dir(ctx) / "state.json"), record=False)


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p):
        p.add_argument("--mod", required=True, help="tree id (fh) or install folder (FH)")
        p.add_argument("--levels", nargs="*", help="level directory names (default: the baked set)")
        p.add_argument("--all-own-levels", action="store_true",
                       help="every level the mod's own archives hold (what a new mod bakes)")
        p.add_argument("--pick", type=int, metavar="N",
                       help="the next N of the mod's own levels not yet baked: single-player "
                            "ones first (alphabetical), the rest at random")
        p.add_argument("--pick-random", action="store_true",
                       help="with --pick: no single-player preference, all at random")
        p.add_argument("--seed", type=int, help="with --pick: the random order's seed, to repeat a choice")
        p.add_argument("--jobs", "-j", type=int, default=default_jobs())
        p.add_argument("--port", type=int, default=DEFAULT_PORT,
                       help=f"viewer server port (never {OWNER_PORT}: the owner plays there)")
        p.add_argument("--min-free-gb", type=float, default=DEFAULT_MIN_FREE_GB)
        p.add_argument("--game-dir", help="the Battlefield 1942 install (the folder that holds Mods/): "
                       "passed to every step that takes one and exported as $BF42_GAME_DIR; "
                       "default $BF42_GAME_DIR, else the Wine prefix (a Windows install on Windows)")
        p.add_argument("--reuse", action="store_true",
                       help="merge the gate outputs a previous run left under out/mod-pipeline/<id>/gates "
                            "instead of re-running the audits (rules and corpus always re-run)")
        p.add_argument("--rerun-behaviour", nargs="*", metavar="LEVEL",
                       help="re-run the behaviour sweep for only these level names and merge "
                            "them into the saved behaviour.json (use after a harness failure)")
        p.add_argument("--behaviour-quick", action="store_true",
                       help="pass --quick to audit_behaviour.mjs (a sample, not a sweep)")
        p.add_argument("--scorecard-dir", help="write <mod>.md here (JSON goes to out/mod-pipeline/<id>/)")
        p.add_argument("--gates", nargs="*", choices=GATE_ORDER,
                       help="gates to run (default: all six)")
        p.add_argument("--no-gates", action="store_true",
                       help="stop after the verification steps; no audit, no browser, no scorecard")
        p.add_argument("--state-file")
        p.add_argument("--no-static", action="store_true",
                       help="skip v_static, the fast static audits (a few minutes, no browser), "
                            "and v_harness, the viewer's node harnesses (about 25 s)")
        p.add_argument("--static-full", action="store_true",
                       help="v_static over every baked level and every model file even though "
                            "levels are named (by default a run with --levels or --pick audits "
                            "only its own levels and the model files it wrote)")

    r = sub.add_parser("run", help="extract (resumable) then gate")
    common(r)
    r.add_argument("--only-steps", nargs="*")
    r.add_argument("--from-step")
    r.add_argument("--dry-run", action="store_true",
                   help="plan only: no extractor runs, no tree file is written; gates still run")
    r.add_argument("--force-steps", action="store_true", help="re-run steps already done")
    r.add_argument("--refresh", action="store_true",
                   help="the --levels named changed at source (a modder repacked their archives): re-bake them, "
                        "re-run kits, and update loadouts, kit poses and first-person rigs for them "
                        "incrementally instead of the whole mod")
    r.add_argument("--no-verify", action="store_true",
                   help="stop after the steps: no verification, no gates. For a caller that runs "
                        "several step groups and verifies once after the last (mod_level.py)")
    r.add_argument("--no-behaviour-new", action="store_true",
                   help="skip v_behaviour_new, the quick behaviour audit of the levels this run "
                        "bakes (5-10 min a level, headless Chromium); the levels stay pending "
                        "in the state file for the next run")
    r.add_argument("--behaviour-shards", type=int, default=1,
                   help="v_behaviour_new: run this many headless pages at once, each on its "
                        "own viewer server, one level a job (default 1, the serial sweep under "
                        "the Chromium lock). A job waits while /tmp/bfstats-gpu-busy exists")
    r.set_defaults(fn=cmd_run)

    v = sub.add_parser("verify", help="idempotent verification steps, then the gates; with no "
                       "levels the full maintenance pass over the tree")
    common(v)
    v.add_argument("--last-run", action="store_true",
                   help="check the last `run`'s levels (the state file's `last_run`) and the "
                        "model files it wrote: an incremental run's own verify")
    v.add_argument("--since", type=float, metavar="EPOCH",
                   help="with --levels: v_static reads only model files written since then")
    v.set_defaults(fn=cmd_verify)

    ad = sub.add_parser("adopt", help="record every step whose outputs the tree already holds as done "
                        "(a tree brought from the volume by hydrate_tree.py)")
    common(ad)
    ad.add_argument("--only-steps", nargs="*")
    ad.add_argument("--dry-run", action="store_true")
    ad.set_defaults(fn=cmd_adopt)

    g = sub.add_parser("gates", help="the gates and scorecard only; touches nothing")
    common(g)
    g.set_defaults(fn=cmd_gates)

    pk = sub.add_parser("pick", help="print the next N unbaked levels --pick would choose")
    pk.add_argument("--mod", required=True)
    pk.add_argument("--pick", type=int, default=10, metavar="N")
    pk.add_argument("--pick-random", action="store_true")
    pk.add_argument("--seed", type=int)
    pk.add_argument("--game-dir")
    pk.set_defaults(fn=cmd_pick)

    s = sub.add_parser("steps", help="print the recipe")
    s.add_argument("--mod")
    s.add_argument("--jobs", type=int, default=default_jobs())
    s.add_argument("--port", type=int, default=DEFAULT_PORT)
    s.add_argument("--game-dir", help="show the steps with this install folder passed through")
    s.set_defaults(fn=cmd_steps)

    rx = sub.add_parser("reextract", help="re-extract named model templates into the tree "
                        "(never rewrites models.json wholesale), then optimise them")
    rx.add_argument("--mod", required=True)
    rx.add_argument("templates", nargs="*")
    rx.add_argument("--templates-file", help="one template name a line")
    rx.add_argument("--jobs", "-j", type=int, default=default_jobs())
    rx.add_argument("--game-dir")
    rx.add_argument("--state-file")
    rx.add_argument("--dry-run", action="store_true")
    rx.set_defaults(fn=cmd_reextract)

    pr = sub.add_parser("prose", help="print or write the README step table")
    pr.add_argument("--write-readme", action="store_true")
    pr.set_defaults(fn=cmd_prose)
    return ap


def main(argv=None) -> int:
    portable.ensure_utf8_mode()   # Windows: UTF-8 text mode (no-op elsewhere)
    args = build_parser().parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main())
