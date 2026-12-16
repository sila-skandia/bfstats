"""A recorded pose between two samples: one late tick is flown straight through.

The owner, 2026-12-17, on the Short njd65bxbry (an SBD downing a Zero on Iwo
Jima): "following the SBD is very stuttery. It happens on a lot of plane
videos". The samples of a moving object are the recorder's ticks, and a tick
fires on the first frame at or after a tenth of a second: 0.10-0.11 s apart in
a bf42plus recording, 0.10-0.14 s in the Unreal game's own (7arrwz3xjp, written
at 30 frames a second). The replay read every gap over 0.1 s as a hold until a
tenth before the later sample, so the SBD stood still for up to 40 ms of every
tick and then ran a third faster: 0.0 to 3.2 m a frame where a steady plane
moves 2.1. A gap of up to one and a half periods is now one tick, read in a
straight line, as gait selection always read it; a longer gap is still a hold
and then the step over the last period.

Run under node through `sample_tick_harness.mjs`.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
NODE = shutil.which("node")


def run_harness() -> dict:
    proc = subprocess.run([NODE, str(HERE / "sample_tick_harness.mjs")], capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    return json.loads(proc.stdout)


@unittest.skipUnless(NODE, "node not installed")
class SampleTickTests(unittest.TestCase):
    results: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.results = run_harness()

    def test_a_plane_on_late_ticks_moves_evenly_each_frame(self) -> None:
        flown = self.results["flown"]
        self.assertEqual(flown["gaps"], [0.101, 0.14], "the recorder's ticks, all late")
        # 62 m/s at 30 frames a second is 2.067 m a frame. Held until a tenth
        # before each sample it moved 0.0 to 2.9 m.
        self.assertEqual(flown["even"], 2.067)
        self.assertAlmostEqual(flown["slowest"], flown["even"], delta=0.001)
        self.assertAlmostEqual(flown["fastest"], flown["even"], delta=0.001)
        self.assertGreater(flown["frames"], 60)

    def test_one_tick_is_read_straight_by_every_reader(self) -> None:
        law = self.results["law"]
        self.assertEqual(law["tick"], {"track": 7, "array": 7, "merged": 7, "aim": 7})
        self.assertEqual(law["part"]["tick"], 0.5)

    def test_a_longer_gap_is_still_a_hold_then_the_last_period(self) -> None:
        law = self.results["law"]
        self.assertEqual(law["held"], {"track": 14, "array": 14, "merged": 14, "aim": 14})
        self.assertEqual(law["easing"], {"track": 29, "array": 29, "merged": 29, "aim": 29})
        self.assertEqual(law["part"], {"tick": 0.5, "held": 0, "easing": 0.5})

    def test_the_dividing_gap_is_gait_selections(self) -> None:
        law = self.results["law"]
        self.assertEqual(law["limit"], 5, "a third of the way through a gap of one and a half periods")
        self.assertEqual(law["past"], 0, "a millisecond more is a hold until a period before the sample")
        # The speeds gait selection reads are the speeds the replay draws: 1 m/s
        # over the 0.14 s tick, then still, then 3 m/s over the last tenth.
        self.assertEqual(law["gait"], [[0, 0.14, 1], [0.14, 0.34, 0], [0.34, 0.44, 3]])


if __name__ == "__main__":
    unittest.main()
