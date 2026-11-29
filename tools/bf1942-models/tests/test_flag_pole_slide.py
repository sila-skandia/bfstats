"""The replay's flag pole as the capture's clock (viewer/flag-pole-slide.js,
features/replay-flag-pole): the page's own addition, not retail's.

A point being run down lowers its holder's cloth top to foot; a point being
taken raises the taker's foot to top; a label counts the seconds left; and
when the capture stops the pole goes back to its holder's cloth at the top.

Run under node through `flag_pole_slide_harness.mjs`, the same pattern as
test_sw_rocket_sub.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VIEWER = ROOT / "viewer"
HARNESS = Path(__file__).with_name("flag_pole_slide_harness.mjs")
MODULES = {name: VIEWER / name for name in (
    "flag-pole-slide.js", "flag-cloth-teams.js", "control-point-law.js")}
MODULES["node_modules/three/three.module.js"] = VIEWER / "vendor" / "three.module.js"
THREE_PACKAGE = json.dumps({
    "name": "three", "version": "0.0.0", "type": "module",
    "main": "three.module.js", "exports": "./three.module.js",
})


def run_harness() -> dict:
    if shutil.which("node") is None:
        raise unittest.SkipTest("node is not installed")
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        for name, source in MODULES.items():
            (work / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, work / name)
        (work / "node_modules" / "three" / "package.json").write_text(THREE_PACKAGE)
        (work / "package.json").write_text('{"type":"module"}\n')
        shutil.copyfile(HARNESS, work / "harness.mjs")
        done = subprocess.run(["node", "harness.mjs"], cwd=work, capture_output=True,
                              text=True, timeout=60)
        if done.returncode != 0:
            raise AssertionError(done.stderr)
        return json.loads(done.stdout.strip().splitlines()[-1])


class FlagPoleSlide(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.out = run_harness()

    def test_losing_lowers_the_holders_cloth(self):
        self.assertEqual(self.out["losingFull"], {"team": 1, "height": 1, "seconds": 10})
        self.assertEqual(self.out["losingHalf"], {"team": 1, "height": 0.5, "seconds": 5})

    def test_getting_raises_the_takers_cloth(self):
        self.assertEqual(self.out["gettingStart"], {"team": 2, "height": 0, "seconds": 10})
        late = self.out["gettingLate"]
        self.assertEqual((late["team"], late["height"]), (2, 0.85))
        self.assertAlmostEqual(late["seconds"], 1.5)

    def test_nothing_moving_leaves_the_pole(self):
        self.assertIsNone(self.out["none"])
        self.assertIsNone(self.out["noTeam"])

    def test_travel_and_label(self):
        foot = self.out["foot"]
        self.assertEqual(self.out["heights"], [foot, round(foot + (8.2 - foot) / 2, 10), 8.2, 1])
        self.assertEqual(self.out["labels"], ["10s", "5s", "1s", "1s", "3s"])

    def test_pole_follows_the_capture(self):
        foot = self.out["foot"]
        self.assertEqual(self.out["atRest"]["y"], 8.2)
        self.assertEqual(self.out["atRest"]["state"], [])
        lowering = self.out["lowering"]
        self.assertAlmostEqual(lowering["y"], foot + (8.2 - foot) * 0.5, places=3)
        self.assertTrue(lowering["red"])
        self.assertFalse(lowering["blue"])
        self.assertTrue(lowering["label"])
        self.assertEqual(lowering["state"][0]["label"], "5s")
        # Neutral after the run-down: back at the top, the label gone; the
        # pole carries no team cloth for 0, so neither shows.
        neutral = self.out["neutral"]
        self.assertEqual((neutral["y"], neutral["red"], neutral["blue"], neutral["label"]),
                         (8.2, False, False, False))
        raising = self.out["raising"]
        self.assertAlmostEqual(raising["y"], foot + (8.2 - foot) * 0.25, places=3)
        self.assertEqual((raising["red"], raising["blue"]), (False, True))
        self.assertEqual(raising["state"][0]["label"], "8s")
        taken = self.out["taken"]
        self.assertEqual((taken["y"], taken["red"], taken["blue"], taken["label"]), (8.2, False, True, False))

    def test_leaving_the_replay_puts_the_pole_back(self):
        left = self.out["leftReplay"]
        self.assertEqual(left["y"], 8.2)
        self.assertIsNone(left["label"])
        self.assertEqual(left["state"], [])


if __name__ == "__main__":
    unittest.main()
