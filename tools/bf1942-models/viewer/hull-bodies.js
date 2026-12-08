// The scene half of the body world: every placed hull a rigid body (parked
// on its springs, or adopted as a driven one by the hull's instance), the
// ships afloat at their draft and going down when they sink, the deck spawns
// riding a carrier, the crash damage, and the bodies drawn back onto their
// nodes each tick. Lifted out of map.html (features/vehicle-instance-
// refactor Part 2); `body-world.js` and `world.js` stay the simulation.

import * as THREE from 'three';
import { BodyWorld, settleBodies } from './body-world.js';
import {
  buildParkedVehicle, describeVehicleParts, standsOnAStatic, standsOverTheSea, wheelContactDepths,
} from './vehicle-bodies.js';
import { holdOnAStatic } from './static-settle.js';
import { padTemplateOf, settleGroupsOf } from './pad-nodes.js';
import { selfFlyingRoot } from './vehicle-instance.js';
import { equilibriumRootY, floatNodesOf, localiseFloats, FloatingHull } from './body-float.js';
import { bodyPoseOf, bodyTerrain } from './body-pose.js';
import { DECK_STEP_UP } from './ground-contact.js';
import { hullCollisionKeel, hullCollisionLayers, rootCollisionPart } from './ship-spec.js';
import { craftSpawnerOf, heldSlotsOf, spawnHoldOf } from './spawned-craft.js';
import { poseHeldArms } from './held-arm.js';
import { pickBerth } from './spawn-seat.js';
import { spawnShutByBoarding } from './spawn-boarded.js';
import { classifyRoot } from './seat-survey.js';
import { createCollisionTable } from './collision-table.js';

/**
 * Built once by the page, where this code used to sit. `page` hands in
 * what it reads of the rest of the page, as getters (a binding the page
 * reassigns is read live):
 * `bust`, `collider`, `damageTables`, `damageVisuals`,
 * `DEFAULT_SURFACE_FRICTION`, `drawsHull`, `dropEntryPoints`, `effects`, `extras`,
 * `forgetEntryPoints`, `levelCollision`, `MAPS_BASE`, `materialFrictionById`, `spawnSeat`,
 * `spawnersRoot`, `vehicleDamage`, `vehicles`, `vehicleSpawnActive`, `world`.
 */
export function createHullBodies(page) {
  const hullBodies = {};

  /**
   * The Armor of the vehicle the player is in, or null. Matched by scene node
   * rather than by seat: hit points live on the root object and are shared by
   * every seat (VHUD-8, R2-31), so the driver and the hull gunner read the same
   * number.
   */
  // ---------------------------------------------------------------------------
  // Vehicles as rigid bodies: ram a parked plane and it moves, and both pay.
  //
  // Every placed vehicle with a mass is a body in `bodyWorld` (`body-world.js`):
  // parked ones stand on their own wheel springs, asleep until something touches
  // them; the one under the player takes part through a `DrivenBody` wrapped
  // round its drive model. The engine rules - contact finding, the mass-ratio
  // push, the friction pass, crash damage - are the framework-free modules;
  // everything here is the scene half: which node is which body, writing a
  // body's pose back onto its node, and telling the collider where a hull that
  // has been shoved now stands so that rounds and boots still meet it.
  // ---------------------------------------------------------------------------

  /** Crash events, kept only when a test asks for them (`window.__crashLog`). */
  hullBodies.crashLog = null;
  /** Start (or keep) recording crash contacts; the list, live. */
  hullBodies.recordCrashes = () => (hullBodies.crashLog ??= []);
  /** The collision companion table: every collision layer of every vehicle
   *  mesh the level can stand up (`collision-table.js`: the level's own
   *  `collision-meshes.json`, else the tree's `_shared/` one). */
  hullBodies.collisionMeshes = null;
  const collisionTable = createCollisionTable({
    fetchJson: url => fetch(url).then(r => (r.ok ? r.json() : null)),
    bust: () => page.bust(),
    warn: text => console.warn(`[collision] ${text}`),
  });
  hullBodies.collisionTable = collisionTable;
  hullBodies.bodyWorld = null;
  // owner -> { node, spec, spawnInverse: Matrix4, moved: boolean }
  const bodyScene = new Map();
  const _bodyMatrix = new THREE.Matrix4();
  const _bodyParentInv = new THREE.Matrix4();
  const _bodyFwd = new THREE.Matrix4();
  const _bodyInv = new THREE.Matrix4();
  const _bodyScale = new THREE.Vector3();
  const _bodyPos = new THREE.Vector3();
  const _bodyQuat = new THREE.Quaternion();

  /**
   * The level's collision table (`collision-table.js`): the file its
   * `maps.json` row names (`levelCollision`, `extract_level_collision.py`),
   * else the tree's whole `_shared/collision-meshes.json`. The same table
   * again for a level of the same address; another level's, read afresh.
   * `root`, the level's scene: whatever of the tree's whole file its bodies
   * read that the level's own does not carry is in before they are built.
   */
  async function loadCollisionMeshes(dir, root = null) {
    const ref = page.extras?.damage;
    if (!ref?.path) return (hullBodies.collisionMeshes = null);
    const path = ref.path.replace(/damage\.json$/, 'collision-meshes.json');
    const sharedUrl = `${page.MAPS_BASE}/${dir}/${path}`;
    const own = page.levelCollision ?? null;
    const levelUrl = own ? `${page.MAPS_BASE}/${own}` : null;
    const meshes = await collisionTable.load({ levelUrl, sharedUrl });
    if (meshes && root) await collisionTable.ensure([root]);
    hullBodies.collisionMeshes = meshes;
    // Which parts meet the sea (`vehicle-bodies.js` `partIsMobile`): the
    // companion file's own `mobility`, else the tree's `part-mobility.json`
    // (`extract_part_mobility.py`, beside the shared file), else every part.
    if (meshes && !meshes.mobility) {
      try {
        const table = await fetch(`${sharedUrl.replace(/collision-meshes\.json$/, 'part-mobility.json')}${page.bust()}`)
          .then(r => r.ok ? r.json() : null);
        if (table?.mobility && !meshes.mobility) meshes.mobility = table.mobility;
      } catch { /* every part reads as mobile */ }
    }
    return meshes;
  }

  /**
   * Whether a placed vehicle becomes a simulated body.
   *
   * Ships stay out of the PARKED body world. `floatPlacedVehicles` puts every hull
   * at its closed-form draft before the collision index bakes it, so a moored ship
   * is correct *scenery* — solid, walkable, at the right waterline — and never
   * wakes. The body world's parked path is gravity plus wheel springs against the
   * heightfield (`body-ground.js`); a destroyer woken into that would sink through
   * the sea, because the float term lives in the drive model (`ship.js`) rather
   * than in `ParkedVehicle`.
   *
   * A ship a player is DRIVING is a different matter and does enter the body world
   * — see `setupVehicleBodies`, which describes her hull anyway so `adoptDriven`
   * has a spec to hand it. Runtime buoyancy for an unoccupied hull — ram a moored
   * Fletcher and watch her rock — is the piece this still leaves open.
   *
   * A root the exporter stamped static (`hasMobilePhysics` clear, PHY-17) is
   * never a body at all: its physics node is a `StaticPhysicsNode`, which
   * nothing moves, so it stays scenery in the static index wherever the level
   * put it. DC's objective buildings are the case that showed it: settled and
   * parked as hulls, No Fly Zone's control tower stood up on its side.
   */
  function bodySpecFor(node) {
    if (isSeaHull(node) || isStaticRoot(node)) return null;
    // A body that reads a mesh the level's own collision file does not
    // carry: the tree's whole file is read in for the next one
    // (`collision-table.js`; `ensure` has it in before the load's bodies).
    collisionTable.cover(node);
    const spec = describeVehicleParts(node, hullBodies.collisionMeshes);
    // The engine's root part, whose col0 `checkVsTerrain` takes a hull's
    // depth under the sea from (`ship-spec.js` `rootCollisionPart`).
    if (spec) spec.waterPart = rootCollisionPart(spec.parts, node);
    return spec;
  }

  /**
   * A ship's spec, for the body world to hand a driver (`adoptDriven`). It
   * carries the root part `checkVsTerrain` measures her depth on, as
   * `bodySpecFor` gives a land hull, so the hull's `submarineData` clock
   * (`world-damage.js` `submersionDepth`, PHY-3) reads a driven submarine's
   * real depth: without it a Gato read 0 m and her crew never ran out of air.
   */
  function seaHullSpec(node) {
    collisionTable.cover(node);
    const spec = describeVehicleParts(node, hullBodies.collisionMeshes);
    if (spec) spec.waterPart = rootCollisionPart(spec.parts, node);
    return spec;
  }

  /** `extras.physics.hasMobilePhysics === false`: never moved (PHY-17). */
  function isStaticRoot(node) {
    return node?.userData?.physics?.hasMobilePhysics === false;
  }

  /** A floating hull: the one vehicle category that stays out of the parked body
   *  world and enters the driven one instead. `VCSea` names it, unless the
   *  hull's own engines make it a land vehicle (`seat-survey.js`
   *  `rootDriveKind`): Desert Combat's Forklift is `VCSea` with two `c_ETCar`
   *  wheels and no `c_ETShip`, and drives as a car, so it parks on its springs
   *  like one. A `VCSea` hull with no engine at all (the static Nimitz) stays
   *  a ship. */
  const seaHulls = new WeakMap();
  function isSeaHull(node) {
    if (node?.userData?.physics?.vehicleCategory !== 'VCSea') return false;
    if (!seaHulls.has(node)) {
      const kind = classifyRoot(node);
      seaHulls.set(node, kind !== 'ground' && kind !== 'tank');
    }
    return seaHulls.get(node);
  }

  /** The heightfield of the level now loading, from its settle on: what
   *  `floatsOnTheSea` asks before the collider exists. */
  let loadHeightfield = null;
  const mooredFloaters = new WeakMap();
  /** How far over the sea a moored hull's pad may be, m: the Felixstowes'
   *  are 0..1.9 m over it on the eight levels that place them.   [free] */
  const MOORED_REACH = 20;

  /**
   * A hull of another category that the sea carries where the level put it:
   * `FloatingBundle`s, no `Spring` to stand on, placed over water. BF1918's
   * Felixstowe flying boats (`VCAir`, twenty floats, no undercarriage) on
   * Bombing Albion, Midway, Tabuaeran and five more. The engine has no
   * category rule for this: every mobile hull is born awake at its pad and
   * its floats settle it (`PhysicsFloatingBundle::updatePhysics`, SHIP-1), so
   * a flying boat rests at the float law's draft as a ship does. The load
   * settle's world has no water (`settleSome`), and stood it on the hulls'
   * lowest vertices 7.5 m over the sea, where its parked body slept (t2 F6).
   * So the settle leaves it alone and `floatPlacedVehicles` gives it the
   * ship's closed-form draft (`equilibriumRootY`); it stays a parked body
   * and an aircraft when taken, whose drive floats it (`aircraft.js`
   * `bodyForces`). A hull with wheels (a Gotha on floats and springs, an
   * amphibian) settles on its springs as before, and one placed over land (a
   * seaplane on a slipway, Amiens' Hansa W29) is left to the settle.
   */
  function floatsOnTheSea(node) {
    if (!node || isSeaHull(node) || isStaticRoot(node)) return false;
    if (!node.userData?.physics?.vehicleCategory) return false;
    if (mooredFloaters.has(node)) return mooredFloaters.get(node);
    const waterLevel = page.extras?.waterLevel;
    const field = loadHeightfield ?? page.collider?.heightfield;
    if (!Number.isFinite(waterLevel) || typeof field?.height !== 'function') return false;
    let floats = false;
    let springs = false;
    const visit = child => {
      const kind = child.userData?.templateKind;
      if (kind === 'FloatingBundle' && child.userData?.physics?.hullHeight > 0) floats = true;
      else if (kind === 'Spring') springs = true;
      for (const c of child.children ?? []) visit(c);
    };
    visit(node);
    let afloat = floats && !springs;
    if (afloat) {
      node.updateWorldMatrix(true, false);
      const e = node.matrixWorld.elements;
      const ground = field.height(e[12], e[14]);
      // On the water, not an airship moored in the sky over it: the
      // Zeppelin's floats (`hullHeight 300000`) carry it at any height.
      afloat = Number.isFinite(ground) && ground < waterLevel && e[13] - waterLevel < MOORED_REACH;
    }
    mooredFloaters.set(node, afloat);
    return afloat;
  }

  /**
   * The contact friction scalar for the sea bed under (x, z).
   *
   * `impulseOn` (`0x08258900`) writes `A = 0.5*(friction(matA) + friction(matB))`,
   * the mean of the two surfaces' `MaterialManager.materialFriction` (physics.md
   * §10). The hull's own material is the table's default 1.0; the bottom's is the
   * heightfield's own, read RAW rather than through `surfaceFriction`, which
   * answers water's 0.1 for anything under the sea line and would let a beached
   * destroyer slide off a sandbank.
   */
  /** Scratch for the ship's sea-bed normal query; the heightfield writes a plain
   *  array, `Ship` wants a THREE.Vector3. */
  const _shipNormal = [0, 1, 0];

  function seabedFriction(x, z) {
    const table = page.materialFrictionById;
    const id = page.collider?.heightfield?.material(x, z);
    const bottom = table && Number.isInteger(id) && id >= 0 && id < table.length
      ? table[id] : page.DEFAULT_SURFACE_FRICTION;
    return 0.5 * (page.DEFAULT_SURFACE_FRICTION + bottom);
  }

  /**
   * Put every floating hull at its own draft, before anything is indexed.
   *
   * The engine does this by simulating: a ship is born awake at the spawner's
   * authored pose and its `FloatingBundle`s settle it, which on Midway means
   * lifting a Yamato 4.72 m and dropping a Hatsuzuki 6.08 m from pads the level
   * author placed at the *other* fleet's draft. Doing it by simulation here
   * would cost thousands of ticks — the law is overdamped by a factor of about
   * 15, so a Fletcher's slow pole is 0.036 per second and 300 ticks leaves it
   * 0.147 m high — so the draft is solved in closed form instead
   * (`body-float.js` `equilibriumRootY`, the root of `sum (-f)*lift = 9.82`).
   * It is exact, it is free, and it is the same fixed point the settle would
   * crawl to.
   *
   * Only `y` moves. The force is world-vertical and every vanilla hull hangs its
   * eight float nodes at one height, so there is no couple to find: pitch and
   * roll righting only has anything to do when the nodes sit at different depths,
   * which off a level's own pad they never do.
   *
   * A hull whose float nodes cannot carry it gets `null` and is left where it was
   * authored rather than dropped through the sea bed.
   */
  /**
   * A burning carrier stops being a spawn point, whatever it is: a ship, Weapon
   * Bunkers' three bunkers, No Fly Zone Day 2's hangars and towers, Bragg's
   * Talil statics, the AC-130.
   *
   * `BFSpawnPoint::getActive(bool, int)` (`0x08163dd0`) walks the chain to the
   * nearest `IID_IArmor` (`0xc4a4`) and returns 0 when it reports
   * `isCriticalDamaged()` (Armor vtable `+0xcc`, `0x08174320`) — the same
   * threshold that arms a ship's sink, so the moment a destroyer starts going
   * down it stops offering her decks (SPAWN-5). The test is per point, and a
   * group's spawn takes one of its active points (SPAWNGRP-10), so a flag is
   * out only when every point it offers is: `spawn-flags.js` gives a carried
   * flag `inactive` off its points' own, which `bindCarriers` answers. A
   * carrier its pad has not stood up (Bragg's `UST` while Talil is neutral)
   * carries nothing at all.
   */
  function shipFlagInactive(flag) {
    return !!flag?.inactive;
  }

  /**
   * Give every carried spawn point (`vehicleSoldierSpawns`) a live `inactive`:
   * its carrier gone, not stood up by its pad, or critically damaged. The
   * carrier is the ship the point was authored on (`deckSpawnHost`), else the
   * placed object of the point's template nearest the points of its pad.
   * Non-enumerable, on the scene's own entries, which the flags' `spawns`
   * already hold (as `rebaseDeckSpawns` moves their `position` in place).
   */
  /** Who holds a carrier's own (root) seat, for SPAWN-39. */
  const rootHolder = node => page.vehicles?.driverOf?.(node) ?? null;

  function bindCarriers() {
    riders.length = 0;
    ownRiders.clear();
    seatTick++;
    const spawns = page.extras?.vehicleSoldierSpawns;
    if (!spawns?.length) return;
    const placed = [];
    const at = new THREE.Vector3();
    for (const [owner, visual] of page.damageVisuals ?? []) {
      const node = visual?.node;
      if (!node) continue;
      node.getWorldPosition(at);
      placed.push({ owner, node, at: [at.x, at.y, at.z],
                    template: padTemplateOf(node).toLowerCase() });
    }
    // The points of one carrier, by their pad: bound once, to the object of
    // their template nearest their middle.
    const byPad = new Map();
    for (const spawn of spawns) {
      if (!spawn?.position) continue;
      const key = `${String(spawn.vehicle ?? '').toLowerCase()}|${spawn.pad ?? spawn.spawner ?? ''}`;
      if (!byPad.has(key)) byPad.set(key, []);
      byPad.get(key).push(spawn);
    }
    for (const points of byPad.values()) {
      const want = String(points[0].vehicle ?? '').toLowerCase();
      const mid = [0, 1, 2].map(i => points.reduce((sum, p) => sum + (p.deckBake ?? p.position)[i], 0) / points.length);
      let carrier = null;
      let best = Infinity;
      for (const c of placed) {
        if (c.template !== want) continue;
        const d = Math.hypot(c.at[0] - mid[0], c.at[2] - mid[2]);
        if (d < best) { best = d; carrier = c; }
      }
      for (const spawn of points) {
        // A point baked in its carrier's own frame (`carrierLocal`: a craft a
        // spawner holds is wherever the spawner is now, FHR-10; a seat
        // point, whose 5 m reach is measured to its own hull's doors,
        // SPAWN-25) is placed off the carrier as it stands, not off the
        // bake's guess, and rides that carrier and no other.
        const own = !!(spawn.carrierLocal && carrier?.node);
        // Every craft the carrier's spawner can have alive (a static's
        // spawner with `MaxNrOfObjectSpawned` above 1, SPAWN-24). In the
        // engine each carries a point of its own in the one group; the bake
        // has the one, which stands on whichever of them has a seat to give
        // (`berthNow`).
        const berth = own ? {
          tick: -1, pick: carrier, none: false,
          slots: (heldSlotsOf(carrier.node) ?? [carrier.node])
            .map(node => placed.find(c => c.node === node)).filter(Boolean),
        } : null;
        if (own) {
          if (!berth.slots.length) berth.slots.push(carrier);
          placePoint(spawn, berthNow(spawn, berth));
          spawn.deckBake = spawn.position.slice();
          ownRiders.add(spawn);
          riders.push({ spawn, berth });
        }
        const host = !own && floatHosts.length && spawn.deckBake ? deckSpawnHost(spawn) : null;
        const binding = host ? { host } : carrier;
        // A point another carrier holds is a child of it like a deck point
        // of her ship (SPAWN-4): kept as an offset from the pose it was baked
        // against, which is the carrier's now.
        if (!own && !host && carrier?.node && spawn.position) {
          if (!carrier.inverse) {
            carrier.node.updateWorldMatrix(true, false);
            carrier.inverse = carrier.node.matrixWorld.clone().invert();
          }
          spawn.deckBake ??= spawn.position.slice();
          riders.push({ spawn, carrier });
        }
        // `setEnterOnSpawn 1`: the point is on only while a free seat's door
        // is within 5 m of it, on a hull that is nobody's or its group's
        // side's (`BFSpawnPoint::getActive`'s `BFfindEntryPoint`, SPAWN-25),
        // and the spawn seats the player (`spawning.js`). The human's test:
        // a bot's reaches 15 m and reads `setAIEnterOnSpawn` too, so it asks
        // `carrierDown` and its own finder (`bot-units.js` `spawnSeat`).
        // On a relay page the server's hulls are not these level copies
        // (they are stood down, `net-room.js`), and the server says outright
        // which of its groups a human can spawn on and where each ring is
        // (`server-spawn-groups.js`): its word, where it has one, is the
        // point's. A group with no ring has every carrier down (the engine's
        // (0,0,0) from `calcNewPos`, SPAWNGRP-10).
        Object.defineProperty(spawn, 'carrierDown', {
          configurable: true, enumerable: false,
          get: () => {
            const served = servedGroup(spawn);
            if (served) return !served.ring;
            return berth ? berth.slots.every(carrierDown)
              // SPAWN-39: a boarded submarine's points are off, for a bot too.
              : carrierDown(binding) || spawnShutByBoarding(spawn, carrier?.node, rootHolder);
          },
        });
        Object.defineProperty(spawn, 'served', {
          configurable: true, enumerable: false,
          get: () => servedGroup(spawn)?.ring ?? null,
        });
        // Asked once a tick: a flag's ring reads `inactive` of every point
        // each time anything reads the flag's position, and the finder walks
        // every door on the level.
        const seat = { tick: -1, none: false };
        const noSeat = () => {
          if (seat.tick !== seatTick) {
            seat.tick = seatTick;
            seat.none = !seatAt(spawn.position, spawn.team);
          }
          return seat.none;
        };
        Object.defineProperty(spawn, 'inactive', {
          configurable: true, enumerable: false,
          get: () => {
            const served = servedGroup(spawn);
            if (served) return !served.active;
            return berth ? (berthNow(spawn, berth), berth.none)
              : carrierDown(binding) || (spawn.enterOnSpawn ? noSeat() : false)
                // SPAWN-39: a boarded submarine's points are off.
                || spawnShutByBoarding(spawn, carrier?.node, rootHolder);
          },
        });
        Object.defineProperty(spawn, 'carrierNode', {
          configurable: true, enumerable: false,
          get: () => (berth ? berthNow(spawn, berth).node : carrier?.node ?? null),
        });
        // The carrier a soldier stood on this point starts inside: its owner,
        // where it stands and how far its hull reaches across the ground.
        // `world-players.js` `spawnPlayer` lets him walk out through it
        // (`SoldierBody.ignoreHullWithin`).
        Object.defineProperty(spawn, 'carrierReach', {
          configurable: true, enumerable: false,
          get: () => carrierReachOf(berth ? berthNow(spawn, berth) : carrier),
        });
        // Out of its group altogether once the carrier is gone, not merely
        // down (`BFSpawnPoint::immediateDestroy` 0x08163c50, ledger TKT-8):
        // what the end-of-round count reads (`spawn-flags.js`
        // `spawnGroupCensus`).
        Object.defineProperty(spawn, 'absent', {
          configurable: true, enumerable: false,
          get: () => (berth ? berth.slots.every(carrierGone) : carrierGone(binding)),
        });
      }
    }
  }

  /** The server's word on `spawn`'s group: `{ active, ring }`, or null when
   *  this is no relay page, its table has not arrived, or the table does
   *  not name the group. `ring` is `[x, z]` or null. */
  function servedGroup(spawn) {
    const groups = page.serverSpawnGroups;
    if (!groups?.live) return null;
    const active = groups.active(spawn.group);
    if (active == null) return null;
    return { active, ring: groups.ring(spawn.group) };
  }

  /**
   * Carry every carried point on the server's own hull, a relay page's
   * every frame: the level's copies are stood down there and the server's
   * ships are its entities (`server-entities.js`), so a deck point is placed
   * through the entity's live transform the way `rebaseDeckSpawns` places it
   * through a level hull's (SPAWN-4). The point's offset is taken once, off
   * the level copy it was bound to, which is a node of the same template, so
   * the two frames are one. The hull is the entity of the point's template
   * nearest the ring the server gives its group, else nearest the point. An
   * entity out of this client's scope is not in the table (the server
   * disables it), and its points stay where it was last seen.
   */
  const _followInverse = new THREE.Matrix4();
  const followLocal = new WeakMap();
  function followServerCarriers() {
    const entities = page.serverEntities?.entities;
    const spawns = page.extras?.vehicleSoldierSpawns;
    if (!entities?.size || !spawns?.length) return 0;
    let moved = 0;
    for (const spawn of spawns) {
      if (!spawn?.position) continue;
      let local = followLocal.get(spawn);
      if (local === undefined) {
        const node = spawn.carrierNode ?? (spawn.deckBake ? deckSpawnHost(spawn)?.node : null) ?? null;
        local = null;
        if (node) {
          node.updateWorldMatrix(true, false);
          _followInverse.copy(node.matrixWorld).invert();
          local = new THREE.Vector3().fromArray(spawn.position).applyMatrix4(_followInverse);
          local.template = String(spawn.vehicle ?? '').toLowerCase();
        }
        followLocal.set(spawn, local);
      }
      if (!local?.template) continue;
      const ring = spawn.served;
      const [ax, az] = ring ?? [spawn.position[0], spawn.position[2]];
      let best = null, bestD = Infinity;
      for (const e of entities.values()) {
        if (!e?.posed || String(e.template ?? '').toLowerCase() !== local.template) continue;
        const at = e.group.position;
        const d = Math.hypot(at.x - ax, at.z - az);
        if (d < bestD) { bestD = d; best = e; }
      }
      if (!best) continue;
      best.group.updateWorldMatrix(true, false);
      _deckPoint.copy(local).applyMatrix4(best.group.matrixWorld);
      spawn.position[0] = +_deckPoint.x.toFixed(3);
      spawn.position[1] = +_deckPoint.y.toFixed(3);
      spawn.position[2] = +_deckPoint.z.toFixed(3);
      moved++;
    }
    return moved;
  }

  /** Whether a human of `team` is given a seat from `position` (SPAWN-25).
   *  A stage with no doors to ask (the headless sim) says yes. */
  function seatAt(position, team) {
    return page.spawnSeat ? !!page.spawnSeat({ position }, { team }) : true;
  }

  /** Put a `carrierLocal` point where `carrier` stands now. */
  function placePoint(spawn, carrier, into = spawn.position) {
    carrier.node.updateWorldMatrix(true, false);
    _deckPoint.fromArray(spawn.carrierLocal).applyMatrix4(carrier.node.matrixWorld);
    into[0] = +_deckPoint.x.toFixed(3);
    into[1] = +_deckPoint.y.toFixed(3);
    into[2] = +_deckPoint.z.toFixed(3);
    return into;
  }

  /**
   * The craft a `carrierLocal` point stands on this tick: the first of its
   * carrier's slots that is up and, for a seat point, has a free seat's door
   * within 5 m of where the point is on it (SPAWN-25), the one its spawner
   * still holds before one flown off. With none, `berth.none`: the point is
   * off, and stays on the first craft that is up. Asked once a tick: a
   * flag's ring reads `inactive` of every point each time anything reads the
   * flag's position, and the finder walks every door on the level.
   */
  function berthNow(spawn, berth) {
    if (berth.tick === seatTick) return berth.pick;
    berth.tick = seatTick;
    const { pick, none } = pickBerth(berth.slots, {
      down: carrierDown,
      held: c => spawnHoldOf(c.node)?.released === false,
      hasSeat: c => !spawn.enterOnSpawn
        || seatAt(placePoint(spawn, c, _berthAt), spawn.team),
    });
    berth.none = none;
    berth.pick = pick ?? berth.pick;
    return berth.pick;
  }

  /** `{ owner, x, z, r }` of a placed carrier: its collision owner, its
   *  ground position now and the horizontal half-diagonal of its drawn box
   *  (measured once, at rest, in its own frame), or null. */
  const _reachBox = new THREE.Box3();
  const _reachInv = new THREE.Matrix4();
  function carrierReachOf(c) {
    if (!c?.node || !(c.owner >= 0)) return null;
    const node = c.node;
    node.updateWorldMatrix(true, true);
    if (c.reachR === undefined) {
      // The box in the carrier's own frame, so a hull parked at an angle is
      // not measured by its world-axis box.
      _reachInv.copy(node.matrixWorld).invert();
      _reachBox.makeEmpty();
      const local = new THREE.Box3();
      node.traverse(o => {
        if (!o.isMesh || !o.geometry) return;
        // Not a round's template mesh (`userData.projectileMesh`): GCMOD's
        // gunships carry a laser-sight beam 9.2 km long, which made the hull's
        // reach the whole level (`bot-units.js localBox` has the same rule).
        for (let a = o; a && a !== node; a = a.parent) if (a.userData?.projectileMesh) return;
        if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
        local.copy(o.geometry.boundingBox).applyMatrix4(_tmpReach.multiplyMatrices(_reachInv, o.matrixWorld));
        _reachBox.union(local);
      });
      c.reachR = _reachBox.isEmpty() ? 0
        : Math.hypot(Math.max(-_reachBox.min.x, _reachBox.max.x), Math.max(-_reachBox.min.z, _reachBox.max.z));
      c.localBox = _reachBox.isEmpty() ? null : _reachBox.clone();
    }
    const e = node.matrixWorld.elements;
    return { owner: c.owner, x: e[12], z: e[14], r: c.reachR };
  }
  const _tmpReach = new THREE.Matrix4();

  /**
   * The reach (`carrierReachOf`) of a placed land hull whose drawn box, in its
   * own frame, holds the point (x, y, z): a soldier stood up there is inside
   * it. Ships are left out, since a man on a deck is inside a ship's box and
   * stands on it; so is a hull the pad has not stood up.
   */
  const _aroundInv = new THREE.Matrix4();
  const _aroundP = new THREE.Vector3();
  function hullAround(x, y, z) {
    for (const [owner, scene] of bodyScene) {
      if (scene.sea || !scene.node?.visible) continue;
      if (page.vehicleSpawnActive && !page.vehicleSpawnActive(scene.node)) continue;
      scene.reach ??= { node: scene.node, owner };
      const reach = carrierReachOf(scene.reach);
      const box = scene.reach.localBox;
      if (!reach || !box) continue;
      if (Math.hypot(x - reach.x, z - reach.z) > reach.r) continue;
      _aroundInv.copy(scene.node.matrixWorld).invert();
      _aroundP.set(x, y, z).applyMatrix4(_aroundInv);
      if (box.containsPoint(_aroundP)) return reach;
    }
    return null;
  }

  /** The carrier is not in the world: its pad has not stood it up, or its
   *  wreck has cleared (`vehicle-wrecks.js` `clearWreck`). */
  function carrierGone(binding) {
    if (!binding) return false;
    const node = binding.host ? binding.host.node : binding.node;
    if (!node) return false;
    if (!page.vehicleSpawnActive(node)) return true;
    const owner = binding.host ? page.collider?.statics?.ownerOf?.(node) ?? -1 : binding.owner;
    return !!page.damageVisuals?.get(owner)?.removed;
  }

  function carrierDown(binding) {
    if (!binding) return false;
    if (binding.host) {
      const host = binding.host;
      if (host.sinking) return true;
      const owner = page.collider?.statics?.ownerOf?.(host.node) ?? -1;
      if (owner < 0) return false;
      return !page.vehicleSpawnActive(host.node) || !!page.vehicleDamage?.get(owner)?.critical;
    }
    const { node, owner } = binding;
    if (!page.vehicleSpawnActive(node)) return true;
    const visual = page.damageVisuals?.get(owner);
    if (visual?.wrecked || visual?.removed) return true;
    const vehicle = page.vehicleDamage?.get(owner);
    return !!(vehicle && (vehicle.critical || vehicle.destroyed));
  }

  function floatPlacedVehicles(ownerRoots, waterLevel) {
    floatHosts.length = 0;
    deckHosts.length = 0;
    heldCraft.length = 0;
    for (const node of ownerRoots) {
      const hold = spawnHoldOf(node);
      if (!hold) continue;
      hold.released = false;
      heldCraft.push({ node, hold, host: hold.host, local: hold.local, released: false, hostAt: null });
    }
    if (!Number.isFinite(waterLevel)) { pinHeldCraft(); return; }
    for (const node of ownerRoots) {
      if (floatsOnTheSea(node)) { floatToDraft(node, waterLevel); continue; }
      if (!isSeaHull(node)) continue;
      // A static hull (DC's `Nimitz_Static*`) stays at its authored pose,
      // and her deck is still a deck (`shipDeckAt`).
      if (isStaticRoot(node)) {
        let radius = 0;
        for (const float of floatNodesOf(node)) radius = Math.max(radius, Math.hypot(float.offsetX, float.offsetZ));
        deckHosts.push({ node, radius });
        continue;
      }
      const floats = floatNodesOf(node);
      if (!floats.length) continue;
      node.updateWorldMatrix(true, false);
      const authored = node.matrixWorld.elements;
      const host = {
        node,
        // The pose the extractor baked the deck spawns against — this one, right
        // now, before the hull moves. See `rebaseDeckSpawns`.
        authored: [authored[12], authored[13], authored[14]],
        authoredInverse: node.matrixWorld.clone().invert(),
        radius: 0,
        // What a deck spawn names its ship by (`vehicleSoldierSpawns[].vehicle`,
        // the spawner's template), and whether this hull is a landing craft one
        // of the ships launched (`detachSpawnedCraft`): never a deck spawn's host.
        template: String(node.userData?.control ?? node.name ?? '').toLowerCase(),
        launched: Boolean(node.userData?.heldSpawner),
      };
      for (const float of floats) {
        host.radius = Math.max(host.radius,
          Math.hypot(float.offsetX, float.offsetZ));
      }
      floatHosts.push(host);
      deckHosts.push(host);
      const y = equilibriumRootY(floats, waterLevel);
      if (!Number.isFinite(y)) continue;
      node.position.y += y - authored[13];
      node.updateMatrix();
      node.updateMatrixWorld(true);
    }
    // The deck aircraft go with their ships, before the index bakes them.
    pinHeldCraft();
  }

  /** Only `y`, to the float law's rest (`equilibriumRootY`); left where it
   *  was put when its floats cannot carry it. */
  function floatToDraft(node, waterLevel) {
    const floats = floatNodesOf(node);
    if (!floats.length) return;
    node.updateWorldMatrix(true, false);
    const y = equilibriumRootY(floats, waterLevel);
    if (!Number.isFinite(y)) return;
    node.position.y += y - node.matrixWorld.elements[13];
    node.updateMatrix();
    node.updateMatrixWorld(true);
  }

  /**
   * Put one hull back at her closed-form draft, and stop her sinking.
   *
   * The respawn path's half of `floatPlacedVehicles`: an ObjectSpawner replaces
   * the object at its authored pose and the level's pad is not her draft, so the
   * same `equilibriumRootY` has to run again.
   */
  function refloatHull(node) {
    const waterLevel = page.collider?.waterLevel ?? page.extras?.waterLevel;
    if (!Number.isFinite(waterLevel)) return;
    const floats = floatNodesOf(node);
    if (!floats.length) return;
    node.updateWorldMatrix(true, false);
    const y = equilibriumRootY(floats, waterLevel);
    if (Number.isFinite(y)) {
      node.position.y += y - node.matrixWorld.elements[13];
      node.updateMatrix();
      THREE.Object3D.prototype.updateMatrixWorld.call(node, true);
    }
    const host = floatHosts.find(h => h.node === node);
    if (host) { host.sinking = null; host.sinkOffsets = null; }
  }

  /** Placed floating hulls, with the pose their deck spawns were baked against. */
  const floatHosts = [];
  /**
   * Every hull whose top `shipDeckAt` hands out: the floating ones and the
   * sea hulls that never move (`hasMobilePhysics 0`, PHY-17), which take no
   * float, deck spawn rebase or sinking but are a deck all the same. With
   * only the floating ones asked, an aircraft boarded on DC Wake's Nimitz
   * had the sea 20 m down for its floor and stood on its hull's push-out
   * from the deck instead: the MH-53 rocked itself over in seconds.
   */
  const deckHosts = [];
  const _deckPoint = new THREE.Vector3();
  const _berthAt = [0, 0, 0];
  // The carried points whose carrier is no ship (`bindCarriers`): the
  // AC-130's, a hangar's, a bunker's. Each rides its carrier's live transform
  // as a deck point rides her ship (`rebaseRiders`).
  // Of those, the points placed off their carrier's own frame
  // (`carrierLocal`), which no ship's float may move as well.
  const ownRiders = new Set();
  // The stamp a seat point's `inactive` is good for (`bindCarriers`).
  let seatTick = 0;
  const riders = [];

  // ---------------------------------------------------------------------------
  // A carrier's deck aircraft (Brief Q).
  //
  // The engine spawns a ship's aircraft as objects of their own
  // (`spawned-craft.js`), and every vanilla ship spawner sets
  // `holdObject 1`. `ObjectSpawner::handleFrameUpdate` 0x083138c0, while the
  // spawner's hold flag (+0x164) is set, each frame:
  //
  //   - drops the hold when the spawned object's Armor (IID 0xc4a4) reports
  //     destroyed (vt+0xc8, the test the slot sweep above it uses too);
  //   - finds the object's engine (`getEngineFromChildsAndSiblings`, as IID
  //     0xc422, the physics node) and drops the hold when its +0xa0 (the revs
  //     `Engine::handleUpdate` 0x0823e120 writes and the thrust law reads) is
  //     0.1 or more: `fabs; fucompp` against 0x86b1ca0 (0.1) at 0x08313ed5,
  //     the hold kept only on `0.1 > |revs|`; an object with no engine is let
  //     go at once;
  //   - otherwise holds it: the object's physics node is `reset()` (vt+0xc8,
  //     0x08252d10) and given the ship's own velocity at the object's position
  //     (the spawner's root node's `getTangentSpeed` vt+0x74, 0x08254b90, into
  //     `setPositionalSpeed` vt+0x40, 0x0824d1f0), and the object is put at
  //     the spawner's absolute transformation plus its `spawnOffset`
  //     (`setAbsoluteTransformation` vt+0x44).
  //
  // On the frame the hold drops, the object gets `setSleepiness(0)` (vt+0xd8,
  // 0x0824d4c0) and the ship's velocity at its position once more, and from
  // then on it is a body like any other. So a parked Corsair rides the
  // Enterprise exactly, whoever drives her, and a pilot's plane stays on its
  // pad until his throttle is up; the hold is never taken again (only
  // `spawnObject` sets it, from the template).
  //
  // The viewer's `state.throttle` spools like the engine's revs
  // (`Aircraft.step`, `throttleRate`), and stands in for +0xa0. The two
  // calls `handleFrameUpdate` also makes on a live hold (child vt+0x8c, and
  // the object's +0x102 from the root's vt+0x74) are not ported: not read.
  // ---------------------------------------------------------------------------

  /** `|revs|` at which the spawner lets its object go (0x86b1ca0). */
  const HOLD_RELEASE_THROTTLE = 0.1;

  /** Deck aircraft held by their ship's spawner: `{ node, host, local,
   *  released, hostAt }`, rebuilt by `floatPlacedVehicles` each level. */
  const heldCraft = [];
  const _holdMatrix = new THREE.Matrix4();
  const _holdPos = new THREE.Vector3();
  const _holdQuat = new THREE.Quaternion();
  const _holdScale = new THREE.Vector3();
  const _holdVel = [0, 0, 0];
  // A deck point whose ship speed is asked (`hostPointVelocity`).
  const _deckAt = [0, 0, 0];
  const _holdAt = [0, 0, 0];

  /** The spawner lets `rec`'s craft go, or takes a fresh one up (`released`
   *  false). The hold's own copy is what the spawner's law and the abandon
   *  clock read (`spawned-craft.js` `spawnHoldOf`). */
  function setReleased(rec, released) {
    rec.released = released;
    if (rec.hold) rec.hold.released = released;
  }

  /** A held craft its spawner has not stood up (a second slot's, before its
   *  delay has run: `level-statics.js` `buildHeldPads`) is not in the world. */
  function heldAbsent(rec) {
    return !!heldSlotsOf(rec.node) && !!page.vehicleSpawnActive && !page.vehicleSpawnActive(rec.node);
  }

  /** The pose a held craft's spawner puts it at: its ship's live matrix
   *  times its baked pose on her, then the spawner's `spawnOffset` added in
   *  world axes (`handleFrameUpdate` 0x083138c0 copies the spawner's
   *  absolute transformation, adds +0x150..+0x158 to its translation and
   *  hands that to the object's `setAbsoluteTransformation`, as
   *  `spawnObject` 0x083140a0 places it). A ship's spawners author none. */
  function holdMatrix(rec) {
    return withHoldOffset(_holdMatrix.multiplyMatrices(hostMatrix(rec.host), rec.local), rec);
  }
  function withHoldOffset(m, rec) {
    const o = rec.offset;
    if (o) { m.elements[12] += o[0]; m.elements[13] += o[1]; m.elements[14] += o[2]; }
    return m;
  }

  /** A ship's pose this tick: her drive's state when someone drives her (the
   *  node may still carry the interpolated or mid-tick pose), else her node. */
  const _hostMatrix = new THREE.Matrix4();
  const _unitScale = new THREE.Vector3(1, 1, 1);
  function hostMatrix(host) {
    const s = page.vehicles?.instanceOf?.(host)?.drive?.state;
    if (s?.position && s.orientation) return _hostMatrix.compose(s.position, s.orientation, _unitScale);
    host.updateWorldMatrix(true, false);
    return _hostMatrix.copy(host.matrixWorld);
  }

  /** A world matrix onto a node (which may be frozen). */
  function setNodeWorld(node, m) {
    if (node.parent) {
      node.parent.updateWorldMatrix(true, false);
      _bodyParentInv.copy(node.parent.matrixWorld).invert();
      _bodyFwd.multiplyMatrices(_bodyParentInv, m);
    } else {
      _bodyFwd.copy(m);
    }
    _bodyFwd.decompose(node.position, node.quaternion, _bodyScale);
    node.updateMatrix();
    THREE.Object3D.prototype.updateMatrixWorld.call(node, true);
  }

  /** Every held craft onto its spawner's pose, the node only: the load's
   *  half, run after the ships are floated and before the index bakes them. */
  function pinHeldCraft() {
    for (const rec of heldCraft) {
      if (rec.released) continue;
      setNodeWorld(rec.node, holdMatrix(rec));
      rec.hostAt = _hostMatrix.clone();
    }
  }

  /** The level's owner id of `node`, cached per index (`ownerOf` walks the
   *  owner list). */
  function cachedOwner(rec, node) {
    const statics = page.collider?.statics;
    if (!statics) return -1;
    if (rec.ownerStatics !== statics) {
      rec.ownerStatics = statics;
      rec.owner = statics.ownerOf?.(node) ?? -1;
    }
    return rec.owner;
  }

  /**
   * The ship's velocity at world point `p`, into `out`: `getTangentSpeed`,
   * v + w x (p - c), from her drive when someone drives her, her sinking body
   * when she is going down, else zero (a moored ship does not move).
   */
  function hostPointVelocity(hostNode, p, out) {
    out[0] = 0; out[1] = 0; out[2] = 0;
    let v = null, w = null, c = null;
    const sinking = floatHosts.find(h => h.node === hostNode)?.sinking;
    if (sinking) {
      v = sinking.body.v; w = sinking.body.w; c = sinking.body.pos;
    } else {
      const s = page.vehicles?.instanceOf?.(hostNode)?.drive?.state;
      if (!s?.velocity) return out;
      v = [s.velocity.x, s.velocity.y, s.velocity.z];
      const av = s.angularVelocity;
      w = av ? [av.x, av.y, av.z] : [0, 0, 0];
      c = [s.position.x, s.position.y, s.position.z];
    }
    const rx = p[0] - c[0], ry = p[1] - c[1], rz = p[2] - c[2];
    out[0] = v[0] + w[1] * rz - w[2] * ry;
    out[1] = v[1] + w[2] * rx - w[0] * rz;
    out[2] = v[2] + w[0] * ry - w[1] * rx;
    return out;
  }

  /**
   * The spawners' hold, once a tick at the end of the world's tick (before
   * its `onTick` publishes the seats and the renderer's snapshot, and before
   * the bots read the tick; `setupVehicleBodies` hooks it): each held craft is
   * put back on its pad on its ship, with the ship's velocity there, until
   * its pilot's engine has spooled to 0.1 or it is destroyed. A parked craft is
   * only rewritten when its ship has moved or its body is awake; a driven
   * one every tick, as its drive has just integrated.
   */
  function holdSpawnedCraft() {
    for (const rec of heldCraft) {
      if (rec.released || heldAbsent(rec)) continue;
      const owner = cachedOwner(rec, rec.node);
      const visual = owner >= 0 ? page.damageVisuals?.get(owner) : null;
      if (page.vehicleDamage?.get(owner)?.destroyed || visual?.wrecked || visual?.removed) {
        setReleased(rec, true);
        continue;
      }
      const drive = page.vehicles?.instanceOf?.(rec.node)?.drive ?? null;
      const m = holdMatrix(rec);
      m.decompose(_holdPos, _holdQuat, _holdScale);
      _holdAt[0] = _holdPos.x; _holdAt[1] = _holdPos.y; _holdAt[2] = _holdPos.z;
      // The speed is the spawner's ROOT's `getTangentSpeed` (vt+0x74), and a
      // root that is no vehicle has a `StaticPhysicsNode` (PHY-17), whose
      // `getTangentSpeed` 0x0825e6c0 returns zero whatever turns under it:
      // the craft on the arm of FH's flying spawn is carried round at rest
      // and let go at rest, 300 m up (SPAWN-23, FHR-10).
      hostPointVelocity(rec.host, _holdAt, _holdVel);
      const scene = owner >= 0 ? bodyScene.get(owner) : null;
      if (drive?.state) {
        const s = drive.state;
        // A car a hull's spawner stood without a hold is kept on the hull as
        // a stand-in for the coupling the page cannot push yet
        // (`spawned-craft.js` `hullHeldCraftUnder`): no throttle lets it go.
        // The revs are the engine the spawner finds (`Aircraft.holdRevs`),
        // not the first engine's: GCMOD's lift engines turn the other way.
        if (!rec.hold?.stood && (drive.holdRevs ?? Math.abs(s.throttle ?? 0)) >= HOLD_RELEASE_THROTTLE) {
          // Let go, with the ship's velocity where the craft stands.
          setReleased(rec, true);
          drive.held = false;
          s.velocity.set(_holdVel[0], _holdVel[1], _holdVel[2]);
          continue;
        }
        // The drive is told it is pinned: an aircraft on the server's law
        // (`aircraft-ground-law.js`) then runs its engines and nothing else,
        // where it would otherwise fall a tick's gravity between holds.
        drive.held = true;
        s.position.copy(_holdPos);
        s.orientation.copy(_holdQuat);
        s.velocity.set(_holdVel[0], _holdVel[1], _holdVel[2]);
        s.angularVelocity?.set(0, 0, 0);
        if (!page.drawsHull?.(drive)) drive.applyTransform?.();
        if (scene) publishMovedHull(owner, scene, rec.node, _holdAt);
        rec.hostAt = (rec.hostAt ?? new THREE.Matrix4()).copy(_hostMatrix);
        continue;
      }
      const body = hullBodies.bodyWorld?.get(owner)?.parked?.body ?? null;
      const hostMoved = !rec.hostAt || !rec.hostAt.equals(_hostMatrix);
      if (!hostMoved && (!body || body.sleeping)) continue;
      rec.hostAt = (rec.hostAt ?? new THREE.Matrix4()).copy(_hostMatrix);
      if (body) {
        const e = m.elements;
        body.pos[0] = e[12]; body.pos[1] = e[13]; body.pos[2] = e[14];
        body.axes[0][0] = e[0]; body.axes[0][1] = e[1]; body.axes[0][2] = e[2];
        body.axes[1][0] = e[4]; body.axes[1][1] = e[5]; body.axes[1][2] = e[6];
        body.axes[2][0] = e[8]; body.axes[2][1] = e[9]; body.axes[2][2] = e[10];
        body.v[0] = _holdVel[0]; body.v[1] = _holdVel[1]; body.v[2] = _holdVel[2];
        body.w[0] = 0; body.w[1] = 0; body.w[2] = 0;
      }
      setNodeWorld(rec.node, m);
      if (scene) {
        publishMovedHull(owner, scene, rec.node, _holdAt);
        scene.moved = true;
      }
      page.forgetEntryPoints?.();
    }
  }

  /** How far under its query height a ship's deck is looked for. */
  const SHIP_DECK_REACH = 6;
  /** A deck face is no steeper than this (`ground-contact.js DECK_FLOOR_COS`). */
  const SHIP_DECK_FLOOR_COS = 0.5;
  const _shipRay = { t: 0, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, dx: 0, dy: -1, dz: 0,
                     material: 0, kind: '', owner: -1, triangle: -1 };
  const shipDeck = { y: -Infinity, nx: 0, ny: 1, nz: 0, material: 0, owner: -1, host: null };

  /**
   * The top of a ship's own hull under (x, z), at or below `fromY` and at
   * most `reach` under it, or null: `{ y, nx, ny, nz, material, owner }`,
   * valid until the next call. Asked of each floating or static hull whose footprint
   * (x, z) is in, against that owner's triangles alone, in her baked frame
   * once she has been driven off it (`WorldCollider.setMovedOwner`).
   *
   * What a deck aircraft stands and rolls on once its spawner has let it go.
   * In the engine that is its wheels' contact with the ship's faces
   * (`ResponsePhysics::checkObjectVsObject` 0x08259690, the smaller body
   * the vertex side); the viewer's aircraft drive and parked bodies meet the
   * ground through a height function, so the ship's hull top is handed to
   * them as one, as a bridge deck is (`WorldCollider.deckHeight`), which
   * only knows the level's drivable statics and never a moved hull.
   */
  function shipDeckAt(x, z, fromY, reach = SHIP_DECK_REACH, skipOwner = -1) {
    shipDeck.y = -Infinity;
    const collider = page.collider;
    const statics = collider?.statics;
    if (!statics || !deckHosts.length || !Number.isFinite(fromY)) return null;
    for (const host of deckHosts) {
      const e = host.node.matrixWorld.elements;
      const dx = x - e[12], dz = z - e[14];
      const r = host.radius + 40;
      if (dx * dx + dz * dz > r * r) continue;
      const owner = cachedOwner(host, host.node);
      if (owner < 0 || owner === skipOwner) continue;
      const moved = collider.moved?.get(owner);
      let hit;
      if (moved) {
        const m = moved.inv;
        _shipRay.dx = -m[4]; _shipRay.dy = -m[5]; _shipRay.dz = -m[6];
        hit = statics.cast(
          m[0] * x + m[4] * fromY + m[8] * z + m[12],
          m[1] * x + m[5] * fromY + m[9] * z + m[13],
          m[2] * x + m[6] * fromY + m[10] * z + m[14],
          _shipRay.dx, _shipRay.dy, _shipRay.dz, reach, -1, _shipRay, owner);
      } else {
        _shipRay.dx = 0; _shipRay.dy = -1; _shipRay.dz = 0;
        hit = statics.cast(x, fromY, z, 0, -1, 0, reach, -1, _shipRay, owner);
      }
      if (!hit) continue;
      let nx = hit.nx, ny = hit.ny, nz = hit.nz;
      if (moved) {
        const f = moved.fwd;
        const wx = f[0] * nx + f[4] * ny + f[8] * nz;
        const wy = f[1] * nx + f[5] * ny + f[9] * nz;
        const wz = f[2] * nx + f[6] * ny + f[10] * nz;
        nx = wx; ny = wy; nz = wz;
      }
      if (ny < SHIP_DECK_FLOOR_COS) continue;
      const y = fromY - hit.t;
      if (y <= shipDeck.y) continue;
      shipDeck.y = y;
      shipDeck.nx = nx; shipDeck.ny = ny; shipDeck.nz = nz;
      shipDeck.material = hit.material;
      shipDeck.owner = owner;
      shipDeck.host = host;
    }
    return shipDeck.y > -Infinity ? shipDeck : null;
  }

  /**
   * A ship that has taken critical damage is going down.
   *
   * `FloatingBundle::handleMessage` (`0x082402b0`) arms the per-node sink rate on
   * TemplateMessage **`0x14`** — `criticalDamage`, the same threshold that stops
   * a ship being a spawn point (`BFSpawnPoint::getActive` `0x08163dd0` step 2) —
   * not on death. For a Fletcher that is 50 of its 300 hit points.
   *
   * The body world does not carry ships (see `bodySpecFor`), so a hull that
   * starts sinking gets its own `FloatingHull` (`body-float.js`): a `RigidBody`
   * with the float law posted at each node, which is precisely what the engine
   * runs. Each node's rate is its own, so the offsets diverge and she goes down
   * by one end; on a capital ship the spread is about 2:1, and the vanilla hull
   * that actually rolls over is the LCVP.
   *
   * The deck spawns follow, because `rebaseDeckSpawns` resolves them through the
   * hull's live matrix: a burning destroyer carries her spawn points down with
   * her, which is the engine's own arrangement and the reason the critical gate
   * exists at all.
   */
  function armSinkingHull(host) {
    if (host.sinking) return host.sinking;
    const floats = floatNodesOf(host.node);
    if (!floats.length) return null;
    host.node.updateWorldMatrix(true, false);
    const e = host.node.matrixWorld.elements;
    const axes = [[e[0], e[1], e[2]], [e[4], e[5], e[6]], [e[8], e[9], e[10]]];
    const spec = host.node.userData?.physics || {};
    const box = new THREE.Box3().setFromObject(host.node);
    const size = box.getSize(new THREE.Vector3());
    let radius = 0;
    for (const float of floats) {
      radius = Math.max(radius, Math.hypot(float.offsetX, float.offsetY, float.offsetZ));
    }
    host.sinking = new FloatingHull({
      floats: localiseFloats(floats, axes),
      mass: spec.mass || 1, drag: spec.drag || 0,
      box: [size.x, size.y, size.z],
      inertiaModifier: spec.inertiaModifier || [1, 1, 1],
      waterLevel: page.collider?.waterLevel ?? page.extras?.waterLevel ?? 0,
      boundingRadius: radius,
      position: [e[12], e[13], e[14]], axes,
    });
    host.sinking.arm();
    // A hull her drive was already taking down goes on from where she is.
    if (host.sinkOffsets) host.sinking.floats.forEach((float, i) => { float.sinkOffset = host.sinkOffsets[i] ?? 0; });
    return host.sinking;
  }

  function stepSinkingHulls(step) {
    seatTick++;
    // A carrier in the air moves every tick it is flown.
    if (riders.length) rebaseRiders();
    if (floatHosts.length) stepFloatHosts(step);
    // [held-arm] A turning arm where the frame's own instant has it, so a
    // parked craft is drawn between the ticks that hold it (`held-arm.js`).
    // On every level, not only one that floats a ship: a land or air hull
    // holds craft too (`spawned-craft.js` `hullHeldCraftUnder`), and this
    // pass comes after `stepVehicleBodies` has drawn each body's tick pose.
    if (heldCraft.length && page.world) poseHeldArms(heldCraft, page.world.tickTime + page.world.alpha / 30);
    if (heldCraft.length) presentHeldCraft();
  }

  function stepFloatHosts(step) {
    // A driven hull moves whether or not the body world ticked — a level with no
    // collision meshes has no body world at all — so the rebase is not gated on
    // `bodyTicks`; only the sinking integration is.
    const ticks = step?.bodyTicks ?? 0;
    let stirred = false;
    for (const host of floatHosts) {
      const owner = page.collider?.statics?.ownerOf?.(host.node) ?? -1;
      const record = owner >= 0 ? page.vehicleDamage?.get(owner) : null;
      // A driven hull is its drive model's, not this pass's — but it is
      // still a hull that has moved, so its deck points still owe a rebase.
      // The 0x14 that arms an empty hull's floats arms a crewed one's too
      // (the message goes to every child of the object, HP-13): her drive
      // takes the rates (`Ship.armSinking`) and she goes down under her
      // crew, from where she is if she was already going. Until 2026-11-13
      // a ship somebody sat in never sank.
      const drive = page.vehicles.instanceOf(host.node)?.drive;
      if (drive) {
        if (host.sinking) {
          host.sinkOffsets = host.sinking.floats.map(float => float.sinkOffset || 0);
          host.sinking = null;
        }
        if ((record?.criticalFlagged || host.sinkOffsets) && !drive.sinking) drive.armSinking?.(host.sinkOffsets ?? null);
        if (drive.sinking) host.sinkOffsets = drive.sinkOffsets();
        stirred = true;
        continue;
      }
      if (!host.sinking) {
        // In a room the ship is the room's: it sinks her and this page
        // carries its copy down on the room's pose (`net-room.js` `carryShips`).
        if (page.world?.remoteDamage) continue;
        // `FloatingBundle::handleMessage` arms the sink rate on `0x14` only
        // (lnxded `0x08240557`), the message `Armor::status` sends on a
        // living crossing to critical; death sends `0x15` alone (`0x08173a06`
        // jumps past the `push $0x14`), so a ship destroyed in one blow from
        // above its threshold never arms and stays afloat (ledger HP-13).
        // `criticalFlagged` is that byte; `critical` is the bleed's float test.
        // Or she was already going down under a drive that has let her go.
        if (!record?.criticalFlagged && !host.sinkOffsets) continue;
        if (!ticks || !armSinkingHull(host)) continue;
      }
      for (let tick = 0; tick < ticks; tick++) host.sinking.step();
      const body = host.sinking.body;
      writeBodyPose(host.node, body);
      stirred = true;
    }
    // The deck spawns ride whichever hull moved: the same live re-resolution the
    // level load does, re-evaluated now. Once per tick rather than once per hull —
    // `rebaseDeckSpawns` walks every point on the level, so calling it inside the
    // loop did the work once per ship for no gain.
    //
    // This is what makes the minimap's rings follow a carrier under way: a ship
    // flag's `groups[].position` IS the spawn's own array (soldier.js
    // `spawnFlags`), so `drawSpawnRings` draws wherever this put them, and the
    // owner watching the map sees the spots move with the hull exactly as the
    // game does.
    if (stirred) rebaseDeckSpawns();
  }

  /**
   * The frame's half of the hold: a parked held craft drawn on its ship as
   * the frame draws her. An occupied ship's node carries the render
   * interpolation's pose (`local-look.js`), a fraction of a tick behind the
   * drive state `holdSpawnedCraft` pins to, so a Corsair pinned to the tick
   * sat up to 0.45 m off its drawn pad on an Enterprise making 12 m/s. The
   * body and the collider keep the tick's pose; only the node follows.
   */
  function presentHeldCraft() {
    for (const rec of heldCraft) {
      // A craft the render interpolation draws (the one the local player
      // sits in) is that pass's; one whose drive outlived its crew is drawn
      // here like a parked one, its state pinned by the tick's hold.
      if (rec.released || heldAbsent(rec)) continue;
      const drive = page.vehicles?.instanceOf?.(rec.node)?.drive;
      if (drive && (!page.drawsHull || page.drawsHull(drive))) continue;
      rec.host.updateWorldMatrix(true, false);
      setNodeWorld(rec.node, withHoldOffset(_holdMatrix.multiplyMatrices(rec.host.matrixWorld, rec.local), rec));
    }
  }

  /**
   * Move every deck spawn with the hull it belongs to.
   *
   * `BFSpawnPoint::spawn` (`0x08163d70`) is one line —
   * `soldier->setAbsolutePosition(this->getAbsolutePosition())` — and a
   * `SpawnPoint` is an ordinary composite child of the ship, so in the engine a
   * deck spawn is *never* a world position: it is a ship-local offset through the
   * hull's live transform at the moment of the spawn. `extract_map.py` bakes the
   * world position it has at the authored pad, which is right until something
   * moves the hull — and `floatPlacedVehicles`, one line above, has just moved
   * every one of them by up to 6 m.
   *
   * So each baked point is carried through `hull.matrixWorld * authoredInverse`,
   * which is exactly the offset-and-re-resolve the engine does, recovered from
   * the bake rather than from a re-extract: the inverse of the pose it was baked
   * against turns a world point back into the ship-local offset, and the hull's
   * current matrix puts it back. It costs no extractor change and it is right for
   * pitch and roll as well as heave.
   *
   * Rewriting `extras` in place rather than resolving lazily keeps the deploy
   * screen's rings, `spawn-safety.js`'s walk and the spawn itself reading one
   * number — and because a ship flag's `groups[].position` IS the spawn's own
   * array (`soldier.js` `spawnFlags`), moving these moves the minimap's rings for
   * free.
   *
   * Called at load, once per tick for any hull that has moved
   * (`stepSinkingHulls`), and again at the top of `spawnAtFlag` so the spawn
   * itself reads the hull's pose at the instant of the spawn, which is what
   * `BFSpawnPoint::spawn` does.
   */
  /**
   * The carried points of every carrier that is not a ship, through its live
   * transform (SPAWN-4: `BFSpawnPoint::spawn` reads the point's absolute
   * position, a child's): the AC-130's group 74 flies with the gunship, so
   * the spawn, the bots' pick and the map's ring are where it is now. A
   * carrier that never moves (a hangar) puts its points back where they were.
   * Written in place, as `rebaseDeckSpawns` does, for the flags hold these
   * arrays.
   */
  function rebaseRiders() {
    for (const { spawn, carrier, berth } of riders) {
      if (berth) {
        placePoint(spawn, berthNow(spawn, berth));
        continue;
      }
      _deckPoint.fromArray(spawn.deckBake)
        .applyMatrix4(carrier.inverse).applyMatrix4(carrier.node.matrixWorld);
      spawn.position[0] = +_deckPoint.x.toFixed(3);
      spawn.position[1] = +_deckPoint.y.toFixed(3);
      spawn.position[2] = +_deckPoint.z.toFixed(3);
    }
  }

  function rebaseDeckSpawns() {
    if (riders.length) rebaseRiders();
    const spawns = page.extras?.vehicleSoldierSpawns;
    if (!spawns?.length || !floatHosts.length) return;
    for (const spawn of spawns) {
      if (!spawn.position) continue;
      // A point bound to its own carrier (`bindCarriers`, `carrierLocal`)
      // rides that and nothing else: `rebaseRiders` has already moved it.
      if (ownRiders.has(spawn)) continue;
      // Idempotent: the bake, kept, so a second index pass on the same `extras`
      // rebases from the authored point rather than from its own output.
      spawn.deckBake ??= spawn.position.slice();
      const host = deckSpawnHost(spawn);
      if (!host) continue;
      _deckPoint.fromArray(spawn.deckBake)
        .applyMatrix4(host.authoredInverse).applyMatrix4(host.node.matrixWorld);
      // In place, not a fresh array: `new World(...)` has already run
      // `spawnFlags(extras)`, and a flag's own `position` (the ring the deploy
      // map draws) is a reference to THIS array.
      spawn.position[0] = +_deckPoint.x.toFixed(3);
      spawn.position[1] = +_deckPoint.y.toFixed(3);
      spawn.position[2] = +_deckPoint.z.toFixed(3);
    }
  }

  /**
   * The hull a baked deck spawn belongs to: the ship it was authored on.
   *
   * A `SpawnPoint` is a child of its ship's template and nothing else, so the
   * host is that ship, named by the spawn's own `vehicle` (the pad's template,
   * the node's `control`). Nearest-origin alone picked the wrong hull: the
   * Fletcher's fantail points (3/5/-43.699) sit 4 m from the LCVPs her stern
   * spawners launch (7.2/0.3/-43.699) and 44 m from her own origin, so they
   * rode the LCVP's float from its pad to its draft (-2.18 m against her
   * -0.21) and came out 0.68 m under the deck, and the soldier spawned into
   * the sea below it. The Hatsuzukis' Daihatsus did the same by -8.04 m.
   *
   * By position only when no hull carries the spawn's name, and then never a
   * launched landing craft: inside the hull's own float-node footprint,
   * generously, since the fleet's pads are hundreds of metres apart.
   */
  function deckSpawnHost(spawn) {
    const [x, , z] = spawn.deckBake;
    const named = String(spawn.vehicle ?? '').toLowerCase();
    let host = null, best = Infinity, byName = false;
    for (const candidate of floatHosts) {
      if (candidate.launched) continue;
      const d = Math.hypot(x - candidate.authored[0], z - candidate.authored[2]);
      if (d > candidate.radius + 40) continue;
      const match = named !== '' && candidate.template === named;
      if (byName && !match) continue;
      if (match && !byName) { byName = true; best = Infinity; }
      if (d < best) { best = d; host = candidate; }
    }
    return host;
  }

  /**
   * Let every placed vehicle drop onto its springs, before anything is indexed.
   *
   * An ObjectSpawner sits a little above the ground - a Willy's wheels hang
   * 0.2 m clear at its authored pose - and the engine's vehicles are born awake:
   * they fall, settle on their springs and go to sleep about three seconds
   * later. Doing the same here, once, at load, puts each one where the game
   * would have it, a third of a metre lower, so the collision index bakes the
   * hull where it rests and a first touch does not make a parked plane drop.
   * No damage is counted: wheels are what land, and wheels cost nothing.
   */
  // The statics-only ray of the level now loading (`level-terrain.js`), kept
  // for `settleOnDecks`, which asks the same question of the hulls over a deck.
  let levelStaticTop = null;

  /** The highest top of a level static (no hull) at or under `y` at (x, z),
   *  within the probe's 8 m ray, or null: what the load settle stands a
   *  hull on (`static-settle.js`). The audit's pad check reads it through
   *  `window.__staticTopAt`. */
  function staticTopAt(x, y, z) {
    return levelStaticTop?.(x, y, z) ?? null;
  }
  /** `staticTopAt` past any down-facing face (`static-settle.js`
   *  `staticFloor`): where a hull dropped from (x, y, z) lands. */
  let levelStaticFloor = null;
  function staticFloorAt(x, y, z) {
    return levelStaticFloor?.(x, y, z) ?? null;
  }

  function settlePlacedVehicles(ownerRoots, heightfield, { probes = null } = {}) {
    levelStaticTop = probes?.staticTop ?? null;
    levelStaticFloor = probes?.staticFloor ?? null;
    loadHeightfield = heightfield ?? null;
    if (!hullBodies.collisionMeshes || !page.damageTables || !heightfield) return;
    // The hulls the round opens with settle together; every other node of a
    // pad (its other side's vehicle, `loadPadVariants`, or one its live side
    // never hands out) settles alone, as the engine stands it at the pad's
    // pose only when the pad spawns it (`pad-nodes.js` `settleGroupsOf`).
    for (const group of settleBuckets(ownerRoots)) settleSome(group, heightfield, probes);
  }

  /** `ownerRoots` as `[node, index]` lists, one per settle group
   *  (`settleGroupsOf`): the round's own first. */
  function settleBuckets(ownerRoots) {
    const groupOf = settleGroupsOf(ownerRoots, page.extras);
    const buckets = new Map([['start', []]]);
    ownerRoots.forEach((node, index) => {
      if (!node) return;
      const key = groupOf(node);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push([node, index]);
    });
    return [...buckets.values()];
  }

  function settleSome(group, heightfield, probes = null) {
    const world = new BodyWorld({
      tables: page.damageTables, terrain: bodyTerrain(heightfield, page.extras?.waterLevel) });
    const settling = [];
    const onStatics = { heightfield, probes, tables: page.damageTables,
      waterLevel: page.extras?.waterLevel, write: writeBodyPose };
    group.forEach(([node, index]) => {
      // What a round's spawner stands (`loadRoundSpawnPool`) waits parked on
      // the pad of the gun that throws it, out of the world: no object in
      // retail until a round makes it. Settled with the rest, FHSW's towed
      // gun and repair box shoved the tractor beside them off its pad
      // (El Alamein's UniversalCarrier-6PdrATgun, 3.9 m; FHX-31).
      if (node.userData?.roundSpawned) return;
      // A deck aircraft is held at its spawner's pose, not dropped onto the
      // heightfield under its ship (`holdSpawnedCraft`).
      if (spawnHoldOf(node)) return;
      // A flying boat on the sea is floated, not settled (`floatsOnTheSea`).
      if (floatsOnTheSea(node)) return;
      // A hull that flies itself from its pad (`selfFlyingRoot`: FinnWars'
      // unmanned SB-2, stood 120 m up) is flown, not dropped onto the ground
      // under it (`VehicleRegistry.launchUnmanned`).
      if (selfFlyingRoot(node)) return;
      const spec = node?.userData?.armor ? bodySpecFor(node) : null;
      if (!spec) return;
      const pose = bodyPoseOf(node);
      // On a structure over the sea the parked body cannot see (`standsOverTheSea`).
      if (standsOverTheSea(spec, pose, (x, z) => heightfield.height(x, z), page.extras?.waterLevel)) return;
      // On a static of the level (a launch ramp, a pier, a hangar floor) that
      // the terrain-only settle world does not have: held there, lifted out
      // of it if the level sank it in (`static-settle.js`).
      if (holdOnAStatic(node, spec, pose, onStatics)) return;
      const parked = buildParkedVehicle(spec, { ...pose, asleep: false });
      world.addParked(index, parked, spec);
      settling.push({ node, body: parked.body });
    });
    // One that never came to rest keeps the level's pose (`settleBodies`).
    for (const { node, body } of settleBodies(world, settling)) writeBodyPose(node, body);
  }

  /** The body world's ground: the heightfield, plus the level's drivable
   *  decks once the collider exists (`body-pose.js bodyTerrain`). */
  function groundFor(heightfield, waterLevel) {
    return withShipDecks(bodyTerrain(heightfield, waterLevel, page.collider ?? null, DECK_STEP_UP));
  }

  /**
   * A body terrain that also stands a vertex on a ship's hull top
   * (`shipDeckAt`), asked from `DECK_STEP_UP` above the vertex as a bridge
   * deck is: a deck aircraft its spawner has let go and whose pilot left it
   * on the deck. Only when the caller passes the vertex's height and a
   * ship's footprint is under it; everything else is the terrain as before.
   */
  function withShipDecks(ground) {
    const deckAt = (x, z, y) => {
      if (!Number.isFinite(y) || !deckHosts.length) return null;
      const d = shipDeckAt(x, z, y + DECK_STEP_UP, DECK_STEP_UP + SHIP_DECK_BODY_REACH);
      return d && d.y > ground.height(x, z, y) ? d : null;
    };
    return {
      ...ground,
      height: (x, z, y) => deckAt(x, z, y)?.y ?? ground.height(x, z, y),
      normal: (x, z, out, y) => {
        const d = deckAt(x, z, y);
        if (!d) return ground.normal(x, z, out, y);
        out[0] = d.nx; out[1] = d.ny; out[2] = d.nz;
        return out;
      },
      material: (x, z, y) => deckAt(x, z, y)?.material ?? ground.material(x, z, y),
      // The deck's point speed under a vertex: a parked body on a ship under
      // way meets her as an object, at the relative speed (`body-ground.js`
      // `terrainContact`, `deck-carry.js`). False on the terrain.
      surfaceVelocity: (x, y, z, vy, out) => {
        const d = deckAt(x, z, vy);
        if (!d?.host) return false;
        _deckAt[0] = x; _deckAt[1] = y; _deckAt[2] = z;
        hostPointVelocity(d.host.node, _deckAt, out);
        return true;
      },
    };
  }

  /** How far under a body vertex its ship deck is still found. */
  const SHIP_DECK_BODY_REACH = 1.5;

  /** Does a drivable deck lie under the hull's footprint? The pose's origin and
   *  eight points on a ring of its bounding radius (at most 4 m), each asked
   *  from 2 m above the origin. */
  function overDeck(position, radius) {
    const collider = page.collider;
    if (!collider?.deckSurface || !collider.drivableMask) return false;
    const [x, y, z] = position;
    const r = Math.min(Number.isFinite(radius) ? radius : 3, 4);
    if (collider.deckSurface(x, z, y + 2)) return true;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      if (collider.deckSurface(x + Math.cos(a) * r, z + Math.sin(a) * r, y + 2)) return true;
    }
    return false;
  }

  /**
   * Settle the parked hulls that stand over a drivable deck again, now that the
   * collider knows its decks. `settlePlacedVehicles` runs before the collision
   * index exists (the index bakes each hull where it rests), so it settles on
   * the heightfield alone and sinks a hull placed on a tank pad or a bay apron
   * into it. The drive the hull is given on boarding rides the deck
   * (`surfaceHeight(x, z, axle + DECK_STEP_UP)`), so boarding lifted it: El
   * Alamein's Sherman_1 from 60.85 to 61.49 through a 2 m bounce (Brief F item
   * 2). The engine has one body standing on the pad throughout; here the parked
   * body is settled on the deck the drive will see, and the collider is told the
   * hull moved (`setMovedOwner`), as for any parked body that moves.
   *
   * `owners` are body-scene owners; returns the owners it moved.
   */
  function settleOnDecks(owners) {
    const heightfield = page.collider?.heightfield;
    if (!heightfield || !page.damageTables || !page.collider?.drivableMask) return [];
    // A pad's other-side vehicle stands on the same slab as the one the level
    // baked there (`level-statics.js` `loadPadVariants`), at the same pose.
    // Settled in one world the two push each other off the slab and roll over
    // (Kharkov's Katyusha ended on its side beside its Wespe), so the loaded
    // ones settle in a world of their own, as `settlePlacedVehicles` does.
    // Since 2026-10-28 the groups are the load settle's (`settleGroupsOf`).
    const nodes = owners.map(owner => bodyScene.get(owner)?.node).filter(Boolean);
    const groupOf = settleGroupsOf(nodes, page.extras);
    const keys = new Set(nodes.map(groupOf));
    const moved = [];
    for (const key of keys) {
      moved.push(...settleDeckGroup(owners, heightfield, node => groupOf(node) === key));
    }
    return moved;
  }

  function settleDeckGroup(owners, heightfield, wanted) {
    const world = new BodyWorld({
      tables: page.damageTables, terrain: groundFor(heightfield, page.collider.waterLevel) });
    const settling = [];
    for (const owner of owners) {
      const scene = bodyScene.get(owner);
      if (!scene || scene.sea || !wanted(scene.node) || scene.node.userData?.roundSpawned) continue;
      const pose = bodyPoseOf(scene.node);
      if (!overDeck(pose.position, scene.spec.boundingRadius)) continue;
      // A hull the level put on a structure that is not a floor it drives on
      // (the Natter on its ramp) stays where it was put: the deck settle is for
      // wheels coming to rest on a slab.
      if (levelStaticTop && standsOnAStatic(scene.spec, pose, (x, z) => heightfield.height(x, z),
                                            levelStaticTop)) continue;
      const parked = buildParkedVehicle(scene.spec, { ...pose, asleep: false });
      world.addParked(owner, parked, scene.spec);
      settling.push({ owner, scene, body: parked.body });
    }
    const rested = settleBodies(world, settling);
    for (const { owner, scene, body } of rested) {
      writeBodyPose(scene.node, body);
      publishMovedHull(owner, scene, scene.node, body.pos);
      scene.moved = true;
    }
    return rested.map(s => s.owner);
  }

  /** The hold runs at the end of every world tick, ahead of whatever the
   *  page or the runner hands the world as its `onTick`. Once per World. */
  function hookHoldIntoTick(world) {
    if (!world || world.onTick?.holdsSpawnedCraft) return;
    const next = world.onTick;
    const tick = () => {
      // [held-arm] A turning arm at this tick's own angle before the hold
      // reads it: the world's time, the same on a room's server (`held-arm.js`).
      if (heldCraft.length) poseHeldArms(heldCraft, world.tickTime);
      if (heldCraft.length) holdSpawnedCraft();
      publishTickPoses();
      next?.();
    };
    tick.holdsSpawnedCraft = true;
    world.onTick = tick;
  }

  /** Rebuild the body world for the level `buildCollider` just indexed. */
  function setupVehicleBodies() {
    hookHoldIntoTick(page.world);
    spawnShown.clear();
    // The carried spawn points' carriers, before anything can return early.
    bindCarriers();
    bodyScene.clear();
    hullBodies.bodyWorld = null;
    const heightfield = page.collider?.heightfield;
    if (!hullBodies.collisionMeshes || !page.damageTables || !heightfield) return;
    // The world owns the BodyWorld and its crash-damage accounting; this page
    // half keeps the scene records and feeds each parked hull in.
    // `statics` is what turns a building from a wall into a contact: a driven
    // hull probes its own collision vertices against the level's triangles and
    // the same solver that shoves a parked plane pushes and spins it
    // (`body-statics.js`). Without a `drivableMask` the deck gate inside it has
    // nothing to gate, which is exactly right for a level with no bridge.
    page.world?.setupBodies({ tables: page.damageTables,
                         terrain: groundFor(heightfield, page.collider.waterLevel),
                         statics: page.collider.statics ? page.collider.staticProbe() : null });
    hullBodies.bodyWorld = page.world?.bodyWorld ?? null;
    // What a soldier stood up inside a hull walks out through
    // (`world-players.js` `spawnPlayer`): any placed hull's reach, as a
    // carrier's (`carrierReachOf`).
    if (page.world) page.world.hullAround = hullAround;
    const parkedOwners = [];
    for (const [owner, visual] of page.damageVisuals) {
      // A ship gets a scene record and a collision spec but no PARKED body: her
      // hull is described so that the moment a player takes the helm she can enter
      // the body world as a DRIVEN one and probe the level's piers and islands
      // through `body-statics.js`, which is the machinery W6-C built and left
      // unwired for want of buoyancy. Moored, she stays what `bodySpecFor` says
      // she is — scenery — because the parked path is gravity plus wheel springs
      // and would sink her.
      // A static root is scenery, never driven and never parked (PHY-17).
      if (isStaticRoot(visual.node)) continue;
      const sea = isSeaHull(visual.node);
      const spec = sea ? seaHullSpec(visual.node) : bodySpecFor(visual.node);
      if (!spec) continue;
      visual.node.updateWorldMatrix(true, false);
      bodyScene.set(owner, {
        node: visual.node, spec, sea, moved: false,
        spawnInverse: visual.node.matrixWorld.clone().invert(),
      });
      if (sea) { page.collider.statics?.setSeaOwner?.(owner, true); continue; }
      page.collider.statics?.setBodyOwner?.(owner, true);
      parkedOwners.push(owner);
    }
    // A hull placed on a deck stands on it before it becomes a body.
    settleOnDecks(parkedOwners);
    for (const owner of parkedOwners) {
      const scene = bodyScene.get(owner);
      page.world?.addParkedBody(owner, scene.spec, bodyPoseOf(scene.node));
    }
    syncVehicleSpawnOwnership();
  }

  /**
   * A placed hull is in the world only while its pad has it there
   * (`vehicleSpawnActive`, the pad records of `level-statics.js`): a pad at a
   * neutral flag has spawned nothing, and of a pad's two sides' vehicles only
   * the one it spawned stands (ledger SPAWN-12). The others are hidden, out of
   * the collision index and out of the body world, every kind of hull alike.
   */
  const spawnShown = new Map();
  function syncVehicleSpawnOwnership() {
    for (const [owner, visual] of page.damageVisuals) {
      const scene = bodyScene.get(owner);
      const active = page.vehicleSpawnActive(visual.node);
      if ((spawnShown.get(owner) ?? true) === active) continue;
      spawnShown.set(owner, active);
      page.dropEntryPoints();
      const parked = scene && !scene.sea;
      if (active) {
        page.collider.statics?.enableOwner?.(owner);
        if (parked) {
          page.collider.statics?.setBodyOwner?.(owner, true);
          page.world?.addParkedBody(owner, scene.spec, bodyPoseOf(scene.node));
        }
        // The branch below hides the hull, and inside `spawners` the
        // visibility pass shows it again. A hull someone drove has left that
        // group (`Vehicle`'s constructor), so nothing else would: it stood
        // enterable and unseen (feedback #7). Its respawn re-parks it
        // (`parkVehicle`); a room's hull another player held and left is this.
        const spawners = page.spawnersRoot;
        if (spawners && visual.node.parent !== spawners) visual.node.visible = true;
      } else {
        if (parked) page.world?.removeBody(owner);
        page.collider.statics?.disableOwner?.(owner);
        if (parked) page.collider.statics?.setBodyOwner?.(owner, false);
        visual.node.visible = false;
      }
    }
  }

  /**
   * The collider a driven vehicle sweeps its hull against: everything the real
   * one holds except other simulated bodies, which the contact solver owns. A
   * swept sphere can only stop dead; the solver pushes, spins and damages.
   */
  function bodyAwareCollider() {
    if (!page.collider || !hullBodies.bodyWorld) return page.collider;
    const world = page.collider;
    return Object.create(world, {
      sweepSphere: {
        // The drivable-deck gate is forwarded, not swallowed: this wrapper IS the
        // collider a driven vehicle is handed, so dropping the last two arguments
        // would leave a tank welded to every bridge deck it touched.
        // `skipBodies` stays true whatever the caller says — that is this
        // wrapper's whole job — but the gate is passed straight through.
        value: (ox, oy, oz, dx, dy, dz, maxDist, radius, skipOwner = -1,
                _skipBodies = true, deckStepTop = -Infinity, deckFloorCos = 2,
                passObstacles = false) =>
          world.sweepSphere(ox, oy, oz, dx, dy, dz, maxDist, radius, skipOwner,
                            true, deckStepTop, deckFloorCos, passObstacles),
      },
    });
  }

  /** A crash cost `owner` hit points. Called by the world's BodyWorld callback
   *  BEFORE the damage lands (world.js #onBodyDamage), so the console record
   *  reads the same pre-damage hit points it always did; the world applies the
   *  damage itself right after — this half is the presentation: the record a
   *  `window.__crashLog` check wants and the effect bundle where the impact
   *  was. The destroyed guard is the old skip: a wreck has already died, so the
   *  impact stays silent. */
  function onCrashDamage(owner, result, at, other) {
    const vehicle = page.vehicleDamage.get(owner);
    if (hullBodies.crashLog) {
      hullBodies.crashLog.push({ tick: hullBodies.bodyWorld.ticks, owner, other, damage: result.damage,
        kill: result.kill, cell: result.effectCell, hp: vehicle?.hitPoints ?? null });
      if (hullBodies.crashLog.length > 200) hullBodies.crashLog.shift();
    }
    const effect = result.effectCell
      ? page.damageTables?.effects?.[result.effectCell[0]]?.[result.effectCell[1]] : null;
    if (effect) page.effects.play(effect, { position: [at[0], at[1], at[2]], normal: [0, 1, 0] });
    if (!vehicle) return;
  }

  // `hullCollisionKeel` and `hullCollisionLayers` live in `ship-spec.js`, which
  // the room server sails its ships on too (`server/room-ships.mjs`).

  /**
   * A gun's `fireingForce` shove, onto the hull it is bolted to (ledger FA-1,
   * `gun-recoil.js` for the engine's own lines).
   *
   * `node` is the FireArms node that fired; the hull is whichever placed
   * object owns it, which is `getRootParent` — a turret gun shoves the tank,
   * not the turret. `push` is `{ px, py, pz, ax, ay, az }`.
   *
   * The body is woken first, as `FireArms::Fire` wakes the root's physics node
   * (vtable `+0xd4`) before it posts: without that a parked hull would take
   * the acceleration into an accumulator its asleep branch throws away next
   * tick, and a gun fired by a bot who has just stopped would push nothing.
   * A `DrivenBody` is never asleep and its `wake()` is a no-op.
   *
   * Nothing happens for a gun on no body: a static emplacement, a hull whose
   * pad has not spawned it, or a level with no body world at all.
   */
  function recoilOnHull(node, push) {
    if (!hullBodies.bodyWorld || !node || !push) return false;
    const owner = page.collider?.statics?.ownerOf?.(node) ?? -1;
    if (owner < 0) return false;
    const entry = hullBodies.bodyWorld.get(owner);
    const body = entry?.driven ?? entry?.parked?.body;
    if (!body) return false;
    body.wake();
    _recoilAt[0] = push.px; _recoilAt[1] = push.py; _recoilAt[2] = push.pz;
    _recoilAccel[0] = push.ax; _recoilAccel[1] = push.ay; _recoilAccel[2] = push.az;
    body.addAccelerationAt(_recoilAt, _recoilAccel);
    return true;
  }
  const _recoilAt = [0, 0, 0];
  const _recoilAccel = [0, 0, 0];

  /**
   * The hull's own collision material for the beaching groan: the first hull
   * (`body`, not `spring`) part's layer-0 vertex material — the same vertex
   * set `BodyWorld.#drivenTerrainDamage` bills and `hullCollisionKeel` reads.
   * Falls back to material 0 (the `materialOf` chain resolves it) when the
   * spec has no hull layer, so `effectNameFor` still answers.
   */
  function hullCollisionMaterial(node) {
    const owner = page.collider?.statics?.ownerOf?.(node) ?? -1;
    const scene = bodyScene.get(owner);
    for (const desc of scene?.spec?.parts || []) {
      if (desc.kind !== 'body') continue;
      const vm = desc.shape?.layers?.[0]?.vertexMaterials;
      if (vm?.length) return vm[0];
    }
    return 0;
  }

  /**
   * An aircraft's drive has no springs: it clamps its origin at the ground plus
   * `groundClearance`, the lowest wheel mesh's bottom unloaded (`aircraftSpec`),
   * or the Corsair's 1.2 when no wheel mesh is there to measure (the headless
   * runner). The parked body stands on the same wheels through
   * `PhysicsSpring`'s law, sagged under the airframe's weight. The two
   * disagree, and boarding moved the hull by the difference: El Alamein's B17
   * rose 0.58 m on the page (42.96 to 43.54), and in the runner it fell 1.6 m
   * onto the 1.2 fallback, landed at 4.4 m/s and lost 112 of its 128 hit
   * points (Brief F item 2). The engine has one body on those springs
   * throughout, so a plane at rest when it is taken keeps the height it rests
   * at: its drive's clearance becomes the parked height over the ground, and
   * the page's 0.2 m lift off the wheels is taken back. A plane still moving
   * (shoved, or falling) keeps its spec.
   */
  function standAircraftWhereParked(vehicle, scene, parked) {
    const spec = vehicle?.spec;
    if (!spec || !Number.isFinite(spec.groundClearance) || typeof vehicle.groundHeight !== 'function') return;
    if (!vehicle.state?.position || !parked) return;
    const v = parked.v;
    if (!parked.sleeping && Math.hypot(v[0], v[1], v[2]) > 0.5) return;
    scene.node.updateWorldMatrix(true, false);
    const e = scene.node.matrixWorld.elements;
    const floor = vehicle.groundHeight(e[12], e[14]);
    if (!Number.isFinite(floor)) return;
    const clearance = e[13] - floor;
    // On its wheels, not on its belly or up a hangar wall.
    if (!(clearance > 0.1) || clearance > spec.groundClearance + 3) return;
    vehicle.spec = { ...spec, groundClearance: clearance };
    vehicle.state.position.y = e[13];
  }

  /**
   * An aircraft's drive meets the ground through `groundHeight`, the terrain
   * and the sea: taken on a carrier it would stand on the sea 20 m under the
   * deck, and a Corsair let go by its spawner fell through the Enterprise.
   * Its floor becomes the higher of that and the hull top of a ship under it
   * (`shipDeckAt`, from half a metre above the aircraft's origin down to
   * `SHIP_DECK_REACH`), skipping nothing but other ships' footprints. Before
   * `standAircraftWhereParked`, so a plane taken at rest on a deck keeps the
   * height it rests at (Brief F). Idempotent: the base function is kept.
   */
  function aircraftOnShipDecks(vehicle) {
    if (vehicle.node?.userData?.physics?.vehicleCategory !== 'VCAir') return;
    if (typeof vehicle.groundHeight !== 'function' || !vehicle.state?.position) return;
    if (vehicle.groundLaw) { aircraftLawOnShipDecks(vehicle); return; }
    const base = vehicle.groundHeight.shipDeckBase ?? vehicle.groundHeight;
    const owner = page.collider?.statics?.ownerOf?.(vehicle.node) ?? -1;
    const hull = hullVertices(bodyScene.get(owner)?.spec);
    const floor = (x, z, fromY) => {
      const ground = base(x, z, fromY);
      const deck = shipDeckAt(x, z, vehicle.state.position.y + 0.5, SHIP_DECK_REACH);
      if (!deck || deck.y <= ground) return ground;
      return deck.y + hullLift(vehicle, hull);
    };
    floor.shipDeckBase = base;
    vehicle.groundHeight = floor;
  }

  /**
   * An aircraft on the server's per-tick law (`aircraft-ground-law.js`)
   * stands on a deck by its own wheels, so it takes the deck as the engine
   * gives it to them: object against object, the plane's col0 wheel vertices
   * against the ship's **col0** faces (COL-6: the face side's col0 when the
   * vertex side's root radius is 4 m or more, as every aircraft's is), not the
   * col1 hull the level's statics index carries (9-12 mm higher on the
   * Shokaku's flight deck), with no `hullLift`, and with the deck's own
   * material for the friction and the rolling resistance (AIRGND-5). The
   * floor, the normal and the material are the highest upward col0 face under
   * the probe (`col0DeckAt`). Idempotent.
   */
  function aircraftLawOnShipDecks(vehicle) {
    const base = vehicle.groundHeight.shipDeckBase ?? vehicle.groundHeight;
    const floor = (x, z, fromY) => {
      const ground = base(x, z, fromY);
      const deck = col0DeckAt(x, z, Number.isFinite(fromY) ? fromY : vehicle.state.position.y + 0.5);
      return deck && deck.y > ground ? deck.y : ground;
    };
    floor.shipDeckBase = base;
    vehicle.groundHeight = floor;
    const baseNormal = vehicle.deckNormal?.shipDeckBase ?? vehicle.deckNormal ?? null;
    const normal = (x, z, fromY, out) => {
      const deck = col0DeckAt(x, z, Number.isFinite(fromY) ? fromY : vehicle.state.position.y + 0.5);
      if (deck && deck.y > base(x, z, fromY)) {
        out[0] = deck.nx; out[1] = deck.ny; out[2] = deck.nz;
        return true;
      }
      return baseNormal ? baseNormal(x, z, fromY, out) : false;
    };
    normal.shipDeckBase = baseNormal;
    vehicle.deckNormal = normal;
    // The deck's own point speed under a wheel, for the contact's relative
    // speed (`aircraft-ground-law.js` `collideWheels`, `deck-carry.js`): the
    // ship's `getTangentSpeed` there (`hostPointVelocity`).
    vehicle.deckVelocity = (x, y, z, fromY, out) => {
      const deck = col0DeckAt(x, z, Number.isFinite(fromY) ? fromY : vehicle.state.position.y + 0.5);
      if (!deck || !(deck.y > base(x, z, fromY))) return false;
      _deckAt[0] = x; _deckAt[1] = y; _deckAt[2] = z;
      hostPointVelocity(deck.host.node, _deckAt, out);
      return true;
    };
    const baseFriction = vehicle.surfaceFriction?.shipDeckBase ?? vehicle.surfaceFriction ?? null;
    if (!baseFriction) return;
    const onDeck = (x, z, fromY) => {
      const deck = col0DeckAt(x, z, Number.isFinite(fromY) ? fromY + 0.5 : vehicle.state.position.y + 0.5);
      return deck && deck.y > base(x, z, fromY) ? deck : null;
    };
    const friction = (x, z, fromY) => {
      const deck = onDeck(x, z, fromY);
      return deck ? deckMaterialField(deck.material, 'friction', 1.0) : baseFriction(x, z, fromY);
    };
    friction.resistance = (x, z, fromY) => {
      const deck = onDeck(x, z, fromY);
      if (deck) return deckMaterialField(deck.material, 'resistance', 0.01);
      return baseFriction.resistance ? baseFriction.resistance(x, z, fromY) : undefined;
    };
    friction.shipDeckBase = baseFriction;
    vehicle.surfaceFriction = friction;
  }

  /** One side of a material pair, as `crash-damage.js` `contactMaterialValues`
   *  reads it: a defined material's own field, else the `Material` default
   *  (friction 1.0, resistance 0.01); an undefined id is material 0's. */
  function deckMaterialField(id, field, ctorDefault) {
    const materials = page.damageTables?.materials;
    if (!materials) return field === 'resistance' ? 0.02 : ctorDefault;
    const rec = materials[id] ?? materials[String(id)] ?? materials[0] ?? materials['0'];
    const v = rec?.[field];
    return v == null ? ctorDefault : v;
  }

  /**
   * The highest upward-facing col0 face of a ship's deck under (x, z) below
   * `fromY` (within `SHIP_DECK_REACH`), from the level's collision companion file
   * (`collision-meshes.json`, the glb frame) by the ship's live pose
   * (`hostMatrix`): `{ y, nx, ny, nz, material }` (world), or null. Each
   * host's col0 triangles are cached in its own frame on first use.
   */
  const _col0Deck = { y: -Infinity, nx: 0, ny: 1, nz: 0, material: 0, host: null };
  const _col0Inv = new THREE.Matrix4();
  const _col0P = new THREE.Vector3();
  const _col0D = new THREE.Vector3();
  const _col0N = new THREE.Vector3();
  function col0TrianglesOf(host) {
    if (host.col0Tris !== undefined) return host.col0Tris;
    host.col0Tris = null;
    const meshes = hullBodies.collisionMeshes;
    if (!meshes) return null;
    host.node.updateWorldMatrix(true, true);
    const spec = describeVehicleParts(host.node, meshes);
    const tris = [];
    for (const part of spec?.parts ?? []) {
      if (part.kind === 'spring') continue;
      const layer = part.shape?.layers?.[0];
      if (!layer?.faces?.length) continue;
      const v = layer.vertices, rot = part.rot, o = part.offset;
      const at = (i) => [
        o[0] + v[3 * i] * rot[0][0] + v[3 * i + 1] * rot[1][0] + v[3 * i + 2] * rot[2][0],
        o[1] + v[3 * i] * rot[0][1] + v[3 * i + 1] * rot[1][1] + v[3 * i + 2] * rot[2][1],
        o[2] + v[3 * i] * rot[0][2] + v[3 * i + 1] * rot[1][2] + v[3 * i + 2] * rot[2][2]];
      for (let f = 0; f < layer.faces.length; f += 3) {
        const a = at(layer.faces[f]), b = at(layer.faces[f + 1]), c = at(layer.faces[f + 2]);
        const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
        const len = Math.hypot(n[0], n[1], n[2]);
        if (!(len > 1e-12)) continue;
        tris.push({ a, e1, e2, n: n.map(x => x / len), material: layer.faceMaterials?.[f / 3] ?? 0 });
      }
    }
    host.col0Tris = tris.length ? tris : null;
    return host.col0Tris;
  }
  function col0DeckAt(x, z, fromY, reach = SHIP_DECK_REACH) {
    let best = null;
    for (const host of deckHosts) {
      const e = host.node.matrixWorld.elements;
      const dx = x - e[12], dz = z - e[14];
      const r = host.radius + 40;
      if (dx * dx + dz * dz > r * r) continue;
      const tris = col0TrianglesOf(host);
      if (!tris) continue;
      const m = hostMatrix(host.node);
      _col0Inv.copy(m).invert();
      const p = _col0P.set(x, fromY, z).applyMatrix4(_col0Inv);
      const d = _col0D.set(0, -1, 0).transformDirection(_col0Inv);
      for (const t of tris) {
        // Moller-Trumbore, the ray down from `fromY` in the ship's frame.
        const px = d.y * t.e2[2] - d.z * t.e2[1], py = d.z * t.e2[0] - d.x * t.e2[2], pz = d.x * t.e2[1] - d.y * t.e2[0];
        const det = t.e1[0] * px + t.e1[1] * py + t.e1[2] * pz;
        if (Math.abs(det) < 1e-12) continue;
        const inv = 1 / det;
        const sx = p.x - t.a[0], sy = p.y - t.a[1], sz = p.z - t.a[2];
        const u = (sx * px + sy * py + sz * pz) * inv;
        if (u < 0 || u > 1) continue;
        const qx = sy * t.e1[2] - sz * t.e1[1], qy = sz * t.e1[0] - sx * t.e1[2], qz = sx * t.e1[1] - sy * t.e1[0];
        const w = (d.x * qx + d.y * qy + d.z * qz) * inv;
        if (w < 0 || u + w > 1) continue;
        const dist = (t.e2[0] * qx + t.e2[1] * qy + t.e2[2] * qz) * inv;
        if (dist < 0 || dist > reach) continue;
        const y = fromY - dist;
        if (best && y <= best.y) continue;
        _col0N.set(t.n[0], t.n[1], t.n[2]).transformDirection(m);
        if (_col0N.y < 0) _col0N.negate();
        if (_col0N.y < SHIP_DECK_FLOOR_COS) continue;
        best = _col0Deck;
        best.y = y; best.nx = _col0N.x; best.ny = _col0N.y; best.nz = _col0N.z; best.material = t.material;
        best.host = host;
      }
    }
    return best;
  }

  /** Air kept under the lowest hull vertex of an aircraft on a ship's deck. */
  const HULL_DECK_MARGIN = 0.05;

  /** A hull's col0 vertices (its `body` parts, not the springs), in the body
   *  frame, flat: what `body-statics.js` probes against a static. */
  function hullVertices(spec) {
    const out = [];
    for (const desc of spec?.parts || []) {
      if (desc.kind !== 'body') continue;
      const v = desc.shape?.layers?.[0]?.vertices;
      if (!v) continue;
      const rot = desc.rot, o = desc.offset;
      for (let i = 0; i < v.length; i += 3) {
        out.push(o[0] + v[i] * rot[0][0] + v[i + 1] * rot[1][0] + v[i + 2] * rot[2][0],
                 o[1] + v[i] * rot[0][1] + v[i + 1] * rot[1][1] + v[i + 2] * rot[2][1],
                 o[2] + v[i] * rot[0][2] + v[i + 1] * rot[1][2] + v[i + 2] * rot[2][2]);
      }
    }
    return out;
  }

  /**
   * How far a deck lifts an aircraft above its clearance so no hull vertex is
   * under it at the drive's present attitude. The drive stands on a constant
   * clearance with no gear geometry; ashore a propeller that dips below it
   * digs into terrain nothing probes, but a ship's deck is a static
   * `body-statics.js` meets: the Corsair's tail came up on its take-off roll
   * off the Enterprise, its propeller's lowest col0 vertex (4.4 m ahead of the
   * origin) went through the deck, and the push-out threw it 5 m up every run
   * (INVENTION: the engine's plane keeps its propeller clear on its three
   * spring contacts, which the drive does not model).
   */
  function hullLift(vehicle, hull) {
    if (!hull.length) return 0;
    const q = vehicle.state.orientation;
    const clearance = vehicle.spec?.groundClearance ?? 0;
    const m10 = 2 * (q.x * q.y + q.w * q.z), m11 = 1 - 2 * (q.x * q.x + q.z * q.z), m12 = 2 * (q.y * q.z - q.w * q.x);
    let lowest = 0;
    for (let i = 0; i < hull.length; i += 3) {
      const y = m10 * hull[i] + m11 * hull[i + 1] + m12 * hull[i + 2];
      if (y < lowest) lowest = y;
    }
    return Math.max(0, -lowest + HULL_DECK_MARGIN - clearance);
  }

  /**
   * A land drive (a jeep, a tank, a train's car) on a ship's deck: the deck is
   * its floor, met as an object (COL-6, COL-22: the face side's col0 when the
   * vertex side's root radius is 4 m or more, `0x08259690`; col1 under it), and
   * its wheels' contact speed is theirs less the ship's point speed
   * (`checkObjectVsObject` 0x08259690 takes `getTangentSpeed` of both roots,
   * `deck-carry.js`). Before this a land drive's floor was the terrain, the
   * sea bed and the level's drivable statics only, so one let go on a ship
   * (EoD's LCT, a car on a carrier) fell through her. Hands the drive
   * `shipDeckFloor` (the deck under a probe, or null), `deckVelocity`, and
   * the height, normal and material wrappers its wheels read. Idempotent.
   */
  /** How far under the base floor a ship deck is still the same surface. */
  const SHIP_DECK_SAME = 0.25;
  function landOnShipDecks(vehicle) {
    const category = vehicle.node?.userData?.physics?.vehicleCategory;
    if (category === 'VCAir' || category === 'VCSea') return;
    if (typeof vehicle.groundHeight !== 'function' || !vehicle.state?.position || !deckHosts.length) return;
    const base = vehicle.groundHeight.shipDeckBase ?? vehicle.groundHeight;
    const owner = page.collider?.statics?.ownerOf?.(vehicle.node) ?? -1;
    const radius = bodyScene.get(owner)?.spec?.boundingRadius ?? vehicle.node?.userData?.cullRadius ?? 3;
    // COL-22's LOD pick, `rootRadius < 4.0 ? 1 : 0` (0x08259690).
    const col0 = radius >= 4;
    const deckUnder = (x, z, fromY) => {
      const from = Number.isFinite(fromY) ? fromY : vehicle.state.position.y + 0.5;
      const d = col0 ? col0DeckAt(x, z, from) : shipDeckAt(x, z, from, SHIP_DECK_REACH, owner);
      // The level's drivable-deck ray finds a moored ship's own col1 too while
      // she is still over the cells it baked her in (`WorldCollider.deckHeight`
      // casts the moved owners), so the base can be her deck already: within
      // `SHIP_DECK_SAME` under it she is the floor, and her speed is in it.
      if (!d || !(d.y > base(x, z, fromY) - SHIP_DECK_SAME)) return null;
      return d;
    };
    vehicle.shipDeckFloor = deckUnder;
    const floor = (x, z, fromY) => {
      const d = deckUnder(x, z, fromY), b = base(x, z, fromY);
      return d ? Math.max(d.y, b) : b;
    };
    floor.shipDeckBase = base;
    vehicle.groundHeight = floor;
    const baseNormal = vehicle.deckNormal?.shipDeckBase ?? vehicle.deckNormal ?? null;
    const normal = (x, z, fromY, out) => {
      const d = deckUnder(x, z, fromY);
      if (d) { out[0] = d.nx; out[1] = d.ny; out[2] = d.nz; return true; }
      return baseNormal ? baseNormal(x, z, fromY, out) : false;
    };
    normal.shipDeckBase = baseNormal;
    vehicle.deckNormal = normal;
    const baseFriction = vehicle.surfaceFriction?.shipDeckBase ?? vehicle.surfaceFriction ?? null;
    if (baseFriction) {
      const friction = (x, z, fromY) => {
        const d = deckUnder(x, z, fromY);
        return d ? deckMaterialField(d.material, 'friction', 1.0) : baseFriction(x, z, fromY);
      };
      friction.resistance = (x, z, fromY) => {
        const d = deckUnder(x, z, fromY);
        if (d) return deckMaterialField(d.material, 'resistance', 0.01);
        return baseFriction.resistance ? baseFriction.resistance(x, z, fromY) : undefined;
      };
      friction.shipDeckBase = baseFriction;
      vehicle.surfaceFriction = friction;
      // The drives read the resistance through their own field when they
      // were handed one (`surfaceResistance`); keep it on the same wrapper.
      if (typeof vehicle.surfaceResistance === 'function') {
        const baseRes = vehicle.surfaceResistance.shipDeckBase ?? vehicle.surfaceResistance;
        const res = (x, z, fromY) => (deckUnder(x, z, fromY)
          ? deckMaterialField(deckUnder(x, z, fromY).material, 'resistance', 0.01) : baseRes(x, z, fromY));
        res.shipDeckBase = baseRes;
        vehicle.surfaceResistance = res;
      }
    }
    vehicle.deckVelocity = (x, y, z, fromY, out) => {
      const d = deckUnder(x, z, fromY);
      if (!d?.host) return false;
      _deckAt[0] = x; _deckAt[1] = y; _deckAt[2] = z;
      hostPointVelocity(d.host.node, _deckAt, out);
      return true;
    };
  }

  /** The player has taken a vehicle: its drive model now stands in for the body. */
  function adoptDrivenBody(vehicle) {
    if (vehicle) aircraftOnShipDecks(vehicle);
    if (vehicle) landOnShipDecks(vehicle);
    if (!hullBodies.bodyWorld || !vehicle) return;
    const owner = page.collider?.statics?.ownerOf(vehicle.node) ?? -1;
    const scene = bodyScene.get(owner);
    if (!scene) return;
    if (!scene.sea) {
      standAircraftWhereParked(vehicle, scene, hullBodies.bodyWorld.get(owner)?.parked?.body);
      wheelContactDepths(vehicle, scene.spec, hullBodies.bodyWorld?.tables ?? null);
      // A land hull's depth under the sea on its own col0 (`amphibious.js` `HullWater`).
      vehicle.water?.useCollisionPart?.(scene.spec?.waterPart);
    }
    page.world.adoptDriven(owner, vehicle, scene.spec);
    // An aircraft the settle kept buried (its parked body never came to
    // rest) is stood out of the ground before its drive's first tick, as
    // retail's collision pass would long since have done (AIRGND-12).
    if (vehicle.hullPushOut) hullBodies.bodyWorld.standDrivenOut(owner);
    scene.moved = true;
    // A hull that has just become a body must leave the static index at once, not
    // at the end of the first tick: `setMovedOwner` disables the baked owner and
    // re-asks every query in the hull's own frame, and a 1,400-triangle destroyer
    // that probed its own baked triangles for one tick would shove itself.
    if (scene.sea) {
      // Ground her on the same geometry the crash-damage pass bills.
      if ('sampleKeel' in vehicle) vehicle.sampleKeel = hullCollisionKeel(scene.spec);
      vehicle.useHullUnderside?.(hullCollisionLayers(scene.spec));
      scene.node.updateWorldMatrix(true, false);
      const e = scene.node.matrixWorld.elements;
      publishMovedHull(owner, scene, scene.node, [e[12], e[13], e[14]]);
    }
  }

  /** ... and has left it: it stands on its own springs again, where it was left. */
  function releaseDrivenBody(vehicle) {
    if (!hullBodies.bodyWorld || !vehicle) return;
    // A hull that died in the air keeps its body: the wreck is still flying it
    // (`vehicle-wrecks.js`), and the driver's-leaving path would park it —
    // replacing the flight model with a body world drop, and freezing the node
    // the fall has to keep drawing. The rules below are for a hull somebody
    // got out of, not for one with nobody left to get out.
    if (vehicle.fallingWreck) return;
    const owner = page.collider?.statics?.ownerOf(vehicle.node) ?? -1;
    const scene = bodyScene.get(owner);
    if (!scene || !hullBodies.bodyWorld.get(owner)?.driven) return;
    // A ship left at sea goes back to being scenery where her driver left her:
    // she has no parked body to fall back on, and building one would put a
    // destroyer on wheel springs over the sea bed. `setMovedOwner` still holds the
    // hull's collision at the pose she was abandoned in, so her deck stays
    // walkable wherever that is.
    if (scene.sea) {
      hullBodies.bodyWorld.remove(owner);
      return;
    }
    const wheelState = vehicle.wheels
      ? new Map(vehicle.wheels.map(wheel => [wheel.node, wheel])) : null;
    page.world.releaseDriven(owner, vehicle, scene.spec, bodyPoseOf(vehicle.node), wheelState);
  }

  /**
   * A hull has died: its body stays in the world, parked, until the wreck is
   * cleared (`retireVehicleBody` from `vehicle-wrecks.js` `clearWreck`).
   * `ResponsePhysicsManager::update` 0x0825d0b0..0x0825d5c0 walks every hull's
   * collidable chain with no test of the destroyed flag `SimpleObject+0xed`
   * (HP-15 makes that flag stop input only), so a wreck keeps rolling,
   * settling and being rammed until HP-19's `timeToLiveAfterDeath` removes it.
   * A hull still adopted by a drive nobody integrates (a coasting hull killed
   * on the ground, a falling wreck that has landed) is parked here with the
   * drive's velocity, as the last man out parks one; a parked one is left be.
   */
  function parkWreckBody(owner, drive = null) {
    if (!bodyScene.has(owner) || !hullBodies.bodyWorld) return;
    if (!hullBodies.bodyWorld.get(owner)?.driven || drive?.fallingWreck) return;
    if (drive) releaseDrivenBody(drive);
    // No drive to park it from: the old retirement, so nothing stays driven
    // by a model nobody steps.
    if (hullBodies.bodyWorld.get(owner)?.driven) page.world.retireBody(owner);
  }

  /** A cleared wreck leaves the world, and a respawn is a fresh vehicle on its pad. */
  function retireVehicleBody(owner) {
    if (!bodyScene.has(owner)) return;
    page.world.retireBody(owner);
  }
  function respawnVehicleBody(owner) {
    const scene = bodyScene.get(owner);
    if (!scene || !hullBodies.bodyWorld) return;
    page.world.removeBody(owner);
    scene.moved = false;
    scene.dirty = false;
    page.collider?.clearMovedOwner?.(owner, { enable: false });
    // Back on its pad: the engine replaces the object at the ObjectSpawner, and
    // the static index still holds the hull exactly there.
    const node = scene.node;
    _bodyMatrix.copy(scene.spawnInverse).invert();
    if (node.parent) {
      node.parent.updateWorldMatrix(true, false);
      _bodyParentInv.copy(node.parent.matrixWorld).invert();
      _bodyMatrix.premultiply(_bodyParentInv);
    }
    _bodyMatrix.decompose(node.position, node.quaternion, _bodyScale);
    node.updateMatrix();
    THREE.Object3D.prototype.updateMatrixWorld.call(node, true);
    // A ship respawned on her pad is put back at her draft rather than on a parked
    // body's springs — the same closed form `floatPlacedVehicles` used at load.
    // A landing craft comes back at its ship's spawner, wherever she is now
    // (`spawnObject` 0x083140a0 creates it at the spawner's absolute
    // position), not where the level's bake had the two of them.
    if (scene.sea) {
      // One its ship's spawner holds (`spawned-craft.js`: every vanilla ship
      // spawner's `holdObject 1`) is held again, as a deck aircraft is below:
      // `spawnObject` sets the hold on every spawn, so it rides her until its
      // helm opens the throttle. Floated at its draft instead, a respawned one
      // was left behind once she steamed off (FEEDBACK 83). One no spawner
      // holds floats at its draft where the spawner stands it.
      const held = heldCraft.find(rec => rec.node === node);
      const spawner = craftSpawnerOf(node);
      if (held) {
        setReleased(held, false);
        setNodeWorld(node, holdMatrix(held));
        held.hostAt = _hostMatrix.clone();
        const host = floatHosts.find(h => h.node === node);
        if (host) { host.sinking = null; host.sinkOffsets = null; }
      } else {
        if (spawner) setNodeWorld(node, _holdMatrix.multiplyMatrices(hostMatrix(spawner.host), spawner.local));
        refloatHull(scene.node);
      }
      if (held || spawner) {
        node.updateWorldMatrix(true, false);
        const e = node.matrixWorld.elements;
        publishMovedHull(owner, scene, node, [e[12], e[13], e[14]]);
        scene.moved = true;
      }
      rebaseDeckSpawns();
      return;
    }
    // A deck aircraft comes back off its ship's spawner, wherever she is now,
    // and held again: `spawnObject` 0x083140a0 sets the hold on every spawn.
    const held = heldCraft.find(rec => rec.node === node);
    if (held) {
      setReleased(held, false);
      setNodeWorld(node, holdMatrix(held));
      held.hostAt = _hostMatrix.clone();
      node.updateWorldMatrix(true, false);
      const e = node.matrixWorld.elements;
      publishMovedHull(owner, scene, node, [e[12], e[13], e[14]]);
      scene.moved = true;
      page.world.addParkedBody(owner, scene.spec, bodyPoseOf(node));
      return;
    }
    // Back on its pad is back IN its pad when the pad is a deck.
    settleOnDecks([owner]);
    page.world.addParkedBody(owner, scene.spec, bodyPoseOf(scene.node));
  }

  /**
   * A room's word on where a parked hull stands (`net-room.js`, off the
   * server's snapshot): a hull another player drove and left is where he left
   * it, not back on the pad this page last saw it on. The node and the
   * collider are put there and its parked body stands there again, settling
   * on its own springs from the server's pose. `position` is `{x, y, z}`,
   * `quaternion` `[x, y, z, w]`. Returns whether it moved the hull.
   */
  function placeParkedHull(owner, position, quaternion) {
    const scene = bodyScene.get(owner);
    if (!scene || !hullBodies.bodyWorld || scene.sea) return false;
    if (hullBodies.bodyWorld.get(owner)?.driven) return false;
    _bodyQuat.set(quaternion[0], quaternion[1], quaternion[2], quaternion[3]);
    _bodyMatrix.compose(_bodyPos.set(position.x, position.y, position.z), _bodyQuat,
                        _bodyScale.set(1, 1, 1));
    setNodeWorld(scene.node, _bodyMatrix);
    page.world.removeBody(owner);
    publishMovedHull(owner, scene, scene.node, [position.x, position.y, position.z]);
    scene.moved = true;
    page.world.addParkedBody(owner, scene.spec, bodyPoseOf(scene.node));
    page.forgetEntryPoints();
    return true;
  }

  /**
   * A room's hull the page's player rides and does not drive (`net-room.js`
   * `carryRiddenHull`): the node and the collider go where the server has
   * the hull, every frame. Its parked body is out of the world meanwhile, or
   * its springs would settle it against each placement; `placeParkedHull`
   * stands it again where the ride ends. Returns whether it moved the hull.
   */
  function carryParkedHull(owner, position, quaternion) {
    const scene = bodyScene.get(owner);
    // Never a ship: she has no parked body to take out of the world, and
    // goes where the room has her by `carryShip`.
    if (!scene || !hullBodies.bodyWorld || scene.sea) return false;
    const entry = hullBodies.bodyWorld.get(owner);
    if (entry?.driven) return false;
    if (entry) page.world.removeBody(owner);
    _bodyQuat.set(quaternion[0], quaternion[1], quaternion[2], quaternion[3]);
    _bodyMatrix.compose(_bodyPos.set(position.x, position.y, position.z), _bodyQuat,
                        _bodyScale.set(1, 1, 1));
    setNodeWorld(scene.node, _bodyMatrix);
    publishMovedHull(owner, scene, scene.node, [position.x, position.y, position.z]);
    scene.moved = true;
    return true;
  }

  /**
   * A room's word on where a ship is (`net-room.js` `carryShips`, off the
   * server's snapshot): the room sails every ship (`server/room-ships.mjs`),
   * so on every page but her helmsman's she goes where the room has her, the
   * node and the collider both, and what stands on her deck is carried by
   * the collider's own record of the move (`deck-carry.js`). Not the one
   * this page drives, whose drive and correction place her. `position` is
   * `{x, y, z}`, `quaternion` `[x, y, z, w]`. Returns whether it moved her;
   * the caller then moves her deck points (`rebaseDeckSpawns`).
   */
  function carryShip(owner, position, quaternion) {
    const scene = bodyScene.get(owner);
    if (!scene?.sea || !page.collider?.setMovedOwner) return false;
    if (hullBodies.bodyWorld?.get(owner)?.driven) return false;
    _bodyQuat.set(quaternion[0], quaternion[1], quaternion[2], quaternion[3]);
    _bodyMatrix.compose(_bodyPos.set(position.x, position.y, position.z), _bodyQuat,
                        _bodyScale.set(1, 1, 1));
    setNodeWorld(scene.node, _bodyMatrix);
    publishMovedHull(owner, scene, scene.node, [position.x, position.y, position.z]);
    scene.moved = true;
    return true;
  }

  /** Whether the hull under `owner` is a ship (no parked body, never stood
   *  down for a replica in a room: her deck is where players stand). */
  function ownerIsShip(owner) {
    return !!bodyScene.get(owner)?.sea;
  }

  /** Write a body's pose onto its node and tell the collider where the hull is. */
  function syncBodyNode(owner, scene, body) {
    writeBodyPose(scene.node, body);
    publishMovedHull(owner, scene, scene.node, body.pos);
    // EntryPoint world positions are cached between proximity scans. A released
    // vehicle carries those points with it, so discard the cache as soon as its
    // parked body moves rather than leaving an enter prompt at the exit spot.
    page.forgetEntryPoints();
  }

  /** A body's world pose, written onto a scene node (which may be frozen). */
  function writeBodyPose(node, body) {
    const a = body.axes, p = body.pos;
    _bodyMatrix.set(
      a[0][0], a[1][0], a[2][0], p[0],
      a[0][1], a[1][1], a[2][1], p[1],
      a[0][2], a[1][2], a[2][2], p[2],
      0, 0, 0, 1);
    if (node.parent) {
      _bodyParentInv.copy(node.parent.matrixWorld).invert();
      _bodyFwd.multiplyMatrices(_bodyParentInv, _bodyMatrix);
    } else {
      _bodyFwd.copy(_bodyMatrix);
    }
    _bodyFwd.decompose(node.position, node.quaternion, _bodyScale);
    node.updateMatrix();
    // The node may be frozen (`freeze` swaps `updateMatrixWorld` for a no-op);
    // a body that moves has to go round that, and only that node pays for it.
    THREE.Object3D.prototype.updateMatrixWorld.call(node, true);
  }

  function publishMovedHull(owner, scene, node, p) {
    _bodyFwd.multiplyMatrices(node.matrixWorld, scene.spawnInverse);
    _bodyInv.copy(_bodyFwd).invert();
    page.collider.setMovedOwner(owner, _bodyFwd.elements, _bodyInv.elements,
      p[0], p[1], p[2], scene.spec.boundingRadius, scene.spec.mass);
  }

  /**
   * Where each moving hull stands at the end of this world tick, told to the
   * collider from its physics state: the drive's position and orientation, or
   * the parked body's (the room's `level-instance.mjs` `publishHullPoses` does
   * the same). A soldier's `pushOutOfHulls` reads a hull's speed as its move
   * between two looks, one a tick; published once a FRAME (`stepVehicleBodies`)
   * a frame that ran two or three ticks moved the hull two or three ticks
   * between one look and the next, and from the render pose, which the
   * interpolation draws between ticks: a Bf109 taxiing at 6.1 m/s met a
   * teammate at 12-21 m/s and ran them over (El Alamein, 3 rounds of 3).
   */
  function publishTickPoses() {
    if (!hullBodies.bodyWorld || !page.collider?.setMovedOwner) return;
    for (const [owner, entry] of hullBodies.bodyWorld.entries) {
      const scene = bodyScene.get(owner);
      if (!scene) continue;
      if (entry.driven) { publishTickPose(owner, scene, entry); continue; }
      const body = entry.parked?.body;
      if (!body || body.sleeping || !scene.moved) continue;
      publishTickPose(owner, scene, entry);
    }
  }

  /** One hull's tick pose (`publishTickPoses`) to the collider. */
  function publishTickPose(owner, scene, entry) {
    let p;
    // A craft its spawner still holds stands where the hold put its node.
    if (heldCraft.length && heldCraft.some(rec => rec.node === scene.node && !rec.released)) {
      if (!entry.driven) return;
      const s = entry.driven.vehicle.state.position;
      publishMovedHull(owner, scene, scene.node, [s.x, s.y, s.z]);
      return;
    }
    if (entry.driven) {
      const st = entry.driven.vehicle.state;
      _bodyMatrix.compose(_bodyPos.set(st.position.x, st.position.y, st.position.z),
                          _bodyQuat.copy(st.orientation), _bodyScale.set(1, 1, 1));
      // `applyTransform` writes the state as the node's local pose.
      if (scene.node.parent) _bodyMatrix.premultiply(scene.node.parent.matrixWorld);
      p = [st.position.x, st.position.y, st.position.z];
    } else {
      const a = entry.parked.body.axes;
      p = entry.parked.body.pos;
      _bodyMatrix.set(
        a[0][0], a[1][0], a[2][0], p[0],
        a[0][1], a[1][1], a[2][1], p[1],
        a[0][2], a[1][2], a[2][2], p[2],
        0, 0, 0, 1);
    }
    _bodyFwd.multiplyMatrices(_bodyMatrix, scene.spawnInverse);
    _bodyInv.copy(_bodyFwd).invert();
    page.collider.setMovedOwner(owner, _bodyFwd.elements, _bodyInv.elements,
      p[0], p[1], p[2], scene.spec.boundingRadius, scene.spec.mass);
  }

  /** One body tick of the world, drawn: the world's step() (frame(), above)
   *  already ran the BodyWorld itself — `step.bodyTicks` is the report of it —
   *  and this half only writes the bodies that moved back onto their scene
   *  nodes and tells the collider where a shoved hull now stands. */
  function stepVehicleBodies(step) {
    if (!step.bodyTicks || !hullBodies.bodyWorld) return;
    for (const [owner, entry] of hullBodies.bodyWorld.entries) {
      const scene = bodyScene.get(owner);
      if (!scene) continue;
      if (entry.driven) {
        // The contact solver may have pushed the drive model's state; draw it.
        // Unless the render interpolation owns this node (every occupied hull,
        // local-look.js), in which case the push is already in the pose it
        // captured at the end of the tick, and re-applying the raw state here
        // would put the hull back on the tick the frame has just drawn it off.
        if (!page.drawsHull(entry.driven.vehicle)) {
          entry.driven.vehicle.applyTransform();
        }
        publishTickPose(owner, scene, entry);
        continue;
      }
      const body = entry.parked.body;
      if (body.sleeping && !scene.dirty) continue;
      scene.dirty = !body.sleeping;          // one last sync on the tick it falls asleep
      if (!scene.moved) {
        const e = scene.node.matrixWorld.elements;
        const dx = body.pos[0] - e[12], dy = body.pos[1] - e[13], dz = body.pos[2] - e[14];
        if (dx * dx + dy * dy + dz * dz < 1e-6 && body.sleeping) continue;
        scene.moved = true;
      }
      syncBodyNode(owner, scene, body);
    }
  }

  /**
   * Stand a hull a round's ObjectSpawner placed (`round-spawners.js`) at
   * `matrix`, a world matrix: the spawner's position plus `spawnOffset`,
   * turned as the spawner is (`ObjectSpawner::spawnObject` 0x083140a0), with
   * no ground query (SPAWN-28). A mobile hull is a parked body there and
   * settles on its springs; a static root (`hasMobilePhysics` clear, PHY-17)
   * is scenery wherever it was put, its triangles answered in the frame they
   * were indexed in (`setMovedOwner`). The node waited out of the world where
   * the index baked it (`level-statics.js` `loadRoundSpawnPool`), so that is
   * the frame it is measured against. Returns whether it moved.
   */
  const staticSpawnInverse = new Map();
  const _standPos = new THREE.Vector3();
  const _standQuat = new THREE.Quaternion();
  function standSpawnedObject(node, matrix) {
    const owner = page.collider?.statics?.ownerOf?.(node) ?? -1;
    if (owner < 0) return false;
    const scene = bodyScene.get(owner);
    matrix.decompose(_standPos, _standQuat, _bodyScale);
    if (scene && !scene.sea && placeParkedHull(owner, _standPos, _standQuat.toArray())) return true;
    node.updateWorldMatrix(true, false);
    let inverse = scene?.spawnInverse ?? staticSpawnInverse.get(owner);
    if (!inverse) {
      inverse = node.matrixWorld.clone().invert();
      staticSpawnInverse.set(owner, inverse);
    }
    setNodeWorld(node, matrix);
    _bodyFwd.multiplyMatrices(node.matrixWorld, inverse);
    _bodyInv.copy(_bodyFwd).invert();
    // A fresh moved record, so the index proper drops the owner again even
    // when the visibility pass has just switched it back on where it waited.
    page.collider.clearMovedOwner?.(owner, { enable: false });
    page.collider.setMovedOwner?.(owner, _bodyFwd.elements, _bodyInv.elements,
      _standPos.x, _standPos.y, _standPos.z,
      scene?.spec?.boundingRadius ?? node.userData?.cullRadius ?? 5);
    page.forgetEntryPoints?.();
    return true;
  }

  /**
   * A round's spawner that says `holdObject 1` keeps what it placed at its
   * own pose until the object's engine turns or it is destroyed (AI-121): the
   * deck aircraft's law, so the same `heldCraft` record runs it, its host the
   * round. `local` is the spawner in the round's frame, `offset` its
   * `spawnOffset` in world axes (glb), added every frame of the hold as at
   * the spawn (`holdMatrix`). `releaseSpawned` is the spawner going with its
   * round (`ObjectSpawner::destroy` 0x08313690: `setObjectSpawnerHolding(0)`
   * on the last object).
   */
  function holdSpawned(node, host, local, offset = null) {
    if (heldCraft.some(rec => rec.node === node)) return;
    const hold = { released: false };
    const o = Array.isArray(offset) && offset.some(v => v) ? [...offset] : null;
    heldCraft.push({ node, hold, host, local: local.clone(), offset: o, released: false, hostAt: null,
                     round: true });
  }

  /**
   * A hull the pool grew while the round is played (`level-statics.js`
   * `growRoundNode`), registered by the caller under owner `owner` with its
   * Armor: the body record `setupVehicleBodies` gives every hull at the load,
   * so it parks, settles on its springs and is driven like the others. A
   * static root (PHY-17) and a node with no body spec stay scenery. It is
   * added absent; `syncVehicleSpawnOwnership` takes it out of the body world
   * until a round stands it.
   */
  function adoptSpawnedBody(owner) {
    const visual = page.damageVisuals?.get(owner);
    if (!visual || bodyScene.has(owner) || !hullBodies.collisionMeshes) return false;
    if (isStaticRoot(visual.node)) return false;
    const sea = isSeaHull(visual.node);
    const spec = sea ? seaHullSpec(visual.node) : bodySpecFor(visual.node);
    if (!spec) return false;
    visual.node.updateWorldMatrix(true, false);
    bodyScene.set(owner, {
      node: visual.node, spec, sea, moved: false,
      spawnInverse: visual.node.matrixWorld.clone().invert(),
    });
    if (sea) { page.collider?.statics?.setSeaOwner?.(owner, true); return true; }
    page.collider?.statics?.setBodyOwner?.(owner, true);
    page.world?.addParkedBody(owner, spec, bodyPoseOf(visual.node));
    return true;
  }
  function releaseSpawned(node) {
    const i = heldCraft.findIndex(rec => rec.node === node && rec.round);
    if (i < 0) return;
    setReleased(heldCraft[i], true);
    heldCraft.splice(i, 1);
  }

  Object.assign(hullBodies, {
    _shipNormal,
    adoptSpawnedBody,
    holdSpawned,
    placeParkedHull,
    carryParkedHull,
    carryShip,
    ownerIsShip,
    releaseSpawned,
    standSpawnedObject,
    adoptDrivenBody,
    bodyAwareCollider,
    bodyScene,
    floatHosts,
    floatPlacedVehicles,
    heldCraft,
    hullCollisionMaterial,
    loadCollisionMeshes,
    recoilOnHull,
    onCrashDamage,
    parkWreckBody,
    rebaseDeckSpawns,
    releaseDrivenBody,
    respawnVehicleBody,
    retireVehicleBody,
    seabedFriction,
    settlePlacedVehicles,
    setupVehicleBodies,
    shipDeckAt,
    staticTopAt,
    staticFloorAt,
    bindCarriers,
    followServerCarriers,
    shipFlagInactive,
    stepSinkingHulls,
    stepVehicleBodies,
    syncVehicleSpawnOwnership,
  });
  return hullBodies;
}
