"""A phone's window of built hulls: replay.js `buildHulls`, `hullWindow` and
`releaseFarHulls` under node through `replay_hull_window_harness.mjs`, and
map.html's `hullWindow` read as text.

features/replay-performance, "A phone's memory". The sentence these tests
defend:

    on a phone or a tablet only the hulls whose life comes within a minute
    of the playhead are built, and the rest are let go as the playhead
    leaves them, never one drawn or the one looked out of, and built again
    when it comes back; a computer builds and keeps every one, as before.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

HARNESS = Path(__file__).resolve().parent / "replay_hull_window_harness.mjs"
VIEWER = Path(__file__).resolve().parent.parent / "viewer"


class ReplayHullWindowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        if shutil.which("node") is None:
            raise unittest.SkipTest("node is not installed")
        proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=120)
        if proc.returncode != 0:
            raise AssertionError(proc.stderr)
        cls.r = json.loads(proc.stdout)
        cls.phone = cls.r["phone"]

    def test_the_recording_has_the_lives_the_steps_assume(self) -> None:
        self.assertEqual([[101, 1, 30], [102, 1, None], [105, 100, 140], [103, 200, 260], [104, 400, None]],
                         self.r["lives"])
        self.assertEqual([], self.r["warnings"])

    def test_a_phone_builds_only_what_comes_within_a_minute(self) -> None:
        start = self.phone["start"]
        self.assertEqual([101, 102], start["built"])
        # The rest wait, in the order the round makes them.
        self.assertEqual([105, 103, 104], start["pending"])
        self.assertEqual(2, start["version"])

    def test_a_hull_the_playhead_leaves_is_let_go_and_what_it_nears_is_built(self) -> None:
        step = self.phone["leftBehind"]
        self.assertEqual([102, 103, 105], step["built"])
        self.assertEqual([101, 104], step["pending"])
        # Taken out of the replay, its guns released, free to be built again,
        # and its tag base forgotten; the Sherman's kept.
        self.assertIsNone(step["jeepParent"])
        self.assertEqual(0, step["jeepGuns"])
        self.assertFalse(step["jeepTried"])
        self.assertEqual([2], step["tagBases"])
        # One for the pass that let go, one for each hull built.
        self.assertEqual(5, step["version"])

    def test_the_hull_looked_out_of_is_kept(self) -> None:
        step = self.phone["seated"]
        self.assertTrue(step["stukaKept"])
        self.assertEqual([102, 104, 105], step["built"])
        self.assertEqual([101, 103], step["pending"])

    def test_it_looks_for_hulls_to_let_go_every_two_seconds(self) -> None:
        step = self.phone["throttle"]
        self.assertEqual(0, step["soon"])
        self.assertEqual(7, step["soonVersion"])
        self.assertEqual(1, step["later"])
        self.assertEqual([102, 104], step["built"])
        # Put back in the order the round makes them.
        self.assertEqual([101, 105, 103], step["pending"])
        self.assertEqual(8, step["version"])

    def test_a_hull_let_go_is_built_again_when_the_playhead_comes_back(self) -> None:
        step = self.phone["back"]
        self.assertEqual([101, 102], step["built"])
        self.assertEqual([105, 103, 104], step["pending"])
        self.assertTrue(step["newJeep"])
        self.assertTrue(step["underReplay"])

    def test_a_drag_builds_nothing_ahead(self) -> None:
        self.assertEqual([102], self.phone["dragging"]["built"])
        self.assertEqual([101, 105, 103, 104], self.phone["dragging"]["pending"])
        # Let go of, the playhead still there: what is near is built.
        self.assertEqual([102, 103, 105], self.phone["dropped"]["built"])
        self.assertEqual([101, 104], self.phone["dropped"]["pending"])

    def test_a_computer_builds_and_keeps_every_hull(self) -> None:
        computer = self.r["computer"]
        self.assertEqual([101, 102, 103, 104, 105], computer["start"]["built"])
        self.assertEqual([], computer["start"]["pending"])
        self.assertEqual(computer["start"], computer["later"])
        self.assertFalse(computer["looked"])

    def test_only_a_positive_number_of_seconds_is_a_window(self) -> None:
        self.assertEqual([60, None, None, None, None, None, None, None], self.r["windows"])

    def test_the_rounds_strike_a_hull_built_where_one_was_let_go(self) -> None:
        cast = self.r["cast"]
        # The count is what it was and so is the clock: only the version
        # says the drawn hulls changed.
        self.assertTrue(cast["sameSize"])
        self.assertIsNone(cast["first"])
        self.assertEqual(cast["tigerTag"], cast["second"])
        self.assertEqual([102, 103], cast["listed"])

    def test_a_phone_or_a_tablet_keeps_a_minute_and_a_computer_every_hull(self) -> None:
        html = (VIEWER / "map.html").read_text(encoding="utf-8")
        self.assertIn("hullWindow: TOUCH_DEVICE ? 60 : null,", html)
        replay = (VIEWER / "replay.js").read_text(encoding="utf-8")
        # The minimap's marks are cached on the hulls built or let go, not
        # their count.
        self.assertIn("const built = this.hullsVersion;", replay)


if __name__ == "__main__":
    unittest.main()
