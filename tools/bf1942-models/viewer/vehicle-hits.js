// What a round does when it lands: its direct hit and its splash on the
// hulls and the soldiers (the human, the bots on foot), the tier each hit
// hull shows, the HP-15 input gate on the hull the player sits in and his
// hull's bar, and whose gun fired it. Also the pilot checkbox's own pick of
// a vehicle. Lifted out of map.html (features/vehicle-instance-refactor
// Part 2); `vehicle-damage.js` stays the damage law.

import * as THREE from 'three';
import { findVehicle, findVehicles } from './vehicle-discovery.js';
import { classifyRoot } from './seats.js';
import { soldierExposure, worldBlocker } from './soldier-exposure.js';
import { CHARACTER_HEIGHT } from './physics.js';
import { BOT_BODY_RADIUS, BOT_BODY_HEIGHT, BOT_BODY_MATERIAL } from './bot-referee.js';
import { damageFactor } from './projectile-damage.js';
import { roundHit, soldierTemplateValue } from './soldier-death.js';
import {
  BLAST_SEPARATION_MIN, Knockback, VANILLA_SOLDIER_FORCE, soldierBlastAcceleration,
  objectBlastAcceleration, blastPushPoint,
} from './knockback.js';
import { seatAnchor } from './seat-body.js';
import { skeletonHit } from './skeleton-hit.js';
import { FRIENDLY_FIRE_SHIPPED, friendlyDamage, roundPasses } from './friendly-fire.js';
import { hitFromDirAlpha, hitFromDirOctantAxes } from './hud.js';
import { inWaterOwners } from './world-damage.js';
import { armorExplosion, deathBlastRecord, roundWeapon } from './vehicle-damage.js';
import { damageModifier, materialDamage, roundAttackerMaterial } from './crash-damage.js';

/**
 * Built once by the page, where this code used to sit. `page` hands in
 * what it reads of the rest of the page, as getters (a binding the page
 * reassigns is read live):
 * `applyDamage`, `applyDamageToPlayer`, `bodyAt`, `bots`, `camera`, `capsulesOf`, `collider`,
 * `currentRoot`, `damageLanded`, `damageVisuals`, `feedVehicleHud`,
 * `hitMarksFromServer` (optional: on a real server the crosshair's marks are
 * the server's word, not the page's rounds), `friendlyFire` (optional: the server's friendly-fire percentages, the shipped
 * `ServerSettings.con`'s when absent), `guns`,
 * `LOCAL_PLAYER`, `noteLocalAttack` (optional: the message log's record of
 * who hit the human, and how), `occupancy`, `optOnFoot`, `optPilot`,
 * `raiseHitIndication` (optional: a headless runner has no crosshair),
 * `reportImpact` (optional: in a room, the server prices the landing instead),
 * `seatRoundsFromServer` (optional: the room flies its seat guns itself, so
 * the page's own seat round reports and marks nothing),
 * `showDamageTier`,
 * `soldier`, `soldierArmor`, `soldierBody` (optional: `gaits.json`'s, for the
 * blast's push), `soldierDead`, `soldierTemplateFor` (optional), `stepWrecks`,
 * `triggerHitIndicator` (optional: the HUD's damage wash, as on foot),
 * `vehicleDamage`, `vehicles`, `world`, `wreckVehicle`.
 */
export function createVehicleHits(page) {
  const vehicleHits = {};

  /** `calcDamage` (`friendly-fire.js`) at the page's percentages. */
  const priceFriendly = (damage, opts) =>
    friendlyDamage(damage, { ...opts, settings: page.friendlyFire ?? FRIENDLY_FIRE_SHIPPED });

  /* The DamageableVehicle the player is sitting in.
   *
   * `registerDamageables` hands the world the same `(owner, node)` pairs it puts
   * in `damageVisuals`, and the world keeps them in a `nodeOwners` WeakMap — so
   * `World.occupiedDamageable` answers this in one lookup where the loop below
   * walks every Armored object in the level. It is asked twice a frame while
   * seated (the HUD's hit-point bar and the burn-down check in `stepDamage`).
   *
   * The scan is kept for the one state the world cannot answer from: `addPlayer`
   * runs only from `setOnFoot(true)`, so a player who never left free fly and
   * climbed straight into a hull through the pilot checkbox has no world player
   * record, and `setPlayerVehicle` silently did nothing for him. Requiring the
   * world's own `player.occupancy` to BE this page's `occupancy` is what makes
   * the fast path exactly the slow one: same node, same owner, same set.
   */
  function occupiedVehicleDamage() {
    if (!page.occupancy?.root) return null;
    if (page.world?.player(page.LOCAL_PLAYER)?.occupancy === page.occupancy) {
      return page.world.occupiedDamageable(page.LOCAL_PLAYER);
    }
    for (const [owner, visual] of page.damageVisuals) {
      if (visual.node === page.occupancy.root) return page.vehicleDamage.get(owner);
    }
    return null;
  }

  /**
   * HP-15's gate for the vehicle the player is in, re-read every tick:
   * `{ blocked, rotationalScale }`. The world runs it (world.js #vehicleTick)
   * and frame() copies that tick's answer into this object so the camera shells
   * (pilot/drive/manned below) and the mobile UI read the same values they
   * always read.
   *
   * `vehicle-damage.js`'s `inputGate` is the rule and carries the addresses. The
   * two things this arrangement preserves are WHEN and WHERE:
   *
   *   - **When.** Every tick, against the live Armor, never latched when a
   *     shell landed. The engine's own two bytes (`SimpleObject+0xed`/`+0xee`)
   *     are persistent state cleared only by the wreck-respawn timer, so polling
   *     matches them — and it is also what makes the gate apply to a hull killed
   *     some *other* way. A vehicle burnt down by `hpLostWhileCriticalDamage`,
   *     drowned, or killed by the combat area's own per-tick `giveDamage`
   *     (which damages the occupied hull through this same `Armor`) refuses the
   *     driver exactly as one killed by a shell does, because none of them are
   *     special-cased: all four write hit points and this reads them back.
   *   - **Where.** `occupancy.turret.inputScale` is the single multiplier
   *     `seats.js` spends (its own `TurretRig.inputScale` comment says why it
   *     lands on the input rather than on the servo), which covers the driver's
   *     turret in `drive()` and a gunner's in `manned()` alike. The harder
   *     destroyed gate is `drive()`'s, below.
   *
   * `PlayerControlObject::handlePlayerInput`'s early return is per-PCO and so
   * covers a destroyed plane too. Its turret input IS already scaled, because
   * that goes through the same rig.
   */
  const vehicleInput = { blocked: false, rotationalScale: 1 };
  /** The world's HP-15 gate answer for the local player this tick (`gate` is
   *  the step's readback; none when he has no record). */
  function readGate(gate) {
    vehicleInput.blocked = gate?.blocked ?? false;
    vehicleInput.rotationalScale = gate?.rotationalScale ?? 1;
  }

  // The HP last pushed into the HUD, so a moving bar costs one compare per frame
  // rather than a full `feedVehicleHud()`.
  vehicleHits.fedVehicleHp = null;

  /** Step every damageable thing and reconcile what it is drawing.
   *  The world's step() has already run the drowning (HP-5) and burn passes and
   *  reported every tier/died change in `step.damage`; this half is the scene:
   *  a tier effect, a wreck, the linger-and-fade, and the driver's own HP bar.
   */
  function stepVehicleDamage(step, dt) {
    if (!page.vehicleDamage.size) return;
    // The world's own damage this step, each a `giveDamage` on the hull's
    // root: a crash (object or water: the world origin; the ground: the
    // contact point; the kill material's `Pos3` is unread, so no arc), and
    // the Armor's own clocks, which push the world origin (HFD-13).
    for (const crash of step.crashes ?? []) {
      if (!(crash.lost > 0)) continue;
      const source = crash.kill ? null
        : crash.other != null || crash.water ? WORLD_ORIGIN
          : { x: crash.at[0], y: crash.at[1], z: crash.at[2] };
      // A kill's `damage` is already the engine's 1e10 (`KILL_DAMAGE`).
      washSeatedCrew(page.vehicleDamage.get(crash.owner), crash.damage, source);
    }
    for (const tick of step.timedDamage ?? []) {
      washSeatedCrew(tick.vehicle, tick.amount, WORLD_ORIGIN);
    }
    for (const change of step.damage) {
      if (change.changed) page.showDamageTier(change.vehicle, change.tier);
      if (change.died) {
        page.wreckVehicle(change.vehicle);
        deathBlast(change.vehicle);
      }
    }
    page.stepWrecks(dt);
    // `feedVehicleHud` runs on entry and on a seat switch, not per tick for a
    // driver — so without this the bar of the tank you are sitting in would stay
    // where it was when you climbed in while the thing burned down under you.
    const live = occupiedVehicleDamage();
    const hp = live ? live.hitPoints : null;
    if (hp !== vehicleHits.fedVehicleHp) {
      vehicleHits.fedVehicleHp = hp;
      if (live) page.feedVehicleHud();
    }
  }

  /** The engine's world origin, which the exporter's z mirror leaves where it is. */
  const WORLD_ORIGIN = Object.freeze({ x: 0, y: 0, z: 0 });
  // Scratch for `washSeatedCrew`'s reading of the hull's frame.
  const hullPos = new THREE.Vector3();
  const hullQuat = new THREE.Quaternion();
  const hullForward = new THREE.Vector3();
  const hullRight = new THREE.Vector3();

  /**
   * The red wash `_giveDamage` gives everyone seated in a hull that takes
   * damage, for the local player when `vehicle` is the hull he sits in.
   *
   * `_giveDamage` walks up from the damaged object to its first
   * PlayerControlObject and washes every seat in that PCO's `getPcos()` map,
   * which a root PCO fills with itself and every seat under it (ledger HFD-10).
   * In vanilla and both expansions the damaged object is always the hull's
   * root, whatever part was struck, so any seat washes (HFD-11). So does the
   * octant's frame: the hull's own origin and its forward and right, never
   * the seat's or the view's. The alpha is the priced damage over the hull's
   * max HP. `source` is the damage's `Pos3`, in this page's frame, or null
   * for one this page cannot name: direction 1, the wash with no arc.
   */
  function washSeatedCrew(vehicle, amount, source) {
    const root = page.occupancy?.root;
    if (!root || !vehicle || !page.triggerHitIndicator) return;
    if (vehicle !== occupiedVehicleDamage()) return;
    let dir = 1;
    if (source) {
      root.getWorldPosition(hullPos);
      root.getWorldQuaternion(hullQuat);
      hullForward.set(0, 0, -1).applyQuaternion(hullQuat);
      hullRight.set(1, 0, 0).applyQuaternion(hullQuat);
      dir = hitFromDirOctantAxes(hullPos, hullForward, hullRight, source);
    }
    page.triggerHitIndicator(dir, hitFromDirAlpha(amount, vehicle.maxHitPoints));
  }

  /** Where a round's damage arc points: where it left the barrel
   *  (`Projectile+0x134`, HFD-4), which the hit record carries. */
  function roundSource(record) {
    const at = record?.origin;
    return at ? { x: at[0], y: at[1], z: at[2] } : null;
  }

  /** Re-pick a just-damaged vehicle's tier on the frame the damage landed. */
  function reconcileDamaged(vehicle) {
    // Straight to `update(0)` rather than waiting for the next frame: a killing
    // shot should explode on the frame it lands, not one frame later. A zero dt
    // cannot advance the burn accumulator, so this only re-picks the tier.
    // In the water a death is the `-1` tier (ARM-11: `Armor+0x10`), which is
    // what leaves a PT boat's raft; the world's own water test decides it.
    const inWater = !!(page.world && inWaterOwners(page.world)?.has(vehicle.owner));
    const result = vehicle.update(0, { inWater });
    if (result.changed) page.showDamageTier(vehicle, result.tier);
    if (result.died) {
      page.wreckVehicle(vehicle);
      deathBlast(vehicle);
    }
  }

  /** Scratch for `splashTargets`' world-position reads. */
  const splashPos = new THREE.Vector3();

  /**
   * `MaterialManager.material 40` — the soldier's own defending material, the
   * one `damageMod(205, 40)` keys a grenade's splash off. Same constant
   * `fall-damage.js` uses for the ground-versus-soldier pair.
   */
  const SOLDIER_SPLASH_MATERIAL = 40;

  /**
   * Everything with an Armor that a blast could reach, as `applySplash` wants it:
   * world positions, because `vehicle-damage.js` stays free of three.js. The
   * distance is to the object's origin, which is what the engine measures too
   * (`handleExplosionOnObject`, HP-9) — a tank is not hurt less for being hit on
   * the far corner of its hull.
   *
   * A soldier arrives carrying his own `Armor` and `soldier: true`, which is what
   * earns him HP-10's exposure term. There is one: the player, when he is on foot
   * and alive. He is not a placed object and has no owner id, which is exactly
   * why `applySplash` used to miss him. (The decorative figures that used to
   * stand on the spawn pads were the other kind, and they are gone — see
   * `soldierSpawns` further down for what they actually drew.)
   *
   * A soldier's **object origin** is one metre above his feet
   * (`setCharacterHeight -1.00`, `physics.js`'s `CHARACTER_HEIGHT`), and that is
   * the point both the distance and the exposure samples are measured from.
   */
  function splashTargets() {
    const targets = [];
    for (const [owner, visual] of page.damageVisuals) {
      // A wreck stays a target until it is removed: `applySplash` prices it
      // only for a caller that pushes it (`wrecks`), since a blast still
      // shoves a wreck's body (HP-21, KNOCK-4), its own death blast included.
      if (visual?.removed) continue;
      // A hull no spawner has stood up is not in the world (`level-statics.js`
      // `markAbsent`): the other side's pad vehicle, a node parked for a
      // round's spawner. A blast where it waits finds nothing.
      if (visual.node.userData?.padAbsent || visual.node.userData?.cleared) continue;
      const pos = visual.node.getWorldPosition(splashPos);
      targets.push({ owner, x: pos.x, y: pos.y, z: pos.z });
    }
    if (page.soldier && page.soldierArmor && !page.soldierDead && page.optOnFoot.checked) {
      targets.push({
        owner: -1, armor: page.soldierArmor, soldier: true, pose: page.soldier.pose,
        playerId: page.LOCAL_PLAYER, splashMaterial: SOLDIER_SPLASH_MATERIAL,
        x: page.soldier.x, y: page.soldier.y + CHARACTER_HEIGHT, z: page.soldier.z,
      });
    }
    // The bots on foot are soldiers too: a bot-driven hull's shell reaches them.
    for (const bot of page.bots ?? []) {
      if (bot.vehicle) continue;
      const armor = page.world?.armorOf(bot.playerId);
      const s = page.world?.player(bot.playerId)?.soldier;
      if (!armor || armor.destroyed || !s) continue;
      targets.push({
        owner: -1, armor, soldier: true, pose: s.pose ?? 0, botId: bot.playerId,
        playerId: bot.playerId, splashMaterial: SOLDIER_SPLASH_MATERIAL,
        x: s.x, y: s.y + CHARACTER_HEIGHT, z: s.z,
      });
    }
    crewTargets(targets);
    return targets;
  }

  /** Scratch for `crewTargets`. */
  const crewPos = new THREE.Vector3();
  const crewQuat = new THREE.Quaternion();

  /**
   * The seated soldiers a blast splashes as soldiers in their own right
   * (HFD-12, gap audit entry 30). After a root's own
   * `handleExplosionOnObject`, `handleExplosion` (`0x08156ef0`) walks the
   * root's seat map (`getPcos`, vt+0x40, `0x08157167`) and splashes each
   * seat's occupant (`vt+0x10`, `0x08157189`) whose object flag bit 0 is
   * clear (`[occupant+4] & 1`, `0x08157198`) and who has an Armor up his
   * parents (`0x081571f6`), `handleExplosionOnObject(occupant)` at
   * `0x08157271`. Bit 0 is what `PlayerControlObject::enter` sets on a
   * soldier in a seat that reaches no `SeatObject` (SEAT-37): a tank's
   * driver is neither drawn nor splashed, a jeep's crew and an open gun's
   * gunner are. His distance and his exposure are his own, from his origin,
   * which is the seat object he is parented to; the push is not his
   * (`[+0x50] == 0` fails for a seated man, `0x081567ae`, KNOCK-4).
   */
  function crewTargets(targets) {
    const registry = page.vehicles;
    if (!registry?.instances) return targets;
    for (const inst of registry.instances.values()) {
      for (const [seatId, playerId] of inst.seats) {
        const seat = inst.occupancy?.seatInfo?.(seatId);
        if (!seat?.seatObjects?.length) continue;
        const local = playerId === page.LOCAL_PLAYER;
        const armor = local ? page.soldierArmor : page.world?.armorOf(playerId);
        if (!armor || armor.destroyed || (local && page.soldierDead)) continue;
        // Never twice: a man the on-foot pass already holds is not seated.
        if (targets.some(t => t.armor === armor)) continue;
        const anchor = seatAnchor(seat);
        if (!anchor?.getWorldPosition) continue;
        anchor.getWorldPosition(crewPos);
        targets.push({
          owner: -1, armor, soldier: true, seated: true, anchor,
          pose: page.world?.player(playerId)?.soldier?.pose ?? 0,
          botId: local ? undefined : playerId, playerId,
          splashMaterial: SOLDIER_SPLASH_MATERIAL,
          x: crewPos.x, y: crewPos.y, z: crewPos.z,
        });
      }
    }
    return targets;
  }

  /** Scratch for `pushHull`. */
  const _hullPush = { x: 0, y: 0, z: 0, force: 0 };
  const _hullAt = [0, 0, 0];
  const _hullAccel = [0, 0, 0];
  const _hullOrigin = [0, 0, 0];
  const _hullNormal = { x: 0, y: 1, z: 0 };

  /**
   * The push a blast gives a hull it priced above zero (KNOCK-4, KNOCK-5;
   * gap audit entry 2): `knockback.js` `objectBlastAcceleration` at the
   * point `blastPushPoint` clamps onto its bounding sphere, into its body
   * the way a gun's recoil goes in (`hull-bodies.js` `recoilOnHull`): the
   * parked body woken first (`setIsAwake`, vt `+0xd4`, `0x08156aa4`), a
   * driven one handed it through `DrivenBody`. The hull's own
   * `explosionForceMod` / `explosionForceMax` out of `damage.json`'s `armors`
   * table; nothing is pushed on a tree published before it, or for a hull
   * with no body (a gun on no physics node, `[+0x60]` null, `0x081569bf`).
   */
  function pushHull(hit, record) {
    const owner = hit.target?.owner;
    if (!(owner >= 0)) return null;
    const entry = page.world?.bodyWorld?.get(owner);
    const body = entry?.driven ?? entry?.parked?.body;
    if (!body?.addAccelerationAt) return null;
    const vehicle = hit.vehicle;
    const spec = armorExplosion(page.world?.damageTables, vehicle?.template ?? vehicle?.name);
    if (!spec) return null;
    const [bx, by, bz] = record.splashPoint ?? record.point;
    const yMod = record.splashYMod > 0 ? record.splashYMod : 1;
    const t = hit.target;
    if (hit.distance < BLAST_SEPARATION_MIN) {
      const n = [0, 1, 0];
      page.collider?.heightfield?.normal?.(bx, bz, n);
      [_hullNormal.x, _hullNormal.y, _hullNormal.z] = n;
    }
    objectBlastAcceleration({
      force: record.splashForce ?? undefined,
      radius: record.splashRadius,
      distance: hit.distance,
      offset: [t.x - bx, (t.y - by) * yMod, t.z - bz],
      axes: body.axes,
      forceMod: spec.explosionForceMod,
      forceMax: spec.explosionForceMax,
      terrainNormal: _hullNormal,
    }, _hullPush);
    if (!(_hullPush.force > 0)) return null;
    _hullOrigin[0] = t.x; _hullOrigin[1] = t.y; _hullOrigin[2] = t.z;
    blastPushPoint([bx, by, bz], _hullOrigin, body.boundingRadius, _hullAt);
    _hullAccel[0] = _hullPush.x; _hullAccel[1] = _hullPush.y; _hullAccel[2] = _hullPush.z;
    body.wake?.();
    body.addAccelerationAt(_hullAt, _hullAccel);
    return _hullPush;
  }

  /**
   * A destroyed Armor's own blast (gap audit entry 3): `Armor::status`
   * (lnxded `0x081739e0`) sends the destruction message and then, when its
   * `explosionDamage` is above 0.001, calls `handleExplosion` at the
   * object's origin with its radius, material, damage and force, its last
   * hitter as the attacker and team -1 (`vehicle-damage.js`
   * `deathBlastRecord`). It hurts and pushes everything in reach, the dying
   * hull's own wreck included (its push stands on the terrain's normal), and
   * a hull it kills blows in turn. In a room the server runs it
   * (`server/room-hits.mjs` `deathBlasts`).
   */
  function deathBlast(vehicle) {
    if (page.reportImpact || !vehicle) return null;
    const spec = armorExplosion(page.world?.damageTables, vehicle.template ?? vehicle.name);
    const node = page.damageVisuals?.get(vehicle.owner)?.node;
    if (!spec || !node) return null;
    const at = node.getWorldPosition(splashPos);
    // The dying hull is the call's object: its own body (and the wreck in
    // it) shields nobody from this blast (`deathBlastRecord`'s `object`).
    const record = deathBlastRecord(spec, [at.x, at.y, at.z], vehicle.owner);
    if (!record) return null;
    const attacker = vehicle.lastHitPlayer ?? null;
    return applyBlast(record, attacker, null);
  }
  vehicleHits.deathBlast = deathBlast;

  /** `guns.angleModOf`: the `angleMod` a placed object's template authors
   *  (the glb's physics extras), or null where it authors none and keeps the
   *  template's 0 (ledger DMG-4). Only the aircraft author one, always 1. */
  function angleModOf(owner) {
    const value = Number(page.damageVisuals.get(owner)?.node?.userData?.physics?.angleMod ?? NaN);
    return Number.isFinite(value) ? value : null;
  }

  /** `playerId`'s side, or null for nobody the world knows. */
  function teamOf(playerId) {
    return playerId != null ? page.world?.player(playerId)?.team ?? null : null;
  }

  /** The team a hull's PlayerControlObject reports: its crew's, and 0 once
   *  the last of them leaves (`clearTeam`, ledger XHIT-5). */
  function hullTeam(owner) {
    const node = page.damageVisuals.get(owner)?.node;
    const instance = node ? page.vehicles.instanceOf(node) : null;
    for (const playerId of instance?.seats.values() ?? []) {
      const team = teamOf(playerId);
      if (team) return team;
    }
    return 0;
  }

  /**
   * HP-10's exposure for one soldier target: the fraction of
   * `checkForHitOnSoldier`'s samples with a clear line to the blast.
   *
   * `soldier-exposure.js` carries the tables and the addresses; this only hands
   * it the collider. The blast's object is excluded from the ray the way the
   * engine's own filter holds its root parent (0x0815b616): `skipOwner`, the
   * dying hull for a death blast (`deathBlastRecord`'s `object`), else none.
   */
  function soldierExposureFor(target, blast, skipOwner = -1) {
    if (!page.collider) return 1;
    const blocked = worldBlocker(page.collider, { skipOwner });
    return soldierExposure({ x: blast[0], y: blast[1], z: blast[2] },
                           target, target.pose ?? 0, blocked);
  }

  /** Scratch for `throwSoldier`. */
  const _push = { x: 0, y: 0, z: 0, force: 0 };
  const _terrainNormal = { x: 0, y: 1, z: 0 };
  const _normalOut = [0, 1, 0];

  /**
   * The push `handleExplosionOnObject` gives the soldier a splash just priced
   * (KNOCK-4..KNOCK-7), into his body's accumulator, and the stamp the flight
   * is judged against (`knockback.js`). Only a man the splash cost hit points
   * reaches here, which is the engine's own gate (`calcDamage`'s answer above
   * zero, `0x081566df`); the human and the bots on foot alike, and a bot's
   * landing is the survive one (KNOCK-8).
   *
   * His own template's `explosionForceMod` / `explosionForceMax` are the
   * Armor's (`gaits.json` `soldierBody`), the vanilla soldier's where the tree
   * predates them; the round's `forceOnExplosion` rides the record
   * (`splashForce`, `damage.json`'s projectile row), the engine's 150 where it
   * does not. Returns the push, or null for nobody to push.
   */
  function throwSoldier(hit, record) {
    const target = hit.target;
    const soldier = target.armor === page.soldierArmor ? page.soldier
      : target.botId != null ? page.world?.player(target.botId)?.soldier : null;
    const body = soldier?.body;
    if (!body?.blast) return null;
    body.knockback ??= new Knockback();
    const [bx, by, bz] = record.splashPoint ?? record.point;
    const yMod = record.splashYMod > 0 ? record.splashYMod : 1;
    const template = page.soldierTemplateFor?.({ team: teamOf(target.playerId) }) ?? null;
    const force = soldierTemplateValue(page.soldierBody, template, 'explosionForceMod');
    const ceiling = soldierTemplateValue(page.soldierBody, template, 'explosionForceMax');
    if (hit.distance < BLAST_SEPARATION_MIN) {
      // The terrain's normal under the blast (`terrainBase` vtable `+0x54`,
      // `0x08156a64`); flat where the page has no heightfield.
      _normalOut[0] = 0; _normalOut[1] = 1; _normalOut[2] = 0;
      page.collider?.heightfield?.normal?.(bx, bz, _normalOut);
      [_terrainNormal.x, _terrainNormal.y, _terrainNormal.z] = _normalOut;
    }
    soldierBlastAcceleration({
      force: record.splashForce ?? undefined,
      radius: record.splashRadius,
      distance: hit.distance,
      offset: [target.x - bx, (target.y - by) * yMod, target.z - bz],
      yaw: soldier.yaw,
      exposure: hit.exposure ?? 1,
      damageRatio: hit.raw > 0 ? hit.amount / hit.raw : 0,
      underWater: body.underWater,
      forceMod: Number.isFinite(force) ? force : VANILLA_SOLDIER_FORCE.mod,
      forceMax: Number.isFinite(ceiling) ? ceiling : VANILLA_SOLDIER_FORCE.max,
      terrainNormal: _terrainNormal,
    }, _push);
    body.blast(_push.x, _push.y, _push.z, { ai: target.botId != null });
    return _push;
  }

  /**
   * Whether a round's landing raises the local player's hit marks
   * (`CrossHair/HitIndicationTime`, ledger XHIT-4 and XHIT-5).
   *
   * `GameServer::giveDamage` (lnxded 0x0814b2e0) raises them before it prices
   * any damage, when the round is the local player's own and the object it
   * met has a `PlayerControlObject` for its root whose team is not 0: every
   * soldier, and a hull only while someone sits in it -- `setTeam` counts the
   * crew in and `clearTeam` zeroes the team when the last one leaves, so an
   * empty vehicle or gun never marks. There is no team comparison (a friendly
   * marks) and no damage floor. Only a direct hit: the engine's explosions
   * never pass through `giveDamage`, so the splash pass never marks.
   */
  function marksTheCrosshair(record) {
    if (!record || recordFirer(record) !== page.LOCAL_PLAYER) return false;
    if (record.target != null) return true;
    if (record.kind !== 'object' || !(record.owner >= 0)) return false;
    const node = page.damageVisuals.get(record.owner)?.node;
    return !!node && !!page.vehicles.instanceOf(node)
      && !page.vehicleDamage.get(record.owner)?.destroyed;
  }

  /** Whether a landed round left a seat's gun: its gun group is no hand's
   *  (`group.firer` is a hand weapon's tag, `hand-weapon.js`; a bot
   *  launcher's and a remote's too) and no replayed or remote copy. */
  function isSeatRound(record) {
    const group = record?.firerGroup;
    return !!group && group.firer == null && !group.replay;
  }

  /**
   * A round landed. Apply the direct hit, then the area pass if the round has
   * one (`damageType 1`: shells, bombs, grenades, the bazooka), and reconcile
   * every tier that moved on the same frame.
   */
  function applyVehicleHit(record) {
    // A seat gun's round in a room that flies its own (`server/room-guns.mjs`;
    // retail's server flies every round and its client draws, NET-15): this
    // page's copy is the picture. The landing, the damage and the crosshair's
    // marks (the `hitMark` row) are the server's.
    if (page.reportImpact && page.seatRoundsFromServer && isSeatRound(record)) return;
    // Asked before any damage lands, as the engine asks before it prices the
    // round: the hit that wrecks a manned hull still marks.
    // On a real server (the relay) the server's own bool raises them
    // instead (net-room.js `hitMark`, ledger XHIT-6), as it does the retail
    // client's: the page's rounds there are a prediction the server prices.
    const marks = !page.hitMarksFromServer && marksTheCrosshair(record);
    // In a room the server prices every landing (`server/room-hits.mjs`): the
    // page reports where its own round met what, and its hit points, wrecks
    // and pushes come back as the server's rows (`net-room.js`). The marks
    // are the shooter's own screen, raised here as the engine raises them
    // before it prices anything.
    if (page.reportImpact) {
      if (marks) page.raiseHitIndication?.();
      page.reportImpact(record);
      return;
    }
    if (record?.target != null) applyRoundToSoldier(record);
    // Whose round it is (`roundFirer`): the seat's holder, else the hand
    // weapon's own tag -- the human's, or a bot's rocket launcher
    // (`bot-rounds.js`) -- else the human's, as a round nobody can name has
    // always been billed. The hull keeps it, so its crew's deaths name him,
    // and a bot's blast is his kill.
    const attacker = recordFirer(record) ?? page.LOCAL_PLAYER;
    // The round's side, for `calcDamage` (`friendly-fire.js`): a hull of its
    // own side's is priced by the vehicle ratio, a blast by the splash pair.
    // A round nobody can name has no side and is never scaled.
    const attackerTeam = teamOf(recordFirer(record));
    const landed = page.vehicleDamage.applyHit(record, attacker, (damage, owner) =>
      priceFriendly(damage, { attackerTeam, victimTeam: hullTeam(owner), soldier: false }));
    if (landed) {
      // Before the tier pass, which may wreck the hull and unseat him.
      washSeatedCrew(landed.vehicle, landed.amount, roundSource(record));
      reconcileDamaged(landed.vehicle);
    }
    if (marks) page.raiseHitIndication?.();
    if (!(record?.splashRadius > 0)) return;
    applyBlast(record, attacker, (amount, target) => priceFriendly(amount, {
      attackerTeam, splash: true, soldier: !!target.soldier,
      victimTeam: target.soldier ? teamOf(target.playerId) : hullTeam(target.owner),
    }));
  }

  /**
   * One `handleExplosion`: the splash on every hull and soldier in reach
   * (HP-9, HP-10), the seated crews among them (HFD-12), each hull's push
   * (KNOCK-4) and each soldier's. `scale` is `calcDamage`'s friendly-fire
   * law, null for a blast with team -1 (a destroyed Armor's own).
   */
  function applyBlast(record, attacker, scale) {
    const splashed = page.vehicleDamage.applySplash(record, splashTargets(), {
      materials: page.guns?.materials ?? page.world?.damageTables?.materials ?? null,
      modifiers: page.guns?.modifiers ?? page.world?.damageTables?.modifiers ?? null,
      exposure: (target, blast) => soldierExposureFor(target, blast, record?.object ?? -1),
      attacker, scale, wrecks: true,
    });
    for (const hit of splashed) {
      if (hit.wreck) {
        pushHull(hit, record);
        continue;
      }
      if (hit.target?.seated) {
        crewHit(hit, record, attacker);
        continue;
      }
      // A soldier target has no tier to re-pick and no wreck to build; what it
      // has is a figure that should stop standing there. The player's own death
      // is already handled where every other cause of it is.
      if (hit.target?.soldier) {
        // The blast that priced him pushes him too (`knockback.js`).
        throwSoldier(hit, record);
        // Area damage names no weapon on the kill line: `[killed]`.
        if (hit.target.armor === page.soldierArmor) {
          page.noteLocalAttack?.(recordFirer(record) ?? attacker,
            { splash: true, weapon: roundWeapon(record), stamped: true });
          page.applyDamageToPlayer(hit.damage, { x: record.x, y: record.y, z: record.z }, record.team);
        } else if (hit.target.botId) {
          // `applySplash` has already taken `hit.lost` off the bot's Armor;
          // what is left is the bot's side of it (the log, the incoming-fire
          // event, a death).
          const at = record.splashPoint ?? record.point ?? null;
          page.damageLanded(hit.target.botId, hit.lost, attacker, at, {
            via: `splash ${record.gun ?? ''} d ${hit.distance.toFixed(1)}`,
            splash: true, weapon: roundWeapon(record), stamped: true,
          });
        }
        if (hit.target.node && hit.vehicle.destroyed) hit.target.node.visible = false;
        continue;
      }
      // A splash hands `_giveDamage` the blast's centre (HFD-4).
      const [bx, by, bz] = record.splashPoint ?? record.point;
      pushHull(hit, record);
      washSeatedCrew(hit.vehicle, hit.amount, { x: bx, y: by, z: bz });
      reconcileDamaged(hit.vehicle);
    }
    return splashed;
  }

  /**
   * A seated soldier the blast priced (HFD-12): the HP is already off his
   * Armor; what is left is his side of it. A bot's goes through
   * `damageLanded` (the log, the incoming-fire event, a death named for the
   * blast's attacker); the human's wash is his own, from his own frame (his
   * seat map is himself, HFD-10), on top of the hull's.
   */
  function crewHit(hit, record, attacker) {
    const t = hit.target;
    const at = record.splashPoint ?? record.point ?? null;
    if (t.armor === page.soldierArmor) {
      if (attacker != null && attacker !== page.LOCAL_PLAYER) {
        page.noteLocalAttack?.(attacker, { splash: true, weapon: roundWeapon(record), stamped: true });
      }
      if (page.triggerHitIndicator && at && t.anchor?.getWorldQuaternion) {
        t.anchor.getWorldPosition(crewPos);
        t.anchor.getWorldQuaternion(crewQuat);
        hullForward.set(0, 0, -1).applyQuaternion(crewQuat);
        hullRight.set(1, 0, 0).applyQuaternion(crewQuat);
        const dir = hitFromDirOctantAxes(crewPos, hullForward, hullRight,
                                         { x: at[0], y: at[1], z: at[2] });
        page.triggerHitIndicator(dir, hitFromDirAlpha(hit.amount, t.armor.maxHitPoints));
      }
    } else if (t.botId != null) {
      page.damageLanded?.(t.botId, hit.lost, attacker, at, {
        via: `splash seated d ${hit.distance.toFixed(1)}`,
        splash: true, weapon: roundWeapon(record), stamped: true,
      });
    }
  }
  const AIR_KEYS = new Set([
    'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyR', 'Space',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  ]);

  /**
   * Whether `node`'s root drivetrain is one `pickVehicle`'s checkbox-triggered
   * auto-possess can use: `air`/`ground`, else null. `seats.js`'s own
   * `classifyRoot` (GUN-10, verify-r6.md) sees the fuller picture — `tank`, a
   * manned `gun`, or a bare `seat` — and drives every one of those through the
   * `E`-key/EntryPoint path (`enterVehicle`/`collectEntryPoints` below); this
   * narrower wrapper only exists because the checkbox has never known how to
   * auto-pick anything but a plane or a car, and a Sherman parked with nobody
   * near it is not what a bare "start piloting" click should mean.
   */
  function classifyVehicle(node) {
    const kind = classifyRoot(node);
    return kind === 'air' || kind === 'ground' ? kind : null;
  }

  /**
   * The seat the pilot checkbox takes when nobody points at one: the first
   * aircraft the scene spawns, else the first drivable car. The name trio at
   * the end is for scenes extracted before `extras.physics` existed, whose
   * engines cannot say what they are.
   */
  function pickVehicle() {
    const found = findVehicles(page.currentRoot);
    return found.find(node => classifyVehicle(node) === 'air')
      || found.find(node => classifyVehicle(node) === 'ground')
      || findVehicle(page.currentRoot, 'Corsair')
      || findVehicle(page.currentRoot, 'Spitfire')
      || findVehicle(page.currentRoot, 'Zero');
  }

  // --- bot weapons -----------------------------------------------------------
  //
  // PARITY DEPARTURE (BOT_AI_IMPLEMENTATION_PLAN §5). The plan's parity route —
  // give every bot a real Armor and a shared `firePlayerWeapon` through
  // `guns`/`gunfire.js` — cannot land as written: the viewer's collider carries
  // no soldier body, and no projectile-vs-soldier registration exists anywhere
  // (`guns.onImpact` reaches placed objects and vehicle hulls only). A bot's
  // trigger writing a synthetic weapon group would put real tracers in the air
  // and still deal the player no damage.
  //
  // So the referee (bot-referee.js) keeps the half of parity that is exact and
  // resolves the other half itself: the bot's live facing, the engine's
  // deviation cone and the engine's own direct-hit formula (base material
  // damage x its falloff x the attacker/defender damageMod pair,
  // `botRoundDamage` below).
  // Only the hit test against a soldier body is an INVENTION stand-in. Recorded
  // as a departure in features/bf1942-ai-research-2026-09-21/IMPLEMENTATION_PLAN.md.

  /** `damage.json`'s default material damage, used until a projectile resolves. */
  const BOT_FALLBACK_DAMAGE = 30;

  /**
   * The damage one round does to a soldier, the engine's direct-hit law
   * (ledger DMG-3): the round's material damage, its falloff over `distance`
   * (`Projectile::getDamage`, IMP-6: the pistols lose half between 20 and
   * 40 m, the SMGs between 40 and 80 m), and the damageMod of its attacker
   * group against the struck capsule's material (head 40, chest 41, limbs 42:
   * each its own defence group, `setSkeletonCollisionBone`'s last word). A
   * soldier's `angleMod 1` makes the angle term 1. `defender` defaults to the
   * stand-in body's torso (`BOT_BODY_MATERIAL`).
   */
  function botRoundDamage(stats = null, defender = BOT_BODY_MATERIAL, distance = 0) {
    // The round: a bot's weapon data carries the fired projectile's spec as
    // `round` (the glb's `fireArms.projectile`: material and falloff) beside
    // the template name its weapon block gives; a hand weapon's gun group
    // carries the spec itself (`{ template, material, damage, ... }`).
    const projectile = stats?.round ?? stats?.projectile;
    const spec = typeof projectile === 'string' ? { template: projectile } : projectile ?? null;
    const tables = page.guns.materials ? page.guns : null;
    // No weapon data, or a round the projectile table does not know: our own
    // plumbing has not resolved the round yet (a bot whose weapon glb has not
    // loaded, or a tree without it, as the headless runner's model cache is).
    // That is not an engine material, so the stand-in prices it, full modifier.
    const attacker = roundAttackerMaterial(page.guns, spec);
    if (!tables || attacker === null) {
      return BOT_FALLBACK_DAMAGE * damageFactor(spec?.damage, distance);
    }
    // The MaterialManager's own lookups (`crash-damage.js`, ledger DMG-1): an
    // id the table does not define is material 0's, and a pair with no cell
    // is 0.0, so the round does nothing (vanilla's Bayonet, 257, has cells
    // against def group 73 alone).
    const base = materialDamage(tables, attacker);
    const mod = tables.modifiers ? damageModifier(tables, attacker, defender) : 1;
    return base * mod * damageFactor(spec?.damage, distance);
  }

  /** Whose round it is: the player in the seat that fired `group`, else the
   *  player a hand weapon's group was tagged with when it was built
   *  (`hand-weapon.js`; a bot's rocket launcher, `bot-rounds.js`), else null
   *  -- a replayed round, or one still in the
   *  air from a seat since vacated. The tag rides on the group object, which
   *  every round keeps, so a weapon swapped while its round flies still
   *  answers. */
  function roundFirer(group) {
    return page.vehicles.firerOf(group) ?? group?.firer ?? null;
  }

  /** Who fired a round that has landed: the player its barrel stamped when it
   *  left (`round-launch.js`, ledger KILLSTAMP-1), else whoever holds its gun
   *  now. A shell still flying when its gunner bails, or a bomb when its pilot
   *  jumps, is still his: asked at the landing, the seat was empty and the
   *  round was billed to the human. */
  function recordFirer(record) {
    return record?.stamp?.firer ?? roundFirer(record?.firerGroup);
  }

  /**
   * `guns.bodyCast`: the first soldier a round's segment meets inside `maxDist`.
   * A drawn body is met through the engine's own capsules (`skeleton-hit.js`),
   * and the capsule's material is the defending material the round is priced
   * against; one nobody draws is the stand-in sphere the hand weapons and the
   * bots also fall back to (`BOT_BODY_RADIUS` about `BOT_BODY_HEIGHT` over the
   * feet), so a man is exactly as hard to hit with a tank's MG as with a rifle.
   * The stand-in has no capsules and is priced as the torso
   * (`BOT_BODY_MATERIAL`), not as the head.
   *
   * A seated man is a body only where his seat reaches a SeatObject
   * (`referee.bodyAt`: a gunner behind a bare MG, a jeep's passengers, a
   * tank's hatch gunner out to the waist, ledger SEAT-37); elsewhere (a tank's
   * driver) his hull is, and the collider has it. `maxDist` is where the
   * collider met the hull, so the hull's face still stops a round short of him.
   *
   * Every soldier in the round's path is met, friend or foe, whoever fired it
   * (ledger FF-1): nothing in the engine's contact test compares teams. It
   * passes exactly the firer's own body and anyone seated in the hull he fires
   * from (`roundPasses`). What a friend's hit costs is `applyRoundToSoldier`'s.
   * A round nobody can name -- replayed, or still flying from a seat since
   * vacated -- is taken for the human's, as `applyVehicleHit` bills it.
   */
  function roundBodyCast(ox, oy, oz, dx, dy, dz, maxDist, group) {
    if (!page.world) return null;
    const firer = roundFirer(group) ?? page.LOCAL_PLAYER;
    const r2 = BOT_BODY_RADIUS * BOT_BODY_RADIUS;
    let best = null;
    let bestT = maxDist;
    for (const [id, player] of page.world.players) {
      if (roundPasses(page.world, firer, id)) continue;
      if (page.world.armorOf(id)?.destroyed) continue;
      if (id === page.LOCAL_PLAYER && page.soldierDead) continue;
      let s = page.bodyAt(id);
      if (id === page.LOCAL_PLAYER && !player.occupancy?.root) {
        if (!page.optOnFoot.checked || page.optPilot.checked) continue;
        s = page.soldier;
      }
      if (!s) continue;
      const caps = page.capsulesOf(id);
      let t, x, y, z, nx, ny, nz, material = BOT_BODY_MATERIAL, bone = null;
      if (caps) {
        const met = skeletonHit([ox, oy, oz], [dx, dy, dz], bestT, caps);
        if (!met) continue;
        ({ t, bone } = met);
        [x, y, z] = met.at;
        // A capsule has no entry face worth the name: the impact faces the round.
        nx = -dx; ny = -dy; nz = -dz;
        material = met.material;
      } else {
        // Ray against sphere: the entry point is where the round meets him.
        const cx = s.x - ox, cy = s.y + BOT_BODY_HEIGHT - oy, cz = s.z - oz;
        const along = cx * dx + cy * dy + cz * dz;
        const miss2 = cx * cx + cy * cy + cz * cz - along * along;
        if (miss2 > r2) continue;
        t = along - Math.sqrt(r2 - miss2);
        if (t < 0 || t >= bestT) continue;
        x = ox + dx * t; y = oy + dy * t; z = oz + dz * t;
        nx = (x - s.x) / BOT_BODY_RADIUS;
        ny = (y - s.y - BOT_BODY_HEIGHT) / BOT_BODY_RADIUS;
        nz = (z - s.z) / BOT_BODY_RADIUS;
      }
      bestT = t;
      best = {
        kind: 'soldier', t, x, y, z, nx, ny, nz,
        material, owner: -1, target: id,
        // The round's direction, the man's feet and the bone it met, for his
        // latest collision (`soldier-death.js` `roundHit`).
        travel: [dx, dy, dz], feetY: s.y, seated: !!s.seated, bone,
      };
    }
    return best;
  }

  /** Scratch for `proximityObjects`' node reads. */
  const nearPos = new THREE.Vector3();

  /**
   * `guns.nearObjects`: every hull a proximity-fused round could burst on,
   * as `proximity-fuse.js`'s `fuseTarget` reads them.
   *
   * One list for every hull in the level, driven by the local player, by a
   * bot, coasting, parked, or no one: the engine's own query
   * (`objectManager` +0x30 at 0x0831eafb) asks the world for objects, not for
   * players, so who holds the stick cannot matter. A body in the body world
   * (a driven hull, human or bot, or a parked one) reports the body's own
   * position and velocity; anything else stands still at its node. The mass
   * is the root's authored `ObjectTemplate.mass`, 1.0 when it declares none
   * (the template default, 0x081dbceb).
   *
   * Soldiers are not here: the fuse skips them by class (0x0831eb82).
   *
   * The engine's query radius is measured some way this viewer has not read
   * (origin, or bounding sphere); the prefilter here is the generous one, the
   * origin within `radius` plus the hull's bounding radius, and the fuse law
   * applies the engine's exact origin test after it (0x0831ed1f).
   */
  function proximityObjects(x, y, z, radius) {
    const out = [];
    const bodies = page.world?.bodyWorld ?? null;
    for (const [owner, visual] of page.damageVisuals) {
      if (!visual?.node || visual.wrecked || visual.removed) continue;
      const entry = bodies?.get(owner) ?? null;
      const body = entry ? (entry.driven ?? entry.parked?.body ?? null) : null;
      let px, py, pz;
      if (body) {
        [px, py, pz] = body.pos;
      } else {
        visual.node.getWorldPosition(nearPos);
        px = nearPos.x; py = nearPos.y; pz = nearPos.z;
      }
      const reach = radius + (entry?.spec?.boundingRadius ?? body?.boundingRadius ?? 0);
      const dx = px - x, dy = py - y, dz = pz - z;
      if (dx * dx + dy * dy + dz * dz > reach * reach) continue;
      const mass = Number(visual.node.userData?.physics?.mass);
      out.push({
        owner, x: px, y: py, z: pz,
        mass: Number.isFinite(mass) && mass > 0 ? mass : 1.0,
        vx: body?.v?.[0] ?? 0, vy: body?.v?.[1] ?? 0, vz: body?.v?.[2] ?? 0,
      });
    }
    return out;
  }

  /** A vehicle round that met a soldier: its direct-hit HP, on him, priced by
   *  `calcDamage` when he is on the firer's side (`friendly-fire.js`). */
  function applyRoundToSoldier(record) {
    const id = record.target;
    const firer = recordFirer(record);
    const firerTeam = teamOf(firer);
    // A teammate it touched says "Watch your aim!" whatever it costs him
    // (`BFSoldier::projectileHit` lnxded 0x0827ea20, before any pricing).
    // Not for a round that sets `noFFSound` (0x0831efe6: the rifle grenade).
    page.roundTouchedSoldier?.(id, firerTeam, !!record.noFFSound);
    // A man seated in a hull has the hull for his root, and the engine prices
    // him as one: the vehicle ratio.
    const damage = priceFriendly(record.damage, {
      attackerTeam: firerTeam, victimTeam: teamOf(id), soldier: !record.seated,
    });
    if (!(damage > 0)) return;
    const from = firer === page.LOCAL_PLAYER ? page.camera.position.toArray()
      : firer ? page.bots.find(b => b.playerId === firer)?.getPosition() ?? null : null;
    if (firer && firer !== page.LOCAL_PLAYER) {
      page.bots.find(b => b.playerId === firer)?.recordHit(id);
    }
    const [px, py, pz] = record.point ?? [];
    const hit = record.travel && Number.isFinite(py)
      ? roundHit([px - record.travel[0], py - record.travel[1], pz - record.travel[2]],
                 record.point, record.feetY, record.seated, record.bone)
      : null;
    // The hand weapon behind the round, for the kill line (a seat's gun
    // carries none: a seated killer's word is his vehicle).
    const weapon = roundWeapon(record);
    if (id === page.LOCAL_PLAYER) {
      if (firer != null) page.noteLocalAttack?.(firer, { weapon, stamped: true });
      // His damage arc points at the round's own start, the engine's `Pos3`
      // (ledger HFD-4), which the record carries. One without it falls back
      // to the firer's gun as it stands now: the barrel a bot's `aimRay`
      // casts from.
      const gun = record.origin ?? (firer && firer !== page.LOCAL_PLAYER
        ? page.bots.find(b => b.playerId === firer)?.aimRay?.().origin ?? from : from);
      page.applyDamageToPlayer(damage,
        gun ? { x: gun[0], y: gun[1], z: gun[2] } : null, firerTeam, hit);
    } else {
      page.applyDamage(id, damage, firer ?? page.LOCAL_PLAYER, from,
                       { via: `round ${record.gun ?? ''}`, hit, weapon });
    }
  }

  Object.assign(vehicleHits, {
    AIR_KEYS,
    angleModOf,
    applyVehicleHit,
    botRoundDamage,
    occupiedVehicleDamage,
    pickVehicle,
    proximityObjects,
    roundBodyCast,
    soldierExposureFor,
    splashPos,
    splashTargets,
    stepVehicleDamage,
    readGate,
    throwSoldier,
    vehicleInput,
  });
  return vehicleHits;
}
