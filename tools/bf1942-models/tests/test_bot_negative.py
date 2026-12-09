"""The owner's "Negative": a shouted one stops the bots near the speaker.

OWNER ADDITION, not the engine's. Retail's AI subscribes nothing to
`RMLocalNegative` (id 32, RADIO_LOCAL_NEGATIVE; no vanilla `radio.con` line
names it and no behaviour reads a strength for it), so the engine does
nothing with it. Here a human's shout of it (not team radio, which is id 2)
holds every living bot of his side within 70 m of him, the speaker excepted,
where it stands for 1.5 s. A repeat restarts the 1.5 s from its own time.
The hold is applied after the plan has run, so the plan's state goes on:

* on foot: no move, no strafe, no jump (it may still aim and fire);
* driving a ground hull or a boat: no steer, the throttle brakes against the
  motion while the hull is over 1 m/s along its heading (`boatResetControls`),
  then rests at zero;
* a pilot on the ground: as a driver (B77, `test_bot_pilot_answers.py`); a pilot in the air and a seat
  that does not drive: unchanged;
* no Use key to enter a hull, leave one or swap seats while held.

Driven headless by `bot_negative_harness.mjs` against the viewer's modules.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

HARNESS = Path(__file__).with_name("bot_negative_harness.mjs")


def run_harness() -> dict:
    if shutil.which("node") is None:
        raise unittest.SkipTest("node is not installed")
    proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    return json.loads(proc.stdout)


class BotNegativeTests(unittest.TestCase):
    results: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.results = run_harness()

    def test_the_constants(self) -> None:
        self.assertEqual({"id": 32, "seconds": 1.5, "range": 70}, self.results["constants"])

    # --- who is held ----------------------------------------------------------------

    def test_the_living_side_within_70_m_is_held_the_speaker_and_the_rest_are_not(self) -> None:
        t = self.results["targets"]
        # 70 m is in (`range < d` skips, as `AIRadio::send`), 70.01 is out, 3D.
        self.assertEqual(["at70", "near", "high"], t["held"])
        # The speaker is left out by his id alone.
        self.assertEqual(["at70", "near", "high", "speaker"], t["noSpeakerId"])
        # Another side's bots are the other side's business, a dead one is dead.
        self.assertEqual(["enemy"], t["otherSide"])
        self.assertEqual([], t["noPosition"])
        # Distance is measured to the speaker's own `at`.
        self.assertEqual(["at70", "at70_01"], t["shifted"])

    def test_holds_is_now_before_hold_until(self) -> None:
        h = self.results["holds"]
        self.assertTrue(h["before"])
        for case in ("at", "after", "never", "none"):
            self.assertFalse(h[case], case)

    # --- the referee ----------------------------------------------------------------------

    def test_a_shout_stamps_now_plus_one_and_a_half_on_the_bots_it_reaches(self) -> None:
        first = self.results["referee"]["first"]
        self.assertEqual(11.5, first["a"])
        for who in ("far", "enemy", "d", "speaker"):
            self.assertIsNone(first[who], who)

    def test_a_repeat_restarts_the_hold_from_its_own_time(self) -> None:
        r = self.results["referee"]
        self.assertEqual(12.5, r["repeat"]["a"])
        # Inside the hold: now + 1.5, not the old end + 1.5.
        self.assertAlmostEqual(11.4 + 1.5, r["repeatInside"], places=9)

    def test_team_radio_and_other_messages_hold_nobody(self) -> None:
        r = self.results["referee"]
        for who, v in r["notHeld"].items():
            self.assertIsNone(v, who)
        self.assertIsNone(r["otherMessage"])

    def test_it_is_not_kept_in_the_radio_store(self) -> None:
        r = self.results["referee"]
        self.assertEqual(0, r["stored"])
        self.assertEqual(0, r["storeAlone"])
        self.assertFalse(r["subscribed"])

    # --- the held body ------------------------------------------------------------------------

    def test_a_soldier_stands_still_and_does_not_jump(self) -> None:
        b = self.results["body"]
        self.assertEqual({"forward": 0, "strafe": 0, "jump": False}, b["foot"])
        # At the hold's end he moves as his plan says.
        self.assertEqual({"forward": 1, "strafe": -1, "jump": True}, b["notHeld"])

    def test_a_driver_brakes_against_the_motion_then_rests(self) -> None:
        b = self.results["body"]
        self.assertEqual({"forward": -1, "strafe": 0, "jump": False}, b["groundFast"])
        self.assertEqual({"forward": 1, "strafe": 0, "jump": False}, b["groundBack"])
        self.assertEqual({"forward": -1, "strafe": 0, "jump": False}, b["boat"])
        # At or under 1 m/s along the heading, or with no motion to read: zero.
        for case in ("groundSlow", "groundAt1", "noState"):
            self.assertEqual({"forward": 0, "strafe": 0, "jump": False}, b[case], case)
        self.assertEqual({"forward": 1, "strafe": -1, "jump": True}, b["heldVehicleNotHeld"])

    def test_a_gunner_a_fixed_gun_and_a_flying_pilot_are_unchanged(self) -> None:
        b = self.results["body"]
        for case in ("gunner", "shipGun", "air", "airGunner"):
            self.assertEqual({"forward": 1, "strafe": -1, "jump": True}, b[case], case)

    # --- no Use while held --------------------------------------------------------------------------

    def test_a_held_bot_presses_no_use_and_keeps_its_plan(self) -> None:
        u = self.results["use"]
        for case in ("enterHeld", "exitHeld", "swapHeld"):
            self.assertFalse(u[case]["done"], case)
        self.assertIsNone(u["enterHeld"]["request"])
        self.assertFalse(u["exitHeld"]["request"])
        self.assertIsNone(u["swapHeld"]["request"])

    def test_the_use_is_pressed_once_the_hold_is_over(self) -> None:
        u = self.results["use"]
        self.assertEqual({"vehicleId": "v:s", "seatId": "s"}, u["enterFree"]["request"])
        self.assertTrue(u["exitFree"]["request"])
        self.assertEqual({"vehicleId": "v", "seatId": "b"}, u["swapFree"]["request"])

    def test_the_referee_leaves_a_request_waiting_until_the_hold_ends(self) -> None:
        u = self.results["use"]
        self.assertEqual({"during": [0, True], "after": [1, False]}, u["refereeEnter"])
        self.assertEqual({"during": [0, True], "after": [1, False]}, u["refereeExit"])


if __name__ == "__main__":
    unittest.main()
