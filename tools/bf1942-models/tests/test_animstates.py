# watches: nothing
# (its folder scans read temp, game-install or generated asset folders, not repo code; scripts/select_model_tests.py)
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from bf42 import animstates  # noqa: E402


def machine_from(files: dict[str, str]) -> animstates.StateMachine:
    lowered = {key.lower(): value for key, value in files.items()}

    def read(path: str) -> str | None:
        return lowered.get(path.lower())

    return animstates.parse(read)


ROOT = """\
AnimationStateMachine.createState Ub_StandAimThompson
AnimationStateMachine.addAnimation Animations/StandWalkRun/3p/Thompson/3PStandAimUpperThompson.baf 0.8 1
AnimationStateMachine.addAnimation Animations/StandWalkRun/1p/Thompson/1PStandAimThompson.baf 0.1 1
include copyToallWeapons.inc Thompson
AnimationStateMachine.createState Ub_CrouchThompson
AnimationStateMachine.addAnimation Animations/Crouch/3p/Thompson/3PCrouchBreathUpperThompson.baf 1 1
AnimationStateMachine.addAnimation Animations/WeaponHandling/1p/Thompson/1PIdleThompson.baf 1 1
include copyToallWeapons.inc Thompson
AnimationStateMachine.createState Ub_LieThompson
AnimationStateMachine.addAnimation Animations/Lie/3p/Thompson/3PLieBreathUpperThompson.baf 1 1
AnimationStateMachine.addAnimation Animations/WeaponHandling/1p/Thompson/1PIdleThompson.baf 1 1
include copyToallWeapons.inc Thompson
AnimationStateMachine.createState Lb_Crouch
AnimationStateMachine.addAnimation Animations/Crouch/LowerBody/3PCrouchBreathLower.baf 1 1
AnimationStateMachine.createState Lb_Lie
AnimationStateMachine.addAnimation Animations/Lie/LowerBody/3PLieBreathLower.baf 1 1
"""

COPY_INC = """\
AnimationStateMachine.copyState2 Binoculars v_arg1
AnimationStateMachine.copyState2 JohnsonLMG v_arg1
AnimationStateMachine.copyState2 No4 v_arg1
AnimationStateMachine.copyState2 No4Sniper v_arg1
AnimationStateMachine.copyState K98 v_arg1 No4 1.0 K98 1.0
"""


class LoopWordTests(unittest.TestCase):
    """`addAnimation`'s third word as the engine's `istream >> bool` takes it
    (ANIM-29). FHSW writes the run's rate there (`1.6 1.6`)."""

    def loops(self, word: str) -> bool:
        return animstates.ClipRef("a.baf", 1.6, word).loops

    def test_the_words_the_mods_write(self) -> None:
        self.assertEqual(
            {"1": True, "0": False, "c_AsmLooping": True, "c_AsmPlayLooping": True,
             "c_AsmPlayOnce": False, "1.6": True, "": False},
            {w: self.loops(w) for w in ("1", "0", "c_AsmLooping", "c_AsmPlayLooping",
                                        "c_AsmPlayOnce", "1.6", "")})

    def test_a_number_under_one_is_a_one_shot(self) -> None:
        self.assertFalse(self.loops("0.5"))


class CloneResolutionTests(unittest.TestCase):
    """The vanilla layout: only the Thompson's state is written longhand;
    every other weapon is a `copyState2` clone (name substituted into state
    name and clip paths) or a `copyState` with explicit 3P/1P donors."""

    def setUp(self) -> None:
        self.machine = machine_from({
            "animations/AnimationStates.con": ROOT,
            "animations/copyToallWeapons.inc": COPY_INC,
        })

    def test_thompson_is_declared_longhand(self) -> None:
        clip = self.machine.clip_3p("Ub_StandAim", "Thompson")
        self.assertEqual(
            "Animations/StandWalkRun/3p/Thompson/3PStandAimUpperThompson.baf",
            clip.path)

    def test_copystate2_substitutes_the_weapon_into_the_clip_path(self) -> None:
        for weapon in ("Binoculars", "JohnsonLMG", "No4Sniper"):
            clip = self.machine.clip_3p("Ub_StandAim", weapon)
            self.assertIsNotNone(clip, weapon)
            self.assertEqual(
                f"Animations/StandWalkRun/3p/{weapon}/"
                f"3PStandAimUpper{weapon}.baf",
                clip.path, weapon)

    def test_copystate2_keeps_the_first_person_clip_distinct(self) -> None:
        state = self.machine.state("Ub_StandAimJohnsonLMG")
        first_person = [c for c in state.clips if c.is_first_person]
        self.assertEqual(
            ["Animations/StandWalkRun/1p/JohnsonLMG/"
             "1PStandAimJohnsonLMG.baf"],
            [c.path for c in first_person])

    def test_copystate_borrows_the_3p_donor_but_keeps_its_own_1p(self) -> None:
        # The K98 ships no 3P StandAim clips of its own; the state machine
        # points it at the No4's while the 1P donor stays K98.
        state = self.machine.state("Ub_StandAimK98")
        self.assertIsNotNone(state)
        clip = state.clip_3p()
        self.assertEqual(
            "Animations/StandWalkRun/3p/No4/3PStandAimUpperNo4.baf",
            clip.path)
        first_person = [c.path for c in state.clips if c.is_first_person]
        self.assertEqual(
            ["Animations/StandWalkRun/1p/K98/1PStandAimK98.baf"],
            first_person)

    def test_no4sniper_and_no4_share_the_no4_clip_set(self) -> None:
        # No4Sniper is a plain clone, so its substituted path names a real
        # per-weapon folder; the No4 donor case above is the config-level
        # sharing that a path convention alone would miss.
        self.assertEqual(
            self.machine.clip_3p("Ub_StandAim", "No4Sniper").path
            .replace("No4Sniper", "No4"),
            self.machine.clip_3p("Ub_StandAim", "No4").path)

    def test_weapons_lists_every_clone(self) -> None:
        self.assertEqual(
            ["Binoculars", "JohnsonLMG", "K98", "No4", "No4Sniper",
             "Thompson"],
            self.machine.weapons("Ub_StandAim"))

    def test_crouch_and_lie_states_clone_the_same_way_as_standaim(self) -> None:
        # The crouch and prone idle families — `Ub_Crouch<W>` / `Ub_Lie<W>`,
        # there is no separate CrouchAim/LieAim in vanilla — sit behind the
        # same include replay, so every clone must resolve per stance.
        for prefix, folder, clip_stem in (
                ("Ub_Crouch", "Crouch", "3PCrouchBreathUpper"),
                ("Ub_Lie", "Lie", "3PLieBreathUpper")):
            for weapon in ("Binoculars", "JohnsonLMG", "No4Sniper"):
                clip = self.machine.clip_3p(prefix, weapon)
                self.assertIsNotNone(clip, f"{prefix}{weapon}")
                self.assertEqual(
                    f"Animations/{folder}/3p/{weapon}/{clip_stem}{weapon}.baf",
                    clip.path, f"{prefix}{weapon}")

    def test_the_donor_rule_applies_per_stance(self) -> None:
        # `copyState K98 ... No4 ...` inside the include replays after every
        # longhand block, so the K98 borrows the No4's crouch and lie clips
        # exactly as it borrows the StandAim one.
        self.assertEqual(
            "Animations/Crouch/3p/No4/3PCrouchBreathUpperNo4.baf",
            self.machine.clip_3p("Ub_Crouch", "K98").path)
        self.assertEqual(
            "Animations/Lie/3p/No4/3PLieBreathUpperNo4.baf",
            self.machine.clip_3p("Ub_Lie", "K98").path)

    def test_crouch_and_lie_lower_body_states_resolve(self) -> None:
        for name, path in (
                ("Lb_Crouch", "Animations/Crouch/LowerBody/3PCrouchBreathLower.baf"),
                ("Lb_Lie", "Animations/Lie/LowerBody/3PLieBreathLower.baf")):
            state = self.machine.state(name)
            self.assertIsNotNone(state, name)
            self.assertEqual(path, state.clip_3p().path)

    def test_missing_include_is_recorded_not_fatal(self) -> None:
        machine = machine_from({
            "animations/AnimationStates.con":
                ROOT + "run AnimationStatesMod\n",
            "animations/copyToallWeapons.inc": COPY_INC,
        })
        self.assertIn("AnimationStatesMod", machine.missing)
        self.assertEqual(6, len(machine.weapons("Ub_StandAim")))


SLOT_CON = """\
AnimationStateMachine.createState Ub_StandAimNo4
AnimationStateMachine.addAnimation Animations/StandWalkRun/3p/No4/3PStandAimUpperNo4.baf 0.8 1
AnimationStateMachine.addAnimation Animations/StandWalkRun/1p/No4/1PStandAimNo4.baf 0.1 1
include copyRifles.inc No4
AnimationStateMachine.createState WeaponReloadNo4
AnimationStateMachine.addAnimation Animations/Weapons/No4/No4Reload.baf 1 0
include copyRifles.inc No4
AnimationStateMachine.createState Lb_WalkForwardNo4
AnimationStateMachine.addAnimation Animations/StandWalkRun/3P/No4/3PWalkLowerNo4.baf 1 1
include copyRifles.inc No4
AnimationStateMachine.createState Ub_StandRaiseWeaponNo4
AnimationStateMachine.addAnimation Animations/WeaponHandling/1p/No4/1PDeployNo4.baf 1 0
include copyRifles.inc No4
"""

SLOT_FILES = {
    "animations/animationstates.con": SLOT_CON,
    # FHSW's seized rifle: the No4's third-person arms, a Mas36 in first person.
    "animations/copyrifles.inc":
        "AnimationStateMachine.copyState RandomGerSeizedRifle1 v_arg1 No4 1.0 Mas36 1.0\n",
}


class CopyStateSlotTests(unittest.TestCase):
    """`copyState`'s donors go by clip slot and state name, not by the clip's
    path (ledger ANIM-13, lnxded 0x08327c70)."""

    def setUp(self) -> None:
        self.machine = machine_from(SLOT_FILES)

    def paths(self, name: str) -> list[str]:
        return [clip.path for clip in self.machine.state(name).clips]

    def test_a_two_clip_state_takes_a_then_b(self) -> None:
        self.assertEqual(
            ["Animations/StandWalkRun/3p/No4/3PStandAimUpperNo4.baf",
             "Animations/StandWalkRun/1p/Mas36/1PStandAimMas36.baf"],
            self.paths("Ub_StandAimRandomGerSeizedRifle1"))

    def test_a_single_clip_gun_state_takes_the_second_donor(self) -> None:
        # Not a `/1p/` path, and still B: the bolt the soldier works is the
        # Mas36's. The path rule gave the No4's.
        self.assertEqual(["Animations/Weapons/Mas36/Mas36Reload.baf"],
                         self.paths("WeaponReloadRandomGerSeizedRifle1"))

    def test_a_single_clip_lower_state_takes_the_second_donor(self) -> None:
        self.assertEqual(["Animations/StandWalkRun/3P/Mas36/3PWalkLowerMas36.baf"],
                         self.paths("Lb_WalkForwardRandomGerSeizedRifle1"))

    def test_a_single_clip_upper_state_takes_the_first_donor(self) -> None:
        # A `ub_` state's one clip is slot 0, whatever its path says.
        self.assertEqual(["Animations/WeaponHandling/1p/No4/1PDeployNo4.baf"],
                         self.paths("Ub_StandRaiseWeaponRandomGerSeizedRifle1"))


ANIM_CON = """\
AnimationStateMachine.createState Ub_StandAimThompson
AnimationStateMachine.addAnimation Animations/StandWalkRun/3p/Thompson/3PStandAimUpperThompson.baf 0.8 1
AnimationStateMachine.addAnimation Animations/StandWalkRun/1p/Thompson/1PStandAimThompson.baf 0.1 1
AnimationStateMachine.addIdle Ub_IdleThompson1
AnimationStateMachine.addIdle Ub_IdleThompson2
AnimationStateMachine.addIdle Ub_IdleThompson3
rem *** AnimationStateMachine.addIdle Ub_IdleThompson4
AnimationStateMachine.addTransitionOne c_PIFire 0.5 1 Ub_Fire
include copyToallWeapons.inc Thompson

AnimationStateMachine.createState Ub_IdleThompson1
AnimationStateMachine.addAnimation Animations/WeaponHandling/3p/Thompson/3pIdle1Thompson.baf 1.0 c_AsmPlayOnce
AnimationStateMachine.addAnimation Animations/WeaponHandling/1p/Thompson/1pIdle1Thompson.baf 1.0 c_AsmPlayOnce
AnimationStateMachine.addTransitionWhenDone Ub_StandAimThompson
include copyToallWeapons.inc Thompson

AnimationStateMachine.set1pAnimationSpeed Ub_IdleColt1 0.52
"""

ANIM_FILES = {
    "animations/animationstates.con": ANIM_CON,
    "animations/copytoallweapons.inc": "AnimationStateMachine.copyState2 Colt v_arg1\n",
}


class AddIdleTests(unittest.TestCase):
    """The fidget registration: `addIdle Ub_Idle<W>1..3` on the aim states
    (ANIM-6 — the 4-7 s dwell that picks one and returns through
    `addTransitionWhenDone`). The engine's own `Idle4` line sits commented
    out in the vanilla data and must stay unregistered."""

    def setUp(self) -> None:
        self.machine = machine_from(ANIM_FILES)

    def test_addidle_registers_on_the_aim_state_in_declaration_order(self) -> None:
        self.assertEqual(
            ["Ub_IdleThompson1", "Ub_IdleThompson2", "Ub_IdleThompson3"],
            self.machine.state("Ub_StandAimThompson").idles)

    def test_a_commented_out_addidle_is_not_a_registration(self) -> None:
        # `rem *** AnimationStateMachine.addIdle Ub_IdleThompson4` — the
        # vanilla file keeps a fourth fidget switched off.
        self.assertEqual(
            ["Ub_IdleThompson1", "Ub_IdleThompson2", "Ub_IdleThompson3"],
            self.machine.state("Ub_StandAimThompson").idles)

    def test_the_fidget_state_itself_resolves_like_any_other(self) -> None:
        state = self.machine.state("Ub_IdleThompson1")
        clip = state.clip_1p()
        self.assertEqual(
            "Animations/WeaponHandling/1p/Thompson/1pIdle1Thompson.baf",
            clip.path)
        self.assertTrue(clip.is_first_person)

    def test_addidle_clones_with_the_weapon_substitution(self) -> None:
        # `Ub_IdleThompson1` -> `Ub_IdleColt1` on the cloned aim state, so the
        # engine picks per-weapon fidgets for every clone as it does for the
        # longhand Thompson.
        self.assertEqual(
            ["Ub_IdleColt1", "Ub_IdleColt2", "Ub_IdleColt3"],
            self.machine.state("Ub_StandAimColt").idles)
        self.assertEqual(
            "Animations/WeaponHandling/1p/Colt/1pIdle1Colt.baf",
            self.machine.state("Ub_IdleColt1").clip_1p().path)

    def test_the_tweaking_speed_lands_on_the_cloned_fidget(self) -> None:
        # 1pAnimationsTweaking.con names the state outright; the clone's 1P
        # clip must pick the override up like every other state's.
        self.assertAlmostEqual(
            0.52, self.machine.state("Ub_IdleColt1").clip_1p().speed)


SHAKES_ROOT = """\
AnimationStateMachine.createState Ub_FireThompson
AnimationStateMachine.addAnimation Animations/WeaponHandling/3p/Thompson/3PFireThompson.baf 5 c_AsmLooping
AnimationStateMachine.addAnimation Animations/WeaponHandling/1p/Thompson/1PFireThompson.baf 10 c_AsmLooping
AnimationStateMachine.setCameraShakeRoll 0 0.25 800.0
AnimationStateMachine.copyState2 Colt Thompson
run AnimationStatesCameraShakes
"""

SHAKES_FILE = """\
AnimationStateMachine.setactiveState Ub_FireThompson
AnimationStateMachine.setCameraShakePitch 0 0.05 900.0
AnimationStateMachine.setCameraShakeInOut 0 0.01 2000

AnimationStateMachine.setActiveState Ub_FireNoSuchGun
AnimationStateMachine.setCameraShakeUpDown 0 5 5

AnimationStateMachine.setActiveState Ub_FireColt
AnimationStateMachine.setCameraShakeTimeToShake 1 0.5

AnimationStateMachine.createState Ub_FireK98Sniper
AnimationStateMachine.setCameraShakePitch 0 2.0 10
AnimationStateMachine.setCameraShakeFadeOut 0 4.0
AnimationStateMachine.setCameraShakePitch 1 0.1 1.0
AnimationStateMachine.setCameraShakeYaw 1 -0.03 2.3
AnimationStateMachine.setCameraShakeMinFactor 3 0.5
"""


class CameraShakeTests(unittest.TestCase):
    """`setCameraShake*` on a state (ledger CS-1..CS-4, CS-8, CS-10)."""

    def setUp(self) -> None:
        self.machine = machine_from({
            "animations/AnimationStates.con": SHAKES_ROOT,
            "animations/AnimationStatesCameraShakes.con": SHAKES_FILE,
        })

    def test_the_lines_land_on_the_state_set_active(self) -> None:
        shake = self.machine.state("Ub_FireThompson").camera_shake_extras()
        self.assertEqual(1, len(shake))
        self.assertEqual([0.25, 800.0], shake[0]["roll"])
        self.assertEqual([0.05, 900.0], shake[0]["pitch"])
        self.assertEqual([0.01, 2000.0], shake[0]["inOut"])
        # The constructor's zeroes: no fade either way, no floor, no limit.
        self.assertEqual(0.0, shake[0]["fadeIn"])
        self.assertEqual(0.0, shake[0]["fadeOut"])
        self.assertEqual(0.0, shake[0]["minFactor"])
        self.assertNotIn("active", shake[0])

    def test_a_clone_takes_the_shake_its_source_has_at_the_copy(self) -> None:
        # `copyStateData` copies both blocks (CS-10): `Ub_FireColt` was cloned
        # after the roll line and carries it, but not the Thompson's lines set
        # after the copy, and a time limit alone sets no block's active byte.
        shake = self.machine.state("Ub_FireColt").camera_shake_extras()
        self.assertEqual(1, len(shake))
        self.assertEqual([0.25, 800.0], shake[0]["roll"])
        self.assertEqual([0.0, 0.0], shake[0]["pitch"])
        self.assertEqual([0.05, 900.0],
                         self.machine.state("Ub_FireThompson").camera_shake_extras()[0]["pitch"])

    def test_a_state_that_does_not_exist_takes_nothing(self) -> None:
        # Not the state named before it: the Thompson keeps its own channels.
        self.assertEqual([0.0, 0.0],
                         self.machine.state("Ub_FireThompson").camera_shake_extras()[0]["upDown"])

    def test_two_slots_chain_and_a_slot_past_the_clamp_is_dropped(self) -> None:
        shake = self.machine.state("Ub_FireK98Sniper").camera_shake_extras()
        self.assertEqual(2, len(shake))
        self.assertEqual(4.0, shake[0]["fadeOut"])
        self.assertEqual([-0.03, 2.3], shake[1]["yaw"])
        self.assertEqual(0.0, shake[1]["fadeOut"])


# The knife's fire states as vanilla writes them, and FHSW's lists after it.
INSTALL_CON = """\
AnimationStateMachine.createState Ub_FireBazooka
AnimationStateMachine.addAnimation Animations/WeaponHandling/3p/Bazooka/3PFireBazooka.baf 1.0 c_AsmPlayOnce
AnimationStateMachine.addAnimation Animations/WeaponHandling/1p/Bazooka/1PFireBazooka.baf 1.0 c_AsmPlayOnce
AnimationStateMachine.addTransitionWhenDone _POSE_
include singleShot.inc Bazooka

AnimationStateMachine.createState Ub_FireKnifeAllies
AnimationStateMachine.addRandomTransition Ub_FireKnifeAllies1
AnimationStateMachine.addRandomTransition Ub_FireKnifeAllies2
include copyOfKnife.inc KnifeAllies

AnimationStateMachine.createState Ub_FireKnifeAllies1
AnimationStateMachine.addAnimation Animations/WeaponHandling/3p/KnifeAllies/3pFireKnifeAlliesA.baf 1.0 c_AsmPlayOnce
AnimationStateMachine.addAnimation Animations/WeaponHandling/1p/KnifeAllies/1pFireKnifeAlliesA.baf 1.0 c_AsmPlayOnce
AnimationStateMachine.addTransitionWhenDone _POSE_
include copyOfKnife.inc KnifeAllies

AnimationStateMachine.createState Ub_FireKnifeAllies2
AnimationStateMachine.addAnimation Animations/WeaponHandling/3p/KnifeAllies/3pFireKnifeAlliesB.baf 1.0 c_AsmPlayOnce
AnimationStateMachine.addAnimation Animations/WeaponHandling/1p/KnifeAllies/1pFireKnifeAlliesB.baf 1.0 c_AsmPlayOnce
include copyOfKnife.inc KnifeAllies

AnimationStateMachine.createState WeaponFireTorch
AnimationStateMachine.addAnimation Animations/Weapons/Torch/TorchFire.baf 1.0 c_AsmPlayOnce
AnimationStateMachine.copyState2 Grenade Torch

AnimationStateMachine.createState WeaponFireStick
AnimationStateMachine.addAnimation Animations/Weapons/Stick/StickFire.baf 1.0 c_AsmPlayOnce
AnimationStateMachine.copyState2 Grenade Stick

AnimationStateMachine.createState Ub_FireKnifeAxis
AnimationStateMachine.addAnimation Animations/WeaponHandling/1p/KnifeAxis/1pFireKnifeAxisA.baf 1.0 c_AsmPlayOnce
"""

INSTALL_FILES = {
    "animations/animationstates.con": INSTALL_CON,
    "animations/singleshot.inc":
        "AnimationStateMachine.copyState2 KnifeAllies v_arg1\n"
        "AnimationStateMachine.copyState2 KnifeAxis v_arg1\n"
        "AnimationStateMachine.copyState Bayonet v_arg1 KnifeAxis 0.5 KnifeAxis 0.5\n",
    "animations/copyofknife.inc":
        "AnimationStateMachine.copyState2 KnifeAxis v_arg1\n"
        "AnimationStateMachine.copyState2 Bayonet v_arg1\n",
}

# What the install holds: both knives' swings, no `3PFireKnifeAllies.baf` for
# the Bazooka's copy to name, nothing in a folder called Bayonet, no torch.
INSTALL_CLIPS = {path.lower() for path in (
    "Animations/WeaponHandling/3p/Bazooka/3PFireBazooka.baf",
    "Animations/WeaponHandling/1p/Bazooka/1PFireBazooka.baf",
    "Animations/WeaponHandling/3p/KnifeAllies/3pFireKnifeAlliesA.baf",
    "Animations/WeaponHandling/1p/KnifeAllies/1pFireKnifeAlliesA.baf",
    "Animations/WeaponHandling/3p/KnifeAllies/3pFireKnifeAlliesB.baf",
    "Animations/WeaponHandling/1p/KnifeAllies/1pFireKnifeAlliesB.baf",
    "Animations/WeaponHandling/3p/KnifeAxis/3pFireKnifeAxisA.baf",
    "Animations/WeaponHandling/1p/KnifeAxis/1pFireKnifeAxisA.baf",
    "Animations/WeaponHandling/1p/KnifeAxis/1pFireKnifeAxisB.baf",
    "Animations/Weapons/Stick/StickFire.baf",
    "Animations/Weapons/Grenade/GrenadeFire.baf",
)}


class InstallRuleTests(unittest.TestCase):
    """What `copyState` and `addAnimation` do with the files (ledger ANIM-16,
    lnxded 0x08327c70 and 0x08329630): given `has_clip`, the parser keeps a
    state only as the engine would."""

    def setUp(self) -> None:
        lowered = {key.lower(): value for key, value in INSTALL_FILES.items()}
        self.machine = animstates.parse(
            lambda path: lowered.get(path.lower()),
            has_clip=lambda path: path.lower() in INSTALL_CLIPS)

    def paths(self, name: str) -> list[str]:
        return [clip.path for clip in self.machine.state(name).clips]

    def test_a_copy_with_no_clip_in_the_install_is_no_state(self) -> None:
        # The Bazooka's copy came first and named `3PFireKnifeAllies.baf`,
        # which nothing holds: it is deleted, so the hub written after it is
        # the knife's fire state and keeps its random transitions.
        hub = self.machine.state("Ub_FireKnifeAllies")
        self.assertEqual([], hub.clips)
        self.assertEqual(["Ub_FireKnifeAllies1", "Ub_FireKnifeAllies2"], hub.random)
        self.assertIsNone(hub.return_to)

    def test_a_deleted_copy_is_tombstoned(self) -> None:
        # The deletion leaves the name in `dropped`, so a reader that finds no
        # state can tell "declared and engine-deleted" (the mod's data:
        # palembang's Deploy_47mmType1mobile_HandFireArms clones donors whose
        # clip paths exist only under the donors' names) apart from "never
        # declared" (the 203 Hill reader-gap class, which stops the recipe).
        self.assertIn("ub_fireknifeallies", self.machine.dropped)
        self.assertIn("ANIM-16", self.machine.dropped["ub_fireknifeallies"])

    def test_a_clone_keeps_the_random_transitions_as_written(self) -> None:
        # copyState renames the name, transitions, idles and return states,
        # never the random-transition names (lnxded 0x08327c70, 0x08327780):
        # the Axis knife's hub hands to the Allied swings.
        self.assertEqual(["Ub_FireKnifeAllies1", "Ub_FireKnifeAllies2"],
                         self.machine.state("Ub_FireKnifeAxis").random)
        self.assertEqual(
            ["Animations/WeaponHandling/3p/KnifeAxis/3pFireKnifeAxisA.baf",
             "Animations/WeaponHandling/1p/KnifeAxis/1pFireKnifeAxisA.baf"],
            self.paths("Ub_FireKnifeAxis1"))

    def test_a_clone_keeps_the_clips_the_install_holds(self) -> None:
        # One of the two files is there: a state with that one.
        self.assertEqual(
            ["Animations/WeaponHandling/1p/KnifeAxis/1pFireKnifeAxisB.baf"],
            self.paths("Ub_FireKnifeAxis2"))

    def test_a_weapon_with_no_folder_swings_through_the_source_hub(self) -> None:
        # FHSW's `Knife_M1Bayonet_ID2`: the hub is copied (its source has no
        # clip to miss), every copy of a swing is deleted, and the hub still
        # names the source's swings, which is what the lab server's soldier
        # played on that knife (run 20261017-093245).
        hub = self.machine.state("Ub_FireBayonet")
        self.assertEqual([], hub.clips)
        self.assertEqual(["Ub_FireKnifeAllies1", "Ub_FireKnifeAllies2"], hub.random)
        self.assertIsNone(self.machine.state("Ub_FireBayonet1"))
        self.assertIsNone(self.machine.state("Ub_FireBayonet2"))
        self.assertTrue(all(self.machine.state(name).clips for name in hub.random))

    def test_a_copy_never_replaces_a_state(self) -> None:
        # The torch's file is missing, so its state has no clip, and its
        # clone has none either and is kept (the source had none to add).
        # The stick's copy, which does have the file, finds the name taken.
        self.assertEqual([], self.paths("WeaponFireTorch"))
        self.assertEqual([], self.paths("WeaponFireGrenade"))

    def test_a_second_createstate_writes_a_state_nothing_finds(self) -> None:
        # `Ub_FireKnifeAxis` was already the hub's clone when the script
        # created it again: the name stays with the first.
        self.assertEqual([], self.paths("Ub_FireKnifeAxis"))

    def test_without_the_files_a_later_copy_still_replaces(self) -> None:
        # The older reading, for a caller with no install to ask.
        machine = machine_from(INSTALL_FILES)
        self.assertEqual(["Animations/Weapons/Grenade/GrenadeFire.baf"],
                         [clip.path for clip in machine.state("WeaponFireGrenade").clips])
        self.assertIsNotNone(machine.state("Ub_FireBayonet1"))


CLIENT_TABLES = Path(__file__).parent / "fixtures" / "client_anim_state_tables.json.gz"
GAME_DIR = Path.home() / ".wine/drive_c/EA Games/Battlefield 1942"


class ClientStateTableTests(unittest.TestCase):
    """The retail client's own state vector, as the bf42plus recorder dumps it
    at the start of a recording (the `anim` row: index, name), against the
    parser over the same install (ledger ANIM-16). Every copy the client
    deleted for want of a clip file shortens its vector, so the names agree
    index for index only when the parser keeps and drops the same states;
    the reading without the files leaves 63 states too many in vanilla."""

    @classmethod
    def setUpClass(cls) -> None:
        import gzip
        import json
        cls.tables = json.loads(gzip.decompress(CLIENT_TABLES.read_bytes()))["tables"]

    def machines(self, mod: str):
        if not (GAME_DIR / "Mods" / mod / "Archives").is_dir():
            self.skipTest(f"{mod} is not installed")
        from extract_pose import build_pools, mod_chain
        meshes = build_pools(mod_chain(GAME_DIR, mod), [])[0]

        def read(path: str) -> str | None:
            blob = meshes.try_read(path)
            return blob.decode("latin-1") if blob is not None else None
        return (animstates.parse(read, has_clip=lambda p: meshes.find(p) is not None),
                animstates.parse(read))

    def check(self, mod: str) -> None:
        engine, older = self.machines(mod)
        client = self.tables[mod]["states"]
        self.assertEqual(client, [state.name for state in engine.states.values()])
        self.assertGreater(len(older.states), len(client))

    def test_vanilla_matches_the_client_index_for_index(self) -> None:
        self.check("bf1942")

    def test_secret_weapons_matches_the_client(self) -> None:
        self.check("XPack2")

    def test_desert_combat_matches_the_client(self) -> None:
        self.check("DesertCombat")

    def test_dc_final_matches_the_client(self) -> None:
        self.check("DC_Final")


class ScriptVariableTests(unittest.TestCase):
    """The console's `Var`, `echo <value> -> <var>` and `if` / `else` /
    `endIf`, which FHSW's AnimationStates.con uses to run only the nations a
    level names."""

    ROOT = """\
Var v_UseA
Var v_UseB
echo 1 -> v_UseA
echo 1 -> v_UseB
run SetUse
if v_UseA == 1
AnimationStateMachine.createState Ub_A
if v_UseB == 1
AnimationStateMachine.createState Ub_AB
else
AnimationStateMachine.createState Ub_AnotB
endIf
endIf
if v_UseB == 1
AnimationStateMachine.createState Ub_B
endIf
AnimationStateMachine.createState Ub_Always
"""

    def names(self, set_use: str | None) -> list[str]:
        files = {"animations/AnimationStates.con": self.ROOT}
        if set_use is not None:
            files["animations/SetUse.con"] = set_use
        return [s.name for s in machine_from(files).states.values()]

    def test_without_the_level_file_the_defaults_stand(self) -> None:
        self.assertEqual(["Ub_A", "Ub_AB", "Ub_B", "Ub_Always"], self.names(None))

    def test_the_level_file_turns_a_module_off(self) -> None:
        self.assertEqual(["Ub_A", "Ub_AnotB", "Ub_Always"],
                         self.names("echo 0 -> v_UseB\n"))

    def test_a_skipped_block_skips_its_nested_blocks(self) -> None:
        self.assertEqual(["Ub_B", "Ub_Always"], self.names("echo 0 -> v_UseA\n"))


SERVER_TABLES = Path(__file__).parent / "fixtures" / "server_anim_state_tables.json.gz"


class ServerStateTableTests(unittest.TestCase):
    """The lab server's own state table for an FHSW level (the recorder's
    `anim` record: index, name, which clip slots hold an animation, and a
    clipless state's random-transition names), run
    20261017-100430-fhsw-battle_of_foy-cq-firearms-rec. FHSW builds a level's
    table from the nations its AnimationStatesSetUseHandWeapon.con names, so
    the parser is given the level's files over the mod's; then the names
    agree index for index, a state the server kept with no clip is one the
    parser gives no clip (ledger ANIM-16), and every hub hands to the names
    the server holds, which a copy never renames. That covers FHSW's copied
    knife swings (FHR-1) and the Allied grenade's weapon state (FHR-5)."""

    @classmethod
    def setUpClass(cls) -> None:
        import gzip
        import json
        cls.tables = json.loads(gzip.decompress(SERVER_TABLES.read_bytes()))["tables"]

    def machine(self, mod: str, level: str):
        levels = GAME_DIR / "Mods" / mod / "Archives" / "bf1942" / "levels"
        archive = next((p for p in levels.glob("*.rfa") if p.stem.lower() == level.lower()), None) \
            if levels.is_dir() else None
        if archive is None:
            self.skipTest(f"{mod} {level} is not installed")
        from bf42.rfa import RfaArchive
        from extract_pose import build_pools, mod_chain
        meshes = build_pools(mod_chain(GAME_DIR, mod), [])[0]
        prefix = f"bf1942/levels/{archive.stem}/".lower()
        rfa = RfaArchive(archive)
        overlay = {name.lower()[len(prefix):]: rfa.read(name).decode("latin-1")
                   for name in rfa.entries if name.lower().startswith(prefix)}

        def read(path: str) -> str | None:
            hit = overlay.get(path.lower().replace("\\", "/"))
            if hit is not None:
                return hit
            blob = meshes.try_read(path)
            return blob.decode("latin-1") if blob is not None else None
        return animstates.parse(read, has_clip=lambda p: meshes.find(p) is not None)

    def test_fhsw_battle_of_foy_matches_the_server(self) -> None:
        table = self.tables["FHSW/Battle_Of_Foy"]
        engine = self.machine("FHSW", "Battle_Of_Foy")
        states = list(engine.states.values())
        self.assertEqual(table["states"], [s.name for s in states])
        self.assertEqual([mask == 0 for mask in table["clips"]], [not s.clips for s in states])
        self.assertEqual(table["random"],
                         {s.name: s.random for s in states if s.random and not s.clips})

    def test_fhsw_knife_hubs_and_grenade_state_on_the_server(self) -> None:
        table = self.tables["FHSW/Battle_Of_Foy"]
        clips = dict(zip(table["states"], table["clips"]))
        for name in ("Ub_FireKnife_M1Bayonet_ID2", "Ub_LieFireKnife_M1Bayonet_ID2",
                     "Ub_FireKnife_M1Bayonet", "WeaponFireGrenadeAllies"):
            self.assertEqual(0, clips[name], name)
        self.assertEqual(3, clips["Ub_FireKnifeAllies1"])
        self.assertNotIn("Ub_FireKnife_M1Bayonet_ID21", clips)
        # ... and the copied hub still hands to the Allied knife's swings,
        # which the server's soldier played on that knife.
        self.assertEqual([f"Ub_FireKnifeAllies{n}" for n in range(1, 6)],
                         table["random"]["Ub_FireKnife_M1Bayonet_ID2"])
        # The swapped copyState2 makes WeaponFireGrenadeAllies right after
        # the clipless WeaponFiretaimatu, before the real one could be copied.
        names = table["states"]
        self.assertEqual(names.index("WeaponFiretaimatu") + 1, names.index("WeaponFireGrenadeAllies"))


if __name__ == "__main__":
    unittest.main()
