"""B77: a pilot still on the ground answers the player. OWNER ADDITIONS, not the engine's.

On Kursk a bot took the Yak-9 the player wanted. The player pressed Use at its door nine times, shouted "Bail out!" and
"Negative", and the pilot taxied over him. Retail's take-off roll scores MoveTo in the hundreds (40 to 1650 in the
port's trace), far above the Change a seat request (AI-172) or a heard "Bail out!" (AI-171) can raise, and the
"Negative" hold left every pilot alone. The owner's rules:

* "Negative" holds a pilot on the ground as it holds a driver: no stick or rudder, and the power brakes against the
  roll (`boatResetControls`), then rests at zero. A plane has no wheel brake, so the hold is renewed while it still
  rolls, up to 10 s after the shout (a Yak-9 at 9 m/s took about 7 s to stop). In the air it flies on.
* A standing request for the pilot's own seat, or a heard "Bail out!", gets a grounded pilot out this tick, if it is
  under 6 m over the ground (the air bail rule) and a soldier may stand there. A "Negative" hold still keeps it in.

The port mirrors both (`Bf42BotMountedAir.cpp`). Driven headless by `bot_pilot_answers_harness.mjs`.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

HARNESS = Path(__file__).with_name("bot_pilot_answers_harness.mjs")


def run_harness() -> dict:
    if shutil.which("node") is None:
        raise unittest.SkipTest("node is not installed")
    proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    return json.loads(proc.stdout)


class GroundedPilotTests(unittest.TestCase):
    results: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.results = run_harness()

    def test_negative_brakes_a_rolling_pilot_and_centres_the_stick(self) -> None:
        h = self.results["hold"]
        # Revs ahead: the lever comes down at full stroke.
        self.assertEqual(-1, h["rolling"]["power"])
        self.assertEqual(h["rolling"]["power"], h["rolling"]["throttle"])
        for axis in ("rudder", "roll", "pitch"):
            self.assertEqual(0, h["rolling"][axis], axis)
        # Rolling back: the brake pushes ahead.
        self.assertEqual(1, h["astern"]["power"])
        # At 8 m/s, 0.4 revs astern is the aim (sqrt(0.02 * 8)): the lever stays.
        self.assertAlmostEqual(0, h["tracking"]["power"])
        # Slower, the same revs astern are too many: the lever comes back up, so the brake never overshoots into a
        # roll astern (full reverse did: B77's first fix).
        self.assertEqual(1, h["backsOff"]["power"])
        # Under 1 m/s it aims for idle, in proportion near it; with no throttle engine it brakes on the speed alone.
        self.assertAlmostEqual(-0.2, h["nearIdle"]["power"])
        self.assertEqual(-1, h["noEngine"]["power"])

    def test_negative_holds_a_rolling_plane_until_it_stops_for_up_to_10_s(self) -> None:
        r = self.results["renew"]
        # Still rolling, or at rest with the engine still pulling, 1 s after the shout: held 1.5 s more from now.
        for case in ("rolling", "spinning"):
            self.assertEqual(7.5, r[case], case)
        # At rest and idle, or 10 s and more after the shout, or with no shout time: the hold ends as it was.
        for case in ("stopped", "pastTen", "noShoutTime"):
            self.assertEqual(6.5, r[case], case)

    def test_negative_leaves_a_flying_pilot_and_a_gunner_alone(self) -> None:
        stick = {"power": 1, "throttle": 1, "rudder": 0.4, "roll": -0.3, "pitch": 0.2}
        for case in ("airborne", "notHeld", "gunner"):
            self.assertEqual(stick, self.results["hold"][case], case)

    def test_a_grounded_pilot_gets_out_for_a_request_or_a_bail_out(self) -> None:
        a = self.results["answer"]
        for case in ("request", "requestAgeZero", "bailOut", "belowSix"):
            self.assertEqual({"asked": True, "exit": True}, a[case], case)

    def test_it_stays_in_otherwise(self) -> None:
        a = self.results["answer"]
        for case in ("requestStale", "requestOtherSeat", "getIn", "nothing", "airborne", "high", "noGround",
                     "negativeHeld", "gunner", "tank", "onFoot"):
            self.assertEqual({"asked": False, "exit": False}, a[case], case)

    def test_a_request_stands_15_s(self) -> None:
        self.assertEqual(15, self.results["requestSeconds"])


if __name__ == "__main__":
    unittest.main()
