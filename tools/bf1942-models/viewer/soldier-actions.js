// What each half of a third-person soldier plays, beside his gait: the stance
// transitions the engine runs between standing, crouching and lying, the fire
// and the reload -- and the morph that carries the bones from one state into
// the next.
//
// The engine runs two animation state machines over a soldier, the lower body
// (11 bones: the root, the pelvis, the legs, `Spine Root`) and the upper (44:
// `Bip01 Spine` out to the fingertips), each with a phase of its own. The
// clips are baked into the shared gait files under the engine's own state
// names (`extract_pose.py` `STANCE_TRANSITIONS` / `UPPER_ACTIONS`), and this
// decides which one each half plays, from the stance and gait the page
// already simulates and four events:
//
//  * **a stance change.** `BFSoldier::handlePlayerInput` (lnxded `0x08273c70`)
//    enters the first state of a chain on both machines by name and each
//    state's `addTransitionWhenDone` does the rest (`STANCE_ENTRY`). Standing
//    to prone is the DIVE, `Lb_RunStandToLie`, unless the soldier is moving
//    backward (ledger PHY-8); only then is it `Lb_StandToLie` into
//    `Lb_CrouchToLie`. The torso's transition is set only while the weapon is
//    ready (`HandFireArms::isReadyToUse`, vt+0x120), so a reload keeps the
//    torso while the legs go down.
//  * **a round fired.** `Ub_Fire` (standing and crouched alike: no vanilla
//    weapon has a crouched fire state, ledger ANIM-12) or `Ub_LieFire`. A
//    single-shot weapon's is a one-shot that cuts in (`setMorphFactor 10000`)
//    and hands back to the pose -- or, for the bolt-action rifles, to
//    `Ub_StandReload`, the bolt. An automatic's loops while the trigger is
//    held (`addTransitionOne c_PIFire`) and `returnToState _POSE_` on release.
//  * **the water.** `BFSoldier::updateSwimming` sets the swim states on both
//    machines by name, and while one holds them nothing else is entered: no
//    stance chain, no fire, no reload (`c_AsmHideWeapon`). `followSwim`.
//  * **a blast, a bail-out.** The explosion states (`knockback.js`) and the
//    parachute's are set by name too, on the legs always and on the torso
//    where the state has a torso of its own; a torso without one (the glide's
//    `Ub_StandAim`, a thrown man's recorded hit) runs its own aim, fire and
//    reload meanwhile. `followHeld`.
//  * **a bolt cycle.** FH, FHSW and BF1918 hand a rifle's fire to
//    `Ub_StandBoltOperate` / `Ub_LieBoltOperate` (the grip bundle's
//    `Ub_Fire.then`), a one-shot of the reload clip; it follows the fire by
//    the `then` chain like any state, and counts as a reload (`actionOf`).
//    A weapon whose own fire hands elsewhere (`gaits.json` `stateMachine.
//    weaponThen`: a rifle grenade's, a PTR's) says so there.
//  * **a recorded state.** A replay names each half's engine state, and the
//    jumps, the backward run's own clip and the draw (`RECORDED_STATES`) are
//    entered by that name where the bundle carries them, held while the
//    recording stays in them and let go when it leaves. `followRecorded`.
//  * **a live lower state.** Outside a replay the body's own lower machine
//    (`soldier-locomotion.js` `SoldierJumpState`) says the same thing a
//    recording does, and the same states are entered by the same names:
//    `remote-gait.js` `liveLower` hands them in as `recorded`.
//  * **a new item.** `Ub_{Stand,Crouch,Lie}RaiseWeapon`, the draw the engine
//    sets by name when the item in the hands changes: a cut (`setMorphFactor
//    10000`), then the pose. `draw`.
//  * **standing idle.** A state's idle timer (ANIM-6: `(rand & 3) + 4.0` s,
//    armed on entry) draws one of its `addIdle` states: `Lb_Stand`'s only
//    one is `Lb_StandRelax`, a loop the legs stay in until an input takes
//    them out; `Ub_StandAim<W>` and `Ub_Crouch<W>` have three one-shot
//    fidgets each, of which vanilla ships a third-person clip for the
//    Thompson's and the Sg44's first alone. `stepIdle`, for a live body.
//  * **a reload.** `Ub_StandReload` or `Ub_LieReload`, a one-shot that cuts in
//    and returns to the pose when its clip is done -- which is shorter than the
//    weapon's `reloadTime` on most weapons; the torso aims again while the
//    magazine is still going in, as it does in the engine.
//
// The transitions end on each machine's base state, `Lb_Stand`/`Lb_Crouch`/
// `Lb_Lie` and `Ub_StandAim`/`Ub_Crouch`/`Ub_Lie` (`_POSE_` in a one-shot's
// `addTransitionWhenDone`), which are the gait families this module hands back
// as the half's base: the same `stand.lower`/`run.upper` pairs `soldier-body.js`
// plays.
//
// THE MORPH. On entering a state the engine's blend weight starts at 0 (or 1
// when the state's `setMorphFactor` is above 1000) and every update adds `dt x
// morph`, and `Skeleton::setRelativeBoneTransform` slerps each bone from its
// CURRENT local toward the new state's clip by that weight (ledger ANIM-4:
// `updateState` 0x0832b270 sets `+0xd` to 0/1 on entry and adds `dt x
// state+0x2c` after; the parked previous clip is dropped when the new state
// has one). So the bones never jump: they start where the last state left
// them and converge on the new clip, and a transition clip whose first frame
// is not quite the stance it leaves (`3PStand2CrouchLower` starts 0.1 m under
// `3PStandLower`) is never seen to jump either. `entries` carries each state's
// morph for the renderer, which does the slerp (`MorphBlend` below).
//
// Free of `three` and of the DOM, so `tests/soldier_actions_harness.mjs` runs
// the real thing under node.

/** A gait family's two baked clips (`soldier-body.js` `BODY_CLIPS`). */
export const FAMILY_HALVES = Object.freeze({
  stand: Object.freeze({ lower: 'stand.lower', upper: 'stand.upper' }),
  walk: Object.freeze({ lower: 'walk.lower', upper: 'walk.upper' }),
  run: Object.freeze({ lower: 'run.lower', upper: 'run.upper' }),
  crouch: Object.freeze({ lower: 'crouch.lower', upper: 'crouch.upper' }),
  crouchwalk: Object.freeze({ lower: 'crouchwalk.lower', upper: 'crouchwalk.upper' }),
  prone: Object.freeze({ lower: 'lie.lower', upper: 'lie.upper' }),
  crawl: Object.freeze({ lower: 'crawl.lower', upper: 'crawl.upper' }),
});

/**
 * The first state of each machine on a stance change, `handlePlayerInput`'s
 * own pairs (string VAs `0x086d1ee8`..`0x086d1f8f`). Crouch -> stand is not
 * entered there: `Lb_Crouch` and `Ub_Crouch<W>` declare `returnToState
 * Lb_CrouchToStand` / `Ub_CrouchToStand`, which the machine takes when the
 * crouch channel lets go.
 */
export const STANCE_ENTRY = Object.freeze({
  'stand>crouch': Object.freeze({ lower: 'Lb_StandToCrouch', upper: 'Ub_StandToCrouch' }),
  'crouch>stand': Object.freeze({ lower: 'Lb_CrouchToStand', upper: 'Ub_CrouchToStand' }),
  'stand>prone': Object.freeze({ lower: 'Lb_RunStandToLie', upper: 'Ub_RunStandToLie' }),
  'stand>prone backward': Object.freeze({ lower: 'Lb_StandToLie', upper: 'Ub_StandToLie' }),
  'crouch>prone': Object.freeze({ lower: 'Lb_CrouchToLie', upper: 'Ub_CrouchToLie' }),
  'prone>crouch': Object.freeze({ lower: 'Lb_LieToCrouch', upper: 'Ub_LieToCrouch' }),
  'prone>stand': Object.freeze({ lower: 'Lb_LieToStand', upper: 'Ub_LieToStand' }),
});

/**
 * The states a replay's recording names that a half enters by name
 * (`followRecorded`; `remote-gait.js` `recordedClip` maps a recorded state to
 * these): the jumps, the backward run, and the torsos of them and of the
 * draw in each pose, `Ub_{Stand,Crouch,Lie}RaiseWeapon<W>`. Baked into the bundles since 2026-10-29
 * (`extract_pose.py` `LOWER_ACTIONS`, `UPPER_ACTIONS`); a tree baked before
 * binds none of them, and the halves stay on their gait.
 */
export const RECORDED_STATES = Object.freeze(new Set([
  'Lb_RunJump', 'Lb_StandJump', 'Lb_RunJumpBackward', 'Lb_RunBackward',
  // The turn on the spot and the relaxed stand (bundles baked since
  // 2026-11-13, `LOWER_ACTIONS`).
  'Lb_TurnLeft', 'Lb_TurnRight', 'Lb_StandRelax',
  'Ub_RunJump', 'Ub_StandJump', 'Ub_RunBackward', 'Ub_StandRaiseWeapon',
  'Ub_CrouchRaiseWeapon', 'Ub_LieRaiseWeapon',
]));

/** A stance's gait family standing still. */
const STILL_FAMILY = Object.freeze({ stand: 'stand', crouch: 'crouch', prone: 'prone' });

/** The pose each gait family's lower state holds (`Lb_Crouch`,
 *  `Lb_CrouchForward` crouch; `Lb_Lie`, `Lb_LieForward` lie). */
const FAMILY_POSE = Object.freeze({
  stand: 'stand', walk: 'stand', run: 'stand', crouch: 'crouch', crouchwalk: 'crouch',
  prone: 'prone', crawl: 'prone',
});

/** The states that mean "back to the pose": a machine's base states, and the
 *  `_POSE_` sentinel (`AnimationState::update` maps it to the base, ANIM-6). */
const BASE_STATES = Object.freeze(new Set([
  '_POSE_', 'Lb_Stand', 'Lb_Crouch', 'Lb_Lie',
  'Ub_StandAim', 'Ub_Stand', 'Ub_Crouch', 'Ub_Lie',
]));

/**
 * What the vanilla scripts say, for a tree whose bundles predate the
 * `extras.states` they now carry. The bundle wins wherever it speaks; these
 * are the same numbers, frozen (`animations/AnimationStates*.con` after
 * `3pAnimationsTweaking.con`).
 */
export const VANILLA_STATES = Object.freeze({
  // `Lb_Stand` `addIdle Lb_StandRelax`; `Ub_StandAim<W>` and `Ub_Crouch<W>`
  // `addIdle` three fidgets each (`AnimationStatesIdle.con`,
  // `AnimationStatesCrouching.con`).
  'stand.lower': { morph: 2.0, idles: ['Lb_StandRelax'] }, 'walk.lower': { morph: 2.0 },
  'run.lower': { morph: 2.0 }, 'crouch.lower': { morph: 2.0 },
  'crouchwalk.lower': { morph: 2.0 }, 'lie.lower': { morph: 2.0 },
  'crawl.lower': { morph: 2.0 },
  'stand.upper': { morph: 0.7, idles: ['Ub_Idle1', 'Ub_Idle2', 'Ub_Idle3'] },
  'crouch.upper': { morph: 0.7, idles: ['Ub_CrouchIdle1', 'Ub_CrouchIdle2', 'Ub_CrouchIdle3'] },
  'lie.upper': { morph: 0.7 }, 'walk.upper': { morph: 0.5 },
  'run.upper': { morph: 0.5 }, 'crouchwalk.upper': { morph: 0.5 },
  'crawl.upper': { morph: 0.5 },
  Lb_StandToCrouch: { speed: 12, loop: false, morph: 2.0, then: 'Lb_Crouch', pose: 'crouch' },
  Lb_CrouchToStand: { speed: -10, loop: false, morph: 2.0, then: 'Lb_Stand' },
  Lb_StandToLie: { speed: 6, loop: false, morph: 2.0, then: 'Lb_CrouchToLie', pose: 'prone' },
  Lb_CrouchToLie: { speed: 1.6, loop: false, morph: 4.0, then: 'Lb_Lie', pose: 'prone' },
  // `rem AnimationStateMachine.setFlag c_AsmIsLying`: getting up to the
  // crouch is crouching from its first frame.
  Lb_LieToCrouch: { speed: -2, loop: false, morph: 4.0, then: 'Lb_Crouch', pose: 'crouch' },
  Lb_LieToStand: { speed: -3, loop: false, morph: 2.0, then: 'Lb_CrouchToStand', pose: 'prone' },
  Lb_RunStandToLie: { speed: 1.4, loop: false, morph: 4.0, then: 'Lb_Lie', pose: 'prone' },
  // The states a replay enters by name (`RECORDED_STATES`).
  Lb_RunJump: { speed: 1.18, loop: false, morph: 100, then: 'Lb_RunForward' },
  Lb_StandJump: { speed: 1.1, loop: false, morph: 4.0, then: 'Lb_Stand' },
  Lb_RunJumpBackward: { speed: -1.2, loop: false, morph: 50, then: 'Lb_RunBackward' },
  Lb_RunBackward: { speed: -1.6, loop: true, morph: 2.0 },
  // `AnimationStatesLower.con`: the turns declare no morph (the
  // constructor's 5.0) and `returnToState Lb_Stand`; the relaxed stand is
  // 0.6 after `3pAnimationsTweaking.con`.
  Lb_TurnLeft: { speed: 2.0, loop: true, morph: 5.0, then: 'Lb_Stand' },
  Lb_TurnRight: { speed: -2.0, loop: true, morph: 5.0, then: 'Lb_Stand' },
  Lb_StandRelax: { speed: 0.6, loop: true, morph: 2.0 },
  Ub_Idle1: { speed: 0.5, loop: false, morph: 5.0, then: 'Ub_StandAim' },
  Ub_CrouchIdle1: { speed: 1.0, loop: false, morph: 5.0, then: 'Ub_Crouch' },
  Ub_RunJump: { speed: 1.22, loop: false, morph: 100, then: 'Ub_RunForward' },
  Ub_StandJump: { speed: 1.1, loop: false, morph: 4.0, then: 'Ub_StandAim' },
  Ub_RunBackward: { speed: -1.6, loop: true, morph: 0.5, then: 'Ub_StandAim' },
  Ub_StandRaiseWeapon: { speed: -1.6, loop: false, morph: 10000, then: '_POSE_' },
  Ub_CrouchRaiseWeapon: { speed: -1.6, loop: false, morph: 10000, then: '_POSE_' },
  Ub_LieRaiseWeapon: { speed: -1.6, loop: false, morph: 10000, then: '_POSE_' },
  // The torso transitions with no clip, which still say what comes next.
  Ub_StandToCrouch: { morph: 2.0, then: 'Ub_Crouch' },
  Ub_CrouchToStand: { morph: 2.0, then: 'Ub_StandAim' },
  Ub_StandToLie: { morph: 2.0, then: 'Ub_CrouchToLie' },
  Ub_CrouchToLie: { speed: 1.6, loop: false, morph: 4.0, then: 'Ub_Lie' },
  Ub_LieToCrouch: { speed: -2, loop: false, morph: 4.0, then: 'Ub_Crouch' },
  Ub_LieToStand: { speed: -3, loop: false, morph: 4.0, then: 'Ub_CrouchToStand' },
  Ub_RunStandToLie: { speed: 1.4, loop: false, morph: 4.0, then: 'Ub_Lie' },
  // The alternate fire's thrust (`Ub_AltFire<W>`: `setMorphFactor 10000`,
  // `returnToState _POSE_`); the bundle's own `extras.states` overrule this.
  Ub_AltFire: { loop: false, morph: 10000, then: '_POSE_' },
  Ub_LieAltFire: { loop: false, morph: 10000, then: '_POSE_' },
  Ub_StandReload: { loop: false, morph: 10000, then: '_POSE_' },
  Ub_LieReload: { loop: false, morph: 10000, then: '_POSE_' },
  // The bolt cycle FH, FHSW and BF1918 hand a rifle's fire to
  // (`Ub_Fire<W>` `returnToState Ub_StandBoltOperate<W>`): the reload clip,
  // cut in and handed back to the pose.
  Ub_StandBoltOperate: { loop: false, morph: 10000, then: '_POSE_' },
  Ub_LieBoltOperate: { loop: false, morph: 10000, then: '_POSE_' },
  // `animations/AnimationStatesSwim.con`, after `3pAnimationsTweaking.con`
  // (`set3pAnimationSpeed Lb_StartSwim 2.60`). Every one is `setMorphFactor
  // 4.0` but `Ub_EndSwim`'s 1.0, so the stroke, the float and the way in and
  // out are all a quarter-second morph from wherever the bones stood.
  Lb_StartSwim: { speed: 2.6, loop: false, morph: 4.0, then: 'Lb_SwimForward' },
  Ub_StartSwim: { speed: 2.6, loop: false, morph: 4.0, then: 'Ub_SwimForward' },
  Lb_Floating: { speed: 0.4, loop: true, morph: 4.0 },
  Ub_Floating: { speed: 0.4, loop: true, morph: 4.0 },
  Lb_SwimForward: { speed: 1.0, loop: true, morph: 4.0, then: 'Lb_Floating' },
  Ub_SwimForward: { speed: 1.0, loop: true, morph: 4.0, then: 'Ub_Floating' },
  Lb_SwimBackward: { speed: 1.0, loop: true, morph: 4.0, then: 'Lb_Floating' },
  Ub_SwimBackward: { speed: 1.0, loop: true, morph: 4.0, then: 'Ub_Floating' },
  Lb_EndSwim: { speed: -3.2, loop: false, morph: 4.0, then: 'Lb_Stand' },
  Ub_EndSwim: { speed: -3.2, loop: false, morph: 1.0, then: 'Ub_Stand' },
  // `animations/AnimationStatesExplosionFly.con`: the flight loops and is
  // entered at `setMorphFactor 50`, the landings and get-ups at 10, a bounce
  // cuts (5000); the get-ups play at 0.5 (`3pAnimationsTweaking.con`).
  Lb_ExplosionForward: { speed: 1, loop: true, morph: 50 },
  Ub_ExplosionForward: { speed: 1, loop: true, morph: 50 },
  Lb_ExplosionBackward: { speed: 1, loop: true, morph: 50 },
  Ub_ExplosionBackward: { speed: 1, loop: true, morph: 50 },
  Lb_ExplosionLandFront: { speed: 1, loop: false, morph: 10 },
  Ub_ExplosionLandFront: { speed: 1, loop: false, morph: 10 },
  Lb_ExplosionLandBack: { speed: 1, loop: false, morph: 10 },
  Ub_ExplosionLandBack: { speed: 1, loop: false, morph: 10 },
  Lb_ExplosionLandFrontSurvive: { speed: 1, loop: false, morph: 10, then: 'Lb_ExplosionLandFrontSurviveStandUp' },
  Ub_ExplosionLandFrontSurvive: { speed: 1, loop: false, morph: 10, then: 'Ub_ExplosionLandFrontSurviveStandUp' },
  Lb_ExplosionLandFrontSurviveStandUp: { speed: 0.5, loop: false, morph: 10, then: 'Lb_Stand' },
  Ub_ExplosionLandFrontSurviveStandUp: { speed: 0.5, loop: false, morph: 10, then: 'Ub_StandAim' },
  Lb_ExplosionLandBackSurvive: { speed: 1, loop: false, morph: 10, then: 'Lb_ExplosionLandBackSurviveStandUp' },
  Ub_ExplosionLandBackSurvive: { speed: 1, loop: false, morph: 10, then: 'Ub_ExplosionLandBackSurviveStandUp' },
  Lb_ExplosionLandBackSurviveStandUp: { speed: 0.5, loop: false, morph: 10, then: 'Lb_Stand' },
  Ub_ExplosionLandBackSurviveStandUp: { speed: 0.5, loop: false, morph: 10, then: 'Ub_StandAim' },
  Lb_ExplosionBounceFront: { speed: 1, loop: false, morph: 5000, then: 'Lb_ExplosionBackward' },
  Ub_ExplosionBounceFront: { speed: 1, loop: false, morph: 5000, then: 'Ub_ExplosionBackward' },
  Lb_ExplosionBounceBack: { speed: 1, loop: false, morph: 5000, then: 'Lb_ExplosionForward' },
  Ub_ExplosionBounceBack: { speed: 1, loop: false, morph: 5000, then: 'Ub_ExplosionForward' },
  // `animations/AnimationStatesParachute.con`, after `3pAnimationsTweaking.con`.
  Lb_ParachuteFall: { speed: 1, loop: true, morph: 1 },
  Ub_ParachuteFall: { speed: 1, loop: true, morph: 1 },
  Lb_ParachuteOpen: { speed: 0.6, loop: false, morph: 1, then: 'Lb_ParachuteIdle' },
  Ub_ParachuteOpen: { speed: 0.6, loop: false, morph: 1, then: 'Ub_StandAim' },
  Lb_ParachuteIdle: { speed: 1, loop: true, morph: 1 },
  Lb_ParachuteHitGround: { speed: 2, loop: false, morph: 10, then: 'Lb_Stand' },
  Ub_ParachuteHitGround: { speed: 2, loop: false, morph: 10, then: 'Ub_StandAim' },
  Lb_ParachuteDie: { speed: 0.9, loop: false, morph: 4 },
  Ub_ParachuteDie: { speed: 0.9, loop: false, morph: 4 },
  Lb_ParachuteDeadHitGround: { speed: 1, loop: false, morph: 4 },
  Ub_ParachuteDeadHitGround: { speed: 1, loop: false, morph: 4 },
});

/** `AnimationState`'s constructor default (lnxded `0x08328bf8`). */
export const DEFAULT_MORPH = 5.0;
/** Above this a state is entered at full weight (`.rodata` 1000.0 at
 *  `0x0832b481`): a cut, not a blend. */
export const MORPH_CUT = 1000;

/** How much further into a flinch the torso may be than the recording is in
 *  its own and still be that flinch (`hit` `at`): a body's flinch starts on
 *  the frame the replay asks, up to a recorded row after the engine's. */
export const HIT_SAME_BLOW = 0.25;

/** How much longer a fire may have played than the recording has been out of
 *  it and still be the fire it left (`firePlays` `left`): a recorded state
 *  begins up to a sample (0.1 s) after the engine entered it, and a round's
 *  fire starts on the frame playback crosses the round. */
export const FIRE_SAME_SHOT = 0.15;

/** How much of a reload's cycle the recorded run must still hold for the
 *  engine to have started that cycle (`reloadAgain`): less is the run ending
 *  a little after the clip, at the engine's own reload time. */
export const RELOAD_AGAIN_SHARE = 0.5;
/** Die states: `setMorphFactor 20` on all but the seated and free-fall ones. */
export const DIE_MORPH = 20;

/** `updateState` re-arms a state's idle timer at `(rand & 3) + 4.0` seconds
 *  on entry (lnxded `0x0832b2d9`, `.rodata` `0x086c0304`, ANIM-6). */
export const IDLE_DWELL_BASE = 4.0;
export const IDLE_DWELL_STEPS = 4;

/** One draw of the dwell: 4, 5, 6 or 7 seconds. */
export function idleDwell(random = Math.random) {
  return IDLE_DWELL_BASE + Math.min(IDLE_DWELL_STEPS - 1, Math.floor(random() * IDLE_DWELL_STEPS));
}

/**
 * A state's idle timer (ANIM-6): armed when the state is entered, and at 0
 * `AnimationState::checkTransitions(float)` (`0x0832a390`) draws `rand() % n`
 * over the state's `addIdle` list. `step(key, dt, n)` runs it for the state
 * `key` (any change of key is an entry; a null key is no state with idles)
 * and answers the index drawn on the frame it runs out, else -1. The caller
 * re-enters the state when the idle hands back, which arms it again; an idle
 * the body has no clip for is over at once, and `rearm()` stands for that.
 */
export class IdleClock {
  constructor(random = Math.random) {
    this.random = random;
    this.key = null;
    this.left = Infinity;
  }

  rearm() { this.left = idleDwell(this.random); }

  step(key, dt, n = 1) {
    if (key !== this.key) {
      this.key = key;
      this.left = key == null ? Infinity : idleDwell(this.random);
      return -1;
    }
    if (key == null || !(n > 0)) return -1;
    this.left -= dt;
    if (this.left > 0) return -1;
    this.left = Infinity;
    return Math.min(n - 1, Math.floor(this.random() * n));
  }
}

/**
 * What a state is, `{ speed, loop, morph, then, ... }`: its clip's own
 * `userData` wherever the bundle describes it (`bundleClips`), else the grip's
 * clipless states (`gaits.json` `stateMachine.clipless`), else what the vanilla
 * scripts say (`VANILLA_STATES`); null for a state none of them names.
 */
export function stateInfo(clip, name, clipless = null) {
  const data = clip?.userData;
  if (data && Object.keys(data).length) return data;
  return clipless?.[name] ?? VANILLA_STATES[name] ?? null;
}

/** The morph a state is entered with (ledger ANIM-4): its own `setMorphFactor`,
 *  else the constructor's `DEFAULT_MORPH`. */
export function stateMorph(info) {
  const m = info?.morph;
  return Number.isFinite(m) ? m : DEFAULT_MORPH;
}

/**
 * A loaded gait bundle's clips, each carrying the state it plays as
 * `clip.userData`: the bundle's `extras.states` (`extract_pose.py`
 * `state_meta`: the rate, loop, morph factor and follow-on state of each clip,
 * as the engine plays it), which three hands over as `gltf.userData`. A bundle
 * baked before that carries none, and its clips an empty `userData`.
 */
export function bundleClips(gltf) {
  const states = gltf?.userData?.states ?? namedStates(gltf?.userData);
  const clips = gltf?.animations ?? [];
  for (const clip of clips) clip.userData = { ...(states[clip.name] ?? {}) };
  return clips;
}

/**
 * A grip bundle's clips as `weapon` sees them. The weapons of a grip need not
 * swing the same clip (`extract_pose.py` `SWING_VARIANT_SEP`): the first is
 * baked as `Ub_Fire`, each other one as `Ub_Fire~2`, `Ub_Fire~3`..., every
 * clip listing the weapons that play it. A plain name whose list leaves the
 * weapon out is replaced by the variant that lists it, a copy filed under the
 * plain name, so the rest of the page asks for `Ub_Fire` and gets the swing
 * its weapon has. A variant never goes in under its own name. `speeds` is the
 * weapon's own rate table (`gaits.json` `stateMachine.weaponSpeeds`), whose
 * entry for the variant becomes the copy's rate.
 */
export function weaponSwingClips(clips, weapon, speeds = null) {
  const variants = clips.filter(c => c.name.includes('~'));
  if (!variants.length) return clips;
  const held = String(weapon ?? '').toLowerCase();
  const plays = clip => Array.isArray(clip.userData?.weapons)
    && clip.userData.weapons.some(w => String(w).toLowerCase() === held);
  const out = [];
  for (const clip of clips) {
    if (clip.name.includes('~')) continue;
    const listed = clip.userData?.weapons;
    if (Array.isArray(listed) && !plays(clip)) {
      const own = variants.find(v => v.name.startsWith(`${clip.name}~`) && plays(v));
      if (own) {
        const copy = own.clone();
        copy.name = clip.name;
        copy.userData = { ...own.userData };
        const speed = speeds?.[own.name];
        if (Number.isFinite(speed)) copy.userData.speed = speed;
        out.push(copy);
        continue;
      }
    }
    out.push(clip);
  }
  return out;
}

/**
 * The baked clip of the swing or stab the server played: among `clips`, the
 * one named `<base>_Swing<n>` (`extract_pose.py` `<name>_Swing<n>`) whose
 * `userData.state` is `state`, the recorded upper state (`Ub_FireKnifeAllies3`),
 * case-insensitive. Null when the bundle has none (an older bundle, a gun's
 * `Ub_FireMp40`), and the caller plays the bare clip. Matched on the state
 * the bundle records, never on trailing digits.
 */
/**
 * The pose a torso fire is drawn in: `prone` for `Ub_LieFire...`, `stand` for
 * any other fire state the recording names (`Ub_FireMedPack`; a crouch fires
 * the standing clip), else the body's own `stance`.
 */
export function firePose(recorded, stance) {
  const m = /^Ub_(Lie)?Fire/i.exec(recorded ?? '');
  if (!m) return stance === 'prone' ? 'prone' : 'stand';
  return m[1] ? 'prone' : 'stand';
}

export function swingClipFor(clips, base, state) {
  if (!state) return null;
  const want = String(state).toLowerCase();
  const prefix = `${base}_Swing`;
  for (const clip of clips) {
    if (!clip.name.startsWith(prefix) || !/^\d+$/.test(clip.name.slice(prefix.length))) continue;
    if (String(clip.userData?.state ?? '').toLowerCase() === want) return clip.name;
  }
  return null;
}

/** The named-state bundles (`die`, `swim`, `parachute`, `explosion`, `hit`)
 *  describe their clips in the older shape, `{ speed, loop, morphFactor,
 *  returnTo }` under the bundle's own key; read as the same `{ speed, loop,
 *  morph, then }`, and a state's `c_AsmHideWeapon` as `hidesWeapon` where
 *  the bundle carries its flags (`explosion`). */
function namedStates(extras) {
  const out = {};
  for (const key of ['die', 'swim', 'parachute', 'explosion', 'hit']) {
    for (const [name, meta] of Object.entries(extras?.[key] ?? {})) {
      out[name] = { speed: meta.speed, loop: meta.loop, morph: meta.morphFactor,
                    then: meta.returnTo ?? undefined };
      if (Array.isArray(meta.flags)) {
        out[name].hidesWeapon = meta.flags.some(f => f.toLowerCase() === 'c_asmhideweapon');
      }
    }
  }
  return out;
}

/**
 * The key for `STANCE_ENTRY`. `backward` is the engine's dive test: the
 * forward input times the current state's own forward speed below zero
 * (`fStack_268 < 0`), which for every stand/walk/run state (`setSpeed 1.0`)
 * is the input's sign.
 */
export function stanceEntryKey(from, to, backward = false) {
  const key = `${from}>${to}`;
  return key === 'stand>prone' && backward ? 'stand>prone backward' : key;
}

/**
 * The two half-bodies' state machines for one drawn soldier.
 *
 * `rig`:
 *   `has(name)`       a clip of that name is bound on this body
 *   `info(name)`      `{ morph, then, loop, speed }` for a clip or a clipless
 *                     state, or null (`VANILLA_STATES` fills the gaps)
 *   `duration(name)`  seconds one pass of a bound clip lasts at the weapon's
 *                     own rate
 *
 * Drive it once a frame with `update({ stance, family, trigger }, dt)`; it
 * returns the states entered since the last call as `{ half, name, morph }`,
 * in order, for the renderer to switch and to start the morph from the bones
 * as they stand.
 */
export class SoldierActions {
  constructor(rig) {
    this.rig = rig;
    this.stance = 'stand';
    this.family = 'stand';
    /** The base gait plays backwards (a recorded `*Backward` lower state:
     *  the forward clip at a negative rate, `remote-gait.js` `recordedGait`). */
    this.reverse = false;
    this.trigger = false;
    this.dead = false;
    /** The lower swim state both halves are held in, or null when dry. */
    this.swim = null;
    /** The whole-body lower state a blast or a bail-out holds the legs in
     *  (`followHeld`), the torso's own where it has one, and whether the
     *  weapon is stowed meanwhile (`c_AsmHideWeapon` on the lower state). */
    this.held = null;
    this.heldUpper = null;
    this.heldStowed = false;
    /** Per half, the recorded state last taken (`followRecorded`), so a
     *  state the recording holds is entered once, not every frame. */
    this.recorded = { lower: null, upper: null };
    /** The next `update` resumes the recorded torso action
     *  (`resumeRecorded`): set by `rig.adopt`, and on a body's first, so a
     *  body built after the action began (a seek into the middle of a
     *  reload, a man coming into range mid-flinch) goes in where the
     *  recording stands. Battleaxe 7bfqhefjjq: from a seek to 1560 s the
     *  recorder's body loaded at 1561.2 s and was drawn crawling with no
     *  reload, 3.7 s of `Ub_LieReloadPanzershreck` missing. */
    this.resumePending = true;
    /** The body's machine ran in first person (a client recording's own
     *  soldier, `buildHalfBodyRig` `firstPerson`): no torso transitions. */
    this.firstPerson = false;
    this.lower = { half: 'lower', name: null, base: true, time: 0, duration: 0, loop: true, action: null, reverse: false };
    this.upper = { half: 'upper', name: null, base: true, time: 0, duration: 0, loop: true, action: null, reverse: false };
    this.entries = [];
    /** Each half's idle timer (`stepIdle`), on `rig.random` where the rig
     *  gives one (a test's), else `Math.random`. */
    const random = rig.random ?? Math.random;
    this.idle = { lower: new IdleClock(random), upper: new IdleClock(random) };
  }

  info(name) {
    return this.rig.info?.(name) ?? VANILLA_STATES[name] ?? null;
  }

  morphOf(name) {
    return stateMorph(this.info(name));
  }

  /** The base clip a half plays for the current family. */
  baseClip(h) {
    return FAMILY_HALVES[this.family]?.[h.half] ?? FAMILY_HALVES.stand[h.half];
  }

  /** Walk a state name through clipless states and base markers to what the
   *  half can actually play: `{ name }`, or `{ base: true }`. */
  resolve(name) {
    for (let guard = 0; guard < 8; guard++) {
      if (!name || BASE_STATES.has(name)) return { base: true };
      if (this.rig.has(name)) return { name };
      const next = this.info(name)?.then;
      if (!next || next === name) return { base: true };
      name = next;
    }
    return { base: true };
  }

  enterBase(h, force = false) {
    const name = this.baseClip(h);
    // A gait turned round is a state of its own (`Lb_RunForward` ->
    // `Lb_RunBackward`), entered with its own morph like any other.
    if (!force && h.base && h.name === name && h.reverse === this.reverse) return;
    h.name = name;
    h.base = true;
    h.time = 0;
    h.loop = true;
    h.action = null;
    h.reverse = this.reverse;
    this.entries.push({ half: h.half, name, morph: this.morphOf(name), reverse: this.reverse });
  }

  /** Put a half in `name` (through its clipless hand-overs), `at` seconds
   *  into it: 0, its first frame, unless a replay enters it late. */
  enter(h, name, action = null, at = 0) {
    const r = this.resolve(name);
    if (r.base) { this.enterBase(h, true); return; }
    const info = this.info(r.name);
    h.name = r.name;
    h.base = false;
    h.time = r.name === name && at > 0 ? at : 0;
    h.loop = !!info?.loop;
    h.duration = this.rig.duration?.(r.name) ?? 0;
    // A recorded state a one-shot hands to (`Lb_RunJumpBackward` ->
    // `Lb_RunBackward`) is the recording's to let go of, like one it named.
    h.action = action ?? (RECORDED_STATES.has(r.name) ? 'recorded' : actionOf(r.name));
    h.reverse = false;
    this.entries.push({ half: h.half, name: r.name, morph: this.morphOf(r.name),
                        ...(h.time > 0 ? { at: h.time } : {}) });
  }

  /**
   * The pose the legs hold the soldier in: `BFSoldier::getPose` (lnxded
   * `0x0827ddc0`) is the lower machine's current state's `c_AsmIsCrouching`
   * / `c_AsmIsLying` flags, so a transition is the pose its flags say --
   * `Lb_LieToStand` still lies, `Lb_LieToCrouch` already crouches.
   */
  bodyPose() {
    const h = this.lower;
    if (!h.name) return this.stance;
    const pose = this.info(h.name)?.pose;
    if (pose) return pose;
    if (h.base) {
      const family = Object.keys(FAMILY_HALVES).find(f => FAMILY_HALVES[f].lower === h.name);
      return FAMILY_POSE[family] ?? 'stand';
    }
    return 'stand';
  }

  /** The soldier's stance changed between two world ticks. `backward`: he
   *  was moving backward, which turns a dive into the plain lie-down.
   *  `family` is the gait family of the new stance (its still one when not
   *  given), so a torso whose transition has no clip lands on the right loop.
   *
   *  The chain starts from the pose the BODY is in (`bodyPose`), not from the
   *  stance the soldier left: the engine keys it on the lower state's flags.
   *  So a stance that comes straight back -- prone, a tick standing, prone
   *  again, which the bots' behaviour loop does when Change wins a single
   *  tick of a fight -- finds the legs still lying in `Lb_LieToStand` and
   *  settles back into the lie loop by the morph, instead of standing up and
   *  diving again.
   *
   *  `ready` is the held weapon's `isReadyToUse` where the caller knows it
   *  (a page bot's referee: `botWeaponReady`). False keeps the torso as a
   *  reload does: the engine's gate (BODY-2) also answers false while the
   *  fire timer runs, so a K98's or No4's `Ub_Fire` is not cut by a crouch
   *  in the second after the shot and its bolt still plays. Left undefined
   *  (a replay, a remote player) only the reload and the draw keep it.
   *
   *  `recorded`: a replay's change its recording names by the state the
   *  engine entered (`remote-gait.js` `recordedStanceEntry`). That state is
   *  the chain's start whatever pose the body holds: retail gets up straight
   *  out of a jump or a run with no lie-down before it (Cassino qya2pg7ubh
   *  pid 33 at 469.20 s, `Lb_RunJumpBackward` then `Lb_LieToStand`; 105 such
   *  get-ups across the 48 recordings, 61 to a crouch), and keyed on the body's pose the page
   *  stood still there, then dived and got up 0.4 s late. */
  stanceChanged(from, to, { backward = false, family = null, ready, recorded = false, cut = false } = {}) {
    if (this.dead || from === to) return;
    this.stance = to;
    this.family = family ?? STILL_FAMILY[to] ?? 'stand';
    // The swim states hold both machines; a stance the tick changed under
    // them starts no chain (the body is posed standing in the water). A
    // blast's or a parachute's state holds the legs the same way.
    if (this.swim || this.held) return;
    // `cut`: the recording left an unfinished lie-down for a gait of `to`
    // (`recordedDiveLeft`): no chain, the legs and torso go to its base.
    const pose = cut ? to : recorded ? from : this.bodyPose();
    if (pose === to) {
      if (!this.lower.base) this.enterBase(this.lower, true);
      if (this.upper.action === 'move' && !this.upper.base) this.enterBase(this.upper, true);
      return;
    }
    const entry = STANCE_ENTRY[stanceEntryKey(pose, to, backward)];
    if (!entry) return;
    this.enter(this.lower, entry.lower, 'move');
    // `isReadyToUse`: a reload in progress keeps the torso, and so does a
    // draw (the item is not ready until it is up). 8t224pppqe pid 1 at
    // 58.72-59.15: `Ub_CrouchRaiseWeaponMp40` holds the upper machine while
    // the legs go `Lb_CrouchToStand`, `Lb_RunForward`, `Lb_RunBackward`.
    const drawing = (this.upper.action === 'recorded' || this.upper.action === 'draw')
      && /RaiseWeapon$/.test(this.upper.name ?? '');
    if (ready === false) return;
    // A machine that ran in first person (`firstPerson`, a client
    // recording's own soldier) has no torso transitions: his torso goes
    // straight to the new pose, and an action in it carries on. Across the
    // 48 recordings, others' torsos are in the matching transition on 65,000
    // of the 110,000 rows their legs are in one; the recording player's on
    // 20 of 11,000 (Cassino qya2pg7ubh pid 35 dives to heal at 453.87 s:
    // `Lb_RunStandToLie` under `Ub_LieMedPack`, then `Ub_LieFireMedPack`).
    if (this.firstPerson) {
      if (this.upper.action === 'move' && !this.upper.base) this.enterBase(this.upper, true);
      return;
    }
    if (this.upper.action !== 'reload' && !drawing) this.enter(this.upper, entry.upper, 'move');
  }

  /** A round left the weapon this body holds, or (`state`) the recording
   *  puts his torso in its fire state. */
  fire(recorded = null, { state = false } = {}) {
    // `c_AsmHideWeapon`: a swimmer has no item to fire (`swim.js`
    // `itemsLocked`), so no torso fire either; nor has a man a blast threw,
    // or one falling or pulling his ripcord. A torso the held state sets
    // (`Ub_ParachuteOpen`, `Ub_ExplosionForward`) is not the aim's to fire.
    if (this.dead || this.swim || this.heldStowed || this.heldUpper) return;
    const u = this.upper;
    // The transition states take no `c_PIFire`; the round flies, the torso
    // finishes lying down. Nor does a hit's flinch: Kharkov 272wb7fjbj
    // soldier 739 put eight Sg44 rounds out 62.62-63.66 s with his torso in
    // `Ub_HitChestStand` throughout, and only then went back to the fire.
    // A fire state the recording names is the engine's own verdict, though,
    // and takes the torso from the flinch: Liberation of Caen c8z2nt8m7u
    // soldier 3844 swings his knife (`Ub_FireKnifeAllies2`) at 867.48 s,
    // 0.2 s into `Ub_HitChestStand`.
    // And from a stance transition: 954 of the 48 recordings' 95,729 fire
    // states start straight out of one (Kharkov 272wb7fjbj soldier 870,
    // `Ub_CrouchToLieSg44` to `Ub_LieFireSg44` at 91.22 s); refused, the
    // fire waited for a round, and one with none was never drawn.
    if (u.action === 'move' && !u.base && !state) return;
    if (u.action === 'hit' && !u.base && !state) return;
    // A fire state the recording names says its own pose. The flags lag it
    // through a get-up (`Lb_LieToStand` is lying until its chain hands on):
    // Bocage rn299rgm7c pid 0 heals under `Ub_FireMedPack` from 231.06 s as
    // he gets up, and was drawn healing lying down to 231.5 s.
    const name = firePose(state ? recorded : null, this.stance) === 'prone' ? 'Ub_LieFire' : 'Ub_Fire';
    if (!this.rig.has(name)) return;
    // An automatic already firing keeps its loop running.
    if (u.name === name && u.loop && !u.base) return;
    this.enter(u, this.rig.swing?.(name, recorded) ?? name, 'fire');
  }

  /**
   * A fire already plays in the pose of the recorded fire state `recorded`
   * (`firePose`, not the flags': they lag a get-up), so the replay's ask for
   * that state runs it on (`botFireHeld`). One left from the pose he has just
   * left gives way: the recording player's torso keeps its action through a
   * stance change (`firstPerson`), and the recording then names the new
   * pose's fire (Bocage rn299rgm7c pid 0 heals lying, gets up at 231.06 s
   * under `Ub_FireMedPack`, and was drawn healing lying down to 232.8 s).
   * So does one older than the state the recording went to between
   * (`left`, how long ago it entered the non-fire state before `recorded`):
   * that fire is over in the engine, and this is the next. Omaha ku8gdc58b6
   * pid 11 threw a grenade at 120.95 s, strafed from 121.25 s and went back
   * into `Ub_FireGrenadeAllies` at 121.87 s for 1.35 s with no round; the
   * page's first throw ran to 122.40 s, the second was taken for it, and he
   * was drawn running to 123.25 s. Across the 48 recordings 19,061 of 92,393
   * fresh fire states follow a non-fire state entered after the last fire
   * began, most of them a pack's, a grenade's or a mine's next use.
   */
  firePlays(recorded = null, left = null) {
    const u = this.upper;
    if (u.action !== 'fire' || /^Ub_Lie/.test(u.name ?? '') !== (firePose(recorded, this.stance) === 'prone')) return false;
    return !(left !== null && u.time > left + FIRE_SAME_SHOT);
  }

  /**
   * The weapon's alternate fire went off: a bayonet's thrust, a knife's stab.
   * `Ub_AltFire` or `Ub_LieAltFire`, a one-shot that cuts in and hands back
   * to the pose, from the grip's bundle (`extract_pose.py` `ALT_ACTIONS`). A
   * grip with none (every vanilla and FH weapon) plays nothing. True when
   * the torso took it.
   */
  altFire(recorded = null) {
    if (this.dead || this.swim || this.heldStowed || this.heldUpper) return false;
    const u = this.upper;
    if (u.action === 'move' && !u.base) return false;
    const name = this.stance === 'prone' ? 'Ub_LieAltFire' : 'Ub_AltFire';
    if (!this.rig.has(name)) return false;
    this.enter(u, this.rig.swing?.(name, recorded) ?? name, 'fire');
    return true;
  }

  /**
   * He was hurt and lives: the torso's hit state, `name` one of
   * `Ub_Hit{Chest,Back}{Stand,Crouch}` or `Ub_HitLie` (`gaits/hit.gait.glb`,
   * `extract_pose.py` `HIT_STATES`), a one-shot that cuts in and returns to
   * the pose. `BFSoldier::handleDamage` (lnxded `0x08270980`) sets it on the
   * upper machine alone, so the legs carry on; not while the legs are in a
   * blast's flight (`Lb_ExplosionForward` / `Backward`, template `+0x1ec` /
   * `+0x1f0`), and not while the weapon is not ready (`isAnimationReadyToUse`:
   * a reload keeps the torso, as a stance change's does). A replay hands in
   * the state its recording names, with `recorded`: the engine took the blow
   * on the torso, so its reload was over, and a reload the page still plays
   * (its clip outlasting the recorded one) gives way. On 8t224pppqe six
   * recorded flinches fell in such a tail (audit_replay_states.mjs). The
   * water is no gate: `handleDamage` sets the torso of a swimmer too, over
   * legs that keep treading water, and the one-shot hands to the aim, not
   * back to the swim's torso (x4qfucew66, Midway: soldier 22021 `Lb_Floating`
   * under `Ub_HitChestStand` 1298.12 s, then `Ub_StandAimBar1918`; soldier
   * 22125 `Lb_SwimForward` under `Ub_HitBackStand` 1305.83 s, then the aim
   * and `Ub_RunForwardBar1918`), the weapon still put away
   * (`c_AsmHideWeapon` is the lower state's). True when the torso took it.
   */
  hit(name, { recorded = false, at = null } = {}) {
    if (this.dead || this.heldUpper || !name || !this.rig.has(name)) return false;
    if (this.held && /^Lb_Explosion(Forward|Backward)$/.test(this.held)) return false;
    if (this.upper.action === 'reload' && !recorded) return false;
    // Already in it: a new body that resumed the recording's flinch
    // (`resumeRecorded`) is not sent back to its start by the replay's ask.
    // One left from an earlier blow is (`at`, how far into the recorded
    // flinch he is): 318 of the 48 recordings' 23,021 flinches come again
    // under a second after the last. Caen ewz7yresu5 pid 20's second
    // `Ub_HitChestStand` at 756.70 s, 0.1 s after the first ended, was taken
    // for the first, still playing on the page, and was never drawn.
    if (recorded && this.upper.action === 'hit' && this.upper.name === name && !this.upper.base
        && !(at !== null && this.upper.time > at + HIT_SAME_BLOW)) return true;
    this.enter(this.upper, name, 'hit');
    return true;
  }

  /**
   * The weapon began a reload. A replayed man's recording names the state
   * (`recorded`, `remote-gait.js` `recordedAction`: `Ub_LieReload` or
   * `Ub_StandReload`) and how far into it he is (`at`): after a seek into the
   * middle of one, the body's stance is the one it had before the seek until
   * its next step, and the change went in standing, from its start.
   * Battleaxe 7bfqhefjjq's recorder is in `Ub_LieReloadPanzershreck` from
   * 1559.29 s to 1564.88 s; from a seek to 1560 s he is 0.7 s into it, prone.
   */
  reload(recorded = null, at = 0) {
    if (this.dead || this.swim || this.heldStowed || this.heldUpper) return;
    const own = recorded && actionOf(recorded) === 'reload' && this.rig.has(recorded) ? recorded : null;
    const name = own ?? (this.stance === 'prone' ? 'Ub_LieReload' : 'Ub_StandReload');
    if (!this.rig.has(name) || this.isPast(name, at)) return;
    this.enter(this.upper, name, 'reload', own ? Math.max(0, at) : 0);
  }

  /**
   * A replayed man's recorded reload state held past the reload drawn: the
   * engine started it again as it ended. `FireArms::Reload` (lnxded
   * 0x08289d80) sets the reload timer afresh with no test for one already
   * running, the torso enters the state by name each time, and the
   * recording, which writes a row when something changes, shows one run.
   * 185 of the 48 recordings' 3,297 `Ub_StandReloadBazooka` runs last twice
   * the median (2.82 s), against 14 between 1.25 and 1.75 times; Aberdeen
   * 9qua8a26aj pid 4 holds `Ub_StandReloadNo4` from 160.70 to 164.34 s, twice
   * its 1.88 s. `into` is how long the run has lasted, `left` how long it
   * has to go. Once the torso is free, it enters the cycle the run is in, as
   * far in as it is, while the run holds at least `RELOAD_AGAIN_SHARE` of
   * that cycle. The seconds in, or null.
   */
  reloadAgain(recorded = null, into = 0, left = 0) {
    if (this.dead || this.swim || this.heldStowed || this.heldUpper || this.upper.action) return null;
    const name = recorded && actionOf(recorded) === 'reload' && this.rig.has(recorded) ? recorded : null;
    const duration = name ? this.rig.duration?.(name) ?? 0 : 0;
    if (!(duration > 0) || !(into >= duration) || !(left > 0)) return null;
    const at = into - Math.floor(into / duration) * duration;
    if (at + left < duration * RELOAD_AGAIN_SHARE) return null;
    this.enter(this.upper, name, 'reload', at);
    return at;
  }

  /**
   * Back in the client's scope after it lost him: the recorder's `d`, then an
   * `o` of the same object. The retail client deleted his ghost and builds a
   * new soldier when he returns, whose machines start in the states the
   * server sends, so nothing he was playing out carries across the gap. The
   * body here is kept, frozen where he left: each half drops the one-shot it
   * was in (a held or swim pose is its own follower's), the states the
   * recording holds are entered afresh (`followRecorded`), and the next step
   * resumes the torso action the recording is in (`resumeRecorded`). Across
   * the 48 recordings 729 men left mid-action and came back in another
   * state; Aberdeen 2gn4qyjpxy pid 30 left mid-`Ub_StandReloadBazooka` at
   * 2090.37 s, came back strafing at 2094.16 s, and was drawn finishing the
   * reload to 2095.2 s.
   */
  rejoin() {
    if (this.dead) return;
    for (const h of [this.lower, this.upper]) {
      if (h.base || h.action === 'held' || h.action === 'swim') continue;
      this.enterBase(h, true);
    }
    this.recorded = { lower: null, upper: null };
    this.resumePending = true;
  }

  /**
   * The item in the hands changed: the draw, `Ub_StandRaiseWeapon`,
   * `Ub_CrouchRaiseWeapon` or `Ub_LieRaiseWeapon` by the pose the legs hold
   * (the engine sets `Ub_<Pose>RaiseWeapon<W>` by name; each cuts in,
   * `setMorphFactor 10000`, and hands to `_POSE_`). A replay's recording
   * names the state itself (`followRecorded`); this is a live body's, called
   * on the new item's body once it has taken over (`rig.adopt`). Nothing
   * while the weapon is stowed (the water, a blast, the free fall). True
   * when the torso took it.
   */
  draw() {
    if (this.dead || this.swim || this.heldStowed || this.heldUpper) return false;
    const pose = this.bodyPose();
    const name = pose === 'prone' ? 'Ub_LieRaiseWeapon'
      : pose === 'crouch' ? 'Ub_CrouchRaiseWeapon' : 'Ub_StandRaiseWeapon';
    if (!this.rig.has(name)) return false;
    this.enter(this.upper, name, 'draw');
    return true;
  }

  /**
   * The idle timers of a live body (ANIM-6), after the frame's entries: the
   * legs' runs while they stand in `Lb_Stand` and at 0 enters its one idle,
   * `Lb_StandRelax`, a loop they stay in until the gait, a turn, a jump or
   * a stance change takes them out (its clauses are `Lb_Stand`'s own); the
   * torso's runs while it holds the standing or crouched aim and at 0
   * draws one of the state's `addIdle` fidgets (`info.idles`, three), a
   * one-shot that hands back to the aim. A fidget this body has no
   * third-person clip for (all but the Thompson's and the Sg44's first, in
   * vanilla) shows nothing, and the timer starts again as it does when the
   * engine's clipless state hands straight back. A replay does not run
   * this: its recording names `Lb_StandRelax` itself.
   */
  stepIdle(dt) {
    const blocked = this.dead || this.swim || this.held;
    const lo = this.lower;
    // The relaxed stand leaves with the standing gait.
    if (lo.action === 'idle' && !lo.base && this.family !== 'stand') this.enterBase(lo, true);
    const loKey = !blocked && lo.base && !lo.reverse && lo.name === FAMILY_HALVES.stand.lower ? lo.name : null;
    const loIdles = loKey ? this.info(loKey)?.idles ?? [] : [];
    const i = this.idle.lower.step(loKey, dt, loIdles.length);
    if (i >= 0) {
      if (this.rig.has(loIdles[i])) this.enter(lo, loIdles[i], 'idle');
      else this.idle.lower.rearm();
    }
    const up = this.upper;
    const upKey = !blocked && !this.heldUpper && !this.trigger && up.base
      && (up.name === FAMILY_HALVES.stand.upper || up.name === FAMILY_HALVES.crouch.upper) ? up.name : null;
    const upIdles = upKey ? this.info(upKey)?.idles ?? [] : [];
    const j = this.idle.upper.step(upKey, dt, upIdles.length);
    if (j >= 0) {
      if (this.rig.has(upIdles[j])) this.enter(up, upIdles[j], 'idle');
      else this.idle.upper.rearm();
    }
  }

  /** The killing blow: both halves to the death `soldier-death.js` chose. */
  die(lowerName, upperName) {
    this.dead = true;
    this.swim = null;
    this.held = null;
    this.heldUpper = null;
    this.heldStowed = false;
    for (const [h, name] of [[this.lower, lowerName], [this.upper, upperName]]) {
      if (!name || !this.rig.has(name)) continue;
      const info = this.info(name);
      h.name = name;
      h.base = false;
      h.time = 0;
      h.loop = false;
      h.duration = Infinity;            // a corpse holds its last frame
      h.action = 'die';
      this.entries.push({ half: h.half, name,
                          morph: Number.isFinite(info?.morph) ? info.morph : DIE_MORPH });
    }
  }

  /**
   * The swim states, set on both machines by name.
   *
   * `BFSoldier::updateSwimming` (lnxded `0x08282190`) enters `Lb_StartSwim` /
   * `Ub_StartSwim` with `setAnimationState` (`0x082823f7`, `0x08282426`) and
   * leaves by `Lb_EndSwim` / `Ub_EndSwim`; between the two the states' own
   * `addTransitionOne c_PIThrottle 0.5 1` / `-1 -0.5` and `returnToState
   * Lb_Floating` pick the stroke or the tread. `swim.js` `SwimState` runs that
   * whole machine -- the throttle bands and the two one-shot timers -- per
   * tick, and its `clips()` pair is what arrives here: this follows it rather
   * than running a second copy of the timers, and each state is entered with
   * its own morph (4.0; `Ub_EndSwim` 1.0) from the bones as they stand.
   *
   * `pair` is `{ lower, upper }` or null. Null after a swim drops both halves
   * back to the base, which is `Lb_EndSwim`'s `addTransitionWhenDone Lb_Stand`.
   * A tree with no `swim.gait.glb` binds none of the names: the halves stay on
   * whatever the gait asks for.
   */
  followSwim(pair) {
    const lower = pair?.lower ?? null;
    if (lower === this.swim) return;
    const was = this.swim;
    this.swim = lower && this.rig.has(lower) ? lower : null;
    if (this.swim) {
      for (const [h, name] of [[this.lower, pair.lower], [this.upper, pair.upper]]) {
        // A flinch already on the torso plays out over the treading legs
        // (`hit`): Baytown 4jxespez6a soldier 3910 is first seen at 824.75 s
        // in `Lb_SwimForward` under `Ub_HitChestStand`, the aim a second
        // later, and the swim's torso had taken the flinch off him.
        if (h === this.upper && h.action === 'hit' && !h.base) continue;
        if (!this.rig.has(name)) { this.enterBase(h, true); continue; }
        const info = this.info(name);
        h.name = name;
        h.base = false;
        h.time = 0;
        h.loop = !!info?.loop;
        h.duration = Infinity;          // `swim.js` ends the one-shots, not this
        h.action = 'swim';
        this.entries.push({ half: h.half, name, morph: this.morphOf(name) });
      }
      return;
    }
    if (was) {
      this.enterBase(this.lower, true);
      this.enterBase(this.upper, true);
    }
  }

  /**
   * A whole-body state beside the swim, set by name: a blast's (the flight,
   * the bounce, the landing, the get-up; `knockback.js`) or the parachute's
   * (the fall, the opening, the glide, the landing).
   *
   * The engine sets each on both machines (`BFSoldier::handleUpdate` and
   * `handleCollision` for a blast, `handlePlayerInput` and
   * `setIsParachuting` for a chute), but the torso does not always keep it:
   * a thrown man's recorded torso holds a hit or his aim while his legs fly
   * (replay_20260927-140921), and the glide has no torso state at all
   * (`Ub_ParachuteOpen`'s `addTransitionWhenDone Ub_StandAim`). So the legs
   * hold `pair.lower`, and the torso holds `pair.upper` only where this body
   * has a clip of that state; otherwise it runs its own aim, fire and reload.
   * `pair.stowed` is the lower state's `c_AsmHideWeapon`: no fire and no
   * reload while it is up.
   *
   * Whoever hands the pair in runs the states' timers (a replay's recording,
   * `parachute.js`'s `Parachute`), as `swim.js` does for the swim, so a
   * one-shot here holds its last frame until the next pair arrives. Null
   * drops the legs back to the base, `Lb_Stand`, where every one of these
   * ends, and the torso with them if it was held. A tree without the bundle
   * binds none of the names, and the halves stay on the gait.
   */
  followHeld(pair) {
    const lower = pair?.lower && this.rig.has(pair.lower) ? pair.lower : null;
    const upper = lower && pair.upper && this.rig.has(pair.upper) ? pair.upper : null;
    this.heldStowed = Boolean(lower && pair.stowed);
    const was = this.held;
    const wasUpper = this.heldUpper;
    if (lower === was && upper === wasUpper) return;
    this.held = lower;
    this.heldUpper = upper;
    if (lower && lower !== was) this.enterHeld(this.lower, lower);
    if (upper && upper !== wasUpper) this.enterHeld(this.upper, upper);
    if (!lower && was) this.enterBase(this.lower, true);
    if (!upper && wasUpper) this.enterBase(this.upper, true);
  }

  /**
   * The states a replay's recording names, `{ lower, upper }` by the names
   * the bundles file them under (`remote-gait.js` `recordedClip`), or null
   * for a half whose recorded state is none of `RECORDED_STATES`.
   *
   * The engine enters each by name: `Lb_RunJump` / `Ub_RunJump<W>` on the
   * jump, `Lb_RunBackward` when the forward input goes negative at a run,
   * `Ub_StandRaiseWeapon<W>` when the item in the hands changes (a cut,
   * `setMorphFactor 10000`, then `_POSE_`). The recording writes the state
   * on the tick it was entered, so a half enters it there, from its first
   * frame and with its own morph, and plays it as the engine does: a
   * one-shot runs out and follows its `then`, a loop holds. When the
   * recording leaves it, a half still in it goes back to its base, unless
   * something else (a fire, a stance chain) has taken the half meanwhile.
   * The swim and the held states outrank it: under them a recorded state
   * is noted and not entered.
   *
   * `recorded.at` is, per half, how long the recording has been in that
   * state. A body that was drawn when the recording entered it takes it on
   * that frame, a few milliseconds in. One that arrives later -- the new
   * item's body, loaded after the draw began (8t224pppqe 27.00, a cold
   * cache) -- goes in where the recording stands, and a one-shot the
   * recording is already past is not started at all: the half stays on its
   * base, as the engine's would have left it.
   */
  followRecorded(recorded) {
    for (const half of ['lower', 'upper']) {
      const want = recorded?.[half] ?? null;
      if (want === this.recorded[half]) continue;
      this.recorded[half] = want;
      const h = this[half];
      const heldHalf = this.swim || (half === 'lower' ? this.held : this.heldUpper);
      if (heldHalf) continue;
      const at = Math.max(0, recorded?.at?.[half] ?? 0);
      if (want && this.rig.has(want) && !this.isPast(want, at)) {
        this.enter(h, want, 'recorded', at);
      } else if (h.action === 'recorded' && !h.base) {
        this.enterBase(h, true);
      }
    }
  }

  /** Whether a one-shot `name` is over `at` seconds in. */
  isPast(name, at) {
    if (!(at > 0) || this.info(name)?.loop) return false;
    const duration = this.rig.duration?.(name) ?? 0;
    return duration > 0 && at >= duration - 1e-9;
  }

  /**
   * After `rig.adopt`, on the new body's first step: the torso action the
   * recording is still in (`remote-gait.js` `recordedAction`: a fire, a stab,
   * a reload, a hit flinch), `{ name, at }`, entered `at` seconds in where the
   * old body could not carry it over -- it was drawn holding the item before,
   * and the round or the stab that started it fell before this body loaded,
   * so no event will start it again. A torso already in an action (carried
   * by `adopt`, or the recorded draw) keeps it, and a one-shot the recording
   * is past is not started. The old item's fire or reload is not kept when
   * the recording names another action: the item changed under it, and the
   * one it names is the new item's. Across the 48 recordings a fire state
   * hands to a reload on the row the item changes 18 times (Aberdeen
   * 2gn4qyjpxy pid 0 throws his last grenade and changes to the
   * Panzerschreck at 2630.08 s straight into `Ub_StandReloadPanzershreck`;
   * the carried throw kept the torso, and no reload was drawn).
   */
  resumeRecorded(action) {
    if (!action?.name || this.dead || this.swim || this.heldUpper) return false;
    const u = this.upper;
    const itemAction = u.action === 'fire' || u.action === 'reload';
    if (!u.base && u.name && (u.name === action.name || !itemAction)) return false;
    if (!this.rig.has(action.name) || this.isPast(action.name, action.at)) return false;
    const kind = /^Ub_Hit/.test(action.name) ? 'hit' : actionOf(action.name);
    this.enter(u, action.name, kind, Math.max(0, action.at ?? 0));
    return true;
  }

  /** Put a half on a held state, from its first frame and with its morph. */
  enterHeld(h, name) {
    const info = this.info(name);
    h.name = name;
    h.base = false;
    h.time = 0;
    h.loop = !!info?.loop;
    h.duration = Infinity;              // the pair's owner ends the one-shots
    h.action = 'held';
    this.entries.push({ half: h.half, name, morph: this.morphOf(name) });
  }

  /**
   * One frame: take the stance, gait family, trigger and swim pair the page
   * simulated, run each half's one-shots out and follow their `then`, and
   * return the states entered (`{ half, name, morph }`) since the last call.
   * `held` is `followHeld`'s pair, which outranks the swim the way the page's
   * own body has it (`soldier-body.js` `bodyFamily`: a canopy over water is
   * the parachute's landing). `idle` runs the idle timers (`stepIdle`), for
   * a live body.
   */
  update({ stance = this.stance, family = this.family, trigger = false, swim = null,
           held = null, reverse = false, recorded = null, idle = false } = {}, dt = 0) {
    this.stance = stance;
    this.family = family;
    this.reverse = !!reverse;
    this.trigger = !!trigger;
    if (!this.dead) {
      // Out of one before into the other, so the base an exit enters never
      // lands after the other's entry.
      if (held?.lower && this.rig.has(held.lower)) {
        this.followSwim(null);
        this.followHeld(held);
      } else {
        this.followHeld(null);
        this.followSwim(swim);
      }
      this.followRecorded(recorded);
      // A body that has just taken over from another (`rig.adopt`) picks up
      // the torso action the recording is in, once.
      if (this.resumePending) this.resumeRecorded(recorded?.action);
    }
    this.resumePending = false;
    for (const h of [this.lower, this.upper]) {
      if (h.action === 'swim' && this.swim) { h.time += dt; continue; }
      if (h.action === 'held' && (h === this.lower ? this.held : this.heldUpper)) {
        h.time += dt;
        continue;
      }
      if (h.name === null) { this.enterBase(h, true); continue; }
      if (this.dead) continue;
      if (h.base) { this.enterBase(h); continue; }
      h.time += dt;
      if (h.loop) {
        // An automatic's fire: `returnToState _POSE_` once the trigger lets go.
        if (h.action === 'fire' && !this.trigger) this.enter(h, this.info(h.name)?.then ?? '_POSE_');
        continue;
      }
      // A pass ends on the frame its phase passes 1 (`AnimationState::update`);
      // the epsilon keeps six sixtieths from summing to just under a tenth.
      if (h.time >= h.duration - 1e-9) this.enter(h, this.info(h.name)?.then ?? '_POSE_');
    }
    if (idle) this.stepIdle(dt);
    const out = this.entries;
    this.entries = [];
    return out;
  }
}

/** What an upper state is, for the rules that ask: a reload (the bolt after a
 *  rifle's shot counts, `Ub_StandReload` in vanilla and `Ub_StandBoltOperate`
 *  in FH) keeps the torso through a stance change. */
export function actionOf(name) {
  if (/(Reload|BoltOperate)$/.test(name)) return 'reload';
  if (/Fire(End)?$/.test(name)) return 'fire';
  return 'move';
}

/**
 * The engine's morph for one half, as numbers: `update` it once a frame after
 * the mixer has posed the half's bones from the new state's clip, and each
 * bone becomes `slerp(where it was, the clip, w)`, `w` starting at 0 on the
 * frame the state is entered and gaining `dt x morph` a frame after. A frame
 * with no time in it draws where it was.
 *
 * `bones` are `{ quaternion: {x,y,z,w}, position: {x,y,z} }` (three.js
 * `Object3D`s in the page, plain objects under node). Quaternions are
 * slerped the short way round, positions lerped.
 */
export class MorphBlend {
  constructor(bones) {
    this.bones = bones;
    // The pose drawn: where the morph stands.
    this.q = new Float64Array(bones.length * 4);
    this.p = new Float64Array(bones.length * 3);
    // The mixer's pose: where it is going.
    this.tq = new Float64Array(bones.length * 4);
    this.tp = new Float64Array(bones.length * 3);
    this.w = 1;
    this.rate = 0;
    this.fresh = false;
    // The bones hold the morph's pose rather than the mixer's.
    this.held = false;
  }

  /**
   * Before the mixer: the mixer's own pose back on the bones. three's
   * `PropertyMixer.apply` writes a bone only when its value changed since it
   * last wrote it, so a bone the clip holds still -- a run's clavicles and
   * left hand -- is written once as the state starts and never again. The
   * morph then took its own last frame for the clip and stopped: a replayed
   * rifleman ran on with his clavicles and left hand in the shot's pose, the
   * hand 27 cm off his Garand (2026-09-27). With the mixer's pose restored,
   * a bone the mixer leaves alone still holds what the mixer says.
   */
  restore() {
    if (!this.held) return;
    const { tq, tp } = this;
    this.bones.forEach((b, i) => {
      const o = i * 4;
      const j = i * 3;
      setQuaternion(b.quaternion, tq[o], tq[o + 1], tq[o + 2], tq[o + 3]);
      b.position.x = tp[j]; b.position.y = tp[j + 1]; b.position.z = tp[j + 2];
    });
  }

  /** A state was entered: keep the active morph's source or capture the
   *  bones. A death passes `sourceCaptured` after saving the drawn pose
   *  before the mixer and procedural overlays were restored. */
  enter(morph, sourceCaptured = false) {
    if (!(morph < MORPH_CUT)) { this.w = 1; this.fresh = false; this.held = false; return; }
    if (!sourceCaptured && !this.held) this.capture();
    this.w = 0;
    this.rate = morph;
    this.fresh = true;
  }

  capture() {
    const { q, p } = this;
    this.bones.forEach((b, i) => {
      q[i * 4] = b.quaternion.x; q[i * 4 + 1] = b.quaternion.y;
      q[i * 4 + 2] = b.quaternion.z; q[i * 4 + 3] = b.quaternion.w;
      p[i * 3] = b.position.x; p[i * 3 + 1] = b.position.y; p[i * 3 + 2] = b.position.z;
    });
  }

  /**
   * After the mixer: carry the bones from the remembered pose toward the
   * clip's by this frame's weight. A frame the clock did not move (dt 0: a
   * replay paused or dragged) draws the remembered pose again, unchanged.
   * Slerped toward the clip by the same weight every frame instead, a paused
   * body kept closing on it, 75 degrees to 45 in ten frames; and left to the
   * mixer, it would snap onto the clip. Either way the mixer's pose is still
   * read, for `restore`.
   */
  update(dt) {
    if (this.w >= 1) return this.w;
    const moving = dt > 0;
    if (this.fresh) this.fresh = false;
    else if (moving) this.w = Math.min(1, this.w + dt * this.rate);
    const w = this.w;
    const { q, p, tq, tp } = this;
    this.bones.forEach((b, i) => {
      const o = i * 4;
      const j = i * 3;
      const bq = b.quaternion;
      const bp = b.position;
      // What the mixer holds the bone at (restored, then maybe rewritten).
      tq[o] = bq.x; tq[o + 1] = bq.y; tq[o + 2] = bq.z; tq[o + 3] = bq.w;
      tp[j] = bp.x; tp[j + 1] = bp.y; tp[j + 2] = bp.z;
      if (!moving) {
        setQuaternion(bq, q[o], q[o + 1], q[o + 2], q[o + 3]);
        bp.x = p[j]; bp.y = p[j + 1]; bp.z = p[j + 2];
        return;
      }
      slerpInto(bq, q[o], q[o + 1], q[o + 2], q[o + 3], w);
      bp.x = p[j] + (bp.x - p[j]) * w;
      bp.y = p[j + 1] + (bp.y - p[j + 1]) * w;
      bp.z = p[j + 2] + (bp.z - p[j + 2]) * w;
    });
    // The result is where the bones stand now: the next frame starts here.
    this.capture();
    this.held = w < 1;
    return w;
  }
}

function setQuaternion(target, x, y, z, w) {
  if (typeof target.set === 'function') target.set(x, y, z, w);
  else { target.x = x; target.y = y; target.z = z; target.w = w; }
}

/** `target = slerp(from, target, t)`, the short way round. */
function slerpInto(target, fx, fy, fz, fw, t) {
  let tx = target.x, ty = target.y, tz = target.z, tw = target.w;
  let cos = fx * tx + fy * ty + fz * tz + fw * tw;
  if (cos < 0) { tx = -tx; ty = -ty; tz = -tz; tw = -tw; cos = -cos; }
  let a, b;
  if (cos > 0.9995) {
    a = 1 - t; b = t;
  } else {
    const theta = Math.acos(Math.min(1, cos));
    const sin = Math.sin(theta);
    a = Math.sin((1 - t) * theta) / sin;
    b = Math.sin(t * theta) / sin;
  }
  let x = fx * a + tx * b, y = fy * a + ty * b, z = fz * a + tz * b, w = fw * a + tw * b;
  const len = Math.hypot(x, y, z, w) || 1;
  x /= len; y /= len; z /= len; w /= len;
  if (typeof target.set === 'function') target.set(x, y, z, w);
  else { target.x = x; target.y = y; target.z = z; target.w = w; }
}
