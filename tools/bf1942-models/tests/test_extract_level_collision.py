"""A level's own share of its tree's collision file: `extract_level_collision.py`.

features/replay-performance, "A phone's memory". The sentence these tests
defend:

    a level's `collision-meshes.json` holds every collision mesh and static
    coarse layer of the tree's shared file that the templates the level
    stands up reach (its statics, its flags, both sides of every spawner of
    every mode, what the spawners in those trees carry, what their guns'
    rounds stand up, and each numbered alternative of a random child) and
    the level's bake places (every geometry its scene's nodes carry, each
    template it placed or spawned, both sides of each spawner of each mode
    its report lists: the tree's, else the live site's), and every geometry
    of the model files the page parks with it at the load (each pad's
    vehicles and what every round stands up, breadth first, the file the
    page picks from the first catalogue that lists the template), and
    no other; the small tables whole,
    and the names of every mesh the shared file has; its `from` the shared
    file's sha256 and its `roots` those templates; and its `maps.json` row
    names the file, the index written back as it was written.
"""

from __future__ import annotations

import json
import struct
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace as NS

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import extract_level_collision as elc  # noqa: E402


def template(name, kind="SimpleObject", geometry=None, children=(), spawns=None,
             entries=None, projectile=None):
    """`children` are names, or `(name, n)` for an `addTemplate` followed by
    `setRandomGeometries n`. `spawns` are a spawner's sides 1 and 2,
    `entries` every `setObjectTemplate` (team 0 too), `projectile` a gun's
    `projectileTemplate`."""
    refs = [NS(template=c, random_geometries=None) if isinstance(c, str)
            else NS(template=c[0], random_geometries=c[1]) for c in children]
    return NS(name=name, kind=kind, geometry=geometry, children=refs,
              spawner_vehicles=dict(spawns or {}), spawner_entries=dict(entries or {}),
              projectile_template=projectile)


class Library:
    def __init__(self, *templates):
        self.by = {t.name.lower(): t for t in templates}

    def object(self, name):
        return self.by.get(str(name).lower())


LIBRARY = Library(
    # A tank: hull, turret, a LOD with its wreck.
    template("Tiger", "PlayerControlObject", None, ["Tiger_Hull", "Tiger_lod"]),
    template("Tiger_Hull", "Bundle", "Tiger_Hull_M1", ["Tiger_Turret"]),
    template("Tiger_Turret", "RotationalBundle", "Tiger_Turret_M1"),
    template("Tiger_lod", "LodObject", None, ["Tiger_Complex", "TigerWreck"]),
    template("Tiger_Complex", "SimpleObject", "Tiger_Hull_M1"),
    template("TigerWreck", "SimpleObject", "Tiger_Wreck_M1"),
    # A carrier whose deck spawner makes a plane for each side.
    template("Essex", "PlayerControlObject", "Essex_Hull_M1", ["Essex_Deck_Spawner", "Essex"]),
    template("Essex_Deck_Spawner", "ObjectSpawner", None, spawns={1: "Corsair", 2: "Zero"}),
    template("Corsair", "PlayerControlObject", "Corsair_M1"),
    template("Zero", "PlayerControlObject", "Zero_M1"),
    # A static and a flag.
    template("Bunker", "SimpleObject", "Bunker_M1"),
    template("Flag_Base", "ControlPoint", "FlagPole_M1"),
    # A packed truck whose LOD child is random: `lodblitz` is not declared,
    # `lodblitz1` and `lodblitz2` are (FHSWEurope's Opel Blitz).
    template("Blitz", "PlayerControlObject", None, [("lodblitz", 2)]),
    template("lodblitz1", "LodObject", None, ["blitz_complex"]),
    template("lodblitz2", "LodObject", None, ["blitz_complex2"]),
    template("blitz_complex", "Bundle", "Blitz_Body_M1"),
    template("blitz_complex2", "Bundle", "Blitz_Body2_M1"),
    # FH's mobile gun: its deploy round's spawner stands the static twin,
    # and a shell's spawner a team-0 object the shell's blast makes.
    template("Pak40mobile", "PlayerControlObject", "Pak40mobile_M1", ["Pak40mobile_Deploy"]),
    template("Pak40mobile_Deploy", "FireArms", None, projectile="Pak40_TransformProjectile"),
    template("Pak40_TransformProjectile", "GenericProjectile", None, ["Pak40_TransformSpawner"]),
    template("Pak40_TransformSpawner", "ObjectSpawner", None, entries={0: "Pak40"}),
    template("Pak40", "PlayerControlObject", "Pak40_M1"),
    template("Howitzer", "PlayerControlObject", "Howitzer_M1", ["Howitzer_Gun"]),
    template("Howitzer_Gun", "FireArms", None, projectile="Shell15cm"),
    template("Shell15cm", "GenericProjectile", "Shell_M1", ["PenetrateExplosion15cmSpawner"]),
    template("PenetrateExplosion15cmSpawner", "ObjectSpawner", None,
             entries={0: "PenetrateExplosion15cm"}),
    template("PenetrateExplosion15cm", "PlayerControlObject", None),
    # Declared, never placed.
    template("Sherman", "PlayerControlObject", "Sherman_Hull_M1"),
)

SHARED = {
    "meshes": {f: {"bbox": [], "layers": [f]} for f in
               ("tiger_hull", "tiger_turret_m1", "tiger_wreck_m1", "essex_hull_m1",
                "corsair_m1", "zero_m1", "sherman_hull")},
    "geometries": {"tiger_hull_m1": "tiger_hull", "tiger_turret_m1": "tiger_turret_m1",
                   "tiger_wreck_m1": "tiger_wreck_m1", "essex_hull_m1": "essex_hull_m1",
                   "corsair_m1": "corsair_m1", "zero_m1": "zero_m1",
                   "sherman_hull_m1": "sherman_hull"},
    "headerBoxes": {"flagpole_m1": [[0, 0, 0], [1, 1, 1]], "sherman_x": []},
    "staticCoarse": {"bunker_m1": {"v": [], "f": [], "fm": []}, "house_m1": {"v": []}},
    "groups": {"tiger_hull": 4, "sherman": 4},
    "mobility": {"tiger_hull": 1, "tiger_turret": 1, "essex": 1, "sherman": 1},
    "rootRadius": {"tiger": 5.5, "essex": 140.0, "sherman": 5.56},
}


class ReachTests(unittest.TestCase):
    def test_the_walk_reaches_children_lods_wrecks_and_what_spawners_carry(self) -> None:
        templates, geometries, covered = elc.reach(LIBRARY, ["Tiger", "Essex", "Bunker", "Nowhere"])
        self.assertTrue({"tiger", "tiger_hull", "tiger_turret", "tiger_lod", "tiger_complex",
                         "tigerwreck", "essex", "essex_deck_spawner", "corsair", "zero",
                         "bunker", "nowhere"} <= templates)
        self.assertNotIn("sherman", templates)
        self.assertEqual({"tiger_hull_m1", "tiger_turret_m1", "tiger_wreck_m1", "essex_hull_m1",
                          "corsair_m1", "zero_m1", "bunker_m1"}, geometries)
        # The roots, and both sides of the carried spawner.
        self.assertEqual({"tiger", "essex", "bunker", "nowhere", "corsair", "zero"}, covered)


class RandomChildTests(unittest.TestCase):
    def test_each_numbered_alternative_of_a_random_child_is_walked(self) -> None:
        templates, geometries, covered = elc.reach(LIBRARY, ["Blitz"])
        self.assertTrue({"blitz", "lodblitz", "lodblitz1", "lodblitz2", "blitz_complex",
                         "blitz_complex2"} <= templates)
        self.assertEqual({"blitz_body_m1", "blitz_body2_m1"}, geometries)
        self.assertEqual({"blitz"}, covered)


class RoundTests(unittest.TestCase):
    def test_what_a_guns_rounds_stand_up_is_reached(self) -> None:
        templates, geometries, covered = elc.reach(LIBRARY, ["Pak40mobile", "Howitzer"])
        # The deploy round's static twin, and the shell's blast object, each
        # a root of its own: the page parks them with the level.
        self.assertTrue({"pak40mobile_deploy", "pak40_transformprojectile",
                         "pak40_transformspawner", "pak40", "howitzer_gun", "shell15cm",
                         "penetrateexplosion15cmspawner", "penetrateexplosion15cm"} <= templates)
        self.assertEqual({"pak40mobile_m1", "pak40_m1", "howitzer_m1", "shell_m1"}, geometries)
        self.assertEqual({"pak40mobile", "howitzer", "pak40", "penetrateexplosion15cm"}, covered)


class SubsetTests(unittest.TestCase):
    def setUp(self) -> None:
        templates, geometries, covered = elc.reach(LIBRARY, ["Tiger", "Essex", "Bunker", "Flag_Base"])
        self.doc = elc.subset(SHARED, templates, geometries, covered)

    def test_the_meshes_are_those_the_reached_geometries_load(self) -> None:
        self.assertEqual(["corsair_m1", "essex_hull_m1", "tiger_hull", "tiger_turret_m1",
                          "tiger_wreck_m1", "zero_m1"], list(self.doc["meshes"]))
        self.assertEqual(SHARED["meshes"]["tiger_hull"], self.doc["meshes"]["tiger_hull"])
        self.assertNotIn("sherman_hull", self.doc["meshes"])

    def test_the_coarse_layers_are_cut_and_the_small_tables_go_whole(self) -> None:
        doc = self.doc
        self.assertEqual({"bunker_m1"}, set(doc["staticCoarse"]))
        for key in ("geometries", "headerBoxes", "groups", "mobility", "rootRadius"):
            self.assertEqual(SHARED[key], doc[key], key)
        # A table the shared file does not have is left out, for the page's
        # own fallback.
        self.assertNotIn("scales", doc)

    def test_the_mesh_index_names_every_mesh_of_the_shared_file(self) -> None:
        self.assertEqual(sorted(SHARED["meshes"]), self.doc["meshIndex"])

    def test_the_roots_come_first_sorted(self) -> None:
        self.assertEqual("roots", next(iter(self.doc)))
        self.assertEqual(["bunker", "corsair", "essex", "flag_base", "tiger", "zero"],
                         self.doc["roots"])

    def test_the_shared_files_identity_comes_before_everything(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "collision-meshes.json"
            path.write_text(json.dumps(SHARED))
            source = elc.source_of(path)
        self.assertEqual(len(json.dumps(SHARED)), source["bytes"])
        self.assertRegex(source["sha256"], r"^[0-9a-f]{64}$")
        templates, geometries, covered = elc.reach(LIBRARY, ["Tiger"])
        doc = elc.subset(SHARED, templates, geometries, covered, source)
        self.assertEqual(["from", "roots", "meshIndex", "meshes"], list(doc)[:4])
        # Within the first bytes of the file as written, where the publisher
        # reads it.
        text = json.dumps(doc, separators=(",", ":"))
        self.assertIn(f'"sha256":"{source["sha256"]}"', text[:200])


class LevelRootsTests(unittest.TestCase):
    def test_statics_flags_and_both_sides_of_every_modes_spawners(self) -> None:
        spawner = NS(vehicles={1: "Sherman", 2: "Tiger"})
        boat = NS(vehicles={2: "Higgins"})
        conquest = NS(control_points=[NS(template="Flag_Base")],
                      object_spawns=[NS(template="Tank_Spawner")],
                      object_spawn_templates={"tank_spawner": spawner})
        ctf = NS(control_points=[NS(template="Ctf_Flag")],
                 object_spawns=[NS(template="Boat_Spawner"), NS(template="Unknown_Spawner")],
                 object_spawn_templates={"boat_spawner": boat})
        def placed(name, at=(0.0, 0.0, 0.0)):
            return NS(template=name, position=at, rotation=(0.0, 0.0, 0.0), scale=None, color=None)

        # A game type's script places a static of its own (Secret Weapons'
        # AdditionalStaticObjects) and one StaticObjects.con already has.
        ctf_type = NS(mode="CTF", declared={},
                      objects=[placed("V2_Rocket", (5.0, 0.0, 5.0)), placed("Bunker")])
        info = NS(static_objects=[placed("Bunker"), placed("bunker", (9.0, 0.0, 9.0))],
                  game_types={"ctf": ctf_type}, modes={"Conquest": conquest, "CTF": ctf},
                  gameplay=conquest, spawn_objects=conquest.object_spawns,
                  spawn_templates=conquest.object_spawn_templates)
        roots = elc.level_roots(info, LIBRARY)
        self.assertEqual(["Bunker", "V2_Rocket", "Flag_Base", "Ctf_Flag", "Tank_Spawner", "Sherman",
                          "Tiger", "Boat_Spawner", "Higgins", "Unknown_Spawner"], roots)


def glb(document: dict) -> bytes:
    """A glb of a JSON chunk alone."""
    body = json.dumps(document).encode()
    body += b" " * (-len(body) % 4)
    return (struct.pack("<4sII", b"glTF", 2, 20 + len(body))
            + struct.pack("<II", len(body), 0x4E4F534A) + body)


# A level as baked: terrain, a placed barn with a crate inside, a spawned
# halftrack under `spawners`, a flag under `controlPoints` (named for its
# control point), and a report whose second mode spawns what the first does
# not.
NODES = [
    {"name": "Tx00x00", "extras": {"kind": "terrain"}},
    {"name": "French_Barn", "children": [2], "extras": {"templateKind": "Bundle", "geometry": None}},
    {"name": "stecrate1_M1", "extras": {"templateKind": "SimpleObject", "geometry": "stecrate1_M1",
                                        "sourceGeometry": "Stecrate1_M1"}},
    {"name": "spawners", "children": [4], "extras": {"kind": "spawners"}},
    {"name": "M3A1", "children": [5], "extras": {"templateKind": "PlayerControlObject"}},
    {"name": "M3A1Complex", "extras": {"sourceGeometry": "M3A1_Hull_M1", "geometry": "M3A1_Hull_M1"}},
    {"name": "controlPoints", "children": [7], "extras": {"kind": "controlPoints"}},
    {"name": "Luxemburg", "extras": {"templateKind": "ControlPoint", "geometry": "flagbase_m1"}},
]
REPORT = {
    "objectSpawns": [{"vehicle": "Kubelwagen", "templates": {"1": "Kubelwagen", "2": "Dodge"}}],
    "modes": {"Conquest": {"objectSpawns": [{"vehicle": "Kubelwagen"}]},
              "SinglePlayer": {"objectSpawns": [{"vehicle": "Essex", "templates": {"2": "Essex"}}]}},
}


class SceneTests(unittest.TestCase):
    def test_what_the_bake_placed_spawned_and_drew(self) -> None:
        roots, geometries = elc.scene_needs(NODES, REPORT)
        # A flag's node is named for its control point: its geometry only.
        self.assertEqual(["French_Barn", "M3A1", "Kubelwagen", "Dodge", "Essex"], roots)
        self.assertEqual({"stecrate1_m1", "m3a1_hull_m1", "flagbase_m1"}, geometries)
        self.assertEqual(([], set()), elc.scene_needs(None, None))

    def test_the_walk_takes_the_bakes_roots_and_geometries_too(self) -> None:
        templates, geometries, covered = elc.reach_with_scene(LIBRARY, ["Bunker"], NODES, REPORT)
        # The second mode's carrier, its deck's planes, and the crate the
        # barn holds, which no template the level's own load names reaches.
        self.assertTrue({"bunker", "essex", "corsair", "zero"} <= templates)
        self.assertTrue({"bunker_m1", "essex_hull_m1", "corsair_m1", "zero_m1",
                         "stecrate1_m1", "m3a1_hull_m1"} <= geometries)
        self.assertTrue({"bunker", "essex", "corsair", "zero", "m3a1"} <= covered)
        document = elc.subset(SHARED, templates, geometries, covered)
        self.assertEqual(["corsair_m1", "essex_hull_m1", "zero_m1"], sorted(document["meshes"]))

    def test_the_bake_is_read_from_the_tree(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tree = Path(tmp)
            (tree / "lvl").mkdir()
            (tree / "lvl" / "scene.glb").write_bytes(glb({"nodes": NODES}))
            (tree / "lvl" / "scene.json").write_text(json.dumps(REPORT))
            row = {"name": "Lvl", "glb": "lvl/scene.glb", "report": "lvl/scene.json"}
            asked = []
            nodes, report, where = elc.read_scene(tree, row, "https://live/maps/mods/m",
                                                  fetch=lambda *a: asked.append(a))
            self.assertEqual(("tree", NODES, REPORT, []), (where, nodes, report, asked))

    def test_a_level_the_tree_does_not_hold_is_read_from_the_live_site(self) -> None:
        body = glb({"nodes": NODES})
        files = {"https://live/maps/mods/m/lvl/scene.glb": body + b"BIN-CHUNK",
                 "https://live/maps/mods/m/lvl/scene.json": json.dumps(REPORT).encode()}
        asked = []

        def fetch(url, first=None, last=None):
            asked.append((url, first, last))
            data = files[url]
            return data if first is None else data[first:last + 1]

        row = {"name": "Lvl", "glb": "lvl/scene.glb", "report": "lvl/scene.json"}
        with tempfile.TemporaryDirectory() as tmp:
            nodes, report, where = elc.read_scene(Path(tmp), row, "https://live/maps/mods/m", fetch=fetch)
        self.assertEqual(("live", NODES, REPORT), (where, nodes, report))
        # The header, then the JSON chunk alone, then the report.
        self.assertEqual([("https://live/maps/mods/m/lvl/scene.glb", 0, 19),
                          ("https://live/maps/mods/m/lvl/scene.glb", 20, len(body) - 1),
                          ("https://live/maps/mods/m/lvl/scene.json", None, None)], asked)

    def test_no_bake_anywhere_is_said_and_a_site_that_cannot_be_asked_fails(self) -> None:
        row = {"name": "Lvl", "glb": "lvl/scene.glb", "report": "lvl/scene.json"}

        def missing(url, *_args):
            raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)

        def refused(url, *_args):
            raise urllib.error.HTTPError(url, 403, "Forbidden", {}, None)

        def down(*_args):
            raise urllib.error.URLError("offline")

        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual((None, None, "none"), elc.read_scene(Path(tmp), row, None))
            self.assertEqual((None, None, "none"), elc.read_scene(Path(tmp), row, "https://live", fetch=missing))
            for fetch in (refused, down):
                with self.assertRaises(RuntimeError):
                    elc.read_scene(Path(tmp), row, "https://live", fetch=fetch)


def gun(*spawners, vehicle=None):
    """A node whose gun's round has `spawners` (or is the vehicle `vehicle`)."""
    projectile = {"spawners": list(spawners)}
    if vehicle:
        projectile.update(vehicle=True, template=vehicle)
    return {"name": "gun", "extras": {"fireArms": {"projectile": projectile}}}


def model_tree(root: Path, rows: list, glbs: dict) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    (root / "models.json").write_text(json.dumps(rows))
    for name, nodes in glbs.items():
        (root / name).write_bytes(glb({"nodes": nodes}))
    return root


class ParkedTests(unittest.TestCase):
    """What the page parks with a level at its load: each pad's vehicles and
    what every round stands up, from the model files it loads."""

    def test_what_a_round_stands_up(self) -> None:
        nodes = [
            gun({"templates": {"0": "Pak40"}},
                # A kit a round lays is not the pool's.
                {"templates": {"1": "Medkit"}, "objects": {"Medkit": {"kind": "Kit"}}},
                # An object that draws nothing: what its own spawners make.
                {"templates": {"0": "DummyPCO"},
                 "objects": {"DummyPCO": {"drawn": False,
                                          "logic": {"spawners": [{"templates": {"0": "Torpedo"}}]}}}}),
            gun(vehicle="WasserfallRocket"),
            {"name": "post", "extras": {"logicObject": {"spawners": [{"templates": {"2": "TimeLimitedSpawn"}}]}}},
        ]
        self.assertEqual({"Pak40", "Torpedo", "WasserfallRocket", "TimeLimitedSpawn"},
                         elc.round_templates(nodes))

    def test_the_model_the_page_loads_for_a_template(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            mod = model_tree(Path(tmp) / "models" / "mods" / "m", [
                {"name": "Tiger", "glb": "Tiger.glb", "variants": [
                    {"glb": "Tiger.glb", "configuration": "complex"},
                    {"glb": "Tiger.lvl.glb", "configuration": "complex", "level": "Lvl"},
                    {"glb": "Tiger.fp.glb", "configuration": "complex", "firstPerson": True},
                    {"glb": "Tiger.simple.glb", "configuration": "simple"}]},
                # The last row of a name is the one (`new Map(rows)`).
                {"name": "Old", "glb": "Old1.glb"}, {"name": "old", "glb": "Old2.glb"},
                {"name": "Bare", "glb": "Bare.glb",
                 "variants": [{"glb": "Bare.simple.glb", "configuration": "simple"}]},
            ], {})
            vanilla = model_tree(Path(tmp) / "models", [
                {"name": "Tiger", "glb": "VanillaTiger.glb"},
                {"name": "Willys", "glb": "Willys.glb",
                 "variants": [{"glb": "Willys.glb", "configuration": "complex", "sha": "abc"}]},
            ], {})
            trees = elc.ModelTrees([(mod, None), (vanilla, None)])
            # The mod's tree decides; this level's variant, else no level's.
            self.assertEqual((0, "Tiger.lvl.glb", None), trees.pick("tiger", "LVL"))
            self.assertEqual((0, "Tiger.glb", None), trees.pick("Tiger", "other"))
            self.assertEqual((0, "Old2.glb", None), trees.pick("OLD", ""))
            self.assertEqual((0, "Bare.glb", None), trees.pick("Bare", ""))
            self.assertEqual((1, "Willys.glb", "abc"), trees.pick("Willys", ""))
            self.assertIsNone(trees.pick("Nowhere", ""))

    def test_a_model_is_read_from_its_tree_the_store_or_the_live_site(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            mod = model_tree(root / "models" / "mods" / "m", [
                {"name": "Tiger", "glb": "Tiger.glb"},
                {"name": "Willys", "glb": "Willys.glb", "sha": "abc"},
                {"name": "Zero", "glb": "Zero.glb", "sha": "def"},
                {"name": "Kubel", "glb": "Kubel.glb"},
            ], {"Tiger.glb": [{"name": "t", "extras": {"geometry": "Tiger_M1"}}]})
            (root / "glbs").mkdir()
            (root / "glbs" / "abc.glb").write_bytes(glb({"nodes": [{"name": "w", "extras": {"geometry": "Willys_M1"}}]}))
            live = {"https://live/glbs/def.glb": glb({"nodes": [{"name": "z", "extras": {"geometry": "Zero_M1"}}]}),
                    "https://live/models/mods/m/Kubel.glb": glb({"nodes": [{"name": "k", "extras": {"geometry": "Kubel_M1"}}]})}
            asked = []

            def fetch(url, first=None, last=None):
                asked.append(url)
                if url not in live:
                    raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)
                return live[url][first:last + 1]

            trees = elc.ModelTrees([(mod, "https://live/models/mods/m")], store=root / "glbs",
                                   live_store="https://live/glbs", fetch=fetch)
            self.assertEqual({"tiger_m1"}, elc.node_geometries(trees.nodes("Tiger", "")))
            self.assertEqual({"willys_m1"}, elc.node_geometries(trees.nodes("Willys", "")))
            self.assertEqual({"zero_m1"}, elc.node_geometries(trees.nodes("Zero", "")))
            self.assertEqual({"kubel_m1"}, elc.node_geometries(trees.nodes("Kubel", "")))
            # Read once each.
            trees.nodes("Zero", "")
            self.assertEqual(["https://live/glbs/def.glb"] * 2 + ["https://live/models/mods/m/Kubel.glb"] * 2,
                             asked)

    def test_the_pads_and_the_rounds_breadth_first(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            mod = model_tree(Path(tmp) / "m", [
                {"name": "Pak40", "glb": "Pak40.glb"}, {"name": "Shell", "glb": "Shell.glb"},
                {"name": "Tiger", "glb": "Tiger.glb", "variants": [
                    {"glb": "Tiger.glb", "configuration": "complex"},
                    {"glb": "Tiger.lvl.glb", "configuration": "complex", "level": "lvl"}]},
            ], {
                "Pak40.glb": [{"name": "p", "extras": {"sourceGeometry": "Pak40_M1"}},
                              gun({"templates": {"0": "Shell"}})],
                "Shell.glb": [{"name": "s", "extras": {"geometry": "Shell_M1"}},
                              gun({"templates": {"0": "Pak40"}})],
                "Tiger.lvl.glb": [{"name": "t", "extras": {"sourceGeometry": "TigerLvl_Hull_M1"}}],
                "Tiger.glb": [{"name": "t", "extras": {"sourceGeometry": "Tiger_Hull_M1"}}],
            })
            trees = elc.ModelTrees([(mod, None)])
            scene = [gun({"templates": {"0": "Pak40"}})]
            report = {"level": "lvl", "objectSpawns": [{"vehicle": "Kubel", "templates": {"2": "Tiger"}}]}
            self.assertEqual({"pak40_m1", "shell_m1", "tigerlvl_hull_m1"},
                             elc.parked_geometries(scene, report, trees, "lvl"))
            self.assertEqual(set(), elc.parked_geometries(scene, report, None, "lvl"))
            # And into the cut, beside the level's own walk.
            _t, geometries, _c = elc.reach_with_scene(LIBRARY, ["Bunker"], scene, report, trees)
            self.assertTrue({"bunker_m1", "pak40_m1", "shell_m1", "tigerlvl_hull_m1"} <= geometries)


class WriteTests(unittest.TestCase):
    def test_the_file_and_the_row_key_and_the_index_as_it_was_written(self) -> None:
        for indent in (1, 2):
            with tempfile.TemporaryDirectory() as tmp:
                tree = Path(tmp)
                rows = [{"name": "Lvl", "glb": "lvl/scene.glb"}, {"name": "B", "glb": "b/scene.glb"}]
                text = json.dumps(rows, indent=indent) + "\n"
                size = elc.write_level(tree, rows[0], {"roots": ["a"], "meshes": {}})
                self.assertEqual("lvl/collision-meshes.json", rows[0]["collision"])
                written = (tree / "lvl" / "collision-meshes.json").read_text()
                self.assertEqual('{"roots":["a"],"meshes":{}}', written)
                self.assertEqual(len(written), size)
                out = elc.dump_index(rows, text)
                self.assertEqual(json.dumps(rows, indent=indent) + "\n", out)
                # Cleared: the file and the key go.
                elc.write_level(tree, rows[0], None)
                self.assertNotIn("collision", rows[0])
                self.assertFalse((tree / "lvl" / "collision-meshes.json").exists())


if __name__ == "__main__":
    unittest.main()
