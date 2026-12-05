"""Which collision file a level's bodies read: `viewer/collision-table.js`,
under node through `collision_table_harness.mjs`, and its wiring in the page.

features/replay-performance, "A phone's memory". The sentence these tests
defend:

    a level whose `maps.json` row names its own `collision-meshes.json`
    (`extract_level_collision.py`) reads that file and not the tree's
    108 MB shared one; a level without one, or whose own file cannot be
    read, reads the shared file as before; either is held with its
    collision layers' lists as typed arrays of the values every reader
    takes from them; when anything under the level's
    scene, or a body built later, needs a mesh the shared file has and the
    level's own does not, the shared file is read into the same table, once,
    and at the load before any body is built; and another level reads its
    own file afresh.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

HARNESS = Path(__file__).resolve().parent / "collision_table_harness.mjs"
VIEWER = Path(__file__).resolve().parent.parent / "viewer"


def run_harness() -> dict:
    proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    return json.loads(proc.stdout)


class CollisionTableTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        if shutil.which("node") is None:
            raise unittest.SkipTest("node is not installed")
        cls.r = run_harness()

    def test_a_level_with_its_own_file_reads_only_that(self) -> None:
        own = self.r["own"]
        self.assertEqual(["/maps/mods/m/lvl/collision-meshes.json"], own["asked"])
        self.assertTrue(own["busted"])
        # The same level again: the same table, no second read.
        self.assertTrue(own["same"])
        self.assertEqual(["tiger_hull"], own["meshes"])
        # What the file says of itself is out of every walk over the table.
        self.assertEqual([], own["kept"])
        self.assertTrue(own["partial"])
        self.assertEqual("/maps/mods/m/lvl/collision-meshes.json", own["source"])

    def test_the_layers_are_held_as_typed_arrays_of_the_same_values(self) -> None:
        c = self.r["compact"]
        self.assertEqual({"v": "Float32Array", "vm": "Uint32Array", "f": "Uint32Array",
                          "fm": "Uint32Array", "n": "Float32Array"}, c["layer"])
        self.assertEqual({"v": "Float32Array", "vm": "Uint32Array", "f": "Uint32Array",
                          "fm": "Uint32Array", "n": "Float32Array"}, c["empty"])
        # Positions and normals as every reader takes them (Float32Array.from);
        # an index wider than 16 bits kept whole.
        self.assertTrue(c["float32"])
        self.assertEqual({"vm": [4], "f": [0, 0, 0], "fm": [70000], "n": [0, 1, 0]},
                         {k: v for k, v in c["values"].items() if k != "v"})
        self.assertEqual([-2, 3.25], c["values"]["v"][1:])
        # A list a Uint32Array cannot hold stays a list.
        self.assertEqual({"v": "Float32Array", "f": "Uint32Array", "fm": "Array"}, c["coarse"])
        self.assertTrue(c["bbox"])

    def test_the_levels_own_scene_needs_nothing_more(self) -> None:
        own = self.r["own"]
        # Its vehicles by alias in any case, its statics (no mesh of the
        # index), under a three.js `traverse` too.
        self.assertEqual([], own["missingLevel"])
        self.assertEqual([], own["missingTraversed"])
        self.assertTrue(own["ensuredSame"])
        self.assertEqual(0, own["sharedReads"])
        self.assertEqual([True, True, True], own["covers"])
        self.assertEqual(0, own["warned"])

    def test_what_a_scene_needs_beyond_the_cut_is_named(self) -> None:
        own = self.r["own"]
        # By a geometry's alias, and by a mesh file's own name.
        self.assertEqual(["sherman_hull"], own["missingSherman"])
        self.assertEqual(["willy_hull"], own["missingWilly"])

    def test_the_load_reads_the_shared_file_in_before_any_body_once(self) -> None:
        e = self.r["ensure"]
        self.assertEqual(1, e["sharedReads"])
        # What the shared file brings in is held the same way.
        self.assertEqual(["Float32Array", "Float32Array"], e["widenedKinds"])
        self.assertTrue(e["same"])
        self.assertEqual(["sherman_hull", "tiger_hull", "willy_hull"], e["meshes"])
        self.assertEqual(["sherman_hull_m1", "tiger_hull_m1"], e["geometries"])
        self.assertEqual({"tiger": 1, "sherman": 1}, e["mobility"])
        self.assertEqual(["bunker_m1", "house_m1"], e["coarse"])
        self.assertFalse(e["partial"])
        self.assertEqual([], e["missing"])
        self.assertTrue(e["cover"])
        self.assertEqual(1, e["warned"])
        self.assertEqual("1 mesh outside this level's collision file (sherman_hull): reading the tree's",
                         e["said"])

    def test_another_level_reads_its_own_file_afresh(self) -> None:
        n = self.r["next"]
        self.assertEqual(["willy_hull"], n["meshes"])
        self.assertTrue(n["different"])
        self.assertTrue(n["partial"])
        self.assertEqual([[], ["tiger_hull"]], n["missing"])
        self.assertIsNone(n["widening"])

    def test_a_body_built_later_asks_and_the_next_one_has_it(self) -> None:
        c = self.r["cover"]
        self.assertFalse(c["now"])
        self.assertFalse(c["coverAgain"])
        self.assertEqual(1, c["sharedReads"])
        self.assertTrue(c["same"])
        self.assertTrue(c["after"])
        self.assertFalse(c["partial"])
        # Said once, naming the body.
        self.assertEqual(1, c["warned"])
        self.assertEqual("Sherman reads 1 mesh outside this level's collision file: reading the tree's",
                         c["said"])

    def test_a_level_file_that_cannot_be_read_falls_back_to_the_shared_one(self) -> None:
        u = self.r["unread"]
        self.assertEqual(["/maps/mods/m/lvl/collision-meshes.json",
                          "/maps/mods/m/_shared/collision-meshes.json"], u["asked"])
        self.assertEqual(["sherman_hull", "tiger_hull", "willy_hull"], u["meshes"])
        self.assertFalse(u["partial"])
        self.assertEqual([], u["missing"])
        self.assertTrue(u["cover"])
        self.assertIsNone(u["widening"])
        self.assertEqual(1, u["warned"])

    def test_a_level_without_a_row_key_reads_the_shared_file(self) -> None:
        w = self.r["whole"]
        self.assertEqual(["/maps/mods/m/_shared/collision-meshes.json"], w["asked"])
        self.assertEqual(3, w["meshes"])
        self.assertFalse(w["partial"])
        self.assertTrue(w["cover"])

    def test_a_level_left_before_its_file_landed_leaves_the_next_levels_table(self) -> None:
        race = self.r["race"]
        self.assertEqual(["willy_hull"], race["fast"])
        self.assertEqual(["willy_hull"], race["late"])
        self.assertEqual(["willy_hull"], race["table"])

    def test_a_shared_file_landing_after_its_level_was_left_goes_nowhere(self) -> None:
        left = self.r["leftWhileWidening"]
        self.assertEqual(["tiger_hull"], left["first"])
        self.assertEqual(["willy_hull"], left["next"])
        self.assertTrue(left["landed"])
        self.assertTrue(left["partial"])

    def test_a_shared_file_that_cannot_be_read_is_asked_for_once(self) -> None:
        f = self.r["widenFails"]
        self.assertEqual(["tiger_hull"], f["meshes"])
        self.assertTrue(f["same"])
        self.assertTrue(f["partial"])
        self.assertEqual(1, f["sharedReads"])
        # The load that asked, and the read that failed.
        self.assertEqual(2, f["warned"])

    def test_the_page_checks_the_level_at_load_and_each_body(self) -> None:
        page = (VIEWER / "map.html").read_text()
        self.assertIn("get levelCollision() {", page)
        self.assertIn("?.collision ?? null;", page)
        hulls = (VIEWER / "hull-bodies.js").read_text()
        self.assertIn("import { createCollisionTable } from './collision-table.js';", hulls)
        self.assertIn("collisionTable.load({ levelUrl, sharedUrl })", hulls)
        self.assertIn("if (meshes && root) await collisionTable.ensure([root]);", hulls)
        # Both kinds of body ask before their parts are described.
        self.assertEqual(2, hulls.count("collisionTable.cover(node);"))
        load = (VIEWER / "level-load.js").read_text()
        self.assertIn("page.loadCollisionMeshes(dir, level.currentRoot)", load)


if __name__ == "__main__":
    unittest.main()
