// The world, as the server has it: every vehicle on the field is one the
// server's object table names, stood up from its template at the pose the
// server sends and taken away when the server destroys it.
//
// This is the entity half of server-authoritative multiplayer
// (`features/server-authoritative-multiplayer/README.md`). The page's own
// law, which this replaces in that mode, is the opposite one: the level
// places every vehicle at load, nothing is ever created afterwards (a pad's
// "respawn" un-hides a node that was always there, `vehicle-wrecks.js`
// `respawnVehicle`), and a server object is married onto one of those level
// copies by template and proximity (`net-room.js` `relayNodeFor`, a 25 m
// bind radius). The marriage fails whenever identity does not line up -- a
// hull respawned under a fresh netId while the dead one still holds the
// node, a plane that flew away from its pad, more server instances than the
// level places -- and a failed marriage leaves NO body: nothing drawn,
// nothing to collide with, nothing to enter. Live on 2026-10-17 the owner
// walked through a Stuka and a flak gun that his retail client could see,
// and found a respawned APC 108 m from where the page drew its wreck.
//
// What an entity is here: the template's glb, a seat survey so it can be
// entered (`seat-survey.js` `surveyVehicle`, whose order is the one the
// server's `seatIndex` names), a collider owner so the player can stand on
// it and bump into it (`world-collider.js` `addOwner` / `setMovedOwner`, the
// arrangement `hull-bodies.js` `publishMovedHull` uses for a shoved hull),
// and an Armor so it can be shot (`registerDamageable`, `spawned: true` --
// the category EMT-10 gives an object no ObjectSpawner made). What it is
// NOT is a simulated vehicle: nothing here integrates physics. The server
// owns where it is, and this draws it there.
import * as THREE from 'three';
import { clone as skeletonClone } from './vendor/utils/SkeletonUtils.js';
import { applyJoints } from './netcode-render.js';
import { surveyVehicle } from './seat-survey.js';
import {
  ENGINE_TICK_HZ, discAt, engineOfLodPair, lodNodeKey, lodSpinState, poseLodSpin, stepLodSpin,
} from './engine-spin.js';

/** A hull that has not moved this far is not republished to the collider:
 *  a millimetre and a thousandth of a quaternion, both well under what a
 *  snapshot's own quantisation carries. */
const POSE_EPS = 0.001;
const QUAT_EPS = 0.001;

const _fwd = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _box = new THREE.Box3();
const _size = new THREE.Vector3();

/**
 * `ctx`:
 *   `scene`      the group to hang entities under
 *   `model(t)`   a promise of the template's scene, already painted and
 *                shaded (`netcode-render.js` owns the cache and the paint)
 *   `collider()` the page's collider, or null
 *   `registerDamageable(owner, node, opts)` / `page.world`'s side of it
 *   `wreckVehicle(vehicle)` place the wreck when the server reports a kill
 *   `onRemoved(id)` told when an entity goes, so a caller can forget it
 *   `groundY(x, z)` the ground, for a createObject with no height
 *   `ownId()` the entity id this page's player controls, or null
 *   `claimVehicleAudio(key, node, drive)` / `releaseVehicleAudio(key, node)` /
 *   `cutVehicleAudio(node)`  the page's vehicle sound rack (`page-audio.js`)
 */
export function createServerEntities(ctx) {
  /** netId -> entity. An entity exists from the moment the server names the
   *  object; `loaded` says whether its glb has arrived yet. */
  const entities = new Map();
  let disposed = false;
  let lastSync = null;   // the previous sync's clock, for the engine spin's dt

  /**
   * A hull, and not one of the other things the server's object table holds.
   * The server names the class outright: `SimpleObjectNetworkable` is every
   * vehicle on El Alamein, from a Tiger to a Stationary_mg42, while a flag
   * is a `ControlPointNetworkable`, a soldier a `BFSoldierNetworkable`, a
   * dropped kit a `KitNetworkable` and a round a `ProjectileNetworkable`.
   * Standing those too gave the field six `MultiPlayerFreeCamera`s, five
   * control points and a set of soldier and kit bodies as collidable hulls.
   * An entry whose class never arrived falls back to the template, which is
   * how the cameras are kept out: they carry no class in the world dump.
   */
  function isHull(v) {
    // Strictly the class, never a guess from the name. The fallback this
    // replaces let through every object whose class had not arrived yet,
    // and two `BritishSoldier` bodies were stood as static world models
    // beside the soldiers the renderer was already drawing (live,
    // 2026-10-17). An object whose class arrives later is stood on the
    // frame it arrives, so nothing is lost by waiting for it.
    // A class the server states is taken at its word. Silence has to be
    // allowed -- about half of a level's vehicles never get a class row,
    // and requiring one left 20 hulls standing out of 46 -- so what comes
    // through silent is filtered twice more: by identity, where the roster
    // names a player's body, camera or kit (`client.playerOwned`, applied
    // by the caller), and by the one name rule below.
    //
    // The name rule is a STOPGAP and only for silence: vanilla's control
    // points are `<Place>Base` and its soldier bodies `<Nation>Soldier`,
    // both of which arrived classless and stood on the field as props (five
    // control points and two `BritishSoldier` bodies, live 2026-10-18). A
    // mod that names either differently will leak one through until its
    // class arrives; the real fix is to find why these objects carry no
    // class row, which is a wire question, not a viewer one.
    if (v.cls) return v.cls === 'SimpleObjectNetworkable';
    // A dropped kit is named by the mod's own loadouts, so that list
    // answers for kits exactly and for every mod (`GB_Medic`,
    // `German_Assault_Desert` and three more stood as props here before it
    // was asked).
    if (ctx.isKit?.(v.template)) return false;
    return !/(?:Base|Soldier)$/i.test(v.template);
  }

  function ensure(id, template, gen = 0) {
    const have = entities.get(id);
    // The same object: the same template AND the same life of the netId. A
    // round restart destroys every hull and makes it again under its old
    // netId (ROUND-10); when both rows land between two frames, the old
    // entity -- its pose, its wreck, its Armor -- stood in for the new hull.
    if (have && have.template === template && have.gen === gen) return have;
    if (have) drop(id);
    const group = new THREE.Group();
    group.name = `server vehicle ${id} ${template}`;
    // The template, where the level's own nodes carry it: the map surfaces
    // pick a hull's minimap silhouette by `userData.control` (map-surfaces.js
    // `drawVehicles`), and these groups are what stands for a hull there.
    group.userData.control = template;
    // Hidden until its first pose: a hull drawn at the origin for one frame
    // is a vehicle that flicks across the map on every spawn.
    group.visible = false;
    ctx.scene.add(group);
    const e = { id, template, gen, group, survey: null, loaded: false, owner: -1,
                bakedInverse: null, radius: 0, posed: false };
    entities.set(id, e);
    ctx.model?.(template)?.then(m => {
      if (disposed || entities.get(id) !== e) return;
      // No model for this template: nothing will ever stand here, which
      // `pendingNear` must know so it does not wait on it.
      if (!m) { e.failed = true; return; }
      // The model is the renderer's CACHED scene, one object per template
      // (`netcode-render.js` `model`), so each hull wears its own copy, as a
      // replay's hulls do (`replay.js` `buildHull`). Adding the shared scene
      // reparented it: of El Alamein's six Kubelwagens only the last to load
      // drew a mesh (the rest stood as empty groups -- the Willys on the
      // minimap but not in the world), and a wreck's hide pass
      // (`vehicle-wrecks.js` `placeWreck`) set the SHARED scene invisible, so
      // the template's next hull, a fresh netId off its pad, came back an
      // invisible group (the owner's Wespe that never reappeared, 2026-10-19).
      e.group.add(skeletonClone(m));
      e.loaded = true;
      // The joint-node index is of the glb's nodes: one cached off the bare
      // group before the glb landed would be empty for ever.
      e.jointNodes = null;
      // The seat table on these fresh nodes. The survey's order is the law
      // the server's `seatIndex` addresses (root first, seat-survey.js), so
      // a seat index off the wire indexes this directly.
      e.survey = surveyVehicle(e.group);
      e.spin = collectSpinPairs(e.group);
      // Registration waits for a pose: `addOwner` bakes the hull where it
      // stands, and a hull baked at the origin would have to be published
      // as a moved owner forever (below).
      if (e.posed) register(e);
    }).catch(() => { e.failed = true; });
    return e;
  }

  /**
   * Every hull template in the server's object table, fetched now: a retail
   * client loads every model with the level, so a hull is solid the tick it
   * comes into scope, where this page fetched its glb only then. The world
   * dump names every object (its CreateObject) long before any comes into
   * scope, so the models load during the dump. Resolves when all have.
   */
  const warmed = new Map();   // template -> the model promise
  function prewarm(client) {
    if (disposed || !client) return Promise.resolve();
    for (const [id, v] of client.vehicles ?? []) {
      if (!v?.template || warmed.has(v.template) || !isHull(v) || client.playerOwned?.(id)) continue;
      warmed.set(v.template, Promise.resolve(ctx.model?.(v.template)).catch(() => null));
    }
    return Promise.all(warmed.values());
  }

  /** The server's hulls by template: `[{ name, n }]`, `n` how many of it
   *  the object table holds (level-load.js parks that many, net-room.js
   *  `serverHullPool`). */
  function hullTemplates(client) {
    const counts = new Map();
    for (const [id, v] of client?.vehicles ?? []) {
      if (!v?.template || !isHull(v) || client.playerOwned?.(id)) continue;
      counts.set(v.template, (counts.get(v.template) ?? 0) + 1);
    }
    return [...counts].map(([name, n]) => ({ name, n }));
  }

  /** Radius around a body within which an unready hull holds it (the
   *  Enterprise's own is 148 m). */
  const DECK_REACH_M = 160;
  /**
   * Whether a hull the server has in scope near (x, y, z) has no collider on
   * this page yet: no entity, or one whose glb has not arrived. A body stood
   * there before it does falls through the deck it is meant to stand on.
   * A hull whose model failed counts as ready; nothing will come.
   */
  function pendingNear(client, x, y, z) {
    if (disposed || !client || !Number.isFinite(x) || !Number.isFinite(z)) return false;
    const driven = ctx.drivenId?.() ?? null;
    for (const [id, v] of client.vehicles ?? []) {
      if (!v?.template || v.inScope === false || id === driven) continue;
      if (!isHull(v) || client.playerOwned?.(id)) continue;
      const e = entities.get(id);
      if (e?.registered || e?.failed) continue;
      const live = client.remoteVehicle?.(id) ?? null;
      const at = live ?? (v.spawnPos ? { x: v.spawnPos[0], y: v.spawnPos[1], z: v.spawnPos[2] } : null);
      if (!at || !Number.isFinite(at.x) || !Number.isFinite(at.z)) continue;
      const reach = e?.radius > 0 ? e.radius : DECK_REACH_M;
      if (Math.hypot(at.x - x, at.z - z) > reach) continue;
      if (Number.isFinite(at.y) && Number.isFinite(y) && Math.abs(at.y - y) > reach) continue;
      return true;
    }
    return false;
  }

  /**
   * Every propeller, rotor and screw in a loaded hull, as `model-clips.js`
   * `collectAnimations` gathers them: the blade mesh and the blurred disc the
   * exporter kept as real siblings (`extras.propellerBlur`), paired with the
   * Engine they hang under. Only pairs under an Engine are kept -- one under
   * no engine is a legacy asset the page turns from a baked clip, and that
   * clip is not ours to run on someone else's hull.
   */
  function collectSpinPairs(root) {
    const pairs = [];
    root.traverse(obj => {
      const blur = obj.userData?.propellerBlur;
      if (!blur) return;
      const staticKey = lodNodeKey(blur.static), blurredKey = lodNodeKey(blur.blurred);
      const staticNode = obj.children.find(c => lodNodeKey(c.name) === staticKey);
      const blurredNode = obj.children.find(c => lodNodeKey(c.name) === blurredKey);
      const engine = engineOfLodPair(obj);
      if (!staticNode || !blurredNode || !engine) return;
      const pair = { static: staticNode, blurred: blurredNode, engine,
                     threshold: blur.comparisons?.[0] ?? 0.07, ...lodSpinState(staticNode, blurredNode) };
      // Standing still until the server says otherwise: blade shown at its
      // authored pose, disc hidden, exactly as a model loads with its engine
      // off (`Engine+0x142` clear, PHY-14).
      pair.static.visible = true;
      pair.blurred.visible = false;
      poseLodSpin(pair);
      pairs.push(pair);
    });
    return pairs.length ? pairs : null;
  }

  /**
   * One frame of this hull's propellers, from the revs the SERVER sent for its
   * Engine children (`net-relay.js` `revs`, the ghost's `E` bodies in
   * template tree order). A client is told these -- it does not derive them:
   * `EngineNetworkable::updateStateMask` (0x08227620) puts `PhysicsEngine+0xa0`
   * on the wire under mask bit 0x080, and `setNetUpdate` (0x08227da0) writes
   * it back to the same offset, which is what the tail of
   * `PhysicsEngine::updatePhysics` spins the first child LodObject from
   * (PHY-30, `engine-spin.js`).
   *
   * The figure is 80% of the server's and is used as it arrives: the writer
   * divides by 1.25 and the reader drops its `max` argument, so retail's own
   * remote propellers turn at revs/1.25.
   * Measured live: a parked plane sits at 0.000 and a flying one tops out at
   * 0.96, which is the engine's 1.2 clamp over 1.25.
   *
   * Pairing revs to pairs: index for index while the counts agree (a B17 sends
   * four engine bodies and carries four propellers), otherwise every pair
   * takes the first engine's revs. One throttle drives all of a plane's
   * engines, so the two differ only for a hull losing one.
   */
  function spin(e, revs, dt) {
    if (!e.spin || !Array.isArray(revs) || !revs.length) return;
    const ticks = Math.max(0, dt) * ENGINE_TICK_HZ;
    if (!(ticks > 0)) return;
    const byIndex = revs.length === e.spin.length;
    for (let i = 0; i < e.spin.length; i++) {
      const pair = e.spin[i];
      const r = Number.isFinite(byIndex ? revs[i] : revs[0]) ? (byIndex ? revs[i] : revs[0]) : 0;
      stepLodSpin(pair, r, ticks);
      pair.static.visible = !discAt(r, pair.threshold);
      pair.blurred.visible = !pair.static.visible;
      poseLodSpin(pair);
    }
  }

  /**
   * The hull's engine on the page's sound rack, while a remote crews it or its
   * engine is turning over. Nothing claimed it before: the replica renderer
   * and these entities both drew a bot's Corsair, Sherman or Daihatsu in
   * silence, where a replay's hulls sound (`replay-hulls.js` `updateAudio`).
   *
   * The rack plays an engine from a drive (`vehicle-audio.js`
   * `_engineControl`): `engineRpm(name)`, `state.velocity` and
   * `engineRunning`. A retail client is in the same position for a hull
   * someone else drives. It does not simulate that engine; `setNetUpdate`
   * (0x08227da0) writes the ghosted revs back to `PhysicsEngine+0xa0`, and
   * `Engine::updateSound` (0x0823e930) plays the note from that same field.
   * So the note follows the revs the server sent (`net-relay.js` `revs`),
   * exactly as the propellers do (`spin`), and the speed comes from the drawn
   * motion. A ship backing off sends negative revs. The note reads the
   * magnitude of the revs, as the spin does.
   */
  function audioDrive(e) {
    if (e.audioDrive) return e.audioDrive;
    e.audioDrive = {
      state: { velocity: { x: 0, y: 0, z: 0 }, throttle: 0, airspeed: 0 },
      engineRunning: false,
      // One throttle drives all of a hull's engines (see `spin`), so the
      // script's Engine takes the hull's largest revs.
      engineRpm: () => e.audioDrive.state.throttle,
    };
    return e.audioDrive;
  }

  /** The drawn velocity: the frame's move, smoothed over about a tenth of a
   *  second so a snapshot's lerp step does not flutter the note. */
  function trackVelocity(e, dt) {
    const p = e.group.position;
    if (e.voicePos && dt > 0) {
      const v = audioDrive(e).state.velocity;
      const k = Math.min(1, dt * 10);
      v.x += ((p.x - e.voicePos.x) / dt - v.x) * k;
      v.y += ((p.y - e.voicePos.y) / dt - v.y) * k;
      v.z += ((p.z - e.voicePos.z) / dt - v.z) * k;
      e.voicePos.copy(p);
    } else {
      e.voicePos = p.clone();
    }
  }

  function voice(e, v, occupied, dt) {
    const revs = Array.isArray(v.revs) ? v.revs : [];
    let top = 0;
    for (const r of revs) if (Number.isFinite(r) && Math.abs(r) > top) top = Math.abs(r);
    const wrecked = !!v.destroyed || !!e.damageable?.destroyed;
    const want = e.loaded && !wrecked && (occupied || top > 0.01);
    if (want) {
      const drive = audioDrive(e);
      trackVelocity(e, dt);
      drive.state.throttle = top;
      drive.engineRunning = true;
      if (!e.voiced) {
        ctx.claimVehicleAudio?.(`server:${e.id}`, e.group, drive);
        e.voiced = true;
      }
    } else if (e.voiced) {
      e.voiced = false;
      e.voicePos = null;
      if (e.audioDrive) e.audioDrive.engineRunning = false;
      // A wreck goes silent at once, as a replayed one does; an engine that
      // stops winds down over the rack's shut-down tail.
      if (wrecked) ctx.cutVehicleAudio?.(e.group);
      else ctx.releaseVehicleAudio?.(`server:${e.id}`, e.group);
    }
  }

  /** Its hulls into the collider and its Armor into the damageables, at the
   *  pose it is standing in now -- which is the server's, because `place`
   *  runs before the glb arrives and again every frame after. */
  function register(e) {
    if (e.registered) return;
    e.registered = true;
    e.group.updateWorldMatrix(true, true);
    e.bakedInverse = e.group.matrixWorld.clone().invert();
    _box.setFromObject(e.group);
    if (!_box.isEmpty()) {
      _box.getSize(_size);
      e.radius = _size.length() / 2;
    }
    const collider = ctx.collider?.();
    e.owner = collider?.addOwner?.(e.group) ?? -1;
    if (e.owner >= 0) {
      surfaceHullArmor(e);
      e.damageable = ctx.registerDamageable?.(e.owner, e.group, {
        spawned: true, onRemoved: () => drop(e.id),
      }) ?? null;
    }
  }

  /**
   * The hull's Armor lives on the glb's PlayerControlObject node (its
   * `userData.armor`, stamped at bake and read by level vehicles as
   * `level-statics.js` does), never on the bare group the server builds -- that
   * carries only `control`. Surface it (and the `physics` the submarine crush
   * reads, and the PCO kind a repair depot matches) onto the group the
   * damageable is keyed to. Without it `vehicleDamage.add` finds no hit points,
   * returns null, and the hull is never a damageable: the server streams its
   * wreck's pose but `wreckVehicle` never fires, so a bombed Sherman keeps its
   * intact mesh (owner's report, live 2026-10-19). Registration only runs once
   * the glb has loaded (`sync` gates on `e.loaded`), so the node is present.
   */
  function surfaceHullArmor(e) {
    if (e.group.userData.armor) return;
    let hull = null;
    e.group.traverse(o => { if (!hull && o !== e.group && o.userData?.armor) hull = o; });
    if (!hull) return;
    e.group.userData.armor = hull.userData.armor;
    if (hull.userData.physics && !e.group.userData.physics) e.group.userData.physics = hull.userData.physics;
    if (hull.userData.templateKind) e.group.userData.templateKind = hull.userData.templateKind;
  }

  /** The server's pose for this frame. `pose` is `{x, y, z, q}` in the
   *  page's frame (`net-relay.js` `remoteVehicle`, already lerped through
   *  the render lookback). */
  function place(e, pose) {
    if (!pose) return;
    // CreateObject's position is three raw float32s off the wire and the
    // server does send NaN heights (El Alamein's PanzerIV 554 came as
    // [1330.36, NaN, 1361.35], live 2026-10-18): a NaN that reaches the
    // group poisons its matrix, the collider bake and every map read of it.
    // Finite x/z with a bad y stands on the ground; a bad x or z is no pose.
    if (!Number.isFinite(pose.x) || !Number.isFinite(pose.z)) return;
    if (!Number.isFinite(pose.y)) {
      const g = ctx.groundY?.(pose.x, pose.z);
      if (!Number.isFinite(g)) return;
      pose = { ...pose, y: g };
    }
    // Nothing to do for a hull standing exactly where it stood: the matrix
    // walk and the collider publish below are the frame cost, and on a
    // level where 40-odd of the 46 are parked they are nearly all waste.
    // (Measured cost unknown: a slow headless page that prompted this turned
    // out to be two Chromiums contending, not this work -- the same page ran
    // as slowly with the mode off. Kept because it is right, not because it
    // was the culprit.)
    const still = e.last && e.posed && e.group.visible === e.loaded
      && Math.abs(e.last[0] - pose.x) <= POSE_EPS
      && Math.abs(e.last[1] - pose.y) <= POSE_EPS
      && Math.abs(e.last[2] - pose.z) <= POSE_EPS
      && (!pose.q || (Math.abs(e.last[3] - pose.q[0]) <= QUAT_EPS
                      && Math.abs(e.last[4] - pose.q[1]) <= QUAT_EPS
                      && Math.abs(e.last[5] - pose.q[2]) <= QUAT_EPS
                      && Math.abs(e.last[6] - pose.q[3]) <= QUAT_EPS));
    if (still) return;
    e.group.position.set(pose.x, pose.y, pose.z);
    if (pose.q) e.group.quaternion.set(pose.q[0], pose.q[1], pose.q[2], pose.q[3]);
    e.group.updateMatrixWorld(true);
    e.posed = true;
    if (e.loaded) e.group.visible = true;
    e.last = [pose.x, pose.y, pose.z,
              pose.q?.[0] ?? 0, pose.q?.[1] ?? 0, pose.q?.[2] ?? 0, pose.q?.[3] ?? 1];
    // The first pose is the hull's baked one: it goes into the collider's
    // STATIC index, where the level's own vehicles live, and costs nothing
    // per cast. Only a hull that then moves is published as a moved owner.
    // `CollisionIndex.cast` walks every moved owner on every ray and sweep
    // and `setMovedOwner` takes the hull out of the static index, so making
    // all 46 of a level's vehicles moved owners would put the whole vehicle
    // set on that path. Reasoned from the collider, not measured: the slow
    // page that prompted the look was two headless Chromiums contending.
    // Registration needs BOTH the glb (there is nothing to bake without it)
    // and a pose (a hull baked at the origin would be a moved owner for
    // ever). Whichever arrives last does it, and bakes it where it stands.
    // Registering on the pose alone left 47 of 48 hulls with no collider
    // owner at all, because the first pose beats the glb.
    if (e.loaded && !e.registered) { register(e); return; }
    if (!e.registered) return;
    if (e.owner >= 0 && e.bakedInverse) {
      _fwd.multiplyMatrices(e.group.matrixWorld, e.bakedInverse);
      _inv.copy(_fwd).invert();
      ctx.collider?.()?.setMovedOwner?.(e.owner, _fwd.elements, _inv.elements,
        pose.x, pose.y, pose.z, e.radius);
    }
  }

  /**
   * The server's word on a hull: its hit points, and whether it is wrecked.
   * Nothing else may decide either in this mode. The page's own abandon
   * clock cannot touch these (an object registered `spawned: true` has none,
   * EMT-11 -- which is why an idling APC no longer blows up ten seconds
   * before the server's does), but a local round can still bite the Armor,
   * and this overwrites that the moment the server's row arrives: the same
   * damage-to-the-difference idiom `net-room.js` `applyObject` uses to bring
   * a static to the server's number.
   */
  function hull(id, hp, destroyed) {
    const e = entities.get(id);
    const armor = e?.damageable;
    if (!armor) return false;
    // A hull that crosses into destruction this call must be wrecked, exactly
    // as a local round does it (`vehicle-hits.js`: `if (change.died)
    // page.wreckVehicle(...)`). `armor.damage` only lowers the hit points; it
    // is `wreckVehicle` that places the wreck model, plays the death tier and
    // retires the body. Without this call the server's kill silently zeroed
    // the Armor and left the intact mesh standing -- the owner's "crashed
    // where you'd expect but no wrecked hull" (2026-10-18). The wreck lingers
    // in this mode until the server's own `vehicleGone` clears it
    // (`stepWrecks`'s `remote` branch); nothing local removes it.
    const wasDestroyed = armor.destroyed;
    if (destroyed) {
      if (!armor.destroyed) armor.damage(armor.hitPoints + 1);
    } else if (!Number.isFinite(hp)) {
      return false;
    } else {
      const diff = armor.hitPoints - hp;
      if (diff > 0.05) armor.damage(diff);
      else if (diff < -0.05 && !armor.destroyed) armor.heal?.(-diff);
    }
    if (!wasDestroyed && armor.destroyed) ctx.wreckVehicle?.(armor);
    return true;
  }

  function drop(id) {
    const e = entities.get(id);
    if (!e) return;
    entities.delete(id);
    if (e.voiced) ctx.releaseVehicleAudio?.(`server:${e.id}`, e.group);
    // Give the Armor back before the owner is reused: now that these hulls
    // register as damageables (`register`), a dropped one that kept its row
    // would leak a `vehicleDamage`/`damageVisuals` entry every respawn.
    if (e.owner >= 0 && e.damageable) ctx.unregisterDamageable?.(e.owner);
    if (e.owner >= 0) ctx.collider?.()?.clearMovedOwner?.(e.owner, { enable: false });
    e.group.parent?.remove(e.group);
    ctx.onRemoved?.(id);
  }

  /**
   * One frame. `client` is the relay client: `client.vehicles` is the
   * server's object table (id -> {id, template, ...}) and
   * `client.remoteVehicle(id, nowMs)` its pose at the drawn moment. Every
   * object the server has gets an entity; every entity the server no longer
   * has goes.
   */
  function sync(client, nowMs) {
    if (disposed || !client) return;
    // The spin is cumulative per tick, so it needs the frame's own length.
    const dt = lastSync == null ? 0 : Math.min(0.25, Math.max(0, (nowMs - lastSync) / 1000));
    lastSync = nowMs;
    const driven = ctx.drivenId?.() ?? null;
    const own = ctx.ownId?.() ?? null;
    const seen = new Set();
    for (const [id, v] of client.vehicles ?? []) {
      if (!v?.template) continue;
      // Out of this client's ghost scope, or never in it: retail has the
      // object disabled, off the grid it draws and collides from, so the
      // page has no entity for it either (no model, no collider, no Armor).
      // It returns on the server's next record for it (net-relay.js
      // `inScope`). A row without the field (an older feed) is drawn as before.
      // Never the hull this page mans, though: the server scopes a control
      // object out the moment a player takes it and back in a tick or two
      // later (Wake's AA_Allies 528: enterVehicle, k:"d" 52 ms on, k:"o"
      // 48 ms after that). A frame in that gap dropped the entity the seat
      // was bound to and built a fresh one at its rest angle, so the seat's
      // aim rig turned a copy no longer in the scene and the drawn gun never
      // moved (the owner's Defgun and AA gun, 2026-10-24).
      if (v.inScope === false && id !== own) continue;
      // The hull this page drives is drawn by its own prediction, not here: a
      // second copy at the server's pose is the clone the owner saw drift and
      // stutter. Left out of `seen`, so the drop-loop below takes this entity
      // and its collider away while the page owns it; a fresh one returns from
      // the object table the moment the page gets out.
      if (id === driven || !isHull(v) || client.playerOwned?.(id)) continue;
      seen.add(id);
      const e = ensure(id, v.template, v.gen ?? 0);
      // The server's live transform where it sends one; otherwise the pose
      // it created the object at. Most of a level's vehicles are parked and
      // never move, and the server sends no transform for them at all.
      const live = client.remoteVehicle?.(id, nowMs) ?? null;
      place(e, live ?? (v.spawnPos
        ? { x: v.spawnPos[0], y: v.spawnPos[1], z: v.spawnPos[2], q: v.spawnQ ?? null }
        : null));
      // The server's standing word on this hull's hit points, applied ONCE the
      // first time the entity has an Armor -- NOT every frame, which would heal
      // away a local round the instant it bit (the "a local round can still
      // bite the Armor" window `hull` documents). Registration can land in
      // `place` here or in the glb's own async callback (`ensure`), so a latch
      // on the entity catches it either way. A hull is wrecked by a `hull` row
      // event (`net-room.js` `noteHull`), but that event fires while a hull the
      // page DRIVES has no entity (`id === driven` above drops it); the
      // player's own hull comes back from the table the moment the crash ends
      // the drive, and this latch is the only place that standing state -- a
      // wreck -- reaches the fresh entity. `hull` is idempotent on a kill
      // (guarded by the destroyed transition) and a no-op when hp is unknown.
      if (e.registered && e.damageable && !e.standingApplied
          && (v.destroyed || Number.isFinite(v.hp))) {
        e.standingApplied = true;
        hull(id, v.hp ?? null, !!v.destroyed);
      }
      // Its turning parts (a tank's tower, a gun's barrel), where the server
      // ghosts them (the j rows, interpolated by `net-relay.js jointsAt`).
      // The replica renderer applied these, and server-authority mode stood
      // its own hulls without them: every remote turret froze at its authored
      // angle while retail players traversed (the replica loop never runs in
      // this mode, netcode-render.js `replicateVehicles`). Never the hull
      // this page controls: the server ghosts nothing about it while it is
      // ours (the rows in the table are from before boarding), and the
      // player's own traverse owns those nodes (`correctSeatAim` squares it
      // with the ack's word).
      if (e.loaded && live?.joints?.length && id !== own) {
        applyJoints(e, live.joints);
      }
      spin(e, v.revs, dt);
      voice(e, v, !!live?.occupied, dt);
    }
    for (const id of [...entities.keys()]) if (!seen.has(id)) drop(id);
  }

  // Called once before drawing either passengers or hulls. The collision
  // owner is the actual floor found by the walker's contact test. A player
  // riding in a seat has no floor contact and uses his ship instead.
  let lastBody = null, spawnedAt = 0;
  function prepareDeck(client, nowMs, body) {
    if (!client?.prepareDeck || disposed) return;
    if (body !== lastBody) { lastBody = body; spawnedAt = nowMs; }
    const own = ctx.ownId?.();
    let deck = null;
    if (own != null) {
      if (own !== ctx.drivenId?.()) deck = entities.get(own);
    } else if (body?.floorOwner >= 0) {
      for (const e of entities.values()) if (e.owner === body.floorOwner) { deck = e; break; }
    }
    if (deck?.group.userData.physics?.vehicleCategory !== 'VCSea'
        || client.vehicles.get(deck.id)?.gen !== deck.gen) deck = null;
    const shift = client.prepareDeck(deck?.id, deck?.radius, nowMs - spawnedAt < 2000, nowMs);
    // Changing the render delay does not accelerate the walker. Apply the
    // same shift to the previous deck pose used by deckPointVelocity.
    const prior = deck && shift && body?._deckTrack?.prev.get(deck.owner);
    if (prior) for (let i = 0; i < 3; i++) prior[12 + i] += shift[i];
  }

  function dispose() {
    disposed = true;
    for (const id of [...entities.keys()]) drop(id);
  }

  /** For a headless check: what stands on the field, and where. */
  function debug() {
    return [...entities.values()].map(e => ({
      id: e.id, template: e.template, loaded: e.loaded, posed: e.posed,
      visible: !!e.group?.visible,
      // What the group would actually draw: `visible` and `loaded` were both
      // true on hulls whose shared model had been taken by another hull of
      // the template, and on a respawn whose model a wreck had hidden.
      meshes: (() => {
        let n = 0;
        e.group?.traverseVisible?.(o => { if (o.isMesh && !o.userData?.collision) n++; });
        return n;
      })(),
      owner: e.owner, seats: e.survey?.order?.length ?? 0,
      props: e.spin?.length ?? 0,
      spin: e.spin?.map(p => +(p.revs ?? 0).toFixed(3)) ?? null,
      // The turning parts the server's j rows have posed on this hull
      // (`applyJoints` builds the node index on first use), and a tower
      // node's worn rotation, so a headless check can see a turret turn.
      jointNodes: e.jointNodes ? e.jointNodes.size : null,
      tower: (() => {
        if (!e.jointNodes) return null;
        for (const [name, node] of e.jointNodes) {
          if (/tower|turret/.test(name)) {
            return [name, ...[node.quaternion.x, node.quaternion.y, node.quaternion.z, node.quaternion.w]
              .map(v => +v.toFixed(4))];
          }
        }
        return null;
      })(),
      // Never throws: a diagnostic that dies on one bad row hides the rest.
      at: e.posed ? [e.group.position.x, e.group.position.y, e.group.position.z]
        .map(v => (Number.isFinite(v) ? +v.toFixed(1) : null)) : null,
    }));
  }

  /** The server's id for a node in one of these hulls, or null: the group
   *  itself or anything under it. `net-room.js` `netVehicleIdFor` reads the
   *  LEVEL's nodes, and in this mode the hull a player stands in is not a
   *  level node at all, so every lookup that identifies the occupied hull
   *  -- the seat bookkeeping, the hull correction, the aim drift -- needs
   *  this instead. */
  function idForNode(node) {
    for (let n = node; n; n = n.parent) {
      for (const e of entities.values()) if (e.group === n) return e.id;
    }
    return null;
  }

  return { sync, prepareDeck, drop, hull, dispose, debug, entities, idForNode, prewarm, pendingNear, hullTemplates,
           entityFor: id => entities.get(id) ?? null };
}
