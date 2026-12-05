#!/usr/bin/env python3
"""Adversarial audit of an extracted mod tree: find the simple defects a human
would otherwise find by hand-testing.

    python3 audit_mod.py --mod fh                       # every static audit
    python3 audit_mod.py --mod fh --audit textures sound
    python3 audit_mod.py --mod fhsw --audit textures    # read-only on any tree
    python3 audit_mod.py --mod fh --json out.json       # machine-readable too
    python3 audit_mod.py --mod fh --render              # also the rendered smoke

Sub-audits (each prints a table; the exit status is 1 when any finding is not
in `ACCEPTED`):

    textures   every .glb (models, level scenes, effects): untextured drawn
               materials, texture files that are missing / 1x1 / opaque white /
               magenta, degenerate UVs, unresolved lists in .report.json, and
               (with the game install present) a source-level scan of every
               `.rs` for texture lines the reader fails to parse.
    placement  each level's objects, spawners and spawn points against the
               level's own heightmap: floating, buried, at the origin, stacked.
    sound      every vehicle template's Engine and FireArms against what the
               sound table holds, with an independent folder oracle over the
               game's `.con` files; every sample file a layer names.
    models     vehicles without seats, weapons without a fire sound or
               effect, kits without viewmodels, icons and thumbnails missing,
               models.json against the files on disk.
    data       control points and spawn groups against the model catalogue,
               kits named by levels against the kit tables, voices.

    kits       every kit an exported level deals: worn parts with no glb, a
               (soldier, weapon) pair with no first-person rig, by whether the
               chain or only the level declares it (`audit_play.py`).
    vehicles   every vehicle glb against its `.con` tree: a gun- or camera-
               carrying part missing, a held key axis (GUN-2) missing
               (`audit_play.py`).
    words      every word the chain writes on a weapon, round or kit that
               `bf42/con.py` has no branch for, against the verdicts in
               tests/test_weapon_words.py (`audit_play.py`).
    hud        every vehicle HUD picture and map symbol against the HUD
               pack, and every exported TGA sprite, loading picture and mesh
               texture against the engine's row order (`audit_bake.py`).
    poses      the shared gait clips; every dealt (soldier, weapon) pair with
               a rig against the pose index (`audit_bake.py`).
    loadouts   per level and side, loadouts.json against the level's own
               Init.con (soldier, slot kits, a level-declared kit's weapons
               and icon row); every dealt row's icons paired by slot
               (`audit_sides.py`).
    armoury    every dealt hand weapon: a sound entry, a third-person glb with
               a FireArms and round, the round in damage.json, a first-person
               rig, and a thrown round the bots fly (`audit_sides.py`).
    nations    each side's soldier art and nation against menu-levels.json
               and the HUD pack's nation sprites (`audit_sides.py`).
    flagcloth  a control point's baked cloth against the level's
               alternativePath texture (`audit_sides.py`).
    levels     LOD rungs the client never builds (lightmapped parts, the
               under-100-vertex rule); the templates a mode script reopens
               and the statics it places, against the baked scene; the
               reflection cube; spawn groups an object script binds
               (`audit_bake.py`).

    animation  every first-person rig played offline, clip by clip: a weapon
               turning in both hands, leaving them, jumping as a clip starts,
               a bolt cycle that moves the rifle, clips that move nothing
               (`audit_viewmodel_motion.py`).

`ACCEPTED` lists the causes that are true of the retail install itself (a
texture the game never shipped): they are still printed, under "accepted", so
a regression in their count is visible, but they do not fail the run.

The tool reads the published tree only (`viewer/models/mods/<id>`,
`viewer/maps/mods/<id>`; vanilla is `viewer/models` and `viewer/maps`) and,
when `~/.wine/.../Battlefield 1942` is present, the game archives, for the
questions a glb cannot answer by itself ("did the source declare a texture?").
Nothing is written; no browser is started without `--render`.
"""

from __future__ import annotations

import argparse
import array
import collections
import json
import math
import os
import re
import struct
import sys
from dataclasses import dataclass, field
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from bf42 import remote_scene  # noqa: E402
from shared_parts import read_packed  # noqa: E402  (stdlib only)

from bf42.level import (  # noqa: F401
    _SCRIPT_DEPTH,
    _host_lines,
    _INCLUDE_LINE,
    _resolve_run,
    find_gameplay_mode,
    game_type_script,
    LevelFiles,
    load_level_files,
)

VIEWER = HERE / "viewer"
AUDITS = ("textures", "placement", "sound", "models", "data", "completeness",
          "animation", "kits", "vehicles", "words", "hud", "poses", "levels",
          "loadouts", "armoury", "nations", "flagcloth")

# Causes that are a property of the retail install, not of the extraction.
# `cause id -> why it is accepted`. Keep this list short and explained: a cause
# lands here only after the archives were searched for the missing thing.
# Source textures that are one flat colour on purpose, by name fragment: the
# engine's own placeholder, the black darkness plane that fades out up close,
# the white mask an effect tints.
AUTHORED_UNIFORM = ("notexture", "black_o", "black_l", "_white_", "white_i")

ACCEPTED: dict[str, str] = {
    "viewmodel-never-animated":
        "the mod declares the weapon and no animation state of the chain or "
        "of the level that hands it out names it, so the rig has no clip and "
        "no arms and the game has none to show (bryansk-1942's "
        "SpawnradioDeploy; extract_viewmodel.py unanimated.json)",
    "untextured-texture-absent-from-install":
        "a drawn material whose texture is in no archive of the install "
        "(sherW2_f, ahelm2_r, the Ju 88's *_MESH set): retail draws it "
        "untextured too",
    "untextured-generic-material-name":
        "the shader is called `Material #N`, a name hundreds of `.rs` files "
        "share, so the glb cannot say which texture it wanted (here the "
        "Ju 88 cockpit, whose body textures are absent from the install)",
    "level-sound-wav-in-other-dir":
        "the script loads `Sound/@RTD/x.wav` and the file ships only as "
        "`Sound/<rate>/Ambience/x.wav`; the engine does not search folders, "
        "so Gold Beach's 14 linnut_metsa emitters are silent in retail too",
    "level-places-undefined-template":
        "the level script `Object.create`s a name no ObjectTemplate.create "
        "defines; the engine places nothing too (Omaha's `beachsound`)",
    "level-template-logic-not-baked":
        "a ControlPoint/SpawnPoint/ObjectSpawner template of a mode layer the "
        "viewer does not play (SinglePlayer)",
    "level-sound-samples-absent":
        "the level object's sound script names a wav that is in no archive "
        "(Prokhorovka's radio_german1.wav)",
    "kit-icon-absent-from-install":
        "the kit names an icon that is in no menu.rfa of the mod chain "
        "(Icon_ppsh_selected, Icon_TommygunUS_selected)",
    "weapon-icon-absent-from-install":
        "the weapon names an icon that is in no menu.rfa of the mod chain",
    "viewmodel-clip-absent-from-install":
        "the first-person animation file the weapon names is in no archive "
        "(Binoculars' 1PFireBinoculars.baf)",
    "emplacement-no-seats-never-placed":
        "a weapon that rides on a host vehicle or aircraft (the `V`, `_Air`, "
        "`_unlimited` mounts): its seat is the host's",
    "air-no-seats-never-placed": "an aircraft no baked level places",
    "land-no-seats-never-placed": "a land vehicle no baked level places",
    "sea-no-seats-never-placed": "a ship part no baked level places",
    "texture-uniform-authored":
        "a flat texture the game itself names for the purpose (notexture, "
        "black_o, e_richo_white_I)",
    "engine-without-script":
        "no `loadSoundScript` anywhere in the install's objects archives binds "
        "an Engine of the vehicle: silent in retail (carriers, remote-control "
        "bombers, gliders)",
    "engine-script-unusable-in-install":
        "the script is not in the install, or `#include`s a file the mod never "
        "shipped (Zuikaku includes ZuikakuEngine from a folder holding "
        "ShokakuEngine): silent in retail",
    "weapon-script-unusable-in-install":
        "the gun's script, a file it includes, or every wav it plays is not in "
        "the install (coax1s.wav, jumplight.wav are in no archive)",
    "static-floating-authored":
        "the level script's own `Object.absolutePosition` puts the object "
        "there, and the engine places a static exactly as written (no snap to "
        "the terrain): a bridge deck over a gully, FH's raised coal corridor, "
        "an editor slip (Iwo's crate at y 253). The detail names the line",
    "spawn-floating-authored":
        "the level's ObjectSpawns.con puts the spawner there (a bridge deck); "
        "the detail names the line",
    "spawn-buried-authored":
        "the level script authors the spawner there, under the ground: the "
        "engine stands the object at the spawner's pose with no ground query "
        "and the terrain lifts a mobile hull out on its first tick, a static "
        "part staying put (ledger SPAWN-28, lab-recorded on Operation "
        "SpringAwakening's ISU152 5.66 m down; FHX-18, FHX-22). FHSW's killer "
        "cages and spawn breakers are buried by design. The detail names the line",
    "ship-off-waterline-authored":
        "the level script authors the ship's spawner at that height: the "
        "engine stands it there and its FloatingBundles float it to its draft "
        "(ledger SPAWN-28, SHIP-2, which the page solves directly). The detail "
        "names the line",
    "soldier-spawn-floating-paratrooper":
        "a `setSpawnAsParaTroper 1` spawn point: a drop point the level authors "
        "in the air (FHSW's Kiew `absprungpunkt*`, Eagle's Nest's bridge "
        "drops); the soldier spawns falling and opens his parachute (PARA-1)",
    "soldier-spawn-buried-authored":
        "the level script authors the spawn point under the ground: retail "
        "lifts the soldier onto the ground on his first tick and the page's "
        "`spawn-safety.js` does too (SPAWN-28, FHX-18). The detail names the line",
    "land-no-collision-immobile":
        "a hull with no collision whose tree holds no Engine, Spring, Wing or "
        "FloatingBundle: nothing moves it, so there is nothing to drive (GCMOD "
        "Endor's Lift_Cabine, a lift's seats and HUD)",
    "air-no-collision-immobile": "as land-no-collision-immobile",
    "sea-no-collision-immobile": "as land-no-collision-immobile",
    "land-no-seats-authored":
        "the chain declares the template with no EntryPoint or SeatObject "
        "anywhere in its tree: nobody can enter it in retail either (FHSW's "
        "Rat_NorthFactory, an objective target)",
    "air-no-seats-authored":
        "as land-no-seats-authored (FHSW's EntrySpawnObject64 and "
        "ParaSpawnObject83: PlayerControlObjects that carry a SpawnPoint)",
    "sea-no-seats-authored": "as land-no-seats-authored",
    "emplacement-no-seats-authored": "as land-no-seats-authored",
    "minimap-icon-absent-from-install":
        "the vehicle names a minimap icon no menu archive of the chain ships "
        "(PenetrateExplosion36cmVisible's minimap_icon_ArtyShellBattleship): "
        "retail draws no icon for it either",
    "spawn-template-undefined-in-install":
        "the level's spawner names a template no ObjectTemplate.create of the "
        "chain's objects or of any archive of the level defines (Java's "
        "knil_fortificationsmokemortar, Hailstone's GearingMid1942, Invasion "
        "of USA's panther_ii): the engine spawns nothing there either",
    "control-point-spawn-group-empty-in-script":
        "no SpawnPoint template of that group is placed (Object.create or "
        "addTemplate, outside `rem`) anywhere in the level's archives: the "
        "point is authored with nobody to spawn at it (Peleliu's `landing`, "
        "Eagle's Nest's commented-out tunnel and pass spawns)",
    "spawn-at-origin-authored":
        "the level script puts the spawner at 0/0/0, or creates it with no "
        "`Object.absolutePosition` at all (Guadalcanal's "
        "`Village_Chihatan_Spawner`), and the engine's default position is the "
        "origin: retail spawns it in the map's corner too. The detail names the line",
    "marker-below-ground-authored":
        "the level script authors the spawner (a kit pickup or a logic "
        "marker) under the ground: the engine stands it there (SPAWN-28). The "
        "detail names the line",
    "object-outside-world-authored":
        "placed past the world's edge by the level script itself",
    "object-outside-world-on-wrapped-terrain":
        "past the heightmap's edge, at a height within 2.5 m of the wrapped "
        "terrain: the level was dressed on the wrapped ground, and the "
        "viewer draws and collides that ground (d85a44f)",
    "object-stacked-duplicate":
        "the level script places the same template twice at one position "
        "(editor leftovers); retail draws both too, the pixels are identical",
    "report-materialsWithoutShader":
        "bullet_m1 / NULL_Mat0: the round's own placeholder mesh, baked hidden "
        "(bf42/verify.py: nothing draws it)",
    "uv-constant":
        "authored: every vertex of the part carries one UV, so retail samples "
        "one texel too (a canopy, a gun mount); the glb reproduces the source",
    "texture-absent-from-install":
        "the texture is not in any of the 1,541 .rfa archives of the install "
        "(every mod and level searched); retail draws these untextured too",
    "uv-nan-degenerate":
        "the source .sm carries NaN texture coordinates, only on triangles of "
        "zero area: nothing is drawn from them",
    "report-template-not-in-install":
        "the geometry or template the model asks for is not in any archive",
    "report-geometry-undeclared":
        "an `ObjectTemplate.geometry <name>` that no `GeometryTemplate.create` "
        "of the install declares (FH's 45mmATGun_carriage_M1 / _crank / _gun / "
        "_gun_base, He111's he111_fus2_m1, SU76_Turret_M1; every archive of "
        "every mod searched). `GeometryTemplateManager::getTemplate` "
        "`0x0838b1e0` returns null for a name with no template and no ':' and "
        "`SimpleObject::SimpleObject` ignores it (ledger LOD-4, GEO-1): the "
        "object is built with no geometry, so retail draws nothing there",
    "land-model-draws-nothing-geometry-undeclared":
        "every geometry the vehicle's tree names is undeclared, so retail "
        "draws nothing for it either (FH's 45mmATGun; ledger GEO-1)",
    "air-model-draws-nothing-geometry-undeclared":
        "as land-model-draws-nothing-geometry-undeclared",
    "sea-model-draws-nothing-geometry-undeclared":
        "as land-model-draws-nothing-geometry-undeclared",
    "emplacement-model-draws-nothing-geometry-undeclared":
        "as land-model-draws-nothing-geometry-undeclared",
}

import audit_play  # noqa: E402  (the kits and vehicles sub-audits)
import audit_bake  # noqa: E402  (the hud, poses and levels sub-audits)
import audit_sides  # noqa: E402  (the loadouts, armoury, nations and flagcloth sub-audits)

ACCEPTED.update(audit_play.ACCEPTED)
ACCEPTED.update(audit_bake.ACCEPTED)
ACCEPTED.update(audit_sides.ACCEPTED)

# Causes that stop play, and the words a play-tester would use for them. A
# finding of one of these is a blocker unless its audit set a severity itself
# (a vehicle no exported level places is minor), and the report lists them
# before anything cosmetic, so a can't-throw never hides under 300 white
# textures. The pipeline's `v_static` fails on an open one.
PLAY_BREAKING: dict[str, str] = {
    **audit_play.PLAY_BREAKS,
    **audit_sides.PLAY_BREAKS,
    # (`kit-item-no-viewmodel` and `control-point-spawn-group-empty` stay
    # major: the first reads every kit, dealt or not, so `kits` is the dealt
    # check; the second has no install oracle, and a capture-only point is
    # authored that way.)
    "kit-worn-glb-missing": "no kit look",
    "level-kit-unresolved": "no kit",
    "level-has-no-loadout": "no kit",
    "hull-sunk-in-static": "cannot drive (flips on entry)",
    "land-no-collision": "cannot drive (thrown at load)",
    "air-no-collision": "cannot fly (thrown at load)",
    "sea-no-collision": "cannot sail (thrown at load)",
    "viewmodel-no-arms": "no hands in first person",
    "glb-missing": "nothing drawn",
}
SEVERITY_RANK = {"blocker": 0, "major": 1, "": 1, "minor": 2, "info": 3}


@dataclass
class Finding:
    audit: str
    cause: str
    subject: str
    detail: str = ""
    level: str = ""
    # scene-space (x, y, z) of the object a placement finding is about, so a
    # later pass can look the same position up in the level's own script
    pos: tuple | None = None
    # the common finding schema (audit_completeness.py): severity is
    # blocker|major|minor|info, owning_script the extractor to re-run, accepted
    # the evidence that makes a finding a property of the install
    severity: str = ""
    owning_script: str = ""
    accepted: str = ""

    def __post_init__(self):
        if not self.severity and self.cause in PLAY_BREAKING:
            self.severity = "blocker"

    def key(self):
        return (self.audit, self.cause)

    def rank(self) -> int:
        """0 blocker .. 3 info, 4 accepted: the report's order."""
        if self.accepted or self.cause in ACCEPTED:
            return 4
        return SEVERITY_RANK.get(self.severity, 1)

    def is_failure(self) -> bool:
        if self.accepted or self.cause in ACCEPTED:
            return False
        return self.severity in ("", "blocker", "major")

    def record(self) -> dict:
        """The legacy keys plus {check, level, item, severity, cause_key,
        owning_script, evidence} for the pipeline."""
        sev = self.severity or ("info" if self.cause in ACCEPTED else "major")
        row = dict(self.__dict__)
        row.update(check=self.audit, level=self.level or None, item=self.subject,
                   template=self.subject,
                   severity=sev, cause_key=self.cause,
                   owning_script=self.owning_script or None,
                   evidence=self.accepted or ACCEPTED.get(self.cause) or self.detail,
                   accepted=bool(self.accepted or self.cause in ACCEPTED))
        return row


@dataclass
class Tree:
    mod_id: str
    models: Path
    maps: Path
    textures: Path
    levels: list[str] = field(default_factory=list)
    # `--levels`: the level directories (lower case) a scoped pass audits, or
    # None for the whole tree. `levels` is already cut to it; `all_levels` is
    # every baked level, for the mod-wide checks (registry, install coverage).
    scope: frozenset[str] | None = None
    all_levels: list[str] = field(default_factory=list)
    # `--since`: an epoch; a scoped pass reads only the model-tree files
    # written at or after it (what the run touched). None reads them all.
    since: float | None = None

    def in_scope(self, level: str) -> bool:
        return self.scope is None or level.lower() in self.scope

    def touched(self, path: Path) -> bool:
        """Whether a model-tree file is part of this pass: every file, or
        with `since` only those written since (the run's own output)."""
        if self.since is None:
            return True
        try:
            return path.stat().st_mtime >= self.since
        except OSError:
            return False

    def restrict(self, names, since: float | None = None) -> list[str]:
        """Cut the pass to `names` (level directories or maps.json names,
        any case); returns the names that match no baked level."""
        self.all_levels = list(self.all_levels or self.levels)
        by_dir = {lv.lower(): lv for lv in self.all_levels}
        rows = []
        try:
            rows = json.loads((self.maps / "maps.json").read_text())
        except (OSError, ValueError):
            pass
        by_name = {str(r.get("name", "")).lower():
                   str(r.get("glb") or r.get("report") or "").split("/")[0].lower()
                   for r in rows if isinstance(r, dict)}
        scope, unknown = set(), []
        for n in names:
            low = n.lower()
            d = low if low in by_dir else by_name.get(low)
            if d and d in by_dir:
                scope.add(d)
            else:
                unknown.append(n)
        self.scope = frozenset(scope)
        self.levels = [lv for lv in self.all_levels if lv.lower() in self.scope]
        self.since = since
        return unknown

    @property
    def remote(self) -> list[str]:
        """The levels whose scene glbs are on the volume only
        (`evict_levels.py`): present, but an audit that reads the glb skips
        them and says how many (`remote_skipped`)."""
        return [lv for lv in self.levels if remote_scene.is_remote(self.maps / lv)]

    @staticmethod
    def locate(mod_id: str) -> "Tree":
        mod_id = mod_id.lower()
        if mod_id == "bf1942":
            models, maps = VIEWER / "models", VIEWER / "maps"
            levels = sorted(p.name for p in maps.iterdir()
                            if (p / "scene.json").is_file())
        else:
            models = VIEWER / "models" / "mods" / mod_id
            maps = VIEWER / "maps" / "mods" / mod_id
            levels = sorted(p.name for p in maps.iterdir()
                            if p.is_dir() and (p / "scene.json").is_file()) \
                if maps.is_dir() else []
        if not models.is_dir():
            raise SystemExit(f"no model tree at {models}")
        return Tree(mod_id, models, maps, VIEWER / "textures", levels, all_levels=list(levels))


# ---------------------------------------------------------------------------
# glb reading
# ---------------------------------------------------------------------------

def remote_skipped(audit: str, tree: Tree) -> list[Finding]:
    """One info row naming the remote-only levels an audit that reads scene
    glbs did not read: a count, not a failure."""
    remote = tree.remote
    if not remote:
        return []
    return [Finding(audit, "level-scene-remote-only", f"{len(remote)} levels",
                    remote_scene.skipped_note(audit, remote), severity="info",
                    owning_script="evict_levels.py restore")]


def read_glb(path: Path, with_bin: bool = False):
    """`(json, bin or None)` of a .glb; only the JSON chunk unless asked."""
    with open(path, "rb") as f:
        head = f.read(12)
        if len(head) < 12 or head[:4] != b"glTF":
            raise ValueError("not a glb")
        n, kind = struct.unpack("<II", f.read(8))
        doc = json.loads(f.read(n))
        blob = None
        if with_bin:
            rest = f.read(8)
            if len(rest) == 8:
                bn, _bk = struct.unpack("<II", rest)
                blob = f.read(bn)
    return doc, blob


def walk_files(root: Path, suffix: str):
    # vanilla's tree has the mods' trees as subdirectories (`models/mods/`)
    skip_mods = root == VIEWER / "models"
    for dirpath, dirs, files in os.walk(root, followlinks=False):
        if skip_mods and Path(dirpath) == root and "mods" in dirs:
            dirs.remove("mods")
        for name in files:
            if name.endswith(suffix):
                yield Path(dirpath) / name


def glb_files(tree: Tree):
    """Every glb the tree publishes: models (incl. kits, viewmodels, poses),
    level scenes and the shared effects."""
    seen = []
    for p in walk_files(tree.models, ".glb"):
        if tree.touched(p):
            seen.append(p)
    if tree.maps.is_dir():
        # A remote-only level has no scene.glb here and is not counted
        # (`evict_levels.py`); the audits that read scenes say how many.
        for p in sorted(tree.maps.glob("*/scene.glb")):
            if tree.in_scope(p.parent.name):
                seen.append(p)
        eff = tree.maps / "_shared" / "effects.glb"
        if eff.is_file() and tree.touched(eff):
            seen.append(eff)
    return sorted(seen)


def _accessor_floats(doc, blob, idx, width):
    acc = doc["accessors"][idx]
    if acc.get("componentType") != 5126:
        return None
    view = doc["bufferViews"][acc["bufferView"]]
    base = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = view.get("byteStride", 4 * width)
    fmt = "<" + "f" * width
    out = []
    for i in range(acc["count"]):
        o = base + i * stride
        if o + 4 * width > len(blob):
            return None
        out.append(struct.unpack_from(fmt, blob, o))
    return out


def _accessor_indices(doc, blob, idx):
    acc = doc["accessors"][idx]
    view = doc["bufferViews"][acc["bufferView"]]
    base = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    fmt = {5121: "B", 5123: "H", 5125: "I"}.get(acc.get("componentType"))
    if fmt is None:
        return None
    size = struct.calcsize(fmt)
    return [struct.unpack_from("<" + fmt, blob, base + i * size)[0]
            for i in range(acc["count"])]


def uv_degenerate(doc: dict, blob: bytes | None, prim: dict) -> str | None:
    """Why a textured primitive's UVs cannot sample its texture, or None.

    `"nan-visible"`: a NaN UV on a vertex some triangle of non-zero area
    uses. `"nan-degenerate"`: NaNs only on triangles with no area (the source
    meshes carry these; nothing is drawn from them). `"constant"`: every
    sampled UV identical, so the whole part is one texel. `"none"`: no UVs.
    """
    if blob is None:
        return None
    idx = prim.get("attributes", {}).get("TEXCOORD_0")
    if idx is None:
        return "none"
    acc = doc["accessors"][idx]
    if acc.get("componentType") != 5126 or acc.get("type") != "VEC2":
        return None
    view = doc["bufferViews"][acc["bufferView"]]
    base = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = view.get("byteStride", 8)
    count = acc["count"]
    step = max(1, count // 512)
    sample = []
    for i in range(0, count, step):
        o = base + i * stride
        if o + 8 > len(blob):
            return None
        sample.append(struct.unpack_from("<ff", blob, o))
    if len(sample) > 3 and len(set(sample)) == 1:
        return "constant"
    uv = _accessor_floats(doc, blob, idx, 2)
    if uv is None:
        return None
    bad = {i for i, (u, v) in enumerate(uv) if math.isnan(u) or math.isnan(v)}
    if not bad:
        return None
    pos = _accessor_floats(doc, blob, prim["attributes"]["POSITION"], 3)
    ind = _accessor_indices(doc, blob, prim["indices"]) if "indices" in prim else None
    if pos is None or ind is None or prim.get("mode", 4) != 4:
        return "nan-visible"
    for t in range(0, len(ind) - 2, 3):
        a, b, c = ind[t], ind[t + 1], ind[t + 2]
        if a in bad or b in bad or c in bad:
            pa, pb, pc = pos[a], pos[b], pos[c]
            ux, uy, uz = pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]
            vx, vy, vz = pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]
            cx, cy, cz = uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx
            if cx * cx + cy * cy + cz * cz > 1e-10:
                return "nan-visible"
    return "nan-degenerate"


@dataclass
class MaterialUse:
    glb: str
    path: Path
    material: str
    untextured: bool
    factor: tuple
    image: str | None
    prims: int
    mode: str = "OPAQUE"


def summarise_glb(path: Path, check_uv: bool = True):
    """What the textures audit needs from one glb."""
    doc, blob = read_glb(path, with_bin=check_uv)
    mats = doc.get("materials", [])
    textures = doc.get("textures", [])
    images = doc.get("images", [])
    uses: dict[int, int] = collections.Counter()
    collision_only: set[int] = set()
    drawn: set[int] = set()
    bad_uv: list[tuple[str, str]] = []
    dangling: list[int] = []
    for mesh in doc.get("meshes", []):
        for prim in mesh.get("primitives", []):
            m = prim.get("material")
            if m is None:
                continue
            if (prim.get("extras") or {}).get("collision"):
                collision_only.add(m)
                continue
            if m >= len(mats):
                dangling.append(m)
                continue
            drawn.add(m)
            uses[m] += 1
            mat = mats[m]
            if "baseColorTexture" in mat.get("pbrMetallicRoughness", {}) and check_uv:
                why = uv_degenerate(doc, blob, prim)
                if why:
                    bad_uv.append((mat.get("name", f"#{m}"), why))
    out_mats = []
    for m in sorted(drawn):
        mat = mats[m]
        pbr = mat.get("pbrMetallicRoughness", {})
        tex = pbr.get("baseColorTexture")
        image = None
        if tex is not None:
            t = textures[tex["index"]]
            src = t.get("source")
            if src is None:
                src = (t.get("extensions", {}).get("EXT_texture_webp", {})
                       .get("source"))
            if src is not None and src < len(images):
                image = images[src].get("uri")
        out_mats.append(MaterialUse(
            path.name, path, mat.get("name", f"#{m}"), tex is None,
            tuple(pbr.get("baseColorFactor", (1, 1, 1, 1))), image, uses[m],
            mat.get("alphaMode", "OPAQUE")))
    if dangling:
        bad_uv.append((f"{len(dangling)} primitive(s) -> material {dangling[0]} of "
                       f"{len(mats)}", "dangling-material"))
    return out_mats, bad_uv, [(im.get("uri"), im.get("name", "")) for im in images]


# ---------------------------------------------------------------------------
# game archives (optional)
# ---------------------------------------------------------------------------

class ChainArchive:
    """Several archives of one level read as one, nearest first: `entries`
    maps each name to the archive that wins it, `read` reads it from there."""

    def __init__(self, archives: list):
        self.archives = archives
        self.entries: dict = {}
        self._owner: dict = {}
        for arc in archives:
            for n, v in arc.entries.items():
                if n.lower() not in self._owner:
                    self._owner[n.lower()] = arc
                    self.entries[n] = v

    def read(self, name: str) -> bytes:
        return self._owner[name.lower()].read(name)


class Game:
    """The chain's pools, loaded lazily; None attributes when absent."""

    def __init__(self, mod_name: str):
        self.ok = False
        self.mod = mod_name
        if not mod_name:
            return
        try:
            from extract_models import DEFAULT_GAME_DIR, build_pools, mod_chain
            if not DEFAULT_GAME_DIR.is_dir():
                return
            self.game_dir = DEFAULT_GAME_DIR
            self.chain = mod_chain(DEFAULT_GAME_DIR, mod_name)
            (self.meshes, self.textures, self.objects,
             self.game) = build_pools(self.chain, [])
            self.ok = True
        except Exception as exc:  # no install: the glb-only audits still run
            self.error = str(exc)

    def menu_basenames(self) -> set[str]:
        """Lower-cased stems of every texture in the chain's menu archives."""
        if not hasattr(self, "_menu"):
            from bf42.rfa import RfaArchive, find_archives_dir
            names: set[str] = set()
            for mod_dir in self.chain:
                ad = find_archives_dir(mod_dir)
                if ad is None:
                    continue
                for f in ad.iterdir():
                    if f.suffix.lower() == ".rfa" and f.name.lower().startswith("menu"):
                        try:
                            arc = RfaArchive(f)
                        except Exception:
                            continue
                        for nm in (getattr(arc, "entries", None) or arc.names()):
                            names.add(nm.lower().replace("\\", "/")
                                      .rsplit("/", 1)[-1].rsplit(".", 1)[0])
            self._menu = names
        return self._menu

    def level_archive(self, level_dir_name: str):
        """The level's archive as the engine mounts it, by directory name:
        every archive of that name along the chain, nearest mod first, read
        as one (`ChainArchive`; a name two of them hold is the nearest's). An
        FHSWEurope level ships only part of itself and takes the rest from
        FHSW's archive of the same name (A_Day_of_Zitadelle's statics are all
        FHSW's), so the child alone hid every authored line it inherits."""
        from bf42.rfa import RfaArchive, find_archives_dir, find_levels_dir
        want = level_dir_name.lower()
        found = []
        for mod_dir in self.chain:
            ad = find_archives_dir(mod_dir)
            ld = find_levels_dir(ad) if ad else None
            if ld is None:
                continue
            for f in sorted(ld.iterdir()):
                if f.suffix.lower() == ".rfa" and f.stem.lower() == want:
                    found.append(RfaArchive(f))
                    break
        if not found:
            return None
        return found[0] if len(found) == 1 else ChainArchive(found)

    def library(self):
        if not hasattr(self, "_library"):
            from extract_models import build_library
            self._library = build_library(self.objects)
        return self._library


def resolve_mod_name(mod_id: str) -> str:
    try:
        from extract_models import DEFAULT_GAME_DIR
        mods = DEFAULT_GAME_DIR / "Mods"
        for child in mods.iterdir():
            if child.name.lower() == mod_id.lower():
                return child.name
    except Exception:
        pass
    return mod_id


# ---------------------------------------------------------------------------
# audit 1: textures
# ---------------------------------------------------------------------------

REPORT_LISTS = ("texturesNotFound", "missingMeshFiles",
                "missingGeometryTemplates", "unresolvedTemplates",
                "materialsWithoutShader")

TEXTURE_LINE = re.compile(r"^[ \t]*texture\b[^\n]*", re.IGNORECASE | re.MULTILINE)


_cutout_cache: dict[str, bool] = {}


def has_cutout(path: Path) -> bool:
    """True when the texture has a texel of alpha 0."""
    key = str(path)
    if key not in _cutout_cache:
        try:
            from PIL import Image
            im = Image.open(path)
            if im.mode in ("RGBA", "LA", "PA") or "transparency" in im.info:
                lo, _hi = im.convert("RGBA").getchannel("A").getextrema()
                _cutout_cache[key] = lo == 0
            else:
                _cutout_cache[key] = False
        except Exception:
            _cutout_cache[key] = False
    return _cutout_cache[key]


def classify_image(path: Path):
    """`(kind, detail)` for one texture file, or None when it is fine."""
    try:
        from PIL import Image, ImageStat
    except ImportError:
        return None
    if not path.is_file():
        return ("texture-file-missing", "")
    if path.stat().st_size == 0:
        return ("texture-file-empty", "")
    try:
        im = Image.open(path)
        im.load()
    except Exception as exc:
        return ("texture-undecodable", str(exc)[:60])
    w, h = im.size
    if w <= 1 and h <= 1:
        return ("texture-1x1", f"{w}x{h}")
    rgba = im.convert("RGBA")
    stat = ImageStat.Stat(rgba)
    mean, dev = stat.mean, stat.stddev
    opaque = dev[3] < 0.5 and mean[3] > 250
    if all(d < 1.5 for d in dev[:3]):
        r, g, b = mean[:3]
        if opaque and min(r, g, b) > 245:
            return ("texture-opaque-white", f"{w}x{h}")
        if opaque and r > 230 and b > 230 and g < 30:
            return ("texture-magenta", f"{w}x{h}")
        if opaque and max(r, g, b) < 4:
            return ("texture-opaque-black", f"{w}x{h}")
    return None


def audit_textures(tree: Tree, game: Game, ctx: dict) -> list[Finding]:
    out: list[Finding] = []
    files = glb_files(tree)
    ctx["glb_count"] = len(files)
    image_users: dict[str, set[str]] = collections.defaultdict(set)
    image_names: dict[str, str] = {}
    opaque_users: dict[str, set[str]] = collections.defaultdict(set)
    untextured: list[MaterialUse] = []
    for path in files:
        rel = str(path.relative_to(VIEWER))
        try:
            mats, bad_uv, images = summarise_glb(path)
        except Exception as exc:
            out.append(Finding("textures", "glb-unreadable", rel, str(exc)[:80]))
            continue
        for uri, nm in images:
            if uri:
                image_names.setdefault(uri, nm)
        for m in mats:
            if m.image:
                image_users[m.image].add(path.name)
                if m.mode == "OPAQUE":
                    opaque_users[m.image].add(path.name)
            if m.untextured:
                untextured.append(m)
        for name, why in bad_uv:
            cause = ("primitive-material-index-out-of-range"
                     if why == "dangling-material" else f"uv-{why}")
            out.append(Finding("textures", cause, path.name, name))

    # texture files
    cache: dict[str, tuple | None] = {}
    for uri, users in sorted(image_users.items()):
        target = (VIEWER / "models" / "mods" / tree.mod_id / uri).resolve() \
            if False else None
        # URIs are relative to the glb that holds them; they all end in
        # `textures/xx/<hash>.webp`, one shared store.
        tail = "/".join(uri.split("/")[-3:])
        target = VIEWER / tail
        res = classify_image(target)
        if res:
            kind, detail = res
            base = image_names.get(uri, "").lower().replace("\\", "/").rsplit("/", 1)[-1]
            if any(a in base for a in AUTHORED_UNIFORM) \
                    or _source_is_uniform(game, image_names.get(uri, "")):
                kind = "texture-uniform-authored"
            detail = f"{image_names.get(uri, '')} {detail}"
            out.append(Finding("textures", kind, tail,
                               f"{detail}; used by {len(users)} glb: "
                               + ", ".join(sorted(users)[:4])))
    ctx["texture_files"] = len(image_users)

    # an opaque material whose texture carries texels of alpha 0: the engine
    # alpha-tests every draw (ENGINE_ALPHA_FLOOR in bf42/assemble.py), so the
    # glb must be MASK or the DXT block colour under the cut-out draws as a
    # solid shape (the red square where FH's N1K1 reticle should be)
    for uri, users in sorted(opaque_users.items()):
        if has_cutout(VIEWER / "/".join(uri.split("/")[-3:])):
            out.append(Finding(
                "textures", "opaque-material-cutout-texture",
                image_names.get(uri, uri),
                f"{len(users)} glb: " + ", ".join(sorted(users)[:4])))

    # reports
    agg: dict[tuple[str, str], set[str]] = collections.defaultdict(set)
    report_paths = [p for p in walk_files(tree.models, ".report.json") if tree.touched(p)]
    for p in report_paths:
        try:
            r = json.load(open(p))
        except Exception:
            continue
        for key in REPORT_LISTS:
            for item in r.get(key) or []:
                agg[(key, item if isinstance(item, str) else json.dumps(item))] \
                    .add(p.name[:-len(".report.json")])
    for lv in tree.levels:
        try:
            sc = json.load(open(tree.maps / lv / "scene.json"))
        except Exception:
            continue
        obj = sc.get("objects", {})
        for t in obj.get("texturesMissing", []) or []:
            agg[("texturesNotFound", t)].add("level:" + lv)
        for t in obj.get("unresolvedTemplates", []) or []:
            agg[("unresolvedTemplates", t)].add("level:" + lv)
        for t in obj.get("missingMeshes", []) or []:
            agg[("missingMeshFiles", t)].add("level:" + lv)

    # decide what the install holds, when we can
    absent: dict[str, bool] = {}
    if game.ok:
        for (key, item), _users in agg.items():
            if key == "texturesNotFound":
                absent[item] = not _install_has_texture(game, item)
    for (key, item), users in sorted(agg.items(), key=lambda kv: -len(kv[1])):
        if key == "texturesNotFound":
            if not game.ok:
                cause = "texture-not-found"
            elif absent.get(item, True):
                cause = "texture-absent-from-install"
            else:
                cause = "texture-in-install-but-unresolved"
        elif key in ("missingGeometryTemplates", "unresolvedTemplates",
                     "missingMeshFiles"):
            if key == "missingMeshFiles" and game.ok:
                have = bool(game.meshes.resolve_ext(item.lower(), (".sm",)))
            else:
                have = game.ok and _install_has_object(game, item)
            cause = ("report-template-in-install-but-unresolved" if have
                     else "report-template-not-in-install")
            if key == "missingGeometryTemplates" and game.ok \
                    and _geometry_undeclared(game, item):
                # An object template of the same name does not help: the
                # engine looks the geometry up in the GeometryTemplate manager.
                cause = "report-geometry-undeclared"
        else:
            cause = "report-" + key
        out.append(Finding("textures", cause, item,
                           f"{len(users)} model(s): " + ", ".join(sorted(users)[:5])))

    # untextured drawn materials. Shader names are not unique across `.rs`
    # files (`wreck_cub_Material0` is in wreck_cub.rs and wreck_pipercub.rs),
    # so the model's own report is asked first: it names what that one
    # extraction failed to find.
    shader_map = _shader_map(game) if game.ok else {}
    level_missing: dict[str, list[str]] = {}
    for lv in tree.levels:
        try:
            level_missing[lv] = json.load(open(tree.maps / lv / "scene.json")) \
                .get("objects", {}).get("texturesMissing", []) or []
        except Exception:
            pass
    groups: dict[tuple[str, str], list[MaterialUse]] = collections.defaultdict(list)
    for m in untextured:
        owner = m.path
        missing: list[str] = []
        if owner.name == "scene.glb":
            missing = level_missing.get(owner.parent.name, [])
        else:
            rp = owner.with_name(owner.name[:-4] + ".report.json")
            if rp.is_file():
                try:
                    missing = json.load(open(rp)).get("texturesNotFound", []) or []
                except Exception:
                    missing = []
        sh = None
        if game.ok:
            key = m.material.lower()
            sh = shader_map.get(key)
            if sh is None and "_material" in key:
                sh = shader_map.get(key[key.rindex("_material") + 1:])
        if missing and (sh is None or sh[2]):
            absent_refs = [t for t in missing if not game.ok
                           or not _install_has_texture(game, t)]
            if absent_refs or not game.ok:
                cause, what = "untextured-texture-absent-from-install", \
                    ",".join(sorted(missing)[:3])
            else:
                cause, what = "untextured-texture-in-install-but-unresolved", \
                    ",".join(sorted(missing)[:3])
        elif re.match(r"^(material|mat)[ _]?#?\d+$", m.material, re.IGNORECASE):
            # many `.rs` files name a shader `Material #2`: the glb does not
            # say which one made this material, so it cannot be attributed
            cause, what = "untextured-generic-material-name", m.material
        elif sh is None:
            if m.material.lower() == "water":
                continue  # the water plane is drawn by the water shader
            cause, what = ("untextured-shader-not-found" if game.ok
                           else "untextured-material"), m.material
        elif not sh[0]:
            cause, what = "untextured-rs-declares-no-texture", sh[1]
        elif any(not _install_has_texture(game, t) for t in sh[0]):
            cause, what = "untextured-texture-absent-from-install", ",".join(sh[0])
        else:
            cause, what = "untextured-texture-in-install-but-unresolved", ",".join(sh[0])
        groups[(cause, what)].append(m)
    for (cause, what), ms in sorted(groups.items(), key=lambda kv: -len(kv[1])):
        glbs = sorted({m.glb for m in ms})
        out.append(Finding("textures", cause, what,
                           f"{len(ms)} material(s) in {len(glbs)} glb: "
                           + ", ".join(glbs[:5])))

    if game.ok and tree.since is None:
        out.extend(rs_source_scan(game))
    elif game.ok:
        # The install's `.rs` sources do not change in a run: the full pass
        # (no --since) scans them.
        ctx["textures: .rs source scan"] = "skipped (a run-scoped pass)"
    return out


def _source_is_uniform(game: Game, name: str) -> bool:
    """True when the game's own file for a baked image is one flat colour.

    The fragments in `AUTHORED_UNIFORM` are the names known in advance; this
    asks the install. FHSW's `texture/white.tga` is 8x8 of white, and Battle
    of Antarctica's `Telemark_factory_E_DA.dds` is a snowed-over wall whose
    every DXT1 block is the same one (its `_SUMMER` twin has 3,887).
    """
    if not game.ok or not name:
        return False
    key = name.replace("\\", "/")
    try:
        raw = None
        if game.textures.find(key):
            raw = game.textures.read(game.textures.find(key))
        elif "/levels/" in key.lower():
            from bf42.rfa import RfaArchive, find_archives_dir
            level = key.lower().split("/levels/", 1)[1].split("/", 1)[0]
            for mod_dir in game.chain:
                ad = find_archives_dir(mod_dir)
                levels = next((d for d in (ad / "bf1942").iterdir()
                               if d.name.lower() == "levels"), None) if ad else None
                hit = next((f for f in (levels.iterdir() if levels else [])
                            if f.name.lower() == level + ".rfa"), None)
                if hit is None:
                    continue
                archive = RfaArchive(hit)
                real = next((n for n in archive.entries if n.lower() == key.lower()), None)
                if real:
                    raw = archive.read(real)
                    break
        if raw is None:
            return False
        from bf42.assemble import decode_dds, decode_tga
        _w, _h, rgba = (decode_dds if key.lower().endswith(".dds") else decode_tga)(raw)
        first = bytes(rgba[:4])
        return all(bytes(rgba[i:i + 4]) == first for i in range(0, len(rgba), 4))
    except Exception:
        return False


def _install_has_texture(game: Game, ref: str) -> bool:
    ref = ref.split(" (")[0]
    return bool(game.textures.resolve_ext(ref, (".dds", ".tga")))


def _install_has_object(game: Game, name: str) -> bool:
    lib = game.library()
    if lib.objects.get(name.lower()) is not None:
        return True
    if lib.geometry(name) is not None:
        return True
    return False


def _geometry_undeclared(game: Game, name: str) -> bool:
    """True when no GeometryTemplate of the chain answers to `name`.

    The engine's lookup is a case-blind map on the template name and, for a
    `Type:File` name, a template made on the spot (SM-14). A name that is
    neither is null, with no fallback to a mesh file or to an object template
    of that name (`getTemplate` 0x0838b1e0, GEO-1).
    """
    return game.library().geometry(name) is None


def _shader_map(game: Game) -> dict[str, tuple[list[str], str, bool]]:
    """shader name (lower) -> (parsed textures, source .rs)."""
    cached = getattr(game, "_shaders", None)
    if cached is not None:
        return cached
    from bf42 import rs
    out: dict[str, tuple[list[str], str, bool]] = {}
    for pool in (game.meshes, game.objects):
        for name in pool.names():
            if not name.lower().endswith(".rs"):
                continue
            try:
                parsed = rs.parse(pool.read(name).decode("latin-1"))
            except Exception:
                continue
            for key, sh in parsed.items():
                prev = out.get(key)
                if prev is None:
                    out[key] = (list(sh.textures), name, False)
                elif prev[0] != list(sh.textures):
                    out[key] = (prev[0], prev[1], True)
    game._shaders = out
    return out


def rs_source_scan(game: Game) -> list[Finding]:
    """Texture lines in `.rs` files that the reader does not parse: a shader
    the game textures but the glb draws flat white."""
    from bf42 import rs
    out = []
    for pool in (game.meshes, game.objects):
        for name in pool.names():
            if not name.lower().endswith(".rs"):
                continue
            text = pool.read(name).decode("latin-1")
            for m in TEXTURE_LINE.finditer(text):
                line = m.group(0).strip()
                if re.match(r"texture(Fade|[A-Za-z_])", line, re.IGNORECASE):
                    continue
                if not rs._TEXTURE.search(line):
                    out.append(Finding("textures", "rs-texture-line-unparsed",
                                       name, line[:80]))
    return out


# ---------------------------------------------------------------------------
# audit 2: placement
# ---------------------------------------------------------------------------

def level_heightfield(level_dir: Path):
    from PIL import Image
    sc = json.load(open(level_dir / "scene.json"))
    hm = sc.get("heightmap")
    if not hm:
        return sc, None
    im = Image.open(level_dir / hm["image"]).convert("RGB")
    dim, sp, hu = hm["dim"], hm["spacing"], hm["heightUnits"]
    data = im.tobytes()
    heights = array.array("f", [0.0]) * (dim * dim)
    for i in range(dim * dim):
        heights[i] = ((data[i * 3] << 8) | data[i * 3 + 1]) / 65535 * hu

    def at(x: float, z: float) -> float:
        fx, fz = x / sp, -z / sp
        ix, iz = math.floor(fx), math.floor(fz)
        ax, az = fx - ix, fz - iz

        def g(i, j):
            return heights[(j % dim) * dim + (i % dim)]
        return (g(ix, iz) * (1 - ax) * (1 - az) + g(ix + 1, iz) * ax * (1 - az)
                + g(ix, iz + 1) * (1 - ax) * az + g(ix + 1, iz + 1) * ax * az)
    return sc, at


def _quat_rotate(q, v):
    x, y, z, w = q
    # v' = v + 2w(q x v) + 2 q x (q x v)
    cx = y * v[2] - z * v[1]
    cy = z * v[0] - x * v[2]
    cz = x * v[1] - y * v[0]
    dx = y * cz - z * cy
    dy = z * cx - x * cz
    dz = x * cy - y * cx
    return (v[0] + 2 * (w * cx + dx), v[1] + 2 * (w * cy + dy),
            v[2] + 2 * (w * cz + dz))


def placed_boxes(doc: dict):
    """World AABB (x0,y0,z0,x1,y1,z1) and name of each root object of a scene,
    from the POSITION accessor bounds under its subtree. Translation and
    rotation only (scale is 1 in these scenes)."""
    nodes, meshes, acc = doc["nodes"], doc["meshes"], doc["accessors"]

    def mesh_bounds(mi):
        lo = [math.inf] * 3
        hi = [-math.inf] * 3
        for prim in meshes[mi]["primitives"]:
            if (prim.get("extras") or {}).get("collision"):
                continue
            a = acc[prim["attributes"]["POSITION"]]
            if "min" not in a:
                continue
            for k in range(3):
                lo[k] = min(lo[k], a["min"][k])
                hi[k] = max(hi[k], a["max"][k])
        return None if lo[0] == math.inf else (lo, hi)

    def collect(ni, origin, rot, pts):
        n = nodes[ni]
        t = n.get("translation", (0, 0, 0))
        q = n.get("rotation", (0, 0, 0, 1))
        off = _quat_rotate(rot, t)
        o = (origin[0] + off[0], origin[1] + off[1], origin[2] + off[2])
        r = _qmul(rot, q)
        if "mesh" in n:
            b = mesh_bounds(n["mesh"])
            if b:
                lo, hi = b
                for sx in (0, 1):
                    for sy in (0, 1):
                        for sz in (0, 1):
                            c = (hi[0] if sx else lo[0], hi[1] if sy else lo[1],
                                 hi[2] if sz else lo[2])
                            w = _quat_rotate(r, c)
                            pts.append((o[0] + w[0], o[1] + w[1], o[2] + w[2]))
        for c in n.get("children", ()):
            collect(c, o, r, pts)

    out = []
    for ri in doc["scenes"][0]["nodes"]:
        n = nodes[ri]
        ex = n.get("extras") or {}
        if not ex.get("templateKind") or "translation" not in n:
            continue
        pts: list = []
        collect(ri, (0.0, 0.0, 0.0), (0, 0, 0, 1), pts)
        t = n["translation"]
        if pts:
            # collect() applied the root's own transform already
            xs, ys, zs = zip(*pts)
            box = (min(xs), min(ys), min(zs), max(xs), max(ys), max(zs))
        else:
            box = (t[0], t[1], t[2], t[0], t[1], t[2])
        out.append((n["name"], tuple(t), box, ex.get("templateKind")))
    return out


def _qmul(a, b):
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return (aw * bx + ax * bw + ay * bz - az * by,
            aw * by - ax * bz + ay * bw + az * bx,
            aw * bz + ax * by - ay * bx + az * bw,
            aw * bw - ax * bx - ay * by - az * bz)


# Levels place these on top of other things on purpose (a gun in a bunker,
# an aircraft on a carrier): a spawn that is above the ground is fine when
# an object's box holds it up. These are the margins of that test.
SUPPORT_SLACK = 2.0
FLOAT_METRES = 3.0
STATIC_FLOAT_METRES = 6.0
BURY_METRES = 1.5


_ABS_POS = re.compile(r"absolutePosition\s+([-\d.eE+]+)/([-\d.eE+]+)/([-\d.eE+]+)", re.I)
_OBJ_CREATE = re.compile(r"^\s*Object\.create\s+(\S+)", re.I)
_OBJ_ABS_POS = re.compile(r"^\s*Object\.absolutePosition\s+(\S+)", re.I)


def authored_positions(arc) -> dict:
    """(x, -z) rounded to 0.1 m -> (x, y, 'file:line') for every
    `Object.absolutePosition` in a level archive's scripts (commented-out
    `rem` lines excluded). Scene z is the script's z negated."""
    from bf42 import con as con_mod
    out: dict = {}
    for en in arc.entries:
        if not en.lower().endswith(".con"):
            continue
        try:
            text = arc.read(en).decode("latin1")
        except Exception:
            continue
        short = en.split("/levels/")[-1]
        short = short.split("/", 1)[-1] if "/" in short else short
        for i, line in enumerate(text.splitlines(), 1):
            st = line.strip()
            if st[:3].lower() == "rem":
                continue
            m = _OBJ_ABS_POS.match(st)
            if m:
                # read as the engine reads a Vec3 (CON-18): Supercharge's
                # `967.94/55.55.28/1358.53` is (967.94, 55.55, 28), Hong Kong's
                # `345.2/77344.460.93` is (345.2, 77344.46, 93)
                vec = con_mod.stream_vec3(m.group(1))
                if vec is None:
                    continue
                x, y, z = vec
                out.setdefault((round(x, 1), round(z, 1)), (x, y, f"{short}:{i}"))
    return out




def authored_object_positions(arc) -> dict:
    """lower-cased object name -> [(x, y, scene z, 'file:line')] for every
    `Object.create <name>` of a level archive's scripts and the
    `Object.absolutePosition` that follows it (`rem` lines excluded). Unlike
    `authored_positions`, two objects at one spot keep their own heights: a
    spawner authored inside the gun emplacement it serves is not the static.
    The vector reads as the engine reads it (CON-18, `con.stream_vec3`), so
    Tulagi's `1446.91.5/1219.2` is (1446.91, 5, 1219.2), and an object
    created with no position at all is at the origin, as the bake has it."""
    from bf42 import con as con_mod
    out: dict = {}
    for en in arc.entries:
        if not en.lower().endswith(".con"):
            continue
        try:
            text = arc.read(en).decode("latin1")
        except Exception:
            continue
        short = en.split("/levels/")[-1]
        short = short.split("/", 1)[-1] if "/" in short else short
        current, placed, at_line = None, False, 0

        def unplaced():
            if current and not placed:
                out.setdefault(current, []).append(
                    (0.0, 0.0, 0.0, f"{short}:{at_line} (no absolutePosition: the origin)"))
        for i, line in enumerate(text.splitlines(), 1):
            st = line.strip()
            if st[:3].lower() == "rem":
                continue
            m = _OBJ_CREATE.match(st)
            if m:
                unplaced()
                current, placed, at_line = m.group(1).lower(), False, i
                continue
            m = _OBJ_ABS_POS.match(st)
            if m and current:
                vec = con_mod.stream_vec3(m.group(1))
                if vec is None:
                    continue
                x, y, z = vec
                placed = True
                out.setdefault(current, []).append((x, y, -z, f"{short}:{i}"))
        unplaced()
    return out


def authored_at(auth: dict, name: str | None, pos, tol: float = 0.15):
    """The `file:line` that authors object `name` at scene position `pos`
    (every axis within `tol`), or None."""
    for x, y, z, where in auth.get((name or "").lower(), ()):
        if abs(x - pos[0]) <= tol and abs(y - pos[1]) <= tol and abs(z - pos[2]) <= tol:
            return where
    return None


# Placement causes about a spawned object or a soldier spawn. Where the scene
# holds the pose the level script authors for that very object, the engine
# uses it too: `ObjectSpawner::spawnObject` stands the object at the spawner's
# pose with no ground query, the terrain then lifts a mobile part out and
# leaves a static one where it is, and a ship floats from there (ledger
# SPAWN-28, SHIP-2; FHX-18, FHX-22). The finding becomes `<cause>-authored`.
SPAWN_AUTHORED_CAUSES = ("spawn-buried", "ship-off-waterline", "soldier-spawn-buried",
                         "marker-below-ground", "spawn-at-origin")


def audit_placement(tree: Tree, game: Game, ctx: dict) -> list[Finding]:
    out: list[Finding] = []
    models = {}
    mp = tree.models / "models.json"
    if mp.is_file():
        for e in json.load(open(mp)):
            models[e["name"].lower()] = e
    n_checked = 0
    out += remote_skipped("placement", tree)
    remote = set(tree.remote)
    for lv in tree.levels:
        if lv in remote:
            continue
        ldir = tree.maps / lv
        try:
            sc, at = level_heightfield(ldir)
            doc, _ = read_glb(ldir / "scene.glb")
        except Exception as exc:
            out.append(Finding("placement", "level-unreadable", lv, str(exc)[:80], lv))
            continue
        if at is None:
            out.append(Finding("placement", "no-heightmap", lv, "", lv))
            continue
        water = sc.get("waterLevel", -1e9)
        boxes = placed_boxes(doc)
        world = sc.get("worldSize", 2048.0)

        # placed objects
        floaters: list = []
        seen: dict[tuple, str] = {}
        for name, t, box, kind in boxes:
            n_checked += 1
            x, y, z = t
            if abs(x) < 0.01 and abs(y) < 0.01 and abs(z) < 0.01:
                out.append(Finding("placement", "object-at-origin", name, "", lv))
            if not (-1 <= x <= world + 1 and -world - 1 <= z <= 1):
                out.append(Finding("placement", "object-outside-world", name,
                                   f"({x:.0f},{y:.0f},{z:.0f})", lv, (x, y, z)))
            key = (name.lower(), round(x, 2), round(y, 2), round(z, 2))
            if key in seen:
                out.append(Finding("placement", "object-stacked-duplicate", name,
                                   f"two at ({x:.1f},{y:.1f},{z:.1f})", lv))
            seen[key] = name
            bottom = box[1]
            # the highest ground under the footprint: a bunker built into a
            # slope is not floating because its centre is on the low side
            gmax = max(at(box[0] + (box[3] - box[0]) * i / 4,
                          box[2] + (box[5] - box[2]) * j / 4)
                       for i in range(5) for j in range(5))
            floaters.append((name, x, z, bottom - gmax, box))

        def supported(x, y, z):
            for name, _t, b, _k in boxes:
                if b[0] - 1 <= x <= b[3] + 1 and b[2] - 1 <= z <= b[5] + 1 \
                        and b[4] >= y - SUPPORT_SLACK and b[1] <= y + SUPPORT_SLACK:
                    return name
            return None

        for name, x, z, gap, box in floaters:
            if gap <= STATIC_FLOAT_METRES:
                continue
            if box[1] - gap < water and box[1] - water < 30.0:
                continue  # over open water, low: on a ship the scene lacks
            under = None
            for oname, _t, b, _k in boxes:
                if oname is name:
                    continue
                if b[0] <= (box[0] + box[3]) / 2 <= b[3] and \
                        b[2] <= (box[2] + box[5]) / 2 <= b[5] and \
                        b[4] >= box[1] - SUPPORT_SLACK and b[1] < box[1]:
                    under = oname
                    break
            if under is None:
                out.append(Finding("placement", "static-floating", name,
                                   f"lowest point {gap:.1f} m above the highest "
                                   f"ground under it at ({x:.0f},{z:.0f})", lv,
                                   (x, box[1], z)))

        # spawners and spawn points
        spawn_checks: list = []   # (finding, the authored object it is about)
        spawn_rows = [("vehicle", s) for s in sc.get("objectSpawns", [])]
        for kind, s in spawn_rows:
            tmpl = s.get("vehicle") or s.get("spawner")
            n_checked += 1
            x, y, z = s["position"]
            cat = (models.get((tmpl or "").lower()) or {}).get("category")
            if abs(x) < 0.01 and abs(z) < 0.01:
                if cat is not None:
                    out.append(Finding("placement", "spawn-at-origin", tmpl, "", lv, (x, y, z)))
                    spawn_checks.append((out[-1], s.get("spawner")))
                continue
            if cat in ("sea",):
                if y < water - 1 or y > water + 15:
                    out.append(Finding("placement", "ship-off-waterline", tmpl,
                                       f"y {y:.1f}, water {water:.1f}", lv, (x, y, z)))
                    spawn_checks.append((out[-1], s.get("spawner")))
                continue
            if cat == "air":
                continue
            g = at(x, z)
            if g < water and y < water + 3:
                continue  # afloat or wading, the sea floor is below it
            dy = y - g
            if dy > FLOAT_METRES and not supported(x, y, z):
                out.append(Finding("placement", "spawn-floating", tmpl,
                                   f"{dy:.1f} m above ground at ({x:.0f},{z:.0f}) "
                                   f"cp {s.get('controlPointName')}", lv, (x, y, z)))
            if dy < -BURY_METRES and cat not in (None,):
                out.append(Finding("placement", "spawn-buried", tmpl,
                                   f"{-dy:.1f} m below ground at ({x:.0f},{z:.0f})", lv, (x, y, z)))
                spawn_checks.append((out[-1], s.get("spawner")))
            elif dy < -BURY_METRES and cat is None and dy < -8:
                out.append(Finding("placement", "marker-below-ground", tmpl,
                                   f"{-dy:.1f} m below ground at ({x:.0f},{z:.0f})", lv, (x, y, z)))
                spawn_checks.append((out[-1], s.get("spawner")))
        for s in sc.get("soldierSpawns", []):
            n_checked += 1
            x, y, z = s["position"]
            g = at(x, z)
            if g < water:
                continue
            dy = y - g
            if dy > 6 and not supported(x, y, z):
                # `SpawnPoint.setSpawnAsParaTroper 1`: a drop point, authored
                # in the air; the soldier spawns falling and opens his
                # parachute (PARA-1)
                para = bool(s.get("paratrooper"))
                out.append(Finding("placement", "soldier-spawn-floating"
                                   + ("-paratrooper" if para else ""), s["name"],
                                   f"{dy:.1f} m above ground at ({x:.0f},{z:.0f})", lv))
            if dy < -3:
                out.append(Finding("placement", "soldier-spawn-buried", s["name"],
                                   f"{-dy:.1f} m below ground at ({x:.0f},{z:.0f})", lv, (x, y, z)))
                spawn_checks.append((out[-1], s["name"]))
        for c in sc.get("controlPoints", []):
            x, y, z = c["position"]
            g = at(x, z)
            if g >= water and (y - g > 10 and not supported(x, y, z)):
                out.append(Finding("placement", "control-point-floating", c["name"],
                                   f"{y - g:.1f} m above ground", lv))

        # Where the position is the level script's own, retail puts the object
        # there too: the engine honours `Object.absolutePosition` as written,
        # with no snap to the terrain. Say so with the script's line.
        mine = [f for f in out if f.level == lv and f.pos is not None and f.audit == "placement"
                and f.cause in ("static-floating", "object-outside-world", "spawn-floating")]
        arc = game.level_archive(sc.get("level", lv)) if (mine or spawn_checks) and game.ok else None
        if spawn_checks and arc is not None:
            named = authored_object_positions(arc)
            for f, obj in spawn_checks:
                where = authored_at(named, obj, f.pos)
                if where:
                    f.cause = f.cause + "-authored"
                    f.detail += f"; authored for {obj} [{where}]"
        if mine and game.ok:
            auth = authored_positions(arc) if arc is not None else {}
            for f in mine:
                x, y, z = f.pos
                src = next((auth[k] for dx in (0, 0.1, -0.1) for dz in (0, 0.1, -0.1)
                            if (k := (round(round(x, 1) + dx, 1),
                                       round(round(-z, 1) + dz, 1))) in auth), None)
                if src is None:
                    continue
                if f.cause == "object-outside-world":
                    # drawn past the heightmap's edge: the terrain wraps
                    # (d85a44f), and the authored height is the wrapped ground
                    off = abs(src[1] - at(x, z))
                    if off <= 2.5:
                        f.cause = "object-outside-world-on-wrapped-terrain"
                        f.detail += (f"; authored y {src[1]:.1f}, wrapped ground "
                                     f"{at(x, z):.1f} [{src[2]}]")
                        continue
                f.cause = f.cause + "-authored"
                f.detail += f"; authored y {src[1]:.1f} [{src[2]}]"
    out.extend(hulls_sunk_in_statics(tree))
    ctx["placement_checked"] = n_checked
    return out


HULL_CENSUS_CHUNK = 10


def hulls_sunk_in_statics(tree: Tree) -> list[Finding]:
    """A placed hull still sunk into the static it stands on after the load
    settle's static rule (`viewer/static-settle.js`, the page's and the room's)
    has placed it: `surveys/census_hulls_on_statics.mjs` runs that rule over the
    tree's levels in node and reports what each hull's hull vertices are left
    into. FHSWEurope Operation Da's P-40 was 0.66 m into its hangar floor (its
    wheels 1.7 m) and flipped onto its nose when entered."""
    import shutil
    import subprocess
    remote = set(tree.remote)
    local = [lv for lv in tree.levels if lv not in remote]
    if shutil.which("node") is None or not local:
        return remote_skipped("placement", tree) if remote else []
    # A few levels to a node process, one process at a time: a level's load is
    # freed with its process, so the census holds one chunk's levels at most,
    # and one bad level costs its chunk, not the pass. One process over all
    # 160 FHSWEurope levels was killed at a 40 GB cap (2026-10-20): sand_dunes'
    # barbed wire at 858 km sized the collision grid to 70 GB, before
    # `viewer/collision-meshes.js` OUT_OF_WORLD came in to 32 km.
    out, rows_by_level = [], {}
    for i in range(0, len(local), HULL_CENSUS_CHUNK):
        chunk = local[i:i + HULL_CENSUS_CHUNK]
        cmd = ["node", str(HERE / "surveys" / "census_hulls_on_statics.mjs"), "--trees", tree.mod_id,
               "--levels", ",".join(chunk), "--json", "-"]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
            report = json.loads(proc.stdout or "{}").get(tree.mod_id, {})
        except (subprocess.TimeoutExpired, json.JSONDecodeError) as exc:
            out.append(Finding("placement", "hull-static-census-failed", ",".join(chunk)[:120],
                               str(exc)[:80]))
            continue
        rows_by_level.update(report.get("rows", {}))
    for lv, rows in rows_by_level.items():
        for r in rows:
            if r.get("residual", 0) > 0.05:
                x, y, z = r["at"]
                out.append(Finding("placement", "hull-sunk-in-static", r["hull"],
                                   f"hull {r['residual']:.2f} m into {', '.join(r['statics'])} after the "
                                   f"settle (placed {r['sunk']:.2f} m in) at ({x:.0f},{z:.0f})", lv,
                                   (x, y, z), severity="major"))
    return out


# ---------------------------------------------------------------------------
# audit 3: sound
# ---------------------------------------------------------------------------

def sound_coverage(tree: Tree, table: dict) -> dict:
    """What the viewer plays for each template, keyed lower-case: the shared
    table, with every level's own `scene.sounds.vehicles` record merged in.

    The viewer reads a level's record ahead of the shared table. A template a
    level ships for itself (Operation Kikusui's `Lion45+10000`, and its ships'
    guns) is covered by that record and never listed in the table. The merge
    keeps the table's own entries untouched.
    """
    coverage = {k: dict(v) for k, v in table.items()}
    for lv in tree.levels:
        try:
            with open(tree.maps / lv / "scene.json") as fh:
                sc = json.load(fh)
        except Exception:
            continue
        for v in sc.get("sounds", {}).get("vehicles", []) or []:
            have = coverage.setdefault(v["template"].lower(), {
                "template": v["template"], "layers": [], "weapons": []})
            if not have.get("layers") and v.get("layers"):
                have["layers"] = v["layers"]
            have["weapons"] = list(have.get("weapons") or []) + list(v.get("weapons") or [])
    return coverage


def handweapon_names(tree: Tree) -> set[str]:
    """Lower-cased names `weapons.json` holds. A hand weapon's report (a kit's
    bayonet, a scold) is its own entry there, not a vehicle's: the viewer
    plays it from there, so the vehicle table is not its record."""
    path = tree.models / "sounds" / "weapons.json"
    if not path.is_file():
        return set()
    with open(path) as fh:
        return {k.lower() for k in json.load(fh).get("weapons", {})}


def audit_sound(tree: Tree, game: Game, ctx: dict) -> list[Finding]:
    out: list[Finding] = []
    table_path = tree.maps / "_shared" / "vehicle-sounds.json"
    table = {}
    if table_path.is_file():
        # Its repeated parts are written once (shared_parts.py).
        for v in read_packed(table_path).get("vehicles", []):
            table[v["template"].lower()] = v
    shared = tree.maps / "_shared"
    coverage = sound_coverage(tree, table)
    handweapons = handweapon_names(tree)

    def check_layers(owner, layers, where):
        for ly in layers or []:
            f = ly.get("file")
            if not f:
                continue
            p = (tree.maps / "x" / f)  # level-relative: ../_shared/sounds/a.mp3
            p = Path(os.path.normpath(str(p)))
            if not p.is_file():
                out.append(Finding("sound", "layer-file-missing", owner,
                                   f"{where}: {f}"))

    for v in table.values():
        check_layers(v["template"], v.get("layers"), "engine")
        for w in v.get("weapons", []):
            check_layers(v["template"], w.get("layers"), "weapon " + str(w.get("fireArms")))
    for lv in tree.levels:
        try:
            sc = json.load(open(tree.maps / lv / "scene.json"))
        except Exception:
            continue
        for v in sc.get("sounds", {}).get("vehicles", []) or []:
            for ly in v.get("layers") or []:
                f = ly.get("file")
                if f and not Path(os.path.normpath(str(tree.maps / lv / f))).is_file():
                    out.append(Finding("sound", "layer-file-missing", v["template"],
                                       f"engine {f}", lv))
            for w in v.get("weapons", []):
                for ly in w.get("layers") or []:
                    f = ly.get("file")
                    if f and not Path(os.path.normpath(str(tree.maps / lv / f))).is_file():
                        out.append(Finding("sound", "layer-file-missing", v["template"],
                                           f"weapon {f}", lv))
        for key in ("ambient",):
            a = sc.get("sounds", {}).get(key)
            if a and a.get("file") and \
                    not Path(os.path.normpath(str(tree.maps / lv / a["file"]))).is_file():
                out.append(Finding("sound", "ambient-file-missing", a["file"], "", lv))
        for a in sc.get("sounds", {}).get("areas", []) or []:
            f = a.get("file")
            if f and not Path(os.path.normpath(str(tree.maps / lv / f))).is_file():
                out.append(Finding("sound", "area-file-missing", f, a.get("name", ""), lv))

    if not game.ok:
        ctx["sound_note"] = "game archives absent: engine/weapon walk skipped"
        return out
    import extract_map as em
    from bf42.level import parse_sound_scripts
    import extract_vehicle_sounds as evs
    from extract_models import discover_levels, spawned_templates
    lib = game.library()
    spawned = spawned_templates(discover_levels(game.chain))
    templates = evs.vehicle_templates(game.objects, lib, spawned)
    # templates the baked levels place (level-own ones are not in the library)
    level_templates: set[str] = set()
    for lv in tree.levels:
        try:
            sc = json.load(open(tree.maps / lv / "scene.json"))
        except Exception:
            continue
        for s in sc.get("objectSpawns", []):
            if s.get("vehicle"):
                level_templates.add(s["vehicle"])
    names = {t.lower(): t for t in templates}
    for t in level_templates:
        if lib.objects.get(t.lower()) is not None:
            names.setdefault(t.lower(), t)
    # the hulls a spawner holds in a baked glb, read off the glbs rather than
    # through the extractor's own template walk (Wake's Daihatsus, Tarawa's
    # spawner-held planes had no engine sound)
    held = audit_bake.held_hulls(tree)
    for h in held:
        t = lib.objects.get(h)
        if t is not None:
            names.setdefault(h, t.name)
    ctx["sound_templates"] = len(names)
    ctx["sound: held hulls"] = len(held)

    # independent oracle: every sound script bound anywhere in the install's
    # objects archives, by (kind, template name), read straight off the .con
    # files rather than through the template tree the extractor walks.
    bound_anywhere: dict[tuple[str, str], list[tuple[str, str]]] = \
        collections.defaultdict(list)
    for n in game.objects.names():
        if not n.lower().endswith(".con"):
            continue
        try:
            text = game.objects.read(n).decode("latin-1")
        except Exception:
            continue
        if "loadsoundscript" not in text.lower():
            continue
        for nm, (kind, path) in parse_sound_scripts(text).items():
            bound_anywhere[(kind, nm)].append((n, em.resolve_ssc_path(n, path)))

    sounds = evs.load_sources(game.game_dir, game.mod).sounds

    def read_script(path):
        hit = game.objects.find(path)
        return game.objects.read(hit).decode("latin-1") if hit else None

    def script_state(path: str, firing: bool = False, engine: bool = False) -> str:
        """absent | no-patch | silent | samples-missing | ok"""
        text = read_script(path)
        if text is None:
            return "absent"
        from bf42.level import parse_ssc
        patches = parse_ssc(text, level=em.VEHICLE_SOUND_LEVEL,
                            include=read_script, source=path)
        samples = [sm for p in patches for sm in p.samples]
        if engine:
            # an Engine is a single-patch object: only patch 0 plays
            samples = list(patches[0].samples) if patches else []
        if firing and samples:
            samples = list(em._firing_patch(patches, release=False)) or samples
        if not samples:
            return "no-patch"
        real = [sm for sm in samples
                if "silence" not in str(sm.file).lower()]
        if not real:
            return "silent"
        if not any(em.resolve_sound(sm.file, None, sounds) for sm in real):
            return "samples-absent"
        return "ok"

    def tree_nodes(root):
        seen, queue, nodes = set(), [root], []
        while queue:
            node = queue.pop()
            k = node.name.lower()
            if k in seen:
                continue
            seen.add(k)
            nodes.append(node)
            for ref in node.children:
                c = em._child_template(lib, ref)
                if c is not None:
                    queue.append(c)
        return nodes

    state_cache: dict[str, str] = {}

    def state(path, firing=False, engine=False):
        key = (path, firing, engine)
        if key not in state_cache:
            state_cache[key] = script_state(path, firing, engine)
        return state_cache[key]

    for low, name in sorted(names.items()):
        root = lib.objects.get(low)
        if root is None:
            continue
        nodes = tree_nodes(root)
        engines = [n for n in nodes if n.kind.lower() == "engine"]
        guns = [n for n in nodes if n.kind.lower() == "firearms"]
        entry = coverage.get(low)
        has_layers = bool(entry and entry.get("layers"))
        if engines and not has_layers:
            bindings = []
            for n in engines:
                rows = bound_anywhere.get(("engine", n.name.lower()), [])
                # names repeat across folders (`carrierEngine`): the binding
                # that counts is the one in the file that declared the node
                own = [p for c, p in rows if c.lower() == (n.source or "").lower()]
                bindings += own or [p for _c, p in rows]
            if not bindings:
                out.append(Finding("sound", "engine-without-script", name,
                                   f"{len(engines)} Engine node(s), no loadSoundScript "
                                   "binds any of them"))
            else:
                states = {state(b, engine=True) for b in bindings}
                if "ok" in states and low in held:
                    out.append(Finding("sound", "held-hull-engine-not-in-table", name,
                                       f"held by a spawner on {held[low]}; "
                                       + "; ".join(sorted(set(bindings))[:2]),
                                       held[low] if held[low] in tree.levels else "",
                                       severity="major",
                                       owning_script="extract_vehicle_sounds.py (step levels)"))
                elif "ok" in states:
                    out.append(Finding("sound", "engine-script-ok-but-no-layers",
                                       name, "; ".join(sorted(set(bindings))[:2])))
                else:
                    out.append(Finding("sound", "engine-script-unusable-in-install",
                                       name, f"{sorted(states)}: "
                                       + "; ".join(sorted(set(bindings))[:2])))
        got = {w["fireArms"].lower(): (w.get("script") or "").lower()
               for w in (entry or {}).get("weapons", [])}
        for g in guns:
            rows = bound_anywhere.get(("firearms", g.name.lower()), [])
            if g.name.lower() in got:
                # In the table, but under whose script? A gun that binds a
                # usable one and is listed with another plays something else
                # for a report: its round's fly-by, when the walk lost the
                # gun's own (FHSW's stationary MG42 on Berlin).
                theirs = sorted({p for _c, p in rows})
                if (theirs and got[g.name.lower()] not in {p.lower() for p in theirs}
                        and any(state(p, True) == "ok" for p in theirs)):
                    out.append(Finding("sound", "weapon-in-table-under-another-script",
                                       name, f"{g.name}: table {got[g.name.lower()]}, "
                                       f"bound {theirs[0]}"))
                continue
            if g.name.lower() in handweapons:
                continue
            own = [p for c, p in rows if c.lower() == (g.source or "").lower()]
            bindings = own or [p for _c, p in rows]
            if not bindings:
                continue
            sts = {state(b, True) for b in bindings}
            if "ok" in sts:
                out.append(Finding("sound", "weapon-script-ok-but-not-in-table",
                                   name, f"{g.name}: {bindings[0]}"))
            elif sts <= {"silent"}:
                continue
            else:
                out.append(Finding("sound", "weapon-script-unusable-in-install",
                                   name, f"{g.name} {sorted(sts)}"))
    # promoted census_vehicle_weapon_sounds.py, and the round and level
    # sound coverage (audit_bake.py)
    out += audit_bake.weapon_sound_findings(lib, game.objects, sounds, sorted(names.values()),
                                            coverage, handweapons, Finding)
    out += audit_bake.round_manifest_findings(tree, lib, Finding)
    out += audit_bake.motor_one_shot_findings(tree, lib, game.objects, sounds, Finding)
    out += audit_bake.level_sound_findings(tree, game, Finding, sounds)
    return out


# ---------------------------------------------------------------------------
# audit 4: models and rigs
# ---------------------------------------------------------------------------

NEEDED_CLIPS = ("fire", "reload", "idle")


def hud_file_names(tree: Tree) -> set[str]:
    """Lower-cased file names of the tree's hud pack and every pack it
    inherits (`pack.json` `inherits`: a pack holds only what differs)."""
    names: set[str] = set()
    cur = tree.mod_id
    for _ in range(6):
        d = (VIEWER / "maps" / "_shared" / "hud") if cur == "bf1942" \
            else VIEWER / "maps" / "mods" / cur / "_shared" / "hud"
        if d.is_dir():
            names |= {p.name.lower() for p in d.iterdir()}
        pj = d / "pack.json"
        if not pj.is_file():
            break
        nxt = json.load(open(pj)).get("inherits")
        if not nxt or nxt == cur:
            break
        cur = nxt.lower()
    return names


def declared_minimap_icons(game) -> set[str]:
    """Template names (lower) with a `setMinimapIcon` in their own block."""
    out: set[str] = set()
    for n in game.objects.names():
        if not n.lower().endswith(".con"):
            continue
        text = game.objects.read(n).decode("latin-1")
        if "minimapicon" not in text.lower():
            continue
        name = None
        for line in text.splitlines():
            m = re.match(r"\s*objecttemplate\.(create|activesafe)\s+(\S+)\s+(\S+)",
                         line, re.IGNORECASE)
            if m:
                name = m.group(3).lower()
            elif name and re.match(
                    r'\s*objecttemplate\.setminimapicon\s+"?[^"\s]', line,
                    re.IGNORECASE):
                out.add(name)
    return out


def _missing_geometry(tree: Tree, entry: dict) -> list[str]:
    try:
        r = json.load(open(tree.models / entry["report"]))
    except Exception:
        return []
    return list(r.get("missingGeometryTemplates") or []) + \
        list(r.get("missingMeshFiles") or [])


# The eye-to-grip check of a stick-with-hands cockpit (ledger CVM-4). Measured
# over every Forgotten Hope aircraft that draws the mesh (pivot to eye in the
# aircraft frame): 0.27-0.42 ahead, 0.35-0.42 below, nearest stick-mesh point
# 0.11-0.23, top 0.08-0.12 below the eye. A template far from its mesh
# family's median is an authoring outlier worth a look or a deliberate
# deviation (`bf42/cockpit_overrides.py`).


def _m_local(n):
    x, y, z, w = n.get("rotation", [0, 0, 0, 1])
    sx, sy, sz = n.get("scale", [1, 1, 1])
    t = n.get("translation", [0, 0, 0])
    r = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
         [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
         [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]
    sc = (sx, sy, sz)
    return [[r[i][j] * sc[j] for j in range(3)] + [t[i]] for i in range(3)] \
        + [[0, 0, 0, 1]]


def _m_mul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(4)) for j in range(4)]
            for i in range(4)]


def _glb_walk(doc: dict):
    """(index, world matrix, node, ancestors-with-rig) down the first scene."""
    nodes = doc["nodes"]
    ident = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]

    def rec(i, parent, rig):
        node = nodes[i]
        world = _m_mul(parent, _m_local(node))
        yield i, world, node, rig
        for c in node.get("children", []):
            yield from rec(c, world, rig)

    for r in doc["scenes"][0]["nodes"]:
        yield from rec(r, ident, None)


def cockpit_grip(base_doc: dict, cockpit_doc: dict) -> dict | None:
    """Where a pilot's stick sits against his eye, or None when this
    template has no stick-with-hands to measure.

    `eye` is the pilot's Camera of the ordinary export; `pivot` the outermost
    stick RotationalBundle (pitch or roll input) of the cockpit export, and the
    box is the union of the meshes under it. Only a mesh that wears a hand,
    sleeve or glove texture counts: a bomber's horn or a transport's wheel is
    a different mesh family with its own distances.
    """
    root = base_doc["nodes"][base_doc["scenes"][0]["nodes"][0]].get("name")
    eye = None
    for _i, w, n, _r in _glb_walk(base_doc):
        ex = n.get("extras") or {}
        if ex.get("templateKind") == "Camera" and ex.get("cameraView") is not None \
                and ex.get("control") == root:
            eye = (w[0][3], w[1][3], w[2][3])
            break
    if eye is None:
        return None
    nodes = cockpit_doc["nodes"]
    pivot = None
    stamp = None
    lo = [math.inf] * 3
    hi = [-math.inf] * 3
    handed = False
    sig_lo = [math.inf] * 3
    sig_hi = [-math.inf] * 3
    inside: set[int] = set()
    for i, w, n, _r in _glb_walk(cockpit_doc):
        ex = n.get("extras") or {}
        axes = ((ex.get("rig") or {}).get("axes") or {}).values()
        if pivot is None and ex.get("control") == root and any(
                a.get("input") in ("c_PIPitch", "c_PIRoll") for a in axes):
            pivot = (w[0][3], w[1][3], w[2][3])
            stamp = ex.get("cockpitOverride")
            mark = [i]
            while mark:
                k = mark.pop()
                inside.add(k)
                mark.extend(nodes[k].get("children", []))
        if i in inside and "mesh" in n:
            for prim in cockpit_doc["meshes"][n["mesh"]]["primitives"]:
                acc = cockpit_doc["accessors"][prim["attributes"]["POSITION"]]
                for k in range(3):
                    sig_lo[k] = min(sig_lo[k], acc["min"][k])
                    sig_hi[k] = max(sig_hi[k], acc["max"][k])
                for a in (acc["min"][0], acc["max"][0]):
                    for b in (acc["min"][1], acc["max"][1]):
                        for c in (acc["min"][2], acc["max"][2]):
                            for k in range(3):
                                v = w[k][0] * a + w[k][1] * b + w[k][2] * c + w[k][3]
                                lo[k] = min(lo[k], v)
                                hi[k] = max(hi[k], v)
                mat = (cockpit_doc.get("materials") or [{}])[prim["material"]] \
                    if "material" in prim else {}
                tex = (mat.get("pbrMetallicRoughness") or {}).get("baseColorTexture")
                if tex is not None:
                    t = cockpit_doc["textures"][tex["index"]]
                    src = t.get("source", (t.get("extensions") or {}).get(
                        "EXT_texture_webp", {}).get("source"))
                    if src is not None:
                        img = cockpit_doc.get("images", [])[src]
                        label = str(img.get("name") or img.get("uri") or "").lower()
                        handed = handed or any(
                            k in label for k in ("hand", "britt", "arm"))
    if pivot is None or not handed or lo[0] == math.inf:
        return None
    near = [min(max(eye[k], lo[k]), hi[k]) for k in range(3)]
    return {"ahead": eye[2] - pivot[2], "below": eye[1] - pivot[1],
            "near": math.dist(near, eye), "top_above_eye": hi[1] - eye[1],
            "override": stamp,
            # the mesh itself: same file, same local box, whatever its name
            "family": tuple(round(v, 2) for v in (*sig_lo, *sig_hi))}


def grip_findings(tree: "Tree", entries: list[dict]) -> list["Finding"]:
    """Sticks far from the grip position the rest of their mesh family has,
    and every deviation that moved one back.

    A family is the set of aircraft that draw one stick-with-hands mesh (same
    file, so same local box). A member is an outlier when its pivot is more
    than 0.20 m ahead or 0.15 m below off the family median (FH's family of
    28: 0.27-0.42 ahead, 0.35-0.42 below), or its top reaches the eye line.
    Families under four members have no consensus and are not judged. An
    outlier is `minor` (a lead, not a failure: another mesh family's authored
    distances are another aircraft's business); a deviation that put one in
    band is `info` and accepted with its ledger evidence.
    """
    grips: dict[str, dict] = {}
    for entry in entries:
        if entry.get("category") != "air" or not entry.get("cockpit") \
                or not entry.get("glb"):
            continue
        base_p = tree.models / entry["glb"]
        cock_p = tree.models / entry["cockpit"]
        if not (base_p.is_file() and cock_p.is_file()):
            continue
        try:
            grip = cockpit_grip(read_glb(base_p)[0], read_glb(cock_p)[0])
        except (ValueError, KeyError, IndexError, json.JSONDecodeError):
            continue
        if grip is not None:
            grips[entry["name"]] = grip
    families: dict[tuple, list[str]] = collections.defaultdict(list)
    for name, grip in grips.items():
        families[grip["family"]].append(name)
    out: list[Finding] = []
    for members in families.values():
        if len(members) < 4:
            continue
        ahead = sorted(grips[m]["ahead"] for m in members)[len(members) // 2]
        below = sorted(grips[m]["below"] for m in members)[len(members) // 2]
        for name in sorted(members):
            grip = grips[name]
            off = (abs(grip["ahead"] - ahead) > 0.20
                   or abs(grip["below"] - below) > 0.15
                   or grip["top_above_eye"] >= 0)
            detail = (f"stick pivot {grip['ahead']:.2f} m ahead of and "
                      f"{grip['below']:.2f} m below the eye, nearest point "
                      f"{grip['near']:.2f} m, top {grip['top_above_eye']:+.2f} m "
                      f"vs the eye; family of {len(members)} on this mesh: "
                      f"median {ahead:.2f} ahead, {below:.2f} below")
            stamp = grip["override"]
            if stamp and not off:
                out.append(Finding(
                    "models", "cockpit-stick-deviation-applied", name, detail,
                    severity="info",
                    accepted=f"{stamp.get('ledger') or 'ledger CVM-4'}: "
                             f"{stamp.get('reason', '')}; authored "
                             f"{stamp.get('original')} -> {stamp.get('applied')}"))
            elif off:
                out.append(Finding(
                    "models", "cockpit-stick-out-of-band", name, detail,
                    severity="minor",
                    owning_script="extract_models.py --cockpit "
                                  "(bf42/cockpit_overrides.py)"))
    return out


def level_paint_findings(tree: Tree, game: Game) -> list[Finding]:
    """A baked level that reads a texture of an arms rig, or of anything else
    the page mounts on a soldier (his third-person body, the weapon in its
    hand, his kit's worn parts and pickup mesh) or draws in the world (a
    pad's vehicle, a deployed weapon, a CTF flag, a vehicle's interior, an
    effect), from one of its `textureManager.alternativePath` folders, where
    `viewmodels/skins.json` does not hand the page that file: the model is
    drawn in the mod's own paint (Battle of Foy's gloved hands drawn bare, its
    winter uniforms summer ones, Aberdeen's Willys interior without its
    `texture/Africa` copy). The install decides what a level reads
    (`extract_viewmodel.expected_level_skins`)."""
    vm_dir = tree.models / "viewmodels"
    maps_file = tree.maps / "maps.json"
    if not game.ok or not maps_file.is_file() \
            or not (vm_dir.is_dir() or (tree.models / "poses").is_dir()):
        return []
    import extract_viewmodel as ev
    from extract_models import build_pools
    # A pool of its own: mounting the level archives must not move what the
    # other audits resolve.
    _meshes, textures, _objects, _game = build_pools(game.chain, [])
    # A remote-only level's pads and interiors are read from its scene glb:
    # not checkable here (its published paint is what extract_viewmodel keeps).
    remote = set(tree.remote)
    maps = [m for m in json.load(open(maps_file))
            if ev.level_dir_name(m) in tree.levels and ev.level_dir_name(m) not in remote]
    world: dict[str, set[str]] = {}
    expected = ev.expected_level_skins(
        vm_dir, maps, game_dir=game.game_dir, mod=game.mod, chain=game.chain,
        textures=textures, world=world)
    have = {}
    if (vm_dir / ev.SKIN_INDEX).is_file():
        have = json.load(open(vm_dir / ev.SKIN_INDEX)).get("levels", {})
    # Which finding an image is: the arms rigs' own, a soldier's (or a pad
    # vehicle's), or only something drawn in the world (a deployed weapon, a
    # flag, a vehicle's interior, an effect: `world-level-paint-missing`).
    on_rigs = {name.lower() for name in ev.rig_images(ev.inherited_rig_dirs(vm_dir))}
    on_soldiers = {name.lower() for name in ev.painted_images(vm_dir)}
    out = []
    for key, row in sorted(expected.items()):
        got = have.get(key) or {}
        if got and not (vm_dir / str(got.get("file", ""))).is_file():
            out.append(Finding("models", "viewmodel-level-paint-file-missing",
                               str(got.get("file")), level=key,
                               owning_script="extract_viewmodel.py"))
            continue
        for image, entry in sorted(row["textures"].items()):
            if (got.get("textures") or {}).get(image) != entry:
                low = image.lower()
                kind = ("viewmodel-level-paint-missing" if low in on_rigs
                        else "world-level-paint-missing"
                        if low not in on_soldiers and low in world.get(key, ())
                        else "soldier-level-paint-missing")
                out.append(Finding("models", kind, image, entry, level=key,
                                   owning_script="extract_viewmodel.py "
                                                 "--level-skins-only"))
    return out + (remote_skipped("models", tree) if remote else [])


NEVER_ANIMATED_PREFIX = "no animation state in the chain or the level names it"


def unanimated_rigs(vm_dir: Path) -> dict[str, str]:
    """Lower-cased `<Soldier>__<Weapon>` -> why, for the rigs of weapons the
    mod animates nowhere: `extract_viewmodel.py`'s `unanimated.json`, and the
    pairs the kit poses beside it record the same way (`poses-matrix.json`
    rows whose `absent` is `extract_pose.never_animated`'s), so a tree
    whose rigs predate the companion file is read right too."""
    found: dict[str, str] = {}
    try:
        rows = json.loads((vm_dir / "unanimated.json").read_text())
    except (OSError, ValueError):
        rows = []
    for row in rows if isinstance(rows, list) else []:
        if isinstance(row, dict) and row.get("soldier") and row.get("weapon"):
            found[f"{row['soldier']}__{row['weapon']}".lower()] = str(
                row.get("reason") or NEVER_ANIMATED_PREFIX)
    try:
        matrix = json.loads((vm_dir.parent / "poses" / "poses-matrix.json").read_text())
    except (OSError, ValueError):
        matrix = {}
    for row in (matrix.get("pairs") or []) if isinstance(matrix, dict) else []:
        absent = str(row.get("absent") or "") if isinstance(row, dict) else ""
        if absent.startswith(NEVER_ANIMATED_PREFIX):
            found.setdefault(f"{row.get('soldier')}__{row.get('weapon')}".lower(), absent)
    return found


def kit_pickup_findings(kit: dict, on_disk) -> list[Finding]:
    """A kits.json row's pickup mesh: the kit a soldier who dies on foot
    leaves on the ground (KITDROP-1, KITDROP-2), which the map page draws
    from `pickup.glb`. A row naming a glb that is not on disk is a dropped
    kit drawn as nothing.

    A row naming a pickup geometry with no glb at all is the `kits` audit's
    (`audit_play`, per exported level, the level's own copy's bag over the
    kit's): it asks the level's load whether the geometry is declared and its
    mesh shipped, so a bag retail draws nothing for either (GEO-1) is
    accepted there and a bag the extractor failed is `kit-pickup-not-built`.
    This check reported both as one major row (`kit-pickup-not-exported`,
    FHSWEurope's 18 until 2026-10-21, every one of them the mod's data)."""
    pickup = kit.get("pickup") or {}
    glb = pickup.get("glb")
    if glb and glb not in on_disk:
        return [Finding("models", "kit-pickup-glb-missing", kit["template"], glb)]
    return []


def tree_has_seat(lib, name: str) -> bool | None:
    """Whether the template's own tree, as the chain declares it, holds an
    EntryPoint or a SeatObject anywhere (`assemble.py` builds seats from
    those two). None when the chain does not declare the template."""
    root = lib.objects.get(name.lower()) if lib is not None else None
    if root is None:
        return None
    seen, stack = set(), [root]
    while stack:
        t = stack.pop()
        key = t.name.lower()
        if key in seen:
            continue
        seen.add(key)
        if t.kind.lower() in ("entrypoint", "seatobject"):
            return True
        for c in t.children:
            child = lib.objects.get(c.template.lower())
            if child is not None:
                stack.append(child)
    return False


def _bolt_rifle_no_bolt_clip(ws: dict, clips: dict) -> bool:
    """A bolt-lipped rifle that never got its bolt cycle: muzzle velocity >=
    150 m/s, the fire clip's `returnTo` is a bolt state (FH's
    `Ub_StandBoltOperate<W>`), and the viewmodel carries no `bolt` clip.
    Knives, mines, deploy items, revolvers and semi-autos never meet all of
    those (low muzzle velocity, or a pose/stand `returnTo`), so they are not
    flagged. The data conditions therefore replace the old name match.
    """
    return (
        (ws.get("velocity") or 0) >= 150
        and "bolt" in str((clips.get("fire") or {}).get("returnTo") or "").lower()
        and "bolt" not in clips
    )


def audit_models(tree: Tree, game: Game, ctx: dict) -> list[Finding]:
    out: list[Finding] = []
    mp = tree.models / "models.json"
    if not mp.is_file():
        return [Finding("models", "no-models-json", str(mp))]
    entries = json.load(open(mp))
    ctx["models"] = len(entries)
    on_disk = {p.name for p in tree.models.glob("*.glb")}
    listed = set()
    hud = tree.maps / "_shared" / "hud"
    hud_files = hud_file_names(tree)
    thumbs = tree.models / "thumbs"
    thumb_files = {p.name for p in thumbs.iterdir()} if thumbs.is_dir() else set()
    icons = {}
    mi = hud / "minimap-icons.json"
    if mi.is_file():
        icons = json.load(open(mi))
    level_icons = {}
    mli = hud / "minimap-level-icons.json"
    if mli.is_file():
        for lvl in json.load(open(mli)).values():
            level_icons.update({k.lower(): v for k, v in lvl.items()})

    declared_icons = declared_minimap_icons(game) if game.ok else None
    placed: set[str] = set()
    # The hulls a level actually spawns. A template a level names only as a
    # soldier-spawn carrier (`vehicleSoldierSpawns`) is never a hull anyone
    # drives or sails there: FHSW Rheinuebung-1941's ShipSoldierSpawnDoorNN,
    # a held 3 m box whose seats put soldiers aboard (2026-10-21).
    spawned_hulls: set[str] = set()
    for lv in tree.levels:
        try:
            sc = json.load(open(tree.maps / lv / "scene.json"))
        except Exception:
            continue
        for row in sc.get("objectSpawns", []) + sc.get("vehicleSoldierSpawns", []):
            if row.get("vehicle"):
                placed.add(row["vehicle"].lower())
        for row in sc.get("objectSpawns", []):
            if row.get("vehicle"):
                spawned_hulls.add(row["vehicle"].lower())
    def in_hud(stem: str) -> bool:
        stem = stem.lower()
        return f"{stem}.png" in hud_files or any(
            f.endswith(f"_{stem}.png") for f in hud_files)

    cats = collections.Counter(e.get("category") for e in entries)
    ctx["categories"] = dict(cats)
    # A run-scoped pass (`--since`) checks the entries its levels place and the
    # ones whose glb or report it wrote; the registry checks below (files on
    # disk, thumbs) still cover every entry, which is set arithmetic.
    checked = entries
    if tree.since is not None:
        checked = [e for e in entries if e["name"].lower() in placed
                   or any(e.get(k) and tree.touched(tree.models / e[k]) for k in ("glb", "report"))]
        ctx["models: entries checked"] = f"{len(checked)} (placed by the scope or written since)"
    for e in entries:
        listed.add(e.get("glb"))
        for v in e.get("variants", []) or []:
            listed.add(v["glb"])
    for e in checked:
        name = e["name"]
        for v in e.get("variants", []) or []:
            listed.add(v["glb"])
            if v["glb"] not in on_disk:
                out.append(Finding("models", "variant-glb-missing", name, v["glb"]))
        listed.add(e.get("glb"))
        if e.get("glb") and e["glb"] not in on_disk:
            out.append(Finding("models", "glb-missing", name, e["glb"]))
        th = e.get("thumb")
        if not th:
            out.append(Finding("models", "thumb-not-listed", name,
                               e.get("category", "")))
        elif th.split("/")[-1] not in thumb_files:
            out.append(Finding("models", "thumb-file-missing", name, th))
        cat = e.get("category")
        if cat in ("land", "air", "sea", "emplacement") and not e.get("triangles") \
                and _missing_geometry(tree, e):
            missing = _missing_geometry(tree, e)
            undeclared = game.ok and all(
                _geometry_undeclared(game, g) for g in missing)
            cause = (f"{cat}-model-draws-nothing-geometry-undeclared"
                     if undeclared else f"{cat}-model-draws-nothing")
            out.append(Finding("models", cause, name,
                               "0 triangles; the geometry templates its tree "
                               "names are not declared: "
                               + ", ".join(_missing_geometry(tree, e)[:3])))
        rep = None
        rp = tree.models / (e.get("report") or "")
        if e.get("report") and rp.is_file():
            try:
                rep = json.load(open(rp))
            except Exception:
                rep = None
        if cat in ("land", "air", "sea", "emplacement") and rep:
            if not rep.get("seats"):
                # a mount that only rides on a host vehicle has no seat of
                # its own; one a level places by itself must have one
                cause = f"{cat}-no-seats" if name.lower() in placed \
                    else f"{cat}-no-seats-never-placed"
                if cause.endswith("-no-seats") and game.ok \
                        and tree_has_seat(game.library(), name) is False:
                    cause += "-authored"
                out.append(Finding("models", cause, name))
            if not rep.get("fireArms") and cat == "emplacement":
                out.append(Finding("models", "emplacement-no-weapon", name))
            if rep.get("fireArms") and not any(
                    (f.get("soundScript") or f.get("sound") or f.get("projectile"))
                    for f in rep["fireArms"] if isinstance(f, dict)) and False:
                pass
        if cat in ("land", "air", "sea") and name.lower() in spawned_hulls \
                and not (rep or {}).get("collisionParts"):
            # Nothing in its tree can move it (no Engine, Spring, Wing or
            # FloatingBundle): a seat a level stands somewhere, which nobody
            # drives in retail either (GCMOD Endor's Lift_Cabine, a lift's
            # cabin with three seats and a HUD).
            moves = any(re.search(r"\((Engine|Spring|Wing|FloatingBundle)\)", str(row))
                        for row in (rep or {}).get("partTree") or [])
            out.append(Finding("models", f"{cat}-no-collision" + ("" if moves or not rep else "-immobile"), name))
        if cat in ("land", "air", "sea", "emplacement"):
            icon = e.get("vehicleIcon")
            low = name.lower()
            if low not in icons and low not in level_icons:
                if declared_icons is None or low in declared_icons:
                    out.append(Finding("models", "minimap-icon-declared-not-shipped",
                                       name, cat))
            else:
                ic = icons.get(low) or level_icons.get(low)
                stem = (ic or {}).get("icon") if isinstance(ic, dict) else ic
                # `setMinimapIcon 0` (SS_Bdoor) declares no icon at all
                if stem and str(stem).strip() not in ("0", "") and not in_hud(str(stem)):
                    leaf = str(stem).replace("\\", "/").rsplit("/", 1)[-1].rsplit(".", 1)[0].lower()
                    absent = game.ok and leaf not in game.menu_basenames()
                    out.append(Finding("models", "minimap-icon-absent-from-install" if absent
                                       else "minimap-icon-file-missing", name, str(stem)))
    out.extend(grip_findings(tree, checked))
    # files on disk that no entry lists (sibling variants are listed by entry)
    # `Animated<Nation>Flag.glb` and `FlagPole.glb` are the capture-the-flag
    # props `ctf-page.js` fetches by name (FLAG_MODELS, FLAG_POLE), not
    # catalogue templates.
    extra = sorted(n for n in on_disk
                   if n not in listed and ".kit." not in n and ".fp." not in n
                   and ".pose." not in n and not n.endswith(".wreck.glb")
                   and ".cockpit" not in n
                   and not re.fullmatch(r"Animated\w+Flag\.glb|FlagPole\.glb", n))
    for n in extra[:200]:
        out.append(Finding("models", "glb-on-disk-not-in-manifest", n))
    # thumbnails with no entry (the 727 vs 725 question)
    thumb_listed = {e["thumb"].split("/")[-1] for e in entries if e.get("thumb")}
    for t in sorted(thumb_files - thumb_listed):
        out.append(Finding("models", "thumb-without-entry", t))
    # the 727-vs-thumbs gap: entries sharing a thumb
    dup = collections.Counter(e.get("thumb") for e in entries if e.get("thumb"))
    for t, n in dup.items():
        if n > 1:
            users = [e["name"] for e in entries if e.get("thumb") == t]
            out.append(Finding("models", "entries-share-a-thumb", t,
                               ", ".join(users)))

    # kits and viewmodels
    kp = tree.models / "kits.json"
    vm_dir = tree.models / "viewmodels"
    vm_index = set()
    if (vm_dir / "index.json").is_file():
        # Rig files plus painted `pairs` rows: a pair served by another
        # soldier's rig painted (bf1942-rig-index/2) has its viewmodel.
        from bf42.glbstore import rig_pair_stems  # noqa: PLC0415
        vm_index = {n.lower() for n in rig_pair_stems(json.load(open(vm_dir / "index.json")))}
    if kp.is_file():
        kits = json.load(open(kp)).get("kits", [])
        ctx["kits"] = len(kits)
        for kit in kits:
            out.extend(kit_pickup_findings(kit, on_disk))
            for w in kit.get("worn", []) or []:
                if w.get("glb") and w["glb"] not in on_disk:
                    out.append(Finding("models", "kit-worn-glb-missing",
                                       kit["template"], w["glb"]))
                if w.get("texturesMissing"):
                    out.append(Finding("models", "kit-worn-textures-missing",
                                       kit["template"],
                                       ",".join(w["texturesMissing"][:3])))
            for s in kit.get("soldiers", []) or []:
                for it in kit.get("items", []) or []:
                    t = it["template"]
                    if t.lower().startswith("random"):
                        continue
                    if f"{s}__{t}".lower() not in vm_index:
                        out.append(Finding("models", "kit-item-no-viewmodel",
                                           kit["template"], f"{s}__{t}"))
    # viewmodel rigs
    if vm_dir.is_dir():
        never = unanimated_rigs(vm_dir)
        for p in sorted(vm_dir.glob("*.report.json")):
            if not tree.touched(p):
                continue   # a run-scoped pass reads the rig reports it wrote
            try:
                r = json.load(open(p))
            except Exception:
                continue
            clips = r.get("clips", {})
            nm = p.name[: -len(".fp.report.json")]
            # A rig of a weapon the mod animates nowhere has no clip and no
            # arms by the mod's data, as the game shows none: one accepted
            # row, not a missing-clip major and a no-arms blocker.
            why = never.get(nm.lower())
            if why is not None and not any(
                    isinstance(c, dict) and not c.get("error") for c in clips.values()):
                f = Finding("models", "viewmodel-never-animated", nm, why)
                f.severity = "info"
                f.owning_script = "the mod's data (extract_viewmodel.py unanimated.json)"
                f.accepted = why
                out.append(f)
                continue
            ws0 = r.get("weaponStats") or {}
            mag = ws0.get("magazine") or {}
            gun = (ws0.get("velocity") or 0) >= 150
            needs = {"idle": True,
                     "fire": bool(ws0.get("projectile")),
                     "reload": gun and (mag.get("size") or 0) > 1
                     and not mag.get("autoReload")}
            for c in NEEDED_CLIPS:
                clip = clips.get(c)
                if clip is None:
                    out.append(Finding("models", f"viewmodel-no-{c}-clip", nm))
                elif clip.get("error") and needs[c]:
                    out.append(Finding("models", "viewmodel-clip-absent-from-install",
                                       nm, f"{c}: {clip['error'][:80]}"))
                elif needs[c] and not clip.get("upperClip") and not clip.get("variants") \
                        and not clip.get("error"):
                    out.append(Finding("models", f"viewmodel-{c}-clip-empty", nm))
            if r.get("texturesMissing"):
                out.append(Finding("models", "viewmodel-textures-missing", nm,
                                   ",".join(r["texturesMissing"][:3])))
            if not r.get("soldierParts", {}).get("parts"):
                out.append(Finding("models", "viewmodel-no-arms", nm))
            ws = r.get("weaponStats") or {}
            # A bolt-lipped rifle that never got its bolt cycle carries a fire
            # clip that returns to a bolt state (FH's `Ub_StandBoltOperate<W>`),
            # a muzzle velocity of at least 150 m/s and no `bolt` clip. Knives,
            # mines, deploy items, revolvers and semi-autos never meet all of
            # those (their muzzle velocities are low, or their fire clip's
            # `returnTo` is a pose/stand state, not a bolt state), so nothing
            # else is flagged. No name match: the data conditions identify the
            # weapon (see the 'gate rows' notes).
            if _bolt_rifle_no_bolt_clip(ws, clips):
                out.append(Finding("models", "bolt-rifle-no-bolt-clip", nm))
    out.extend(level_paint_findings(tree, game))
    # hud icons for kits, weapons: the pack keys a sprite by its lower-cased
    # basename, and qualifies a collision with its directory
    # (`weapon_icon_demokit`), so a name matches `stem.png` or `*_stem.png`.
    def in_hud(stem: str) -> bool:
        stem = stem.lower()
        return f"{stem}.png" in hud_files or any(
            f.endswith(f"_{stem}.png") for f in hud_files)

    lp = tree.maps / "_shared" / "loadouts.json"
    if lp.is_file() and hud_files:
        lo = json.load(open(lp))
        seen: set[str] = set()
        menu = game.menu_basenames() if game.ok else None

        def check(kind_ok, kind_absent, owner, ref):
            stem = ref.replace("\\", "/").rsplit("/", 1)[-1].rsplit(".", 1)[0]
            if stem.lower() in seen or in_hud(stem):
                return
            seen.add(stem.lower())
            if menu is not None and stem.lower() not in menu:
                out.append(Finding("models", kind_absent, owner, stem))
            else:
                out.append(Finding("models", kind_ok, owner, stem))

        for kname, k in lo.get("kits", {}).items():
            ic = (k.get("kitIcon") or {}).get("icon")
            if ic:
                check("kit-icon-missing", "kit-icon-absent-from-install", kname, ic)
            for w in k.get("weapons", []) or []:
                if w.get("icon"):
                    check("weapon-icon-missing", "weapon-icon-absent-from-install",
                          w.get("weapon", "?"), w["icon"])
    return out


def _reachable(files: "LevelFiles", starts: set[str]) -> list[str]:
    """Every script a level loads: the files its `Init.con` and the mode's
    GameTypes script `run`/`include`, each `if` arm decided as the host
    runs it (`v_arg1` is `host`). A `.con` the level never loads is not
    returned — so a template the level places but never declares is a
    bake defect in `extract_map.py`, not an authoring defect in the
    level.
    """
    from bf42.level import _host_lines, _INCLUDE_LINE, _resolve_run, _SCRIPT_DEPTH

    seen: set[str] = set()
    out: list[str] = []

    def walk(path: str, depth: int) -> None:
        key = path.lower()
        if key in seen or depth > _SCRIPT_DEPTH:
            return
        seen.add(key)
        out.append(path)
        text = files.read(path).decode("latin-1", "replace")
        for line in _host_lines(text, ["host"]):
            match = _INCLUDE_LINE.match(line)
            if match:
                target = _resolve_run(files, path, match.group(1))
                if target is not None:
                    walk(target, depth + 1)

    for start in starts:
        if start:
            walk(start, 0)
    return out


def _level_defs(game, lv: str, sc: dict) -> dict:
    """`name.lower() -> (kind, script text)` for every template the level's
    own load chain creates, cached on the game object.

    Only scripts reachable from the level's `Init.con` and the mode's
    GameTypes script through live `run`/`include` lines are read: a
    `.con` the level never loads declares nothing, so a template the
    level places but never declares is a bake defect in
    `extract_map.py`, not an authoring defect in the level. The walk
    decides each `if` arm as the host runs it: the mode script and the
    level's `Init.con` both run with `v_arg1 = host` (TKT-3), and any
    condition on another variable stays open, keeping the arm the
    authors wrote for the host.
    """
    cache = game.__dict__.setdefault("_level_defs", {})
    if lv in cache:
        return cache[lv]
    defs: dict = {}
    arc = game.level_archive(sc.get("level", lv)) if game.ok else None
    if arc is not None:
        # The archives already open, in the chain's order: reopening them by
        # path would read the same files again and needs a path on disk.
        files = LevelFiles(list(getattr(arc, "archives", [arc])), lv)
        create = re.compile(r"(?im)^\s*ObjectTemplate\.(?:create|activeSafe)\s+(\S+)\s+(\S+)")
        starts: set[str] = {files.find("Init.con")}
        mode = find_gameplay_mode(files)
        if mode:
            script = game_type_script(files, mode)
            if script:
                starts.add(script)
        starts = {s for s in starts if s}
        for path in _reachable(files, starts):
            text = files.read(path).decode("latin-1")
            for m in create.finditer(text):
                seg = text[m.end(): m.end() + 1500]
                nxt = re.search(r"(?im)^\s*ObjectTemplate\.(create|activeSafe)\b", seg)
                if nxt:
                    seg = seg[: nxt.start()]
                defs.setdefault(m.group(2).lower(), (m.group(1), seg, path))
    cache[lv] = defs
    return defs
_SET_GROUP = re.compile(r"(?im)^\s*ObjectTemplate\.setGroup\s+(-?\d+)")
_ADD_TEMPLATE = re.compile(r"(?im)^\s*ObjectTemplate\.addTemplate\s+(\S+)")


def placed_spawn_groups(game, lv: str, sc: dict) -> set[int] | None:
    """Every group a SpawnPoint template of the level's archives could fill
    (`setGroup`), counted only when something places that template: an
    `Object.create` or an `addTemplate`, outside `rem`. None without the
    archives. A control point whose group is not in it has no spawn point in
    the level's own scripts at all (Peleliu's `landing`, Eagle's Nest's
    commented-out tunnel spawns): the empty group is the mod's authoring."""
    cache = game.__dict__.setdefault("_spawn_groups", {})
    if lv in cache:
        return cache[lv]
    arc = game.level_archive(sc.get("level", lv)) if getattr(game, "ok", False) else None
    if arc is None:
        cache[lv] = None
        return None
    placed = set(authored_object_positions(arc))
    for n in arc.entries:
        if n.lower().endswith((".con", ".inc")):
            text = arc.read(n).decode("latin-1")
            placed |= {m.group(1).lower() for m in _ADD_TEMPLATE.finditer(text)}
    groups: set[int] = set()
    for name, (kind, seg, _src) in _level_defs(game, lv, sc).items():
        if kind.lower() == "spawnpoint" and name in placed:
            groups |= {int(m.group(1)) for m in _SET_GROUP.finditer(seg)}
    cache[lv] = groups
    return groups


LOGIC_KINDS = {"controlpoint", "spawnpoint", "objectspawner", "soldierspawn"}


def _classify_unresolved(game, lv, name, sc):
    if not game.ok:
        return "level-object-template-unresolved", ""
    defs = _level_defs(game, lv, sc)
    d = defs.get(name.lower())
    if d is None:
        return "level-places-undefined-template", "no ObjectTemplate.create anywhere in the level"
    kind, seg, _src = d
    if kind.lower() in LOGIC_KINDS:
        return "level-template-logic-not-baked", kind
    m = re.search(r"(?i)loadSoundScript\s+(\S+)", seg)
    if m:
        arc = game.level_archive(sc.get("level", lv))
        base = None
        for n in (getattr(arc, "entries", None) or arc.names()):
            if n.lower().endswith("/" + m.group(1).replace("\\", "/").lower()):
                base = n
                break
        if base:
            text = arc.read(base).decode("latin-1")
            files = re.findall(r"(?im)^\s*load\s+(\S+)", text)
            states = {_wav_state(game, arc, f) for f in files}
            if files and "ok" not in states:
                if "other-dir" in states:
                    return "level-sound-wav-in-other-dir", ",".join(files)[:80]
                return "level-sound-samples-absent", ",".join(files)[:80]
    return "level-template-defined-not-baked", kind


def _sound_names(game) -> set[str]:
    """Lower-cased entry names of every sound archive in the chain."""
    cache = game.__dict__.get("_wavs")
    if cache is None:
        from bf42.rfa import RfaArchive, find_archives_dir
        cache = set()
        for mod_dir in game.chain:
            ad = find_archives_dir(mod_dir)
            if ad is None:
                continue
            for f in ad.iterdir():
                if f.suffix.lower() == ".rfa" and "sound" in f.name.lower():
                    try:
                        a = RfaArchive(f)
                    except Exception:
                        continue
                    for nm in (getattr(a, "entries", None) or a.names()):
                        cache.add(nm.lower().replace("\\", "/"))
        game._wavs = cache
    return cache


def _wav_state(game, arc, ref: str) -> str:
    """`ok` (the engine's path resolves), `other-dir` (the file exists under a
    different folder than the script says), or `absent`."""
    clean = ref.replace("\\", "/")
    low = clean.lower()
    for marker in ("@root/sound/@rtd/", "@root/sound/"):
        if low.startswith(marker):
            rest = low[len(marker):]
            break
    else:
        rest = low
    names = _sound_names(game)
    level_names = {n.lower().replace("\\", "/")
                   for n in (getattr(arc, "entries", None) or arc.names())} \
        if arc is not None else set()
    for rate in ("11khz", "22khz", "44khz"):
        if f"sound/{rate}/{rest}" in names:
            return "ok"
    if any(n.endswith("/" + rest) or n.endswith("/" + rest.rsplit("/", 1)[-1])
           for n in level_names) and rest.rsplit("/", 1)[-1] in {
               n.rsplit("/", 1)[-1] for n in level_names}:
        # a level's own copy is found by basename (resolve_sound step 1)
        return "ok"
    leaf = rest.rsplit("/", 1)[-1]
    if any(n.endswith("/" + leaf) for n in names):
        return "other-dir"
    return "absent"


# ---------------------------------------------------------------------------
# audit 5: data
# ---------------------------------------------------------------------------

SOLDIER_NATION = (("german", "ger"), ("fmgerman", "ger"), ("usmarine", "us"),
                  ("us", "us"), ("russian", "rus"), ("british", "brit"),
                  ("japanese", "jp"), ("french", "fre"), ("polish", "pol"),
                  ("auss", "auss"), ("canadian", "can"), ("finish", "fin"),
                  ("italian", "it"), ("ddaypolish", "pol"))


def audit_data(tree: Tree, game: Game, ctx: dict) -> list[Finding]:
    out: list[Finding] = []
    mp = tree.models / "models.json"
    models = {e["name"].lower() for e in json.load(open(mp))} if mp.is_file() else set()
    lo = {}
    lp = tree.maps / "_shared" / "loadouts.json"
    if lp.is_file():
        lo = json.load(open(lp))
    kit_names = {k.lower() for k in lo.get("kits", {})}
    kj = tree.models / "kits.json"
    if kj.is_file():
        kit_names |= {k["template"].lower() for k in json.load(open(kj)).get("kits", [])}
    lib = game.library() if game.ok else None

    def known_template(t: str) -> bool:
        if not t:
            return True
        if t.lower() in models:
            return True
        return False

    languages: dict = {}
    lj = tree.maps / "_shared" / "voices" / "languages.json"
    if lj.is_file():
        languages = {k.lower(): v for k, v in
                     (json.load(open(lj)).get("soldiers") or {}).items() if v}
    unresolved_by_level: dict[str, set[str]] = {}
    out += remote_skipped("data", tree)
    remote = set(tree.remote)
    for lv in tree.levels:
        if lv in remote:
            continue
        try:
            sc = json.load(open(tree.maps / lv / "scene.json"))
            doc, _ = read_glb(tree.maps / lv / "scene.glb")
        except Exception as exc:
            out.append(Finding("data", "level-unreadable", lv, str(exc)[:80], lv))
            continue
        node_names = {n.get("name", "").lower() for n in doc["nodes"]}
        source_names = {str((n.get("extras") or {}).get("sourceTemplate") or "").lower()
                        for n in doc["nodes"]}
        own = {t.lower() for t in sc.get("objects", {}).get("skipped", []) or []}
        for s in sc.get("objectSpawns", []):
            v = s.get("vehicle")
            if v and not known_template(v):
                if v.lower() in node_names or v.lower() in source_names:
                    continue  # baked into the level's scene (Peleliu's LST-1_RampKillerPCO)
                if lib is not None and lib.objects.get(v.lower()) is None:
                    if v.lower() in _level_defs(game, lv, sc):
                        continue  # the level's own template
                    # no ObjectTemplate.create of it in the chain's objects
                    # or in any archive of the level: retail spawns nothing
                    cause = "spawn-template-undefined-in-install"
                else:
                    cause = "spawn-template-no-model"
                out.append(Finding("data", cause, v,
                                   f"spawner {s.get('spawner')} cp {s.get('controlPointName')}", lv))
        for s in sc.get("vehicleSoldierSpawns", []):
            v = s.get("vehicle")
            if v and not known_template(v) and v.lower() not in node_names:
                out.append(Finding("data", "vehicle-seat-spawn-no-model", v, s.get("name", ""), lv))
        cps = sc.get("controlPoints", [])
        # a vehicle's seat spawn points fill a group too (Westminster's
        # Big Ben pads carry group 8)
        groups = {s.get("group") for s in sc.get("soldierSpawns", [])} | \
            {s.get("group") for s in sc.get("vehicleSoldierSpawns", [])}
        cloth = {n for n in node_names if n.endswith(" cloth")}
        for c in cps:
            g = c.get("spawnGroupId")
            if g is not None and g >= 0 and g not in groups \
                    and not c.get("unableToChangeTeam"):
                placed = placed_spawn_groups(game, lv, sc)
                cause = "control-point-spawn-group-empty"
                if placed is not None and g not in placed:
                    cause += "-in-script"
                out.append(Finding("data", cause, c["name"], f"group {g}", lv))
            # a neutral point (team 0, or Latakia's 6) has no main cloth: its
            # side cloths are `flagClothAlt` nodes
            if c.get("team") in (1, 2) and c.get("visible") and c.get("flagMesh") and \
                    f"{c['name'].lower()} cloth" not in cloth:
                out.append(Finding("data", "control-point-flag-not-baked",
                                   c["name"], c.get("flagMesh"), lv))
        areas = {a.get("name", "").lower() for a in
                 sc.get("sounds", {}).get("areas", []) or []}
        for t in sc.get("objects", {}).get("unresolvedTemplates", []) or []:
            if t.lower() in areas:
                continue  # an ambient emitter: the sounds layer plays it
            cause, detail = _classify_unresolved(game, lv, t, sc)
            out.append(Finding("data", cause, t, detail, lv))
        # kits and voices for the armies this level uses
        slots = lo.get("levels", {}).get(lv.lower(), {})
        used_nations = set()
        for team, row in slots.items():
            soldier = (row.get("soldier") or "").lower()
            if soldier in languages:
                # the soldier's own `setRadioLanguage`, what the page voices
                # him with (`kit-loadout.js` voiceLanguages)
                used_nations.add(languages[soldier])
            else:
                for prefix, nation in SOLDIER_NATION:
                    if soldier.startswith(prefix):
                        used_nations.add(nation)
                        break
                else:
                    out.append(Finding("data", "soldier-nation-unknown", row.get("soldier"), "", lv))
            for slot, kit in (row.get("slots") or {}).items():
                if kit.lower() not in kit_names:
                    out.append(Finding("data", "level-kit-unresolved", kit,
                                       f"team {team} slot {slot}", lv))
        if not slots:
            out.append(Finding("data", "level-has-no-loadout", lv, "", lv))
        # every level-specific kit table entry
        voices = tree.maps / "_shared" / "voices"
        for n in used_nations:
            if not (voices / n).is_dir():
                out.append(Finding("data", "voices-nation-missing", n, "", lv))
        radio = tree.maps / "_shared" / "voices" / "radio-sounds.json"
        _ = radio
    # voice sample files
    vj = tree.maps / "_shared" / "voices" / "voices.json"
    for fname in ("voices.json", "soldier-voices.json"):
        p = tree.maps / "_shared" / "voices" / fname
        if not p.is_file():
            out.append(Finding("data", "voices-manifest-missing", fname))
            continue
        d = json.load(open(p))
        for entry in d.get("missing", []) or []:
            out.append(Finding("data", "voices-reported-missing", fname,
                               json.dumps(entry)[:100]))
        for nation, row in d.get("nations", {}).items():
            for s in row.get("samples", []):
                if not (tree.maps / "_shared" / "voices" / nation / f"{s}.mp3").is_file():
                    out.append(Finding("data", "voice-sample-file-missing",
                                       f"{nation}/{s}", fname))
    _ = vj
    # The CTF announcer (step ctf_voices): bf1918, GC, Pirates and Interstate
    # were extracted before it existed, and a CTF round there is mute.
    if not (tree.maps / "_shared" / "voices" / "ctf-sounds.json").is_file():
        out.append(Finding("data", "voices-manifest-missing", "ctf-sounds.json"))
    out.extend(radio_language_findings(tree, lo))
    if game.ok:
        out.extend(voices_stale_findings(tree, game.mod))
    # loadout kits whose meshes are missing: every kit named by a level
    return out


VOICE_STEPS = "mod_pipeline.py run --mod {mod} --only-steps voices ctf_voices --force-steps"


def radio_language_findings(tree: Tree, lo: dict) -> list[Finding]:
    """Every soldier a level deals speaks through `voices/languages.json`
    (extract_radio.py, from the soldier's `setRadioLanguage`). A soldier with no
    entry, or an entry naming a nation with no voice folder, falls back to
    `voices/us` in the viewer with no warning: FHSWEurope's and FHSW's
    Hungarians spoke American radio until 2026-10-14, because Hungarian was not
    in `extract_capture_voices.LANGUAGE_NATIONS`. A soldier the file lists
    under `unvoiced` declares a language the chain ships no line of: the game
    drops every load and he is silent, which is the install's doing."""
    out: list[Finding] = []
    voices = tree.maps / "_shared" / "voices"
    lp = voices / "languages.json"
    if not lp.is_file() or not lo.get("levels"):
        return out
    try:
        data = json.loads(lp.read_text())
        langs = {k.lower(): v for k, v in data.get("soldiers", {}).items()}
        unvoiced = {k.lower(): v for k, v in (data.get("unvoiced") or {}).items()}
    except (OSError, ValueError, AttributeError):
        return [Finding("data", "voices-languages-unreadable", str(lp))]
    seen: set[str] = set()
    for lv, teams in lo["levels"].items():
        for team, row in teams.items():
            soldier = (row.get("soldier") or "").lower()
            if not soldier or soldier in seen:
                continue
            seen.add(soldier)
            nation = langs.get(soldier)
            if nation is None and soldier in unvoiced:
                f = Finding("data", "soldier-radio-language-not-shipped", row.get("soldier"),
                            f"declares {unvoiced[soldier]}, which the chain ships no line of: "
                            "silent in the game, the viewer plays its flag nation", lv,
                            severity="minor")
            elif nation is None:
                f = Finding("data", "soldier-radio-language-unmapped", row.get("soldier"),
                            "no voices/languages.json entry: the viewer plays voices/us", lv)
            elif not (voices / nation).is_dir():
                f = Finding("data", "soldier-radio-nation-no-voices", row.get("soldier"),
                            f"languages.json says {nation}; no voices/{nation}/", lv)
            else:
                continue
            f.owning_script = ("extract_radio.py, languages from chain_languages ("
                               + VOICE_STEPS.format(mod=tree.mod_id) + ")")
            out.append(f)
    return out


def _voice_nations(manifest: dict) -> dict:
    """A voice manifest's nations and what each lacks, the part a re-extract
    can change: `{nation: (language, stems or count, lacking)}`."""
    lacking: dict = {}
    for m in manifest.get("missing") or []:
        if isinstance(m, dict) and m.get("nation"):
            lacking.setdefault(m["nation"], set()).update(m.get("stems") or [m.get("stem")])
    out = {}
    for nation, row in (manifest.get("nations") or {}).items():
        stems = row.get("samples", row.get("stems"))
        stems = tuple(sorted(stems)) if isinstance(stems, list) else stems
        out[nation] = (row.get("language"), stems, tuple(sorted(lacking.get(nation, ()), key=str)))
    return out


def voices_stale_findings(tree: Tree, mod: str) -> list[Finding]:
    """The tree's voice manifests against what the four voice extractors would
    write from the install now (no transcode, about a second). A difference is
    lines the game speaks that the tree lacks or holds from the wrong place:
    bf1918's soldiers loaded vanilla's recordings, because the extractors read
    `Sound/@RTD/<Language>/` and not the mod's own
    `Sound/@RTD/Battlefield1918/Soldiers/@Language/`. Only manifests the tree
    has are compared (`voices-manifest-missing` names the rest), and a
    recording replaced under the same stem is not seen."""
    out: list[Finding] = []
    voices = tree.maps / "_shared" / "voices"
    if not voices.is_dir():
        return out
    try:
        import extract_capture_voices as cap
        import extract_ctf_voices as ctf
        import extract_radio as radio
        import extract_soldier_voices as sol
        from extract_models import DEFAULT_GAME_DIR
        nowhere = Path("/nonexistent")
        fresh = {
            "voices.json": lambda: cap.extract(DEFAULT_GAME_DIR, mod, nowhere, False),
            "soldier-voices.json": lambda: sol.extract(DEFAULT_GAME_DIR, mod, nowhere, False),
            "ctf-sounds.json": lambda: ctf.extract(DEFAULT_GAME_DIR, mod, nowhere, False),
            "radio-sounds.json": lambda: radio.extract_voices(DEFAULT_GAME_DIR, mod, nowhere, False),
        }
        pool = cap.voice_pool(DEFAULT_GAME_DIR, mod)
    except Exception as exc:  # an install that cannot be read: other audits still run
        return [Finding("data", "voices-stale-check-failed", mod, str(exc)[:120], severity="info")]
    written: set[str] = set()
    for fname, build in fresh.items():
        path = voices / fname
        try:
            now = build()
        except SystemExit:
            continue
        if fname == "radio-sounds.json":
            written = set(now.get("nations") or {})
        if not path.is_file():
            continue
        try:
            have = _voice_nations(json.loads(path.read_text()))
        except (OSError, ValueError):
            continue
        want = _voice_nations(now)
        if have == want:
            continue
        added = sorted(set(want) - set(have))
        changed = sorted(n for n in set(want) & set(have) if want[n] != have[n])
        removed = sorted(set(have) - set(want))
        detail = "; ".join(part for part in (
            f"new {','.join(added)}" if added else "",
            f"changed {','.join(changed)}" if changed else "",
            f"gone {','.join(removed)}" if removed else "") if part)
        out.append(Finding("data", "voices-tree-stale", fname, detail, severity="major",
                           owning_script=VOICE_STEPS.format(mod=tree.mod_id)))
    lp = voices / "languages.json"
    if lp.is_file() and written:
        try:
            have_langs = json.loads(lp.read_text()).get("soldiers", {})
        except (OSError, ValueError, AttributeError):
            have_langs = None
        want_langs = radio.soldier_languages(pool, written)
        if have_langs is not None and have_langs != want_langs:
            moved = sorted(s for s in set(want_langs) | set(have_langs)
                           if want_langs.get(s) != have_langs.get(s))
            out.append(Finding("data", "voices-tree-stale", "languages.json",
                               f"{len(moved)} soldiers: " + ", ".join(
                                   f"{s} {have_langs.get(s)}->{want_langs.get(s)}" for s in moved[:4]),
                               severity="major", owning_script=VOICE_STEPS.format(mod=tree.mod_id)))
    return out
    return out


# ---------------------------------------------------------------------------
# reporting
# ---------------------------------------------------------------------------

def report(findings: list[Finding], ctx: dict, audits) -> int:
    by_audit = collections.defaultdict(list)
    for f in findings:
        by_audit[f.audit].append(f)
    failing = 0
    # play-breaking first: the defects a play-tester would hit before any
    # cosmetic one, across every audit that ran
    breaking = collections.defaultdict(list)
    for f in findings:
        if f.cause in PLAY_BREAKING and f.is_failure() and f.severity == "blocker":
            breaking[(f.audit, f.cause)].append(f)
    print("\n== play-breaking ==")
    if not breaking:
        print("  none")
    for (audit, cause), items in sorted(breaking.items(), key=lambda kv: -len(kv[1])):
        lv = {i.level for i in items if i.level}
        ex = "; ".join(i.subject + (f" [{i.detail}]" if i.detail else "") for i in items[:2])
        print(f"  {PLAY_BREAKING[cause]:28} {audit}/{cause} {len(items)} "
              f"({len(lv)} levels): {ex[:140]}")
    for audit in audits:
        fs = by_audit.get(audit, [])
        print(f"\n== {audit} ==")
        if not fs:
            print("  clean")
            continue
        causes: dict[str, list[Finding]] = collections.defaultdict(list)
        for f in fs:
            causes[f.cause].append(f)
        rows = sorted(causes.items(),
                      key=lambda kv: (min(i.rank() for i in kv[1]), -len(kv[1])))
        print(f"  {'cause':44} {'count':>5}  {'levels':>6}  examples")
        for cause, items in rows:
            failed = [i for i in items if i.is_failure()]
            accepted = not failed
            failing += len(failed)
            lv = {i.level for i in items if i.level}
            ex = "; ".join(f"{i.subject}" + (f" [{i.detail}]" if i.detail else "")
                           for i in items[:2])
            tag = (" (accepted)" if all(i.accepted or i.cause in ACCEPTED
                                        for i in items)
                   else " (not failing)" if accepted
                   else "" if len(failed) == len(items) else f" ({len(failed)} fail)")
            print(f"  {cause + tag:44} {len(items):>5}  {len(lv) or '-':>6}  {ex[:150]}")
    print()
    for k, v in ctx.items():
        print(f"  [{k}] {v}")
    return failing


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--mod", required=True, help="tree id: fh, fhsw, bf1942, ...")
    ap.add_argument("--audit", nargs="*", choices=AUDITS, default=list(AUDITS))
    ap.add_argument("--json", type=Path, help="write every finding to this file")
    ap.add_argument("--verbose", action="store_true",
                    help="list every finding, not two examples per cause")
    ap.add_argument("--render", action="store_true",
                    help="also run the rendered smoke (audit_render.mjs)")
    ap.add_argument("--render-url", default="http://localhost:5303",
                    help="a viewer served on a port of your own (never 5273)")
    ap.add_argument("--levels", nargs="+", default=None, metavar="LEVEL",
                    help="audit only these levels (directory or maps.json names): every "
                         "per-level check is cut to them, the mod-wide ones (registry, "
                         "chain data) run once. An incremental pipeline run passes its own")
    ap.add_argument("--since", type=float, default=None, metavar="EPOCH",
                    help="with --levels: read only the model-tree files (model glbs, "
                         "rigs, reports) written at or after this time, the run's own")
    ap.add_argument("-j", "--jobs", type=int, default=min(6, os.cpu_count() or 1),
                    help="worker processes for the audits that fan out (animation)")
    args = ap.parse_args(argv)

    tree = Tree.locate(args.mod)
    if args.levels:
        unknown = tree.restrict(args.levels, args.since)
        if unknown:
            print(f"--levels: not baked in {tree.mod_id}: {', '.join(unknown)}", file=sys.stderr)
            if not tree.levels:
                return 2
    elif args.since is not None:
        tree.since = args.since
    game = Game(resolve_mod_name(args.mod)) if any(
        a in args.audit for a in ("textures", "sound", "data", "models", "placement",
                                  "completeness", "kits", "vehicles", "words", "hud",
                                  "levels", "loadouts", "armoury", "nations",
                                  "flagcloth")) else Game("")
    ctx: dict = {"mod": tree.mod_id, "levels": len(tree.levels),
                 "game archives": "read" if game.ok else "absent", "jobs": args.jobs}
    if tree.scope is not None:
        ctx["scope"] = (f"{len(tree.levels)} of {len(tree.all_levels)} levels"
                        + (f", model files since {args.since:.0f}" if args.since else ""))
    findings: list[Finding] = []
    runners = {"textures": audit_textures, "placement": audit_placement,
               "sound": audit_sound, "models": audit_models, "data": audit_data,
               "completeness": lambda t, g, c: __import__(
                   "audit_completeness").run(t, g, c, Finding),
               "animation": lambda t, g, c: __import__(
                   "audit_viewmodel_motion").run(t, g, c, Finding),
               "kits": lambda t, g, c: audit_play.run_kits(t, g, c, Finding),
               "vehicles": lambda t, g, c: audit_play.run_vehicles(t, g, c, Finding),
               "words": lambda t, g, c: audit_play.run_words(t, g, c, Finding),
               "hud": lambda t, g, c: audit_bake.run_hud(t, g, c, Finding),
               "poses": lambda t, g, c: audit_bake.run_poses(t, g, c, Finding),
               "levels": lambda t, g, c: audit_bake.run_levels(t, g, c, Finding),
               "loadouts": lambda t, g, c: audit_sides.run_loadouts(t, g, c, Finding),
               "armoury": lambda t, g, c: audit_sides.run_armoury(t, g, c, Finding),
               "nations": lambda t, g, c: audit_sides.run_nations(t, g, c, Finding),
               "flagcloth": lambda t, g, c: audit_sides.run_flagcloth(t, g, c, Finding)}
    for a in args.audit:
        findings.extend(runners[a](tree, game, ctx))
    failing = report(findings, ctx, args.audit)
    if args.verbose:
        for f in findings:
            print(f"{f.audit}\t{f.cause}\t{f.level}\t{f.subject}\t{f.detail}")
    if args.json:
        args.json.write_text(json.dumps(
            [f.record() for f in findings], indent=1))
    if args.render:
        import subprocess
        from bf42.portable import FileLock, chromium_lock_path
        # The lock `flock <file> node ...` took, taken in-process so it also
        # works where there is no flock(1) (Windows).
        with FileLock(chromium_lock_path()):
            rc = subprocess.call(
                ["node", str(HERE / "audit_render.mjs"), "--mod", tree.mod_id, "--url",
                 args.render_url, "--levels"], cwd=HERE)
        failing += 1 if rc else 0
    return 1 if failing else 0


if __name__ == "__main__":
    sys.exit(main())
