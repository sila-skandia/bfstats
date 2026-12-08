"""A soldier's collision look-ahead (`viewer/bot-route.js predictObstacles`,
ledger AI-119): `BBAvoid::calculateUrgency` 0x0855c650 predicts collisions
over the Mobile plug-in's `avoidCollisionLookAhead` (+0x2c), which both
`AITemplateMobile` ctors (0x085e0bf0, 0x085e0cb0) set to 5 s and no soldier
template changes, and plants a still object it will meet as a potential
obstacle (`addSlowMovingPathfindingObstacle` 0x0855d550), with the still
objects around it. The viewer had taken the soldier's look-ahead for 0.

And a route's leg widenings, which since 9bba931c run one search a tick
(`extendRoute`, `route.widen`): a first leg still being widened has no point
to steer at, and the route must stand until the widenings run out.

The harness runs on the module set `test_bot_ai.py` stages.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_bot_ai import MODULES, THREE_PACKAGE  # noqa: E402

HARNESS = Path(__file__).resolve().parent / "bot_route_harness.mjs"


def run_harness() -> dict:
    if shutil.which("node") is None:
        raise unittest.SkipTest("node is not installed")
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        for name, source in MODULES.items():
            if not source.exists():
                raise unittest.SkipTest(f"{source.name} is not in the tree")
            target = work / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
        (work / "node_modules" / "three" / "package.json").write_text(THREE_PACKAGE)
        (work / "package.json").write_text('{"type":"module"}\n')
        shutil.copyfile(HARNESS, work / "harness.mjs")
        proc = subprocess.run(["node", str(work / "harness.mjs")], capture_output=True, text=True, timeout=300)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    return json.loads(proc.stdout)


class SoldierLookAheadTests(unittest.TestCase):
    results: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.results = run_harness()

    def test_the_look_ahead_is_five_seconds_and_only_still_objects_count(self) -> None:
        self.assertEqual(self.results["lookAhead"], 5.0)
        # `getPotentialObstacleMaxSpeed`: 1.0 from the `AIPathfinding` ctor
        # (0x0847a7f0), not 0.
        self.assertEqual(self.results["maxSpeed"], 1.0)

    def test_a_still_friend_ahead_is_planted_before_contact(self) -> None:
        s = self.results["stillAhead"]
        self.assertEqual(s["planted"], 1)
        # At the friend, radius R_bot + R_object.
        self.assertEqual(s["obstacles"], [[0, 8, 2.0]])
        # The route is rebuilt around it (`addPotentialObstacle` marks it stale).
        self.assertTrue(s["routeCleared"])
        self.assertEqual(self.results["again"], 0)

    def test_the_reach_is_the_look_ahead_times_the_speed(self) -> None:
        self.assertEqual(self.results["beyondReach"], 0)
        self.assertEqual(self.results["insideReach"], 1)
        self.assertEqual(self.results["standing"], 0)

    def test_moving_bodies_are_left_to_the_avoid_behaviour(self) -> None:
        self.assertEqual(self.results["pacing"], 0)
        self.assertEqual(self.results["crossing"], 0)
        # Touching now plants it whatever its speed.
        self.assertEqual(self.results["touching"], 1)

    def test_a_walker_under_the_potential_obstacle_speed_is_planted(self) -> None:
        self.assertEqual(self.results["slowWalker"], 1)

    def test_a_planted_body_that_moves_on_or_goes_is_dropped(self) -> None:
        # `updatePotentialObstacles` 0x0852d880: faster than maxSpeed x 1.2
        # (0x086c4f64) drops it, so does the body being gone; under maxAge
        # (10 s) distance does not; past it the 25.5 m rule does.
        d = self.results["dropRules"]
        self.assertEqual(d["walkedOn"], 0)
        self.assertEqual(d["ambling"], 1)
        self.assertEqual(d["gone"], 0)
        self.assertEqual(d["youngFar"], 1)
        self.assertEqual(d["oldFar"], 0)
        self.assertEqual(d["contactFar"], 0)

    def test_the_still_objects_around_the_hit_come_with_it(self) -> None:
        c = self.results["cluster"]
        self.assertEqual(c["planted"], 2)
        self.assertEqual(sorted(c["ids"]), ["h:tank", "p:near"])
        self.assertAlmostEqual(c["tankRadius"], 4.5)

    def test_a_static_physical_object_is_planted_unless_the_bot_stands_in_it(self) -> None:
        f = self.results["staticFence"]
        self.assertEqual(f["planted"], 1)
        self.assertEqual(f["ids"], [f"s:1#{k}" for k in range(5)])
        self.assertAlmostEqual(f["radius"], 1.2)
        self.assertEqual(f["inside"], 0)

    def test_a_mounted_bot_does_not_run_the_soldier_prediction(self) -> None:
        self.assertEqual(self.results["mounted"], 0)

    def test_a_hull_is_planted_as_its_sub_spheres(self) -> None:
        s = self.results["subSpheres"]
        self.assertAlmostEqual(s["tank"]["r"], 7 / 3)
        self.assertEqual(len(s["tank"]["points"]), 2)
        self.assertAlmostEqual(s["tank"]["points"][0][1], -3.5 + 7 / 3)
        self.assertAlmostEqual(s["tank"]["points"][1][1], -3.5 + 14 / 3)
        self.assertEqual(s["tank"]["points"][0][0], 0)
        self.assertAlmostEqual(s["crate"]["r"], 0.5 * (4 + 4 + 4) ** 0.5)
        self.assertEqual(s["crate"]["points"], [[0, 0]])
        self.assertEqual([p[0] for p in s["planted"]], ["h:t#0", "h:t#1"])
        self.assertAlmostEqual(s["planted"][0][3], round(1 + 7 / 3, 3))

    def test_the_hull_the_plan_boards_is_no_obstacle(self) -> None:
        b = self.results["boardTarget"]
        self.assertEqual(sorted(b["before"]), ["h:gun#0", "p:a"])
        self.assertEqual(b["after"], ["p:a"])

    def test_the_soldiers_circles_go_when_he_takes_a_hull(self) -> None:
        m = self.results["mountDrops"]
        self.assertEqual(m["onFoot"], 2)
        self.assertEqual(m["mounted"], 1)
        self.assertEqual(m["kept"], ["contact"])


class LegWideningTests(unittest.TestCase):
    """A hull whose one leg only the third widening closes (a wall with its end
    58 m to the side), and one whose goal is walled in. One search a tick: the
    base box and the first widening in the tick the route is made, then one a
    tick. Before the fix a route with no point yet was failed in the tick it
    was made and replaced from the narrow box, so the hull never got a point
    and no path failure was counted. Found with test_sim_vehicles `tankDuel`
    (2026-09-26), whose orders threw the route away every tick and froze the
    PanzerIV 114 m short of North outpost the same way."""

    results: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.results = run_harness()

    def test_a_first_leg_the_third_widening_closes_is_driven(self) -> None:
        r = self.results["firstLegWidening"]
        self.assertEqual(r["steeredAt"], 2, r)
        self.assertEqual(r["widest"], 3, r)
        self.assertIsNone(r["failedAt"], r)
        self.assertEqual(r["pathFailures"], 0, r)
        self.assertEqual(r["throttle"], 1, r)

    def test_a_walled_in_goal_fails_after_the_last_widening(self) -> None:
        # Six widenings after the base box, one a tick: the route fails on
        # the sixth tick and counts as a path failure, which is what widens
        # the next attempt's base box (`bot._pathFailures`).
        r = self.results["goalWalledIn"]
        self.assertEqual(r["failedAt"], 5, r)
        self.assertEqual(r["widest"], 6, r)
        self.assertGreaterEqual(r["pathFailures"], 1, r)
        self.assertIsNone(r["steeredAt"], r)
        self.assertEqual(r["throttle"], 0, r)


class PathBudgetTests(unittest.TestCase):
    """The pathfinding slice (ledger AI-6): a local search is begun and stepped
    (`nav-search.js beginLocalSearch` / `stepLocalSearch`) so the bots' shared
    per-tick node budget (`bot-route.js newPathBudget`) can leave a leg's
    search mid-way and resume it next tick. On FHSW Operation Varsity twelve
    bots' unbudgeted searches put the frame's p95 at 58 ms
    (features/bot-path-budget)."""

    results: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.results = run_harness()

    def test_a_search_stepped_in_slices_answers_as_the_one_shot_search(self) -> None:
        r = self.results["slicedSearch"]
        self.assertTrue(r["samePath"], r)
        self.assertGreater(r["points"], 2, r)
        self.assertEqual(r["expandedWhole"], r["expandedSliced"], r)
        self.assertGreater(r["steps"], 1, r)

    def test_the_budget_caps_the_tick_and_every_hull_still_gets_its_answer(self) -> None:
        r = self.results["sharedBudget"]
        # No tick that served no overdue search expands more than the budget,
        # however many hulls want a leg; a widened box's search outgrows its
        # shares here and is served whole once overdue.
        self.assertLessEqual(r["maxExpandedCapped"], 600, r)
        self.assertGreater(r["maxExpanded"], 600, r)
        self.assertGreater(r["overdueTicks"], 0, r)
        # Some steps got no share: those hulls stood deferred, not failed.
        self.assertGreater(r["deferredSteps"], 0, r)
        self.assertFalse(r["failedEarly"], r)
        # Every hull's first search concluded (its route widened) within the run.
        for at in r["firstWidenAt"]:
            self.assertIsNotNone(at, r)
            self.assertLess(at, 30, r)
        self.assertEqual(r["standing"], [True, True, True], r)
        # A hull with no point holds its throttle, as it does while widening.
        self.assertEqual(r["throttles"], [0, 0, 0], r)

    def test_the_default_budget_is_one_capped_search_a_tick(self) -> None:
        self.assertEqual(self.results["budgetDefault"], 0x400 * 8)

    def test_a_search_that_stands_too_long_is_served_whole(self) -> None:
        # Under a budget no search can finish in, a search that has stood
        # `PATH_SEARCH_OVERDUE_TICKS` is run to its end that tick: every
        # hull's first search concludes within a few ticks of the cap and no
        # route fails for want of a turn. The budget caps the common tick;
        # a queue this deep falls back to the pre-budget tick, one search
        # whole, rather than to a stall (EoD Hamburger Hill, 2026-11-06).
        r = self.results["starvedBudget"]
        self.assertGreater(r["overdue"], 0, r)
        self.assertGreater(r["maxExpanded"], 60, r)
        self.assertLessEqual(r["longestDeferred"], r["maxTicks"] + 1, r)
        for at in r["firstWidenAt"]:
            self.assertIsNotNone(at, r)
            self.assertLessEqual(at, 3 * (r["maxTicks"] + 1), r)
        self.assertFalse(r["failedEarly"], r)


if __name__ == "__main__":
    unittest.main()
