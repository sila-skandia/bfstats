// The world's player records: a human's or a bot's record built around a
// Soldier, and putting either on a flag's spawn. Plain functions of the
// `World` (world.js), which delegates its methods here.

import { Soldier, pickSpawn, spawnYaw } from './soldier.js';
import { flagSide, spawnOffered } from './spawn-flags.js';
import { isInside, isDamagingMaterial } from './combat-area.js';
import { combatMaterial } from './world-fields.js';

/**
 * Is a ground position one the combat area would damage — outside the level's
 * rectangle (the declared one, else the terrain), or on the out-of-bounds
 * terrain material (CA-5)? Null when the level bounds nothing, and then
 * `pickSpawn` filters nothing, as before. Handed to `pickSpawn`, which never
 * offers a spawn point the area would damage, as `BFSpawnPoint::getActive`
 * 0x08163dd0 refuses one (SPAWN-5; FHSWEurope stashuv_area's
 * `russianhq1`, 1240 m outside the material pocket in the mod's own con —
 * every team-2 CoOp life began there and ended at ~16 s).
 */
export function outsideAreaOf(world) {
  const area = world.combatArea;
  if (!area?.active) return null;
  return (x, z) => !isInside(area.bounds, x, z)
    || isDamagingMaterial(combatMaterial(world, x, z), area.materialToGiveDamage);
}

/**
 * A new player: a Soldier built the engine's way and parked on the first
 * spawn the given team/flag owns, plus the per-player input queue. The
 * page passes its own team (`deployTeamId`), or a specific flag it has
 * already chosen in its deploy UI, and the group for a vehicle-borne flag.
 * Returns the player record; the page reads `soldierOf(id)` for the camera.
 */
export function addPlayer(world, playerId, { team = null, flag = null, spawnIndex = 0, group = null } = {}) {
  const soldier = new Soldier({ collider: world.collider, worldSize: world.extras?.worldSize || 0 });
  const player = {
    id: playerId,
    team: team ?? (flagSide(flag) || flag?.team) ?? null,
    soldier,
    armor: null,
    spawnIndex,
    flag: null,
    spawn: null,
    // occupied vehicle state, mounted by the page (setPlayerVehicle)
    occupancy: null,
    vehicle: null,
    kind: null,
    groups: [],
    manned: [],
    gate: { blocked: false, rotationalScale: 1 },
    stick: { roll: 0, pitch: 0 },
    // world position, page-fed for a bare seat (no drivetrain to hold one)
    position: null,
    supply: { team: null, refillAmmo: null },
    supplyResult: { gaveAmmo: false, healed: false },
    // the input word, engine-FIFO semantics (see the header):
    buffer: [],              // sequenced packets, appended, cap 4 drop-oldest
    pending: null,           // the page's un-sequenced freshest state (0-1)
    held: null,              // that state, for the rest of its frame's ticks
    lastSeen: -1,            // highest sequence accepted (receive dedupe)
    last: null,              // the entry the last tick consumed (or idle)
    lookApplied: { yaw: 0, pitch: 0 },
  };
  world.players.set(playerId, player);
  if (flag || team !== null) world.spawnPlayer(playerId, { flag, group });
  return player;
}

/**
 * Add a bot player to the world with a full Soldier, spawned on the given
 * flag's spawn points. Bots go through the same soldier tick as humans —
 * the world steps them, they move, they can cap flags.
 * Returns the player record.
 */
/** The spawn points a generated bot layer keeps bots off (`ai.generated.botSpawnsExcluded`); null for a human. */
function botAvoid(world, player) {
  return player?.bot ? world.extras?.ai?.generated?.botSpawnsExcluded ?? null : null;
}

export function addBotPlayer(world, playerId, { team = null, flag = null, spawnIndex = 0 } = {}) {
  const soldier = new Soldier({ collider: world.collider, worldSize: world.extras?.worldSize || 0 });
  const player = {
    id: playerId,
    bot: true,
    team: team ?? null,
    soldier,
    armor: null,
    spawnIndex,
    flag: null,
    spawn: null,
    occupancy: null,
    vehicle: null,
    kind: null,
    groups: [],
    manned: [],
    gate: { blocked: false, rotationalScale: 1 },
    stick: { roll: 0, pitch: 0 },
    position: null,
    supply: { team: null, refillAmmo: null },
    supplyResult: { gaveAmmo: false, healed: false },
    buffer: [],
    pending: null,
    held: null,
    lastSeen: -1,
    last: null,
    lookApplied: { yaw: 0, pitch: 0 },
  };
  world.players.set(playerId, player);
  // A bot's first life draws from a bot's points (SPAWN-27): never an
  // `OnlyForHuman` one.
  if (flag || team !== null) world.spawnPlayer(playerId, { flag, group: team, ai: true });
  return player;
}

/** Whether `owner`'s hull is over `soldier`'s head, closer than he stands
 *  tall: he is inside it, not on its deck (a ship's open deck, or a hangar
 *  deck under a flight deck several metres up, leaves him room). */
const _inHit = { t: 0, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, dx: 0, dy: 1, dz: 0,
  material: 0, kind: '', owner: -1, triangle: -1 };
const STAND_TALL = 1.8;
function insideHull(collider, soldier, owner) {
  return hullOverHead(collider, soldier) === owner;
}

/** The collision owner whose face is over `soldier`'s head, closer than he
 *  stands tall, or -1. */
function hullOverHead(collider, soldier) {
  const statics = collider?.statics;
  if (!statics?.cast) return -1;
  _inHit.dx = 0; _inHit.dy = 1; _inHit.dz = 0; _inHit.owner = -1;
  const hit = statics.cast(soldier.x, soldier.y + 0.1, soldier.z, 0, 1, 0, STAND_TALL, -1, _inHit);
  return hit ? hit.owner : -1;
}

/**
 * Put the player on the next of a flag's spawn points (the page's deploy
 * screen picks the flag; `advance` walks the list), exactly as the page's
 * `spawnAtFlag` used to: pickSpawn, then the soldier's own spawn at the
 * spawn's yaw. Returns `{ flag, spawn }`, or null when the flag has no
 * spawn left to offer.
 *
 * A capture-only flag (`spawn-flags.js` `captureZone`) is nowhere to spawn:
 * the pick never lands on one, and one handed in is taken as no choice.
 *
 * `point` is one of the flag's spawns, already picked: a room's authority
 * putting its copy of a player on the seat point his page named, which
 * `pickSpawn` could only find again by walking the same carriers
 * (`server/room-control.mjs`).
 */
export function spawnPlayer(world, playerId, {
  flag = null, advance = false, group = null, enter = false, point = null,
  ai = false, seatFor = null, served = false, servedAt = null,
} = {}) {
  const player = world.players.get(playerId);
  if (!player) return null;
  // `served`: a real server has already stood this player (the relay's
  // spawn, `spawning.js` `standServerSpawn`), so the page's own view of the
  // flag does not get a say. Its carriers can read down when they are only
  // not drawn yet: in server-authority mode the level's own carrier copy is
  // cleared for the server's, and a deck spawn on Wake's Shokaku was refused
  // here while the server walked the player about on her deck (2026-10-25).
  // The caller puts the body on the server's position straight after.
  // `servedAt` is that position, for a flag with no point of its own to
  // stand him on first (a resumed life, `spawning.js` `resumeServerLife`).
  if (served && flag && !flag.captureOnly) {
    const at = (point && flag.spawns?.includes(point) ? point : null)
      ?? pickSpawn(flag, player.spawnIndex, { groundAt: world.groundHeight, group: flag.vehicle ? (group ?? player.team) : group, avoid: botAvoid(world, player) })
      ?? flag.spawns?.find(p => p?.position)
      ?? (servedAt ? { position: servedAt, rotation: [0, 0, 0] } : null);
    if (at?.position) {
      player.soldier ??= new Soldier({ collider: world.collider, worldSize: world.extras?.worldSize || 0 });
      player.soldier.collider = world.collider;
      player.soldier.spawn(at.position[0], at.position[1], at.position[2], spawnYaw(at));
      if (flagSide(flag)) player.team = flagSide(flag);
      player.flag = flag;
      player.spawn = at;
      return { flag, spawn: at };
    }
  }
  // A flag whose every carrier is down (`spawn-flags.js` `inactive`) spawns
  // nobody: asked for, the spawn is refused (SPAWNGRP-10); it is never picked.
  // A bot that can be seated (`seatFor`) is refused by what the flag offers
  // it instead: its seat test is not the human's (SPAWN-25).
  if (ai && seatFor ? flag && !spawnOffered(flag, { ai, seatFor }) : flag?.inactive) return null;
  const flags = world.flags.filter(f => !f.captureOnly && !f.inactive && !f.enterOnly);
  if (flag?.captureOnly) flag = null;
  const side = player.team === 1 || player.team === 2;
  // A side whose own flags are all down waits; it does not go to the enemy's.
  if (!flag && side && !flags.some(f => flagSide(f) === player.team)
      && world.flags.some(f => flagSide(f) === player.team && f.inactive)) return null;
  // A side with no flag of its own at the start (Omaha's Allies, whose deck
  // spawns ride a hull the level does not give us) goes to a neutral flag
  // before an enemy one.
  const pick = flag ?? (side
    ? flags.find(f => flagSide(f) === player.team) ?? flags.find(f => !flagSide(f))
    : flags[0]);
  if (!pick && !flags.length) return null;
  const target = pick ?? flags[0];
  // A side never spawns on the other side's flag: retail's server refuses a
  // group of another side (`GameServer::spawnPlayer` 0x0814cb3e). Asked for
  // one (a human's commit the enemy took back while he waited for the wave,
  // a dead bot's last flag, a stuck bot's redeploy), the spawn is refused and
  // the side stays his. The flag's side was his below, and an Allied player
  // stood up a German on Eagle's Nest (features/bugs.md B78).
  if (side && flagSide(target) && flagSide(target) !== player.team) return null;
  if (advance) player.spawnIndex++;
  const spawn = point && target.spawns?.includes(point) ? point : pickSpawn(target, player.spawnIndex, {
    avoid: botAvoid(world, player),
    groundAt: world.groundHeight,
    // A control point's group only when the caller chose one of its rings
    // (`spawning.js`, both groups on its side, SPAWNGRP-10); a bot's `group`
    // here is its team.
    group: target.vehicle ? (group ?? player.team) : (ai ? null : group),
    // The collider, so a point inside a model is walked past rather than
    // stood on (`spawn-safety.js`). Absent on a page with no world
    // geometry, and then the pick is the authored point as before.
    world: world.collider,
    enter, ai, seatFor,
    outsideArea: outsideAreaOf(world),
  });
  if (!spawn) return null;
  player.soldier ??= new Soldier({ collider: world.collider, worldSize: world.extras?.worldSize || 0 });
  player.soldier.collider = world.collider;
  player.soldier.spawn(
    spawn.position[0], spawn.position[1], spawn.position[2], spawnYaw(spawn));
  // A point a hull carries can stand him inside that hull; he walks out of
  // it (`SoldierBody.ignoreHullWithin`). Not off a deck he stands on (a
  // ship's): only when the carrier is over his head. A seat spawn seats him
  // after this.
  const reach = spawn.carrierReach;
  if (reach && insideHull(world.collider, player.soldier, reach.owner)) {
    player.soldier.body.ignoreHullWithin(reach);
  } else if (!reach && world.hullAround) {
    // The same for a hull the point does not carry but stands in: FHSW's
    // `setAIEnterOnSpawn` points sit at a parked plane's own origin
    // (Operation_Kikusui_day2's `axis_ai_spawn1` under `Ja_KI-100_Spawner`'s
    // KI-100), and a bot the seat is not given to stands up inside it. A
    // cast up from inside meets only back faces, so the hull is found by
    // its drawn box (`hull-bodies.js` `hullAround`), half a metre over his
    // feet.
    const s = player.soldier;
    const hull = world.hullAround(s.x, s.y + 0.5, s.z);
    if (hull) s.body.ignoreHullWithin(hull);
  }
  // A player with no side yet takes the flag's (one with a side is stood only
  // on his own, above); a neutral flag never gives one, or a side standing on
  // Omaha's beach would become team 0, which no side-keyed table carries.
  if (flagSide(target)) player.team = flagSide(target);
  player.flag = target;
  player.spawn = spawn;
  return { flag: target, spawn };
}
