// The P2 remote renderer: the replay renderer with a live feed. Everything
// replay.js draws a recording, this module draws from the room's snapshots —
// remote soldiers as pose-pair rigs, remote-driven vehicles as template
// replicas, seated soldiers parented into their vehicle's seat node — with
// the engine's ghost law (netcode.md §4, P-2, P-6..P-9): records at the
// connection's 20 Hz, drawn 100 ms behind the client's tick clock from a
// 16-record history and run on past the newest for up to 1.2 s, which
// `netcode-client.js` and `net-relay.js` (ghost-draw.js) work out and this
// module draws.
//
// The layout mirrors replay.js's own pieces on purpose: the model URL law,
// the pose-pair URL law, the gaits manifest, the baked 180-degree soldier
// flip, the vehicle shading — so a bug in one can be checked against the
// other. The two renderers are deliberately not the same code (a recording
// is seekable and immutable; a room is live), so the recording renderer
// stays untouched.
//
// What is NOT here, and why: remote turret traverse and aim rigs (P4 feel),
// remote shot sound (P4), name labels (P4), and any correction of the local
// player (P4). A hull's damage, wreck and respawn are drawn on the page's own
// copy of it, from the room's rows (`net-room.js`, `server/room-pads.mjs`),
// not on a replica, which stands only while a remote drives.

import * as THREE from 'three';
import { clone as skeletonClone } from './vendor/utils/SkeletonUtils.js';
import { rigCapsules } from './rig-capsules.js';
import { setReplayPropellerIdle } from './replay.js';
import { surveyVehicle } from './seats.js';
import { BANDS as FAMILY_BANDS, FAMILY_CLIPS, LIVE_CLIPS, drawnAimPitch, liveFamily, remoteClipFamily } from './remote-gait.js';
import { HandSignOverlay } from './hand-sign.js';
import { attachSoldierFace, familyFaceStates } from './soldier-face.js';
import { findBone } from './pose-compose.js';
import { noteRest } from './rest-pose.js';
import { loadFirst } from './pose-bases.js';
import { DIE_CLIPS, corpseSeconds, deathFamily, resolveDeathFamily } from './soldier-death.js';
import { createSeatBodies } from './seat-body.js';
import { createPoseComposer } from './pose-compose.js';
import { SWIM_CLIPS, switchFamily } from './swim.js';
import { IdleClock, bundleClips } from './soldier-actions.js';
import { EXPLOSION_CLIPS } from './knockback.js';
import { weaponNodeOf } from './soldier-dress.js';
import { outfitCandidates } from './kit-graft.js';
import { byName, modelFileStem } from './model-file.js';
import { wearPagePaint } from './level-skin.js';
import { motionBetween, scrollBeltsByMotion } from './track-scroll.js';
import { stripSpawnedCraft } from './spawned-craft.js';

// The engine's team numbering (AXIS = 1, ALLIED = 2), and the soldier pose
// pair each team's placeholder gets. The pair's weapon is the recording
// renderer's own fallback (replay.js's placeholderWeaponFor), so a remote's
// rig binds the same assets both renderers agree on.
const TEAM_SOLDIER = { 1: 'GermanSoldier', 2: 'USMarineSoldier' };
const PLACEHOLDER_WEAPON = 'Colt';

// The soldier model's root carries a baked 180-degree turn a vehicle's root
// does not (replay.js §place, measured exactly 180.00 degrees off at spawn
// instants): the body quaternion multiplies this before the pose rig sits.
export const SOLDIER_YAW_FLIP = new THREE.Quaternion(0, 1, 0, 0);

/**
 * A hull's turning parts (a turret's traverse, a gun's elevation), when the
 * client carries them (the relay's j rows): each part's rotation relative
 * to the root, already in the page's frame, put on the node of the same name
 * -- replay-hulls.js `applyJoints`' law, without its position tie-break (a
 * hull here has one node of each name). `v` is anything with a `group` to
 * turn parts of: a replica here, a server entity (`server-entities.js`); the
 * node index is cached on it as `jointNodes`.
 */
const _jointWorld = new THREE.Quaternion();
const _jointParent = new THREE.Quaternion();
export function applyJoints(v, joints) {
  if (!v.jointNodes) {
    v.jointNodes = new Map();
    v.group.traverse(obj => {
      const name = String(obj.name || '').replace(/_\d+$/, '').toLowerCase();
      if (name && obj !== v.group && !v.jointNodes.has(name)) v.jointNodes.set(name, obj);
    });
  }
  v.group.updateMatrixWorld(true);
  // Outer parts first: a gun base rides the tower.
  for (const j of joints) {
    const node = v.jointNodes.get(String(j.name).toLowerCase());
    if (!node?.parent) continue;
    // Its authored rest, before the first write: an aim rig built on this
    // node later measures from it (`rest-pose.js`).
    noteRest(node);
    _jointWorld.set(j.q[0], j.q[1], j.q[2], j.q[3]).premultiply(v.group.quaternion);
    node.parent.getWorldQuaternion(_jointParent);
    node.quaternion.copy(_jointParent.invert().multiply(_jointWorld));
    node.updateMatrixWorld(true);
  }
}

/**
 * The template's own root under a replica's wrapper group: the first node the
 * exporter stamped a template kind on (the vehicle's root
 * PlayerControlObject). The seat survey starts here, as the server's does
 * (`server/glb-tree.mjs` hands back the glb's one scene node), so that seat 0
 * is the hull's own seat on both sides. The wrapper itself when the glb
 * carries no stamped node.
 */
export function replicaHullRoot(group) {
  let found = null;
  group.traverse(obj => { if (!found && obj !== group && obj.userData?.templateKind) found = obj; });
  return found ?? group;
}

/**
 * The hulls the room's other players are seated in, by the rows of their
 * snapshot: the ones drawn as replicas, and so the ones whose level copy the
 * page stands down (`net-room.js` `remoteCrewedHulls`). One law for both, so
 * a hull is never drawn twice or not at all. `own` is the hull the page's own
 * player sits in, which is never a replica.
 */
export function heldHullIds(rows, own = null) {
  const ids = new Set();
  for (const p of rows) {
    if (p?.inVehicle && p.vehicleId && p.vehicleId !== own) ids.add(p.vehicleId);
  }
  return ids;
}

const rad = d => (d * Math.PI) / 180;

/** The flights a snapshot can name (`netcode.js` `FLIGHT_WIRE`). */
const FLIGHT_FAMILIES = ['flyForward', 'flyBackward'];

/** The alternate fire's torso states (`soldier-actions.js` `altFire`). */
/** How fast the drawn twist chases the register, a share of the gap a
 *  second: fast enough to read as his own turn, slow enough that the
 *  fold into the body as he steps off is a turn and not a snap. */
const TWIST_EASE_HZ = 12;

const STAB_CLIPS = ['Ub_AltFire', 'Ub_LieAltFire'];
/** A gun's fire and its magazine change, the same two pairs `foot-body.js`
 *  plays on the local soldier: the grip bundle's `Ub_Fire` / `Ub_LieFire`
 *  where it names no weapons (a named one is a knife's swing, `STAB_CLIPS`'
 *  business), and `Ub_StandReload` / `Ub_LieReload`. The engine declares no
 *  crouched fire or reload state, so a crouched man plays the standing one. */
const GUN_CLIPS = Object.freeze({
  fire: { stand: 'Ub_Fire', prone: 'Ub_LieFire' },
  reload: { stand: 'Ub_StandReload', prone: 'Ub_LieReload' },
});

/** The lower half each still stance's pose stands on (`gaits/lower.gait.glb`). */
const STILL_LOWER = Object.freeze({ stand: 'stand.lower', crouch: 'crouch.lower', prone: 'lie.lower' });

/**
 * ctx is the context map.html hands replay.js (scene, camera, loader, bust,
 * modelsBase, shadeModel) plus `onOccupyChange(vehicleId, occupied)`, which
 * the page wires to hide and restore its parked hulls. Returns a controller:
 *
 *   update(dt, client, nowMs) — per display frame, against the room client
 *   reset()                   — tear every replica down (leave/level change)
 */
export function createRemoteRenderer(ctx) {
  // --- asset caches (replay.js's URL laws, shared caches so both renderers
  //     never double-fetch) ---------------------------------------------------

  const modelCache = new Map();
  const gaitBundleCache = new Map();
  let gaitsManifestPromise = null;

  /** Remote soldiers' poses: the split tree's recipe + rig + weapon where the
   *  tree has them, the monolithic `.pose.glb` where it does not
   *  (`pose-compose.js`). The rigs and the weapons behind it are cached for
   *  the whole page, so this renderer and the recording one share them. */
  const poses = createPoseComposer({
    loader: ctx.loader,
    modelsBase: ctx.modelsBase,
    bust: ctx.bust,
    shade: scene => ctx.shadeModel?.(scene),
  });

  function model(name) {
    if (!modelCache.has(name)) {
      const url = `${ctx.modelsBase}/${modelFileStem(name)}.glb${ctx.bust()}`;
      // The level's own variant where the catalogue has one (a theatre skin,
      // `Sherman.Kasserine_Pass.glb`), found the way the level's pads find
      // theirs (`vehicle-wrecks.js` `modelUrls`), then the plain model.
      const urls = Promise.resolve(ctx.modelUrls?.(name)).catch(() => null)
        .then(found => [...(Array.isArray(found) ? found : []), url]);
      modelCache.set(name, urls.then(list => loadFirst(ctx.loader, list)).then(async gltf => {
        gltf.scene.traverse(obj => {
          const data = obj.userData || {};
          if (data.effect || data.projectileMesh || data.projectileTrail
              || data.collision || /collision/i.test(obj.name || '')) obj.visible = false;
        });
        // What the template's spawners field is the server's own objects,
        // each in the table under its own netId (`stripSpawnedCraft`).
        stripSpawnedCraft(gltf.scene);
        setReplayPropellerIdle(gltf.scene);
        await wearPagePaint(gltf.scene);
        ctx.shadeModel?.(gltf.scene);
        return gltf.scene;
      }).catch(() => null));
    }
    return modelCache.get(name);
  }

  function gaitsManifest() {
    if (!gaitsManifestPromise) {
      gaitsManifestPromise =
        fetch(`${ctx.modelsBase}/poses/gaits/gaits.json${ctx.bust()}`)
          .then(r => { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
          .catch(() => ({ lower: null, grips: {}, weaponGrip: {} }));
    }
    return gaitsManifestPromise;
  }

  function gaitBundle(relative) {
    if (!gaitBundleCache.has(relative)) {
      const url = `${ctx.modelsBase}/poses/${relative}${ctx.bust()}`;
      // Each clip carries its state as `clip.userData` (`bundleClips`): the
      // stab's `weapons`, who of the grip may play it.
      gaitBundleCache.set(relative, ctx.loader.loadAsync(url)
        .then(bundleClips)
        .catch(() => []));
    }
    return gaitBundleCache.get(relative);
  }

  async function gaitClipsFor(weapon) {
    const manifest = await gaitsManifest();
    const grip = byName(manifest.weaponGrip, weapon) ?? weapon;
    const gripPath = byName(manifest.grips, grip);
    if (!manifest.lower) return [];
    let upper = gripPath ? await gaitBundle(gripPath) : [];
    if ((!upper || !upper.length) && gripPath !== 'gaits/Colt.gait.glb') {
      upper = await gaitBundle('gaits/Colt.gait.glb');
    }
    const lower = await gaitBundle(manifest.lower);
    const die = manifest.die ? await gaitBundle(manifest.die) : [];
    // The swim states and the swim death, weapon-independent
    // (`gaits/swim.gait.glb`, every clip under `animations/3P_NoWeapon/`).
    const swim = manifest.swim ? await gaitBundle(manifest.swim) : [];
    // A blast's flights (`gaits/explosion.gait.glb`, `knockback.js`).
    const explosion = manifest.explosion ? await gaitBundle(manifest.explosion) : [];
    // The hand signs a shout plays (`gaits/handsign.gait.glb`, `hand-sign.js`).
    const signs = manifest.handsign ? await gaitBundle(manifest.handsign) : [];
    // The ladder's states (`gaits/climb.gait.glb`, `ladder-climb.js`).
    const climb = manifest.climb ? await gaitBundle(manifest.climb) : [];
    return [...lower, ...upper, ...die, ...swim, ...explosion, ...signs, ...climb];
  }

  function posePair(soldier, weapon) {
    return poses.pose(soldier, weapon);
  }

  /** A remote's figure, the way a bot's is chosen (`bot-visuals.js`): the
   *  level's soldier template for his side (`ctx.soldierTemplateFor`,
   *  Japanese on Wake's Axis) holding his kit's primary, the old team
   *  template and the pistol as fallbacks. His kit's worn parts (helmet,
   *  packs) are hung after the rig is built (`ctx.soldierDress`). */
  async function soldierAssets(team, kit, held = null) {
    const fallbackSoldier = TEAM_SOLDIER[team] ?? TEAM_SOLDIER[2];
    const tries = outfitCandidates({
      levelSoldier: ctx.soldierTemplateFor?.(team) ?? null, fallbackSoldier,
      // The grip is the weapon in his hands, not his kit's primary: a man
      // who switched to a grenade threw it out of his rifle (live, 2026-10-17).
      primary: held || (kit && ctx.kitPrimary?.(kit)) || PLACEHOLDER_WEAPON, pistol: PLACEHOLDER_WEAPON,
    });
    for (const [soldier, weapon] of tries) {
      const pair = await posePair(soldier, weapon);
      if (!pair) continue;
      const gaits = await gaitClipsFor(weapon);
      const soldierBody = (await gaitsManifest())?.soldierBody ?? null;
      return { pair, gaits, soldier, soldierBody, weapon };
    }
    return null;
  }

  // --- per-replica state ------------------------------------------------------

  const root = new THREE.Group();
  root.name = 'remote-room';
  ctx.scene.add(root);

  const soldiers = new Map();    // slot -> {group, rig, want, lastPos, team, seq}
  const vehicles = new Map();    // id -> {id, template, group, survey, occupied}
  const retired = new Set();     // vehicle ids the page is hiding its hull for
  // Bodies a respawned remote left behind while the server still has them:
  // the soldier object he died in lies until its DestroyObject (DIE-9, 10 s)
  // and he is usually back in 5 (Midway, 2026-10-24), so his corpse is
  // handed off here and his slot gets a fresh soldier. Only a feed that says
  // which bodies the server holds (the relay's `corpse`) leaves any.
  const leftBodies = new Map();  // body netId -> {slot, s}: a soldier record of its own, lying
  // Bodies in seats while the server holds them (the relay's seated
  // `corpses`): a man killed in a seat stays the seat's child (DIE-11), so
  // his body is the seat's own figure, slumped, for exactly as long as the
  // server keeps his soldier in scope. Keyed by the body's netId, on no
  // soldier record, so a respawn or a second death leaves it alone.
  const seatCorpses = new Map(); // body netId -> {slot, vehicleId, seatIndex, sb, loading, dropped}

  function soldierFor(slot, team, kit = null, held = null) {
    let s = soldiers.get(slot);
    if (s && s.team === team && s.kit === kit && s.held === held) return s;
    // The same man with another item in his hands: the new body draws it.
    const drew = !!s && s.team === team && s.kit === kit && s.held !== held && !!s.rig;
    if (s) {
      root.remove(s.group);
      dropSeatBody(s);
      soldiers.delete(slot);
      s.dropped = true;
    }
    s = newSoldier(slot, team, kit, held);
    s.pendingDraw = drew;
    soldiers.set(slot, s);
    return s;
  }

  /** One soldier record and its figure, loading. It is current until it is
   *  `dropped`: a slot's soldier while the slot keeps it, a body (`leftBodies`)
   *  while the server keeps that. */
  function newSoldier(slot, team, kit = null, held = null) {
    const group = new THREE.Group();
    group.name = `remote soldier ${slot}`;
    group.userData.remoteFootBody = true;
    group.visible = false;
    root.add(group);
    const s = { slot, team, kit, held, group, rig: null, standIn: null, want: null,
          lastPos: null, lastSpeed: 0, seq: 0, lastAlive: null, corpseLeft: 0,
          assets: null, seat: null, seatLoading: null, dropped: false };
    const seq = ++s.seq;
    soldierAssets(team, kit, held).then(async assets => {
      if (s.dropped || seq !== s.seq) return;
      if (!assets) {
        // No pose pair: the plain body model stands in, unanimated, rather
        // than an invisible ghost (replay.js's own fallback law).
        const plain = TEAM_SOLDIER[team] ?? TEAM_SOLDIER[2];
        model(plain).then(m => {
          // A copy: the cache hands every caller the one scene, and adding it
          // here would take it off whoever wore it last.
          if (m && !s.dropped) { s.standIn = skeletonClone(m); group.add(s.standIn); }
        });
        return;
      }
      s.assets = assets;
      const scene = skeletonClone(assets.pair.scene);
      s.rig = { scene, mixer: null, families: null,
                weaponNode: weaponNodeOf(scene, assets.pair.weaponName ?? assets.weapon) };
      buildGaitRig(s, scene, assets.pair.animations, assets.gaits);
      // Dressed before he is drawn, not bare for the frames the helmet loads.
      if (kit) {
        try {
          await ctx.soldierDress?.dress(scene, kit, () => !s.dropped && s.rig?.scene === scene);
        } catch (err) {
          console.warn(`remote kit ${kit}:`, err);
        }
      }
      if (s.dropped || s.rig?.scene !== scene) return;
      group.add(scene);
    });
    return s;
  }

  /** One mixer, the pose's own stance clips for stand/crouch/lie, the
   *  shared lower+upper walk/run/crouchwalk/crawl pairs; actions parked at
   *  weight 0 and switched by poseSoldier. The mixer's time accumulates from the page's
   *  dt: the replay renderer sets time as a pure function of the recording
   *  clock, and a live room has no such clock, so accumulated dt is the
   *  honest source; the crossfade discipline is the same. */
  function buildGaitRig(s, scene, poseClips, gaitClips) {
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
    // One entry per clip family, each holding the actions that family needs:
    // a static pose clip, or a lower/upper pair. The names are the files' own
    // (`remote-gait.js` `FAMILY_CLIPS`) -- the prone pose is baked as `lie`,
    // and `crouchwalk` and `crawl` are in every published gait bundle.
    const families = {};
    for (const [family, spec] of Object.entries(FAMILY_CLIPS)) {
      if (spec.pose) {
        const a = action(spec.pose, poseClips);
        if (a) families[family] = [a];
        continue;
      }
      // A gait only counts when both halves resolved (replay.js's law).
      const lower = action(spec.lower, gaitClips);
      const upper = action(spec.upper, gaitClips);
      if (lower && upper) families[family] = [lower, upper];
    }
    // The deaths (`soldier-death.js`): one-shots that hold the last frame.
    for (const [family, spec] of Object.entries(DIE_CLIPS)) {
      const lower = action(spec.lower, gaitClips, true);
      const upper = action(spec.upper, gaitClips, true);
      if (lower && upper) families[family] = [lower, upper];
    }
    // The swim states (`swim.js` `SWIM_CLIPS`): the entry, the exit and the
    // death play once and hold, the float and the two strokes loop.
    for (const [family, spec] of Object.entries(SWIM_CLIPS)) {
      const once = family === 'swimStart' || family === 'swimEnd' || family === 'swimDie';
      const lower = action(spec.lower, gaitClips, once);
      const upper = action(spec.upper, gaitClips, once);
      if (lower && upper) families[family] = [lower, upper];
    }
    // A blast's two flights (`knockback.js` `EXPLOSION_CLIPS`), which the
    // snapshot names (`netcode.js` `FLIGHT_WIRE`): each plays once and holds,
    // as a bot's does (`bot-visuals.js`), until the landing.
    for (const family of FLIGHT_FAMILIES) {
      const spec = EXPLOSION_CLIPS[family];
      const lower = action(spec.lower, gaitClips, true);
      const upper = action(spec.upper, gaitClips, true);
      if (lower && upper) families[family] = [lower, upper];
    }
    // The alternate fire's thrust (`Ub_AltFire` / `Ub_LieAltFire`, baked into
    // the grip's bundle by `extract_pose.py ALT_ACTIONS`) with the weapons its
    // state lists (`userData.weapons`): FHSW's bayonet rifles share a grip
    // with rifles that have none. It is an upper half, so a still stance
    // plays its own lower half under it (`stand.lower`, ...).
    const stabs = {};
    for (const name of STAB_CLIPS) {
      const clip = THREE.AnimationClip.findByName(gaitClips, name);
      if (!clip) continue;
      const a = action(name, gaitClips, true);
      const only = clip.userData?.weapons;
      if (a) stabs[name] = { action: a, seconds: clip.duration,
                             weapons: Array.isArray(only) ? only.map(w => String(w).toLowerCase()) : null };
    }
    // A gun's fire and reload, built like the stabs but without a weapon list:
    // a clip that names weapons is a knife's swing and belongs to `stabs`.
    const guns = {};
    for (const [kind, pair] of Object.entries(GUN_CLIPS)) {
      guns[kind] = {};
      for (const [stance, name] of Object.entries(pair)) {
        const clip = THREE.AnimationClip.findByName(gaitClips, name);
        if (!clip || Array.isArray(clip.userData?.weapons)) continue;
        const a = action(name, gaitClips, true);
        if (a) guns[kind][stance] = { action: a, seconds: clip.duration };
      }
    }
    // A remote's lower state, which the snapshot names (`netcode.js`
    // `LOWER_WIRE`): the jumps, the backward run, the turn on the spot and
    // the relaxed stand as families of their own (`remote-gait.js`
    // `LIVE_CLIPS`).
    for (const [family, spec] of Object.entries(LIVE_CLIPS)) {
      const lower = action(spec.lower, gaitClips, !!spec.lowerOnce);
      const upper = action(spec.upper, gaitClips, !!spec.upperOnce);
      if (lower && upper) families[family] = [lower, upper];
    }
    // The draw of a new item (`Ub_<Pose>RaiseWeapon<W>`) and the torso's
    // idle fidgets (`Ub_Idle<W>1..3`, `Ub_CrouchIdle<W>1..3`, for the weapons
    // of the grip the clip lists), one-shots over the torso like a reload.
    const heldName = String(s.assets?.weapon ?? '').toLowerCase();
    const oneShot = (name, listed = false) => {
      const clip = THREE.AnimationClip.findByName(gaitClips, name);
      if (!clip) return null;
      const only = clip.userData?.weapons;
      if (listed && Array.isArray(only) && !only.some(w => String(w).toLowerCase() === heldName)) return null;
      const a = action(name, gaitClips, true);
      return a ? { action: a, seconds: clip.duration } : null;
    };
    s.rig.draws = { stand: oneShot('Ub_StandRaiseWeapon'), crouch: oneShot('Ub_CrouchRaiseWeapon'),
                    prone: oneShot('Ub_LieRaiseWeapon') };
    s.rig.idles = { stand: [1, 2, 3].map(n => oneShot(`Ub_Idle${n}`, true)),
                    crouch: [1, 2, 3].map(n => oneShot(`Ub_CrouchIdle${n}`, true)) };
    s.rig.sign = new HandSignOverlay(gaitClips, name => THREE.PropertyBinding.findNode(scene, name));
    s.relax = new IdleClock();
    s.fidget = new IdleClock();
    const stillLower = {};
    for (const [family, name] of Object.entries(STILL_LOWER)) {
      const a = action(name, gaitClips);
      if (a) stillLower[family] = a;
    }
    s.rig.mixer = mixer;
    s.rig.families = families;
    s.rig.stabs = stabs;
    s.rig.guns = guns;
    s.rig.stillLower = stillLower;
  }

  /**
   * `slot` thrust the bayonet or stabbed with the knife's alternate fire (a
   * relay's `Ub_AltFire` state, a room's `stab` row): the thrust over his
   * torso for one pass of its clip, as `SoldierActions.altFire` plays it on a
   * bot (`setMorphFactor 10000`: it cuts in, and hands back to the pose).
   * `weapon` is the item that stabbed where the row names it (the room draws
   * every remote holding his kit's primary, and a bayonet rifle is a kit item
   * on the rifle's grip), else the one in his drawn hands; the clip plays for
   * a weapon its state lists. True when his body has the clip.
   */
  function stab(slot, weapon = null) {
    const s = soldiers.get(slot);
    const rig = s?.rig;
    if (!rig?.stabs || s.seat || !s.want) return false;
    if (SWIM_CLIPS[s.want] || FLIGHT_FAMILIES.includes(s.want)) return false;
    const prone = s.want === 'prone' || s.want === 'crawl';
    const clip = rig.stabs[prone ? 'Ub_LieAltFire' : 'Ub_AltFire'];
    const held = String(weapon ?? s.assets?.weapon ?? '').toLowerCase();
    if (!clip || (clip.weapons && !clip.weapons.includes(held))) return false;
    if (s.stab) endStab(s);
    const a = clip.action;
    a.stopFading();
    a.paused = false;
    a.reset();
    a.setEffectiveWeight(1);
    a.play();
    s.stab = { action: a, left: clip.seconds, family: null, kind: 'stab' };
    holdStab(s);
    return true;
  }

  /**
   * A gun's fire or its magazine change on a remote's torso, over whatever
   * his legs are doing -- the same one-shot overlay the stab uses, and the
   * same pair of clips `foot-body.js` plays on the local soldier. The page
   * drew the flash and the round and never moved the man: a retail player
   * emptying a magazine stood perfectly still on the page while his rounds
   * came out, and a reload was invisible (live, 2026-10-17).
   *
   * Re-entered while it is already playing, a fire restarts: the engine
   * enters its one-shot fire state again on every round of a burst, which is
   * how `bot-visuals.js` `botFireHeld` reads it too. A reload does not --
   * a bolt-action's fire hands straight over to its bolt.
   */
  function gunAction(slot, kind) {
    const s = soldiers.get(slot);
    const rig = s?.rig;
    if (!rig?.guns || s.seat || !s.want) return false;
    if (SWIM_CLIPS[s.want] || FLIGHT_FAMILIES.includes(s.want)) return false;
    const prone = s.want === 'prone' || s.want === 'crawl';
    const clip = rig.guns[kind]?.[prone ? 'prone' : 'stand'];
    if (!clip) return false;
    if (s.stab) {
      if (kind === 'reload' && s.stab.kind === 'reload') return false;
      endStab(s);
    }
    const a = clip.action;
    a.stopFading();
    a.paused = false;
    a.reset();
    a.setEffectiveWeight(1);
    a.play();
    s.stab = { action: a, left: clip.seconds, family: null, kind };
    holdStab(s);
    return true;
  }

  /** A torso one-shot that is neither a stab nor the gun's: the draw of a
   *  new item, an idle fidget. `clip` is `{ action, seconds }`. */
  function torsoAction(s, clip, kind) {
    if (!clip || !s.rig || s.seat || !s.want) return false;
    if (SWIM_CLIPS[s.want] || FLIGHT_FAMILIES.includes(s.want)) return false;
    if (s.stab) endStab(s);
    const a = clip.action;
    a.stopFading();
    a.paused = false;
    a.reset();
    a.setEffectiveWeight(1);
    a.play();
    s.stab = { action: a, left: clip.seconds, family: null, kind };
    holdStab(s);
    return true;
  }

  /** `slot` shouted on foot: the hand sign over their left arm
   *  (`hand-sign.js`, RADIO-3). Nothing in a seat or in the water. */
  function handSign(slot, sign) {
    const s = soldiers.get(slot);
    if (!s?.rig?.sign || s.seat || !s.want || !s.group.visible) return false;
    if (SWIM_CLIPS[s.want] || FLIGHT_FAMILIES.includes(s.want)) return false;
    return s.rig.sign.play(sign);
  }

  /** `slot` shouted on foot: the line's lip-sync symbols on their face
   *  (`soldier-face.js`), where the animated head is the one drawn. */
  function lipSync(slot, symbols) {
    const s = soldiers.get(slot);
    if (!s?.rig?.face || s.seat || !s.want || !s.group.visible) return false;
    return s.rig.face.speak(symbols);
  }

  /** His torso under the thrust: the family's upper half out, or a still
   *  stance's whole-body pose swapped for its lower half. */
  function holdStab(s) {
    const st = s.stab;
    if (st.family === s.want) return;
    if (st.family) releaseFamily(s, st.family);
    st.family = s.want;
    const actions = s.rig.families[s.want] ?? [];
    const lower = s.rig.stillLower[s.want];
    if (actions.length === 2) {
      actions[1].stopFading();
      actions[1].setEffectiveWeight(0);
    } else if (actions.length === 1 && lower) {
      actions[0].stopFading();
      actions[0].setEffectiveWeight(0);
      lower.paused = false;
      lower.reset();
      lower.setEffectiveWeight(1);
      lower.play();
    }
  }

  function releaseFamily(s, family) {
    const actions = s.rig.families[family] ?? [];
    const lower = s.rig.stillLower[family];
    if (lower) lower.setEffectiveWeight(0);
    if (family !== s.want) return;
    for (const a of actions) { a.stopFading(); a.setEffectiveWeight(1); }
  }

  function endStab(s) {
    const st = s.stab;
    s.stab = null;
    st.action.setEffectiveWeight(0);
    if (st.family) releaseFamily(s, st.family);
  }

  function vehicleFor(id, template) {
    let v = vehicles.get(id);
    if (v && v.template === template) return v;
    if (v) {
      root.remove(v.group);
      vehicles.delete(id);
    }
    const group = new THREE.Group();
    group.name = `remote vehicle ${id} ${template}`;
    group.visible = false;
    root.add(group);
    v = {
      id, template, group, survey: null, occupied: false, loaded: false,
      // The pose drawn last frame, for the belts' motion (`update`).
      drawn: false, lastPos: null, lastQuat: null,
    };
    vehicles.set(id, v);
    model(template).then(m => {
      if (!m || vehicles.get(id) !== v) return;
      v.loaded = true;
      // Its own copy of the cached scene (see `server-entities.js` `ensure`):
      // the shared one moves to whichever replica of the template loaded last.
      group.add(skeletonClone(m));
      // The replica's own seat table, on the replica's fresh nodes: the
      // survey order is the SAME law the server's seatIndex names (root
      // first — seats.js §surveyVehicle), so the snapshot's seatIndex
      // addresses the replica's seats directly. Taken from the template's
      // own root, as the server takes it (`server/glb-tree.mjs`): from the
      // wrapper it counted the wrapper as seat 0, so a remote driver had no
      // seat to be drawn in and every other index named the seat before it.
      v.survey = surveyVehicle(replicaHullRoot(group));
      // Its doors are there to be found now (`vehicle-entry.js`).
      ctx.onReplicaReady?.(id);
    });
    return v;
  }

  /** The seat record a snapshot's `seatIndex` names on a replica, or null. */
  function seatFor(v, seatIndex) {
    if (!v?.survey || !Number.isInteger(seatIndex) || seatIndex < 0) return null;
    const id = v.survey.order[seatIndex];
    return id == null ? null : v.survey.seats.get(id) ?? null;
  }

  // Seated remotes are drawn the way seated bots are (`seat-body.js`): the
  // seat's pose glb, hands on the gun, the slump when they die there.
  const seatBodies = createSeatBodies({
    pose: (soldierName, pose) => poses.seat(soldierName, pose),
    shade: scene => ctx.shadeModel?.(scene),
    get parent() { return root; },
  });

  /** Keep `s.seat` on the seat `seat` of hull `v`; true while it is drawn. */
  function syncSeatBody(s, v, seat, dt) {
    if (s.seat && s.seat.seat !== seat) { seatBodies.dispose(s.seat); s.seat = null; }
    if (!s.seat) {
      if (s.seatLoading !== seat && s.assets) {
        s.seatLoading = seat;
        seatBodies.load(s.assets.soldier, seat, {
          dieClips: s.assets.gaits, rootId: v.survey.order[0],
        }).then(sb => {
          if (!sb) return;
          if (s.seatLoading !== seat || s.dropped || soldiers.get(s.slot) !== s) { seatBodies.dispose(sb); return; }
          s.seat = sb;
          s.seatLoading = null;
        });
      }
      return false;
    }
    s.seat.scene.visible = true;
    seatBodies.step(s.seat, dt);
    // A live man in the seat: whoever slumped there is gone (the rule
    // `bot-visuals.js` keeps for its seat corpses).
    for (const other of soldiers.values()) {
      if (other.seatCorpse?.seat === seat) {
        seatBodies.dispose(other.seatCorpse);
        other.seatCorpse = null;
        other.seatCorpseLeft = null;
      }
    }
    return true;
  }

  function dropSeatBody(s) {
    if (s.seat) seatBodies.dispose(s.seat);
    s.seat = null;
    s.seatLoading = null;
  }

  function seatNodeFor(v, seatIndex) {
    if (!v.survey || !Number.isInteger(seatIndex) || seatIndex < 0) return null;
    const id = v.survey.order[seatIndex];
    return id == null ? null : v.survey.seats.get(id)?.node ?? null;
  }

  // --- the per-frame pass ------------------------------------------------------

  /**
   * One display frame. `client` is the netcode-client.js room client; `nowMs`
   * is the page's clock (performance.now), the same the client lerps with.
   */
  function update(dt, client, nowMs) {
    const heldBodies = new Map();   // body netId -> where the server has it
    const slotsNow = new Set();
    for (const slot of client.remoteSlots(nowMs)) {
      slotsNow.add(slot);
      const state = client.remotePlayer(slot, nowMs);
      // Every body of his the server holds (`corpses`), not just his latest:
      // killed again inside the first body's 10 s he has two lying.
      for (const c of state?.corpses ?? (state?.corpse ? [state.corpse] : [])) {
        heldBodies.set(c.id, { ...c, slot, team: state.team, kit: state.kit ?? null });
      }
      if (!state || !state.alive || !Number.isFinite(state.x)) {
        // A body the server has for a man this page never saw alive (he
        // died before it joined, or out of its scope) is drawn all the same.
        const s = soldiers.get(slot)
          ?? (state?.corpse && !state.corpse.seated ? soldierFor(slot, state.team, state.kit ?? null, null) : null);
        if (s) corpse(s, dt, state);
        continue;
      }
      // Back on his feet while his old body still lies: the body stays where
      // it is, his own object, and he gets a new soldier.
      const prev = soldiers.get(slot);
      if (prev && prev.corpseId != null && prev.corpseId === state.corpse?.id && !leftBodies.has(prev.corpseId)) {
        leftBodies.set(prev.corpseId, { slot, s: prev });
        if (prev.stab) endStab(prev);
        dropSeatBody(prev);
        soldiers.delete(slot);
      }
      const s = soldierFor(slot, state.team, state.kit ?? null,
                           ctx.kitHeld?.(state.kit ?? null, state.item) ?? null);
      s.group.visible = true;
      s.lastAlive = state;
      s.corpseLeft = 0;
      s.corpseId = null;
      if (s.seatCorpse) stepSeatCorpse(s, dt);
      const seated = state.seated && state.vehicleId != null;
      // His hull: the replica, or -- in server-authority mode, where there
      // are no replicas -- the entity the server's object table stood
      // (`server-entities.js`). Both carry the same `survey`, whose order is
      // the law the wire's `seatIndex` addresses, so the seat lookups below
      // do not care which it is.
      const vehicle = seated
        ? (vehicles.get(state.vehicleId) ?? ctx.serverEntity?.(state.vehicleId) ?? null)
        : null;
      const seatNode = seated && vehicle ? seatNodeFor(vehicle, state.seatIndex) : null;
      // A seat that draws a body draws the seat's own; the foot rig stands in
      // while it loads, and for a seat whose pose never arrives.
      const seatRec = seatNode ? seatFor(vehicle, state.seatIndex) : null;
      if (seatRec && syncSeatBody(s, vehicle, seatRec, dt)) {
        s.group.visible = false;
        s.lastAlive = state;
        continue;
      }
      if (!seatRec) dropSeatBody(s);
      // Seated, and the seat's own body is not up: either there is no node
      // to hang him on (no replica, or the survey names no seat at this
      // index) or `syncSeatBody` is still loading one, or failed and will not
      // retry -- `seatLoading` is set once and never cleared on a miss. The
      // branches below would then pose his FOOT rig: at `state.x/y/z`, which
      // for a seated player is the HULL's position, with a gait picked from
      // the hull's speed; or parented to the seat node and still walking.
      // Live, 2026-10-17: a driver stood bolt upright in a Wespe, another ran
      // on the spot in a moving Willys, and a pilot stood on his Stuka facing
      // backwards. A man drawn nowhere beats a man drawn standing on a plane,
      // so he waits, out of sight, for the seat that owns him.
      if (seated) {
        s.group.visible = false;
        // His speed estimate is the hull's while he rides: left to run, the
        // first frame after he climbs out picks a gait from the ride.
        s.lastPos = [state.x, state.y, state.z];
        s.lastSpeed = 0;
        s.lastAlive = state;
        continue;
      }
      if (seatNode) {
        // Seated: the seat node owns the body's transform entirely — the
        // same parenting replay.js gives an entered vehicle's lives.
        if (s.group.parent !== seatNode) seatNode.add(s.group);
        s.group.position.set(0, 0, 0);
        s.group.quaternion.identity();
      } else {
        if (s.group.parent !== root) root.add(s.group);
        s.group.position.set(state.x, state.y, state.z);
        const q = s.group.quaternion;
        // A snapshot's yaw is the body yaw in the page's own forward
        // convention, (sin yaw, 0, cos yaw), the one the pose rig is built in
        // (foot-body.js "three placement facts", bot-visuals.js). The baked
        // half turn belongs to a raw wire quaternion (the replay's), never to
        // a body yaw: with it in, every remote soldier faced away from where
        // he walked (live relay, 2026-10-16: travel vs drawn facing 180 off).
        if (state.bodyQ) q.fromArray(state.bodyQ).multiply(SOLDIER_YAW_FLIP);
        else q.setFromEuler(new THREE.Euler(rad(state.pitch ?? 0), rad(state.yaw ?? 0), 0, 'YXZ'));
      }
      // The speed estimate first, then the clip it chooses: posing before
      // measuring spent last frame's speed on this frame's state, so a gait
      // change always lagged by a frame.
      if (!s.lastPos) s.lastPos = [state.x, state.y, state.z];
      else {
        const dx = state.x - s.lastPos[0];
        const dy = state.y - s.lastPos[1];
        const dz = state.z - s.lastPos[2];
        // Relay gait follows the sampled velocity. A scope return, a turn
        // on a slope or a smoothed correction can displace a standing man.
        const speed = state.groundSpeed ?? (dt > 0 ? Math.hypot(dx, dy, dz) / Math.max(dt, 1e-3) : 0);
        // A snappy one-pole estimate. The bands it is compared against are
        // the engine's own speed tables (`remote-gait.js` BANDS).
        s.lastSpeed = s.lastSpeed + (speed - s.lastSpeed) * Math.min(1, dt * 6);
        s.lastPos[0] = state.x; s.lastPos[1] = state.y; s.lastPos[2] = state.z;
      }
      poseSoldier(s, state, dt);
      // Their movement sounds, off the family just chosen (`soldier-sound.js`).
      ctx.soldierSound?.(s, state, dt);
    }

    // The bodies of men who have left the game lie on to their own
    // DestroyObject; the soldier of a slot that is gone is put down, and a
    // body it was drawing is handed off as a respawn hands one off.
    for (const c of client.orphanBodies?.(nowMs) ?? []) heldBodies.set(c.id, c);
    for (const [slot, s] of [...soldiers]) {
      if (slotsNow.has(slot)) continue;
      soldiers.delete(slot);
      dropSeatBody(s);
      if (s.stab) endStab(s);
      if (s.corpseId != null && heldBodies.has(s.corpseId) && !leftBodies.has(s.corpseId)) {
        leftBodies.set(s.corpseId, { slot, s });
        continue;
      }
      if (s.seatCorpse) seatBodies.dispose(s.seatCorpse);
      root.remove(s.group);
      s.dropped = true;
    }
    // A left body goes when the server's does (its DestroyObject, or out of
    // scope), and lies where the server's ghost of it lies meanwhile.
    // A body that comes into scope after its man is back (he respawned, and
    // this client came near where he fell) has a record of its own.
    for (const [id, c] of heldBodies) {
      if (c.seated || leftBodies.has(id)) continue;
      const own = soldiers.get(c.slot);
      if (own && own.corpseId === id) continue;
      const b = newSoldier(c.slot, c.team, c.kit ?? null, null);
      b.corpseId = id;
      b.corpseFrom = null;
      b.corpsePosed = false;
      leftBodies.set(id, { slot: c.slot, s: b });
    }
    for (const [id, body] of [...leftBodies]) {
      const c = heldBodies.get(id);
      if (!c) { root.remove(body.s.group); body.s.dropped = true; leftBodies.delete(id); continue; }
      poseDeath(body.s);
      placeCorpse(body.s.group, c);
      body.s.group.visible = true;
      body.s.rig?.mixer?.update(dt);
    }
    syncSeatCorpses(heldBodies, dt);

    // The vehicles: replicas exist exactly while a remote drives them. When
    // one stops being driven the page restores its parked hull (see the
    // occupy callback below) and the replica goes away.
    const driven = new Set();
    // Never the hull this page occupies, however many remotes ride in it: a
    // passenger or a gunner of the page's own vehicle would otherwise put a
    // replica of it on the field, lerped from the server's snapshots, over
    // the hull the page is already simulating and correcting. The two poses
    // disagree by a snapshot every frame, which reads as a shiver rather than
    // lag (live, 2026-10-17, a retail gunner in the page's Stuka).
    const own = ctx.ownVehicleId?.() ?? null;
    // In server-authority mode the vehicles are not replicas of hulls a
    // remote happens to be driving: `server-entities.js` stands EVERY object
    // the server names, driven or parked, and these would be a second copy
    // of each driven one.
    const replicate = ctx.replicateVehicles?.() !== false;
    if (replicate) {
      const rows = client.remoteSlots(nowMs).map(slot => client.remotePlayer(slot, nowMs));
      // Not a hull the page keeps drawing as its own copy (a ship:
      // `net-room.js` `shipsHeld`).
      for (const id of heldHullIds(rows, own)) if (!ctx.pageDrawsHull?.(id)) driven.add(id);
    }
    for (const [id, v] of [...vehicles]) {
      if (!driven.has(id)) {
        root.remove(v.group);
        vehicles.delete(id);
        if (retired.delete(id)) ctx.onOccupyChange?.(id, false);
      }
    }
    for (const id of driven) {
      const entry = client.vehicles.get(id);
      if (!entry) continue;
      const pose = client.remoteVehicle(id, nowMs);
      if (!pose) continue;
      const v = vehicleFor(id, entry.template);
      if (!v.occupied && !retired.has(id)) {
        retired.add(id);
        ctx.onOccupyChange?.(id, true);
      }
      v.occupied = true;
      if (v.loaded) {
        v.group.visible = true;
        // The pose it was drawn at last frame, before this frame's replaces it.
        if (v.drawn) {
          v.lastPos.copy(v.group.position);
          v.lastQuat.copy(v.group.quaternion);
        }
        v.group.position.set(pose.x, pose.y, pose.z);
        v.group.quaternion.set(pose.q[0], pose.q[1], pose.q[2], pose.q[3]);
        if (pose.joints?.length) applyJoints(v, pose.joints);
        // A remote's engine is not in the snapshot: its belts run at each
        // side's contact speed off the drawn motion (`track-scroll.js`). The
        // first frame drawn has no motion to measure.
        if (v.drawn) {
          scrollBeltsByMotion(v.group,
            motionBetween(v.lastPos, v.lastQuat, v.group.position, v.group.quaternion, dt), dt);
        } else {
          v.lastPos = v.group.position.clone();
          v.lastQuat = v.group.quaternion.clone();
          v.drawn = true;
        }
      }
    }
  }

  /**
   * A remote who was alive last frame and is not now: his body plays the death
   * `soldier-death.js` picks for the pose he was last seen in, where he was,
   * for the template's `timeToLiveAfterDeath`. The snapshot carries no round,
   * so there is no chest/back or head test to make and the pick is the one
   * `handleDamage` makes with no collision: chest, or the 1-in-4 slow death.
   * A seated man is hidden as before -- his body here is the foot rig parented
   * into the seat, which has no seat legs for `Ub_DieInVehicle` to sit on.
   */
  function corpse(s, dt, state = null) {
    const was = s.lastAlive;
    s.lastAlive = null;
    if (s.stab) endStab(s);
    // A feed that names the bodies the server holds (`corpse` on the row, the
    // relay's) is the word on a foot soldier's corpse: drawn while the
    // server has it, where it lies, and only for a death. A live man gone out
    // of scope (`disableObject`) is simply not drawn; without this the page
    // played a death for every one and left the body for 10 s (Midway,
    // 2026-10-24). A seat's slump keeps the page's own clock: a seated
    // man's soldier is not ghosted.
    const serverBodies = !!state && 'corpse' in state;
    if (serverBodies && !s.seatCorpse) {
      const c = state.corpse;
      // Killed in a seat: the seat's figure he was drawn in slumps there and
      // becomes that body (`seatCorpses`), held as long as the server holds
      // it. A seat death with no body in scope (the hull blew up with him and
      // took his soldier at once) leaves nothing in the seat.
      if (c?.seated && s.seat && !seatCorpses.has(c.id)) {
        seatBodies.slump(s.seat);
        seatCorpses.set(c.id, { slot: s.slot, vehicleId: c.vehicleId, seatIndex: c.seatIndex,
                                sb: s.seat, loading: false, dropped: false });
        s.seat = null;
        s.seatLoading = null;
      }
      if (s.seat) dropSeatBody(s);
      // A body his respawn already handed off (`leftBodies`) is drawn there,
      // not again on the fresh soldier while that one is not posed yet
      // (1684 drawn twice from 822.24 in relay-2026-10-24-13-55-15).
      if (!c || c.seated || leftBodies.has(c.id)) {
        s.corpseId = null;
        s.corpseLeft = 0;
        s.group.visible = false;
        return;
      }
      if (s.corpseId !== c.id) {
        s.corpseId = c.id;
        s.corpseFrom = was;
        s.corpsePosed = false;
      }
      poseDeath(s);
      if (s.group.parent !== root) root.add(s.group);
      placeCorpse(s.group, c);
      s.group.visible = true;
      s.rig?.mixer?.update(dt);
      return;
    }
    if (was && s.seat) {
      // Died in a drawn seat: slump there (`handleDamage`'s first branch).
      seatBodies.slump(s.seat);
      s.seatCorpse = s.seat;
      s.seat = null;
      s.corpseLeft = corpseSeconds(s.assets?.soldierBody);
    }
    if (s.seatCorpse) {
      stepSeatCorpse(s, dt);
      s.group.visible = false;
      return;
    }
    if (was) {
      // A man last seen swimming dies the swim death (`handleDamage` tests
      // `c_AsmIsSwimming` before the pose, `0x08270c63`).
      const want = was.seated ? null : resolveDeathFamily(deathFamily({
        swimming: !!was.swim,
        stance: was.prone ? 'prone' : was.crouch ? 'crouch' : 'stand',
      }), family => !!s.rig?.families?.[family]);
      if (want) {
        const from = s.want;
        s.want = want;
        switchFamily(s.rig.families, from, want);
        if (s.rig.weaponNode) s.rig.weaponNode.visible = false;   // `c_AsmHideWeapon`
        s.corpseLeft = corpseSeconds(s.assets?.soldierBody);
      }
    }
    if (s.corpseLeft > 0) {
      s.corpseLeft -= dt;
      s.group.visible = s.corpseLeft > 0;
      s.rig?.mixer?.update(dt);
      return;
    }
    s.group.visible = false;
  }

  /** The death for the pose he was last seen in, once his rig is up (a body
   *  drawn before it loaded gets its death when it does). */
  function poseDeath(s) {
    if (s.corpsePosed || !s.rig?.families) return;
    const from = s.corpseFrom;
    const want = resolveDeathFamily(deathFamily({
      swimming: !!from?.swim,
      stance: from?.prone ? 'prone' : from?.crouch ? 'crouch' : 'stand',
    }), family => !!s.rig.families[family]);
    if (want && s.want !== want) {
      switchFamily(s.rig.families, s.want, want);
      s.want = want;
    }
    if (s.rig.weaponNode) s.rig.weaponNode.visible = false;   // `c_AsmHideWeapon`
    s.corpsePosed = true;
  }

  /** A body where the server's ghost of it lies (page frame, feet, yaw in
   *  the page's forward convention, the one alive rows are drawn with). */
  function placeCorpse(group, c) {
    group.position.set(c.x, c.y, c.z);
    if (c.bodyQ) group.quaternion.fromArray(c.bodyQ).multiply(SOLDIER_YAW_FLIP);
    else group.quaternion.setFromEuler(new THREE.Euler(0, rad(c.yaw ?? 0), 0, 'YXZ'));
  }

  /**
   * The bodies in seats the server holds this frame: each one the seat's
   * figure, slumped and on its seat, until the server lets the soldier go.
   * One that was not drawn alive here (it came into scope after he died, or
   * this page joined after) gets a figure of its own, already slumped
   * (`Ub_DieInVehicle` run to its end). A live man who takes the seat does
   * not move it: `PlayerControlObject::enter` 0x08316f00 adds the new
   * soldier to the seat and never takes the old one off (DIE-11).
   */
  function syncSeatCorpses(heldBodies, dt) {
    for (const [id, c] of heldBodies) {
      if (!c.seated) continue;
      let rec = seatCorpses.get(id);
      if (!rec) {
        rec = { slot: c.slot, vehicleId: c.vehicleId, seatIndex: c.seatIndex, sb: null, loading: false, dropped: false };
        seatCorpses.set(id, rec);
      }
      if (!rec.sb && !rec.loading) loadSeatCorpse(rec, c);
      if (rec.sb) {
        rec.sb.scene.visible = true;
        seatBodies.step(rec.sb, dt);
      }
    }
    for (const [id, rec] of [...seatCorpses]) {
      if (heldBodies.get(id)?.seated) continue;
      rec.dropped = true;
      if (rec.sb) seatBodies.dispose(rec.sb);
      seatCorpses.delete(id);
    }
  }

  /** A slumped figure for a body in a seat that has none yet. */
  function loadSeatCorpse(rec, c) {
    const vehicle = vehicles.get(c.vehicleId) ?? ctx.serverEntity?.(c.vehicleId) ?? null;
    const seat = vehicle ? seatFor(vehicle, c.seatIndex) : null;
    if (!seat) return;   // the hull is not stood yet: asked again next frame
    rec.loading = true;
    soldierAssets(c.team, c.kit ?? null, null).then(assets => {
      if (rec.dropped || !assets) return null;
      return seatBodies.load(assets.soldier, seat, { dieClips: assets.gaits, rootId: vehicle.survey.order[0] });
    }).then(sb => {
      if (!sb) return;
      if (rec.dropped) { seatBodies.dispose(sb); return; }
      seatBodies.slump(sb);
      // Already down: the slump's clip held at its end.
      const clip = sb.dieUpper?.getClip?.();
      if (clip) sb.mixer.update(clip.duration);
      rec.sb = sb;
    }).catch(err => console.warn('seat body:', err));
  }

  /** A seated corpse runs its own clock, through a respawn if need be: the
   *  engine's corpse is its own object. (The room's feed; a relay's seat
   *  bodies are `seatCorpses`.) */
  function stepSeatCorpse(s, dt) {
    s.seatCorpseLeft = (s.seatCorpseLeft ?? s.corpseLeft) - dt;
    if (s.seatCorpseLeft > 0) { seatBodies.step(s.seatCorpse, dt); return; }
    seatBodies.dispose(s.seatCorpse);
    s.seatCorpse = null;
    s.seatCorpseLeft = null;
  }

  /** The gait/pose blend for one remote, per frame: stance via the state
   *  flags (crouch/prone press their own pose clips when the pair ships
   *  them, stand otherwise), gait via the speed estimate above — the
   *  snapshot cadence is the engine's 0.1 s and gait-select's heading
   *  hysteresis belongs to recordings; a live remote's speed over the lerp
   *  window is the honest approximation until P4 ports the full law. */
  function poseSoldier(s, state, dt) {
    const rig = s.rig;
    if (!rig?.families) return;
    // Stance and speed decide the family; `remote-gait.js` owns both the
    // bands (the engine's own speed tables) and the fallback chain.
    // In the water the snapshot's swim state wins (`netcode.js` `SWIM_WIRE`):
    // the authority's `SwimState` already chose the stroke off his throttle.
    // A blast's flight (`netcode.js` `FLIGHT_WIRE`) holds his legs over both.
    const gait = state.flight && rig.families[state.flight] ? state.flight
      : remoteClipFamily(s.lastSpeed, state,
                         family => !!rig.families[family],
                         state.swim ?? null);
    // Over the gait, the lower state the authority's own machine was in
    // (`netcode.js` `LOWER_WIRE`, `remote-gait.js` `liveFamily`): a jump, the
    // backward run, a turn on the spot, a gait played backwards; and the
    // relaxed stand once the idle timer has run out (ANIM-6). A record
    // without one (an older server, a relay) keeps the gait.
    const wet = !!SWIM_CLIPS[gait] || FLIGHT_FAMILIES.includes(gait);
    const still = gait === 'stand' && (state.lower == null || state.lower === 'stand');
    if (!still) { s.relaxed = false; s.relax.step(null, dt); }
    else if (s.relax.step('stand', dt, 1) >= 0) s.relaxed = true;
    const live = wet ? { family: gait, reverse: false }
      : liveFamily(state.lower ?? null, gait, family => !!rig.families[family], !!s.relaxed);
    const want = live.family;
    if (want !== s.want) {
      const was = s.want;
      s.want = want;
      switchFamily(rig.families, was, want);
    }
    // A thrust runs its one pass over whatever his legs do; the water or a
    // blast's flight puts it out.
    if (s.stab) {
      s.stab.left -= dt;
      if (s.stab.left <= 0 || SWIM_CLIPS[want] || FLIGHT_FAMILIES.includes(want)) endStab(s);
      else holdStab(s);
    }
    // A gait played backwards (`Lb_WalkBackward`: the walk's clip at -0.7).
    for (const a of rig.families[want] ?? []) {
      const scale = live.reverse ? -1 : 1;
      if (a.timeScale !== scale) a.timeScale = scale;
    }
    // A body built for a new item draws it, once it has a family to draw over.
    if (s.pendingDraw) {
      s.pendingDraw = false;
      const pose = state.prone ? 'prone' : state.crouch ? 'crouch' : 'stand';
      torsoAction(s, rig.draws?.[pose], 'draw');
    }
    // The torso's idle fidget: the aim's timer, standing or crouched and
    // still, draws one of three; this grip has a clip for some or none.
    const fidgetKey = wet || s.stab ? null : gait === 'stand' ? 'stand' : gait === 'crouch' ? 'crouch' : null;
    const drawn = s.fidget.step(fidgetKey, dt, 3);
    if (drawn >= 0 && !torsoAction(s, rig.idles?.[fidgetKey]?.[drawn], 'idle')) s.fidget.rearm();
    // `c_AsmHideWeapon`, which every lower swim and explosion state declares.
    if (rig.weaponNode) rig.weaponNode.visible = !SWIM_CLIPS[want] && !FLIGHT_FAMILIES.includes(want);
    rig.sign?.restore();
    rig.mixer.update(dt);
    if (wet) rig.sign?.stop();
    rig.sign?.update(dt);
    // Their face inside retail's 5 m (`soldier-face.js`), attached on the
    // body's first frame; null on a page that shares no faces.
    if (rig.face === undefined) rig.face = attachSoldierFace(rig.scene, s.assets?.soldier, `slot:${s.slot}`);
    if (rig.face) {
      const [lower, upper] = familyFaceStates(s.want, s.stab, LIVE_CLIPS[s.want] ?? DIE_CLIPS[s.want]);
      rig.face.update(dt, lower, upper, s.assets?.weapon);
    }
    twistTorso(s, state, dt);
  }

  const _twistQ = new THREE.Quaternion();
  const _twistAxis = new THREE.Vector3();
  const _pitchQ = new THREE.Quaternion();
  const _pitchAxis = new THREE.Vector3();
  const _parentQ = new THREE.Quaternion();
  // The aim register's degrees to the view's: `BFSoldier::handleUpdate` poses
  // the camera 2.5 degrees a register degree (ledger VIEW-14), and the remote
  // rounds already leave the muzzle down that line.
  const AIM_VIEW_PITCH = 2.5;

  /**
   * His torso turned off his legs, the engine's own twist. A soldier's look
   * turns the twist register first and his body only when he moves
   * (`net-relay.js`: the view is the body yaw plus `VIEW_TWIST_DEG` a
   * unit, and the register pins at +-20, so a standing turn can put his aim
   * 60 degrees off his hips). The page drew the body yaw alone and nothing
   * of the twist: a retail player turning slowly on the spot faced one way
   * on his own screen and a long way off it on the page (live, 2026-10-17).
   *
   * The clips own the pose, so this runs after the mixer and turns the bone
   * the gait split calls the upper half's root (`soldier-actions.js`:
   * `Bip01 Spine` out to the fingertips) about the WORLD up, which is the
   * axis the register turns about whatever the bone's own rest frame is.
   */
  function twistTorso(s, state, dt) {
    // A moving man has no twist: the engine folds the register into the body
    // the moment he walks (a standing turn left it at -14 and the first
    // moving tick turned the body 42 degrees), so the body yaw alone carries
    // his facing from then on. Applied while he moved, this turned the torso
    // against a body that was already turning and the man spun (live,
    // 2026-10-17, the owner panning slowly on retail). It is also eased in
    // and out rather than snapped: the register arrives a tick at a time.
    const still = s.lastSpeed <= FAMILY_BANDS.walk;
    const want = still && Number.isFinite(state.viewYaw) && Number.isFinite(state.yaw)
      ? wrapDeg180(state.viewYaw - state.yaw) : 0;
    // The aim register (`+0x284`) at the engine's 2.5 degrees a degree: the
    // same number the remote's rounds leave down (`net-remote-rounds.js`
    // takes `aim x 2.5` too), so a man shooting at the sky raises his chest
    // and his gun instead of standing level with the flash above him. The
    // engine bends the three spine bones by the register (2.5 in all,
    // ANIM-21); rotating the spine root is this page's approximation of that,
    // under the engine's own clamp on the drawn pitch (`updateAnimations`
    // `0x0826f109` / `0x0826f122`, ANIM-23: +-20 register degrees standing
    // and crouched, the lie pair 0 / -6 lying, so a prone man only raises
    // his chest, at most 15 degrees).
    const wantAim = Number.isFinite(state.aim)
      ? drawnAimPitch(state.aim, !!state.prone) * AIM_VIEW_PITCH : 0;
    const ease = Math.min(1, Math.max(0, dt) * TWIST_EASE_HZ);
    const held = s.twistDeg ?? 0;
    const heldAim = s.aimDeg ?? 0;
    s.twistDeg = held + wrapDeg180(want - held) * ease;
    s.aimDeg = heldAim + (wantAim - heldAim) * ease;
    const deg = s.twistDeg;
    const aim = s.aimDeg;
    if (Math.abs(deg) < 0.5 && Math.abs(aim) < 0.5) { s.twistWorn = null; s.twistBase = null; return; }
    if (s.spine === undefined) s.spine = findBone(s.group, 'Bip01 Spine') ?? null;
    const bone = s.spine;
    if (!bone?.parent) return;
    // The pose to turn is the MIXER's, never the one this left in the bone
    // last frame. A still stance's clip does not always write the spine, and
    // turning what was already turned wound the torso further every frame:
    // the man spun about his waist where he stood, and moving -- a family
    // whose clip does write it -- snapped him straight again (live,
    // 2026-10-17). So: take the bone as the mixer left it, unless it is
    // still wearing exactly what this put there, in which case the kept
    // base is the mixer's last word.
    if (!s.twistWorn || !quatNear(bone.quaternion, s.twistWorn)) {
      s.twistBase = (s.twistBase ?? new THREE.Quaternion()).copy(bone.quaternion);
    }
    bone.parent.getWorldQuaternion(_parentQ.invert());
    _twistAxis.set(0, 1, 0).applyQuaternion(_parentQ);
    // The aim's pitch is about the BODY's right, not the world's X: a man
    // facing +X pitched about world X rolls onto his side, which is the
    // "leaning left or right" the owner saw the moment he looked up (live,
    // 2026-10-21). The page's forward is `(sin yaw, 0, cos yaw)`, so his right
    // is `(cos yaw, 0, -sin yaw)`.
    const yawRad = rad(Number.isFinite(state.yaw) ? state.yaw : 0);
    _pitchAxis.set(Math.cos(yawRad), 0, -Math.sin(yawRad)).applyQuaternion(_parentQ);
    // The twist about the world up, then the aim about the body's right. A
    // rotation about that right by `-aim` tips the rig's forward up, which is
    // the sign the rounds use (a positive pitch is up).
    _twistQ.setFromAxisAngle(_twistAxis, rad(deg));
    _pitchQ.setFromAxisAngle(_pitchAxis, rad(-aim));
    _twistQ.multiply(_pitchQ);
    bone.quaternion.copy(s.twistBase).premultiply(_twistQ);
    s.twistWorn = (s.twistWorn ?? new THREE.Quaternion()).copy(bone.quaternion);
  }

  /** Two rotations the same to within a hair (the bone is compared against
   *  what this wrote, so only an exact-ish match means the mixer was silent). */
  function quatNear(a, b) {
    return Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6
      && Math.abs(a.z - b.z) < 1e-6 && Math.abs(a.w - b.w) < 1e-6;
  }

  /** A signed difference in degrees, -180..180. */
  function wrapDeg180(d) { return ((d + 540) % 360) - 180; }

  function reset() {
    for (const s of soldiers.values()) {
      root.remove(s.group);
      dropSeatBody(s);
      if (s.seatCorpse) seatBodies.dispose(s.seatCorpse);
      s.dropped = true;
    }
    for (const v of vehicles.values()) root.remove(v.group);
    for (const body of leftBodies.values()) { root.remove(body.s.group); body.s.dropped = true; }
    leftBodies.clear();
    for (const rec of seatCorpses.values()) { rec.dropped = true; if (rec.sb) seatBodies.dispose(rec.sb); }
    seatCorpses.clear();
    soldiers.clear();
    vehicles.clear();
    retired.clear();
  }

  /**
   * What each remote replica is currently drawing, for a headless check: the
   * clip family `poseSoldier` settled on, the families its rig actually bound,
   * and the smoothed speed that chose it. There is nothing else on the page
   * that can tell a walk from a stand on someone else's soldier.
   */
  function countWorn(scene) {
    let n = 0;
    scene?.traverse(o => { if (o.userData?.kitPart) n++; });
    return n;
  }
  function headingOf(group) {
    const f = new THREE.Vector3(0, 0, 1).applyQuaternion(group.getWorldQuaternion(new THREE.Quaternion()));
    return +(Math.atan2(f.x, f.z) * 180 / Math.PI).toFixed(1);
  }

  /** The bodies drawn this frame, by the server's netId of each: a dead
   *  remote's own (his slot's soldier, lying) and those a respawn left. */
  function debugBodies() {
    const out = [];
    for (const s of soldiers.values()) if (s.corpseId != null && s.group.visible) out.push({ id: s.corpseId, slot: s.slot, left: false });
    for (const [id, body] of leftBodies) out.push({ id, slot: body.slot, left: true });
    for (const [id, rec] of seatCorpses) out.push({ id, slot: rec.slot, left: false, seated: true, drawn: !!rec.sb });
    return out;
  }

  /** The replicas on the field, for a headless check: each one's seats in the
   *  order a snapshot's `seatIndex` addresses them, and how many SeatObjects
   *  each carries (none: a seat that draws nobody, a tank driver's). */
  function debugVehicles() {
    return [...vehicles.values()].map(v => ({
      id: v.id, template: v.template, loaded: v.loaded,
      seats: v.survey ? [...v.survey.order] : null,
      seatObjects: v.survey ? v.survey.order.map(id => v.survey.seats.get(id)?.seatObjects.length ?? 0) : null,
    }));
  }

  /** The seat a seated remote's last row names on the hull it names, or null. */
  function seatIdOf(s) {
    const row = s.lastAlive;
    if (!row?.seated || row.vehicleId == null) return null;
    return seatFor(vehicles.get(row.vehicleId) ?? ctx.serverEntity?.(row.vehicleId) ?? null, row.seatIndex)?.id ?? null;
  }

  function debugSoldiers() {
    return [...soldiers.values()].map(s => ({
      slot: s.slot, team: s.team, visible: s.group.visible,
      // His seat's own body, drawn (`syncSeatBody`), and the seat he is in.
      seatBody: !!s.seat?.scene?.visible,
      seatId: seatIdOf(s),
      want: s.want, speed: +(s.lastSpeed ?? 0).toFixed(3),
      bound: s.rig?.families ? Object.keys(s.rig.families) : null,
      // The thrusts his grip has, and the seconds left of one under way.
      stabs: s.rig?.stabs ? Object.keys(s.rig.stabs) : null, stab: s.stab ? +s.stab.left.toFixed(3) : null,
      standIn: !!s.standIn,
      // What he wears and which way he is drawn: the kit, the figure, the
      // worn parts hung on his bones, and the drawn forward (+Z of the group,
      // the rig's own forward) as a heading in degrees.
      kit: s.kit ?? null, soldier: s.assets?.soldier ?? null,
      worn: s.rig ? countWorn(s.rig.scene) : 0,
      x: +s.group.position.x.toFixed(2), z: +s.group.position.z.toFixed(2),
      heading: headingOf(s.group),
    }));
  }

  const _muzzleV = new THREE.Vector3();
  /** Where the gun in a remote's hands is, in the world, or null: the weapon
   *  node of his drawn body (its muzzle child when the glb names one). What
   *  a round and its flash should come out of -- the eye is his head. */
  function weaponAt(slot) {
    const s = soldiers.get(slot);
    const node = s?.rig?.weaponNode;
    if (!node || !s.group.visible || !node.visible) return null;
    let tip = null;
    node.traverse(o => { if (!tip && (o.userData?.muzzle || /muzzle/i.test(o.name || ''))) tip = o; });
    (tip ?? node).updateWorldMatrix(true, false);
    return _muzzleV.setFromMatrixPosition((tip ?? node).matrixWorld).clone();
  }

  /**
   * A remote soldier's hit capsules this frame (`rig-capsules.js`, the
   * engine's `setSkeletonCollisionBone` table out of `gaits.json`): the body
   * this page draws for him on foot, or null for one it does not draw (in a
   * seat, out of scope, his pose pair not loaded yet). What the page's own
   * hand-weapon round is tested against in a room (`hand-fire.js`), so a
   * round on his head is priced as the head.
   */
  function capsulesOf(slot) {
    const s = soldiers.get(slot);
    if (!s?.rig?.scene || !s.group.visible) return null;
    return rigCapsules(s.rig.scene, s.assets?.soldierBody?.collisionBones ?? null);
  }

  // The template loader, for the server-authority entity seam
  // (`server-entities.js`): one cache, one paint, one shading pass for
  // every copy of a template the page stands, whoever stands it.
  /** The replica of room hull `id` once its glb is in, `{ id, root, survey }`
   *  (`root` the template's own root, whose doors a second player takes), and
   *  the id of the replica a node is the root of. */
  function replica(id) {
    const v = vehicles.get(id);
    const root = v?.survey?.seats.get(v.survey.order[0])?.node;
    return root ? { id, root, survey: v.survey } : null;
  }
  function replicaIdOf(node) {
    for (const v of vehicles.values()) {
      if (v.survey?.seats.get(v.survey.order[0])?.node === node) return v.id;
    }
    return null;
  }

  return { update, reset, root, debugSoldiers, debugVehicles, debugBodies, stab, replica, replicaIdOf, weaponAt, capsulesOf, model, handSign, lipSync,
           fire: slot => gunAction(slot, 'fire'),
           reload: slot => gunAction(slot, 'reload') };
}