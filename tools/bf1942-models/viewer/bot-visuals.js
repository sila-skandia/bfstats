// The bots' bodies on the page (lifted out of map.html, features/vehicle-
// instance-refactor Part 2): the same pose-pair + gait-rig treatment remote
// players get (netcode-render.js), one THREE.Group per bot with a cloned
// skinned mesh and an AnimationMixer, drawn where the bot's controller is,
// interpolated between world ticks like the local body.
//
// The body is the engine's two half-body machines (`soldier-actions.js`):
// the legs play the gait, the stance transitions between standing, crouching
// and lying (the dive, the long way down through the crouch, getting up), and
// the torso the same transitions' upper halves, the fire on every round and
// the reload while the magazine goes in, each state entered with the engine's
// morph from wherever the bones stood (features/bot-body-animation).
//
// He wears his side's uniform and his kit: the level's soldier template for
// his team (`kit-loadout.js` `soldierTemplateFor`: British on El Alamein's
// Allied side, Japanese on Wake's Axis) holding his kit's primary, with the
// kit's helmet and packs on his bones (`soldier-dress.js`) -- on foot, in his
// seat and as a corpse.
//
// A seated bot is drawn in his seat the way the human's own seat draws him
// (`seat-body.js`, shared with `seat-pose.js`): the seat's pose glb, at the
// SeatObject, hands on the wheel or the gun by the seat's IK, and only where
// the seat reaches a SeatObject (`seatBody`). A tank driver is not drawn and cannot be shot;
// a jeep's passengers, a bare MG's gunner and a tank's hatch gunner are and can.
//
// A dead bot leaves a corpse. The killing blow picks the engine's death
// (`soldier-death.js`) and the body plays it and holds its last frame for the
// soldier template's `timeToLiveAfterDeath`, whether or not the bot has been
// put back on a flag in the meantime -- the engine's corpse is its own object
// and so is this one. A man killed in his seat slumps where he sat: the seat's
// legs, `Ub_DieInVehicle` over the top.
//
// Beside the gait, three whole-body states the engine enters by name: the
// swim (`swim.js`), a blast's knockback (`knockback.js`) and the parachute
// (`parachute.js`), whose open chute draws the canopy over him.

import * as THREE from 'three';
import { clone as skeletonClone } from './vendor/utils/SkeletonUtils.js';
import {
  FAMILY_CLIPS, bodyLowerState, liveHalves, recordedAction, recordedClip, recordedDiveLeft, recordedGait, recordedStanceEntry,
  remoteClipFamily, resolveRemoteGait,
} from './remote-gait.js';
import { HandSignOverlay, isHandSignClip } from './hand-sign.js';
import { attachSoldierFace } from './soldier-face.js';
import { leanOnto } from './soldier-lean.js';
import { createSeatBodies, seatAnchor, seatStandIn } from './seat-body.js';
import { BOT_BODY_HEIGHT, botWeaponReady } from './bot-referee.js';
import { PARA_CLIPS, PARA_FALLING } from './parachute.js';
import { DIE_CLIPS, corpseSeconds, deathFamily, resolveDeathFamily } from './soldier-death.js';
import { SWIM_CLIPS, switchFamily } from './swim.js';
import { EXPLOSION_CLIPS, EXPLOSION_DEATHS, HELD_HIDES_WEAPON, canopyClipFor } from './knockback.js';
import { canopyPosition } from './soldier-body.js';
import { rigBones, rigCapsules } from './rig-capsules.js';
import { DEFAULT_MORPH, FAMILY_HALVES, MORPH_CUT, MorphBlend, SoldierActions, stateInfo, swingClipFor } from './soldier-actions.js';
import { trackNodes } from './clip-nodes.js';
import { TORSO_ROOT_BONE, bendTorso, makeAimBend, stanceBends, unbendTorso } from './replay-gait.js';
import { leanBody, makeStrafeLean, unleanBody } from './strafe-lean.js';
import { weaponNodeOf, wornSlots } from './soldier-dress.js';
import { createPoseComposer, findBone } from './pose-compose.js';
import { outfitCandidates } from './kit-graft.js';
import { byName } from './model-file.js';
import { wearPagePaint } from './level-skin.js';

/** The sphere a live body on foot is culled by, about a point this far over
 *  his feet and this wide: any pose of the rig fits (a prone man's boots are
 *  1.2 m from his root, a raised rifle 1 m up), with a margin for the frame
 *  the camera moves before the cull is read again. */
const BOT_CULL_UP = 1.0;
const BOT_CULL_RADIUS = 3.5;
const _cullFrustum = new THREE.Frustum();
const _cullMatrix = new THREE.Matrix4();
const _cullSphere = new THREE.Sphere();
const _yawEuler = new THREE.Euler(0, 0, 0, 'YXZ');
/** The gait families a recorded `*Backward` state plays backwards: the ones
 *  that move (`remote-gait.js` `recordedGait`). */
const MOVING_FAMILIES = new Set(['walk', 'run', 'crouchwalk', 'crawl']);
/**
 * Built once by the page, where this code used to sit. `page` hands in
 * what it reads of the rest of the page, as getters (a binding the page
 * reassigns is read live):
 * `bindDynamicShading`, `bots`, `bust`, `disposeFootBodyScene`,
 * `footBodyClips`, `footBodyLoader`, `footStateMachine`, `MODELS_BASE`,
 * `presentAlpha`, `scene`, `soldierBody`, `soldierDress`,
 * `soldierTemplateFor`, `vehicles`, `world`.
 */
export function createBotVisuals(page) {
  const botBodies = {};

  // --- bot rendering -------------------------------------------------------------
  // Bots get the same pose-pair + gait-rig treatment as remote players
  // (netcode-render.js). Each bot is a THREE.Group with a cloned skinned mesh
  // and an AnimationMixer, positioned at the bot controller's position.

  /** Every death a bot's body can play: `soldier-death.js`'s, and the swim
   *  death `handleDamage` takes first for a man in the water (`0x08270c63`,
   *  `Lb_DieSwim` / `Ub_DieSwim`, baked into `swim.gait.glb`); and the states
   *  a dead man comes to rest in out of the air: a blast's landing
   *  (`knockback.js`, `explosion.gait.glb`) and the canopy's
   *  (`Lb_ParachuteDeadHitGround`, `parachute.gait.glb`). */
  const CORPSE_CLIPS = Object.freeze({
    ...DIE_CLIPS, swimDie: SWIM_CLIPS.swimDie,
    ...EXPLOSION_DEATHS, parachuteDeadLanded: PARA_CLIPS.deadLanded,
  });

  /** The whole-body pairs a blast or the parachute holds a live body in, by
   *  the family the still rig binds them as. Left out: the glide, whose torso
   *  is the weapon's own aim, which that rig does not have; and the landings
   *  a dead man comes to rest in, which are corpses (`CORPSE_CLIPS`). */
  const HELD_CLIPS = Object.freeze({
    ...Object.fromEntries(Object.entries(EXPLOSION_CLIPS)
      .filter(([, pair]) => !Object.values(EXPLOSION_DEATHS).includes(pair))),
    parachuteFall: PARA_CLIPS.falling, parachuteOpen: PARA_CLIPS.open,
    parachuteLanded: PARA_CLIPS.landed, parachuteDie: PARA_CLIPS.dead,
  });
  const HELD_FAMILY = new Map(Object.entries(HELD_CLIPS).map(([family, pair]) => [pair.lower, family]));

  // The templates the bots wore before they wore the level's: the fallback
  // for a maps tree whose `_shared/loadouts.json` does not know the level, and
  // for a level template with no pose glb for the kit's weapon.
  const BOT_SOLDIER = { 1: 'GermanSoldier', 2: 'USMarineSoldier' };
  const BOT_WEAPON = 'Colt';
  /** Tenths of a second a laid body's death is run on before it is shown:
   *  past the end of every death clip, so it is drawn lying (`layCorpse`). */
  const CORPSE_SETTLE_STEPS = 60;


  /** Bot poses: the split tree's recipe + rig + weapon where the tree has
   *  them, the monolithic `.pose.glb` where it does not (`pose-compose.js`).
   *  The composer caches, and the rigs and weapons behind it are cached for
   *  the whole page, so the cache that used to live here is gone. */
  const botPoses = createPoseComposer({
    loader: () => page.footBodyLoader,
    modelsBase: () => page.MODELS_BASE,
    bust: () => page.bust(),
    shade: node => page.bindDynamicShading(node),
  });

  /** The root group all bot visuals hang off. Added to scene in show(). */
  botBodies.botRoot = null;
  /** Bot visuals: create the root group now that `scene` exists. Every level
   *  load asks (`show()`); the first one builds it and the rest keep it. */
  botBodies.ensureRoot = () => {
    if (!botBodies.botRoot) {
      botBodies.botRoot = new THREE.Group();
      botBodies.botRoot.name = 'bot-renderers';
      page.scene.add(botBodies.botRoot);
    }
  };

  /** Per-bot visual state: { group, rig, want, lastSpeed } */
  const botVisuals = new Map();

  async function botPosePair(soldierName, weapon) {
    return botPoses.pose(soldierName, weapon);
  }

  /**
   * The bot's gait clips: exactly the set the local and remote bodies bind
   * (`footBodyClips`), so a bot's legs play the same baked walk/run/crouch/crawl
   * clips a human's do.
   *
   * This used to read the manifest as `manifest[weapon].lower`. That is not its
   * shape — it is `{ lower, grips: { grip: file }, weaponGrip: { weapon: grip } }`
   * — so the lookup fell to `manifest[Object.keys(manifest)[0]]`, a string, whose
   * `.lower` is `undefined`. The loader then fetched `poses/undefined`, both
   * halves came back empty, and `buildBotGaitRig` bound only the static poses:
   * every bot slid across the level in the standing pose with its legs still.
   * `footBodyClips` is the resolution the foot body and the remote renderer
   * already share (`foot-gait.js`).
   */
  async function botGaitClips(weapon) {
    return page.footBodyClips(weapon);
  }

  /**
   * The soldier template a bot of `team` wears on this level: the level's own
   * `game.setTeamSkin` (`kit-loadout.js` `soldierTemplateFor`, which falls
   * back by nation where the loadouts do not know the level), else the
   * template the bots always wore.
   */
  function soldierFor(team) {
    return page.soldierTemplateFor?.({ team }) ?? BOT_SOLDIER[team] ?? BOT_SOLDIER[2];
  }

  // --- the two half-bodies ---------------------------------------------------

  /**
   * The engine's body: one action per baked clip, two halves with a current
   * action each and the engine's morph over their own bones, and the
   * `SoldierActions` machine choosing what each half plays. `weapon` is the
   * one welded into the hand, whose own rate a grip's clip is scaled to
   * (`gaits.json` `stateMachine.weaponSpeeds`). Null when the tree carries no
   * stance halves (`stand.lower` / `stand.upper`), which `buildStillRig`
   * then draws the way the bots always were.
   *
   * `firstPerson`: the body is a client recording's own soldier, whose
   * machine ran in first person, so each torso one-shot runs at its
   * first-person rate (`stateMachine.firstPersonSpeeds`, `extract_pose.py`
   * `first_person_rate`): his Panzerschreck reload 5.6 s where another man's
   * takes 2.9 s, his draw 1.0 s against 0.62 s, as his recorded states run.
   */
  function buildHalfBodyRig(scene, clips, weapon, stateMachine, soldier = null, who = null,
    { firstPerson = false } = {}) {
    const clipsByName = new Map(clips.map(c => [c.name, c]));
    const standLower = clipsByName.get(FAMILY_HALVES.stand.lower);
    const standUpper = clipsByName.get(FAMILY_HALVES.stand.upper);
    if (!standLower || !standUpper) return null;
    const mixer = new THREE.AnimationMixer(scene);
    const speeds = byName(stateMachine?.weaponSpeeds, weapon) ?? {};
    const firstSpeeds = firstPerson ? byName(stateMachine?.firstPersonSpeeds, weapon) ?? {} : {};
    const clipless = stateMachine?.clipless ?? {};

    /** A clip's time scale for this weapon: its baked length times the rate
     *  the weapon's own state plays it at (in first person, for a body whose
     *  machine ran there). */
    const timeScale = name => {
      const clip = clipsByName.get(name);
      const speed = firstSpeeds[name] ?? speeds[name] ?? clip?.userData?.speed;
      return clip && Number.isFinite(speed) && speed !== 0 && clip.duration > 0
        ? clip.duration * Math.abs(speed) : 1;
    };
    // A weapon whose own state hands over to something else than its grip's
    // bake does (`gaits.json` `stateMachine.weaponThen`: the PTRD's fire
    // returns to the pose where the Enfield's goes on to the bolt).
    const thens = byName(stateMachine?.weaponThen, weapon) ?? {};
    const infoCache = new Map();
    const info = name => {
      const base = stateInfo(clipsByName.get(name), name, clipless);
      const then = thens[name];
      if (then === undefined || !base) return base;
      if (!infoCache.has(name)) infoCache.set(name, { ...base, then });
      return infoCache.get(name);
    };

    const actions = new Map();
    for (const clip of clips) {
      // A hand sign is laid over the left arm after the mixer (`sign`
      // below), never mixed with the torso's clip.
      if (actions.has(clip.name) || isHandSignClip(clip.name)) continue;
      const a = mixer.clipAction(clip);
      // A gait or stance clip is held for as long as its family is wanted
      // (`SoldierActions` `h.base` never ends one), so it repeats whatever its
      // bundle says: FHSW's run was once baked as a one-shot, and everyone on
      // foot slid on in its last frame.
      const loops = /\.(lower|upper)$/.test(clip.name) || !!info(clip.name)?.loop;
      if (loops) a.setLoop(THREE.LoopRepeat, Infinity);
      else { a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; }
      a.play();
      a.setEffectiveWeight(0);
      a.paused = true;
      actions.set(clip.name, a);
    }

    const halves = {
      lower: { action: null, blend: new MorphBlend(trackNodes(scene, standLower)) },
      upper: { action: null, blend: new MorphBlend(trackNodes(scene, standUpper)) },
    };
    // A clip only some of the grip's weapons have a state for (a knife's
    // swing, a bayonet's thrust: `extras.states[name].weapons`,
    // `extract_pose.py` `SWING_ACTIONS` / `ALT_ACTIONS`). FHSW's 81 weapons
    // on the knife grip share one bundle, and only those whose fire hub
    // hands to a swing with a clip are listed; the rest play none.
    const held = String(weapon ?? '').toLowerCase();
    const mayPlay = name => {
      const only = clipsByName.get(name)?.userData?.weapons;
      return !Array.isArray(only) || only.some(w => String(w).toLowerCase() === held);
    };
    // The hand signs a shout plays (`hand-sign.js`, RADIO-3): the engine's
    // third machine, over the left arm's bones alone.
    const sign = new HandSignOverlay(clips, name => THREE.PropertyBinding.findNode(scene, name));
    // Their face inside retail's 5 m (`soldier-face.js`); null on a page
    // that shares no faces.
    const face = soldier ? attachSoldierFace(scene, soldier, who) : null;
    const anim = new SoldierActions({
      has: name => actions.has(name) && mayPlay(name),
      info,
      duration: name => {
        const clip = clipsByName.get(name);
        return clip ? clip.duration / timeScale(name) : 0;
      },
      swing: (base, state) => swingClipFor(
        [...clipsByName.values()].filter(c => mayPlay(c.name)), base, state),
    });
    anim.firstPerson = firstPerson;
    let deathFromDrawn = false;

    function dieFromDrawn({ lower, upper }, clearOverlays) {
      // Save the pose that was visible, including any gait blend, strafe
      // lean and aim bend, before restoring the mixer's unposed inputs.
      halves.lower.blend.capture();
      halves.upper.blend.capture();
      clearOverlays();
      anim.die(lower, upper);
      deathFromDrawn = true;
    }

    /** Switch a half to `name`: the old action out, the new one from its
     *  first frame (or `time`) at the weapon's rate -- backwards for a gait
     *  turned round (`reverse`) -- the morph started from the bones as they
     *  stand. */
    function enter(halfName, name, morph, reverse = false, time = null, sourceCaptured = false) {
      const half = halves[halfName];
      const next = actions.get(name);
      if (!next) return;
      half.blend.enter(morph, sourceCaptured);
      if (half.action && half.action !== next) {
        half.action.setEffectiveWeight(0);
        half.action.paused = true;
      }
      next.reset();
      next.paused = false;
      next.timeScale = timeScale(name) * (reverse ? -1 : 1);
      if (Number.isFinite(time)) next.time = time;
      next.setEffectiveWeight(1);
      next.play();
      half.action = next;
    }

    /** One frame: the mixer's pose back on the bones a morph drew over
     *  (`MorphBlend.restore`), the machine's entries, the mixer, the morph. */
    function step(input, dt) {
      sign.restore();
      halves.lower.blend.restore();
      halves.upper.blend.restore();
      // A state entered part-way in (`e.at`, a replay's late body) starts its
      // clip there: the machine's seconds times the clip's rate.
      for (const e of anim.update(input, dt)) {
        // The killing blow takes precedence over any action queued on
        // this frame before it (e.g. a fire, flinch or stance change).
        if (deathFromDrawn && e.name !== anim[e.half].name) continue;
        enter(e.half, e.name, e.morph, e.reverse, e.at > 0 ? e.at * timeScale(e.name) : null, deathFromDrawn);
      }
      deathFromDrawn = false;
      mixer.update(dt);
      halves.lower.blend.update(dt);
      halves.upper.blend.update(dt);
      // No sign on a corpse, in the water or in a blast's flight: the
      // engine's sign machine is stopped with the soldier's others.
      if (anim.dead || anim.swim || anim.held) sign.stop();
      sign.update(dt);
      face?.update(dt, anim.lower.name, anim.upper.name, weapon);
    }

    /**
     * Go on from `old`, the body this one replaces when the item in his
     * hands changes (`followHeld`): its bones where it last drew them, its
     * two machines where they stood, each half in the same state at the same
     * time. Built from nothing instead, a body starts on its skeleton's rest
     * pose and its machines on `Lb_Stand` / `Ub_StandAim`, and morphs from
     * there to whatever he is doing: a man who draws his knife in the air or
     * on the run stood bolt upright for the length of the morph (8t224pppqe
     * at 27.30, `replay-bodies.js` `hold`).
     *
     * The legs' clips are the same for every grip (`lower.gait.glb`), so the
     * lower half goes on exactly where it was, its morph included. The torso
     * changes grip, and is carried from the old grip's pose to the new one's
     * at `AnimationState`'s default morph, a fifth of a second; where the
     * recording has him drawing (`Ub_StandRaiseWeapon<W>`, `setMorphFactor
     * 10000`) and the new grip's bundle carries the draw, the next step cuts
     * the torso to it (`SoldierActions.followRecorded`).
     */
    function adopt(old) {
      if (old?.kind !== 'halves' || !old.anim) return;
      const bones = new Map();
      old.scene.traverse(node => { if (node.isBone) bones.set(node.name, node); });
      scene.traverse(node => {
        const from = node.isBone ? bones.get(node.name) : null;
        if (!from) return;
        node.quaternion.copy(from.quaternion);
        node.position.copy(from.position);
      });
      const was = old.anim;
      for (const key of ['stance', 'family', 'reverse', 'trigger', 'dead', 'swim',
                         'held', 'heldUpper', 'heldStowed']) anim[key] = was[key];
      // The recorded states the old body took: the new one goes on in them
      // rather than entering them again. Its own grip's torso state (the
      // draw of the item it holds) is not among them, since the old body
      // could not take it, and is entered on its next step. Nor is the old
      // item's draw: every item's draw is the bundles' one `Ub_StandRaiseWeapon`,
      // so carried over it would stand for the new item's and never start it
      // (Bocage rn299rgm7c soldier 941 scrolls from his grenade to the
      // Thompson at 183.02 s and back at 183.33 s, a draw each).
      anim.recorded = { ...was.recorded };
      if (/RaiseWeapon$/.test(anim.recorded.upper ?? '')) anim.recorded.upper = null;
      for (const halfName of ['lower', 'upper']) {
        const from = was[halfName];
        const to = anim[halfName];
        Object.assign(to, from);
        if (!from.name || !actions.has(from.name) || !anim.rig.has(from.name)) {
          // Nothing of that state on this grip (the old weapon's fire): the
          // half takes its base on the next step, from the bones as they are.
          to.name = null;
          continue;
        }
        if (!from.base && Number.isFinite(from.duration) && from.duration > 0) {
          to.duration = anim.rig.duration(from.name);
          // The new grip's state loops or not on its own data (an automatic's
          // fire loops, the knife's swing that replaces it does not).
          to.loop = !!anim.info(from.name)?.loop;
        }
        // A lower half still morphing goes on at its own rate from where it
        // stands; one at rest is the same clip at the same time, a cut.
        const blend = old.halves[halfName].blend;
        const morph = halfName === 'upper' ? DEFAULT_MORPH
          : blend.w < 1 ? blend.rate : MORPH_CUT;
        // The lower clip is the same file on both bodies, so its own time
        // carries. The torso's is the new grip's clip of the state, at that
        // grip's rate: an action in progress (a stab, a reload) goes on as
        // far into the state as the old body was, not at the old clip's time.
        const time = halfName === 'upper' && !from.base
          ? from.time * timeScale(from.name)
          : old.halves[halfName].action?.time ?? null;
        enter(halfName, from.name, morph, !!from.reverse, time);
      }
      // What the old body could not carry -- the torso in an action of the
      // item it did not hold -- the recording still says: the next step
      // resumes it (`SoldierActions.resumeRecorded`).
      anim.resumePending = true;
    }

    return {
      kind: 'halves', scene, mixer, actions, halves, anim, step, adopt, dieFromDrawn, weapon, sign, face,
      families: Object.fromEntries(Object.entries(FAMILY_HALVES)
        .filter(([, h]) => actions.has(h.lower) && actions.has(h.upper))
        .map(([family, h]) => [family, [actions.get(h.lower), actions.get(h.upper)]])),
      hasDeath: family => !!CORPSE_CLIPS[family]
        && actions.has(CORPSE_CLIPS[family].lower) && actions.has(CORPSE_CLIPS[family].upper),
    };
  }

  /**
   * The body as the bots were drawn before the stance halves were baked:
   * whole-body families switched at full weight, the static poses of the
   * pose glb for standing, crouching and lying. What a tree with no gait
   * bundles (a mod's) still gets.
   */
  function buildStillRig(scene, poseClips, gaitClips) {
    const mixer = new THREE.AnimationMixer(scene);
    const action = (name, clips, once = false) => {
      const clip = THREE.AnimationClip.findByName(clips, name);
      if (!clip) return null;
      const a = mixer.clipAction(clip);
      if (once) { a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; }
      else a.setLoop(THREE.LoopRepeat, Infinity);
      a.play();
      a.setEffectiveWeight(0);
      a.paused = true;
      return a;
    };
    const families = {};
    for (const [family, spec] of Object.entries(FAMILY_CLIPS)) {
      if (spec.pose) {
        const a = action(spec.pose, poseClips);
        if (a) families[family] = [a];
        continue;
      }
      const lower = action(spec.lower, gaitClips);
      const upper = action(spec.upper, gaitClips);
      if (lower && upper) families[family] = [lower, upper];
    }
    // The deaths, one-shots that hold their last frame.
    for (const [family, spec] of Object.entries(CORPSE_CLIPS)) {
      const lower = action(spec.lower, gaitClips, true);
      const upper = action(spec.upper, gaitClips, true);
      if (lower && upper) families[family] = [lower, upper];
    }
    // The swim states, whole-body pairs (`swim.gait.glb`): the entry and the
    // exit play once and hold, the float and the strokes loop.
    for (const [family, spec] of Object.entries(SWIM_CLIPS)) {
      if (families[family]) continue;
      const once = family === 'swimStart' || family === 'swimEnd';
      const lower = action(spec.lower, gaitClips, once);
      const upper = action(spec.upper, gaitClips, once);
      if (lower && upper) families[family] = [lower, upper];
    }
    // A blast's states and the parachute's (`explosion.gait.glb`,
    // `parachute.gait.glb`): the flights and the fall loop, the rest play
    // once and hold (`c_AsmLooping` / `c_AsmPlayOnce`).
    for (const [family, spec] of Object.entries(HELD_CLIPS)) {
      if (families[family]) continue;
      const once = !['flyForward', 'flyBackward', 'parachuteFall'].includes(family);
      const lower = action(spec.lower, gaitClips, once);
      const upper = action(spec.upper, gaitClips, once);
      if (lower && upper) families[family] = [lower, upper];
    }
    const rig = { kind: 'still', scene, mixer, families, want: null,
                  hasDeath: family => !!families[family] };
    rig.step = ({ family }, dt) => {
      if (family && family !== rig.want) {
        const was = rig.want;
        rig.want = family;
        switchFamily(rig.families, was, family);
      }
      mixer.update(dt);
    };
    return rig;
  }

  /** Put `want` on at full weight from its first frame and everything else at
   *  zero -- the still rig's whole switch. */
  function playFamily(rig, want) {
    for (const [family, actions] of Object.entries(rig.families)) {
      for (const a of actions) {
        a.setEffectiveWeight(family === want ? 1 : 0);
        if (family === want) {
          a.paused = false;
          a.reset();
          a.play();
        }
      }
    }
  }

  /** The clip family for a bot's live speed and stance: the engine's own speed
   *  bands (`remote-gait.js`), resolved against the families the rig actually
   *  bound, with the same fallback chain a remote soldier gets. */
  function botClipFamily(speed, stance, bound) {
    return remoteClipFamily(speed, {
      crouch: stance === 'crouch',
      prone: stance === 'prone',
    }, bound);
  }

  async function ensureBotVisual(bot) {
    const team = page.world?.player(bot.playerId)?.team ?? 2;
    let vis = botVisuals.get(bot.playerId);
    if (vis) return vis;

    const group = new THREE.Group();
    group.name = `bot ${bot.name}`;
    group.visible = false;
    botBodies.botRoot.add(group);

    // `feetPrev`/`feetCur` and the yaw pair are the bot's pose at the last two
    // world-tick boundaries (`capturePresentationTick`), which is what the frame
    // blends between: a raw tick position drawn at a display rate above 30 Hz
    // is a man stepping four times a metre, and it read as blur.
    vis = {
      bot, group, rig: null, want: null, lastSpeed: 0, lastPos: null,
      feetPrev: { x: 0, y: 0, z: 0 }, feetCur: { x: 0, y: 0, z: 0 },
      yawPrev: 0, yawCur: 0, snapped: false,
      // A recorded player (replay-bodies.js) wears the soldier template the
      // recording named; a bot, his side's on this level.
      soldierName: bot.soldierTemplate ?? soldierFor(team), weapon: null, kit: bot.kit ?? null,
      clips: [], seat: null, seatLoading: null,
      // The stance the last world tick left, and the changes since the frame
      // last looked (`captureBotPresentationTick`).
      stanceTick: null, stanceEvents: [], reloading: false, reloadLeft: 0, shots: 0,
      // The canopy over him while his chute is open (`syncCanopy`), and the
      // whole-body pair the last frame held him in.
      canopy: null, held: null,
    };
    vis.levelSoldier = vis.soldierName;
    vis.team = team;
    botVisuals.set(bot.playerId, vis);
    askCanopy();

    const built = await buildHeld(vis, bot, drawnWeaponOf(bot));
    if (!built) return vis;
    if (botVisuals.get(bot.playerId) !== vis) { page.disposeFootBodyScene(built.scene); return vis; }
    wear(vis, bot, built);
    return vis;
  }

  /**
   * The item `bot` has in his hands: the weapon his last fire or heal plan
   * changed to (`bot.heldWeapon`: `BBPFireInfantery::createPlanInternal`
   * 0x085a74e0 builds a `BAPAChangeWeapon` to the weapon `BBFire` chose),
   * else his kit's primary. A replayed man's `kitPrimary` is the item his
   * recording says he holds (`replay-bodies.js hold`).
   */
  function drawnWeaponOf(bot) {
    return bot.heldWeapon ?? bot.kitPrimary ?? BOT_WEAPON;
  }

  /**
   * A body holding `held`: the level's soldier holding it; the old template
   * for a pair the tree has no pose for; the pistol last, as it always was.
   * Null when nothing loads or the visual was replaced on the way.
   */
  async function buildHeld(vis, bot, held) {
    const tries = outfitCandidates({
      levelSoldier: vis.levelSoldier, fallbackSoldier: BOT_SOLDIER[vis.team] ?? BOT_SOLDIER[2],
      primary: held ?? BOT_WEAPON, pistol: BOT_WEAPON,
    });
    let pair = null, soldierName = null, weapon = null;
    for (const [soldier, item] of tries) {
      pair = await botPosePair(soldier, item);
      if (pair) { soldierName = soldier; weapon = item; break; }
    }
    if (!pair || botVisuals.get(bot.playerId) !== vis) return null;
    const [gaits, stateMachine] = await Promise.all([
      botGaitClips(weapon),
      page.footStateMachine?.() ?? null,
    ]);
    if (botVisuals.get(bot.playerId) !== vis) return null;
    const scene = skeletonClone(pair.scene);
    page.bindDynamicShading(scene);
    const rig = buildHalfBodyRig(scene, gaits, weapon, stateMachine, soldierName, bot.playerId,
      { firstPerson: !!bot.firstPersonMachine })
      ?? buildStillRig(scene, pair.animations, gaits);
    rig.weaponNode = weaponNodeOf(scene, pair.weaponName ?? weapon);
    // Dressed before he goes on stage: a body swapped in bare and dressed
    // after drew a bare head for the frames the helmet took to load, on every
    // weapon change -- and a paused replay kept that frame, which is how the
    // cover of njc3t8vbux came out with the medic's helmet missing (T-0020).
    const kit = bot.kit ?? vis.kit;
    try {
      await page.soldierDress?.dress(scene, kit, () => botVisuals.get(bot.playerId) === vis);
    } catch (err) {
      console.warn(`bot kit for ${bot.name}:`, err);
    }
    return { asked: held, soldierName, weapon, scene, rig, gaits, kit };
  }

  /**
   * Fetch, without building a body, what `buildHeld` would load for a man
   * wearing `soldier` (or his side's template) holding `held`: the first pose
   * pair of its candidates that loads, and that weapon's gait clips. Both
   * loaders cache for the page, so the body built later from them is built
   * without waiting on the network (`replay-bodies.js` `warmKits`).
   */
  botBodies.warmHeld = async (soldier, team, held) => {
    const tries = outfitCandidates({
      levelSoldier: soldier ?? soldierFor(team), fallbackSoldier: BOT_SOLDIER[team] ?? BOT_SOLDIER[2],
      primary: held ?? BOT_WEAPON, pistol: BOT_WEAPON,
    });
    for (const [who, item] of tries) {
      if (!await botPosePair(who, item)) continue;
      await Promise.all([botGaitClips(item), page.footStateMachine?.() ?? null]);
      return item;
    }
    return null;
  };

  // buildHeld also waits for the kit before putting the body on stage.
  botBodies.warmKit = kit => page.soldierDress?.warm?.(kit);

  /** Put a built body on `vis`, in place of the one it wore. */
  function wear(vis, bot, built) {
    const old = vis.rig?.scene ?? null;
    if (old && vis.rig) built.rig.adopt?.(vis.rig);
    // A live body draws the item it has just been given (`Ub_<Pose>
    // RaiseWeapon<W>`, set by name on an item change); a replayed one's
    // recording names the draw itself (`followRecorded`).
    if (old && vis.rig && bot.recordedLower === undefined && vis.weapon
        && String(built.weapon ?? '').toLowerCase() !== String(vis.weapon).toLowerCase()) {
      built.rig.anim?.draw();
    }
    if (old) {
      vis.group.remove(old);
      page.disposeFootBodyScene(old);
    }
    vis.group.add(built.scene);
    vis.soldierName = built.soldierName;
    vis.rig = built.rig;
    vis.weapon = built.weapon;
    vis.asked = built.asked;
    vis.clips = built.gaits;
    // The kit already on his bones (`buildHeld`).
    vis.kit = built.kit;
  }

  /**
   * The body follows the item in his hands: a bot whose fire behaviour
   * changed to his knife holds the knife, so its swing (`Ub_Fire` on the
   * knife grip, `extract_pose.py SWING_ACTIONS`) and a bayonet's thrust
   * (`Ub_AltFire`) play on the grip that has them. The old body stays drawn
   * until the new one has loaded.
   */
  function followHeld(vis, bot) {
    // A replayed man has no plans: `replay-bodies.js hold` names the item his
    // recording says he holds (and holds the swap while the timeline is
    // dragged, `swapDeferred`); a bot with neither is never swapped.
    if (bot.heldWeapon === undefined || bot.swapDeferred) return;
    const want = drawnWeaponOf(bot);
    if (!vis.rig || vis.swapping || !want || !vis.asked) return;
    // A kit taken off the ground (`replay-bodies.js bindKit`) changes what he
    // wears as well as what he holds: the new body is dressed in it.
    const kit = bot.kit ?? vis.kit;
    if (want.toLowerCase() === vis.asked.toLowerCase() && kit === vis.kit) return;
    vis.swapping = want;
    buildHeld(vis, bot, want).then(built => {
      vis.swapping = null;
      if (botVisuals.get(bot.playerId) !== vis) {
        if (built) page.disposeFootBodyScene(built.scene);
        return;
      }
      // Nothing to hold it in: he keeps the body he has, and is not asked
      // again for the same item.
      if (!built) { vis.asked = want; return; }
      wear(vis, bot, built);
    }, err => {
      vis.swapping = null;
      console.warn(`bot weapon for ${bot.name}:`, err);
    });
  }

  // --- seated ---------------------------------------------------------------

  /** Seated bodies (`seat-body.js`): the seat's pose glb, the arm IK, the
   *  slump. The same loader draws remote players in their seats. */
  const seatBodies = createSeatBodies({
    pose: (soldierName, pose) => botPoses.seat(soldierName, pose),
    shade: scene => page.bindDynamicShading(scene),
    get parent() { return botBodies.botRoot; },
    dispose: scene => page.disposeFootBodyScene(scene),
    get dresser() { return page.soldierDress ?? null; },
  });

  /** The seat `bot` holds, as `{ seat, anchor, rootId }`, or null. */
  function seatOfBot(bot) {
    const handle = page.vehicles?.seatOf(bot.playerId);
    if (!handle) return null;
    const seat = handle.seatInfo(handle.seatId);
    const anchor = seatAnchor(seat);
    return anchor ? { seat, anchor, rootId: handle.rootId } : null;
  }

  const disposeSeat = seat => seatBodies.dispose(seat);

  /** The seated body for the bot's seat this frame, loading it on a change of
   *  seat. False while there is none to draw (yet). */
  function syncSeated(vis, bot, dt) {
    const held = seatOfBot(bot);
    if (!held) { disposeSeat(vis.seat); vis.seat = null; return false; }
    if (vis.seat?.anchor !== held.anchor) {
      disposeSeat(vis.seat);
      vis.seat = null;
      if (vis.seatLoading !== held.anchor) {
        vis.seatLoading = held.anchor;
        seatBodies.load(vis.soldierName, held.seat,
                        { dieClips: vis.clips, rootId: held.rootId, kit: vis.kit }).then(seat => {
          const still = seatOfBot(bot);
          if (!seat) return;
          if (vis.seatLoading !== held.anchor || still?.anchor !== held.anchor
              || botVisuals.get(bot.playerId) !== vis) { disposeSeat(seat); return; }
          vis.seat = seat;
          vis.seatLoading = null;
        });
      }
      return false;
    }
    vis.seat.scene.visible = true;
    seatBodies.step(vis.seat, dt, BOT_BODY_HEIGHT);
    return true;
  }

  /**
   * Seated bodies back on their seats once the frame's presentation has
   * moved the hulls. `updateBotVisuals` runs in the world step, with every
   * hull on its tick's pose; `localLook.present` then draws them between
   * ticks, a tick's travel back. A body left where the step put it rides
   * that far ahead of its hull -- a Stuka's rear gunner a couple of metres
   * forward, through the pilot's eyes.
   */
  function repinSeatBodies() {
    for (const vis of botVisuals.values()) {
      if (vis.seat?.scene.visible) seatBodies.repin(vis.seat);
    }
  }

  /**
   * A live bot's hit capsules this frame (`rig-capsules.js`): the seat's body
   * when he is drawn in one, his own on foot. Null for a bot not drawn -- the
   * referee then falls back to the stand-in sphere `seatedBodyAt` places. A
   * half body down a hatch has its torso and arms; the hidden legs carry none
   * (`seat-body.js` `hideBelowPelvis`).
   */
  botBodies.capsulesOf = playerId => {
    const vis = botVisuals.get(playerId);
    if (!vis) return null;
    const table = page.soldierBody?.collisionBones;
    if (vis.bot?.vehicle) {
      if (!vis.seat || !vis.seat.scene.visible) return null;
      return rigCapsules(vis.seat.scene, table);
    }
    if (!vis.rig || !vis.group.visible) return null;
    return rigCapsules(vis.rig.scene, table);
  };

  /**
   * A live bot on foot's skeleton bones for the other bots' sense rays and
   * aim (`rig-capsules.js` `rigBones`, ledger AI-123), read off the body
   * `capsulesOf` reads his capsules off. Null in a seat and for a bot not
   * drawn: the sense rays then keep the stand-in heights, as his rounds'
   * targets keep the stand-in sphere.
   */
  botBodies.bonesOf = (playerId, soldier) => {
    const vis = botVisuals.get(playerId);
    if (!vis || vis.bot?.vehicle || !vis.rig || !vis.group.visible) return null;
    return rigBones(vis.rig.scene, soldier);
  };

  /**
   * Where a seated bot's stand-in body is (`referee.bodyAt`), in the
   * `{ x, y, z }`-at-the-feet form a man on foot is; `undefined` for anyone
   * this does not draw seated, which leaves them on their soldier.
   *
   * Every seat that reaches a SeatObject keeps its man hittable, a tank's hatch
   * gunner (`c_SeatShowHalfBodySoldier`, the legs hidden and the torso out) as
   * much as a jeep's passenger: `SeatObject::enter` (lnxded `0x083208d0`)
   * never sets object flag bit 0, the one thing that keeps a soldier out of
   * the round's contact test. Only a seat with none -- a tank's driver --
   * draws nobody and has nobody to hit (`PlayerControlObject::enter`
   * `0x08316f00` sets it, `0x08317372`). Before the seat's body is drawn (its
   * pose glb still loading) he is a stand-in on his SeatObject
   * (`seatStandIn`).
   */
  botBodies.seatedBodyAt = playerId => {
    const vis = botVisuals.get(playerId);
    if (!vis?.bot?.vehicle) return undefined;
    if (vis.seat?.body) return vis.seat.body;
    const held = seatOfBot(vis.bot);
    return held ? seatStandIn(held.seat, BOT_BODY_HEIGHT) : null;
  };

  // --- fire and reload ----------------------------------------------------

  /**
   * A round left `bot`'s weapon (the referee's `onShot`, once per round). The
   * torso plays the fire -- when the weapon firing is the one in his drawn
   * hands; a grenade thrown by a man drawn holding his rifle would swing the
   * rifle.
   */
  botBodies.botFired = (bot, recorded = null, { state = false } = {}) => {
    const vis = botVisuals.get(bot?.playerId);
    if (!vis?.rig?.anim || bot.vehicle) return;
    const firing = bot.weaponAi?.name ?? null;
    if (firing && vis.weapon && firing.toLowerCase() !== vis.weapon.toLowerCase()) return;
    vis.shots++;
    vis.rig.anim.fire(recorded, { state });
  };

  /**
   * `bot` thrust the bayonet under his rifle or stabbed with his knife's
   * alternate fire: a replayed body's recorded `Ub_AltFire<W>`, or a page
   * bot whose AI weapon fires on `PIAltFire` (bot-referee.js `pressAlt`,
   * XPack1's `No4Bayonet`). The torso's thrust, where the grip of the weapon
   * in his drawn hands has the clip.
   */
  botBodies.botStabbed = (bot, recorded = null) => {
    const vis = botVisuals.get(bot?.playerId);
    if (!vis?.rig?.anim || bot.vehicle) return false;
    return vis.rig.anim.altFire(recorded);
  };

  /**
   * `bot` was hurt and lives: the torso's hit state `name` (`Ub_HitChestStand`
   * and its kin, `gaits/hit.gait.glb`), which `BFSoldier::handleDamage` sets
   * on the upper machine alone (`SoldierActions.hit`). A replayed body's
   * recorded state; nothing on foot in a seat, and nothing in a tree whose
   * gaits carry no hit bundle. `recorded` when `name` is the state the
   * recording has him in. True when the torso took it.
   */
  botBodies.botHit = (bot, name, { recorded = false, at = null } = {}) => {
    const vis = botVisuals.get(bot?.playerId);
    if (!vis?.rig?.anim || bot.vehicle) return false;
    return vis.rig.anim.hit(name, { recorded, at });
  };

  /**
   * The trigger is held on a weapon whose rounds nobody sees: a replayed
   * wrench or medic's pack, where the recorded torso state is all there is
   * of its fire. The torso's fire starts whenever it is not already playing
   * one -- the engine enters a one-shot fire state again on every round
   * while the trigger stays down, and an automatic's loop just runs on.
   */
  botBodies.botFireHeld = (bot, recorded = null, { left = null } = {}) => {
    const vis = botVisuals.get(bot?.playerId);
    // A fire already playing in his pose runs on, unless it is older than the
    // state the recording went to between (`left`): `SoldierActions.firePlays`.
    if (vis?.rig?.anim?.firePlays(recorded, left)) return;
    // The recording's own fire state: it outranks a flinch (`fire` `state`).
    botBodies.botFired(bot, recorded, { state: true });
  };

  /**
   * A reload began, as a replayed body's recording has it (the torso's own
   * reload state): the torso's reload for the weapon in his drawn hands,
   * unless it is reloading already -- a bolt-action's fire hands straight
   * over to its bolt.
   */
  botBodies.botReloaded = bot => {
    const vis = botVisuals.get(bot?.playerId);
    if (!vis?.rig?.anim || bot.vehicle) return true;
    const held = bot.weaponAi?.name ?? null;
    // The item in his hands changed on this record, and the new one's body
    // goes on in the visuals' own step, after this: asked again on the next
    // frame, once it is on. Aberdeen 9qua8a26aj pid 30 put his Colt away
    // straight into the No4 sniper's reload at 163.49 s (`Ub_StandReload`,
    // then `Ub_StandReloadNo4Sniper`); taken as done on the Colt's body, the
    // reload was never drawn, and the Colt's fire ran on to 164.38 s. 274 of
    // the 48 recordings' 20,545 reloads start on the record the item changes.
    if (held && vis.weapon && held.toLowerCase() !== vis.weapon.toLowerCase()) return false;
    if (vis.rig.anim.upper.action === 'reload') return true;
    // A held pair (a ladder's, the parachute's) still on his torso refuses
    // the change (`SoldierActions.reload`), and so does the water he has just
    // left: the visuals let the swim go on their own step, after this, and
    // the recording's reload can start on the frame its swim ends (Kharkov
    // 272wb7fjbj soldier 933, `Lb_EndSwim` 113.34 s, then `Lb_RunForward`
    // under `Ub_StandReloadBazooka` 113.77 s). False asks the replay to try
    // again once the presentation has let it go.
    if (vis.rig.anim.heldUpper || vis.rig.anim.heldStowed || vis.rig.anim.swim) return false;
    // A replayed man's reload is the state his recording names, as far in as
    // he is (`SoldierActions.reload`).
    vis.rig.anim.reload(recordedAction(bot.recordedUpper), bot.recordedUpperAt ?? 0);
    return true;
  };

  /** A replayed man's recorded reload run past the reload drawn: its next
   *  cycle, `into` seconds into the run and `left` before it ends
   *  (`SoldierActions.reloadAgain`). The seconds into the cycle it went in
   *  at, or null. */
  botBodies.botReloadAgain = (bot, into, left) => {
    const vis = botVisuals.get(bot?.playerId);
    if (!vis?.rig?.anim || bot.vehicle) return null;
    const held = bot.weaponAi?.name ?? null;
    if (held && vis.weapon && held.toLowerCase() !== vis.weapon.toLowerCase()) return null;
    return vis.rig.anim.reloadAgain(recordedAction(bot.recordedUpper), into, left);
  };

  /** A replayed man back in the client's scope: his torso drops what it was
   *  playing out when he left (`SoldierActions.rejoin`). */
  botBodies.botRejoin = (bot) => {
    const vis = botVisuals.get(bot?.playerId);
    if (!vis?.rig?.anim) return false;
    vis.rig.anim.rejoin();
    return true;
  };

  /** The bot's magazine for the weapon in his hands (`bot-referee.js`
   *  `magazineTick`): a reload that has just begun starts the torso's -- the
   *  clock coming off zero, or starting over (a fresh magazine change begun
   *  on the frame the last one ended). */
  function watchReload(vis, bot) {
    const name = bot.weaponAi?.name ?? null;
    const mag = name ? bot._mags?.get?.(name) : null;
    const left = mag && mag.reloadLeft > 0 ? mag.reloadLeft : 0;
    const began = left > 0 && (!vis.reloading || left > vis.reloadLeft + 1e-6);
    if (began && (!vis.weapon || name.toLowerCase() === vis.weapon.toLowerCase())) {
      vis.rig.anim?.reload();
    }
    vis.reloading = left > 0;
    vis.reloadLeft = left;
  }

  // --- corpses ----------------------------------------------------------------

  /** Bodies left behind: `{ name, family, scene, mixer, ttl, anchor, dispose }`.
   *  The human's seated corpse (`seat-pose.js`) joins the same list through
   *  `addCorpse`, so one clock runs every body down. */
  const corpses = [];
  botBodies.addCorpse = corpse => { corpses.push(corpse); };
  /** The scene of the latest body `playerId` left that still lies, or null
   *  (a replay's death cam frames it, replay-bodies.js `pelvisOf`). */
  botBodies.corpseOf = playerId => {
    for (let i = corpses.length - 1; i >= 0; i--) if (corpses[i].name === playerId) return corpses[i].scene;
    return null;
  };
  /**
   * `playerId` shouted on foot: the hand sign over their left arm
   * (`hand-sign.js`; `sign` a name of `HAND_SIGNS` or its number). Nothing
   * in a seat, dead, in the water, or in a tree that bakes no signs. True
   * when the body took it.
   */
  botBodies.botHandSign = (playerId, sign) => {
    let vis = botVisuals.get(playerId);
    if (!vis) for (const v of botVisuals.values()) if (v.pid === playerId) { vis = v; break; }
    const rig = vis?.rig;
    if (!rig?.sign || vis.seat || rig.anim?.dead || rig.anim?.swim || rig.anim?.held) return false;
    return rig.sign.play(sign);
  };

  /** `playerId` shouted on foot: the line's lip-sync symbols on their face
   *  (`soldier-face.js`), where the animated head is the one drawn. */
  botBodies.botLipSync = (playerId, symbols) => {
    let vis = botVisuals.get(playerId);
    if (!vis) for (const v of botVisuals.values()) if (v.pid === playerId) { vis = v; break; }
    if (!vis?.rig?.face || vis.seat || vis.rig.anim?.dead) return false;
    return vis.rig.face.speak(symbols);
  };

  /** Take one body away now (a replay's recorded DestroyObject for it). */
  botBodies.disposeCorpse = scene => {
    const i = corpses.findIndex(c => c.scene === scene);
    if (i < 0) return;
    corpses[i].dispose();
    corpses.splice(i, 1);
  };

  /**
   * A body laid already lying, by no death this page watched: a replay's seek
   * onto bodies that are down, or a body the recording first scopes in after
   * its man is back (`replay-bodies.js` `lyingBodies`). `spec`: `name` (the
   * corpse list's, as `killBot` names his), `team`, `soldierTemplate`, `kit`,
   * `weapon`; `x`, `y`, `z`, `yaw` (his feet, the renderer's yaw) for a body
   * on the ground, or `seat` (`{ seatInfo, rootId }`) for one left in his
   * seat (DIE-11); `family`, the death to hold, else the one the engine
   * picks for `stance` (or the seat's). The death is held at its clip's end.
   * It lies until `disposeCorpse`, or `ttl` seconds. Returns the body's
   * group at once (empty until its figure has loaded).
   */
  botBodies.layCorpse = (spec = {}) => {
    const team = spec.team ?? 2;
    const group = new THREE.Group();
    group.name = `corpse ${spec.name ?? ''}`;
    botBodies.ensureRoot();
    botBodies.botRoot.add(group);
    const corpse = { name: spec.name, family: null, scene: group, mixer: null,
                     ttl: spec.ttl ?? Infinity, anchor: null, step: () => {}, gone: false,
                     dispose: () => {
                       corpse.gone = true;
                       corpse.release?.();
                       group.parent?.remove(group);
                     } };
    corpses.push(corpse);
    const soldierName = spec.soldierTemplate ?? soldierFor(team);
    const weapon = spec.weapon ?? BOT_WEAPON;
    const family = spec.family ?? deathFamily({ seated: !!spec.seat, stance: spec.stance ?? 'stand' });
    const settle = (step) => { for (let i = 0; i < CORPSE_SETTLE_STEPS; i++) step(0.1); };
    if (spec.seat) {
      Promise.resolve(botGaitClips(weapon)).then(clips => seatBodies.load(soldierName, spec.seat.seatInfo,
        { dieClips: clips ?? [], rootId: spec.seat.rootId ?? null, kit: spec.kit ?? null })).then(sb => {
        if (!sb) return;
        if (corpse.gone) { disposeSeat(sb); return; }
        seatBodies.slump(sb);
        settle(dt => sb.mixer.update(dt));
        sb.scene.visible = true;
        sb.scene.position.set(0, 0, 0);
        sb.scene.quaternion.identity();
        group.add(sb.scene);
        corpse.family = 'dieInVehicle';
        corpse.mixer = sb.mixer;
        corpse.anchor = sb.anchor;
        corpse.step = dt => sb.mixer.update(dt);
        corpse.release = () => disposeSeat(sb);
      }).catch(err => console.warn(`seat corpse ${spec.name}:`, err));
      return group;
    }
    group.position.set(spec.x ?? 0, spec.y ?? 0, spec.z ?? 0);
    _yawEuler.y = spec.yaw ?? 0;
    group.quaternion.setFromEuler(_yawEuler);
    (async () => {
      const tries = outfitCandidates({
        levelSoldier: soldierName, fallbackSoldier: BOT_SOLDIER[team] ?? BOT_SOLDIER[2],
        primary: weapon, pistol: BOT_WEAPON,
      });
      let pair = null, held = null, worn = null;
      for (const [soldier, item] of tries) {
        pair = await botPosePair(soldier, item);
        if (pair) { held = item; worn = soldier; break; }
      }
      if (!pair || corpse.gone) return;
      const [gaits, stateMachine] = await Promise.all([botGaitClips(held), page.footStateMachine?.() ?? null]);
      if (corpse.gone) return;
      const scene = skeletonClone(pair.scene);
      page.bindDynamicShading(scene);
      const rig = buildHalfBodyRig(scene, gaits, held, stateMachine, worn, spec.name) ?? buildStillRig(scene, pair.animations, gaits);
      const played = resolveDeathFamily(family, f => rig.hasDeath(f));
      if (!played) { page.disposeFootBodyScene(scene); return; }
      if (rig.anim) rig.anim.die(CORPSE_CLIPS[played].lower, CORPSE_CLIPS[played].upper);
      else playFamily(rig, played);
      settle(dt => rig.step({}, dt));
      const weaponNode = weaponNodeOf(scene, pair.weaponName ?? held);
      if (weaponNode) weaponNode.visible = false;   // `c_AsmHideWeapon`
      // Dressed before he is laid: a corpse put down bare and dressed after
      // lies helmetless for the frames the parts take to load.
      try {
        await page.soldierDress?.dress(scene, spec.kit ?? null, () => !corpse.gone);
      } catch (err) {
        console.warn(`corpse kit ${spec.name}:`, err);
      }
      if (corpse.gone) { page.disposeFootBodyScene(scene); return; }
      group.add(scene);
      corpse.family = played;
      corpse.mixer = rig.mixer;
      corpse.step = dt => rig.step({}, dt);
      corpse.release = () => { rig.mixer.stopAllAction(); page.disposeFootBodyScene(scene); };
    })().catch(err => console.warn(`corpse ${spec.name}:`, err));
    return group;
  };

  /**
   * The bot has just died: pick the engine's death and leave the body playing
   * it. `opts.seated` is whether he died in his seat (`referee.damageLanded`);
   * `opts.family`, a death the engine is known to have chosen (a replay's
   * recorded die state), is played instead of choosing one. `opts.ttl`, the
   * seconds the body lies, in place of the corpse clock (a replay whose
   * recording says when the server destroys it passes Infinity and calls
   * `disposeCorpse`).
   * The bot's own visual is rebuilt for the respawn, so the corpse keeps its
   * full `CORPSE_SECONDS` however soon he is back.
   */
  botBodies.killBot = (bot, opts = {}) => {
    const vis = botVisuals.get(bot.playerId);
    if (!vis) return null;
    const soldier = page.world?.player(bot.playerId)?.soldier ?? null;
    const family = opts.family ?? deathFamily({
      seated: !!opts.seated,
      parachuteOpen: !!soldier?.chute?.open,
      swimming: !!soldier?.swim?.swimming,
      freeFall: soldier?.chute?.state === PARA_FALLING,
      stance: soldier?.stance ?? bot.stance ?? 'stand',
      hit: page.world?.armorOf(bot.playerId)?.lastHit ?? null,
      yaw: vis.yawCur,
    });
    vis.group.visible = false;
    if (vis.canopy) vis.canopy.scene.visible = false;

    if (family === 'dieInVehicle') {
      const seat = vis.seat;
      vis.seat = null;
      vis.seatLoading = null;
      if (!seat) return family;
      seatBodies.slump(seat);
      corpses.push({ name: bot.playerId, family, scene: seat.scene, mixer: seat.mixer,
                     ttl: opts.ttl ?? corpseSeconds(page.soldierBody), anchor: seat.anchor,
                     dispose: () => disposeSeat(seat) });
      return family;
    }

    disposeSeat(vis.seat);
    vis.seat = null;
    const played = vis.rig ? resolveDeathFamily(family, f => vis.rig.hasDeath(f)) : null;
    if (!played) return family;
    // The body stays where it was drawn, on the heading it fell on; the group
    // goes to the corpse list and the bot gets a fresh one for the respawn.
    // The half-body rig carries the fall in from wherever the bones stood
    // (`setMorphFactor 20` on the die states), the still rig cuts to it.
    const { group, rig } = vis;
    if (rig.anim) {
      rig.dieFromDrawn(CORPSE_CLIPS[played], () => {
        if (vis.aimBend) unbendTorso(vis.aimBend.bone, vis.aimBend);
        if (vis.strafeLean) unleanBody(vis.strafeLean);
      });
    } else playFamily(rig, played);
    if (rig.weaponNode) rig.weaponNode.visible = false;   // `c_AsmHideWeapon`
    vis.group.visible = true;
    rig.scene.visible = true;   // a body culled out of the last frame's view falls in view
    // A man the blast that killed him has thrown is still flying: his body is
    // stepped until he respawns, and its `Knockback` takes the corpse through
    // the dead flight to the landing it holds (`knockback.js`, KNOCK-1/2).
    const thrown = { body: soldier?.body ?? null, family: null, flying: !!soldier?.body?.knockback };
    corpses.push({ name: bot.playerId, family: played, scene: group, mixer: rig.mixer,
                   step: dt => { followThrow(thrown, group, rig); rig.step({}, dt); },
                   ttl: opts.ttl ?? corpseSeconds(page.soldierBody), anchor: null,
                   dispose: () => {
                     rig.mixer.stopAllAction();
                     botBodies.botRoot.remove(group);
                     page.disposeFootBodyScene(rig.scene);
                   } });
    removeCanopy(vis);
    botVisuals.delete(bot.playerId);
    ensureBotVisual(bot);
    return played;
  };

  /** The still rig's family for an explosion state: its own key, but the two
   *  dead landings are corpses (`CORPSE_CLIPS`, `EXPLOSION_DEATHS`). */
  const STILL_EXPLOSION_FAMILY = Object.freeze({
    landFront: 'explosionLandFront', landBack: 'explosionLandBack',
  });

  /**
   * A corpse a blast has thrown, every frame until his body is put back on a
   * flag: drawn where the body is (it is stepped dead until the respawn, and
   * the push is still in it), in whichever explosion state its `Knockback`
   * holds -- the dead flight, a bounce off a wall, then the landing a corpse
   * holds for the rest of its time (KNOCK-1, KNOCK-2). A push too weak to
   * throw him moves him in his death clip, as the engine's corpse is moved.
   * A respawn resets the machine (`SoldierBody.place`), and the corpse stays
   * where it last lay.
   */
  function followThrow(thrown, group, rig) {
    if (!thrown.flying) return;
    const body = thrown.body;
    const kb = body?.knockback;
    if (!kb?.stamped) { thrown.flying = false; return; }
    const family = kb.family;
    if (family && family !== thrown.family) {
      thrown.family = family;
      const pair = EXPLOSION_CLIPS[family];
      if (rig.anim) rig.anim.die(pair.lower, pair.upper);
      else {
        const still = STILL_EXPLOSION_FAMILY[family] ?? family;
        if (rig.families[still]) playFamily(rig, still);
      }
    }
    const p = body.position, q = body.previous;
    const a = Number.isFinite(page.presentAlpha) ? page.presentAlpha : 1;
    group.position.set(q.x + (p.x - q.x) * a, q.y + (p.y - q.y) * a, q.z + (p.z - q.z) * a);
  }

  // --- the canopy ---------------------------------------------------------

  /** The canopy asset once it is in (`page.canopyAsset`, one load for the
   *  page), shared by every body. It is asked for with the first body drawn,
   *  so a man first seen with his chute already opening (a replay joined
   *  under a canopy: `Lb_ParachuteOpen` with no fall before it) has his
   *  canopy on that very frame. */
  let canopyReady = null;
  let canopyAsked = false;
  function askCanopy() {
    if (canopyAsked || !page.canopyAsset) return;
    canopyAsked = true;
    Promise.resolve(page.canopyAsset()).then(asset => { canopyReady = asset ?? null; },
      err => console.warn('bot canopy:', err));
  }

  /** The canopy asset, cloned for one soldier: its opening plays once and
   *  holds, its idle loops, both parked until `syncCanopy` picks one (the
   *  discipline `foot-body.js` keeps for the human's own). */
  function buildCanopy(asset) {
    const scene = skeletonClone(asset.scene);
    page.bindDynamicShading(scene);
    // The asset was painted for the level it loaded on and is kept for the
    // page; this copy wears the level it opens over (`level-skin.js`).
    void wearPagePaint(scene);
    scene.traverse(obj => { if (obj.isSkinnedMesh) obj.frustumCulled = false; });
    const mixer = new THREE.AnimationMixer(scene);
    const actions = {};
    for (const clip of asset.animations ?? []) {
      const a = mixer.clipAction(clip);
      if (clip.name === 'open') { a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; }
      else a.setLoop(THREE.LoopRepeat, Infinity);
      a.play();
      a.setEffectiveWeight(0);
      a.paused = true;
      actions[clip.name] = a;
    }
    scene.visible = false;
    botBodies.botRoot?.add(scene);
    const attach = Array.isArray(asset.attach) && asset.attach.length === 3 ? asset.attach : [0, 0.3, 0];
    return { scene, mixer, actions, attach, want: null };
  }

  /** A soldier's canopy, gone with his body. The clone shares the cached
   *  asset's geometry, which stays for the next one. */
  function removeCanopy(vis) {
    const c = vis?.canopy;
    if (!c) return;
    c.mixer.stopAllAction();
    botBodies.botRoot?.remove(c.scene);
    vis.canopy = null;
  }

  /**
   * The canopy over a soldier whose chute is open: the `Parachute` child
   * every soldier template carries (`addTemplate Parachute` at `0/0.3/0` in
   * `CommonSoldierData.inc`, `parachute.canopy.glb`), drawn only while the
   * chute is carrying him -- state bit `0x10`, set and cleared by
   * `setIsParachuting` (`0x08276f90`), the page's `Parachute.open` -- and
   * playing its opening while his legs play `Lb_ParachuteOpen`, its idle
   * after (`knockback.js` `canopyClipFor`), each by the state his legs are
   * in, whatever came before. The offset is from his origin, a metre over
   * the feet the body is drawn at (`soldier-body.js` `canopyPosition`, the
   * human's canopy's place too).
   */
  function syncCanopy(vis, bot, held, dt) {
    const soldier = page.world?.player(bot.playerId)?.soldier;
    const clip = canopyClipFor(Boolean(soldier?.chute?.open), held?.lower ?? null);
    if (!vis.canopy) {
      askCanopy();
      if (!clip || !canopyReady) return;
      vis.canopy = buildCanopy(canopyReady);
    }
    const c = vis.canopy;
    c.scene.visible = Boolean(clip) && vis.group.visible;
    if (!clip) {
      c.want = null;
      return;
    }
    const p = vis.group.position;
    canopyPosition(p.x, p.y, p.z, c.attach, c.scene.position);
    c.scene.quaternion.copy(vis.group.quaternion);
    if (clip !== c.want) {
      c.want = clip;
      for (const [name, a] of Object.entries(c.actions)) {
        a.setEffectiveWeight(name === clip ? 1 : 0);
        if (name === clip) { a.paused = false; a.reset(); a.play(); }
      }
    }
    c.mixer.update(dt);
  }

  /** The seat anchors a live occupant holds this frame, whose corpse must go:
   *  a new man in the seat is where the old one slumped. */
  function occupiedAnchors() {
    const held = new Set();
    for (const handle of page.vehicles?.seated?.values?.() ?? []) {
      const anchor = seatAnchor(handle.seatInfo(handle.seatId));
      if (anchor) held.add(anchor);
    }
    return held;
  }

  function stepCorpses(dt) {
    if (!corpses.length) return;
    const held = occupiedAnchors();
    for (let i = corpses.length - 1; i >= 0; i--) {
      const c = corpses[i];
      c.ttl -= dt;
      if (c.ttl <= 0 || (c.anchor && held.has(c.anchor))) {
        c.dispose();
        corpses.splice(i, 1);
        continue;
      }
      if (c.anchor) {
        c.anchor.getWorldPosition(c.scene.position);
        c.anchor.getWorldQuaternion(c.scene.quaternion);
      }
      if (c.step) c.step(dt);
      else c.mixer.update(dt);
    }
  }

  function updateBotVisuals(dt) {
    stepCorpses(dt);
    if (!page.bots.length) return;
    // The camera's frustum as it stood last frame (the cameras are placed
    // after the simulation this runs in); `BOT_CULL_RADIUS` carries the margin.
    // A replay places its camera before it draws (replay.js `update`).
    // The rig's skinned meshes are `frustumCulled = false` (pose-compose.js:
    // a posed body leaves its bind-pose sphere), so without this every bot on
    // the level is drawn every frame -- his skeleton composed, his bone
    // texture uploaded, his meshes drawn -- wherever the camera looks. The
    // body stays animated and `capsulesOf` keeps reading it; only the draw
    // is skipped (features/bot-fight-performance).
    const cam = page.camera;
    const cull = !!cam?.projectionMatrix;
    if (cull) {
      _cullMatrix.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      _cullFrustum.setFromProjectionMatrix(_cullMatrix);
      _cullSphere.radius = BOT_CULL_RADIUS;
    }
    for (const bot of page.bots) {
      const vis = botVisuals.get(bot.playerId);
      if (!vis?.rig) continue;
      // A replayed man's torso bend off before anything reads his bones: the
      // mixer, the morph, a swap of body (`followHeld` copies the bones) or his
      // corpse (`replay-gait.js` `unbendTorso`).
      if (vis.aimBend) unbendTorso(vis.aimBend.bone, vis.aimBend);
      if (vis.strafeLean) unleanBody(vis.strafeLean);

      const pos = bot.getPosition();
      if (!pos || !Number.isFinite(pos[0])) continue;

      // A downed bot is his corpse until his respawn timer puts him back; a
      // seated one is drawn in his seat, where the seat draws anybody.
      if (page.world?.armorOf(bot.playerId)?.destroyed) {
        vis.group.visible = false;
        if (vis.canopy) vis.canopy.scene.visible = false;
        continue;
      }
      if (bot.vehicle) {
        vis.group.visible = false;
        if (vis.canopy) vis.canopy.scene.visible = false;
        vis.stanceEvents.length = 0;
        syncSeated(vis, bot, dt);
        continue;
      }
      if (vis.seat) { disposeSeat(vis.seat); vis.seat = null; }
      vis.seatLoading = null;
      // A replayed soldier's recording id, which a shout names him by.
      vis.pid = bot.pid;
      followHeld(vis, bot);

      vis.group.visible = true;
      // This frame's blend of the last two tick poses, the same `presentAlpha`
      // the local body and the driven vehicle draw at (`capturePresentationTick`).
      const fp = vis.feetPrev, fc = vis.feetCur;
      const a = vis.snapped ? page.presentAlpha : 1;
      vis.group.position.set(
        fp.x + (fc.x - fp.x) * a,
        fp.y + (fc.y - fp.y) * a,
        fp.z + (fc.z - fp.z) * a);

      // The body's yaw is the soldier's yaw and nothing else, exactly as the
      // local third-person body is drawn (`footBody.scene.quaternion`, the
      // "three placement facts" comment): the pose glb is built in the page's
      // own forward convention. The baked half turn the remote renderer applies
      // to a wire pose does NOT belong here; with it in, a bot walked to its
      // objective facing the way it had come.
      const dyaw = wrapYaw(vis.yawCur - vis.yawPrev);
      const yaw = vis.yawPrev + dyaw * a;
      const q = vis.group.quaternion;
      _yawEuler.y = yaw;
      q.setFromEuler(_yawEuler);
      leanOnto(vis.group, vis.up);
      if (cull) {
        _cullSphere.center.set(vis.group.position.x, vis.group.position.y + BOT_CULL_UP, vis.group.position.z);
        vis.rig.scene.visible = _cullFrustum.intersectsSphere(_cullSphere);
      } else if (!vis.rig.scene.visible) {
        vis.rig.scene.visible = true;
      }

      // The gait speed from the drawn position's change, one pole.
      const drawn = vis.group.position;
      if (!vis.lastPos) vis.lastPos = [drawn.x, drawn.y, drawn.z];
      const dx = drawn.x - vis.lastPos[0];
      const dz = drawn.z - vis.lastPos[2];
      const speed = dt > 0 ? Math.hypot(dx, dz) / dt : 0;
      vis.lastSpeed = vis.lastSpeed + (speed - vis.lastSpeed) * Math.min(1, dt * 6);
      vis.lastPos[0] = drawn.x; vis.lastPos[1] = drawn.y; vis.lastPos[2] = drawn.z;

      // The gait family follows the bot's live speed and stance, the same rule
      // remote soldiers use (`remoteClipFamily`), resolved against what bound.
      // A replayed man's recording names the engine's own lower state, and
      // that is played instead wherever it names a gait (`recordedGait`):
      // the speed is a guess at it, a beat late and unable to say backward.
      const stance = vis.stanceTick ?? bot.stance ?? 'stand';
      const bound = family => !!vis.rig.families[family];
      const recorded = recordedGait(bot.recordedLower);
      const gait = recorded ? resolveRemoteGait(recorded.family, bound)
        : botClipFamily(vis.lastSpeed, stance, bound);
      // A live body's own lower machine says what a recording would
      // (`remote-gait.js` `bodyLowerState`, `liveHalves`): the jump, the
      // backward run and the turn on the spot by name, a backward walk,
      // crouch-walk or crawl as its gait reversed.
      const live = bot.recordedLower !== undefined || !vis.rig.anim ? null
        : liveHalves(bodyLowerState(page.world?.player(bot.playerId)?.soldier?.body, stance),
                     gait, name => vis.rig.anim.rig.has(name));
      const reverse = (Boolean(recorded?.reverse) || Boolean(live?.reverse)) && MOVING_FAMILIES.has(gait);
      // In the water the swim state holds both halves instead: the bot's own
      // `SwimState` (`swim.js`, run by his soldier's body every tick off his
      // throttle) says which of the engine's five states he is in, and the
      // half-body machine enters it by name (`SoldierActions.followSwim`).
      const swim = swimPairOf(bot);
      const swimWant = swim ? swimFamilyOf(swim, vis.rig) : null;
      // Beside it, a blast's knockback or the parachute: his soldier says
      // which (`explosionClips`, a replayed man's recorded states; `chute`,
      // the `Parachute` every soldier of the page carries, whose own timers
      // run it), and the machine holds his legs in it, and his torso where
      // the state has one (`SoldierActions.followHeld`).
      const heldPair = swimWant ? null : heldPairOf(bot);
      const heldWant = heldPair ? heldFamilyOf(heldPair, vis.rig) : null;
      const held = heldWant ? {
        lower: heldPair.lower, upper: heldPair.upper ?? null,
        stowed: HELD_HIDES_WEAPON.has(heldPair.lower) || heldPair.stowed === true,
      } : null;
      vis.held = held;
      const want = swimWant ?? heldWant ?? gait;
      vis.want = want;
      // `c_AsmHideWeapon`: every lower swim state declares it, every lower
      // explosion state, and the parachute's fall and opening; the pose glb
      // welds the rifle to the hand whatever the clip does.
      if (vis.rig.weaponNode) vis.rig.weaponNode.visible = !swimWant && !held?.stowed;
      if (vis.rig.anim) {
        // The stance changes the ticks caught, in order: each starts the
        // engine's transition on both halves.
        for (const e of vis.stanceEvents) {
          vis.rig.anim.stanceChanged(e.from, e.to, {
            backward: e.backward,
            family: botClipFamily(0, e.to, family => !!vis.rig.families[family]),
            recorded: e.recorded,
            cut: e.cut,
            ready: e.ready,
          });
        }
        watchReload(vis, bot);
      }
      vis.stanceEvents.length = 0;
      // A replayed man's recorded states that have a clip of their own (the
      // jumps, the backward run, the draw): each half enters them by name
      // where this body carries them (`SoldierActions.followRecorded`), as
      // far in as the recording has been in them (`recordedLowerAt` /
      // `recordedUpperAt`, `replay-bodies.js`), so a body that loaded late
      // goes in where the recording stands. `action` is the torso action the
      // recording is in, for a body that has just taken over
      // (`SoldierActions.resumeRecorded`).
      const recordedStates = bot.recordedLower === undefined ? live : {
        lower: recordedClip(bot.recordedLower, 'lower'),
        upper: recordedClip(bot.recordedUpper, 'upper', vis.rig.weapon ?? vis.weapon),
        at: { lower: bot.recordedLowerAt ?? 0, upper: bot.recordedUpperAt ?? 0 },
        action: (() => {
          const name = recordedAction(bot.recordedUpper);
          return name ? { name, at: bot.recordedUpperAt ?? 0 } : null;
        })(),
      };
      vis.rig.step({ stance, family: want, trigger: !!bot.isFiring && !swimWant,
                     swim: swimWant ? swim : null, held, reverse,
                     recorded: recordedStates,
                     // The idle timers (ANIM-6): the relaxed stand and the
                     // torso's fidgets, on a live body.
                     idle: bot.recordedLower === undefined }, dt);
      // A replayed man's recorded aim (`replay-bodies.js` sets `bot.aim`,
      // `aimAt`): his torso turned and bent to it over the pose just drawn, as
      // his rounds and his camera are (`replay-gait.js` `bendTorso`). Play's
      // own bots carry none. Off in a blast's or the chute's held
      // pose; lying it bends by the lie limits (`drawnAimPitch`, ANIM-23).
      // His legs turned toward a strafe and his spine back to his aim
      // (`strafe-lean.js`, ledger ANIM-21), before the aim bend, which then
      // carries the pitch alone: the engine's lean takes the twist's place.
      // A swimmer leans too: updateAnimations (lnxded 0x0826e630) skips the
      // lean block (0x826ec59) only when +0x23c is past 100.0 and either
      // +0x268 is clear or he sits in a vehicle, and lays it on testing only
      // the lying flag 0x40 (the lie pitch limits). There is no swim test, so
      // a swimmer stroking sideways leans as a runner does (cfpgwfjku8,
      // ewz7yresu5). A held pose (a blast, the chute) still holds square.
      let aim = bot.aim;
      if (bot.strafeLean !== undefined) {
        if (vis.strafeLean?.scene !== vis.rig.scene) vis.strafeLean = makeStrafeLean(vis.rig.scene);
        leanBody(vis.strafeLean, vis.group, heldWant ? 0 : bot.strafeLean);
        if (vis.strafeLean.value && aim) aim = { ...aim, twist: 0 };
      }
      if (bot.aim !== undefined) {
        if (vis.aimBend?.rig !== vis.rig) {
          const bone = findBone(vis.rig.scene, TORSO_ROOT_BONE);
          vis.aimBend = Object.assign(makeAimBend(), { rig: vis.rig, bone });
        }
        // Lying takes the template's lie pitch limits (ANIM-23). A swimmer bends too: the engine's bend is off only under
        // state flag 0x4 (`BFSoldier::updateAnimations` 0x0826e691), and the swim states carry 0x2 | 0x8, so looking down puts
        // his head under the water.
        bendTorso(vis.aimBend.bone, vis.aimBend, vis.group, aim,
          Boolean(aim) && stanceBends(stance) && !heldWant, dt, stance);
      }
      syncCanopy(vis, bot, heldPair, dt);
    }
  }

  /** The swim state's clip pair for `bot`'s soldier this tick, or null dry. */
  function swimPairOf(bot) {
    const soldier = page.world?.player(bot.playerId)?.soldier;
    return soldier?.swimClips?.(false) ?? null;
  }

  /** The whole-body pair a blast, the parachute or a ladder holds `bot`'s
   *  soldier in this tick, `{ lower, upper }` by the engine's state names, or null: a
   *  replayed man's recorded states, else the page's own -- his body's
   *  `Knockback` (`knockback.js`, the flight a blast threw him into, the
   *  survive landing and the get-up), then his `Parachute`, then the ladder
   *  he climbs (`climbClips`, a replayed man's recorded climb states). */
  function heldPairOf(bot) {
    const soldier = page.world?.player(bot.playerId)?.soldier;
    return soldier?.explosionClips?.(false) ?? soldier?.body?.knockback?.clips?.()
      ?? soldier?.chute?.clips?.(false) ?? soldier?.climbClips?.() ?? null;
  }

  /** What the rig plays for a held pair, when it can: the lower state's own
   *  name on the half-body rig (its torso's base stays the standing one), the
   *  pair's family on the still rig. Null when the tree has no clip of it (a
   *  tree published before `explosion.gait.glb`), which leaves him on his
   *  gait. */
  function heldFamilyOf(pair, rig) {
    if (rig.kind === 'halves') return rig.actions.has(pair.lower) ? pair.lower : null;
    const family = HELD_FAMILY.get(pair.lower);
    return family && rig.families[family] ? family : null;
  }

  /** The swim family `pair` is, when this rig can draw it; null when it cannot
   *  (a tree published before `swim.gait.glb`), which leaves him on his gait. */
  function swimFamilyOf(pair, rig) {
    const family = Object.keys(SWIM_CLIPS).find(f => SWIM_CLIPS[f].lower === pair.lower);
    if (!family) return null;
    if (rig.kind === 'halves') {
      return rig.actions.has(pair.lower) && rig.actions.has(pair.upper) ? family : null;
    }
    return rig.families[family] ? family : null;
  }

  /** Wrap to [-pi, pi], for the yaw blend between two tick poses. */
  function wrapYaw(a) {
    return Math.atan2(Math.sin(a), Math.cos(a));
  }

  /**
   * Per world tick, from `capturePresentationTick`: every bot's finished tick
   * pose becomes `feetCur`/`yawCur`, and the previous one `feetPrev`/`yawPrev`,
   * so `updateBotVisuals` can blend by the frame's alpha. A bot that has just
   * (re)spawned snaps rather than sliding across the level from its last
   * position.
   *
   * The stance is read here too, at the tick that changed it: `soldier.js`
   * `#applyStance` decides a stand-to-prone is the dive (`setStateSpeed 6`)
   * unless the forward input was negative, and the body's `stateSpeed` still
   * says which on the tick it happened.
   */
  function captureBotPresentationTick(snap) {
    if (!page.bots?.length) return;
    for (const bot of page.bots) {
      const vis = botVisuals.get(bot.playerId);
      if (!vis) continue;
      const s = page.world?.player(bot.playerId)?.soldier;
      if (!s) continue;
      const c = vis.feetCur, p = vis.feetPrev;
      const jump = vis.snapped && Math.hypot(s.x - c.x, s.z - c.z) > 8;
      if (vis.snapped && !snap && !jump) {
        p.x = c.x; p.y = c.y; p.z = c.z;
        vis.yawPrev = vis.yawCur;
      }
      c.x = s.x; c.y = s.y; c.z = s.z;
      vis.yawCur = s.yaw;
      // His lean onto a slope while he lies (`walking-body.js` `up`, PHY-38).
      const u = s.body?.up;
      vis.up = u ? { x: u.x, y: u.y, z: u.z } : null;
      if (!vis.snapped || snap || jump) {
        p.x = c.x; p.y = c.y; p.z = c.z;
        vis.yawPrev = vis.yawCur;
      }
      vis.snapped = true;

      const stance = s.stance ?? 'stand';
      // A replayed man's recorded lower state starts the chain on the tick
      // the engine entered it, the dive told from the plain lie-down by the
      // state itself (`recordedStanceEntry`); the stance flag then only
      // starts one the recording skipped (a 30 Hz row can miss
      // `Lb_StandToCrouch`, a twelfth of a second). The page's bots have no
      // recorded state, and read the flag and their body's `stateSpeed`.
      // Nor does the flag start one while his legs are in a recorded
      // transition: its flags are the chain's own (`Lb_LieToStand` still
      // lies), which its state has started already. Read as a change, a
      // get-up written twice dived him in between (Midway 6zndpju5tv pid 48
      // at 647.08 s) and one out of a jump lay down first (Cassino
      // qya2pg7ubh pid 33 at 469.20 s).
      const lower = bot.recordedLower;
      if (lower !== undefined) {
        if (lower !== vis.recordedLower) {
          const entry = vis.recordedLower !== undefined && !snap && !jump
            ? recordedStanceEntry(lower, vis.recordedLower) : null;
          if (entry) {
            // A torso the recording keeps in an action (a fire, a flinch)
            // through the change takes no transition (`ready` false): the
            // recorded fire state runs on through 2,428 of the 48
            // recordings' stance entries. Aberdeen 9qua8a26aj pid 4 fires
            // his No4 at 146.56 s and crouches, strafes, stands and jumps
            // under `Ub_FireNo4` to 147.53 s; the crouch cut the fire.
            const busy = Boolean(recordedAction(bot.recordedUpper));
            vis.stanceEvents.push({ from: entry.from, to: entry.to, backward: entry.backward, recorded: true,
                                    ...(busy ? { ready: false } : {}) });
            vis.recordedPose = entry.to;
          } else if (vis.recordedLower !== undefined && !snap && !jump) {
            // A lie-down left before he lay (`recordedDiveLeft`): no get-up.
            const left = recordedDiveLeft(lower, vis.recordedLower);
            if (left) {
              vis.stanceEvents.push({ from: vis.recordedPose ?? 'prone', to: left, recorded: true, cut: true });
              vis.recordedPose = left;
            }
          }
          vis.recordedLower = lower;
        }
        if (snap || jump) vis.recordedPose = stance;
      }
      if (vis.stanceTick && stance !== vis.stanceTick && !snap && !jump
          && (lower === undefined || (stance !== vis.recordedPose && !recordedStanceEntry(lower)))) {
        const dive = lower === undefined ? (s.body?.stateSpeed ?? 1) > 1
          : !/backward$/i.test(vis.recordedBefore ?? '');
        vis.stanceEvents.push({
          from: vis.stanceTick, to: stance,
          backward: vis.stanceTick === 'stand' && stance === 'prone' && !dive,
          // The torso's gate (BODY-2) on the tick the stance changed: a page
          // bot's weapon timers; a replayed man's torso is his recording's.
          ...(lower === undefined ? { ready: botWeaponReady(bot) } : {}),
        });
        if (lower !== undefined) vis.recordedPose = stance;
      }
      if (lower !== undefined) vis.recordedBefore = lower;
      vis.stanceTick = stance;
    }
  }

  /** One bot's body, gone (his corpses stay): a recorded player who came back
   *  in another kit gets a fresh one from `ensureBotVisual`. */
  function disposeBotVisual(playerId) {
    const vis = botVisuals.get(playerId);
    if (!vis) return;
    botBodies.botRoot?.remove(vis.group);
    if (vis.rig?.scene) page.disposeFootBodyScene(vis.rig.scene);
    disposeSeat(vis.seat);
    removeCanopy(vis);
    botVisuals.delete(playerId);
  }

  function disposeBotVisuals() {
    for (const vis of botVisuals.values()) {
      botBodies.botRoot.remove(vis.group);
      if (vis.rig?.scene) page.disposeFootBodyScene(vis.rig.scene);
      disposeSeat(vis.seat);
      removeCanopy(vis);
    }
    botVisuals.clear();
    disposeCorpses();
  }

  /** Every corpse gone, the living left standing: a round replay's drag
   *  along its timeline moves its men rather than building them again at
   *  every step (replay-bodies.js `jump`). */
  function disposeCorpses() {
    for (const c of corpses) c.dispose();
    corpses.length = 0;
  }

  /** What is drawn, for `window.__botBodies`. */
  function debug() {
    return {
      live: [...botVisuals.values()].map(vis => ({
        id: vis.bot?.playerId ?? null, visible: vis.group.visible, want: vis.want,
        soldier: vis.soldierName, weapon: vis.weapon, kit: vis.kit,
        rig: vis.rig?.kind ?? null,
        lower: vis.rig?.anim?.lower.name ?? null, upper: vis.rig?.anim?.upper.name ?? null,
        // The hand sign over the left arm (`hand-sign.js`), while one plays.
        sign: vis.rig?.sign?.playing ?? null,
        // The face state, while the animated head is drawn (`soldier-face.js`).
        face: vis.rig?.face?.playing ?? null,
        held: vis.held, weaponShown: vis.rig?.weaponNode ? vis.rig.weaponNode.visible : null,
        canopy: vis.canopy?.scene.visible ? vis.canopy.want : null,
        stance: vis.stanceTick, shots: vis.shots, reloading: vis.reloading,
        aimBend: vis.aimBend ? { weight: vis.aimBend.weight, worn: vis.aimBend.worn, bone: !!vis.aimBend.bone } : null,
        worn: vis.rig ? wornSlots(vis.rig.scene) : {},
        seated: !!vis.seat, seatVisible: !!vis.seat?.scene.visible,
        seatWorn: vis.seat ? wornSlots(vis.seat.scene) : null,
        seatBody: vis.seat?.body ?? null,
      })),
      corpses: corpses.map(c => ({
        name: c.name, family: c.family, ttl: +c.ttl.toFixed(2), seated: !!c.anchor,
        worn: wornSlots(c.scene),
        at: c.scene.getWorldPosition(new THREE.Vector3()).toArray().map(v => +v.toFixed(2)),
      })),
    };
  }

  Object.assign(botBodies, {
    botVisuals,
    debug,
    captureBotPresentationTick,
    disposeBotVisual,
    disposeBotVisuals,
    disposeCorpses,
    ensureBotVisual,
    updateBotVisuals,
    repinSeatBodies,
  });
  return botBodies;
}
