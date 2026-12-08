"""`hydrate_tree.py`: what a thin tree fetches from the volume, and what it keeps.

No network and no cluster: the plan and the manifest reading are pure.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import hydrate_tree as H  # noqa: E402


class Plan(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.viewer = Path(self.tmp.name)
        self.tree = "models/mods/x"
        (self.viewer / self.tree).mkdir(parents=True)
        self.patch = mock.patch.object(H, "VIEWER", self.viewer)
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.tmp.cleanup()

    def put(self, rel, data=b"x", mtime=None):
        p = self.viewer / self.tree / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        if mtime is not None:
            os.utime(p, (mtime, mtime))
        return p

    def test_missing_and_symlinked_files_are_fetched(self):
        target = self.viewer / "cache.json"
        target.write_bytes(b"{}")
        (self.viewer / self.tree / "scene.json").symlink_to(target)
        p = H.plan(self.tree, {"a.glb": (3, 0), "scene.json": (2, 0)}, take_newer=False)
        self.assertEqual(["a.glb"], p["missing"])
        self.assertEqual(["scene.json"], p["symlink"])
        self.assertEqual({"a.glb", "scene.json"}, set(p["fetch"]))

    def test_a_newer_local_file_is_another_sessions_work_and_kept(self):
        now = time.time()
        self.put("vehicle-sounds.json", b"local, longer", mtime=now)
        p = H.plan(self.tree, {"vehicle-sounds.json": (3, int(now) - 3600)}, take_newer=True)
        self.assertEqual(["vehicle-sounds.json"], p["newer_local"])
        self.assertEqual([], p["fetch"])

    def test_a_same_size_manifest_newer_on_the_volume_is_fetched(self):
        # FHSW's models.json: 391 shas moved and not one byte of length.
        now = time.time()
        self.put("models.json", b"abc", mtime=now - 86400)
        p = H.plan(self.tree, {"models.json": (3, int(now))}, take_newer=True)
        self.assertEqual(["models.json"], p["fetch"])
        self.assertEqual([], H.plan(self.tree, {"models.json": (3, int(now))}, take_newer=False)["fetch"])

    def test_keep_holds_a_file_the_volume_has_newer(self):
        now = time.time()
        self.put("maps.json", b"a", mtime=now - 86400)
        p = H.plan(self.tree, {"maps.json": (9, int(now))}, take_newer=True,
                   keep=frozenset({f"{self.tree}/maps.json"}))
        self.assertEqual(["maps.json"], p["kept"])
        self.assertEqual([], p["fetch"])

    def test_names_differing_only_in_case_are_never_fetched_in_a_circle(self):
        self.put("sounds/No2.mp3", b"one")
        remote = {"sounds/No2.mp3": (5, int(time.time()) + 99), "sounds/no2.mp3": (7, int(time.time()) + 99)}
        p = H.plan(self.tree, remote, take_newer=True)
        if (self.viewer / self.tree / "sounds/no2.mp3").exists():   # a case-insensitive disk
            self.assertEqual({"sounds/No2.mp3", "sounds/no2.mp3"}, set(p["case_pair"]))
        else:
            self.assertEqual(["sounds/No2.mp3"], p["case_pair"])
        self.assertNotIn("sounds/No2.mp3", p["fetch"])

    def test_store_named_reads_every_manifest_that_records_a_sha(self):
        t = self.viewer / self.tree
        (t / "models.json").write_text(json.dumps([
            {"glb": "A.glb", "sha": "a1", "cockpit": "A.cockpit.glb", "cockpitSha": "a2",
             "variants": [{"glb": "A.wreck.glb", "sha": "a3"}, {"glb": "A.glb", "sha": "a1"}]},
            {"glb": "B.glb"}]))
        (t / "viewmodels").mkdir()
        (t / "viewmodels" / "index.json").write_text(json.dumps(
            {"format": "bf1942-rig-index/2", "rigs": ["S__W"], "sha": {"S__W.fp.glb": "r1"}}))
        (t / "poses").mkdir()
        (t / "poses" / "index.json").write_text(json.dumps(
            {"format": "x", "glb": ["S__W"], "sha": {"S__W.pose.glb": "p1", "gaits/run.gait.glb": "g1"}}))
        self.assertEqual({"A.glb": "a1", "A.cockpit.glb": "a2", "A.wreck.glb": "a3",
                          "viewmodels/S__W.fp.glb": "r1", "poses/S__W.pose.glb": "p1",
                          "poses/gaits/run.gait.glb": "g1"}, H.store_named(t))

    def test_case_pairs(self):
        self.assertEqual({"a/X.glb", "a/x.glb"}, H.case_pairs(["a/X.glb", "a/x.glb", "a/Y.glb"]))


if __name__ == "__main__":
    unittest.main()
