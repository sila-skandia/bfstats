"""The replay's minimap marks (features/round-replay-minimap): both sides on
the corner map while a round plays back, by the client's own marking rules
otherwise, with the followed player as the ring.

One node run (`replay_minimap_harness.mjs`), many assertions. The case is a
small recording written in the harness; the owner's Bocage round is read too
when `viewer/replays` (untracked) is on disk.

Why it exists. The 2026-09-29 report: "With the round replayer, the mini map
doesn't show anyone on it - like it would when playing in-game. I think it
makes sense to show both teams on the map." The corner map read the page's
own world, which a replay never fills, and so marked the level's parked
vehicles (hidden in the 3D view) and nobody else.
"""

from __future__ import annotations

import json
import math
import shutil
import subprocess
import unittest
from pathlib import Path

HARNESS = Path(__file__).resolve().parent / "replay_minimap_harness.mjs"

_cache: dict | None = None


def run_harness() -> dict:
    global _cache
    if _cache is not None:
        return _cache
    if shutil.which("node") is None:
        raise unittest.SkipTest("node is not installed")
    proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=600)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    _cache = json.loads(proc.stdout)
    return _cache


def by_pid(marks: dict) -> dict:
    return {s["pid"]: s for s in marks["soldiers"]}


def by_tmpl(marks: dict) -> dict:
    return {h["tmpl"]: h for h in marks["hulls"]}


class ReplayMinimapTests(unittest.TestCase):
    """At 5 s: A1 (Axis) on foot facing east, B1 (Allied) on foot, B2 driving
    a Sherman with B3 in its seat 1, an empty Tiger, a wrecked Hanomag, a
    Kubelwagen out of range since 2 s, and G1 (Axis) last seen at 3 s."""

    def setUp(self) -> None:
        self.r = run_harness()

    def test_both_sides_on_foot_are_marked(self) -> None:
        men = by_pid(self.r["free"])
        self.assertEqual(men[1]["team"], 1)
        self.assertEqual(men[2]["team"], 2)
        # The viewer's frame is BF1942's with z negated.
        self.assertEqual((men[1]["x"], men[1]["z"]), (100, -50))

    def test_heading_is_the_map_angle(self) -> None:
        men = by_pid(self.r["free"])
        self.assertAlmostEqual(men[1]["angle"], math.pi / 2, places=2)
        self.assertAlmostEqual(men[2]["angle"], 0, places=2)

    def test_a_crewed_hull_is_one_mark_in_its_crews_colour(self) -> None:
        free = self.r["free"]
        # B2 and B3 are aboard: no arrow of their own.
        self.assertNotIn(3, by_pid(free))
        self.assertNotIn(4, by_pid(free))
        shermans = [h for h in free["hulls"] if h["tmpl"] == "Sherman"]
        self.assertEqual(len(shermans), 1)
        self.assertEqual(shermans[0]["team"], 2)
        self.assertAlmostEqual(shermans[0]["angle"], math.pi / 2, places=2)

    def test_an_empty_hull_is_grey_and_a_wreck_is_not_marked(self) -> None:
        hulls = by_tmpl(self.r["free"])
        self.assertEqual(hulls["Tiger"]["team"], 0)
        self.assertNotIn("Hanomag", hulls)

    def test_an_empty_hull_out_of_range_is_not_marked(self) -> None:
        self.assertNotIn("Kubelwagen", by_tmpl(self.r["free"]))

    def test_a_last_sighting_is_faded(self) -> None:
        g1 = by_pid(self.r["free"])[5]
        self.assertFalse(g1["fresh"])
        self.assertEqual((g1["x"], g1["z"]), (0, -300))
        self.assertTrue(by_pid(self.r["free"])[1]["fresh"])

    def test_no_ring_of_its_own_on_a_free_camera(self) -> None:
        self.assertIsNone(self.r["free"]["focus"])

    def test_the_followed_man_is_the_ring(self) -> None:
        follow = self.r["followA1"]
        self.assertEqual((follow["focus"]["x"], follow["focus"]["z"]), (100, -50))
        self.assertAlmostEqual(follow["focus"]["angle"], math.pi / 2, places=2)
        self.assertNotIn(1, by_pid(follow))

    def test_the_followed_soldier_has_a_team_arrow_over_the_heading_ring(self) -> None:
        for side, tint in (("axis", [247, 52, 49]), ("allied", [75, 126, 252])):
            with self.subTest(side=side):
                marks = self.r["painted"][side]
                self.assertEqual([m["name"] for m in marks],
                                 ["minimap_icon_ring_32x32", "minimap_icon_soldier_16x16"])
                ring, arrow = marks
                self.assertEqual(tint, arrow["colour"])
                self.assertEqual(2 * arrow["w"], ring["w"])
                for k in ("x", "y", "angle"):
                    self.assertEqual(ring[k], arrow[k])
        self.assertEqual(["minimap_icon_ring_32x32"], [m["name"] for m in self.r["painted"]["driver"]])

    def test_the_followed_crew_is_the_ring_not_their_hull(self) -> None:
        for case in ("followDriver", "followGunner"):
            with self.subTest(case):
                follow = self.r[case]
                self.assertEqual((follow["focus"]["x"], follow["focus"]["z"]), (0, 0))
                self.assertNotIn("Sherman", by_tmpl(follow))
                self.assertNotIn(3, by_pid(follow))
                self.assertNotIn(4, by_pid(follow))

    def test_a_followed_man_out_of_range_leaves_the_ring_to_the_camera(self) -> None:
        follow = self.r["followG1"]
        self.assertIsNone(follow["focus"])
        self.assertFalse(by_pid(follow)[5]["fresh"])

    def test_the_key_follows_the_marks(self) -> None:
        self.assertTrue(self.r["key"]["same"])
        self.assertTrue(self.r["key"]["followChanges"])


class StudioMinimapTests(unittest.TestCase):
    """The studio's minimap is one player's game: his side only, as retail
    draws it. The 2026-11-19 report: "we should not show the other players
    in the minimap like we do on a regular recording play back. It's causing
    confusion among players thinking the uploader is hacking."
    """

    def setUp(self) -> None:
        self.r = run_harness()

    def test_an_axis_players_map_has_no_allies(self) -> None:
        marks = self.r["studioA1"]
        self.assertEqual({s["team"] for s in marks["soldiers"]}, {1})
        self.assertIn(5, by_pid(marks))
        self.assertNotIn(2, by_pid(marks))
        # The Allied-crewed Sherman is gone; the empty Tiger stays, grey.
        self.assertNotIn("Sherman", by_tmpl(marks))
        self.assertEqual(by_tmpl(marks)["Tiger"]["team"], 0)
        self.assertIsNotNone(marks["focus"])

    def test_the_side_holds_without_the_ring(self) -> None:
        # A camera of the clip's own (no ring): still B1's side, the Allies.
        marks = self.r["studioB1Free"]
        self.assertIsNone(marks["focus"])
        self.assertEqual({s["team"] for s in marks["soldiers"]}, {2})
        self.assertEqual(by_tmpl(marks)["Sherman"]["team"], 2)

    def test_a_player_out_of_range_keeps_his_side(self) -> None:
        marks = self.r["studioG1Gone"]
        self.assertEqual({s["team"] for s in marks["soldiers"]}, {1})
        self.assertNotIn("Sherman", by_tmpl(marks))

    def test_nobody_followed_marks_nobody(self) -> None:
        marks = self.r["studioNobody"]
        self.assertEqual(marks["soldiers"], [])
        self.assertEqual({h["team"] for h in marks["hulls"]}, {0})


class ReplayMinimapRealRoundTests(unittest.TestCase):
    """The owner's Bocage round, when it is on disk."""

    def setUp(self) -> None:
        rounds = run_harness()["rounds"]
        if "replay_20260928-133433" not in rounds:
            raise unittest.SkipTest("the Bocage recording is not on disk")
        self.round = rounds["replay_20260928-133433"]

    def test_both_sides_are_on_the_map(self) -> None:
        for t, moment in self.round["moments"].items():
            with self.subTest(t=t):
                self.assertGreater(moment["soldiers"]["1"] + moment["hulls"]["1"], 0)
                self.assertGreater(moment["soldiers"]["2"] + moment["hulls"]["2"], 0)

    def test_it_is_cheap_enough_for_a_frame(self) -> None:
        # The median call against a whole 60 fps frame: wall-clock, so the
        # bound is loose enough for a verify run on a loaded machine (a worst
        # call bounded at 8 ms failed at load average 25, 2026-09-29).
        self.assertGreaterEqual(self.round["calls"], 20)
        self.assertLess(self.round["medianMs"], 16)


if __name__ == "__main__":
    unittest.main()
