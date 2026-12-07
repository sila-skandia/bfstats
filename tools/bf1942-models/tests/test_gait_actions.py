"""The rest of what a third-person soldier plays, beside his gaits.

The shared gait files used to carry the seven locomotion and stance loops
and nothing else, so a soldier who dropped prone snapped from one loop to the
other. These pin what `extract_pose.export_gait_clips` now bakes beside them:

* **the stance transitions** in `gaits/lower.gait.glb`, under the engine's own
  state names (`Lb_StandToCrouch`, `Lb_RunStandToLie`, ...), which is how
  `BFSoldier::handlePlayerInput` (lnxded `0x08273c70`) enters them;
* **each grip's torso halves of them, its fire and its reload** in
  `gaits/<Grip>.gait.glb`, as `Ub_<family>` -- the `addTransitionItem` state
  the engine enters by name, with the weapon it appends dropped;
* **a backwards one-shot reversed end to end**: `updateState` (`0x0832b270`)
  starts a negative-rate `c_AsmPlayOnce` clip at phase 1.0, so `Lb_LieToCrouch`
  is `3PCrouch2LieLower.baf` from its last frame to its first;
* **what a renderer needs to play them the engine's way**, in each bundle's
  `extras.states` (rate, loop, morph factor, the state that follows) and in
  `gaits.json` `stateMachine` (the clipless torso transitions, and the weapons
  whose rate differs from the one their grip was baked at).

And that none of it disturbs the clips the bundles already carried.
"""

from __future__ import annotations

import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from bf42 import animstates, baf, gltf  # noqa: E402
from test_gaits import (FILES as GAIT_FILES, STATES as GAIT_STATES,  # noqa: E402
                        pack_baf_frames, skeleton)
from test_stances import FakePool, QUAT_ID, pos_words  # noqa: E402
import extract_pose  # noqa: E402


def moving(name: str, heights: list[float]):
    return (name, [(QUAT_ID, pos_words(0.0, 0.0, h)) for h in heights])


# A crouch-to-lie clip whose root drops frame by frame, so a test can tell the
# forward pass from the backward one by the first key alone.
DROP = [moving("Bip01", [0.50, 0.40, 0.30, 0.20]),
        moving("Bip01 Pelvis", [0.10, 0.10, 0.10, 0.10])]
TORSO = [moving("Bip01 Spine", [0.20, 0.25, 0.30, 0.35])]
STILL_TORSO = [moving("Bip01 Spine", [0.20, 0.20, 0.20, 0.20])]

FILES = {
    **GAIT_FILES,
    "t/stand2crouch_lower.baf": pack_baf_frames(DROP),
    "t/crouch2lie_lower.baf": pack_baf_frames(DROP),
    "t/jump2lie_lower.baf": pack_baf_frames(DROP),
    "t/crouch2lie_upper_colt.baf": pack_baf_frames(TORSO),
    "t/jump2lie_upper_colt.baf": pack_baf_frames(TORSO),
    "t/fire_colt.baf": pack_baf_frames(TORSO),
    "t/liefire_colt.baf": pack_baf_frames(TORSO),
    "t/reload_colt.baf": pack_baf_frames(STILL_TORSO),
    "t/liereload_colt.baf": pack_baf_frames(TORSO),
}

# (clip, speed, looping word, morph, returnTo): the machine as the vanilla
# scripts and `3pAnimationsTweaking.con` leave it, cut down to one weapon and
# its donor.
LOWER_MOVES = {
    "Lb_StandToCrouch": ("t/stand2crouch_lower.baf", 12.0, "c_AsmPlayOnce", 2.0, "Lb_Crouch"),
    "Lb_CrouchToStand": ("t/stand2crouch_lower.baf", -10.0, "c_AsmPlayOnce", 2.0, "Lb_Stand"),
    "Lb_StandToLie": ("t/stand2crouch_lower.baf", 6.0, "c_AsmPlayOnce", 2.0, "Lb_CrouchToLie"),
    "Lb_CrouchToLie": ("t/crouch2lie_lower.baf", 1.6, "c_AsmPlayOnce", 4.0, "Lb_Lie"),
    "Lb_LieToCrouch": ("t/crouch2lie_lower.baf", -2.0, "c_AsmPlayOnce", 4.0, "Lb_Crouch"),
    "Lb_LieToStand": ("t/crouch2lie_lower.baf", -3.0, "c_AsmPlayOnce", 2.0, "Lb_CrouchToStand"),
    "Lb_RunStandToLie": ("t/jump2lie_lower.baf", 1.4, "c_AsmPlayOnce", 4.0, "Lb_Lie"),
}
UPPER_MOVES = {
    "Ub_CrouchToLie{w}": ("t/crouch2lie_upper_colt.baf", 1.6, "c_AsmPlayOnce", 4.0, "Ub_Lie{w}"),
    "Ub_LieToCrouch{w}": ("t/crouch2lie_upper_colt.baf", -2.0, "c_AsmPlayOnce", 4.0, "Ub_Crouch{w}"),
    "Ub_LieToStand{w}": ("t/crouch2lie_upper_colt.baf", -3.0, "c_AsmPlayOnce", 4.0, "Ub_CrouchToStand"),
    "Ub_RunStandToLie{w}": ("t/jump2lie_upper_colt.baf", 1.4, "c_AsmPlayOnce", 4.0, "Ub_Lie{w}"),
    "Ub_Fire{w}": ("t/fire_colt.baf", 2.43, "c_AsmPlayOnce", 10000.0, "_POSE_"),
    "Ub_LieFire{w}": ("t/liefire_colt.baf", 2.0, "c_AsmPlayOnce", 10000.0, "_POSE_"),
    "Ub_StandReload{w}": ("t/reload_colt.baf", 0.4, "c_AsmPlayOnce", 10000.0, "_POSE_"),
    "Ub_LieReload{w}": ("t/liereload_colt.baf", 0.4, "c_AsmPlayOnce", 10000.0, "_POSE_"),
    # Declared for every weapon by `copyToAllWeapons.inc`, with no file behind
    # it: a reload nobody draws.
    "Ub_FireEnd{w}": ("t/missing_fireend_colt.baf", 2.0, "c_AsmPlayOnce", 12.0, "_POSE_"),
}
# The pose flags the scripts give the lower transitions (`Lb_LieToCrouch`
# rems out its `c_AsmIsLying`).
FLAGS = {
    "Lb_StandToCrouch": ["c_AsmIsCrouching"],
    "Lb_StandToLie": ["c_AsmIsLying"],
    "Lb_CrouchToLie": ["c_AsmIsLying"],
    "Lb_LieToCrouch": ["c_AsmIsCrouching"],
    "Lb_LieToStand": ["c_AsmIsLying"],
    "Lb_RunStandToLie": ["c_AsmIsLying"],
}
CLIPLESS = {
    "Ub_StandToCrouch": (None, 2.0, "Ub_Crouch"),
    "Ub_CrouchToStand": (None, 2.0, "Ub_StandAim"),
    "Ub_StandToLie": ("t/stand2crouch_upper.baf", 2.0, "Ub_CrouchToLie"),
}


def machine() -> animstates.StateMachine:
    """The gaits of `test_gaits.py`, the Colt's actions, and its donor-sharing
    twin the WalterP38, which fires the Colt's clip at its own 2.0."""
    m = animstates.StateMachine()

    def add(name, clip, speed, looping, morph, then):
        state = animstates.State(name, morph_factor=morph, return_to=then,
                                 flags=list(FLAGS.get(name, [])))
        if clip:
            state.clips.append(animstates.ClipRef(clip, speed, looping))
        m.states[name.lower()] = state

    for name, (clip, speed) in GAIT_STATES.items():
        add(name, clip, speed, "1", 2.0 if name.startswith("Lb_") else 0.7, None)
    for name, (clip, speed) in GAIT_STATES.items():
        if name.endswith("Colt"):
            add(name.replace("Colt", "WalterP38"), clip, speed, "1", 0.7, None)
    for name, spec in LOWER_MOVES.items():
        add(name, *spec)
    for weapon, fire_speed in (("Colt", 2.43), ("WalterP38", 2.0)):
        for name, (clip, speed, looping, morph, then) in UPPER_MOVES.items():
            if name.startswith("Ub_Fire{"):
                speed = fire_speed
            add(name.format(w=weapon), clip, speed, looping, morph,
                then.format(w=weapon))
    for name, (clip, morph, then) in CLIPLESS.items():
        add(name, clip, 4.0, "c_AsmPlayOnce", morph, then)
    return m


def bundle(path: Path) -> dict:
    blob = path.read_bytes()
    length, = struct.unpack_from("<I", blob, 12)
    return json.loads(blob[20:20 + length])


def keyframes(path: Path, clip: str, node: str, channel: str):
    """One channel's (times, values) out of a written bundle."""
    blob = path.read_bytes()
    length, = struct.unpack_from("<I", blob, 12)
    doc = json.loads(blob[20:20 + length])
    binary = blob[20 + length + 8:]
    names = [n["name"] for n in doc["nodes"]]
    anim = next(a for a in doc["animations"] if a["name"] == clip)

    def read(index):
        acc = doc["accessors"][index]
        view = doc["bufferViews"][acc["bufferView"]]
        width = {"SCALAR": 1, "VEC3": 3, "VEC4": 4}[acc["type"]]
        flat = struct.unpack_from(f"<{acc['count'] * width}f", binary,
                                  view.get("byteOffset", 0) + acc.get("byteOffset", 0))
        return [flat[i * width:(i + 1) * width] for i in range(acc["count"])]

    for ch in anim["channels"]:
        if names[ch["target"]["node"]] == node and ch["target"]["path"] == channel:
            sampler = anim["samplers"][ch["sampler"]]
            return [t for (t,) in read(sampler["input"])], read(sampler["output"])
    raise KeyError((clip, node, channel))


class RecordedStateBakeTests(unittest.TestCase):
    """The jumps, the backward run's own clip and the draw (`LOWER_ACTIONS`,
    the last four `UPPER_ACTIONS`): baked beside the transitions under the
    engine's names, with the rate, loop and morph the scripts give them, so a
    replay that is told the state enters it by name."""

    def export(self, out: Path) -> dict:
        m = machine()

        def add(name, clip, speed, looping, morph, then):
            state = animstates.State(name, morph_factor=morph, return_to=then)
            state.clips.append(animstates.ClipRef(clip, speed, looping))
            m.states[name.lower()] = state

        add("Lb_RunJump", "t/jump2lie_lower.baf", 1.18, "c_AsmPlayOnce", 100.0, "Lb_RunForward")
        add("Lb_RunBackward", "t/crouch2lie_lower.baf", -1.6, "1", 2.0, "Lb_Stand")
        for weapon in ("Colt", "WalterP38"):
            add(f"Ub_RunJump{weapon}", "t/jump2lie_upper_colt.baf", 1.22, "c_AsmPlayOnce",
                100.0, f"Ub_RunForward{weapon}")
            add(f"Ub_StandRaiseWeapon{weapon}", "t/fire_colt.baf", -1.6, "c_AsmPlayOnce",
                10000.0, "_POSE_")
            add(f"Ub_CrouchRaiseWeapon{weapon}", "t/fire_colt.baf", -1.6, "c_AsmPlayOnce",
                10000.0, "_POSE_")
            add(f"Ub_LieRaiseWeapon{weapon}", "t/fire_colt.baf", -1.6, "c_AsmPlayOnce",
                10000.0, "_POSE_")
        return extract_pose.export_gait_clips(
            m, FakePool(FILES), skeleton(), ["Colt", "WalterP38"], out)

    def test_the_lower_bundle_carries_the_jump_and_the_backward_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            manifest = self.export(out)
            doc = bundle(out / "gaits" / "lower.gait.glb")
            names = [a["name"] for a in doc["animations"]]
            tail = list(extract_pose.STANCE_TRANSITIONS) + ["Lb_RunJump", "Lb_RunBackward"]
            self.assertEqual(tail, names[-len(tail):])
            states = doc["extras"]["states"]
            self.assertEqual({"state": "Lb_RunJump", "clip": "t/jump2lie_lower.baf",
                              "speed": 1.18, "loop": False, "morph": 100.0,
                              "then": "Lb_RunForward", "frames": 4, "period": 0.8475},
                             states["Lb_RunJump"])
            self.assertTrue(states["Lb_RunBackward"]["loop"])
            self.assertEqual(-1.6, states["Lb_RunBackward"]["speed"])
            # A state the scripts never declare is named, not raised.
            self.assertEqual("no such animation state", manifest["errors"]["Lb_StandJump"])

    def test_the_grip_bundle_carries_the_torsos_and_the_draw(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            self.export(out)
            doc = bundle(out / "gaits" / "anims.gait.glb")
            names = [a["name"] for a in doc["animations"]]
            self.assertIn("Ub_RunJump", names)
            self.assertIn("Ub_StandRaiseWeapon", names)
            draw = doc["extras"]["states"]["Ub_StandRaiseWeapon"]
            self.assertEqual((-1.6, False, 10000.0, "_POSE_"),
                             (draw["speed"], draw["loop"], draw["morph"], draw["then"]))
            self.assertEqual("Ub_RunForward", doc["extras"]["states"]["Ub_RunJump"]["then"])

    def test_the_grip_bundle_carries_the_draw_in_every_pose(self) -> None:
        # 8t224pppqe pid 1 draws crouched at 59.03 (`Ub_CrouchRaiseWeaponMp40`);
        # the lying draw is a third of the recording's 152 draws.
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            self.export(out)
            doc = bundle(out / "gaits" / "anims.gait.glb")
            names = [a["name"] for a in doc["animations"]]
            for name in ("Ub_StandRaiseWeapon", "Ub_CrouchRaiseWeapon", "Ub_LieRaiseWeapon"):
                self.assertIn(name, names)
                draw = doc["extras"]["states"][name]
                self.assertEqual((-1.6, False, 10000.0, "_POSE_"),
                                 (draw["speed"], draw["loop"], draw["morph"], draw["then"]), name)
            # The clipless re-raise has nothing to bake: the replay plays the
            # draw it returns to.
            self.assertNotIn("Ub_StandResetRaiseWeapon", names)


class OneShotTimelineTests(unittest.TestCase):
    def frames(self, speed, loop):
        clip = baf.parse(FILES["t/crouch2lie_lower.baf"], "c2l")
        frames, period = extract_pose.clip_timeline(clip, speed, skeleton(), loop)
        return [round(f["bip01"][1][2], 3) for f in frames], period

    def test_a_forward_one_shot_keeps_its_order(self) -> None:
        heights, period = self.frames(1.6, loop=False)
        # ROOT_ALIGN flips the root's z, as for every clip.
        self.assertEqual([-0.5, -0.4, -0.3, -0.2], heights)
        self.assertAlmostEqual(0.625, period, places=6)

    def test_a_backwards_one_shot_runs_from_its_last_frame_to_its_first(self) -> None:
        # `updateState` puts a negative-rate one-shot at phase 1.0 on entry and
        # `AnimationState::update` leaves it below 0: last frame to first.
        heights, period = self.frames(-2.0, loop=False)
        self.assertEqual([-0.2, -0.3, -0.4, -0.5], heights)
        self.assertAlmostEqual(0.5, period, places=6)

    def test_a_backwards_loop_keeps_frame_zero_as_the_cycle_start(self) -> None:
        heights, _period = self.frames(-1.0, loop=True)
        self.assertEqual([-0.5, -0.2, -0.3, -0.4], heights)


class GenericStateTests(unittest.TestCase):
    def test_the_weapon_suffix_comes_off(self) -> None:
        self.assertEqual("Ub_Lie", extract_pose.generic_state("Ub_LieK98Sniper", "K98Sniper"))
        self.assertEqual("Ub_StandReload",
                         extract_pose.generic_state("Ub_StandReloadNo4", "No4"))
        # The scripts spell `Ub_FireEndJohnsonLmg` for the `JohnsonLMG`.
        self.assertEqual("Ub_FireEnd",
                         extract_pose.generic_state("Ub_FireEndJohnsonLmg", "JohnsonLMG"))

    def test_states_without_a_weapon_are_left_alone(self) -> None:
        self.assertEqual("_POSE_", extract_pose.generic_state("_POSE_", "Colt"))
        self.assertEqual("Ub_CrouchToStand",
                         extract_pose.generic_state("Ub_CrouchToStand", "Colt"))
        self.assertIsNone(extract_pose.generic_state(None, "Colt"))


class ExportActionsTests(unittest.TestCase):
    def export(self, out: Path) -> dict:
        return extract_pose.export_gait_clips(
            machine(), FakePool(FILES), skeleton(), ["Colt", "WalterP38"], out)

    def test_the_lower_bundle_adds_the_transitions_after_the_gaits(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            self.export(out)
            names = [a["name"] for a in bundle(out / "gaits" / "lower.gait.glb")["animations"]]

            gaits = [f"{key}.lower" for key, _lo, _up in extract_pose.GAITS]
            self.assertEqual(gaits, names[:len(gaits)])
            self.assertEqual(list(extract_pose.STANCE_TRANSITIONS), names[len(gaits):])

    def test_the_grip_bundle_adds_the_torso_actions_under_the_generic_names(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            self.export(out)
            names = [a["name"] for a in bundle(out / "gaits" / "anims.gait.glb")["animations"]]

            self.assertEqual([f"{key}.upper" for key, _lo, _up in extract_pose.GAITS],
                             names[:4])
            self.assertEqual(
                ["Ub_CrouchToLie", "Ub_LieToCrouch", "Ub_LieToStand", "Ub_RunStandToLie",
                 "Ub_Fire", "Ub_LieFire", "Ub_StandReload", "Ub_LieReload"],
                names[4:])

    def test_every_clip_says_how_the_engine_plays_it(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            self.export(out)
            lower = bundle(out / "gaits" / "lower.gait.glb")["extras"]["states"]
            upper = bundle(out / "gaits" / "anims.gait.glb")["extras"]["states"]

            self.assertEqual(
                {"state": "Lb_LieToStand", "clip": "t/crouch2lie_lower.baf",
                 "speed": -3.0, "loop": False, "morph": 2.0,
                 "then": "Lb_CrouchToStand", "pose": "prone", "frames": 4,
                 "period": 0.3333},
                lower["Lb_LieToStand"])
            # `getPose` reads the lower state's flags: getting up still lies,
            # getting up to the crouch already crouches, standing up from the
            # crouch stands.
            self.assertEqual("crouch", lower["Lb_LieToCrouch"]["pose"])
            self.assertNotIn("pose", lower["Lb_CrouchToStand"])
            self.assertEqual(12.0, lower["Lb_StandToCrouch"]["speed"])
            # The torso's `then` loses the weapon, so a renderer follows it by
            # the names it binds: `Ub_LieColt` is `Ub_Lie`.
            self.assertEqual("Ub_Lie", upper["Ub_CrouchToLie"]["then"])
            self.assertEqual("Ub_CrouchToStand", upper["Ub_LieToStand"]["then"])
            self.assertEqual("_POSE_", upper["Ub_Fire"]["then"])
            self.assertEqual(10000.0, upper["Ub_StandReload"]["morph"])
            self.assertEqual(2.43, upper["Ub_Fire"]["speed"])
            self.assertEqual(0.7, upper["run.upper"]["morph"])

    def test_a_backwards_transition_starts_where_its_forward_twin_ends(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            self.export(out)
            path = out / "gaits" / "lower.gait.glb"
            fwd_t, fwd = keyframes(path, "Lb_CrouchToLie", "Bip01", "translation")
            back_t, back = keyframes(path, "Lb_LieToCrouch", "Bip01", "translation")

            self.assertEqual(fwd[-1], back[0])
            self.assertEqual(fwd[0], back[-1])
            # One-shot layout: four frames over three intervals, `1/|speed|`.
            self.assertAlmostEqual(0.625, fwd_t[-1], places=5)
            self.assertAlmostEqual(0.5, back_t[-1], places=5)
            self.assertEqual(4, len(back_t))

    def test_a_weapon_sharing_the_grip_at_its_own_rate_is_listed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            manifest = self.export(Path(tmp))
            machine_meta = manifest["stateMachine"]

            self.assertEqual({"WalterP38": {"Ub_Fire": 2.0}},
                             machine_meta["weaponSpeeds"])
            # The grip is the clip folder (`gait_grip`), here the gaits' `anims`.
            self.assertEqual({"anims": ["Ub_FireEnd"]}, machine_meta["absent"])

    def test_the_clipless_torso_transitions_are_recorded(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            manifest = self.export(Path(tmp))
            clipless = manifest["stateMachine"]["clipless"]

            self.assertEqual({"state": "Ub_StandToCrouch", "morph": 2.0,
                              "then": "Ub_Crouch"}, clipless["Ub_StandToCrouch"])
            self.assertEqual("Ub_StandAim", clipless["Ub_CrouchToStand"]["then"])
            # Declared, and no archive ships the file.
            self.assertEqual("clip absent from the archives",
                             clipless["Ub_StandToLie"]["absent"])

    def test_the_new_clips_are_written_compact_and_the_old_ones_are_not(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            self.export(out)
            path = out / "gaits" / "anims.gait.glb"
            # The reload's torso holds still: two keys, first and last time.
            times, values = keyframes(path, "Ub_StandReload", "Bip01 Spine", "translation")
            self.assertEqual(2, len(times))
            self.assertAlmostEqual(2.5, times[-1], places=5)
            self.assertEqual(values[0], values[1])
            # A gait keeps its layout: one key per frame and the wrap.
            times, _values = keyframes(path, "run.upper", "Bip01 Spine", "translation")
            self.assertEqual(4, len(times))

    def test_the_manifest_keeps_the_keys_it_did_not_write(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            (out / "gaits").mkdir()
            (out / "gaits" / "gaits.json").write_text(json.dumps({
                "swim": "gaits/swim.gait.glb",
                "stateMachine": {"weaponSpeeds": {"Panzershreck": {"Ub_LieReload": 0.4}}},
            }))
            self.export(out)
            merged = json.loads((out / "gaits" / "gaits.json").read_text())

            self.assertEqual("gaits/swim.gait.glb", merged["swim"])
            # Merged all the way down: a run that knows only the Colt's grip
            # leaves another grip's weapon alone.
            self.assertEqual({"Panzershreck": {"Ub_LieReload": 0.4},
                              "WalterP38": {"Ub_Fire": 2.0}},
                             merged["stateMachine"]["weaponSpeeds"])


class BoltCycleTests(unittest.TestCase):
    """FH, FHSW and BF1918 hand a rifle's fire to `Ub_StandBoltOperate<W>`."""

    def bolt_machine(self, walter_fire_returns: str) -> animstates.StateMachine:
        m = machine()

        def add(name, clip, speed, then, morph=10000.0):
            state = animstates.State(name, morph_factor=morph, return_to=then)
            state.clips.append(animstates.ClipRef(clip, speed, "c_AsmPlayOnce"))
            m.states[name.lower()] = state

        for weapon, speed in (("Colt", 0.52), ("WalterP38", 0.3)):
            add(f"Ub_StandBoltOperate{weapon}", "t/reload_colt.baf", speed, "_POSE_")
            add(f"Ub_LieBoltOperate{weapon}", "t/liereload_colt.baf", speed, "_POSE_")
        for name, bolt in (("Ub_Fire", "Ub_StandBoltOperate"),
                           ("Ub_LieFire", "Ub_LieBoltOperate")):
            m.state(f"{name}Colt").return_to = f"{bolt}Colt"
            # A clone's literal target: the Walter's fire hands to the Colt's
            # bolt, as FH's `Ub_FireNo4` hands to the Mosin's.
            m.state(f"{name}WalterP38").return_to = walter_fire_returns.replace(
                "{bolt}", bolt)
        return m

    def export(self, m, out: Path) -> dict:
        return extract_pose.export_gait_clips(
            m, FakePool(FILES), skeleton(), ["Colt", "WalterP38"], out)

    def test_the_bolt_states_are_baked_and_the_fire_hands_to_them(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            self.export(self.bolt_machine("{bolt}Colt"), out)
            doc = bundle(out / "gaits" / "anims.gait.glb")
            names = [a["name"] for a in doc["animations"]]
            states = doc["extras"]["states"]

            self.assertIn("Ub_StandBoltOperate", names)
            self.assertIn("Ub_LieBoltOperate", names)
            self.assertEqual("Ub_StandBoltOperate", states["Ub_Fire"]["then"])
            self.assertEqual("Ub_LieBoltOperate", states["Ub_LieFire"]["then"])
            self.assertEqual("_POSE_", states["Ub_StandBoltOperate"]["then"])
            self.assertEqual(10000.0, states["Ub_StandBoltOperate"]["morph"])
            self.assertEqual(0.52, states["Ub_StandBoltOperate"]["speed"])

    def test_a_cloned_fire_takes_the_cycle_its_target_names(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            manifest = self.export(self.bolt_machine("{bolt}Colt"), Path(tmp))
            sm = manifest["stateMachine"]

            # The Walter's own `Ub_StandBoltOperateWalterP38` plays at 0.3 and
            # nothing enters it: its fire's target is the Colt's, 0.52, the
            # grip's own bake, so the weapon lists no rate and no override.
            self.assertNotIn("Ub_StandBoltOperate",
                             sm["weaponSpeeds"].get("WalterP38", {}))
            self.assertNotIn("WalterP38", sm["weaponThen"])

    def test_a_weapon_whose_fire_goes_elsewhere_is_listed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            manifest = self.export(self.bolt_machine("_POSE_"), Path(tmp))

            self.assertEqual({"Ub_Fire": "_POSE_", "Ub_LieFire": "_POSE_"},
                             manifest["stateMachine"]["weaponThen"]["WalterP38"])

    def test_a_foreign_bolt_target_is_named_by_its_family(self) -> None:
        self.assertEqual("Ub_StandBoltOperate", extract_pose.generic_target(
            "Ub_StandBoltOperateMosinNagant", "No4"))
        self.assertEqual("Ub_LieBoltOperate", extract_pose.generic_target(
            "Ub_LieBoltOperateK98", "K98"))
        self.assertEqual("_POSE_", extract_pose.generic_target("_POSE_", "No4"))
        self.assertEqual("Ub_StandResetRaiseWeaponNo4Grenade",
                         extract_pose.generic_target(
                             "Ub_StandResetRaiseWeaponNo4Grenade", "No4"))

    def test_the_bolt_is_a_torso_action(self) -> None:
        self.assertIn("StandBoltOperate", extract_pose.UPPER_ACTIONS)
        self.assertIn("LieBoltOperate", extract_pose.UPPER_ACTIONS)


class KnifeSwingTests(unittest.TestCase):
    """A knife's primary fire is a hub of random swings; the grip's bundle
    takes the first with a third-person clip and names who has one."""

    def export(self, m, out: Path) -> dict:
        extract_pose.export_gait_clips(
            m, FakePool(FILES), skeleton(), ["Colt", "WalterP38"], out)
        return bundle(out / "gaits" / "anims.gait.glb")

    def knife_machine(self) -> animstates.StateMachine:
        m = machine()
        for family in ("Fire", "LieFire", "FireEnd", "LieFireEnd"):
            for weapon in ("Colt", "WalterP38"):
                m.states.pop(f"ub_{family}{weapon}".lower(), None)
        # The Colt's hub hands to two swings, the first with a first-person
        # clip only (vanilla's KnifeAxis: the archive spells its third-person
        # file another way); the Walter's hub hands to names no state answers
        # to, so it has nothing to draw.
        hub = animstates.State("Ub_FireColt")
        hub.random = ["Ub_FireColt1", "Ub_FireColt2"]
        first = animstates.State("Ub_FireColt1", morph_factor=5000.0, return_to="_POSE_")
        first.clips.append(animstates.ClipRef("t/1p/fire_colt.baf", 1.0, "c_AsmPlayOnce"))
        second = animstates.State("Ub_FireColt2", morph_factor=5000.0, return_to="_POSE_")
        second.clips.append(animstates.ClipRef("t/reload_colt.baf", 2.0, "c_AsmPlayOnce"))
        dead = animstates.State("Ub_FireWalterP38")
        dead.random = ["Ub_FireWalterP381", "Ub_FireWalterP382"]
        for state in (hub, first, second, dead):
            m.states[state.name.lower()] = state
        return m

    def test_the_swing_is_the_hubs_first_with_a_third_person_clip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            doc = self.export(self.knife_machine(), Path(tmp))
            states = doc["extras"]["states"]
            self.assertIn("Ub_Fire", [a["name"] for a in doc["animations"]])
            self.assertEqual("Ub_FireColt2", states["Ub_Fire"]["state"])
            self.assertEqual("_POSE_", states["Ub_Fire"]["then"])
            self.assertFalse(states["Ub_Fire"]["loop"])
            # The weapon whose swings the engine deleted is not named.
            self.assertEqual(["Colt"], states["Ub_Fire"]["weapons"])
            self.assertNotIn("Ub_LieFire", states)

    def test_a_weapon_swinging_another_clip_gets_a_variant_of_its_own(self) -> None:
        # FHSW's `scoldID7` aims on the Axe's grip and swings the Allied
        # knife: the grip's first clip names the Axe alone, and the stab that
        # killed a gunner in 3cqup373fj (9:15, `Ub_FireKnifeAllies4`) was
        # drawn by nobody. The second clip is baked as `Ub_Fire~2`, with the
        # weapons that play it, and never clobbers the first.
        m = self.knife_machine()
        hub = animstates.State("Ub_FireWalterP38")
        hub.random = ["Ub_FireWalterP381"]
        swing = animstates.State("Ub_FireWalterP381", morph_factor=5000.0, return_to="_POSE_")
        swing.clips.append(animstates.ClipRef("t/liereload_colt.baf", 1.5, "c_AsmPlayOnce"))
        for state in (hub, swing):
            m.states[state.name.lower()] = state
        with tempfile.TemporaryDirectory() as tmp:
            doc = self.export(m, Path(tmp))
            states = doc["extras"]["states"]
            names = [a["name"] for a in doc["animations"]]
            self.assertEqual(["Colt"], states["Ub_Fire"]["weapons"])
            self.assertEqual(["WalterP38"], states["Ub_Fire~2"]["weapons"])
            self.assertEqual(1.5, states["Ub_Fire~2"]["speed"])
            self.assertIn("Ub_Fire~2", names)
            self.assertEqual("Ub_FireWalterP381", states["Ub_Fire~2"]["state"])

    def test_every_swing_the_hub_rolls_is_baked_under_its_own_name(self) -> None:
        # The server records which of the five the soldier played
        # (`Ub_FireKnifeAllies3`); the bare name stays the first swing, and
        # `<name>_Swing<n>` carries each rolled state with a third-person clip.
        with tempfile.TemporaryDirectory() as tmp:
            doc = self.export(self.knife_machine(), Path(tmp))
            states = doc["extras"]["states"]
            names = [a["name"] for a in doc["animations"]]
            self.assertIn("Ub_Fire_Swing2", names)
            self.assertEqual("Ub_FireColt2", states["Ub_Fire_Swing2"]["state"])
            self.assertEqual(["Colt"], states["Ub_Fire_Swing2"]["weapons"])
            self.assertEqual("Ub_FireColt2", states["Ub_Fire"]["state"])
            # No third-person clip, nothing baked.
            self.assertNotIn("Ub_Fire_Swing1", states)
            self.assertNotIn("Ub_Fire_Swing", "".join(
                n for n in states if "~" in n))

    def test_a_guns_fire_names_no_weapons(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            doc = self.export(machine(), Path(tmp))
            states = doc["extras"]["states"]
            if "Ub_Fire" in states:
                self.assertNotIn("weapons", states["Ub_Fire"])


class AlternateFireTests(unittest.TestCase):
    """A bayonet's thrust is the grip's `Ub_AltFire`, whoever shares it."""

    def alt_machine(self) -> animstates.StateMachine:
        m = machine()

        def add(name, clip=None, speed=1.0, then="_POSE_", random=()):
            state = animstates.State(name, morph_factor=10000.0, return_to=then)
            if clip:
                state.clips.append(animstates.ClipRef(clip, speed, "c_AsmPlayOnce"))
            state.random = list(random)
            m.states[name.lower()] = state

        # The Colt is the grip's representative and has no bayonet; the
        # Walter, which shares its gaits, does (FHSW's M1Garand and
        # M1GarandBay), and thrusts at its own rate lying down.
        add("Ub_AltFireWalterP38", "t/reload_colt.baf", 1.0)
        add("Ub_LieAltFireWalterP38", "t/liereload_colt.baf", 1.25)
        return m

    def export(self, m, out: Path, weapons=("Colt", "WalterP38")) -> dict:
        return extract_pose.export_gait_clips(
            m, FakePool(FILES), skeleton(), list(weapons), out)

    def test_the_thrust_is_baked_from_the_weapon_of_the_grip_that_has_one(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            self.export(self.alt_machine(), out)
            doc = bundle(out / "gaits" / "anims.gait.glb")
            names = [a["name"] for a in doc["animations"]]
            states = doc["extras"]["states"]
            self.assertIn("Ub_AltFire", names)
            self.assertIn("Ub_LieAltFire", names)
            self.assertEqual("Ub_AltFireWalterP38", states["Ub_AltFire"]["state"])
            self.assertEqual("_POSE_", states["Ub_AltFire"]["then"])
            self.assertEqual(10000.0, states["Ub_AltFire"]["morph"])
            self.assertFalse(states["Ub_AltFire"]["loop"])
            # Who may play it: not the plain weapon that shares the bundle.
            self.assertEqual(["WalterP38"], states["Ub_AltFire"]["weapons"])
            self.assertEqual(1.25, states["Ub_LieAltFire"]["speed"])

    def test_a_grip_with_no_alternate_fire_gets_none(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            self.export(machine(), out)
            doc = bundle(out / "gaits" / "anims.gait.glb")
            self.assertNotIn("Ub_AltFire", [a["name"] for a in doc["animations"]])
            self.assertNotIn("Ub_AltFire", doc["extras"]["states"])

    def test_a_knifes_hub_is_stood_for_by_its_first_swing_with_a_clip(self) -> None:
        m = self.alt_machine()
        hub = m.state("Ub_AltFireWalterP38")
        hub.clips.clear()
        hub.random = ["Ub_AltFireWalterP381", "Ub_AltFireWalterP382"]
        empty = animstates.State("Ub_AltFireWalterP381", morph_factor=10000.0,
                                 return_to="_POSE_")
        swing = animstates.State("Ub_AltFireWalterP382", morph_factor=10000.0,
                                 return_to="_POSE_")
        swing.clips.append(animstates.ClipRef("t/reload_colt.baf", 2.0, "c_AsmPlayOnce"))
        m.states[empty.name.lower()] = empty
        m.states[swing.name.lower()] = swing
        self.assertIs(swing, extract_pose.alt_state(m, "Ub_AltFire", "WalterP38"))
        self.assertIsNone(extract_pose.alt_state(m, "Ub_AltFire", "Colt"))


class CompactAnimationTests(unittest.TestCase):
    def test_compact_samples_the_same_values_as_the_full_layout(self) -> None:
        node_rot = [gltf.rot_y(a) for a in (0.0, 10.0, 25.0)]
        tracks = [(0, (0.0, 0.5, 1.0), [(r, (0.0, 1.0, 0.0)) for r in node_rot]),
                  (1, (0.0, 0.5, 1.0), [(gltf.rot_y(0.0), (0.0, 0.3, 0.0))] * 3)]
        full = gltf.GlbBuilder()
        full.add_node(gltf.Node("a")); full.add_node(gltf.Node("b"))
        full.add_animation("x", tracks)
        compact = gltf.GlbBuilder()
        compact.add_node(gltf.Node("a")); compact.add_node(gltf.Node("b"))
        compact.add_animation("x", tracks, compact=True)

        self.assertEqual(4, len(full._animations[0]["channels"]))
        self.assertEqual(4, len(compact._animations[0]["channels"]))
        # Node b never moves: both its channels are two keys in compact form,
        # and node a's moving rotation keeps all three.
        counts = [compact._accessors[s["input"]]["count"]
                  for s in compact._animations[0]["samplers"]]
        self.assertEqual([3, 2, 2, 2], counts)
        # One time accessor per distinct layout, not one per node.
        inputs = {s["input"] for s in compact._animations[0]["samplers"]}
        self.assertEqual(2, len(inputs))
        # And no `interpolation`: LINEAR is the spec's default.
        self.assertNotIn("interpolation", compact._animations[0]["samplers"][0])


class HeldStillTorsoTests(unittest.TestCase):
    """A still crouch torso whose third-person file the install lacks (Road to
    Rome's `Ub_CrouchStengun`, `extract_pose.STILL_HOLDS`): the engine keeps
    the state with no third-person clip and the torso holds the pose it
    entered with, so the grip bundle carries the crouch-walk's torso held on
    its first frame, and a renderer still has a crouch to bind."""

    def export(self, out: Path, crouch_state: bool) -> dict:
        m = machine()
        if crouch_state:
            # Kept by the engine for its first-person clip; no 3P clip.
            state = animstates.State("Ub_CrouchColt", morph_factor=0.7, return_to=None)
            state.clips.append(animstates.ClipRef("t/1p/crouch_colt_1p.baf", 0.8, "1"))
            m.states["ub_crouchcolt"] = state
        return extract_pose.export_gait_clips(
            m, FakePool(FILES), skeleton(), ["Colt"], out)

    def test_the_crouch_is_the_crouch_walks_first_frame_held(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            manifest = self.export(out, crouch_state=True)
            path = out / "gaits" / "anims.gait.glb"
            names = [a["name"] for a in bundle(path)["animations"]]
            self.assertIn("crouch.upper", names)
            self.assertEqual(
                {"anims/crouch": "anims/crouch_upper_colt.baf frame 0"}, manifest["held"])
            times, values = keyframes(path, "crouch.upper", "Bip01 Spine", "translation")
            walk_times, walk_values = keyframes(path, "crouchwalk.upper", "Bip01 Spine", "translation")
            self.assertTrue(all(v == values[0] for v in values))
            self.assertEqual(walk_values[0], values[0])

    def test_a_weapon_with_no_crouch_state_gets_none(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            manifest = self.export(out, crouch_state=False)
            names = [a["name"] for a in bundle(out / "gaits" / "anims.gait.glb")["animations"]]
            self.assertNotIn("crouch.upper", names)
            self.assertNotIn("held", manifest)


if __name__ == "__main__":
    unittest.main()
