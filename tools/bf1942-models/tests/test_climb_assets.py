"""The ladder's clip bundle: `gaits/climb.gait.glb` and its one manifest key.

A soldier on a ladder is in the states `animations/AnimationStatesClimb.con`
creates (the grab, the climb and the let-go are ledger LADDER-1..5): the grab
enters `Lb_ClimbLadder1` / `Ub_ClimbLadder1`, a climb up steps `1` and `2`
through the two idles, a climb down `1B` and `2B`. Recording wj6jp56xzw
(Strasbourg, 2026-11-28) carries 163 of them for one man, and the replay drew
him standing (T-0012.1). What this pins, read out of the game:

* **Every climb state is baked under its own name**, the nineteen
  `extract_pose.CLIMB_STATES`, which is what the replay holds a climber in by
  name (`viewer/replay-bodies.js` `heldState`).
* **The steps play once at their own rate and the idles loop.** `3.8` up and
  `-4.6` down (`3pAnimationsTweaking.con`), so a step is 0.263 s up and 0.217 s
  down, against the recording's 0.3 s between steps.
* **The lower states stow the weapon** (`c_AsmHideWeapon`), carried per state
  and summed up as `hidesWeapon`.
* **A subset run merges `gaits.json`**: one key, `climb`.
* **The viewer knows a climb state by its name** (`ladder-climb.js`
  `isClimbState`), and asks every tree's manifest for the bundle.
"""

from __future__ import annotations

import json
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from bf42 import animstates  # noqa: E402
from test_gaits import pack_baf_frames  # noqa: E402
from test_stances import FakePool  # noqa: E402
from test_parachute_assets import soldier_skeleton  # noqa: E402
from test_swim_assets import LOWER3, UPPER3  # noqa: E402
import extract_pose  # noqa: E402

VIEWER = Path(__file__).resolve().parents[1] / "viewer"

LOWER_FLAGS = ["c_AsmHideWeapon", "c_AsmIsClimbing", "c_AsmLockFreeLook"]

# `(clip, speed, loop word, addTransitionWhenDone)` as vanilla's scripts leave
# them (`bf42.animstates` over `animations.rfa`, 2026-11-29).
STEP = "c_AsmPlayOnce"
LOOP = "c_AsmLooping"
CLIMB_STATES: dict[str, tuple[str, float, str, str | None]] = {
    "Lb_ClimbLadder1": ("c/climb1_lower.baf", 3.8, STEP, "Lb_ClimbLadderIdle2"),
    "Ub_ClimbLadder1": ("c/climb1_upper.baf", 3.8, STEP, "Ub_ClimbLadderIdle2"),
    "Lb_ClimbLadder1B": ("c/climb2_lower.baf", -4.6, STEP, "Lb_ClimbLadderIdle2"),
    "Ub_ClimbLadder1B": ("c/climb2_upper.baf", -4.6, STEP, "Ub_ClimbLadderIdle2"),
    "Lb_ClimbLadder2": ("c/climb2_lower.baf", 3.8, STEP, "Lb_ClimbLadderIdle1"),
    "Ub_ClimbLadder2": ("c/climb2_upper.baf", 3.8, STEP, "Ub_ClimbLadderIdle1"),
    "Lb_ClimbLadder2B": ("c/climb1_lower.baf", -4.6, STEP, "Lb_ClimbLadderIdle1"),
    "Ub_ClimbLadder2B": ("c/climb1_upper.baf", -4.6, STEP, "Ub_ClimbLadderIdle1"),
    "Lb_ClimbLadderIdle1": ("c/idle1_lower.baf", 1.0, LOOP, None),
    "Ub_ClimbLadderIdle1": ("c/idle1_upper.baf", 1.0, LOOP, None),
    "Lb_ClimbLadderIdle2": ("c/idle2_lower.baf", 1.0, LOOP, None),
    "Ub_ClimbLadderIdle2": ("c/idle2_upper.baf", 1.0, LOOP, None),
    "Lb_ClimbLadderEnd1": ("c/end1_lower.baf", 1.8, STEP, "Lb_ClimbLadderExit"),
    "Ub_ClimbLadderEnd1": ("c/end1_upper.baf", 1.8, STEP, "Ub_ClimbLadderExit"),
    "Lb_ClimbLadderEnd2": ("c/end2_lower.baf", 1.8, STEP, "Lb_ClimbLadderExit"),
    "Ub_ClimbLadderEnd2": ("c/end2_upper.baf", 1.8, STEP, "Ub_ClimbLadderExit"),
    "Lb_ClimbLadderExit": ("c/exit_lower.baf", 1.8, STEP, "StopClimbing"),
    "Ub_ClimbLadderExit": ("c/exit_upper.baf", 1.8, STEP, "StopClimbing"),
    "Ub_ClimbLadderStart1": ("c/start1_upper.baf", 1.4, STEP, "Ub_ClimbLadderIdle1"),
}

CLIMB_FILES = {
    path: pack_baf_frames(UPPER3 if "upper" in path else LOWER3)
    for path, *_rest in CLIMB_STATES.values()
}


def climb_machine() -> animstates.StateMachine:
    machine = animstates.StateMachine()
    for name, (path, speed, loop, ret) in CLIMB_STATES.items():
        state = animstates.State(name)
        state.clips.append(animstates.ClipRef(path, speed, loop))
        state.return_to = ret
        state.morph_factor = 1.0 if loop == LOOP else 4.0
        state.flags = list(LOWER_FLAGS) if name.startswith("Lb_") else ["c_AsmIsClimbing"]
        machine.states[name.lower()] = state
    return machine


def bundle(path: Path) -> dict:
    blob = path.read_bytes()
    length, = struct.unpack_from("<I", blob, 12)
    return json.loads(blob[20:20 + length])


class ClimbClipBundleTests(unittest.TestCase):
    def export(self, out: Path) -> dict:
        return extract_pose.export_climb_clips(
            climb_machine(), FakePool(CLIMB_FILES), soldier_skeleton(), out)

    def test_every_climb_state_is_baked_under_its_own_name(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            result = self.export(out)
            doc = bundle(out / "gaits" / "climb.gait.glb")
            self.assertEqual(list(CLIMB_STATES), list(extract_pose.CLIMB_STATES))
            self.assertEqual(list(extract_pose.CLIMB_STATES),
                             [a["name"] for a in doc["animations"]])
            self.assertEqual("gaits/climb.gait.glb", result["asset"])
            self.assertEqual({}, result["absent"])
            self.assertEqual({}, result["errors"])

    def test_the_steps_play_once_at_their_rate_and_the_idles_loop(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            clips = self.export(Path(tmp))["clips"]
            self.assertAlmostEqual(1 / 3.8, clips["Lb_ClimbLadder2"]["period"], places=4)
            self.assertAlmostEqual(1 / 4.6, clips["Ub_ClimbLadder1B"]["period"], places=4)
            self.assertFalse(clips["Lb_ClimbLadder1"]["loop"])
            self.assertTrue(clips["Lb_ClimbLadderIdle1"]["loop"])
            self.assertEqual("Lb_ClimbLadderIdle1", clips["Lb_ClimbLadder2"]["returnTo"])

    def test_the_lower_states_stow_the_weapon(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            clips = self.export(out)["clips"]
            doc = bundle(out / "gaits" / "climb.gait.glb")
            self.assertIn("c_AsmHideWeapon", clips["Lb_ClimbLadder1"]["flags"])
            self.assertNotIn("c_AsmHideWeapon", clips["Ub_ClimbLadder1"]["flags"])
            self.assertTrue(doc["extras"]["hidesWeapon"])

    def test_a_climb_run_merges_one_key_into_gaits_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            (out / "gaits").mkdir()
            (out / "gaits" / "gaits.json").write_text(json.dumps(
                {"lower": "gaits/lower.gait.glb", "explosion": "gaits/explosion.gait.glb"}))
            extract_pose.write_gaits_manifest(out, {"climb": self.export(out)["asset"]})
            doc = json.loads((out / "gaits" / "gaits.json").read_text())
            self.assertEqual({"lower": "gaits/lower.gait.glb",
                              "explosion": "gaits/explosion.gait.glb",
                              "climb": "gaits/climb.gait.glb"}, doc)

    def test_the_viewer_knows_a_climb_state_and_loads_the_bundle(self) -> None:
        names = [n for n in CLIMB_STATES if n.startswith("Lb_")] + [
            "Lb_RunForward", "Ub_ClimbLadder1", "Lb_Stand", None]
        script = (
            "import(process.argv[1]).then(m => console.log(JSON.stringify("
            f"{json.dumps(names)}.map(n => m.isClimbState(n)))))")
        got = json.loads(subprocess.run(
            ["node", "--input-type=module", "-e", script,
             (VIEWER / "ladder-climb.js").as_uri()],
            capture_output=True, text=True, check=True).stdout)
        self.assertEqual([True] * 9 + [False, False, False, False], got)
        for module in ("foot-body.js", "netcode-render.js"):
            self.assertIn("manifest.climb", (VIEWER / module).read_text(), module)


if __name__ == "__main__":
    unittest.main()
