#!/usr/bin/env python3
"""Each level's own share of its tree's `_shared/collision-meshes.json`.

    python3 extract_level_collision.py --mod FHSWEurope -j 8     # every level in maps.json
    python3 extract_level_collision.py --mod FHSW Sector318-1944

features/replay-performance, "A phone's memory". The shared file
(`extract_collision_meshes.py`) holds the collision of every vehicle and
emplacement the mod declares: FHSW Europe's is 108 MB, FHSW's 95 MB. A page
fetched all of it for every level, held it as text and parsed it, on a phone
whose page iOS ends somewhere past 1.5 to 3 GB. A level places and spawns a
few dozen of those vehicles.

This writes `<level>/collision-meshes.json`: the entries of the tree's shared
file that the templates the level can stand up reach, with `from`, the
sha256 and size of the shared file it was cut from (first, so the publisher
can refuse a shared file the level files were not cut from), `roots`, the
templates it was made for (lower case), and names it in the level's
`maps.json` row (`collision`), the way `extract_effects.py --levels` names a
level's own effects. The page reads it in place of the shared file
(`viewer/collision-table.js`) and reads the shared file after all for a body
that needs a mesh this file does not carry.

What a level can stand up, from its own load (`scene_layers.LevelContext`,
its own templates first): the statics `StaticObjects.con` and the game types'
scripts place (`union_mode_statics`), every mode's flags, and every object an
ObjectSpawner of any mode makes, for either side. The walk is the shared
file's (`extract_collision_meshes._walk_geometry`: every `addTemplate` child,
the LOD alternatives and the wreck among them, and each numbered alternative
of a `setRandomGeometries` child) and goes on through the spawners a tree
carries (a carrier's planes, a ship's landing craft, FH's flying spawn), every
side of each, and through each gun's round to what its spawners stand up (FH's
mobile guns' static twins), which the page parks with the level at load.

And what the page loads with the level, from the files it loads: every
geometry its `scene.glb`'s nodes carry and each template it placed or
spawned (`scene_needs`), both sides of each spawner its `scene.json` lists,
walked the same way, and every geometry of the models the page parks with
it at the load (`parked_geometries`): each pad's vehicles and what every
round stands up, breadth first, from the model file the page picks
(`ModelTrees`, `vehicle-wrecks.js` `variantUrls`). Each is read from its
tree, else from the live site (a glb's JSON chunk alone; `--offline` reads
none). This PC's archives are not always the ones the levels and models
were exported from: FHSW Europe's Fall Gelb, Road to Ramelle and Sector 318
ship no `StaticObjects.con` here and Operation Lilliput no `SinglePlayer`
folder, and its `SdKfz251-Pak40_Complex` is the Falke's here, so their own
load misses a barn's crates, the spawns of a mode and a pad's halftrack, and
the page would read the whole shared file for them.

Two tables keep only the keys the walk reached: `meshes`, the collision
layers (99 % of the shared file), by mesh file (each reached geometry's
`geometries` alias, or its own name), and `staticCoarse` by geometry. The
small ones go whole (`geometries`, `headerBoxes`, `scales`, `groups`,
`mobility`, `rootRadius`: 1.4 MB of FHSW Europe's 108), with `meshIndex`, every
mesh file the shared file has. So a body of a template the walk did not reach
(a hull a server seats a player in that the level never places) reads what
it needs, and the page reads the shared file only for a body whose mesh is
in `meshIndex` and not in `meshes`: once, at the load, before any body is
built, for whatever under the level's scene needs it. A table the shared
file does not have is left out, so the page falls back for it the way it
does for the shared file (a tree's `part-mobility.json`).
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import struct
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import extract_models as em  # noqa: E402
from extract_models import DEFAULT_GAME_DIR  # noqa: E402

#: The file's name in a level directory and under `_shared/`.
FILE_NAME = "collision-meshes.json"
#: Tables keyed by a geometry's lower-case name, and by a template's.
# The tables cut to what a level reaches: the collision layers themselves,
# 99 % of the shared file, by mesh file, and the statics' coarse layers by
# geometry. The rest (the geometry aliases, header boxes, scales, and the
# parts' groups, mobility and root radius: 1.4 MB of FHSW Europe's 108) go
# whole, so a body of any template the round makes finds what it reads, and
# the page can tell exactly which meshes a body lacks
# (`viewer/collision-table.js`).
CUT_BY_GEOMETRY = ("staticCoarse",)
WHOLE = ("geometries", "headerBoxes", "scales", "groups", "mobility", "rootRadius")
#: The live site, where a level this PC does not hold is read from
#: (`evict_levels.py`, `audit_sides.py`).
REMOTE = os.environ.get("BF_MESH_LIVE", "https://mesh.bfstats.io")
#: A glb's 12-byte header and its first chunk's 8: length, then type.
GLB_HEAD = 20
GLB_JSON = 0x4E4F534A


def level_roots(info, library) -> list[str]:
    """The templates a level's load stands up, as written, each once: the
    placed statics (every game type's), every mode's control points, and
    every object each mode's ObjectSpawners make, for either side.

    `info` is the level's `LevelInfo` (its `modes` hold the game types'
    layers, the default among them), `library` its object library."""
    import extract_map
    names: dict[str, str] = {}

    def add(name) -> None:
        if name:
            names.setdefault(str(name).lower(), str(name))

    for inst in info.static_objects:
        add(inst.template)
    for inst, _modes in extract_map.union_mode_statics(info, library):
        add(inst.template)
    layers = [info.gameplay, *info.modes.values()]
    spawns = [(info.spawn_objects, info.spawn_templates)]
    spawns += [(layer.object_spawns, layer.object_spawn_templates) for layer in layers]
    for layer in layers:
        for inst in layer.control_points:
            add(inst.template)
    for placed, templates in spawns:
        for inst in placed:
            add(inst.template)
            spec = templates.get(inst.template.lower())
            for vehicle in (spec.vehicles.values() if spec else ()):
                add(vehicle)
    return list(names.values())


def reach(library, roots) -> tuple[set[str], set[str], set[str]]:
    """`(templates, geometries, covered)`: the lower-case names of every
    template `roots` reach and of their geometries, and the roots themselves
    with every object a spawner on the way makes.

    The children as `_walk_geometry` walks them, each of a random child's
    numbered alternatives (`setRandomGeometries`), an ObjectSpawner's
    objects (`setObjectTemplate`, every side, team 0 included) as roots of
    their own, and a gun's round (`projectileTemplate`), walked as a child
    is: what the round's own ObjectSpawners stand up is what the page parks
    for it at load (`viewer/level-statics.js` `loadRoundSpawnPool`, from
    `assemble.round_spawner_record`): FH's mobile guns' static twins, the
    artillery's `PenetrateExplosion*`, a round that is itself a vehicle
    (XPack2's `WasserfallRocket`). A name the library does not declare
    reaches nothing but is still covered: the shared file has nothing for it
    either."""
    templates: set[str] = set()
    geometries: set[str] = set()
    covered = {str(name).lower() for name in roots}
    stack = [str(name) for name in roots]
    while stack:
        name = stack.pop()
        key = name.lower()
        if key in templates:
            continue
        templates.add(key)
        template = library.object(name)
        if template is None:
            continue
        if template.geometry:
            geometries.add(template.geometry.lower())
        for child in template.children:
            stack.append(child.template)
            # `setRandomGeometries N`: the engine makes one of `<name>1` to
            # `<name>N` (`con.instance_template_name`), and the named
            # template is often not declared at all (FHSWEurope's packed
            # Opel Blitz adds `lodopelblitz` and declares `lodopelblitz1`).
            for n in range(1, (child.random_geometries or 0) + 1):
                stack.append(f"{child.template}{n}")
        if template.kind.lower() == "objectspawner":
            entries = {**(getattr(template, "spawner_vehicles", None) or {}),
                       **(getattr(template, "spawner_entries", None) or {})}
            for vehicle in entries.values():
                covered.add(vehicle.lower())
                stack.append(vehicle)
        if projectile := getattr(template, "projectile_template", None):
            stack.append(projectile)
    return templates, geometries, covered


def scene_needs(nodes: list | None, report: dict | None) -> tuple[list[str], set[str]]:
    """`(roots, geometries)` of a level as it was baked, from its
    `scene.glb`'s nodes and its `scene.json`: the lower-case name of every
    geometry a node carries (`sourceGeometry`, `geometry`: what the page's
    load looks up, `collision-table.js` `missing`), and the templates the bake
    placed or spawned: each placed object at the scene's top and under its
    `spawners` (a node is named for its template; a flag's is named for its
    control point and adds only its geometry), and both sides of every
    spawner of every game mode the report lists.

    The level's own load can miss these where this PC's archive is not the
    one the level was baked from: FHSW Europe's Fall Gelb and Road to Ramelle
    ship no `StaticObjects.con` here and Operation Lilliput no `SinglePlayer`
    folder, all three of them on the Linux PC's install."""
    roots: dict[str, str] = {}
    geometries: set[str] = set()

    def add(name) -> None:
        if name:
            roots.setdefault(str(name).lower(), str(name))

    nodes = nodes or []
    geometries |= node_geometries(nodes)
    children = {i for node in nodes for i in node.get("children") or ()}
    for index, node in enumerate(nodes):
        if index in children:
            continue
        extras = node.get("extras") or {}
        placed = [node]
        if extras.get("kind") == "spawners":
            placed = [nodes[i] for i in node.get("children") or () if i < len(nodes)]
        for each in placed:
            kind = (each.get("extras") or {}).get("templateKind")
            if kind and kind != "ControlPoint":
                add(each.get("name"))
    for name in report_spawns(report):
        add(name)
    return list(roots.values()), geometries


def report_spawns(report: dict | None) -> list[str]:
    """Every vehicle every spawner of every game mode a level's `scene.json`
    lists stands, each side: what its pads can hold (`level-statics.js`
    `loadPadVariants`)."""
    names: dict[str, str] = {}
    report = report or {}
    for layer in [report, *((report.get("modes") or {}).values())]:
        for spawn in (layer.get("objectSpawns") if isinstance(layer, dict) else None) or ():
            for name in [spawn.get("vehicle"), *(spawn.get("templates") or {}).values()]:
                if name:
                    names.setdefault(str(name).lower(), str(name))
    return list(names.values())


def node_geometries(nodes: list | None) -> set[str]:
    """The lower-case name of every geometry `nodes` carry (`sourceGeometry`,
    `geometry`): what the page looks a body's collision up by."""
    out: set[str] = set()
    for node in nodes or ():
        extras = node.get("extras") or {}
        for key in ("sourceGeometry", "geometry"):
            if extras.get(key):
                out.add(str(extras[key]).lower())
    return out


def round_templates(nodes: list | None) -> set[str]:
    """What the page's round spawn pool stands up for `nodes`
    (`level-statics.js` `roundSpawnEntries`, from `assemble.round_spawner_record`):
    every template a gun's round's spawners name, a round that is itself a
    vehicle, and an object's own logic spawners. A kit is not one; an object
    that draws nothing gives its own spawners' instead (`logicObjectNode`)."""
    out: set[str] = set()
    seen: set[int] = set()

    def spawners(entries) -> None:
        for spawner in entries or ():
            if not isinstance(spawner, dict) or id(spawner) in seen:
                continue
            seen.add(id(spawner))
            objects = spawner.get("objects") or {}
            for name in set((spawner.get("templates") or {}).values()):
                if not name:
                    continue
                entry = objects.get(name) or {}
                if str(entry.get("kind", "")).lower() == "kit":
                    continue
                if entry.get("drawn") is False:
                    spawners((entry.get("logic") or {}).get("spawners"))
                    continue
                out.add(name)

    for node in nodes or ():
        extras = node.get("extras") or {}
        projectile = (extras.get("fireArms") or {}).get("projectile") or {}
        spawners(projectile.get("spawners"))
        if projectile.get("vehicle") is True and projectile.get("template"):
            out.add(projectile["template"])
        spawners((extras.get("logicObject") or {}).get("spawners"))
    return out


class ModelTrees:
    """The model files the page loads for what it parks with a level at the
    load, a pad's other vehicle and what a round stands up
    (`vehicle-wrecks.js` `variantUrls`): the mod's tree first, then
    vanilla's, and the first catalogue that lists the template decides (the
    last row of a name in it); its complex variant for this level, else for
    none, else its first. A file is read from its tree, else from the glb
    store by its sha, else from the live site (its JSON chunk alone), the
    same for a catalogue.

    `bases` are `(tree, live address or None)`, `store` the local glb store
    and `live_store` the live one."""

    def __init__(self, bases: list[tuple[Path, str | None]], store: Path | None = None,
                 live_store: str | None = None, fetch=None) -> None:
        self.bases = bases
        self.store = store
        self.live_store = live_store
        self.fetch = fetch or _fetch
        self._catalogues: dict[int, dict] = {}
        self._nodes: dict[tuple, list | None] = {}

    def catalogue(self, index: int) -> dict:
        if index not in self._catalogues:
            tree, live = self.bases[index]
            rows = None
            if (tree / "models.json").is_file():
                rows = json.loads((tree / "models.json").read_text())
            elif live:
                rows = json.loads(self._get(f"{live}/models.json") or b"null")
            self._catalogues[index] = {str(row["name"]).lower(): row for row in rows or ()
                                       if isinstance(row, dict) and row.get("name")}
        return self._catalogues[index]

    def pick(self, template: str, level: str) -> tuple[int, str, str | None] | None:
        """`(base, glb, sha)` the page loads for `template` on `level`."""
        key, level = str(template).lower(), str(level or "").lower()
        for index in range(len(self.bases)):
            entry = self.catalogue(index).get(key)
            if not entry:
                continue
            found = [v for v in entry.get("variants") or ()
                     if isinstance(v, dict) and v.get("glb") and v.get("configuration") == "complex"
                     and not v.get("firstPerson")]
            chosen = (next((v for v in found if str(v.get("level") or "").lower() == level), None)
                      or next((v for v in found if not v.get("level")), None)
                      or (found[0] if found else None))
            if chosen:
                return index, chosen["glb"], chosen.get("sha")
            if entry.get("glb"):
                return index, entry["glb"], entry.get("sha")
            return None
        return None

    def nodes(self, template: str, level: str) -> list | None:
        """The nodes of the model the page loads for `template`, or None."""
        picked = self.pick(template, level)
        if picked is None:
            return None
        index, glb, sha = picked
        if (index, glb) not in self._nodes:
            tree, live = self.bases[index]
            local = [tree / glb] + ([self.store / f"{sha}.glb"] if sha and self.store else [])
            path = next((p for p in local if p.is_file()), None)
            nodes = None
            if path is not None:
                with path.open("rb") as f:
                    nodes = _glb_json(f.read(GLB_HEAD), f.read)
            else:
                url = (f"{self.live_store}/{sha}.glb" if sha and self.live_store
                       else f"{live}/{glb}" if live else None)
                if url:
                    head = self._get(url, 0, GLB_HEAD - 1)
                    nodes = (_glb_json(head, lambda n: self._get(url, GLB_HEAD, GLB_HEAD + n - 1))
                             if head else None)
            self._nodes[(index, glb)] = nodes
        return self._nodes[(index, glb)]

    def _get(self, url: str, first: int | None = None, last: int | None = None) -> bytes | None:
        """`fetch`, None for a file the site does not have; raises for a site
        that cannot be asked."""
        try:
            return self.fetch(url) if first is None else self.fetch(url, first, last)
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return None
            raise RuntimeError(f"{url}: {exc}") from exc
        except (urllib.error.URLError, OSError) as exc:
            raise RuntimeError(f"{url}: {exc}") from exc


def parked_geometries(nodes: list | None, report: dict | None, models: ModelTrees | None,
                      level: str) -> set[str]:
    """Every geometry the models the page parks with a level at its load
    carry: each pad's vehicles, every side (`loadPadVariants`), and what the
    rounds of the level's guns and of those stand up, breadth first
    (`loadRoundSpawnPool`). This PC's templates need not be the ones the
    models were exported from (FHSW Europe's `SdKfz251-Pak40_Complex` is the
    Falke's here, and its export has the 251's cockpit), so the files decide."""
    if models is None:
        return set()
    queue = sorted({*round_templates(nodes), *report_spawns(report)}, key=str.lower)
    seen = {name.lower() for name in queue}
    geometries: set[str] = set()
    while queue:
        got = models.nodes(queue.pop(0), level)
        if not got:
            continue
        geometries |= node_geometries(got)
        for more in sorted(round_templates(got), key=str.lower):
            if more.lower() not in seen:
                seen.add(more.lower())
                queue.append(more)
    return geometries


def _glb_json(head: bytes, read_chunk) -> list | None:
    """A glb's nodes from its first `GLB_HEAD` bytes and `read_chunk(n)`,
    which returns the n bytes after them; None when it is not a glb whose
    first chunk is JSON."""
    if len(head) != GLB_HEAD or head[:4] != b"glTF":
        return None
    length, kind = struct.unpack_from("<II", head, 12)
    if kind != GLB_JSON:
        return None
    body = read_chunk(length)
    if len(body) != length:
        return None
    return json.loads(body).get("nodes") or []


def _fetch(url: str, first: int | None = None, last: int | None = None) -> bytes:
    """`url`'s bytes, or bytes `first` to `last` of it; a whole file gzipped
    on the way when the site will (a level's report is a fifth the size)."""
    # The site's CDN refuses Python's own user agent (`evict_levels.py`).
    request = urllib.request.Request(url, headers={"User-Agent": "bfstats-level-collision"})
    if first is not None:
        request.add_header("Range", f"bytes={first}-{last}")
    else:
        request.add_header("Accept-Encoding", "gzip")
    with urllib.request.urlopen(request, timeout=120) as reply:
        body = reply.read()
        if reply.headers.get("Content-Encoding") == "gzip":
            body = gzip.decompress(body)
        return body


def read_scene(tree: Path, row: dict, live: str | None, fetch=_fetch) -> tuple[list | None, dict | None, str]:
    """`(nodes, report, where)`: a level's scene nodes (its glb's JSON chunk
    alone) and its `scene.json`, from the tree, else from `live` (the tree's
    address on the live site; two range requests for the glb), and where they
    came from: "tree", "live", or "none" when neither has them. A live site
    that cannot be asked raises: a level cut without its bake because the
    network was down would look like one that has none."""
    glb, report_rel = row.get("glb"), row.get("report")
    local = tree / glb if glb else None
    if local is not None and local.is_file():
        with local.open("rb") as f:
            nodes = _glb_json(f.read(GLB_HEAD), f.read)
        report_path = tree / report_rel if report_rel else None
        report = (json.loads(report_path.read_text())
                  if report_path is not None and report_path.is_file() else None)
        return nodes, report, "tree"
    if not live or not glb:
        return None, None, "none"
    url = f"{live}/{glb}"
    try:
        nodes = _glb_json(fetch(url, 0, GLB_HEAD - 1),
                          lambda n: fetch(url, GLB_HEAD, GLB_HEAD + n - 1))
        report = json.loads(fetch(f"{live}/{report_rel}")) if report_rel and nodes is not None else None
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return None, None, "none"
        raise RuntimeError(f"{url}: {exc}") from exc
    except (urllib.error.URLError, OSError) as exc:
        raise RuntimeError(f"{url}: {exc}") from exc
    return nodes, report, "live" if nodes is not None else "none"


def reach_with_scene(library, roots: list[str], nodes: list | None, report: dict | None,
                     models: ModelTrees | None = None,
                     level: str = "") -> tuple[set[str], set[str], set[str]]:
    """`reach` from the level's own roots and the bake's (`scene_needs`),
    with every geometry the scene's nodes carry and the models parked with
    it at the load (`parked_geometries`)."""
    extra_roots, scene_geometries = scene_needs(nodes, report)
    known = {name.lower() for name in roots}
    templates, geometries, covered = reach(
        library, [*roots, *(name for name in extra_roots if name.lower() not in known)])
    parked = parked_geometries(nodes, report, models, (report or {}).get("level") or level)
    return templates, geometries | scene_geometries | parked, covered


def source_of(path: Path) -> dict:
    """What a level's file records of the shared file it was cut from: its
    sha256 and size. The publisher refuses a tree's shared file whose level
    files were cut from another copy (`scripts/publish-mesh-delta.py`)."""
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    return {"sha256": digest.hexdigest(), "bytes": path.stat().st_size}


def subset(shared: dict, templates: set[str], geometries: set[str],
           covered: set[str], source: dict | None = None) -> dict:
    """The shared document cut to what the walk reached: `from` (the shared
    file's `source_of`, when given) first, where a reader of the first bytes
    finds it, then `roots`."""
    meshes = shared.get("meshes") or {}
    aliases = shared.get("geometries") or {}
    files = sorted({aliases.get(name, name) for name in geometries} & meshes.keys())
    out: dict = {"from": source} if source else {}
    out["roots"] = sorted(covered)
    # Every mesh file the shared file has: what tells the page that a body's
    # mesh is the shared file's and not in this one.
    out["meshIndex"] = sorted(meshes)
    out["meshes"] = {f: meshes[f] for f in files}
    for key in CUT_BY_GEOMETRY:
        table = shared.get(key)
        if table is not None:
            out[key] = {name: table[name] for name in sorted(geometries & table.keys())}
    for key in WHOLE:
        if shared.get(key) is not None:
            out[key] = shared[key]
    return out


def level_reach(game_dir: Path, mod: str, level: str, scratch: Path, scene=None,
                models: ModelTrees | None = None) -> dict:
    """One level's roots and what they reach, read from its own load and
    from its bake: `scene()` returns its `(nodes, report, where)`
    (`read_scene`), asked once the level has loaded; `models` the model
    files the page parks with it."""
    import scene_layers
    # Templates only: a level whose terrain this install lacks still has its
    # statics, flags and spawners.
    ctx = scene_layers.LevelContext(game_dir, mod, level, out=scratch, terrain=False)
    library = ctx.library
    if library is None:
        raise RuntimeError("no object library")
    roots = level_roots(ctx.info, library)
    nodes, report, where = scene() if scene else (None, None, "none")
    templates, geometries, covered = reach_with_scene(library, roots, nodes, report, models, level)
    return {"name": ctx.info.name, "templates": templates,
            "geometries": geometries, "covered": covered, "scene": where}


def model_trees(models_root: Path, mod: str, offline: bool = False) -> ModelTrees:
    """The model trees a page of `mod` asks, in order (`pose-bases.js`
    `poseBases`): the mod's, then vanilla's."""
    names = ["models"] if mod.lower() == "bf1942" else [f"models/mods/{mod.lower()}", "models"]
    bases = [(models_root.parent / name, None if offline else f"{REMOTE}/{name}") for name in names]
    return ModelTrees(bases, store=models_root.parent / "glbs",
                      live_store=None if offline else f"{REMOTE}/glbs")


def _init_worker(game_dir: Path, mod: str, scratch: Path, scenes: Path, live: str | None,
                 models_root: Path) -> None:
    em._worker_state.update(game_dir=game_dir, mod=mod, scratch=scratch, scenes=scenes, live=live,
                            models=model_trees(models_root, mod, offline=live is None))


def _reach_task(row: dict):
    state = em._worker_state
    try:
        return level_reach(state["game_dir"], state["mod"], row["name"], state["scratch"],
                           lambda: read_scene(state["scenes"], row, state["live"]), state["models"])
    except (Exception, SystemExit) as exc:  # noqa: BLE001 - one level, not the run
        return RuntimeError(f"{type(exc).__name__}: {exc}")


def dump_index(rows: list[dict], like: str) -> str:
    """`rows` as `maps.json` text, written the way `like` was: its indent
    (the trees' tools write one space or two) and its final newline."""
    second = like.split("\n", 2)[1] if like.count("\n") >= 2 else ""
    indent = len(second) - len(second.lstrip(" ")) or 2
    return json.dumps(rows, indent=indent) + ("\n" if like.endswith("\n") else "")


def write_level(tree: Path, row: dict, document: dict | None) -> int:
    """Write (or clear) one level's file and its row's `collision` key, in
    place. Returns the bytes written."""
    level_dir = tree / Path(row["glb"]).parent
    target = level_dir / FILE_NAME
    if document is None:
        target.unlink(missing_ok=True)
        row.pop("collision", None)
        return 0
    text = json.dumps(document, separators=(",", ":"))
    level_dir.mkdir(parents=True, exist_ok=True)
    if not target.is_file() or target.read_text() != text:
        target.write_text(text)
    row["collision"] = f"{Path(row['glb']).parent.as_posix()}/{FILE_NAME}"
    return len(text)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("levels", nargs="*",
                    help="levels by name (default: every row of the tree's maps.json)")
    ap.add_argument("--game-dir", type=Path, default=DEFAULT_GAME_DIR)
    ap.add_argument("--mod", default="bf1942")
    ap.add_argument("--maps", type=Path, default=Path(__file__).parent / "viewer" / "maps",
                    help="the maps root; a mod's levels are under mods/<mod>")
    ap.add_argument("--tree", type=Path, default=None, help="the tree itself, overriding --maps")
    ap.add_argument("--scenes", type=Path, default=None,
                    help="the tree whose level scenes the cut reads (default: the tree itself); "
                         "a level it does not hold is read from the live site")
    ap.add_argument("--models", type=Path, default=Path(__file__).parent / "viewer" / "models",
                    help="the vanilla models tree; a mod's is under mods/<mod>, the glb store beside it")
    ap.add_argument("--offline", action="store_true",
                    help="read no level from the live site: a level whose scene is not in the "
                         "tree is cut from its own load alone")
    ap.add_argument("--shared", type=Path, default=None,
                    help="the shared file to cut from (default <tree>/_shared/collision-meshes.json): "
                         "the published one, where the local tree's is not it")
    ap.add_argument("-j", "--jobs", type=int, default=1,
                    help="worker processes, one level's load each; fewer are "
                         "started when that many loads would not fit in memory")
    args = ap.parse_args()

    import scene_layers
    tree = args.tree or scene_layers.tree_for(args.maps, args.mod)
    index_path = tree / "maps.json"
    shared_path = args.shared or tree / "_shared" / FILE_NAME
    if not index_path.is_file():
        sys.exit(f"no maps.json in {tree}; pass --maps or --tree")
    if not shared_path.is_file():
        sys.exit(f"no {shared_path}: run extract_collision_meshes.py first")
    index_text = index_path.read_text()
    rows = json.loads(index_text)
    wanted = {name.lower() for name in args.levels}
    picked = [row for row in rows if not wanted or row["name"].lower() in wanted]
    if wanted - {row["name"].lower() for row in picked}:
        sys.exit(f"not in {index_path}: "
                 f"{', '.join(sorted(wanted - {r['name'].lower() for r in picked}))}")

    started = time.time()
    shared = json.loads(shared_path.read_text())
    source = source_of(shared_path)
    whole = source["bytes"]
    names = [row["name"] for row in picked]
    # The tree's address on the live site, the layout of `viewer/maps`.
    live = (None if args.offline
            else f"{REMOTE}/{scene_layers.tree_for(Path('maps'), args.mod).as_posix()}")
    rc = 0
    with tempfile.TemporaryDirectory(prefix="level-collision-") as scratch_dir:
        scratch = Path(scratch_dir)
        # A level's load, near enough: what one costs this process again.
        jobs = em.memory_capped_jobs(args.jobs, len(names), 3 << 30, em.available_bytes())
        with em.forked_workers(jobs, _init_worker,
                               (args.game_dir.expanduser(), args.mod, scratch,
                                args.scenes or tree, live, args.models)) as executor:
            results = executor.map(_reach_task, [dict(row) for row in picked])
            total = 0
            for row, result in zip(picked, results):
                if isinstance(result, BaseException):
                    # A level that will not load keeps what it had: the
                    # shared file, or the last file written for it.
                    print(f"{row['name']}: FAILED {result}", file=sys.stderr)
                    rc = 1
                    continue
                document = subset(shared, result["templates"], result["geometries"],
                                  result["covered"], source)
                size = write_level(tree, row, document)
                total += size
                scene = ("NO SCENE: its own load alone" if result["scene"] == "none"
                         else f"its scene from the {result['scene']}")
                print(f"{row['name']}: {len(document['roots'])} roots, "
                      f"{len(document['meshes'])} meshes, {size / 1e6:.2f} MB "
                      f"({100 * size / whole:.1f} % of {whole / 1e6:.1f} MB), {scene}")
    index_path.write_text(dump_index(rows, index_text))
    print(f"{len(picked)} levels, {total / 1e6:.1f} MB in all, "
          f"{time.time() - started:.0f} s", file=sys.stderr)
    return rc


if __name__ == "__main__":
    sys.exit(main())
