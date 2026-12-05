#!/usr/bin/env python3
"""Bake every vehicle/emplacement collision hull into one shared `collision-meshes.json`.

`viewer/rigid-body.js` and friends (features/vehicle-collision-physics) need the
whole per-vertex/per-face material picture `stdmesh.py`'s collision reader now
exposes (collision-response.md #5.4, #9.4) — the running scene glb carries only
ONE collision layer per part (`bf42/assemble.py::_collision_mesh_indices` picks
the last non-degenerate layer) and never the per-vertex material at all. This
writes every layer of every collision-bearing geometry a vehicle or stationary
weapon template tree can reach, keyed by the geometry's own mesh file name —
the same name `assemble.py` uses for the glb's collision/render meshes — so a
JS body can look either up the same way.

    python3 extract_collision_meshes.py --mod bf1942 --out viewer/maps/_shared

The file is `{"meshes": {<lowercase mesh file>: {bbox, layers}}, "geometries":
{<lowercase GeometryTemplate name>: <lowercase mesh file>}}`. The second map is
there because a glb collision node names its source by geometry *template*
(`sourceGeometry: "Willy_Hull_M1"`) while the mesh *file* it loads is
`Willy_Hul_M1.sm`; aliases collapse onto one mesh entry. A third map,
`"scales": {<lowercase GeometryTemplate name>: [x, y, z]}`, is written when any
geometry declares a `GeometryTemplate.scale` (Desert Combat's AC-130, Pickup and
wheels; see `collect_geometry_scales` for why the meshes stay unscaled). A
fourth, `"groups": {<lowercase template name>: <mask>}`, names the parts of
those trees that joined a collision group (`collect_collision_groups`): a body
looks its part up by the collision node's `sourceTemplate`. A fifth,
`"mobility": {<lowercase template name>: 0|1}`, says which of those parts write
`hasMobilePhysics 1` (`collect_part_mobility`): only those meet the sea.
`"headerBoxes": {<lowercase GeometryTemplate name>: bbox}` holds the `.sm`
header box of each geometry that has no collision layer, for the drag and
inertia box (`viewer/ship-spec.js` `headerGeometryBox`).

Each level reads its own share of this file where its `maps.json` row names
one (`<level>/collision-meshes.json`, `extract_level_collision.py`): a re-run
of this script leaves those shares as they were cut, so run that one after it
(the pipeline's `level_collision` step does).

Coordinates match the glb bit for bit: Z negated and triangle winding flipped
the way `bf42/gltf.py::add_mesh` converts Refractor's left-handed space to
glTF's right-handed one (see `_to_viewer_vertex`/`_viewer_face` below). Per-face
normals are supplied pre-computed and pre-converted — `n = normalize((v2-v0) x
(v1-v0))` in the engine's own space and winding (collision-response.md #5.4) —
because that formula does NOT commute with the Z-mirror the same way winding
does: mirroring one axis is an orientation-reversing transform, so the correct
outward normal in viewer space is `normalize((v1'-v0') x (v2'-v0'))` computed
on the *unflipped* vertex order (see `_viewer_face_normal`'s docstring for the
derivation). Consumers must read `n` as given, never re-derive it from the
(winding-flipped) `f` array.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from collections import ChainMap
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bf42 import con as con_mod  # noqa: E402
from bf42 import stdmesh  # noqa: E402
from bf42.assemble import geometry_scale  # noqa: E402
from bf42.rfa import ArchivePool  # noqa: E402
import extract_models as em  # noqa: E402
from extract_models import (  # noqa: E402
    DEFAULT_GAME_DIR,
    build_library,
    build_pools,
    mod_chain,
)

# Root scope (spec: "every StandardMesh geometry referenced by any object
# template under Objects/Vehicles/, Objects/Stationary_Weapons/"). Wreck
# templates need no special casing: `WillyWreck` etc. are declared in the
# *vehicle's own* folder even though the geometry they name resolves to a mesh
# filed under `Objects/MOVE_FILES/Wreck_*` — the recursive `addTemplate` walk
# below reaches them exactly the way `bf42/assemble.py` does, regardless of
# which folder a descendant template or geometry happens to live in.
ROOT_PREFIXES = ("objects/vehicles/", "objects/stationary_weapons/")

# `checkFaceAndEdgeCollision`/`getDistanceToGeometry` cull a face whose area is
# (numerically) zero; `assemble.py::_collision_mesh_indices` drops the same
# faces from the glb for the same reason — a face with no normal cannot be hit.
# The bar itself lives in `bf42/stdmesh.py`, beside the collision records, so
# the two readers cannot drift apart; see the comment there for why it is
# 1e-20 and not the 1e-12 that ate three tanks' wheel probes.
_DEGENERATE_CROSS_SQ = stdmesh.DEGENERATE_CROSS_SQ


def collect_geometry_refs(library: con_mod.ObjectLibrary) -> dict[str, str]:
    """Every StandardMesh geometry a vehicle/emplacement template tree reaches.

    Walks `addTemplate` children the way `bf42/assemble.py::build_node` does,
    from every template whose *own* declaring `.con` sits under
    `Objects/Vehicles/` or `Objects/Stationary_Weapons/` (their sub-parts,
    turrets, LOD alternatives and wrecks are reached from there, wherever
    those descendants happen to be declared). Returns lowercase mesh-file name
    -> the file's own-cased spelling, `GeometryTemplate` aliases collapsed the
    same way `assemble.py::_mesh_index` collapses them (two geometry names
    that load the same `.sm` are one entry, not two).
    """
    mesh_files, _aliases = _walk_geometry(library)
    return mesh_files


def collect_geometry_aliases(library: con_mod.ObjectLibrary) -> dict[str, str]:
    """Lowercase `GeometryTemplate` name -> lowercase mesh-file name.

    The scene glb names a collision node's source by its *geometry template*
    (`sourceGeometry: "Willy_Hull_M1"`), while this file is keyed by the mesh
    *file* that template loads (`Willy_Hul_M1.sm`) so that aliases collapse.
    The viewer needs the step between the two.
    """
    _mesh_files, aliases = _walk_geometry(library)
    return aliases


def collect_geometry_scales(library: con_mod.ObjectLibrary,
                            aliases: dict[str, str]) -> dict[str, list[float]]:
    """Lowercase `GeometryTemplate` name -> its `GeometryTemplate.scale`, for
    the aliased geometries that declare one other than 1/1/1.

    The meshes stay as the file has them, because two geometries can share one
    file at two scales (DC's `AC-130_prp2` is `B17_prp1_M2` at 1.4) and because
    that is what the engine's vertex side reads: `BStandardMesh::getVertices`
    (lnxded 0x083b52f0) returns the template's arrays, and the instance's
    bounding box is the file's (SM-13). A body probing one of these meshes as
    the face side meets it scaled, `diag(scale)` in the mesh's own axes, which
    the Z mirror leaves as it is.
    """
    scales: dict[str, list[float]] = {}
    for name in aliases:
        scale = geometry_scale(library.geometry(name))
        if scale is not None:
            scales[name] = list(scale)
    return scales


def collect_collision_groups(library: con_mod.ObjectLibrary,
                             roots: list | None = None) -> dict[str, int]:
    """Lowercase template name -> its `addToCollisionGroup` mask, for every
    part with a geometry that a vehicle/emplacement tree reaches and that
    joined a group (`con.ObjectTemplate.collision_groups`, ledger FF-2).

    The engine never drops a response in `c_CGLandscape` (bit 1) on the
    terrain (`checkVsTerrain` 0x0825a960). No vanilla vehicle part is in that
    group, nor any of Forgotten Hope's; FHSW's `BulletCatcher_new` is (three
    3 m `Obstacle` cubes 19 to 24 m under 253 of its land vehicles and 127 of
    its ships), and a body that stood them on the ground stood its tank 60 m
    in the air. The scene glb carries no group, so the table does.
    """
    if roots is None:
        roots = [t for t in library.objects.values()
                 if t.source.replace("\\", "/").lower().startswith(ROOT_PREFIXES)]
    seen: set[str] = set()
    groups: dict[str, int] = {}

    def walk(template_name: str, depth: int = 0) -> None:
        key = template_name.lower()
        if depth > 64 or key in seen:
            return
        seen.add(key)
        template = library.object(template_name)
        if template is None:
            return
        if template.geometry and template.collision_groups:
            groups[key] = template.collision_groups
        for child in template.children:
            walk(child.template, depth + 1)

    for root in roots:
        walk(root.name)
    return groups


def collect_part_mobility(library: con_mod.ObjectLibrary,
                          roots: list | None = None) -> dict[str, int]:
    """Lowercase template name -> 1 when it writes `hasMobilePhysics 1`, else
    0, for every template with a geometry that a vehicle/emplacement tree
    reaches.

    Which parts of a hull meet the sea (ledger HP-21): `SimpleObjectTemplate::
    setResponsePhysicsComponent` (0x081dd1d0) gives a template with
    `hasMobilePhysics` a full `ResponsePhysics`, whose `checkVsTerrain`
    (0x0825a960) sends the water contact that wets the hull's Armor, and one
    without it (the template constructor's default) a `StaticResponsePhysics`,
    whose `checkVsTerrain` (0x0825f1b0) is an empty function. FHSWEurope Biak's
    Catfish rides with its `Catfish_floater_m1` (`hasMobilePhysics 0`) 0.6 m
    under and is never billed; the lab's server recording holds it at 170 HP.
    The scene glb carries no flag, so the table does.
    """
    if roots is None:
        roots = [t for t in library.objects.values()
                 if t.source.replace("\\", "/").lower().startswith(ROOT_PREFIXES)]
    seen: set[str] = set()
    mobility: dict[str, int] = {}

    def walk(template_name: str, depth: int = 0) -> None:
        key = template_name.lower()
        if depth > 64 or key in seen:
            return
        seen.add(key)
        template = library.object(template_name)
        if template is None:
            return
        if template.geometry:
            mobility[key] = 1 if template.has_mobile_physics else 0
        for child in template.children:
            walk(child.template, depth + 1)

    for root in roots:
        walk(root.name)
    return mobility


def _walk_geometry(library: con_mod.ObjectLibrary, roots: list | None = None
                   ) -> tuple[dict[str, str], dict[str, str]]:
    if roots is None:
        roots = [t for t in library.objects.values()
                 if t.source.replace("\\", "/").lower().startswith(ROOT_PREFIXES)]

    visited_templates: set[str] = set()
    mesh_files: dict[str, str] = {}
    aliases: dict[str, str] = {}

    def walk(template_name: str, depth: int = 0) -> None:
        if depth > 64:
            return
        key = template_name.lower()
        if key in visited_templates:
            return
        visited_templates.add(key)
        template = library.object(template_name)
        if template is None:
            return
        if template.geometry:
            geom = library.geometry(template.geometry)
            # TreeMesh (vegetation SCM, TM-2) is a different file format;
            # nothing under Vehicles/Stationary_Weapons declares one, but skip
            # it the way `_mesh_index` does rather than assume that forever.
            if geom is not None and geom.kind.lower() != "treemesh":
                mesh_files.setdefault(geom.mesh_file.lower(), geom.mesh_file)
                aliases.setdefault(template.geometry.lower(), geom.mesh_file.lower())
        for child in template.children:
            walk(child.template, depth + 1)

    for root in roots:
        walk(root.name)
    return mesh_files, aliases


def _to_viewer_vertex(p: tuple[float, float, float]) -> tuple[float, float, float]:
    """Refractor -> glTF: negate Z (`bf42/gltf.py::add_mesh`)."""
    x, y, z = p
    return (x, y, -z)


def _viewer_face_normal(q0: tuple[float, float, float], q1: tuple[float, float, float],
                        q2: tuple[float, float, float]) -> tuple[float, float, float] | None:
    """The outward face normal in viewer space, given the face's vertices
    already Z-negated but still in the file's *original* (un-reindexed) order.

    collision-response.md #5.4 / R3 F10: in engine space the stored (and
    engine-computed) normal is `N_e = normalize((v2-v0) x (v1-v0))`. Negating
    one axis is an orientation-*reversing* map `M`, so it does not commute with
    a cross product the naive way: for any vectors `a, b`, `M(a) x M(b) =
    -M(a x b)`, i.e. `M(a x b) = M(b) x M(a)`. Substituting `a = v2-v0`,
    `b = v1-v0` (so `M(a) = q2-q0`, `M(b) = q1-q0`):

        N_v := M(N_e) = M(normalize((v2-v0) x (v1-v0)))
                       = normalize(M((v2-v0) x (v1-v0)))
                       = normalize(M(b) x M(a))            # M(a x b) = M(b) x M(a)
                       = normalize((q1-q0) x (q2-q0))

    `N_v` is the geometrically correct answer — mirroring an outward normal
    together with the surface it belongs to keeps it outward, since Z-negation
    is an orthogonal transform — and it is what `bf42/gltf.py` reproduces for
    *supplied* vertex normals by mirroring them component-wise with no extra
    sign flip. Note the cross product above uses `(q1-q0) x (q2-q0)`: the
    engine's own index pattern `(v2-v0) x (v1-v0)` applied to this same
    (unflipped) `q` order gives `-N_v`, the wrong sign — the winding flip
    `gltf.py` applies to the face's *indices* is what would let the engine's
    literal formula keep working, but this function is not re-indexing, so it
    swaps which cross-product operand comes first instead. Verified against
    two hand-worked triangles and, in `tests/test_extract_collision_meshes.py`,
    against a real closed vehicle hull (Sherman): the large majority of faces
    point away from the mesh centroid.

    Returns None for a degenerate (zero-area) face.
    """
    ux, uy, uz = q1[0] - q0[0], q1[1] - q0[1], q1[2] - q0[2]
    vx, vy, vz = q2[0] - q0[0], q2[1] - q0[1], q2[2] - q0[2]
    cx = uy * vz - uz * vy
    cy = uz * vx - ux * vz
    cz = ux * vy - uy * vx
    length_sq = cx * cx + cy * cy + cz * cz
    if length_sq <= _DEGENERATE_CROSS_SQ:
        return None
    length = length_sq ** 0.5
    return (cx / length, cy / length, cz / length)


def _round(values: tuple[float, ...], places: int = 5) -> list[float]:
    return [round(v, places) for v in values]


def _bbox_viewer(mesh: stdmesh.StandardMesh) -> list[list[float]]:
    """The mesh header's own bounds (its *visual* geometry, per the file
    layout in `bf42/stdmesh.py`), converted to viewer space.

    Z negation swaps which end of the Z range is the min and which is the
    max, so the box is rebuilt from the two mirrored corners rather than
    negating each component of `bounds_min`/`bounds_max` in place.
    """
    minx, miny, minz = mesh.bounds_min
    maxx, maxy, maxz = mesh.bounds_max
    lo = (minx, miny, -maxz)
    hi = (maxx, maxy, -minz)
    return [_round(lo), _round(hi)]


def collision_layers_for(mesh: stdmesh.StandardMesh) -> list[dict]:
    """Every collision layer of `mesh`, in file order, converted to viewer space."""
    layers: list[dict] = []
    for layer in mesh.collision_layers:
        viewer_vertices = [_to_viewer_vertex(v) for v in layer.vertices]
        v_flat: list[float] = []
        for vx, vy, vz in viewer_vertices:
            v_flat += _round((vx, vy, vz))

        f_flat: list[int] = []
        fm: list[int] = []
        n_flat: list[float] = []
        for face in layer.faces:
            i0, i1, i2 = face.vertices
            normal = _viewer_face_normal(
                viewer_vertices[i0], viewer_vertices[i1], viewer_vertices[i2])
            if normal is None:
                continue
            # Winding flip, matching `bf42/gltf.py::add_mesh` (`[a, c, b]`)
            # bit for bit -- the normal above is independently derived, not
            # re-computed from this reindexed order (see the docstring).
            f_flat += [i0, i2, i1]
            fm.append(face.material_id)
            n_flat += _round(normal)

        layers.append({
            "v": v_flat,
            "vm": list(layer.vertex_materials),
            "f": f_flat,
            "fm": fm,
            "n": n_flat,
        })
    return layers


# COL-22: a root whose composite bounding radius is under this meets a static's
# col1, at or over it the static's col0 (`checkObjectVsObject` 0x08259735,
# `flds 0x086c0304` = 4.0).
COARSE_LAYER_RADIUS = 4.0


def _sm_header_radius(mesh: stdmesh.StandardMesh) -> float:
    """`LocalBoundingBox::calcRadius` (lnxded 0x083809f0): the farthest of the
    `.sm` header box's eight corners from the mesh origin (COL-22)."""
    lo, hi = mesh.bounds_min, mesh.bounds_max
    return max((x * x + y * y + z * z) ** 0.5
               for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2]))


def collect_root_radii(library: con_mod.ObjectLibrary, meshes: ArchivePool,
                       roots: list | None = None) -> dict[str, float]:
    """Lowercase root template name -> its composite bounding radius, for every
    PlayerControlObject a vehicle/emplacement folder declares (ledger COL-22).

    `BCompositeObject::getBoundingRadius` (lnxded 0x08165630): the larger of
    the object's own geometry radius (`_sm_header_radius`) and, for each child
    (`getChild`, then the sibling chain), the child's offset length plus its
    own radius, recursively. A LodObject's `getChild` hands back its current
    alternative and the sibling chain runs on through the rest, so at the near
    LOD every alternative counts. Every child counts, whatever it is: an
    EntryPoint or an EffectBundle adds its offset with no geometry of its own.
    Reproduces the thirteen vanilla radii COL-22 lists (Sherman 5.56, Wespe
    4.06, Chi-ha 3.94, Kubelwagen 3.01 ...). Body worlds pick a static's
    collision layer by it: `COARSE_LAYER_RADIUS`.
    """
    if roots is None:
        roots = [t for t in library.objects.values()
                 if t.source.replace("\\", "/").lower().startswith(ROOT_PREFIXES)
                 and t.kind.lower() == "playercontrolobject"]
    geometry_radius: dict[str, float] = {}

    def own_radius(geometry_name: str | None) -> float:
        if not geometry_name:
            return 0.0
        key = geometry_name.lower()
        if key in geometry_radius:
            return geometry_radius[key]
        radius = 0.0
        geom = library.geometry(geometry_name)
        if geom is not None and geom.kind.lower() != "treemesh":
            entry = meshes.resolve_ext(f"standardMesh/{geom.mesh_file}", (".sm",))
            if entry:
                try:
                    radius = _sm_header_radius(stdmesh.parse(meshes.read(entry), entry))
                except (stdmesh.MeshError, ValueError):
                    radius = 0.0
        geometry_radius[key] = radius
        return radius

    def radius_of(template_name: str, depth: int, path: frozenset) -> float:
        key = template_name.lower()
        if depth > 64 or key in path:
            return 0.0
        template = library.object(template_name)
        if template is None:
            return 0.0
        best = own_radius(template.geometry)
        for child in template.children:
            offset = sum(v * v for v in child.position) ** 0.5
            best = max(best, offset + radius_of(child.template, depth + 1, path | {key}))
        return best

    radii: dict[str, float] = {}
    for root in roots:
        radii[root.name.lower()] = round(radius_of(root.name, 0, frozenset()), 4)
    return radii


def collect_static_coarse(library: con_mod.ObjectLibrary, meshes: ArchivePool,
                          skip_mesh_files: set[str]) -> dict[str, dict]:
    """Lowercase `GeometryTemplate` name -> the col0 layer of its mesh, for every
    StandardMesh outside the vehicle trees whose glb collision is not col0
    (ledger COL-22).

    The level bake keeps one layer per static mesh, the last with a face
    (`bf42/assemble.py` `_collision_mesh_indices`), which for a two-layer mesh is
    col1: what a soldier and a small root meet. A root of radius 4 m or more
    meets col0 (`COARSE_LAYER_RADIUS`), which only this table carries:
    `{"v": [x, y, z, ...], "f": [i, j, k, ...], "fm": [material per face]}` in
    the glb's frame and winding, as `collision_layers_for` writes a layer.
    `skip_mesh_files` are the vehicle meshes `meshes` already holds whole.
    """
    out: dict[str, dict] = {}
    parsed: dict[str, dict | None] = {}
    for name, geom in sorted(library.geometries.items()):
        if geom.kind.lower() == "treemesh" or not geom.mesh_file:
            continue
        mesh_key = geom.mesh_file.lower()
        if mesh_key in skip_mesh_files:
            continue
        if mesh_key not in parsed:
            parsed[mesh_key] = None
            entry = meshes.resolve_ext(f"standardMesh/{geom.mesh_file}", (".sm",))
            if entry:
                try:
                    mesh = stdmesh.parse(meshes.read(entry), entry)
                except (stdmesh.MeshError, ValueError):
                    mesh = None
                if mesh is not None and len(mesh.collision_layers) >= 2:
                    layers = collision_layers_for(mesh)
                    # The glb's layer: the last with a face. Only a mesh whose
                    # glb layer is past col0 has a coarse layer to add.
                    baked = max((i for i, layer in enumerate(layers) if layer["f"]), default=0)
                    if baked >= 1:
                        col0 = layers[0]
                        parsed[mesh_key] = {"v": col0["v"], "f": col0["f"], "fm": col0["fm"]}
        if parsed[mesh_key] is not None:
            out[name.lower()] = parsed[mesh_key]
    return out


VEHICLE_CATEGORIES = ("land", "air", "sea", "emplacement")


def level_own_vehicle_roots(library: con_mod.ObjectLibrary, level: str,
                            chain_library: con_mod.ObjectLibrary) -> list:
    """The vehicles and emplacements a level declares from its own archive that
    the mod chain does not declare at all (Raid on Agheila's Greyhound, M4A1,
    Krupp, Flettner). A level that re-declares a chain template reuses the
    chain's geometry names, which the chain pass already covers.

    The chain pass reads `Objects/Vehicles/` of the mod's own archives; a level's
    own `Objects/<Name>/` folder is in no archive of the chain, so without this a
    placed Greyhound has no hull in `collision-meshes.json` and its body world
    drops it through the ground (springs and no body) and throws it 60 m.
    """
    prefix = f"bf1942/levels/{level.lower()}/"
    roots = []
    for template in library.objects.values():
        if not template.source.replace("\\", "/").lower().startswith(prefix):
            continue
        if chain_library.object(template.name) is not None:
            continue
        if not library.available_configurations(template.name):
            continue
        roots.append(template)
    children = {c.template.lower() for t in roots for c in t.children}
    return [t for t in roots
            if t.name.lower() not in children
            and em.template_category(library, t.name) in VEHICLE_CATEGORIES]


def level_vehicle_hulls(game_dir: Path, mod: str, level: str,
                        chain_library: con_mod.ObjectLibrary, skip,
                        scratch: Path, *, log=print) -> dict | None:
    """One level's own vehicles and their collision hulls, read from that
    level's load and nothing another level did, so levels can be read in any
    order and in any process (`level_vehicle_meshes` merges them in order).

    `skip` holds the mesh names not to build (lower case): what the chain
    pass has, and in a serial run what earlier levels gave. None for a level
    with no vehicle of its own or none that asks for a mesh outside `skip`.
    Otherwise `name`, `roots`, `wanted` (the mesh names asked for), `meshes`
    (those that resolved), and the level's `aliases` and `scales` for them.
    """
    import scene_layers as sl
    ctx = sl.LevelContext(game_dir, mod, level, out=scratch)
    library = ctx.library
    roots = level_own_vehicle_roots(library, ctx.info.name, chain_library)
    if not roots:
        return None
    mesh_files, aliases = _walk_geometry(library, roots)
    wanted = {k: v for k, v in mesh_files.items() if k not in skip}
    if not wanted:
        return None
    meshes = ctx.pools[0]
    for path in ctx.paths:
        try:
            meshes.add(path, label=ctx.info.name)
        except Exception as exc:  # one unreadable archive costs its meshes
            log(f"  {path.name}: {exc}", file=sys.stderr)
    built, _stats = build_collision_meshes(meshes, wanted)
    aliases = {name: mesh for name, mesh in aliases.items() if mesh in built}
    return {"name": ctx.info.name, "roots": [t.name for t in roots],
            "wanted": list(wanted), "meshes": built, "aliases": aliases,
            "scales": collect_geometry_scales(library, aliases),
            "groups": collect_collision_groups(library, roots),
            "mobility": collect_part_mobility(library, roots)}


def merge_level_hulls(results, *, log=print, groups: dict | None = None,
                      mobility: dict | None = None):
    """`(meshes, aliases, scales)` from each level's `level_vehicle_hulls`, in
    level order: the first level to give a mesh, an alias or a scale keeps it.
    `groups`, when given, takes each read level's collision groups the same
    way (the first level to name a template keeps it).

    `results` yields `(level, result)`, a result being that function's return
    or the exception it raised. A level whose every wanted mesh an earlier
    level gave is passed over, as a serial run never reads it.
    """
    new_meshes: dict[str, dict] = {}
    new_aliases: dict[str, str] = {}
    new_scales: dict[str, list[float]] = {}
    for level, result in results:
        if isinstance(result, BaseException):
            # a level that will not load costs only its own
            log(f"  {level}: {result}", file=sys.stderr)
            continue
        if result is None or all(k in new_meshes for k in result["wanted"]):
            continue
        built = {k: v for k, v in result["meshes"].items() if k not in new_meshes}
        new_meshes.update(built)
        for name, mesh in result["aliases"].items():
            if mesh in built and name not in new_aliases:
                new_aliases[name] = mesh
        for name, scale in result["scales"].items():
            if result["aliases"].get(name) in built:
                new_scales.setdefault(name, scale)
        if groups is not None:
            for name, mask in result.get("groups", {}).items():
                groups.setdefault(name, mask)
        if mobility is not None:
            for name, flag in result.get("mobility", {}).items():
                mobility.setdefault(name, flag)
        log(f"  {result['name']}: {', '.join(result['roots'])} -> "
            f"{len(built)} hulls", file=sys.stderr)
    return new_meshes, new_aliases, new_scales


def _init_level_worker(game_dir: Path, mod: str,
                       chain_library: con_mod.ObjectLibrary, have: frozenset,
                       scratch: Path) -> None:
    em._worker_state.update(game_dir=game_dir, mod=mod, chain_library=chain_library,
                            have=have, scratch=scratch)


def _level_hulls_task(level: str):
    state = em._worker_state
    try:
        return level_vehicle_hulls(state["game_dir"], state["mod"], level,
                                   state["chain_library"], state["have"],
                                   state["scratch"])
    except Exception as exc:
        return RuntimeError(str(exc))


def level_vehicle_meshes(game_dir: Path, mod: str, chain_library: con_mod.ObjectLibrary,
                         have: dict[str, dict], *, log=print, jobs: int = 1,
                         per_worker: int = 0, groups: dict | None = None,
                         mobility: dict | None = None):
    """Collision hulls of every level-own vehicle of `mod`'s own levels.

    Returns `(meshes, aliases, scales)` to add to the chain's; a name the chain
    pass already holds is left as the chain has it. `groups` (the chain's
    `collect_collision_groups`) gains what those levels' own vehicles add.

    This is where the script's time goes: a level's own templates are only
    known to that level's load, which is the mod chain's `objects/` read again
    behind the level's scripts (FHSW: 165 levels at 9.4 s each, 1,688 s of a
    1,717 s run). With `jobs` above one the levels are read in
    forked workers (`extract_models.forked_workers`) and merged in level order,
    which gives the file a serial run writes; a worker holds one level's load,
    `per_worker` bytes of it, and `memory_capped_jobs` keeps the sum in memory.
    """
    import tempfile
    chain = em.mod_chain(game_dir, mod)
    # Every level the mod's tree holds: its own and the chain's (XPack2's tree
    # carries Battle of Britain, whose Ju88A is that level's own).
    levels = [level for level, _path in em.discover_levels(chain)]
    jobs = em.memory_capped_jobs(jobs, len(levels), per_worker, em.available_bytes())
    # A `LevelContext` wants somewhere to write; nothing here writes to it.
    with tempfile.TemporaryDirectory(prefix="collision-levels-") as scratch_dir:
        scratch = Path(scratch_dir)
        if jobs > 1:
            log(f"  {len(levels)} levels in {jobs} workers", file=sys.stderr)
            with em.forked_workers(jobs, _init_level_worker, (
                    game_dir, mod, chain_library, frozenset(have), scratch)) as executor:
                return merge_level_hulls(
                    zip(levels, executor.map(_level_hulls_task, levels)), log=log,
                    groups=groups, mobility=mobility)

        # One after another, a level skips the meshes the levels before it built.
        earlier: dict[str, dict] = {}
        held = ChainMap(have, earlier)

        def serial():
            for level in levels:
                try:
                    result = level_vehicle_hulls(game_dir, mod, level, chain_library,
                                                 held, scratch, log=log)
                except Exception as exc:
                    result = exc
                if isinstance(result, dict):
                    earlier.update(result["meshes"])
                yield level, result

        return merge_level_hulls(serial(), log=log, groups=groups, mobility=mobility)


def build_collision_meshes(meshes: ArchivePool, mesh_files: dict[str, str],
                           ) -> tuple[dict[str, dict], dict]:
    out: dict[str, dict] = {}
    stats = {"resolved": 0, "missing": [], "parse_errors": [],
             "no_collision": 0, "layers": 0, "faces": 0, "header_boxes": {}}
    for lower_name, mesh_file in sorted(mesh_files.items()):
        entry = meshes.resolve_ext(f"standardMesh/{mesh_file}", (".sm",))
        if not entry:
            stats["missing"].append(mesh_file)
            continue
        try:
            mesh = stdmesh.parse(meshes.read(entry), entry)
        except stdmesh.MeshError as exc:
            stats["parse_errors"].append(f"{mesh_file} ({exc})")
            continue
        stats["resolved"] += 1
        if not mesh.collision_layers:
            stats["no_collision"] += 1
            # Its header box is still the box a root's drag and inertia read
            # when this is the geometry `findLodGeometry` finds (COL-14), and
            # `GeometryTemplate.scale` leaves that box the file's (SM-13).
            stats["header_boxes"][lower_name] = _bbox_viewer(mesh)
            continue
        layers = collision_layers_for(mesh)
        # Vertices, not faces, are what decides whether this mesh is worth
        # keeping: `checkVsTerrain` drops a part's **col0 vertices** onto the
        # heightfield and never looks at a face (collision-response.md #7), so
        # a layer whose every face was culled is still a usable ground probe.
        # Asking for faces here is the second of the two gates that dropped
        # the Sherman's suspension.
        if not any(layer["v"] for layer in layers):
            stats["no_collision"] += 1
            stats["header_boxes"][lower_name] = _bbox_viewer(mesh)
            continue
        out[lower_name] = {"bbox": _bbox_viewer(mesh), "layers": layers}
        stats["layers"] += len(layers)
        stats["faces"] += sum(len(layer["fm"]) for layer in layers)
    return out, stats


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--game-dir", type=Path, default=DEFAULT_GAME_DIR)
    ap.add_argument("--mod", default="bf1942")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--no-level-vehicles", action="store_true",
                    help="leave out the vehicles a level declares in its own archive")
    ap.add_argument("-j", "--jobs", type=int, default=1,
                    help="worker processes for the levels' own vehicles, one "
                         "level's load each; fewer are started when that many "
                         "loads would not fit in memory")
    args = ap.parse_args()

    started = time.time()
    chain = mod_chain(args.game_dir, args.mod)
    meshes, _textures, objects, _game = build_pools(chain, [])
    library = build_library(objects)
    # What a level's load weighs, near enough: this again behind its scripts.
    one_load = em.resident_bytes()

    mesh_files = collect_geometry_refs(library)
    collision_meshes, stats = build_collision_meshes(meshes, mesh_files)
    aliases = {name: mesh for name, mesh in collect_geometry_aliases(library).items()
               if mesh in collision_meshes}
    scales = collect_geometry_scales(library, aliases)
    groups = collect_collision_groups(library)
    mobility = collect_part_mobility(library)
    if not args.no_level_vehicles:
        extra_meshes, extra_aliases, extra_scales = level_vehicle_meshes(
            args.game_dir.expanduser(), args.mod, library, collision_meshes,
            jobs=args.jobs, per_worker=one_load + one_load // 4, groups=groups,
            mobility=mobility)
        collision_meshes.update(extra_meshes)
        for name, mesh in extra_aliases.items():
            aliases.setdefault(name, mesh)
        for name, scale in extra_scales.items():
            scales.setdefault(name, scale)
        stats["layers"] += sum(len(m["layers"]) for m in extra_meshes.values())
        stats["faces"] += sum(len(layer["fm"]) for m in extra_meshes.values() for layer in m["layers"])
    document = {"meshes": collision_meshes, "geometries": aliases}
    # A geometry with no collision of its own keeps only its header box, keyed
    # by the GeometryTemplate name: FinnWars hides a car hull under its skis
    # (`Kubelwagen_Hull_M1`, file `TestiBoxi`, `scale 0.0001`), and that box is
    # the skis' drag and inertia box in the engine (`viewer/ship-spec.js`
    # `headerGeometryBox`). Not a `meshes` entry: every reader of those takes
    # its `layers[0]`.
    header_boxes = {name: stats["header_boxes"][mesh]
                    for name, mesh in sorted(collect_geometry_aliases(library).items())
                    if mesh in stats["header_boxes"] and mesh not in collision_meshes}
    if header_boxes:
        document["headerBoxes"] = header_boxes
    if scales:
        document["scales"] = scales
    if groups:
        document["groups"] = dict(sorted(groups.items()))
    if mobility:
        document["mobility"] = dict(sorted(mobility.items()))
    # COL-22: each vehicle root's radius, and each two-layer static's col0.
    root_radii = collect_root_radii(library, meshes)
    if root_radii:
        document["rootRadius"] = dict(sorted(root_radii.items()))
    static_coarse = collect_static_coarse(library, meshes, set(collision_meshes))
    if static_coarse:
        document["staticCoarse"] = static_coarse

    args.out.mkdir(parents=True, exist_ok=True)
    out_path = args.out / "collision-meshes.json"
    text = json.dumps(document, separators=(",", ":"))
    out_path.write_text(text)

    print(f"{len(collision_meshes)} geometries, {stats['layers']} layers, "
          f"{stats['faces']} faces, {len(text)} bytes, "
          f"in {time.time() - started:.1f}s -> {out_path}")
    if stats["missing"]:
        print(f"missing .sm ({len(stats['missing'])}): "
              f"{', '.join(stats['missing'][:10])}")
    if stats["parse_errors"]:
        print(f"parse errors ({len(stats['parse_errors'])}): "
              f"{', '.join(stats['parse_errors'][:10])}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
