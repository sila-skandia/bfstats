"""scripts/publish-mesh-delta.py refuses a tree's shared collision file whose
level files were cut from another copy of it.

features/replay-performance, "A phone's memory". Each level reads its own
`<level>/collision-meshes.json` (`extract_level_collision.py`), which records
the sha256 of the `_shared/collision-meshes.json` it was cut from. The
sentence these tests defend:

    a publish that sends a tree's shared collision file, or any of its level
    files, sends nothing while a level file of that tree names another shared
    file than the one beside it, or names none; a tree whose shared file is
    not in the local tree is not checked.
"""

# watches: nothing
# (its folder scan reads a temp tree, not repo code; scripts/select_model_tests.py)
from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import extract_level_collision as elc  # noqa: E402

SCRIPT = Path(__file__).resolve().parents[3] / "scripts" / "publish-mesh-delta.py"
spec = importlib.util.spec_from_file_location("publish_mesh_delta_cuts", SCRIPT)
publisher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)


class LevelCollisionSourceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def write(self, rel: str, text: str) -> Path:
        path = self.base / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    def shared(self, tree: str, body: str) -> dict:
        path = self.write(f"{tree}_shared/collision-meshes.json", body)
        return elc.source_of(path)

    def cut(self, rel: str, source: dict | None) -> None:
        doc = elc.subset({"meshes": {}}, set(), set(), {"tiger"}, source)
        self.write(rel, json.dumps(doc, separators=(",", ":")))

    def local(self) -> dict[str, int]:
        return {p.relative_to(self.base).as_posix(): p.stat().st_size
                for p in self.base.rglob("*") if p.is_file()}

    def check(self, send: list[str]) -> list[str]:
        return publisher.collision_source_problems(self.base, self.local(), send)

    def test_level_files_cut_from_the_shared_file_beside_them_go(self) -> None:
        source = self.shared("mods/m/", '{"meshes":{}}')
        self.cut("mods/m/lvl/collision-meshes.json", source)
        self.cut("mods/m/other/collision-meshes.json", source)
        self.assertEqual([], self.check(["mods/m/_shared/collision-meshes.json",
                                         "mods/m/lvl/collision-meshes.json"]))

    def test_a_reextracted_shared_file_stops_the_publish_until_its_levels_are_recut(self) -> None:
        old = self.shared("mods/m/", '{"meshes":{}}')
        self.cut("mods/m/lvl/collision-meshes.json", old)
        self.shared("mods/m/", '{"meshes":{"tiger_hull":{}}}')
        self.assertEqual(["mods/m/lvl/collision-meshes.json"],
                         self.check(["mods/m/_shared/collision-meshes.json"]))

    def test_a_level_file_that_names_no_shared_file_stops_it(self) -> None:
        self.shared("mods/m/", '{"meshes":{}}')
        self.cut("mods/m/lvl/collision-meshes.json", None)
        self.assertEqual(["mods/m/lvl/collision-meshes.json"],
                         self.check(["mods/m/lvl/collision-meshes.json"]))

    def test_the_vanilla_tree_at_the_root_is_checked_too(self) -> None:
        old = self.shared("", '{"meshes":{}}')
        self.cut("Wake/collision-meshes.json", old)
        self.shared("", '{"meshes":{"x":{}}}')
        self.assertEqual(["Wake/collision-meshes.json"], self.check(["_shared/collision-meshes.json"]))

    def test_a_tree_without_its_shared_file_here_is_not_checked(self) -> None:
        self.cut("mods/m/lvl/collision-meshes.json", {"sha256": hashlib.sha256(b"x").hexdigest(),
                                                       "bytes": 1})
        self.assertEqual([], self.check(["mods/m/lvl/collision-meshes.json"]))

    def test_a_publish_that_sends_no_collision_file_is_not_checked(self) -> None:
        self.shared("mods/m/", '{"meshes":{}}')
        self.cut("mods/m/lvl/collision-meshes.json", None)
        self.write("mods/m/lvl/scene.json", "{}")
        self.assertEqual([], self.check(["mods/m/lvl/scene.json"]))


if __name__ == "__main__":
    unittest.main()
