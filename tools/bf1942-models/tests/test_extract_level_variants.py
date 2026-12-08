"""`extract_level_variants.py`: a level's re-declared template as a model of its
own, and how its row lands in a mod tree's catalogue."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import extract_level_variants as elv  # noqa: E402
from bf42.con import ChildRef  # noqa: E402


def row(glb: str, configuration: str = "complex", first_person: bool = False) -> dict:
    return {"glb": glb, "report": glb.replace(".glb", ".report.json"), "level": "Raid_on_Agheila",
            "configuration": configuration, "lod": 0, "firstPerson": first_person,
            "parts": 8, "triangles": 2543, "texturesResolved": 10, "texturesMissing": []}


class InstallTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = Path(tempfile.mkdtemp())
        self.scratch = self.dir / "scratch"
        self.tree = self.dir / "mods" / "xpack2"
        self.vanilla = self.dir / "models"
        for d in (self.scratch, self.tree, self.vanilla):
            d.mkdir(parents=True)
        for name in ("Willy.Raid_on_Agheila", "Willy.wreck.Raid_on_Agheila", "Willy.cockpit.Raid_on_Agheila"):
            (self.scratch / f"{name}.glb").write_bytes(b"glb:" + name.encode())
            (self.scratch / f"{name}.report.json").write_text(json.dumps({"armor": {"hitpoints": 50.0}}))
        (self.vanilla / "models.json").write_text(json.dumps([
            {"name": "Willy", "category": "land", "factions": ["Allies"], "sides": ["Allied"],
             "levels": ["Truk"], "glb": "Willy.glb", "thumb": "thumbs/Willy.png", "variants": []},
        ]))
        self.fragment = {"mod": "XPack2", "level": "Raid_on_Agheila", "templates": {"Willy": [
            row("Willy.Raid_on_Agheila.glb"), row("Willy.wreck.Raid_on_Agheila.glb", "wreck"),
            row("Willy.cockpit.Raid_on_Agheila.glb", first_person=True)]}}

    def test_a_template_the_tree_lacks_is_made_from_vanillas_entry(self) -> None:
        (self.tree / "models.json").write_text(json.dumps([{"name": "Flettner", "variants": []}]))
        written = elv.install(self.fragment, self.scratch, self.tree, self.vanilla)
        catalogue = json.loads((self.tree / "models.json").read_text())
        willy = next(e for e in catalogue if e["name"] == "Willy")
        self.assertEqual(willy["mod"], "XPack2")
        self.assertEqual(willy["glb"], "Willy.Raid_on_Agheila.glb")
        self.assertEqual(willy["levels"], ["Raid_on_Agheila"])
        self.assertEqual(willy["category"], "land")
        self.assertNotIn("thumb", willy)
        self.assertEqual([v["glb"] for v in willy["variants"]],
                         ["Willy.Raid_on_Agheila.glb", "Willy.wreck.Raid_on_Agheila.glb"])
        self.assertIn("Willy.wreck.Raid_on_Agheila.glb", written)
        self.assertEqual((self.tree / "Willy.Raid_on_Agheila.glb").read_bytes(), b"glb:Willy.Raid_on_Agheila")

    def test_an_entry_the_tree_has_gains_the_variants_once(self) -> None:
        (self.tree / "models.json").write_text(json.dumps([
            {"name": "Willy", "glb": "Willy.glb", "variants": [{"glb": "Willy.glb", "level": None}]}]))
        elv.install(self.fragment, self.scratch, self.tree, self.vanilla)
        elv.install(self.fragment, self.scratch, self.tree, self.vanilla)
        willy = json.loads((self.tree / "models.json").read_text())[0]
        self.assertEqual([v["glb"] for v in willy["variants"]],
                         ["Willy.glb", "Willy.Raid_on_Agheila.glb", "Willy.wreck.Raid_on_Agheila.glb"])
        self.assertEqual(willy["glb"], "Willy.glb")


class FakeTemplate:
    def __init__(self, name, kind="PlayerControlObject", source="", geometry=None, children=(), invisible=False):
        self.name, self.kind, self.source, self.geometry = name, kind, source, geometry
        self.invisible = invisible
        self.children = [ChildRef(c) for c in children]


class FakeLibrary:
    def __init__(self, *templates):
        self.objects = {t.name.lower(): t for t in templates}

    def object(self, name):
        return self.objects.get(str(name).lower())


LEYTE = "bf1942/levels/Leyte_of_Kamikaze/Objects/"


class OwnPlacedTest(unittest.TestCase):
    """Leyte of Kamikaze's spawners place its own hangars and fortress gun, which
    the chain declares nowhere: a replay drew nothing for them (2026-12-08)."""

    def setUp(self) -> None:
        self.library = FakeLibrary(
            FakeTemplate("Leyte_hangar", source=LEYTE + "FH_Midway_Hangar/Objects.con",
                         children=["LOD_Leyte_Hangar"]),
            FakeTemplate("LOD_Leyte_Hangar", kind="LodObject", source=LEYTE + "FH_Midway_Hangar/Objects.con",
                         children=["Leyte_Hangar_Complex"]),
            FakeTemplate("Leyte_Hangar_Complex", kind="SimpleObject", source=LEYTE + "x.con",
                         geometry="Leyte_Hangar_M1"),
            # An objective's controller: a template with nothing to draw.
            FakeTemplate("AxisFleet_DummyPCO", source=LEYTE + "Obj/Objects.con"),
            FakeTemplate("USobj1_killerPCO", source=LEYTE + "Obj/Objects.con",
                         children=["DirectorAxis_Engine"]),
            FakeTemplate("DirectorAxis_Engine", kind="Engine", source="objects/x.con"),
            # A pickup kit the level declares: drawn as an item, not a hull.
            FakeTemplate("3GB_ATHawkins", kind="Kit", source=LEYTE + "Kits/x.con", geometry="Kit_Allied_AT"),
            # A spawn post's dummy box, created invisible: the bake never draws it.
            FakeTemplate("japspawn64", source=LEYTE + "Spawn/Objects.con", geometry="TimeLimitedSpawn_dummy_m1",
                         invisible=True, children=["TimeLimitedSpawnEngine"]),
            FakeTemplate("TimeLimitedSpawnEngine", kind="Engine", source=LEYTE + "Spawn/Objects.con"),
            # A chain vehicle the level only places.
            FakeTemplate("Gearing", source="objects/Vehicles/Sea/Gearing/Objects.con", geometry="Gearing_M1"),
        )
        self.chain = FakeLibrary(FakeTemplate("Gearing", source="objects/Vehicles/Sea/Gearing/Objects.con"))
        self.placed = {"Leyte_hangar", "AxisFleet_DummyPCO", "USobj1_killerPCO", "3GB_ATHawkins", "Gearing",
                       "japspawn64"}

    def test_only_the_levels_own_drawn_placed_objects(self) -> None:
        self.assertEqual(elv.own_placed(self.placed, self.library, self.chain, "Leyte_of_Kamikaze", {}),
                         ["Leyte_hangar"])

    def test_one_the_catalogue_draws_on_the_level_is_left(self) -> None:
        plain = {"leyte_hangar": {"name": "Leyte_hangar", "glb": "Leyte_hangar.glb", "configuration": "complex"}}
        self.assertEqual(elv.own_placed(self.placed, self.library, self.chain, "Leyte_of_Kamikaze", plain), [])
        other = {"leyte_hangar": {"name": "Leyte_hangar", "level": "Midway", "configuration": "complex",
                                  "variants": [{"level": "Midway", "configuration": "complex"}]}}
        self.assertEqual(elv.own_placed(self.placed, self.library, self.chain, "Leyte_of_Kamikaze", other),
                         ["Leyte_hangar"])

    def test_a_new_entry_takes_the_levels_category_and_a_second_level_joins_it(self) -> None:
        d = Path(tempfile.mkdtemp())
        scratch, tree = d / "scratch", d / "fhsw"
        scratch.mkdir(); tree.mkdir()
        (tree / "models.json").write_text("[]")
        for level in ("Leyte_of_Kamikaze", "Midway"):
            glb = f"Leyte_hangar.{level}.glb"
            (scratch / glb).write_bytes(b"glb")
            (scratch / glb.replace(".glb", ".report.json")).write_text("{}")
            fragment = {"mod": "FHSW", "level": level, "categories": {"Leyte_hangar": "object"},
                        "templates": {"Leyte_hangar": [dict(row(glb), level=level)]}}
            elv.install(fragment, scratch, tree, None)
        entry, = json.loads((tree / "models.json").read_text())
        self.assertEqual(entry["category"], "object")
        self.assertEqual(entry["glb"], "Leyte_hangar.Leyte_of_Kamikaze.glb")
        self.assertEqual(entry["levels"], ["Leyte_of_Kamikaze", "Midway"])
        self.assertEqual([v["level"] for v in entry["variants"]], ["Leyte_of_Kamikaze", "Midway"])


if __name__ == "__main__":
    unittest.main()
