"""Replay capture progress counts down at the foot of the pole.
Only recorded ownership changes may change the flag on display.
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
HARNESS = Path(__file__).with_name("flag_pole_timer_harness.mjs")
MODULES = {name: VIEWER / name for name in (
    "flag-pole-timer.js", "flag-cloth-teams.js", "control-point-law.js")}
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


class FlagPoleTimer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.out = run_harness()

    def test_seconds_remaining_by_phase(self):
        self.assertEqual(self.out["losingFull"], {"team": 1, "seconds": 6})
        self.assertEqual(self.out["losingHalf"], {"team": 1, "seconds": 3})
        self.assertEqual(self.out["gettingStart"], {"team": 2, "seconds": 10})
        self.assertEqual(self.out["gettingLate"]["team"], 2)
        self.assertAlmostEqual(self.out["gettingLate"]["seconds"], 1.5)
        self.assertIsNone(self.out["none"])
        self.assertIsNone(self.out["noTeam"])

    def test_label_rounds_up_to_at_least_one_second(self):
        self.assertEqual(self.out["labels"], ["10s", "5s", "1s", "1s", "3s"])

    def test_timer_at_the_foot_never_moves_or_swaps_the_flag(self):
        for step, red, blue, team, text in [
            ("losing", True, False, 1, "5s"),
            ("getting", False, False, 2, "8s"),
            ("almostTaken", False, False, 2, "1s"),
            ("anotherTeam", False, True, 1, "5s"),
        ]:
            with self.subTest(step=step):
                frame = self.out[step]
                self.assertEqual((frame["y"], frame["red"], frame["blue"]), (8.2, red, blue))
                self.assertTrue(frame["visible"])
                self.assertEqual(frame["position"], [100, 21.1, 50])
                self.assertEqual(frame["painted"], text)
                self.assertEqual(frame["state"], [{"name": "beach", "team": team, "label": text}])

    def test_timer_hidden_beyond_300_metres(self):
        frame = self.out["distant"]
        self.assertFalse(frame["visible"])
        self.assertIsNone(frame["state"][0]["label"])

    def test_countdown_ends_on_cancellation_or_capture(self):
        for step, red, blue in [("atRest", True, False), ("cancelled", True, False), ("taken", False, True)]:
            with self.subTest(step=step):
                frame = self.out[step]
                self.assertEqual((frame["y"], frame["red"], frame["blue"]), (8.2, red, blue))
                self.assertFalse(frame["visible"])
                self.assertEqual(frame["state"], [])

    def test_leaving_the_replay_removes_the_label(self):
        left = self.out["leftReplay"]
        self.assertEqual((left["y"], left["red"], left["blue"]), (8.2, False, True))
        self.assertIsNone(left["visible"])
        self.assertEqual(left["state"], [])


if __name__ == "__main__":
    unittest.main()
