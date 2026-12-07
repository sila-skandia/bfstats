"""`viewer/soldier-actions.js` under node: what each half of a drawn soldier
plays between and over his gaits.

The chains are `BFSoldier::handlePlayerInput`'s (lnxded `0x08273c70`) and each
state's own `addTransitionWhenDone`; the morph is ANIM-4's weight ramp and
slerp from the bone's current local. See `features/bot-body-animation/`.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "viewer" / "soldier-actions.js"
HARNESS = Path(__file__).with_name("soldier_actions_harness.mjs")


def run_harness() -> dict:
    if shutil.which("node") is None:
        raise unittest.SkipTest("node is not installed")
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        shutil.copyfile(SOURCE, work / "soldier-actions.js")
        (work / "package.json").write_text('{"type":"module"}\n')
        shutil.copyfile(HARNESS, work / "harness.mjs")
        proc = subprocess.run(["node", str(work / "harness.mjs")],
                              capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    return json.loads(proc.stdout)


def entered(log: list[dict], half: str) -> list[str]:
    return [e["name"] for e in log if e["half"] == half]


def at(log: list[dict], half: str, name: str, nth: int = 1) -> float:
    """The time of the `nth` entry (1-based) of `name` on a half."""
    return [e["t"] for e in log if e["half"] == half and e["name"] == name][nth - 1]


class StanceTransitionTests(unittest.TestCase):
    results: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.results = run_harness()

    def test_standing_still_he_dives(self) -> None:
        # The engine's forward test is `input x state speed < 0`; standing
        # still is not negative, so the dive, as for a man at a run.
        log = self.results["dive"]
        self.assertEqual(["stand.lower", "Lb_RunStandToLie", "lie.lower"],
                         entered(log, "lower"))
        self.assertEqual(["stand.upper", "Ub_RunStandToLie", "lie.upper"],
                         entered(log, "upper"))
        # `3PJump2LieLower.baf` at the tweaked 1.4: 1/1.4 s before the loop.
        self.assertAlmostEqual(1 / 1.4, at(log, "lower", "lie.lower")
                               - at(log, "lower", "Lb_RunStandToLie"), delta=2 / 60)

    def test_moving_backward_he_lies_down_through_the_crouch(self) -> None:
        log = self.results["backward"]
        self.assertEqual(["stand.lower", "Lb_StandToLie", "Lb_CrouchToLie", "lie.lower"],
                         entered(log, "lower"))
        # `Ub_StandToLie` names a file no archive ships: straight to its
        # `addTransitionWhenDone`, `Ub_CrouchToLie`.
        self.assertEqual(["stand.upper", "Ub_CrouchToLie", "lie.upper"],
                         entered(log, "upper"))
        self.assertAlmostEqual(1 / 6, at(log, "lower", "Lb_CrouchToLie")
                               - at(log, "lower", "Lb_StandToLie"), delta=2 / 60)

    def test_getting_up_goes_through_the_crouch(self) -> None:
        log = self.results["getUp"]
        self.assertEqual(["lie.lower", "Lb_LieToStand", "Lb_CrouchToStand", "stand.lower"],
                         entered(log, "lower"))
        self.assertEqual(["lie.upper", "Ub_LieToStand", "stand.upper"],
                         entered(log, "upper"))
        # 1/3 s up to the crouch, 1/10 s to standing (the tweaked -3 and -10).
        # (An event's state is logged on the frame after the event, so a gap
        # measured from one reads up to a frame short.)
        self.assertAlmostEqual(1 / 3, at(log, "lower", "Lb_CrouchToStand")
                               - at(log, "lower", "Lb_LieToStand"), delta=2 / 60)
        self.assertAlmostEqual(0.1, at(log, "lower", "stand.lower")
                               - at(log, "lower", "Lb_CrouchToStand"), delta=1 / 60)

    def test_crouching_the_torso_goes_straight_to_the_crouch_aim(self) -> None:
        # `Ub_StandToCrouch` rems out its clip; its `addTransitionWhenDone` is
        # the crouch aim, entered at that state's own 0.7.
        log = self.results["crouch"]
        self.assertEqual(["stand.lower", "Lb_StandToCrouch", "crouch.lower"],
                         entered(log, "lower"))
        self.assertEqual(["stand.upper", "crouch.upper"], entered(log, "upper"))

    def test_the_engines_morph_factors_ride_along(self) -> None:
        log = self.results["dive"]
        morph = {(e["half"], e["name"]): e["morph"] for e in log}
        self.assertEqual(4, morph[("lower", "Lb_RunStandToLie")])
        self.assertEqual(2, morph[("lower", "lie.lower")])
        self.assertEqual(0.7, morph[("upper", "lie.upper")])

    def test_a_reload_keeps_the_torso_through_a_dive(self) -> None:
        log = self.results["reloadThroughDive"]
        self.assertEqual(["stand.lower", "Lb_RunStandToLie", "lie.lower"],
                         entered(log, "lower"))
        self.assertEqual(["stand.upper", "Ub_StandReload", "lie.upper"],
                         entered(log, "upper"))
        # The reload runs its whole 1/0.47 s, then hands back to the pose the
        # soldier is in by then.
        self.assertAlmostEqual(1 / 0.47, at(log, "upper", "lie.upper")
                               - at(log, "upper", "Ub_StandReload"), delta=2 / 60)

    def test_a_crouch_after_a_bolt_rifles_shot_keeps_the_bolt(self) -> None:
        # BODY-2: `handlePlayerInput` sets the torso's transition only while
        # the weapon's vt+0x120 (`HandFireArms::isReadyToUse` 0x08293e40,
        # vtable 0x087318c8 + 0x120) answers true, and `FireArms::isReadyToUse`
        # 0x0828f510 answers false while the fire timer runs.
        log = self.results["boltThroughCrouch"]
        self.assertEqual(["stand.lower", "Lb_StandToCrouch", "crouch.lower"],
                         entered(log, "lower"))
        self.assertEqual(["stand.upper", "Ub_Fire", "Ub_StandReload", "crouch.upper"],
                         entered(log, "upper"))
        # The fire runs its whole second and the bolt its 1/0.52 s.
        self.assertAlmostEqual(1.0, at(log, "upper", "Ub_StandReload")
                               - at(log, "upper", "Ub_Fire"), delta=2 / 60)

    def test_a_crouch_the_gate_lets_through_cuts_the_fire(self) -> None:
        upper = entered(self.results["boltCutByCrouch"], "upper")
        self.assertEqual(["stand.upper", "Ub_Fire"], upper[:2])
        self.assertNotIn("Ub_StandReload", upper)

    def test_a_prone_reload_is_the_prone_clip(self) -> None:
        self.assertEqual(["lie.upper", "Ub_LieReload", "lie.upper"],
                         entered(self.results["proneReload"], "upper"))

    def test_an_automatic_loops_while_the_trigger_is_held(self) -> None:
        log = self.results["automatic"]
        # One entry for two rounds, back to the aim on release, and a round
        # during the dive does not interrupt it.
        self.assertEqual(["stand.upper", "Ub_Fire", "stand.upper", "Ub_RunStandToLie"],
                         entered(log, "upper"))
        self.assertEqual(4, next(e["morph"] for e in log if e["name"] == "Ub_Fire"))

    def test_a_bolt_action_works_the_bolt_after_the_shot(self) -> None:
        log = self.results["bolt"]
        self.assertEqual(["stand.upper", "Ub_Fire", "Ub_StandReload", "stand.upper"],
                         entered(log, "upper"))
        self.assertEqual(10000, next(e["morph"] for e in log if e["name"] == "Ub_Fire"))

    def test_fh_bolt_rifle_plays_fire_then_the_baked_bolt_then_the_pose(self) -> None:
        log = self.results["fhBolt"]
        self.assertEqual(["stand.upper", "Ub_Fire", "Ub_StandBoltOperate", "stand.upper"],
                         entered(log, "upper"))
        # The fire clip's 1.0 s, then the reload clip at the bolt state's 0.52.
        self.assertAlmostEqual(1.0, at(log, "upper", "Ub_StandBoltOperate")
                               - at(log, "upper", "Ub_Fire"), delta=2 / 60)
        self.assertAlmostEqual(1 / 0.52, at(log, "upper", "stand.upper", 2)
                               - at(log, "upper", "Ub_StandBoltOperate"), delta=2 / 60)
        self.assertEqual(10000, next(e["morph"] for e in log
                                     if e["name"] == "Ub_StandBoltOperate"))

    def test_the_prone_bolt_follows_the_prone_fire(self) -> None:
        log = self.results["fhBoltProne"]
        self.assertEqual(["lie.upper", "Ub_LieFire", "Ub_LieBoltOperate", "lie.upper"],
                         entered(log, "upper"))

    def test_the_next_round_cuts_the_bolt(self) -> None:
        # Gate 1.333 s against the fire's 1.0 s: 0.333 s of bolt a round, and
        # only the last one runs its 1.92 s out.
        log = self.results["fhBoltRounds"]
        self.assertEqual(
            ["stand.upper", "Ub_Fire", "Ub_StandBoltOperate",
             "Ub_Fire", "Ub_StandBoltOperate", "Ub_Fire", "Ub_StandBoltOperate",
             "stand.upper"],
            entered(log, "upper"))

    def test_the_bolt_keeps_the_torso_through_a_dive(self) -> None:
        log = self.results["fhBoltThroughDive"]
        self.assertNotIn("Ub_RunStandToLie", entered(log, "upper"))
        self.assertIn("Ub_StandBoltOperate", entered(log, "upper"))
        self.assertIn("Lb_RunStandToLie", entered(log, "lower"))

    def test_a_weapon_whose_fire_hands_to_the_pose_has_no_bolt(self) -> None:
        log = self.results["fhFireToPose"]
        self.assertEqual(["stand.upper", "Ub_Fire", "stand.upper"], entered(log, "upper"))

    def test_the_bots_rig_reads_the_per_weapon_then(self) -> None:
        # `gaits.json` `stateMachine.weaponThen` is applied where the half-body
        # rig builds its `info` (the PTRD's fire hands to the pose, a rifle
        # grenade's to its delayed fire): pinned by source, the rig needs three.
        text = (ROOT / "viewer" / "bot-visuals.js").read_text()
        self.assertIn("byName(stateMachine?.weaponThen, weapon)", text)

    def test_the_bolt_counts_as_a_reload(self) -> None:
        a = self.results["actionOf"]
        self.assertEqual("reload", a["Ub_StandBoltOperate"])
        self.assertEqual("reload", a["Ub_LieBoltOperate"])
        self.assertEqual("reload", a["Ub_StandReload"])
        self.assertEqual("fire", a["Ub_Fire"])
        self.assertEqual("fire", a["Ub_LieFireEnd"])
        self.assertEqual("move", a["Ub_RunStandToLie"])

    def test_a_tree_without_the_clips_goes_straight_to_the_loop(self) -> None:
        log = self.results["oldTree"]
        self.assertEqual(["stand.lower", "lie.lower"], entered(log, "lower"))
        self.assertEqual(["stand.upper", "lie.upper"], entered(log, "upper"))

    def test_a_stance_that_comes_straight_back_settles_without_a_dive(self) -> None:
        # `getPose` is the lower state's flags: `Lb_LieToStand` still lies,
        # so the tick-long stand of a Fire -> Change -> Fire flicker ends
        # back on the lie loop by the morph.
        log = self.results["flicker"]
        self.assertEqual(["lie.lower", "Lb_LieToStand", "lie.lower"], entered(log, "lower"))
        self.assertEqual(["lie.upper", "Ub_LieToStand", "lie.upper"], entered(log, "upper"))
        self.assertNotIn("Lb_RunStandToLie", entered(log, "lower"))

    def test_a_crouch_then_prone_lies_down_from_the_crouch(self) -> None:
        log = self.results["crouchThenProne"]
        self.assertEqual(["stand.lower", "Lb_StandToCrouch", "Lb_CrouchToLie", "lie.lower"],
                         entered(log, "lower"))

    def test_a_gait_change_on_the_base_re_enters_it(self) -> None:
        log = self.results["gait"]
        self.assertEqual(["stand.lower", "run.lower"], entered(log, "lower"))
        self.assertEqual(0.5, [e for e in log if e["name"] == "run.upper"][0]["morph"])

    def test_a_corpse_plays_its_death_and_nothing_after(self) -> None:
        log = self.results["death"]
        self.assertEqual(["lie.lower", "Lb_DieLie"], entered(log, "lower"))
        self.assertEqual(["lie.upper", "Ub_DieLie"], entered(log, "upper"))
        self.assertEqual(20, self.results["dieMorph"])

    def test_the_dive_test_only_turns_a_standing_lie_down(self) -> None:
        keys = self.results["entryKeys"]
        self.assertEqual("stand>prone", keys["still"])
        self.assertEqual("stand>prone backward", keys["backward"])
        self.assertEqual("crouch>prone", keys["crouchedBackward"])


class MorphBlendTests(unittest.TestCase):
    results: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.results = run_harness()

    def test_nothing_moves_on_the_frame_the_state_is_entered(self) -> None:
        first = self.results["morph"][0]
        self.assertEqual(0, first["w"])
        self.assertEqual(1.0, first["y"])
        self.assertEqual(0, first["angle"])

    def test_the_weight_gains_dt_times_the_morph_factor(self) -> None:
        trace = self.results["morph"]
        self.assertAlmostEqual(2 / 60, trace[1]["w"], places=4)
        self.assertAlmostEqual(0.5, trace[15]["w"], places=4)
        self.assertEqual(1, trace[30]["w"])

    def test_the_bones_start_where_they_were_and_never_jump(self) -> None:
        # Slerped from the CURRENT local each frame, so the bones converge
        # well before the weight reaches one, and no frame moves them more
        # than a fraction of the way.
        trace = self.results["morph"]
        steps = [b["angle"] - a["angle"] for a, b in zip(trace, trace[1:])]
        self.assertTrue(all(step >= -1e-6 for step in steps))
        self.assertLess(max(steps), 12.0)
        self.assertGreater(trace[10]["angle"], 70.0)
        self.assertEqual(90, trace[-1]["angle"])
        self.assertEqual(0.5, trace[-1]["y"])

    def test_a_bone_the_clip_holds_still_still_reaches_it(self) -> None:
        # three writes it once, as the state starts; without the mixer's pose
        # restored the morph read its own frame back and froze where it began
        # (a replayed rifleman's clavicles and left hand, 27 cm off his rifle).
        still = self.results["stillBone"]
        self.assertEqual({"angle": 90.0, "y": 0.5}, still["restored"])
        self.assertEqual({"angle": 0.0, "y": 1.0}, still["unrestored"])

    def test_a_morph_factor_above_a_thousand_cuts(self) -> None:
        self.assertEqual({"w": 1, "y": 0.5}, self.results["cut"])

    def test_a_frame_with_no_time_in_it_draws_the_frame_before(self) -> None:
        # A replay paused mid-morph steps every body with dt 0. Slerped toward
        # the clip by the same weight each frame, the bone kept closing on it;
        # skipped, it would show the mixer's 90 degrees. It shows the pose it
        # was drawn in, the weight where it stood.
        frames = self.results["stillFrames"]
        before = frames["before"]
        self.assertAlmostEqual(0.2, before["w"], places=9)
        self.assertGreater(before["angle"], 0)
        self.assertLess(before["angle"], 90)
        self.assertEqual(5, len(frames["still"]))
        for still in frames["still"]:
            self.assertEqual(before, still)

    def test_the_morph_goes_on_from_where_it_stopped(self) -> None:
        # The first frame after the pause gains one frame's weight on the pose
        # it held, and every frame after is the unpaused morph's own.
        frames = self.results["stillFrames"]
        before, resumed = frames["before"], frames["resumed"]
        self.assertAlmostEqual(before["w"] + 2 / 60, resumed["w"], places=9)
        # Slerped from the held pose toward 90 degrees by the new weight.
        self.assertAlmostEqual(before["angle"] + (90 - before["angle"]) * resumed["w"],
                               resumed["angle"], places=6)
        self.assertAlmostEqual(before["y"] + (0.5 - before["y"]) * resumed["w"],
                               resumed["y"], places=9)
        self.assertTrue(frames["sameAsUnpaused"])


class BundleStateTests(unittest.TestCase):
    """What a gait bundle says of its states rides on each clip as `userData`
    (`bundleClips`, the loader the page's bodies and the replay's plain
    soldier share), and what a state is entered with (`stateInfo`,
    `stateMorph`, the bots' and the replay's lookup alike)."""

    results: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.results = run_harness()

    def test_a_gait_bundles_states_ride_on_its_clips(self) -> None:
        bundles = self.results["bundles"]
        self.assertEqual([{"morph": 2, "speed": 1.6}, {}], bundles["gait"])
        self.assertEqual([{}], bundles["bare"])

    def test_a_named_state_bundle_reads_as_the_same_shape(self) -> None:
        # `morphFactor` as `morph`, `c_AsmHideWeapon` as `hidesWeapon`.
        self.assertEqual([{"speed": 1, "loop": True, "morph": 50, "hidesWeapon": True}],
                         self.results["bundles"]["named"])

    def test_a_weapon_gets_the_swing_variant_that_lists_it(self) -> None:
        # `Ub_Fire~2`, `Ub_Fire~3`: the clips a grip's other weapons swing
        # (`extract_pose.py` `SWING_VARIANT_SEP`), filed under the plain name
        # for whoever holds one; a variant never goes in under its own.
        v = self.results["swingVariants"]
        self.assertEqual(["run.upper", "Ub_Fire"], [c["name"] for c in v["first"]])
        self.assertEqual({"name": "Ub_Fire", "weapons": ["scoldID7", "scold"], "speed": 1.0},
                         v["second"][1])
        self.assertEqual({"name": "Ub_Fire", "weapons": ["Nailclub"], "speed": 1.7}, v["third"][1])
        # A weapon none of them list keeps the plain clip, which says no.
        self.assertEqual(["Axe"], v["none"][1]["weapons"])
        self.assertEqual(["run.upper", "Ub_Fire"], v["plain"])
        self.assertTrue(v["kept"])

    def test_a_states_morph_is_the_first_description_of_it(self) -> None:
        morphs = self.results["stateMorphs"]
        self.assertEqual(2, morphs["bundle"])
        # An empty `userData` is no description: the vanilla scripts speak.
        self.assertEqual(2.0, morphs["emptyUserData"])
        self.assertEqual(3, morphs["clipless"])
        self.assertEqual(0.7, morphs["vanilla"])
        # Nobody names it, or the bundle names it with no morph: the
        # constructor's 5.0.
        self.assertEqual(5, morphs["unknown"])
        self.assertEqual(5, morphs["noMorph"])

    def test_the_alternate_fire_is_a_thrust_of_the_torso(self) -> None:
        alt = self.results["altFire"]
        self.assertTrue(alt["took"])
        self.assertEqual({"name": "Ub_AltFire", "action": "fire", "base": False},
                         alt["during"])
        # A one-shot: the torso is back on its pose when the clip is over.
        self.assertTrue(alt["after"]["base"])
        self.assertEqual(["upper", "Ub_AltFire", 10000], alt["entered"][0])
        self.assertTrue(alt["proneTook"])
        self.assertEqual("Ub_LieAltFire", alt["prone"])
        # A grip with no thrust in its bundle (every vanilla rifle) plays none.
        self.assertFalse(alt["plainTook"])
        self.assertNotIn("AltFire", alt["plainName"] or "")

    def test_a_hit_he_lives_through_flinches_the_torso_alone(self) -> None:
        hit = self.results["hit"]
        self.assertTrue(hit["took"])
        self.assertEqual("Ub_HitChestStand", hit["during"]["name"])
        self.assertEqual("hit", hit["during"]["action"])
        # The upper machine alone: the legs keep the state they were in.
        self.assertEqual(hit["lowerBefore"], hit["during"]["lower"])
        self.assertEqual(["upper", "Ub_HitChestStand", 3000], hit["entered"][0])
        # A one-shot that returns to the pose.
        self.assertTrue(hit["after"]["base"])
        # A reload keeps the torso (`isAnimationReadyToUse`).
        self.assertFalse(hit["reloadTook"])
        self.assertEqual("Ub_StandReload", hit["reloadKept"])
        # A replay's recorded flinch cuts a reload the page still plays: the
        # engine took the blow, so its own reload was over.
        self.assertTrue(hit["recordedTook"])
        self.assertEqual("Ub_HitChestStand", hit["recordedCut"])
        # A tree baked before the hit bundle plays none.
        self.assertFalse(hit["bareTook"])
        # A swimmer flinches too (x4qfucew66 Midway 1298.12 s): the torso
        # leaves the swim for the hit and hands to the aim, the legs tread on.
        self.assertEqual("Ub_Floating", hit["swimBefore"])
        self.assertTrue(hit["swimTook"])
        self.assertEqual({"upper": "Ub_HitChestStand", "lower": "Lb_Floating"}, hit["swimDuring"])
        self.assertEqual({"upper": "stand.upper", "base": True, "lower": "Lb_Floating"}, hit["swimAfter"])
        # A shot during the flinch leaves it be; once it is over, he fires.
        self.assertEqual("Ub_HitChestStand", hit["fireDuringHit"])
        self.assertEqual("Ub_Fire", hit["fireAfterHit"])
        # The recording's own fire state outranks the flinch (c8z2nt8m7u 867.48 s).
        self.assertEqual("Ub_Fire", hit["fireStateDuringHit"])
        # Into the water flinching: the swim takes the legs, the flinch keeps
        # the torso and hands to the aim (4jxespez6a 824.75 s).
        self.assertEqual({"upper": "Ub_HitChestStand", "lower": "Lb_Floating"}, hit["swimEntryDuring"])
        self.assertEqual({"upper": "stand.upper", "base": True, "lower": "Lb_Floating"}, hit["swimEntryAfter"])


class ReverseGaitTests(unittest.TestCase):
    """A recorded `*Backward` lower state plays its family's clip backwards
    (`Lb_WalkBackward 3PWalkLower.baf -1.0`), and turning round is entering a
    state, with that state's morph (8t224pppqe, pid 1, who backs off on
    `Lb_RunBackward` for 28 s of his round)."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.results = run_harness()["reverse"]

    def test_each_turn_enters_the_base_once_on_both_halves(self) -> None:
        self.assertEqual([
            ["lower", "run.lower", 2.0, False], ["upper", "run.upper", 0.5, False],
            ["lower", "run.lower", 2.0, True], ["upper", "run.upper", 0.5, True],
            ["lower", "run.lower", 2.0, False], ["upper", "run.upper", 0.5, False],
        ], self.results["entries"])
        self.assertFalse(self.results["lowerReverse"])


class RecordedStateTests(unittest.TestCase):
    """A replayed man's recorded states that have clips of their own: the
    jumps, the backward run and the draw (`SoldierActions.followRecorded`,
    `RECORDED_STATES`). On 8t224pppqe, pid 1 jumps at 26.86, draws his knife
    in the air at 27.00 and backs off on `Lb_RunBackward` for 28 s; before the
    bundles carried these the jump drew the run, the draw a morph and the
    backward run the forward run reversed."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.r = run_harness()["recorded"]

    def entered(self, name: str) -> list:
        return [e for e in self.r["entries"] if e[2] == name]

    def test_the_jump_is_entered_by_name_on_both_halves(self) -> None:
        self.assertEqual({"lower": "Lb_RunJump", "upper": "Ub_RunJump",
                          "action": "recorded"}, self.r["jumping"])
        # `setMorphFactor 100`, once each, where the recording enters it.
        self.assertEqual([[0.117, "lower", "Lb_RunJump", 100]], self.entered("Lb_RunJump"))
        self.assertEqual([[0.117, "upper", "Ub_RunJump", 100]], self.entered("Ub_RunJump"))

    def test_the_draw_cuts_in(self) -> None:
        self.assertEqual("Ub_StandRaiseWeapon", self.r["drawing"]["upper"])
        self.assertEqual([[0.25, "upper", "Ub_StandRaiseWeapon", 10000]],
                         self.entered("Ub_StandRaiseWeapon"))

    def test_a_one_shot_runs_out_onto_the_gait_it_returns_to(self) -> None:
        # 1 / 1.18 s after 0.117, `Lb_RunJump -> Lb_RunForward`, the run.
        self.assertEqual({"lower": "run.lower", "base": True}, self.r["landed"])
        lower_runs = [e for e in self.entered("run.lower") if 0.9 < e[0] < 1.0]
        self.assertEqual(1, len(lower_runs))

    def test_the_backward_run_is_its_own_loop(self) -> None:
        self.assertEqual({"lower": "Lb_RunBackward", "upper": "Ub_RunBackward",
                          "loop": True}, self.r["backing"])
        self.assertEqual(1, len(self.entered("Lb_RunBackward")))

    def test_a_fire_takes_the_torso_and_the_recording_leaving_does_not_undo_it(self) -> None:
        self.assertEqual({"upper": "Ub_Fire", "action": "fire"}, self.r["firing"])

    def test_leaving_the_recorded_state_goes_back_to_the_base(self) -> None:
        self.assertEqual({"lower": "run.lower", "base": True, "reverse": False},
                         self.r["forward"])

    def test_a_tree_without_the_clips_stays_on_its_gait(self) -> None:
        old = self.r["old"]
        self.assertEqual("run.lower", old["lower"])
        self.assertEqual("run.upper", old["upper"])
        self.assertEqual(2, len(old["entries"]))

    def test_the_names_are_the_bundles_own(self) -> None:
        sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
        import extract_pose
        self.assertEqual(
            set(extract_pose.LOWER_ACTIONS)
            | {f"Ub_{f}" for f in RECORDED_UPPER_FAMILIES},
            set(self.r["states"]))
        for family in RECORDED_UPPER_FAMILIES:
            self.assertIn(family, extract_pose.UPPER_ACTIONS)


RECORDED_UPPER_FAMILIES = ("RunJump", "StandJump", "RunBackward", "StandRaiseWeapon",
                           "CrouchRaiseWeapon", "LieRaiseWeapon")


class LateRecordedStateTests(unittest.TestCase):
    """The draw in each pose, a body that arrives after the recording entered
    a state, and one that takes over mid-action (`followRecorded`'s `at`,
    `resumeRecorded`). 8t224pppqe pid 1: the crouched draw at 59.03, the
    knife's 0.33 s draw at 27.00 whose body a cold cache loads after it began,
    and the stab at 27.33 that the MP40 body still drawn could not play."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.r = run_harness()["lateRecorded"]

    def test_the_crouched_and_prone_draws_cut_in(self) -> None:
        for name in ("Ub_CrouchRaiseWeapon", "Ub_LieRaiseWeapon"):
            self.assertEqual(name, self.r[name]["upper"], name)
            self.assertEqual([{"half": "upper", "name": name, "morph": 10000}],
                             self.r[name]["entries"], name)

    def test_a_late_body_goes_in_where_the_recording_stands(self) -> None:
        late = self.r["late"]
        self.assertEqual("Ub_StandRaiseWeapon", late["upper"])
        self.assertEqual(0.2, late["entries"][0]["at"])
        self.assertAlmostEqual(0.2 + 1 / 60, late["time"], places=3)

    def test_a_one_shot_the_recording_is_past_is_not_started(self) -> None:
        self.assertEqual({"upper": "run.upper", "base": True, "entries": []}, self.r["past"])

    def test_a_swapped_body_resumes_the_recorded_action_once(self) -> None:
        resumed = self.r["resumed"]
        self.assertEqual(("Ub_Fire", "fire", False),
                         (resumed["upper"], resumed["action"], resumed["pending"]))
        self.assertEqual(0.1, resumed["entries"][0]["at"])
        self.assertEqual({"upper": "run.upper", "base": True}, self.r["resumedOnce"])
        # A new body resumes too (7bfqhefjjq, a seek to 1560 s into the
        # recorder's prone reload), and the replay's reload ask takes the
        # recorded state at its time, whatever the stance before the seek.
        self.assertEqual({"upper": "Ub_LieReload", "action": "reload", "from": True}, self.r["freshResumes"])
        self.assertEqual({"upper": "Ub_LieReload", "time": 0.7}, self.r["reloadRecorded"])
        self.assertEqual({"upper": "run.upper", "base": True}, self.r["reloadPast"])
        self.assertEqual({"upper": "Ub_StandReload", "time": 0}, self.r["reloadPlain"])

    def test_a_flinch_is_resumed_and_one_that_is_over_is_not(self) -> None:
        self.assertEqual({"upper": "Ub_HitChestStand", "action": "hit"}, self.r["hit"])
        self.assertEqual({"upper": "run.upper", "base": True}, self.r["hitOver"])

    def test_a_torso_in_the_recorded_draw_keeps_it(self) -> None:
        self.assertEqual({"upper": "Ub_StandRaiseWeapon"}, self.r["keepsDraw"])

    def test_the_old_items_fire_gives_way_to_the_recorded_action(self) -> None:
        # Aberdeen 2gn4qyjpxy pid 0 changes from his grenade's throw to the
        # Panzerschreck at 2630.08 s straight into its reload.
        d = self.r["swapReload"]
        self.assertEqual("fire", d["throwing"])
        self.assertEqual(("Ub_StandReload", "reload"), (d["upper"], d["action"]))
        self.assertEqual("Ub_Fire", d["keptFire"])
        self.assertTrue(d["keptOn"])

    def test_a_stance_change_mid_draw_takes_the_legs_only(self) -> None:
        # 58.72-59.15: the upper machine stays in `Ub_CrouchRaiseWeaponMp40`
        # while the legs stand up and run.
        self.assertEqual({"lower": "Lb_CrouchToStand", "upper": "Ub_CrouchRaiseWeapon"},
                         self.r["standsUpDrawing"])
        # First person (the recording player's machine): no torso transition.
        self.assertEqual("Lb_RunStandToLie", self.r["firstPersonDive"]["lower"])
        self.assertEqual(self.r["thirdPersonDive"]["lower"], self.r["firstPersonDive"]["lower"])
        self.assertTrue(self.r["firstPersonDive"]["base"])
        self.assertNotEqual(self.r["thirdPersonDive"]["upper"], self.r["firstPersonDive"]["upper"])

    def test_a_recorded_get_up_starts_where_the_engine_entered_it(self) -> None:
        # Cassino qya2pg7ubh pid 33 at 469.20 s: `Lb_RunJumpBackward`, then
        # `Lb_LieToStand`, no lie-down between. The recorded state is the
        # chain's start; the body's standing pose alone starts nothing.
        g = self.r["recordedGetUp"]
        self.assertEqual("Lb_LieToStand", g["lower"])
        self.assertEqual("Ub_LieToStand", g["upper"])
        self.assertNotEqual("Lb_LieToStand", g["flagLower"])
        self.assertTrue(g["flagBase"])

    def test_a_recorded_fire_runs_on_through_a_recorded_crouch(self) -> None:
        # The recorded fire state outlasts 2,428 of the 48 recordings'
        # stance entries: the legs take the chain, the torso its fire.
        d = self.r["fireThroughCrouch"]
        self.assertEqual("Lb_StandToCrouch", d["lower"])
        self.assertEqual(("Ub_Fire", "fire"), (d["upper"], d["action"]))
        self.assertNotEqual("Ub_Fire", d["cutUpper"])

    def test_a_recorded_fire_state_takes_the_torso_out_of_a_transition(self) -> None:
        # 954 of the 48 recordings' 95,729 fire states start straight out of
        # a stance transition.
        d = self.r["fireOutOfTransition"]
        self.assertEqual("move", d["was"])
        self.assertEqual(("Ub_LieFire", "fire"), (d["upper"], d["action"]))
        self.assertEqual("move", d["roundAction"])

    def test_a_flinch_asked_again_restarts_an_old_one(self) -> None:
        # 318 of the 48 recordings' 23,021 flinches come again under a
        # second after the last.
        d = self.r["hitAgain"]
        self.assertGreater(d["firstAt"], 0.5)
        self.assertEqual("Ub_HitChestStand", d["againName"])
        self.assertLess(d["againAt"], 0.05)
        self.assertAlmostEqual(d["resumedAt"], d["keptAt"], places=9)

    def test_a_fire_gone_back_into_after_a_state_between_starts_again(self) -> None:
        # Omaha ku8gdc58b6 pid 11 threw at 120.95 s, strafed from 121.25 s
        # and threw again at 121.87 s: the page's first throw, still
        # playing, was taken for the second.
        d = self.r["fireAgain"]
        self.assertEqual("fire", d["action"])
        self.assertGreater(d["fireAt"], 0.8)
        self.assertTrue(d["none"])
        self.assertTrue(d["before"])
        self.assertTrue(d["sampleLate"])
        self.assertFalse(d["since"])
        self.assertFalse(d["lying"])

    def test_a_reload_run_twice_under_one_recorded_state_is_drawn_twice(self) -> None:
        # Aberdeen 9qua8a26aj pid 4 holds Ub_StandReloadNo4 from 160.70 to
        # 164.34 s, twice its 1.88 s: the engine reloaded again as the first
        # ended, and the page drew one reload, then the run.
        d = self.r["reloadAgain"]
        self.assertIsNone(d["inFirst"])
        self.assertAlmostEqual(0.3, d["second"], places=6)
        self.assertEqual("Ub_StandReload", d["name"])
        self.assertEqual("reload", d["action"])
        self.assertAlmostEqual(0.3, d["time"], places=3)
        self.assertIsNone(d["busy"])
        self.assertIsNone(d["tail"])
        self.assertAlmostEqual(0.2, d["third"], places=6)
        self.assertIsNone(d["notReload"])

    def test_a_man_back_in_scope_drops_what_he_left_in(self) -> None:
        # Aberdeen 2gn4qyjpxy pid 30 left the recorder's scope mid-reload at
        # 2090.37 s and came back strafing at 2094.16 s: the retail client
        # built his ghost afresh, and the page drew the old reload to 2095.2 s.
        d = self.r["rejoin"]
        self.assertAlmostEqual(0.5, d["goneTime"], places=3)
        self.assertTrue(d["dropped"]["base"])
        self.assertIsNone(d["dropped"]["action"])
        self.assertTrue(d["after"]["base"])
        self.assertIsNone(d["after"]["action"])
        # Still reloading in the recording: in again where the recording has him.
        self.assertEqual("Ub_StandReload", d["resumed"]["name"])
        self.assertAlmostEqual(1.2 + 1 / 60, d["resumed"]["time"], places=3)
        self.assertTrue(d["deadKept"])

    def test_a_lie_down_left_before_he_lay_gets_no_get_up(self) -> None:
        d = self.r["leftDive"]
        self.assertTrue(d["diving"].endswith("ToLie"))
        self.assertTrue(d["base"])
        self.assertNotIn("LieToStand", d["lower"] or "")
        self.assertNotEqual("move", d["upperAction"])
        self.assertEqual("stand", d["stance"])

    def test_a_recorded_fire_state_names_its_pose(self) -> None:
        # Bocage rn299rgm7c pid 0 heals under `Ub_FireMedPack` from 231.06 s
        # while `Lb_LieToStand` still reads lying: the standing fire.
        f = self.r["firePoses"]
        self.assertEqual("Ub_Fire", f["standState"])
        self.assertEqual("Ub_LieFire", f["lieState"])
        self.assertEqual("Ub_LieFire", f["round"])

    def test_the_recorded_swing_picks_its_baked_clip(self) -> None:
        s = self.r["swings"]
        self.assertEqual("Ub_Fire_Swing3", s["swung"])
        self.assertEqual("Ub_LieAltFire_Swing4", s["stab"])
        # A gun's fire, or no recorded state, plays the bare clip.
        self.assertEqual("Ub_Fire", s["plain"])
        self.assertIsNone(s["none"])
        self.assertIsNone(s["digitsOnly"])


if __name__ == "__main__":
    unittest.main()
