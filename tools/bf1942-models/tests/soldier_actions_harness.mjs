// Drives `viewer/soldier-actions.js` outside a browser and prints one JSON blob.
// `tests/test_soldier_actions.py` copies the module in under its own name, so
// the file under test is the file the page loads.

import {
  DIE_MORPH, FAMILY_HALVES, MorphBlend, RECORDED_STATES, SoldierActions, STANCE_ENTRY,
  VANILLA_STATES, actionOf, bundleClips, swingClipFor, weaponSwingClips, stanceEntryKey, stateInfo, stateMorph,
} from './soldier-actions.js';

const results = {};

// A rig as the published tree binds it: the fourteen gait halves, the seven
// lower transitions, a Thompson's torso actions, and the deaths. Durations are
// `1 / |speed|` at the weapon's own rate (the Thompson's, from its states).
const THOMPSON = {
  Ub_CrouchToLie: { speed: 1.6, loop: false, morph: 4, then: 'Ub_Lie' },
  Ub_LieToCrouch: { speed: -2, loop: false, morph: 4, then: 'Ub_Crouch' },
  Ub_LieToStand: { speed: -3, loop: false, morph: 4, then: 'Ub_CrouchToStand' },
  Ub_RunStandToLie: { speed: 1.4, loop: false, morph: 4, then: 'Ub_Lie' },
  Ub_Fire: { speed: 2.0, loop: true, morph: 4, then: '_POSE_' },
  Ub_LieFire: { speed: 5.0, loop: true, morph: 4, then: '_POSE_' },
  Ub_StandReload: { speed: 0.47, loop: false, morph: 10000, then: '_POSE_' },
  Ub_LieReload: { speed: 0.53, loop: false, morph: 10000, then: '_POSE_' },
};
const NO4 = {
  ...THOMPSON,
  Ub_Fire: { speed: 1.0, loop: false, morph: 10000, then: 'Ub_StandReload' },
  Ub_LieFire: { speed: 1.0, loop: false, morph: 10000, then: 'Ub_LieReload' },
  Ub_StandReload: { speed: 0.52, loop: false, morph: 10000, then: '_POSE_' },
};

function rig(upper = THOMPSON, { transitions = true } = {}) {
  const bound = new Set();
  for (const f of Object.values(FAMILY_HALVES)) { bound.add(f.lower); bound.add(f.upper); }
  const states = { ...upper };
  if (transitions) {
    for (const name of Object.keys(VANILLA_STATES)) {
      if (name.startsWith('Lb_')) { bound.add(name); states[name] = VANILLA_STATES[name]; }
    }
    for (const name of Object.keys(upper)) bound.add(name);
  }
  for (const d of ['Lb_DieLie', 'Ub_DieLie']) bound.add(d);
  return {
    has: name => bound.has(name),
    info: name => states[name] ?? null,
    duration: name => {
      const s = states[name]?.speed;
      return Number.isFinite(s) && s !== 0 ? 1 / Math.abs(s) : 1;
    },
  };
}

/** Run `seconds` at 60 Hz and log every state entered, with its time. */
function run(actions, seconds, input, log, t0 = 0) {
  const dt = 1 / 60;
  let t = t0;
  for (let i = 0; i < Math.round(seconds * 60); i++) {
    t += dt;
    for (const e of actions.update(input, dt)) {
      log.push({ t: +t.toFixed(3), half: e.half, name: e.name, morph: e.morph });
    }
  }
  return t;
}

function scenario(fn) {
  const log = [];
  fn(log);
  return log;
}

// Standing still, he drops prone: the dive (`Lb_RunStandToLie`, forward input
// not negative), then the lie loop, legs and torso each on their own clock.
results.dive = scenario(log => {
  const a = new SoldierActions(rig());
  let t = run(a, 0.2, { stance: 'stand', family: 'stand' }, log);
  a.stanceChanged('stand', 'prone');
  t = run(a, 1.2, { stance: 'prone', family: 'prone' }, log, t);
});

// Moving backward he lies down the long way: `Lb_StandToLie` into
// `Lb_CrouchToLie`, and the torso's `Ub_StandToLie` has no clip, so it goes
// straight on to `Ub_CrouchToLie`.
results.backward = scenario(log => {
  const a = new SoldierActions(rig());
  let t = run(a, 0.1, { stance: 'stand', family: 'stand' }, log);
  a.stanceChanged('stand', 'prone', { backward: true });
  run(a, 1.2, { stance: 'prone', family: 'prone' }, log, t);
});

// Getting up: `Lb_LieToStand` then `Lb_CrouchToStand`; the torso's
// `Ub_LieToStand` then the clipless `Ub_CrouchToStand`, i.e. the aim.
results.getUp = scenario(log => {
  const a = new SoldierActions(rig());
  let t = run(a, 0.1, { stance: 'prone', family: 'prone' }, log);
  a.stanceChanged('prone', 'stand');
  run(a, 1.0, { stance: 'stand', family: 'stand' }, log, t);
});

// Crouching: the legs' 1/12 s clip, the torso straight into the crouch aim.
results.crouch = scenario(log => {
  const a = new SoldierActions(rig());
  let t = run(a, 0.1, { stance: 'stand', family: 'stand' }, log);
  a.stanceChanged('stand', 'crouch');
  run(a, 0.5, { stance: 'crouch', family: 'crouch' }, log, t);
});

// A reload keeps the torso through a stance change (`isReadyToUse`).
results.reloadThroughDive = scenario(log => {
  const a = new SoldierActions(rig());
  let t = run(a, 0.1, { stance: 'stand', family: 'stand' }, log);
  a.reload();
  t = run(a, 0.5, { stance: 'stand', family: 'stand' }, log, t);
  a.stanceChanged('stand', 'prone');
  run(a, 2.0, { stance: 'prone', family: 'prone' }, log, t);
});

// Prone variants.
results.proneReload = scenario(log => {
  const a = new SoldierActions(rig());
  let t = run(a, 0.1, { stance: 'prone', family: 'prone' }, log);
  a.reload();
  run(a, 2.2, { stance: 'prone', family: 'prone' }, log, t);
});

// An automatic loops its fire while the trigger is held and returns to the
// pose on release; a round during a transition changes nothing.
results.automatic = scenario(log => {
  const a = new SoldierActions(rig());
  let t = run(a, 0.1, { stance: 'stand', family: 'stand' }, log);
  a.fire();
  t = run(a, 0.2, { stance: 'stand', family: 'stand', trigger: true }, log, t);
  a.fire();                                   // a second round: still the loop
  t = run(a, 0.2, { stance: 'stand', family: 'stand', trigger: true }, log, t);
  t = run(a, 0.1, { stance: 'stand', family: 'stand', trigger: false }, log, t);
  a.stanceChanged('stand', 'prone');
  a.fire();                                   // during the dive: ignored
  run(a, 0.2, { stance: 'prone', family: 'prone', trigger: true }, log, t);
});

// A bolt-action rifle: the shot, then the bolt (`Ub_StandReload`), then the pose.
results.bolt = scenario(log => {
  const a = new SoldierActions(rig(NO4));
  let t = run(a, 0.1, { stance: 'stand', family: 'stand' }, log);
  a.fire();
  run(a, 3.2, { stance: 'stand', family: 'stand' }, log, t);
});

// A crouch a third of a second after a No4's shot: the weapon is not ready
// (its fire timer runs, BODY-2), so the torso keeps `Ub_Fire` and its bolt
// while the legs crouch; with the gate open (the shot's own tick) the crouch
// cuts the fire as before.
for (const [key, ready] of [['boltThroughCrouch', false], ['boltCutByCrouch', true]]) {
  results[key] = scenario(log => {
    const a = new SoldierActions(rig(NO4));
    let t = run(a, 0.1, { stance: 'stand', family: 'stand' }, log);
    a.fire();
    t = run(a, 1 / 3, { stance: 'stand', family: 'stand' }, log, t);
    a.stanceChanged('stand', 'crouch', { ready });
    run(a, 3.2, { stance: 'crouch', family: 'crouch' }, log, t);
  });
}

// FH's bolt rifles: `Ub_Fire<W>` `returnToState Ub_StandBoltOperate<W>`, the
// reload clip at 0.52 (1.92 s), then the pose. The grip bundle's own `then`.
const FH_NO4 = {
  ...THOMPSON,
  Ub_Fire: { speed: 1.0, loop: false, morph: 10000, then: 'Ub_StandBoltOperate' },
  Ub_LieFire: { speed: 1.0, loop: false, morph: 10000, then: 'Ub_LieBoltOperate' },
  Ub_StandBoltOperate: { speed: 0.52, loop: false, morph: 10000, then: '_POSE_' },
  Ub_LieBoltOperate: { speed: 0.52, loop: false, morph: 10000, then: '_POSE_' },
};
results.fhBolt = scenario(log => {
  const a = new SoldierActions(rig(FH_NO4));
  let t = run(a, 0.1, { stance: 'stand', family: 'stand' }, log);
  a.fire();
  run(a, 4.0, { stance: 'stand', family: 'stand' }, log, t);
});
results.fhBoltProne = scenario(log => {
  const a = new SoldierActions(rig(FH_NO4));
  let t = run(a, 0.1, { stance: 'prone', family: 'prone' }, log);
  a.fire();
  run(a, 4.0, { stance: 'prone', family: 'prone' }, log, t);
});
// Three rounds at the K98's 1.33 s gate: each shot cuts the bolt before its
// 1.92 s is done, and the last one runs out.
results.fhBoltRounds = scenario(log => {
  const a = new SoldierActions(rig(FH_NO4));
  let t = run(a, 0.1, { stance: 'stand', family: 'stand' }, log);
  for (let i = 0; i < 3; i++) {
    a.fire();
    t = run(a, 1.333, { stance: 'stand', family: 'stand' }, log, t);
  }
  run(a, 3.0, { stance: 'stand', family: 'stand' }, log, t);
});
// The bolt keeps the torso through a dive, as a reload does.
results.fhBoltThroughDive = scenario(log => {
  const a = new SoldierActions(rig(FH_NO4));
  let t = run(a, 0.1, { stance: 'stand', family: 'stand' }, log);
  a.fire();
  t = run(a, 1.5, { stance: 'stand', family: 'stand' }, log, t);
  a.stanceChanged('stand', 'prone');
  run(a, 2.0, { stance: 'prone', family: 'prone' }, log, t);
});
// A weapon whose bundle `then` is overridden (`weaponThen`: the PTRD's fire
// hands to the pose): the rig's `info` is what carries it.
results.fhFireToPose = scenario(log => {
  const base = rig(FH_NO4);
  const a = new SoldierActions({
    ...base,
    info: name => name === 'Ub_Fire' ? { ...FH_NO4.Ub_Fire, then: '_POSE_' } : base.info(name),
  });
  let t = run(a, 0.1, { stance: 'stand', family: 'stand' }, log);
  a.fire();
  run(a, 3.0, { stance: 'stand', family: 'stand' }, log, t);
});
results.actionOf = Object.fromEntries(
  ['Ub_StandReload', 'Ub_LieReload', 'Ub_StandBoltOperate', 'Ub_LieBoltOperate',
   'Ub_Fire', 'Ub_LieFireEnd', 'Ub_RunStandToLie'].map(n => [n, actionOf(n)]));

// A tree published before the transitions: nothing to play, straight to the
// new stance's loop, and nothing throws.
results.oldTree = scenario(log => {
  const a = new SoldierActions(rig(THOMPSON, { transitions: false }));
  let t = run(a, 0.1, { stance: 'stand', family: 'stand' }, log);
  a.stanceChanged('stand', 'prone');
  a.fire();
  a.reload();
  run(a, 0.3, { stance: 'prone', family: 'prone' }, log, t);
});

// A stance that comes straight back: prone, one world tick standing, prone
// again (the bots' Fire -> Change -> Fire tick). The legs are still lying in
// `Lb_LieToStand`, so they settle back into the lie loop -- no dive.
results.flicker = scenario(log => {
  const a = new SoldierActions(rig());
  let t = run(a, 0.1, { stance: 'prone', family: 'prone' }, log);
  a.stanceChanged('prone', 'stand');
  t = run(a, 2 / 60, { stance: 'stand', family: 'stand' }, log, t);
  a.stanceChanged('stand', 'prone');
  run(a, 1.0, { stance: 'prone', family: 'prone' }, log, t);
});

// Crouch then prone a tick later: the legs are crouching (`Lb_StandToCrouch`
// carries `c_AsmIsCrouching`), so the lie-down is the crouch's.
results.crouchThenProne = scenario(log => {
  const a = new SoldierActions(rig());
  let t = run(a, 0.1, { stance: 'stand', family: 'stand' }, log);
  a.stanceChanged('stand', 'crouch');
  t = run(a, 2 / 60, { stance: 'crouch', family: 'crouch' }, log, t);
  a.stanceChanged('crouch', 'prone');
  run(a, 1.0, { stance: 'prone', family: 'prone' }, log, t);
});

// A family change on the base (standing -> running) re-enters the base.
results.gait = scenario(log => {
  const a = new SoldierActions(rig());
  let t = run(a, 0.1, { stance: 'stand', family: 'stand' }, log);
  run(a, 0.1, { stance: 'stand', family: 'run' }, log, t);
});

// A death: both halves, the die morph, and nothing after it.
results.death = scenario(log => {
  const a = new SoldierActions(rig());
  let t = run(a, 0.1, { stance: 'prone', family: 'prone' }, log);
  a.die('Lb_DieLie', 'Ub_DieLie');
  a.stanceChanged('prone', 'stand');
  a.fire();
  run(a, 1.0, { stance: 'stand', family: 'run' }, log, t);
});
results.dieMorph = DIE_MORPH;

results.entryKeys = {
  still: stanceEntryKey('stand', 'prone', false),
  backward: stanceEntryKey('stand', 'prone', true),
  crouchedBackward: stanceEntryKey('crouch', 'prone', true),
};
results.entries = STANCE_ENTRY;

// The morph: nothing moves on the frame a state is entered, then each bone
// slerps from where it stood toward the clip by `w += dt x morph`.
function bone(angle, y) {
  return { quaternion: { x: 0, y: Math.sin(angle / 2), z: 0, w: Math.cos(angle / 2) },
           position: { x: 0, y, z: 0 } };
}
{
  const b = bone(0, 1.0);
  const blend = new MorphBlend([b]);
  blend.enter(2.0);
  const trace = [];
  for (let i = 0; i < 40; i++) {
    // The mixer writes the new clip's pose every frame: 90 degrees, y 0.5.
    const target = bone(Math.PI / 2, 0.5);
    b.quaternion = { ...target.quaternion };
    b.position = { ...target.position };
    const w = blend.update(1 / 60);
    trace.push({ w: +w.toFixed(4), y: +b.position.y.toFixed(4),
                 angle: +(2 * Math.atan2(b.quaternion.y, b.quaternion.w) * 180 / Math.PI).toFixed(2) });
  }
  results.morph = trace;
}
{
  const b = bone(0, 1.0);
  const blend = new MorphBlend([b]);
  blend.enter(10000);
  const target = bone(Math.PI / 2, 0.5);
  b.quaternion = { ...target.quaternion };
  b.position = { ...target.position };
  results.cut = { w: blend.update(1 / 60), y: b.position.y };
}

// three's mixer writes a bone only when its own value changed: a clip that
// holds a bone still writes it once, as the state starts. The morph must
// still carry that bone onto the clip.
{
  const settle = restore => {
    const b = bone(0, 1.0);
    const blend = new MorphBlend([b]);
    const target = bone(Math.PI / 2, 0.5);
    let applied = null;
    const mixer = () => {
      const v = JSON.stringify([target.quaternion, target.position]);
      if (v === applied) return;
      applied = v;
      b.quaternion = { ...target.quaternion };
      b.position = { ...target.position };
    };
    blend.enter(2.0);
    for (let i = 0; i < 40; i++) {
      if (restore) blend.restore();
      mixer();
      blend.update(1 / 60);
    }
    return { angle: +(2 * Math.atan2(b.quaternion.y, b.quaternion.w) * 180 / Math.PI).toFixed(2), y: +b.position.y.toFixed(4) };
  };
  results.stillBone = { restored: settle(true), unrestored: settle(false) };
}

// A frame with no time in it (dt 0: a replay paused mid-morph) draws the pose
// of the frame before, and once the clock moves again the morph goes on from
// where it stood: the paused run's frames after the pause are the unpaused
// run's, frame for frame. The mixer writes a bone only when its value changes,
// as three's does, over a clip holding the bone at 90 degrees and y 0.5.
{
  const run = pauses => {
    const b = bone(0, 1.0);
    const blend = new MorphBlend([b]);
    const target = bone(Math.PI / 2, 0.5);
    let applied = null;
    const mixer = () => {
      const v = JSON.stringify([target.quaternion, target.position]);
      if (v === applied) return;
      applied = v;
      b.quaternion = { ...target.quaternion };
      b.position = { ...target.position };
    };
    const frame = dt => {
      blend.restore();
      mixer();
      blend.update(dt);
      return { w: blend.w, angle: 2 * Math.atan2(b.quaternion.y, b.quaternion.w) * 180 / Math.PI,
               y: b.position.y };
    };
    blend.enter(2.0);
    const frames = [];
    // The frame it is entered on and six more, the pause, then 40 frames on.
    for (let i = 0; i < 7; i++) frames.push(frame(1 / 60));
    const still = [];
    for (let i = 0; i < pauses; i++) still.push(frame(0));
    for (let i = 0; i < 40; i++) frames.push(frame(1 / 60));
    return { frames, still };
  };
  const paused = run(5);
  const unpaused = run(0);
  results.stillFrames = {
    before: paused.frames[6],
    still: paused.still,
    resumed: paused.frames[7],
    sameAsUnpaused: JSON.stringify(paused.frames) === JSON.stringify(unpaused.frames),
  };
}

// What a bundle says of its states, on each clip as `userData`: a gait
// bundle's `extras.states`, a named-state bundle's older shape, and none. And
// the morph a state is entered with: the clip's, the clipless states', the
// vanilla scripts', else the constructor's default.
{
  const clip = name => ({ name });
  const gait = bundleClips({ userData: { states: { 'run.lower': { morph: 2, speed: 1.6 } } },
                             animations: [clip('run.lower'), clip('Lb_Unlisted')] });
  const named = bundleClips({
    userData: { explosion: { Lb_ExplosionForward: {
      speed: 1, loop: true, morphFactor: 50, returnTo: null, flags: ['c_AsmHideWeapon'] } } },
    animations: [clip('Lb_ExplosionForward')],
  });
  const bare = bundleClips({ animations: [clip('walk.lower')] });
  results.bundles = {
    gait: gait.map(c => c.userData), named: named.map(c => c.userData), bare: bare.map(c => c.userData),
  };
  results.stateMorphs = {
    bundle: stateMorph(stateInfo(gait[0], 'run.lower')),
    emptyUserData: stateMorph(stateInfo(bare[0], 'walk.lower')),
    clipless: stateMorph(stateInfo(null, 'Ub_StandToCrouch', { Ub_StandToCrouch: { morph: 3 } })),
    vanilla: stateMorph(stateInfo(null, 'stand.upper')),
    unknown: stateMorph(stateInfo(null, 'Lb_NoSuchState')),
    noMorph: stateMorph(stateInfo({ userData: { speed: 1 } }, 'run.lower')),
  };
}

// A grip's weapons that swing another clip than the first (`Ub_Fire~2`): the
// weapon gets the variant that lists it, under the plain name, and the others
// keep the plain clip. A variant never goes in under its own name.
{
  const swing = (name, weapons, speed) => ({
    name, userData: { weapons, speed }, clone() { return { name: this.name, userData: this.userData, clone: this.clone }; },
  });
  const clips = [swing('run.upper'), swing('Ub_Fire', ['Axe']), swing('Ub_Fire~2', ['scoldID7', 'scold'], 1.0),
                 swing('Ub_Fire~3', ['Nailclub'], 2.0)];
  clips[0].userData = {};
  const view = weapon => weaponSwingClips(clips, weapon, { 'Ub_Fire~3': 1.7 })
    .map(c => ({ name: c.name, weapons: c.userData.weapons ?? null, speed: c.userData.speed ?? null }));
  results.swingVariants = {
    first: view('Axe'), second: view('scoldid7'), third: view('Nailclub'),
    none: view('Colt'), plain: weaponSwingClips([clips[0], clips[1]], 'Colt').map(c => c.name),
    kept: weaponSwingClips(clips, 'Axe')[1] === clips[1],
  };
}

// The alternate fire's thrust: `Ub_AltFire` standing and crouched,
// `Ub_LieAltFire` prone, a one-shot that hands back to the pose; nothing on
// a grip with no such clip.
{
  const BAYONET = {
    ...NO4,
    Ub_AltFire: { speed: 1.0, loop: false, morph: 10000, then: '_POSE_' },
    Ub_LieAltFire: { speed: 1.0, loop: false, morph: 10000, then: '_POSE_' },
  };
  const a = new SoldierActions(rig(BAYONET));
  const log = [];
  run(a, 0.2, { gait: 'idle' }, log);
  const took = a.altFire();
  const during = { name: a.upper.name, action: a.upper.action, base: a.upper.base };
  run(a, 1.2, { gait: 'idle' }, log, 0.2);
  const after = { base: a.upper.base, action: a.upper.action };
  a.stanceChanged('stand', 'prone');
  run(a, 2.0, { gait: 'idle' }, log, 1.4);
  const proneTook = a.altFire();
  const prone = a.upper.name;
  const plain = new SoldierActions(rig(NO4));
  run(plain, 0.2, { gait: 'idle' }, []);
  const plainTook = plain.altFire();
  results.altFire = { took, during, after, proneTook, prone, plainTook,
                      plainName: plain.upper.name,
                      entered: log.filter(e => /AltFire/.test(e.name)).map(e => [e.half, e.name, e.morph]) };
}

// A replayed man runs forward, backs off (a recorded `Lb_RunBackward`, the
// run clip at a negative rate), and runs forward again: each turn is a state
// of its own, entered with the run's morph, and nothing is entered while the
// direction holds.
results.reverse = (() => {
  const a = new SoldierActions(rig());
  const entries = [];
  const step = (reverse, frames) => {
    for (let i = 0; i < frames; i++) {
      for (const e of a.update({ stance: 'stand', family: 'run', reverse }, 1 / 60)) {
        entries.push([e.half, e.name, e.morph, Boolean(e.reverse)]);
      }
    }
  };
  step(false, 10);
  step(true, 10);
  step(false, 10);
  return { entries, lowerReverse: a.lower.reverse };
})();

// A hit he lives through: the torso alone takes `Ub_HitChestStand`
// (`BFSoldier::handleDamage` 0x08270980 sets the upper machine only), a
// one-shot that cuts in and hands back to the pose while the legs keep their
// state; not over a reload, and nothing on a rig without the hit bundle.
{
  const HIT = {
    ...THOMPSON,
    Ub_HitChestStand: { speed: 1.0, loop: false, morph: 3000, then: '_POSE_' },
  };
  const a = new SoldierActions(rig(HIT));
  const log = [];
  run(a, 0.2, { gait: 'idle' }, log);
  const lowerBefore = a.lower.name;
  const took = a.hit('Ub_HitChestStand');
  const during = { name: a.upper.name, action: a.upper.action, lower: a.lower.name };
  run(a, 1.2, { gait: 'idle' }, log, 0.2);
  const after = { base: a.upper.base, name: a.upper.name };
  a.reload();
  const reloadTook = a.hit('Ub_HitChestStand');
  const reloadKept = a.upper.name;
  // A replay's recorded flinch: the engine took the blow, so its reload was
  // over, and the reload the page still plays gives way.
  const recordedTook = a.hit('Ub_HitChestStand', { recorded: true });
  const recordedCut = a.upper.name;
  const bare = new SoldierActions(rig(THOMPSON));
  run(bare, 0.2, { gait: 'idle' }, []);
  // A swimmer shot who lives (x4qfucew66, Midway, 1298.12 s: `Lb_Floating`
  // under `Ub_HitChestStand`, then `Ub_StandAimBar1918`): the torso flinches
  // in the water too and hands to the aim; the legs keep treading water.
  const SWIM = {
    ...HIT,
    Lb_Floating: { speed: 0.4, loop: true, morph: 4.0 },
    Ub_Floating: { speed: 0.4, loop: true, morph: 4.0 },
  };
  const swimmer = new SoldierActions(rig(SWIM));
  const pair = { lower: 'Lb_Floating', upper: 'Ub_Floating' };
  run(swimmer, 0.2, { swim: pair }, []);
  const swimBefore = swimmer.upper.name;
  const swimTook = swimmer.hit('Ub_HitChestStand', { recorded: true });
  const swimDuring = { upper: swimmer.upper.name, lower: swimmer.lower.name };
  run(swimmer, 1.2, { swim: pair }, [], 0.2);
  const swimAfter = { upper: swimmer.upper.name, base: swimmer.upper.base, lower: swimmer.lower.name };
  // A shot during the flinch (Kharkov 272wb7fjbj soldier 739, 62.62-63.66 s:
  // eight Sg44 rounds, the torso in `Ub_HitChestStand` throughout): the hit
  // takes no `c_PIFire`; the round flies and the torso finishes its flinch.
  const shooter = new SoldierActions(rig(HIT));
  run(shooter, 0.2, { gait: 'idle' }, []);
  shooter.hit('Ub_HitChestStand', { recorded: true });
  shooter.fire();
  const fireDuringHit = shooter.upper.name;
  run(shooter, 1.2, { gait: 'idle' }, [], 0.2);
  shooter.fire();
  const fireAfterHit = shooter.upper.name;
  // The recording's own fire state takes the torso from a flinch (c8z2nt8m7u
  // soldier 3844's knife at 867.48 s, 0.2 s into `Ub_HitChestStand`).
  const swinger = new SoldierActions(rig(HIT));
  run(swinger, 0.2, { gait: 'idle' }, []);
  swinger.hit('Ub_HitChestStand', { recorded: true });
  swinger.fire(null, { state: true });
  const fireStateDuringHit = swinger.upper.name;
  // A man who enters the water flinching keeps the flinch over the treading
  // legs (4jxespez6a soldier 3910, 824.75 s), then aims.
  const diver = new SoldierActions(rig(SWIM));
  run(diver, 0.2, { gait: 'idle' }, []);
  diver.hit('Ub_HitChestStand', { recorded: true });
  run(diver, 0.1, { swim: pair }, [], 0.2);
  const swimEntryDuring = { upper: diver.upper.name, lower: diver.lower.name };
  run(diver, 1.2, { swim: pair }, [], 0.3);
  const swimEntryAfter = { upper: diver.upper.name, base: diver.upper.base, lower: diver.lower.name };
  results.hit = { took, lowerBefore, during, after, reloadTook, reloadKept, recordedTook, recordedCut,
                  swimBefore, swimTook, swimDuring, swimAfter, fireDuringHit, fireAfterHit,
                  fireStateDuringHit, swimEntryDuring, swimEntryAfter,
                  bareTook: bare.hit('Ub_HitChestStand'),
                  entered: log.filter(e => /Hit/.test(e.name)).map(e => [e.half, e.name, e.morph]) };
}

// A replayed man's recorded states with clips of their own (8t224pppqe,
// pid 1): he runs, jumps (`Lb_RunJump` / `Ub_RunJumpMp40`), draws his knife in
// the air (`Ub_StandRaiseWeaponKnifeAxis`), lands running, and later backs off
// on `Lb_RunBackward` / `Ub_RunBackwardMp40`, firing once on the way.
results.recorded = (() => {
  const RECORDED_UPPER = {
    ...THOMPSON,
    Ub_RunJump: VANILLA_STATES.Ub_RunJump,
    Ub_StandJump: VANILLA_STATES.Ub_StandJump,
    Ub_RunBackward: VANILLA_STATES.Ub_RunBackward,
    Ub_StandRaiseWeapon: VANILLA_STATES.Ub_StandRaiseWeapon,
  };
  const play = (a, frames, input, entries, clock) => {
    for (let i = 0; i < frames; i++) {
      clock.t += 1 / 60;
      for (const e of a.update({ stance: 'stand', family: 'run', ...input }, 1 / 60)) {
        entries.push([+clock.t.toFixed(3), e.half, e.name, e.morph]);
      }
    }
  };
  const a = new SoldierActions(rig(RECORDED_UPPER));
  const entries = [];
  const clock = { t: 0 };
  play(a, 6, {}, entries, clock);
  play(a, 8, { recorded: { lower: 'Lb_RunJump', upper: 'Ub_RunJump' } }, entries, clock);
  const jumping = { lower: a.lower.name, upper: a.upper.name, action: a.lower.action };
  play(a, 20, { recorded: { lower: 'Lb_RunJump', upper: 'Ub_StandRaiseWeapon' } }, entries, clock);
  const drawing = { upper: a.upper.name };
  // The jump's one-shot runs out (1 / 1.18 s) while the recording still says
  // jump: the half follows its `then` onto the run, and stays there.
  play(a, 40, { recorded: { lower: 'Lb_RunJump', upper: null } }, entries, clock);
  const landed = { lower: a.lower.name, base: a.lower.base };
  play(a, 6, { recorded: { lower: null, upper: null } }, entries, clock);
  play(a, 20, { reverse: true, recorded: { lower: 'Lb_RunBackward', upper: 'Ub_RunBackward' } }, entries, clock);
  const backing = { lower: a.lower.name, upper: a.upper.name, loop: a.lower.loop };
  a.fire();
  play(a, 2, { reverse: true, trigger: true, recorded: { lower: 'Lb_RunBackward', upper: null } }, entries, clock);
  const firing = { upper: a.upper.name, action: a.upper.action };
  play(a, 6, { reverse: false, recorded: { lower: null, upper: null } }, entries, clock);
  const forward = { lower: a.lower.name, base: a.lower.base, reverse: a.lower.reverse };

  // A tree baked before the clips: the recorded names change nothing.
  const old = new SoldierActions(rig(THOMPSON, { transitions: false }));
  const oldEntries = [];
  const oldClock = { t: 0 };
  play(old, 6, { reverse: true, recorded: { lower: 'Lb_RunBackward', upper: 'Ub_RunBackward' } },
       oldEntries, oldClock);
  return { entries, jumping, drawing, landed, backing, firing, forward,
           old: { entries: oldEntries, lower: old.lower.name, upper: old.upper.name },
           states: [...RECORDED_STATES] };
})();

// The draw in each pose, a body that arrives late into a recorded state, and
// a body that takes over in the middle of a stab (8t224pppqe pid 1: the
// crouched draw at 59.03, the knife's draw at 27.00 on a cold cache, the stab
// at 27.33). Each draw is a 1 / 1.6 s one-shot in this rig.
results.lateRecorded = (() => {
  const DRAWS = {
    ...THOMPSON,
    Ub_StandRaiseWeapon: VANILLA_STATES.Ub_StandRaiseWeapon,
    Ub_CrouchRaiseWeapon: VANILLA_STATES.Ub_CrouchRaiseWeapon,
    Ub_LieRaiseWeapon: VANILLA_STATES.Ub_LieRaiseWeapon,
    Ub_HitChestStand: { speed: 1, loop: false, morph: 3000, then: '_POSE_' },
  };
  const step = (a, input) => a.update({ stance: 'stand', family: 'run', ...input }, 1 / 60);
  const out = {};
  for (const name of ['Ub_CrouchRaiseWeapon', 'Ub_LieRaiseWeapon']) {
    const a = new SoldierActions(rig(DRAWS));
    step(a, {});
    const entries = step(a, { recorded: { lower: null, upper: name } });
    out[name] = { upper: a.upper.name, action: a.upper.action, entries };
  }
  // Late: 0.2 s into the 0.625 s draw.
  const late = new SoldierActions(rig(DRAWS));
  step(late, {});
  const lateEntries = step(late, { recorded: { lower: null, upper: 'Ub_StandRaiseWeapon',
                                               at: { upper: 0.2 } } });
  out.late = { upper: late.upper.name, time: +late.upper.time.toFixed(4), entries: lateEntries };
  // Past it: 0.7 s in, the draw is over and is not started.
  const past = new SoldierActions(rig(DRAWS));
  step(past, {});
  const pastEntries = step(past, { recorded: { lower: null, upper: 'Ub_StandRaiseWeapon',
                                               at: { upper: 0.7 } } });
  out.past = { upper: past.upper.name, base: past.upper.base, entries: pastEntries };
  // A swap mid-action: the new body's torso is on its base (the old one's
  // state is not on this grip), the recording is 0.1 s into a fire.
  const swapped = new SoldierActions(rig(DRAWS));
  step(swapped, {});
  swapped.upper.name = null;
  swapped.resumePending = true;
  const swapEntries = step(swapped, { trigger: true, recorded: {
    lower: null, upper: null, action: { name: 'Ub_Fire', at: 0.1 } } });
  out.resumed = { upper: swapped.upper.name, action: swapped.upper.action,
                  time: +swapped.upper.time.toFixed(4), entries: swapEntries,
                  pending: swapped.resumePending };
  // Only once: a later frame does not start it again.
  swapped.enterBase(swapped.upper, true);
  step(swapped, { recorded: { lower: null, upper: null, action: { name: 'Ub_Fire', at: 0.2 } } });
  out.resumedOnce = { upper: swapped.upper.name, base: swapped.upper.base };
  // A flinch carried the same way; one the recording is past is not.
  const hurt = new SoldierActions(rig(DRAWS));
  step(hurt, {});
  hurt.resumePending = true;
  step(hurt, { recorded: { lower: null, upper: null, action: { name: 'Ub_HitChestStand', at: 0.4 } } });
  out.hit = { upper: hurt.upper.name, action: hurt.upper.action };
  const over = new SoldierActions(rig(DRAWS));
  step(over, {});
  over.resumePending = true;
  step(over, { recorded: { lower: null, upper: null, action: { name: 'Ub_HitChestStand', at: 1.5 } } });
  out.hitOver = { upper: over.upper.name, base: over.upper.base };
  // A torso already in the recorded draw keeps it.
  const drawing = new SoldierActions(rig(DRAWS));
  step(drawing, {});
  drawing.resumePending = true;
  step(drawing, { recorded: { lower: null, upper: 'Ub_StandRaiseWeapon',
                              action: { name: 'Ub_Fire', at: 0.05 } } });
  out.keepsDraw = { upper: drawing.upper.name };
  // The old item's fire carried by `adopt` gives way to the action the
  // recording names (2gn4qyjpxy pid 0, the grenade's throw then the
  // Panzerschreck's reload at 2630.08 s); the same action carried is kept.
  const thrown = new SoldierActions(rig(DRAWS));
  step(thrown, {});
  thrown.fire('Ub_FireGrenadeAxis', { state: true });
  step(thrown, { trigger: true });
  const throwing = thrown.upper.action;
  thrown.resumePending = true;
  step(thrown, { trigger: true, recorded: { lower: null, upper: null, action: { name: 'Ub_StandReload', at: 0.02 } } });
  const firing = new SoldierActions(rig(DRAWS));
  step(firing, {});
  firing.fire('Ub_FireGrenadeAxis', { state: true });
  step(firing, { trigger: true });
  const fireTime = firing.upper.time;
  firing.resumePending = true;
  step(firing, { trigger: true, recorded: { lower: null, upper: null, action: { name: 'Ub_Fire', at: 0.01 } } });
  out.swapReload = { throwing, upper: thrown.upper.name, action: thrown.upper.action,
                     keptFire: firing.upper.name, keptOn: firing.upper.time > fireTime };
  // A new body, no `adopt`: built after the recording's reload began (a seek
  // to 1560 s, 7bfqhefjjq's recorder 0.7 s into `Ub_LieReloadPanzershreck`),
  // it goes in on its first step where the recording stands.
  const fresh = new SoldierActions(rig(DRAWS));
  step(fresh, { recorded: { lower: null, upper: null, action: { name: 'Ub_LieReload', at: 0.7 } } });
  out.freshResumes = { upper: fresh.upper.name, action: fresh.upper.action, from: fresh.upper.time >= 0.7 };
  // The replay's ask for the reload names it and how far in he is: prone and
  // 0.7 s in, though the body's stance is still the standing one before the
  // seek; a reload the recording is past is not started.
  const seeked = new SoldierActions(rig(DRAWS));
  step(seeked, {});
  seeked.reload('Ub_LieReload', 0.7);
  out.reloadRecorded = { upper: seeked.upper.name, time: +seeked.upper.time.toFixed(4) };
  const stale = new SoldierActions(rig(DRAWS));
  step(stale, {});
  stale.reload('Ub_StandReload', 5);
  out.reloadPast = { upper: stale.upper.name, base: stale.upper.base };
  const bareReload = new SoldierActions(rig(DRAWS));
  step(bareReload, {});
  bareReload.reload();
  out.reloadPlain = { upper: bareReload.upper.name, time: bareReload.upper.time };
  // Standing up in the middle of the crouched draw (58.77): the legs take the
  // transition, the torso stays in the draw.
  const rising = new SoldierActions(rig(DRAWS));
  rising.update({ stance: 'crouch', family: 'crouchwalk' }, 1 / 60);
  rising.update({ stance: 'crouch', family: 'crouchwalk',
                  recorded: { lower: null, upper: 'Ub_CrouchRaiseWeapon' } }, 1 / 60);
  rising.stanceChanged('crouch', 'stand', { family: 'run' });
  out.standsUpDrawing = { lower: rising.lower.name, upper: rising.upper.name };
  // The recording player's machine ran in first person: his legs take the
  // dive, his torso goes straight to the prone pose (qya2pg7ubh pid 35,
  // 453.87 s), and a reload carries on through a get-up.
  const diving = new SoldierActions(rig(DRAWS));
  diving.firstPerson = true;
  step(diving, {});
  diving.stanceChanged('stand', 'prone', { family: 'prone' });
  out.firstPersonDive = { lower: diving.lower.name, upper: diving.upper.name, base: diving.upper.base };
  const thirdDive = new SoldierActions(rig(DRAWS));
  step(thirdDive, {});
  thirdDive.stanceChanged('stand', 'prone', { family: 'prone' });
  out.thirdPersonDive = { lower: thirdDive.lower.name, upper: thirdDive.upper.name };
  // A get-up the recording names straight out of a jump: the recorded state
  // starts the chain whatever the body's pose; the body's pose alone keys none.
  const jumpGetUp = new SoldierActions(rig(DRAWS));
  step(jumpGetUp, {});
  jumpGetUp.stanceChanged('prone', 'stand', { recorded: true });
  const flagGetUp = new SoldierActions(rig(DRAWS));
  step(flagGetUp, {});
  flagGetUp.stanceChanged('prone', 'stand', {});
  out.recordedGetUp = { lower: jumpGetUp.lower.name, upper: jumpGetUp.upper.name, flagLower: flagGetUp.lower.name, flagBase: flagGetUp.lower.base };
  // A lie-down left before he lay (`cut`): the dive's transition gives way
  // to the standing base, no get-up (znkznzate9 pid 6 at 306.26 s).
  const leftDive = new SoldierActions(rig(DRAWS));
  step(leftDive, {});
  leftDive.stanceChanged('stand', 'prone', { recorded: true });
  step(leftDive, { stance: 'prone', family: 'prone' });
  const leftDiving = leftDive.lower.name;
  leftDive.stanceChanged('prone', 'stand', { recorded: true, cut: true, family: 'run' });
  // A recorded entry under a fire the recording keeps (`ready` false, Aberdeen
  // 9qua8a26aj pid 4 crouches under `Ub_FireNo4` at 146.57 s): the legs take
  // the chain, the fire runs on; with no such state the torso takes it.
  const crouchFiring = new SoldierActions(rig(DRAWS));
  step(crouchFiring, {});
  crouchFiring.fire('Ub_FireNo4', { state: true });
  step(crouchFiring, { trigger: true });
  crouchFiring.stanceChanged('stand', 'crouch', { recorded: true, ready: false });
  const crouchCut = new SoldierActions(rig(DRAWS));
  step(crouchCut, {});
  crouchCut.fire('Ub_FireNo4', { state: true });
  step(crouchCut, { trigger: true });
  crouchCut.stanceChanged('stand', 'crouch', { recorded: true });
  out.fireThroughCrouch = { lower: crouchFiring.lower.name, upper: crouchFiring.upper.name, action: crouchFiring.upper.action,
                            cutUpper: crouchCut.upper.name };
  // A recorded fire state out of a torso transition (Kharkov 272wb7fjbj
  // soldier 870, `Ub_CrouchToLieSg44` to `Ub_LieFireSg44` at 91.22 s) takes
  // the torso; a round alone still waits for the transition to end.
  const outOfDive = new SoldierActions(rig(DRAWS));
  step(outOfDive, {});
  outOfDive.stanceChanged('crouch', 'prone', { recorded: true });
  step(outOfDive, { stance: 'prone', family: 'prone' });
  const outOfDiveIn = outOfDive.upper.action;
  outOfDive.fire('Ub_LieFireSg44', { state: true });
  const roundInDive = new SoldierActions(rig(DRAWS));
  step(roundInDive, {});
  roundInDive.stanceChanged('crouch', 'prone', { recorded: true });
  step(roundInDive, { stance: 'prone', family: 'prone' });
  roundInDive.fire();
  out.fireOutOfTransition = { was: outOfDiveIn, upper: outOfDive.upper.name, action: outOfDive.upper.action,
                              roundAction: roundInDive.upper.action };
  // A flinch asked again while an earlier one of the same name still plays
  // (Caen ewz7yresu5 pid 20, 756.70 s): `at` says how far into the
  // recorded one he is, so the old one gives way; a resumed one at the
  // recording's time is kept.
  const twice = new SoldierActions(rig(DRAWS));
  step(twice, {});
  twice.hit('Ub_HitChestStand', { recorded: true, at: 0 });
  for (let i = 0; i < 40; i++) step(twice, {});
  const firstAt = twice.upper.time;
  twice.hit('Ub_HitChestStand', { recorded: true, at: 0.02 });
  const resumedHit = new SoldierActions(rig(DRAWS));
  step(resumedHit, {});
  resumedHit.hit('Ub_HitChestStand', { recorded: true, at: 0.3 });
  step(resumedHit, {});
  const resumedAt = resumedHit.upper.time;
  resumedHit.hit('Ub_HitChestStand', { recorded: true, at: 0.32 });
  out.hitAgain = { firstAt, againAt: twice.upper.time, againName: twice.upper.name,
                   resumedAt, keptAt: resumedHit.upper.time };
  out.leftDive = { diving: leftDiving, lower: leftDive.lower.name, base: leftDive.lower.base, upperAction: leftDive.upper.action, stance: leftDive.stance };
  // A fire state the recording goes back into after a state between (Omaha
  // ku8gdc58b6 pid 11, 121.87 s): a fire still playing from before that
  // state gives way (`left`, how long ago the recording entered it); with
  // none between, one entered before the fire began, or one a sample late,
  // it runs on. A fire in the other pose never counts.
  const again = new SoldierActions(rig(NO4));
  step(again, {});
  again.fire('Ub_FireGrenadeAllies', { state: true });
  for (let i = 0; i < 54; i++) step(again, {});
  const fireAt = again.upper.time;
  out.fireAgain = {
    fireAt, action: again.upper.action,
    none: again.firePlays('Ub_FireGrenadeAllies'),
    before: again.firePlays('Ub_FireGrenadeAllies', fireAt + 0.3),
    sampleLate: again.firePlays('Ub_FireGrenadeAllies', fireAt - 0.1),
    since: again.firePlays('Ub_FireGrenadeAllies', fireAt - 0.3),
    lying: again.firePlays('Ub_LieFireGrenadeAllies'),
  };
  // A recorded reload run past the reload drawn (Aberdeen 9qua8a26aj pid 4,
  // `Ub_StandReloadNo4` twice its length): once the torso is free, the cycle
  // the run is in goes in as far in as the run has him, while the run holds
  // half of that cycle; a run ending a little after the clip starts none.
  const reloadDur = 1 / NO4.Ub_StandReload.speed;
  const no4Body = () => { const a = new SoldierActions(rig(NO4)); step(a, {}); return a; };
  const cycled = no4Body();
  const inFirst = cycled.reloadAgain('Ub_StandReload', reloadDur * 0.5, reloadDur * 1.5);
  const second = cycled.reloadAgain('Ub_StandReload', reloadDur + 0.3, reloadDur - 0.3);
  const busy = no4Body();
  busy.reload('Ub_StandReload', 0);
  out.reloadAgain = {
    inFirst, second, name: cycled.upper.name, action: cycled.upper.action, time: +cycled.upper.time.toFixed(4),
    busy: busy.reloadAgain('Ub_StandReload', reloadDur + 0.1, reloadDur),
    tail: no4Body().reloadAgain('Ub_StandReload', reloadDur + 0.05, 0.1),
    third: no4Body().reloadAgain('Ub_StandReload', 2 * reloadDur + 0.2, reloadDur * 0.5),
    notReload: no4Body().reloadAgain('Ub_Fire', reloadDur + 0.1, reloadDur),
  };
  // A man back in the client's scope (Aberdeen 2gn4qyjpxy pid 30, out mid-
  // reload at 2090.37 s, back strafing at 2094.16 s): the torso drops the
  // reload it froze in, and goes into one the recording is still in.
  const gone = no4Body();
  gone.reload('Ub_StandReload', 0);
  for (let i = 0; i < 30; i++) step(gone, {});
  const goneTime = +gone.upper.time.toFixed(4);
  gone.rejoin();
  const dropped = { base: gone.upper.base, action: gone.upper.action };
  step(gone, { recorded: { lower: 'Lb_StrafeRight', upper: 'Ub_StrafeRight', at: { lower: 0, upper: 0 }, action: null } });
  const still = no4Body();
  still.reload('Ub_StandReload', 0);
  for (let i = 0; i < 30; i++) step(still, {});
  still.rejoin();
  step(still, { recorded: { lower: 'Lb_RunForward', upper: 'Ub_StandReload', at: { lower: 0, upper: 1.2 },
                            action: { name: 'Ub_StandReload', at: 1.2 } } });
  const dead = no4Body();
  dead.die('Lb_DieLie', 'Ub_DieLie');
  const deadUpper = dead.upper.name;
  dead.rejoin();
  out.rejoin = {
    goneTime, dropped, after: { base: gone.upper.base, action: gone.upper.action },
    resumed: { name: still.upper.name, time: +still.upper.time.toFixed(4) },
    deadKept: dead.upper.name === deadUpper && dead.dead,
  };
  // A fire state the recording names keeps its own pose while the flags
  // still read lying (rn299rgm7c pid 0 at 231.06 s, `Ub_FireMedPack` up
  // through `Lb_LieToStand`); a round alone fires in the body's stance.
  out.firePoses = {};
  for (const [key, stance, recorded, state] of [['standState', 'prone', 'Ub_FireMedPack', true],
    ['lieState', 'stand', 'Ub_LieFireMedPack', true], ['round', 'prone', 'Ub_FireMedPack', false]]) {
    const a = new SoldierActions(rig(DRAWS));
    step(a, { stance, family: stance === 'prone' ? 'prone' : 'stand' });
    a.fire(recorded, { state });
    out.firePoses[key] = a.upper.name;
  }
  // The swing the recording names: the baked `_Swing<n>` clip whose state is
  // the recorded one, else the bare clip.
  const KNIFE = { ...THOMPSON,
    Ub_Fire: { speed: 1.0, loop: false, morph: 5000, then: '_POSE_' },
    Ub_Fire_Swing3: { speed: 1.0, loop: false, morph: 5000, then: '_POSE_', state: 'Ub_FireKnifeAllies3' },
    Ub_AltFire: { speed: 1.0, loop: false, morph: 5000, then: '_POSE_' },
    Ub_LieAltFire_Swing4: { speed: 1.0, loop: false, morph: 5000, then: '_POSE_', state: 'Ub_LieAltFireCommandoKnife4' } };
  const clips = Object.entries(KNIFE).map(([name, u]) => ({ name, userData: u }));
  const knifeRig = () => {
    const r = rig(KNIFE);
    const has = r.has;
    r.has = n => has(n) || n === 'Ub_LieAltFire';
    r.swing = (base, state) => swingClipFor(clips, base, state);
    return r;
  };
  const swung = new SoldierActions(knifeRig());
  step(swung, {});
  swung.fire('ub_fireknifeallies3');
  const swungName = swung.upper.name;
  const plain = new SoldierActions(knifeRig());
  step(plain, {});
  plain.fire('Ub_FireMp40');
  const stab = new SoldierActions(knifeRig());
  stab.stance = 'prone';
  stab.altFire('Ub_LieAltFireCommandoKnife4');
  out.swings = { swung: swungName, plain: plain.upper.name, stab: stab.upper.name,
                 none: swingClipFor(clips, 'Ub_Fire', null),
                 digitsOnly: swingClipFor(clips, 'Ub_Fire', 'Ub_FireMp403') };
  return out;
})();

console.log(JSON.stringify(results));
