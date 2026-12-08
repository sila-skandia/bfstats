// Drives `viewer/world.js` + `viewer/bot.js` + `viewer/nav-grid.js` headless to
// pin the bot AI contract: a bot writes the named action word plus a mouse
// axis pair through `World.setInput`, the world applies the look on its own
// 30 Hz tick, and the bot then turns to face what it senses (Fire) or walks
// its route to the nearest uncaptured flag (MoveTo) — around a sandbag wall
// the navigation map can see, throttling only inside the engine's 31.5 deg
// steering cone.
//
// Run by `tests/test_bot_ai.py`, which stages the module set the way
// `test_world.py` does. Output is one JSON object on stdout.

import { inFrustum, sCurveExact, informationSecurity, SideKnowledge, BotSenses, playerPosition } from './bot-sense.js';
import { World, WORLD_TICK_DT } from './world.mjs';
import { BotController } from './bot.js';
import { buildNavMap, gridAt, traceClear, CELL_OBJECT } from './nav-grid.js';
import { Armor } from './armor.js';
import { tankControl, unitUrgency, changeUrgency, orderSplit, teleportChangeUrgency, actionStatusDecision, searchBox, checkLine, boxExit, TANK, TELEPORT, CHANGE } from './bot-vehicle.js';
import { readFileSync } from 'fs';
import { groupBallistics, aimerDrag } from './bot-pilot.js';
import { towardsPoint, boatControl, boatSpeedControl, boatResetControls, BOAT, rotate, attackRunStep, breakPoint, roundMiss, planeFireMode, aimAtDirection, towardsDirectionEngine, stickShape, PLANE_FIRE,
         planeAimFor, precisionGate, nearestMiss, runwayClear, collisionPredicted, airAvoidUrgency, airAvoidPoint } from './bot-vehicle-air.js';
import { fireStrength, unitTable, EnemyStrengthTables, engineHeatInfluence, STRENGTH } from './bot-strength.js';
import { scoreVehicleTargets, scoreTargets, SOLDIER_BATTLE_STRENGTH, weaponHeatHolds } from './bot-fire.js';
import { freeRun, freeBox, freeLevel, CELL_LAND, CELL_FREE } from './nav-grid.js';
// Brief F: the mounted gunner's aim.
import * as THREE from 'three';
import { TurretRig } from './turret-rig.js';
import * as aiming from './bot-aim.js';
import { approachAimValid, backOffGoal, backOffPoint, ARTILLERY_DRIVER } from './bot-plans.js';
import { fireMode, isArtilleryDriver } from './bot-perception.js';
import { tankTurnTowards } from './bot-vehicle.js';
import { curveOf, urgencyMoveTo } from './bot-decision.js';
import { fixedAimable, gunsRule, planChange, execEnterVehicle, behindUnit, urgencyChangeTeleport, bailAllowedAt, changeArrive, urgencyChange } from './bot-mount.js';
import { updateObjectiveReadout } from './bot-decision.js';
import { urgencyTakeCover } from './bot-decision.js';
import { TakeCoverState } from './bot-behaviours.js';
import { footingAt } from './bot-pose.js';

// The level sits in the map's own frame: x in [0, worldSize], z in
// [-worldSize, 0] (the exporter negates z). Home at (100, -100), the enemy
// flag 120 m further along -z.
const WORLD = 256;
const HOME = [100, 0, -100];
const ENEMY = [100, 0, -220];

const collider = {
  waterLevel: null,
  surfaceHeight() { return 0; },
  heightfield: null,
};
const FLAT = collider;

const EXTRAS = {
  worldSize: WORLD,
  controlPoints: [
    { name: 'Home', spawnGroupId: 1, team: 2, position: HOME },
    { name: 'Enemy', spawnGroupId: 2, team: 1, position: ENEMY },
  ],
  soldierSpawns: [
    { name: 'H1', group: 1, team: 2, position: HOME, rotation: [0, 0, 0] },
    { name: 'E1', group: 2, team: 1, position: ENEMY, rotation: [0, 0, 0] },
  ],
  tickets: { 1: 100, 2: 100 },
};

function wrap(a) {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function makeWorld(c = collider) {
  return new World({ collider: c, extras: EXTRAS });
}

/** Fire: an enemy human stands off-axis but inside the frustum; the bot turns
 *  to it. The human is on the OTHER side — a bot never fires on its own team,
 *  local player included. */
function aimScenario() {
  const world = makeWorld();
  world.addBotPlayer('bot_0', { team: 2, flag: world.flags[0] });
  // A spawn authored at rotation 0 faces -z (`spawnYaw` is `PI - degrees`).
  // A human target at +x, -z: 14 degrees off the bot's facing.
  const local = world.addPlayer('local', { team: 1, flag: world.flags[1] });
  local.soldier.spawn(HOME[0] + 5, 0, HOME[2] - 20, 0);

  const bot = new BotController({ playerId: 'bot_0', world, botSkill: 0.75 });
  bot.navGrid = null;

  const want = Math.atan2(5, -20);
  const yaws = [];
  let lookYaw = 0;
  let sawTarget = false;
  for (let i = 0; i < 40; i++) {
    bot.tick(WORLD_TICK_DT, i * WORLD_TICK_DT);
    world.step(WORLD_TICK_DT);
    const s = world.player('bot_0').soldier;
    yaws.push(s.yaw);
    lookYaw += world.report?.players?.bot_0?.look?.yaw ?? 0;
    if (bot.firingTarget === 'local') sawTarget = true;
  }
  const s = world.player('bot_0').soldier;
  return {
    sawTarget,
    want,
    initialError: Math.abs(wrap(want - Math.PI)),
    finalError: Math.abs(wrap(want - s.yaw)),
    finalYaw: s.yaw,
    lookYaw,
    turned: Math.abs(wrap(s.yaw - Math.PI)) > 1e-3,
    yaws,
  };
}

/** MoveTo: no target in view, no map; the bot walks straight at the nearest
 *  enemy flag. */
function moveToScenario() {
  const world = makeWorld();
  world.addBotPlayer('bot_0', { team: 2, flag: world.flags[0] });
  const bot = new BotController({ playerId: 'bot_0', world, botSkill: 0.75 });
  bot.navGrid = null;

  const start = [...bot.getPosition()];
  const forwards = [];
  let behaviour = null;
  for (let i = 0; i < 90; i++) {
    bot.tick(WORLD_TICK_DT, i * WORLD_TICK_DT);
    world.step(WORLD_TICK_DT);
    forwards.push(bot.moveForward);
    behaviour = bot.currentBehaviour;
  }
  const end = world.player('bot_0').soldier;
  return {
    behaviour,
    startZ: start[2],
    endZ: end.z,
    travelled: start[2] - end.z,          // the enemy flag is at -z
    movedForward: forwards.filter(f => f > 0).length,
  };
}

/** The fallback at a flag 30 m off whose capture radius is `radius` (null:
 *  the template's default): where the bot stops, against the ring the capture
 *  law measures. INVENTION under test: bot-decision.js `fallbackRadius`. */
function captureRingScenario(radius, lift = 0, collider = FLAT) {
  const flagAt = [HOME[0], lift, HOME[2] - 30];
  const world = new World({ collider, extras: { ...EXTRAS, controlPoints: [
    EXTRAS.controlPoints[0], { name: 'Enemy', spawnGroupId: 2, team: 1, position: flagAt, ...(radius ? { radius } : {}) },
  ] } });
  world.addBotPlayer('bot_0', { team: 2, flag: world.flags[0] });
  const bot = new BotController({ playerId: 'bot_0', world, botSkill: 0.75 });
  bot.navGrid = null;
  for (let i = 0; i < 600; i++) {
    bot.tick(WORLD_TICK_DT, i * WORLD_TICK_DT);
    world.step(WORLD_TICK_DT);
  }
  const s = world.player('bot_0').soldier;
  const wp = bot._fallbackWaypoint();
  return { stopped: Math.hypot(s.x - flagAt[0], s.z - flagAt[2]), arrive: +wp.radius.toFixed(3), arrived: wp.arrived,
           goalReached: bot.goalReached,
           // The capture law's measure: 3D, from the feet to the pole.
           stopped3d: Math.hypot(s.x - flagAt[0], s.y - flagAt[1], s.z - flagAt[2]), feet: s.y };
}

/** A street 0.37 m under the water plane, as on the community map
 *  shigaisen_C: the terrain is where a soldier stands (bot-pose.js
 *  `footingAt`), and the flag's pole is on a floor over it. */
const STREET = {
  waterLevel: 0.37,
  surfaceHeight() { return 0.37; },
  heightfield: { height() { return 0; }, normal(x, z, out) { out[0] = 0; out[1] = 1; out[2] = 0; return out; }, material() { return 0; } },
};

/** An axis-aligned box as twelve triangles, for the nav map's statics. */
function box(x0, x1, y0, y1, z0, z1) {
  const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
             [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const q = [[0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 3, 7, 4]];
  const out = [];
  for (const [a, b, c, d] of q) out.push(...v[a], ...v[b], ...v[c], ...v[a], ...v[c], ...v[d]);
  return out;
}

/** A sandbag line 1 m tall across the bot's way (z = -110, x in [80, 120]),
 *  and a 0.3 m kerb the map must ignore (below the 0.4 m clip). The wall is
 *  also solid to the world through `statics.cast`, so the body cannot pass
 *  through it. */
function wallCollider() {
  const tris = new Float32Array([
    ...box(80, 120, 0, 1.0, -110.3, -109.7),
    ...box(90, 92, 0, 0.3, -104, -103),
  ]);
  const owners = new Int32Array(tris.length / 9);
  owners.fill(1, 12);
  return {
    waterLevel: null,
    surfaceHeight() { return 0; },
    heightfield: null,
    statics: {
      tris, count: tris.length / 9, drivable: null, owners,
      cast(ox, oy, oz, dx, dy, dz, maxDist, owner, rec) {
        if (!(dz < -1e-6)) return null;
        const t = (-109.7 - oz) / dz;
        if (t < 0 || t > maxDist) return null;
        const hitX = ox + dx * t;
        if (hitX < 80 || hitX > 120) return null;
        if (oy > 1.0) return null;
        rec.t = t; rec.x = hitX; rec.y = oy; rec.z = -109.7;
        rec.nx = 0; rec.ny = 0; rec.nz = 1;
        rec.material = 1; rec.kind = 'static'; rec.owner = -1;
        return rec;
      },
    },
  };
}

/** Avoid: the map sees the wall; the route goes around its end and the bot
 *  crosses the wall's line outside its span. */
function avoidScenario() {
  const c = wallCollider();
  const nav = buildNavMap(c, WORLD, { seeds: [[HOME[0], HOME[2]]] });
  const world = new World({ collider: c, extras: EXTRAS });
  world.addBotPlayer('bot_0', { team: 2, flag: world.flags[0] });
  const bot = new BotController({ playerId: 'bot_0', world, botSkill: 0.75 });
  bot.navGrid = nav;

  let crossX = null;
  let minDistToGoal = Infinity;
  let routePoints = 0;
  let maxStalled = 0;
  let prevZ = HOME[2];
  for (let i = 0; i < 900; i++) {
    bot.tick(WORLD_TICK_DT, i * WORLD_TICK_DT);
    world.step(WORLD_TICK_DT);
    const s = world.player('bot_0').soldier;
    if (prevZ > -110 && s.z <= -110 && crossX === null) crossX = s.x;
    prevZ = s.z;
    minDistToGoal = Math.min(minDistToGoal, Math.hypot(s.x - ENEMY[0], s.z - ENEMY[2]));
    routePoints = Math.max(routePoints, bot.route?.points?.length ?? 0);
    maxStalled = Math.max(maxStalled, bot._stalledTicks);
  }
  return {
    wallCell: gridAt(nav, 100, -110),
    kerbCell: gridAt(nav, 91, -103.5),
    wallBlocked: gridAt(nav, 100, -110) === CELL_OBJECT,
    traceThroughWall: traceClear(nav, 100, -100, 100, -120),
    routePoints,
    crossX,
    crossedOutsideWall: crossX !== null && (crossX < 80 || crossX > 120),
    minDistToGoal,
    maxStalled,
  };
}

/** Wedged: the body is held (a plate through its middle, `soldier-resolve.js`
 *  unable to strip the velocity the grounded tick re-sets to the command every
 *  time) and the soldier reports a full run while covering no ground. The
 *  stall counter must read the ground covered, or it never counts. */
function wedgedScenario() {
  const c = wallCollider();
  const nav = buildNavMap(c, WORLD, { seeds: [[HOME[0], HOME[2]]] });
  const world = new World({ collider: c, extras: EXTRAS });
  world.addBotPlayer('bot_0', { team: 2, flag: world.flags[0] });
  const bot = new BotController({ playerId: 'bot_0', world, botSkill: 0.75 });
  bot.navGrid = nav;
  let maxStalled = 0;
  let speedWhileHeld = 0;
  for (let i = 0; i < 400; i++) {
    const soldier = world.player('bot_0').soldier;
    if (i === 60) {
      // From here the frame's ground covered reads zero whatever the body does.
      Object.defineProperty(soldier, 'travelSpeed', { get: () => 0, set: () => {}, configurable: true });
    }
    bot.tick(WORLD_TICK_DT, i * WORLD_TICK_DT);
    world.step(WORLD_TICK_DT);
    if (i > 60) speedWhileHeld = Math.max(speedWhileHeld, soldier.speed);
    maxStalled = Math.max(maxStalled, bot._stalledTicks);
  }
  return { maxStalled, speedWhileHeld };
}

/** The steering cone: a point behind the bot gets a turn and no throttle; a
 *  point ahead gets full throttle (`infanteryControlTowardsDirection`). */
function steerScenario() {
  const world = makeWorld();
  world.addBotPlayer('bot_0', { team: 2, flag: world.flags[0] });
  const bot = new BotController({ playerId: 'bot_0', world, botSkill: 0.75 });
  const s = world.player('bot_0').soldier;
  s.spawn(s.x, s.y, s.z, 0);
  bot.tick(WORLD_TICK_DT, 0);          // sync the live pose
  bot._resetInput();
  bot._steerToward(s.x, s.z - 10);     // behind: facing +z
  const behind = { forward: bot.moveForward, lookX: bot.lookX };
  bot._resetInput();
  bot._steerToward(s.x + 1, s.z + 10); // 5.7 deg off the facing
  const ahead = { forward: bot.moveForward, lookX: bot.lookX };
  bot._resetInput();
  bot._steerToward(s.x + 10, s.z + 10); // 45 deg off: outside the cone
  const side = { forward: bot.moveForward, lookX: bot.lookX };
  return { behind, ahead, side };
}

/**
 * Friendly fire: the human stands exactly where `aimScenario` puts him, but on
 * the bot's own side. The bot must never sense or fire on him.
 */
function friendlyScenario() {
  const world = makeWorld();
  world.addBotPlayer('bot_0', { team: 2, flag: world.flags[0] });
  const local = world.addPlayer('local', { team: 2, flag: world.flags[0] });
  local.soldier.spawn(HOME[0] + 5, 0, HOME[2] - 20, 0);

  const bot = new BotController({ playerId: 'bot_0', world, botSkill: 0.75 });
  bot.navGrid = null;

  let sawTarget = false;
  let fired = false;
  for (let i = 0; i < 40; i++) {
    bot.tick(WORLD_TICK_DT, i * WORLD_TICK_DT);
    world.step(WORLD_TICK_DT);
    if (bot.firingTarget === 'local') sawTarget = true;
    if (bot.isFiring) fired = true;
  }
  const sensed = bot.sense(2).targetId;
  return { sawTarget, fired, sensed };
}

/** The bare input contract: a bot's written look reaches the soldier. */
function lookScenario() {
  const world = makeWorld();
  world.addBotPlayer('bot_0', { team: 2, flag: world.flags[0] });
  const bot = new BotController({ playerId: 'bot_0', world, botSkill: 0.75 });
  const bs = world.player('bot_0').soldier;
  bs.spawn(bs.x, bs.y, bs.z, 0);
  bot._aimLook(Math.PI / 2, 0);
  const look = { x: bot.lookX, y: bot.lookY };
  bot._writeInput();
  world.step(WORLD_TICK_DT);
  const yaw = world.player('bot_0').soldier.yaw;
  return { lookX: look.x, lookY: look.y, yawAfter: yaw, turned: Math.abs(yaw) > 1e-3 };
}

/** Special: a medic with a MedPack and a wounded friend 12 m away. The
 *  behaviour wins the contest (Fire has nothing, MoveTo has no map and no
 *  strategic order so its fallback walks at the enemy flag), the bot walks
 *  to `R + 0.9 * 2.5` and holds the trigger on the friend within 5 deg. */
function medicScenario() {
  const world = makeWorld();
  world.addBotPlayer('bot_0', { team: 2, flag: world.flags[0] });
  world.addBotPlayer('mate', { team: 2, flag: world.flags[0] });
  const mate = world.player('mate').soldier;
  mate.spawn(HOME[0], 0, HOME[2] - 12, 0);
  const mateArmor = new Armor(30);
  mateArmor.applyDamage(20);
  world.setPlayerArmor('mate', mateArmor);
  world.setPlayerArmor('bot_0', new Armor(30));
  const weapons = [
    { name: 'Colt', burst: 0, minRange: 0, maxRange: 60, strength: { Infantry: 2 }, ammo: -1 },
    { name: 'MedPack', burst: 0, minRange: 0, maxRange: 2.5, strength: { Infantry: 2 }, ammo: -1, healing: true },
  ];
  const bot = new BotController({ playerId: 'bot_0', world, botSkill: 0.75, weapons });
  bot.navGrid = null;
  let chosen = false, fired = false, weapon = null, minDist = Infinity, firingDist = null;
  let urgency = 0;
  for (let i = 0; i < 240; i++) {
    bot.tick(WORLD_TICK_DT, i * WORLD_TICK_DT);
    world.step(WORLD_TICK_DT);
    const s = world.player('bot_0').soldier;
    const d = Math.hypot(s.x - mate.x, s.z - mate.z);
    minDist = Math.min(minDist, d);
    urgency = Math.max(urgency, bot.urgency.Special ?? 0);
    if (bot.currentBehaviour === 'Special') chosen = true;
    if (bot.isFiring) { fired = true; weapon = bot.weaponAi?.name ?? null; firingDist = firingDist ?? d; }
  }
  return { chosen, fired, weapon, minDist, firingDist, urgency, arrive: bot._medicResult?.arrive ?? null };
}

/** The tank law (`TankControl::controlTowardsDirection` 0x0862c670): a
 *  target dead ahead wants speed up to `maxSpeed`; one 20 deg to the +yaw
 *  side steers negative (the viewer's `c_PIYaw` sense); a turn in place
 *  (drive 0) holds full lock with the throttle on only at or under 2 m/s; a
 *  reverse drives the throttle negative, its angle negated while the hull
 *  still rolls forward; a rolling hull wants less speed. */
function tankLawScenario() {
  const ahead = tankControl({ forward: [0, 1], velocity: [0, 0], toTarget: [0, 50], maxSpeed: 16 });
  const fast = tankControl({ forward: [0, 1], velocity: [0, 16], toTarget: [0, 50], maxSpeed: 16 });
  const right = tankControl({ forward: [0, 1], velocity: [0, 5], toTarget: [Math.sin(0.35) * 50, Math.cos(0.35) * 50], maxSpeed: 16 });
  const behind = tankControl({ forward: [0, 1], velocity: [0, 0], toTarget: [0.01, -50], maxSpeed: 16 });
  const behindFast = tankControl({ forward: [0, 1], velocity: [0, 5], toTarget: [0.01, -50], maxSpeed: 16 });
  const reverse = tankControl({ forward: [0, 1], velocity: [0, -1], toTarget: [0, -50], maxSpeed: 16,
                                decision: { drive: -1, angle: 0.2, sign: -1 } });
  const reverseRolling = tankControl({ forward: [0, 1], velocity: [0, 1], toTarget: [0, -50], maxSpeed: 16,
                                       decision: { drive: -1, angle: 0.2, sign: 1 } });
  const rolling = tankControl({ forward: [0, 1], velocity: [0, 3], toTarget: [0, 50], maxSpeed: 16, rollRate: 1 });
  const steady = tankControl({ forward: [0, 1], velocity: [0, 3], toTarget: [0, 50], maxSpeed: 16 });
  return { ahead, fast, right, behind, behindFast, reverse, reverseRolling, rolling, steady };
}

/** The Change scoring: a Sherman near a rifleman outranks staying on foot;
 *  a jeep 95 m away barely does; a unit manned by the enemy is filtered
 *  before scoring (the caller's business) so only the numbers are pinned. */
function changeScenario() {
  const split = orderSplit(0, 0);
  const foot = unitUrgency({ health: 1, strengths: { Infantry: 4 }, presence: { Infantry: 1 }, maxSpeed: TANK.soldierMaxSpeed, value: 1, orderSplit: split });
  const sherman = unitUrgency({ health: 1, strengths: { Infantry: 10, LightArmour: 7, HeavyArmour: 2 }, presence: { Infantry: 1 }, maxSpeed: 16, value: 3, orderSplit: split });
  const willy = unitUrgency({ health: 1, strengths: {}, presence: { Infantry: 1 }, maxSpeed: 25, value: 1, orderSplit: split });
  const near = changeUrgency({ staying: foot, candidates: [{ id: 's', u: sherman, dist: 10 }], mod: 1.9 });
  const far = changeUrgency({ staying: foot, candidates: [{ id: 'w', u: willy, dist: 95 }], mod: 1.9 });
  const none = changeUrgency({ staying: foot, candidates: [], mod: 1.9 });
  return { foot, sherman, willy, near: near.urgency, nearId: near.best?.id ?? null, far: far.urgency, none: none.urgency, split };
}

/** The plane law (`towardsPoint` 0x08629730 -> `towardsDirection`): level
 *  flight toward a point ahead and above wants nose up (a negative stick),
 *  a point to the right rolls and yaws right, a plane on the ground before
 *  its airborne flag makes no turn and, slow, holds its nose down (the
 *  airspeed's climb limit); the boat's helm turns full rudder past 30 deg. */
function airScenario() {
  const level = { x: 0, y: 0, z: 0, w: 1 };            // nose along -z
  const common = { orientation: level, position: [0, 200, 0], velocity: [0, 0, -60], clearance: 120,
                   altitudeAlong: () => 200, altitude: 200, airborne: true, maxSpeed: 60, radius: 10 };
  const ahead = towardsPoint({ ...common, target: [0, 260, -1000] });
  const right = towardsPoint({ ...common, target: [500, 200, -500] });
  const ground = towardsPoint({ ...common, position: [0, 1, 0], velocity: [0, 0, -5], target: [300, 200, -1000],
                                altitudeAlong: () => 1, altitude: 1, airborne: false });
  const boatTurn = boatControl({ forward: [0, 1], velocity: [0, 3], toTarget: [100, 20], radius: 10 });
  const boatAhead = boatControl({ forward: [0, 1], velocity: [0, 3], toTarget: [0, 200], radius: 10 });
  const fwd = rotate(level, [0, 0, -1]);
  return { ahead, right, ground, boatTurn, boatAhead, fwd };
}

/** A side's information security (ledger AI-75): `SCurve::calculate` on its
 *  table; `1 - SCurve(age / D)` for a known enemy; hearing's `setTime(now,
 *  0.5)`; the enemy tables weigh each unit by it, leave out one never seen
 *  and forget one no longer alive; a bot's spot, re-sight and hearing write
 *  its side's store, and a spot refreshes the spotted unit's crewmates. */
function securityScenario() {
  const curve = [0, 0.005, 0.255, 0.5, 0.999, 1, 1.5, -0.1].map(sCurveExact);
  const soldier = [0, 3.75, 7.5, 11.25, 15, 20].map(t => informationSecurity(t));
  const k = new SideKnowledge();
  k.heard('h', 10);                                  // first contact: made now, security 1
  const heardFresh = k.security('h', 10);
  k.heard('h', 12);                                  // 0.99 >= 0.5: unchanged
  const heardKept = k.t0.get('h');
  k.heard('h', 30);                                  // 0 < 0.5: t0 = 30 - 1 / (0.5 x 15)
  const heardBack = { t0: k.t0.get('h'), s: k.security('h', 30) };

  const tables = new EnemyStrengthTables();
  const units = [
    { id: 'a', table: { Infantry: 10 }, type: 'Infantry' },
    { id: 'b', table: { Infantry: 10 }, type: 'Infantry' },
    { id: 'p', table: { Air: 6 }, type: 'Air', template: 'Spitfire' },
  ];
  tables.knowledge.spotted('a', 0);
  tables.knowledge.spotted('p', 0);
  const series = [];
  for (let t = 0; t <= 16; t += 2) {
    tables.update(units, t);
    series.push({ t, inf: tables.strengths.Infantry, air: tables.strengths.Air, infType: tables.types.Infantry,
                  a: tables.lastSecurity.get('a'), b: tables.lastSecurity.get('b') ?? 'absent', p: tables.lastSecurity.get('p') });
  }
  tables.update(units.slice(1), 18);                 // 'a' died
  const forgot = !tables.knowledge.t0.has('a');
  const legacy = new EnemyStrengthTables();
  legacy.update([{ table: { Infantry: 10 }, type: 'Infantry' }]);   // no ids, no clock: weight 1

  const players = new Map([
    ['me', { team: 1, soldier: { x: 0, y: 0, z: 0 } }],
    ['e1', { team: 2, soldier: { x: 0, y: 0, z: 50 }, hull: 7 }],
    ['e2', { team: 2, soldier: { x: 0, y: 0, z: -50 }, hull: 7 }],   // behind: seen only as crew
    ['e3', { team: 2, soldier: { x: 40, y: 0, z: -40 } }],
    ['e4', { team: 2, soldier: { x: 12, y: 0, z: 40 } }],             // in the frustum, behind a wall
  ]);
  // Every ray toward +x (e4) ends on a wall; the rest are clear.
  const collider = { cast: (ox, oy, oz, dx) => (dx > 0.05 ? { t: 5, owner: 99 } : null) };
  const world = { players, collider, armorOf: () => null };
  const senses = new BotSenses({ viewDistance: 600, random: () => 0.5 });
  senses.knowledge = new SideKnowledge();
  senses.unitOwnerOf = p => p?.hull ?? -1;
  const me = { id: 'me', team: 1 };
  senses.sense(5, world, me, [0, 1.6, 0], 0);
  const afterSpot = Object.fromEntries(senses.knowledge.t0);
  const e4InMemory = senses.memory.has('e4');
  senses.updateMemory(9, world, me, [0, 1.6, 0], 0);
  const afterResight = Object.fromEntries(senses.knowledge.t0);
  senses.hear(9, 'e3', 2, [40, 0, -40], [0, 0, 0], 1, { weaponRadius: 100, firedAt: 9 });
  const afterHear = Object.fromEntries(senses.knowledge.t0);
  // TakeCover weighs a heard enemy by its side's security of it (`getSecurity()`
  // at 0x085806e5): an enemy heard at 9 s, 40 m off, as the bot asks at 9,
  // 16.5 and 24 s, and with no knowledge store.
  const cover = (now, withStore = true) => {
    const k = new SideKnowledge();
    k.heard('e3', 9);
    let passed = null;
    const state = new TakeCoverState();
    const evaluate = state.evaluate.bind(state);
    const bot = {
      position: [0, 0, 0], changedTarget: {},
      senses: { heard: new Map([['e3', { id: 'e3', pos: [40, 0, 0], time: 9 }]]), incoming: [], spottedEnemies: () => [],
                securityOf: (id, t) => (withStore ? k.security(id, t) : 1) },
      cover: { evaluate: ctx => { passed = ctx.heard[0].security; return evaluate(ctx); } },
      _nav: () => null, _coverCandidates: () => [], _lineClear: () => true,
    };
    const urgency = urgencyTakeCover(bot, 1, now);
    return { security: passed, urgency };
  };
  const heardCover = { fresh: cover(9), half: cover(16.5), gone: cover(24), noStore: cover(24, false) };
  return { curve, soldier, heardFresh, heardKept, heardBack, series, forgot, legacy: legacy.strengths.Infantry, heardCover,
           afterSpot, afterResight, afterHear, e4InMemory, securityOfUnknown: senses.securityOf('nobody', 9) };
}

/** The class tables: a Sherman's unit table is the max over its guns; the
 *  enemy tables settle at the per-pass sum; the fire strength is the best
 *  squared strength against a class the enemy fields, less the enemy's
 *  strength against the unit's class, or half the best squared strength
 *  when the enemy fields nothing known; a fixed gun that can point at no
 *  enemy scores 0. */
function strengthScenario() {
  const sherman = unitTable([
    { strength: { Infantry: 10, LightArmour: 7, HeavyArmour: 2, Air: 1 } },
    { strength: { Infantry: 12, LightArmour: 5, HeavyArmour: 0, Air: 1 } },
    { strength: { Infantry: 99 }, healing: true },
  ]);
  const tables = new EnemyStrengthTables();
  for (let i = 0; i < 12; i++) tables.update([{ table: SOLDIER_BATTLE_STRENGTH, type: 'Infantry' }, { table: SOLDIER_BATTLE_STRENGTH, type: 'Infantry' }]);
  const vsInfantry = fireStrength({ table: sherman, myType: 'HeavyArmour', enemyStrengths: tables.strengths, enemyTypes: tables.types });
  const unknown = fireStrength({ table: sherman, myType: 'HeavyArmour', enemyStrengths: {}, enemyTypes: {} });
  const withGunner = fireStrength({ table: sherman, others: [{ table: { Infantry: 8, Air: 3 }, occupied: true }], myType: 'HeavyArmour',
                                    enemyStrengths: tables.strengths, enemyTypes: tables.types });
  const fixedBlind = fireStrength({ table: { Air: 5, Infantry: 10 }, myType: 'LightArmour', fixed: true, aimable: false,
                                   enemyStrengths: tables.strengths, enemyTypes: tables.types });
  // 0x08584580's `return 5.0`: a fixed gun with no enemy known or in range
  // that faces only its strategic direction.
  const fixedStrategic = fireStrength({ table: { Air: 5, Infantry: 10 }, myType: 'LightArmour', fixed: true, aimable: 'strategic',
                                        enemyStrengths: tables.strengths, enemyTypes: tables.types });
  // The bot's own seat is vacated when it weighs another: a driver weighing
  // the gunner's seat sees no occupied root (so the seat is fixed), and the
  // gunner weighing the root sees no occupied gunner.
  const gunnerFromDriver = fireStrength({ table: { Infantry: 15 }, others: [{ table: {}, occupied: false }], isSeat: true,
                                          myType: 'LightArmour', fixed: true, aimable: false,
                                          enemyStrengths: tables.strengths, enemyTypes: tables.types });
  const rootFromGunner = fireStrength({ table: {}, others: [{ table: { Infantry: 15 }, occupied: false }], myType: 'LightArmour',
                                        enemyStrengths: tables.strengths, enemyTypes: tables.types });
  const foot = unitUrgency({ health: 1, fire: fireStrength({ table: SOLDIER_BATTLE_STRENGTH, myType: 'Infantry', enemyStrengths: tables.strengths, enemyTypes: tables.types }),
                             maxSpeed: TANK.soldierMaxSpeed, value: 1, orderSplit: [0.5, 0.5] });
  const tank = unitUrgency({ health: 1, fire: vsInfantry, maxSpeed: 16, value: 3, orderSplit: [0.5, 0.5] });
  return { sherman, types: tables.types, strengths: tables.strengths, vsInfantry, unknown, withGunner, fixedBlind, fixedStrategic, gunnerFromDriver, rootFromGunner, foot, tank,
           heat: [engineHeatInfluence(0.5), engineHeatInfluence(0.975)], radius: CHANGE.searchRadius };
}

/** The seat swap: a gunner under a driver keeps a seat worth as much as the
 *  root's; a passenger of a free jeep takes the wheel; the root never
 *  swaps down to a weaker seat. */
function teleportScenario() {
  const gunnerStays = teleportChangeUrgency({ where: 'seatUnderDriver', rootU: 10, selfU: 8, seats: [{ id: 'mg', u: 6 }] });
  const passengerDrives = teleportChangeUrgency({ where: 'seatLand', rootU: 10, selfU: 2, seats: [] });
  const rootKeeps = teleportChangeUrgency({ where: 'root', rootU: 10, selfU: 10, seats: [{ id: 'mg', u: 6 }] });
  const pending = teleportChangeUrgency({ where: 'root', rootU: 10, selfU: 10, seats: [], pending: true });
  return { gunnerStays, passengerDrives, rootKeeps, pending, factors: TELEPORT.seatAir };
}

/** `CommonControls::actionStatusDecision` 0x0860fbe0 against the binary: every
 *  case in fixtures/action_status_cases.json was run through the function's
 *  own machine code in the x87 emulator (features/bf1942-engine-reference/
 *  lnxded/action_status_emu.py), `getBox` and `checkLineAgainstObjects` fed
 *  from the case. Per transition `from->to/drive`: cases, and cases the port
 *  answers differently (state, drive, motion sign, or angle off by 2e-4). */
function actionStatusFixtureScenario() {
  const { cases } = JSON.parse(readFileSync(new URL('./action_status_cases.json', import.meta.url)));
  const byTransition = {};
  for (const c of cases) {
    const velSign = c.vel[0] * c.fwd[0] + c.vel[1] * c.fwd[1] + c.vel[2] * c.fwd[2];
    const line = run => {
      let len = Math.hypot(run[0], run[1]);
      if (!(c.radius <= len)) return { ok: false };
      const ux = run[0] / len, uz = run[1] / len;
      if (c.cut !== null && c.cut < len) { len = c.cut; if (c.cut < c.radius) return { ok: false }; }
      return { ok: true, x: len * ux, z: len * uz, dist: len };
    };
    const r = actionStatusDecision({ state: c.state, dir: c.dir, pos: c.pos, forward: [c.fwd[0], c.fwd[2]], velSign,
      speed: c.speed, radius: c.radius, turnRadius: c.turnRadius, box: c.box ? { min: c.box[0], max: c.box[1] } : null, line });
    const e = c.emu;
    const key = `${c.state}->${e.state}/${e.drive}`;
    const t = byTransition[key] ?? (byTransition[key] = { cases: 0, wrong: 0 });
    t.cases++;
    if (r.state !== e.state || r.drive !== e.drive || r.sign !== e.sign || !(Math.abs(r.angle - e.angle) < 2e-4)) t.wrong++;
  }
  return byTransition;
}

/** The state machine on a hand-built hull, in the engine's x/z frame: a
 *  Sherman (turn radius 5, radius 3) heading +z in a box 40 m wide that
 *  ends 3 m ahead of it (a wall), 30 m of room behind. */
function actionStatusScenario() {
  const box = { min: [-20, -30], max: [20, 3] };
  const common = { pos: [0, 0], forward: [0, 1], radius: 3, turnRadius: 5, box };
  const step = (state, dir, extra = {}) => actionStatusDecision({ ...common, state, dir, ...extra });
  const ahead = step(0, [0, 1]);
  // Dead astern, the wall inside the turn radius: back straight out (8).
  const astern = step(0, [0, -1]);
  const astern2 = step(astern.state, [0, -1], { velSign: -1, speed: 1 });
  // The same with open ground ahead: turn ahead (9), then drive on turning.
  const open = { min: [-20, -30], max: [20, 30] };
  const room = step(0, [0, -1], { box: open });
  const room2 = step(room.state, [0, -1], { box: open });
  // About abeam behind (80 deg off the tail's side) in a box whose centre
  // is behind the hull: a mirrored-point drive (2 or 4) or the straddle (7).
  const a = 100 * Math.PI / 180;
  const abeam = step(0, [Math.sin(a), Math.cos(a)]);
  // Backed out far enough (the wall 8 m ahead now): state 8 lets go.
  const clear = step(8, [0, -1], { box: { min: [-20, -30], max: [20, 8] } });
  // A hull on a blocked cell and no valid position: no box, turn (8 -> 0).
  const blind = step(0, [0, -1], { box: null });
  return { ahead, astern, astern2, room, room2, abeam, clear, blind };
}

/** `getSearchBox` 0x085f4180 on a 64 x 64 map, all free but a wall along
 *  gz = 40 and a post at (20, 20): the box around (10, 10) at level 0... */
function searchBoxScenario() {
  const size = 64;
  const blocked = new Uint8Array(size * size).fill(CELL_FREE);
  for (let x = 0; x < size; x++) blocked[40 * size + x] = CELL_LAND;
  blocked[20 * size + 20] = CELL_LAND;
  const nav = { blocked, width: size, height: size, cellSize: 1 };
  const levelAt = (gx, gz) => freeLevel(nav, gx + 0.5, -(gz + 0.5));
  const nearWall = searchBox(levelAt, 30, 37);
  const open = searchBox(levelAt, 8, 8);
  const onWall = searchBox(levelAt, 30, 40);
  // `getIntersection` 0x08612210 and `checkLineAgainstObjects` 0x0860f7c0.
  const exitAhead = boxExit([-20, -30], [20, 3], [0, 1], [0, 0]);
  const exitDiag = boxExit([-20, -30], [20, 3], [Math.SQRT1_2, Math.SQRT1_2], [0, 0]);
  const outside = boxExit([-20, -30], [20, 3], [0, 1], [0, 5]);
  const lineClear = checkLine([0, 0], [0, 20], 3, []);
  const lineCut = checkLine([0, 0], [0, 20], 3, [{ x: 0, z: 10, r: 2 }]);
  const lineTight = checkLine([0, 0], [0, 20], 3, [{ x: 0, z: 3, r: 1 }]);
  return { nearWall, open, onWall, exitAhead, exitDiag, outside, lineClear, lineCut, lineTight };
}

/** The boat's arrival brake and its drive from the state machine. */
function boatDecisionScenario() {
  const brakeFast = boatResetControls(8);
  const brakeSlow = boatResetControls(3);
  const brakeAstern = boatResetControls(-4);
  const stopped = boatResetControls(0.8);
  const base = { forward: [0, 1], velocity: [0, 2], toTarget: [0, -50], maxSpeed: 10, prevThrottle: 0 };
  const backing = boatControl({ ...base, velocity: [0, -2], decision: { state: 8, drive: -1, angle: 0.1, sign: -1 } });
  const turning = boatControl({ ...base, decision: { state: 9, drive: 0, angle: 3.0, sign: 1 } });
  const onward = boatControl({ ...base, decision: { state: 9, drive: 1, angle: 2.0, sign: 1 } });
  // The turn at or under 3 m/s with the channel held (bot-plans.js
  // `steerBoat`): last tick's full astern is kept going ahead at 2 m/s (the
  // hull backs), a part throttle takes the motion's sign; above 3 m/s it
  // brakes; the rudder flips with the motion.
  const turn = (prevThrottle, v) => boatControl({ ...base, velocity: [0, v], prevThrottle, decision: { state: 0, drive: 0, angle: 2.0, sign: Math.sign(v) } });
  const heldAstern = turn(-1, 2), heldAhead = turn(1, 2), partHeld = turn(0.4, 2), fastTurn = turn(-1, 5), backingTurn = turn(-1, -2);
  // Drive 0 with the point dead ahead (0x0860cf40's `0.996 < forward . dir`):
  // no rudder, the brake to rest.
  const ahead = { ...base, toTarget: [0, 50], decision: { state: 1, drive: 0, angle: 0, sign: 1 } };
  const alignedFast = boatControl({ ...ahead, velocity: [0, 4] });
  const alignedSlow = boatControl({ ...ahead, velocity: [0, 0.5] });
  const alignedStill = boatControl({ ...ahead, velocity: [0, 0.02] });
  return { brakeFast, brakeSlow, brakeAstern, stopped, backing, turning, onward,
           heldAstern, heldAhead, partHeld, fastTurn, backingTurn, alignedFast, alignedSlow, alignedStill };
}

/** The vehicle targeting: a hull's gun prefers the close infantryman (the
 *  large-bore distance term falls with range), an aircraft the far one
 *  (its rises to a third of the range), and a fixed gun that cannot point
 *  at the target skips it. */
function vehicleFireScenario() {
  const weapons = [{ name: 'gun', strength: { Infantry: 10, LightArmour: 7, HeavyArmour: 2, Air: 1 }, minRange: 2, maxRange: 250, ammo: -1 }];
  const spotted = (d) => [{ id: 'near', pos: [0, 0, -d], seen: true, lost: false }, { id: 'far', pos: [0, 0, -200], seen: true, lost: false }];
  const common = { position: [0, 0, 0], forward: [0, 0, -1], velocity: [0, 0, 0], weapons, now: 100, attackedBy: () => -1000,
                   velocityOf: () => [0, 0, 0], infoOf: () => ({ type: 'Infantry', air: false, table: SOLDIER_BATTLE_STRENGTH, maxSpeed: 5, seats: null, mobile: true }),
                   myType: 'HeavyArmour', myTable: unitTable(weapons) };
  const tank = scoreVehicleTargets({ ...common, spotted: spotted(40), mode: 'largeBore' });
  const plane = scoreVehicleTargets({ ...common, spotted: spotted(40), mode: 'air', air: true, maxSpeed: 60 });
  const blind = scoreVehicleTargets({ ...common, spotted: spotted(40), mode: 'largeBore', aimable: () => false });
  const tooClose = scoreVehicleTargets({ ...common, spotted: [{ id: 'n', pos: [0, 0, -1], seen: true }], mode: 'largeBore' });
  const env = scoreVehicleTargets({ ...common, spotted: [], environment: [{ id: 'e', pos: [0, 0, -60] }], mode: 'largeBore' });
  const vehicleTarget = scoreVehicleTargets({ ...common, spotted: [{ id: 'v', pos: [0, 0, -60], seen: true }], mode: 'largeBore',
    infoOf: () => ({ type: 'LightArmour', air: false, table: {}, maxSpeed: 25, mobile: true, enemyManned: true,
                     seats: [{ type: 'LightArmour', table: { HeavyArmour: 0 }, occupied: true }, { type: 'LightArmour', table: { HeavyArmour: 0 }, occupied: false }] }) });
  return { tank: tank.targetId, tankScore: tank.score, plane: plane.targetId, blind: blind.targetId, tooClose: tooClose.targetId,
           env: env.targetId, envUrgency: env.urgency, vehicle: vehicleTarget.targetId, vehicleScore: vehicleTarget.score };
}

/** An AA gun against a plane in flight. The gun's `isAntiAircraft` is its
 *  unit's Armament (`IPIArmamentReal::isAntiAircraft` 0x085e9b00): with it
 *  the plane scores inside 0.9 of the range at any speed; without it a
 *  target past 0.5 of the range or above 15 m/s scores nothing. And a
 *  seated player is sensed at his seat, not where his soldier climbed in. */
function antiAircraftScenario() {
  const weapons = [{ name: 'AA_BaseMainGun', strength: { Infantry: 10, LightArmour: 3, HeavyArmour: 2, Air: 5 }, minRange: 5, maxRange: 300, ammo: -1 }];
  const common = { position: [0, 0, 0], forward: [0, 0, -1], velocity: [0, 0, 0], weapons, now: 100, attackedBy: () => -1000,
                   spotted: [{ id: 'pilot', pos: [0, 45, -150], seen: true, lost: false }],
                   velocityOf: () => [0, 0, 55],
                   infoOf: () => ({ type: 'Air', air: true, table: { Air: 9, LightArmour: 6, Infantry: 9 }, maxSpeed: 60, mobile: true, enemyManned: true,
                                    seats: [{ type: 'Air', table: { Air: 9, LightArmour: 6, Infantry: 9 }, occupied: true }] }),
                   myType: 'LightArmour', myTable: unitTable(weapons), mode: 'largeBore' };
  const aa = scoreVehicleTargets({ ...common, isAntiAircraft: true });
  const plain = scoreVehicleTargets({ ...common, isAntiAircraft: false });
  const seated = { occupancy: { root: {} }, position: [10, 90, -20], soldier: { x: 1, y: 2, z: 3 } };
  const onFoot = { occupancy: null, position: [10, 90, -20], soldier: { x: 1, y: 2, z: 3 } };
  return { aa: aa.targetId, aaScore: aa.score, plain: plain.targetId,
           seatedAt: playerPosition(seated), onFootAt: playerPosition(onFoot) };
}

/** The aircraft's fire plan: approach until inside 0.9 of the range with a
 *  line of fire, attack while the target is in front, break until 1.3 x the turn
 *  radius from the target after the pass; a seated unit that cannot move gets mode 3; the aim law holds
 *  the climb angle during a takeoff. */
function planeFireScenario() {
  const state = { phase: 'approach', breakFrom: null };
  const args = (dist, ahead = true) => ({ position: [0, 100, 0], forward: [0, 0, -1], velocity: [0, 0, -60],
                                          target: [0, 100, ahead ? -dist : dist], maxRange: 300, turnRadius: 25, lineOfFire: true, mode: 1 });
  const far = attackRunStep(state, args(1000));
  const inRange = attackRunStep(state, args(200));
  const passed = attackRunStep(state, args(20));
  const breaking = attackRunStep(state, { ...args(20), position: [0, 100, -35] });
  const beyond = attackRunStep({ phase: 'break' }, { ...args(20), position: [0, 100, -100] });
  const again = attackRunStep(state, { ...args(20), position: [0, 100, -250] });
  // The break point (`BBPFire3d::createPlanInternal` 0x0859b4b0, AI-83).
  const bp = o => breakPoint({ position: [1000, 60, -1000], forward: [0, 0, -1], maxRange: 300, turnRadius: 40, worldSize: 2048, ...o });
  const breakPins = {
    inside: bp({}),
    dive: bp({ forward: [0, -0.6, -0.8] }),
    // 1.3 x 40 = 52 m past the far z edge passes the engine's test.
    farZ: bp({ position: [1000, 60, -2040] }),
    // 5 m from the x = 0 edge heading out, drifting into the map's depth.
    westNear: bp({ position: [5, 60, -1000], forward: [-0.8, 0, -0.6] }),
    westFar: bp({ position: [30, 60, -1000], forward: [-0.8, 0, -0.6] }),
    east: bp({ position: [2045, 60, -1000], forward: [0.8, 0, 0.6] }),
    south: bp({ position: [1000, 60, -4], forward: [0.6, 0, 0.8] }),
  };
  const modes = [planeFireMode({ extents: [0.6, 1.8, 0.6] }), planeFireMode({ extents: [3, 3, 6], vehicle: true }),
                 planeFireMode({ extents: [30, 10, 90], vehicle: true, large: true }), planeFireMode({ mobile: false })];
  const level = { x: 0, y: 0, z: 0, w: 1 };
  const aimUp = aimAtDirection({ orientation: level, velocity: [0, 0, -60], dir: [0, 0.5, -0.866], maxSpeed: 60 });
  const aimTakeoff = aimAtDirection({ orientation: level, velocity: [0, 0, -10], dir: [0, 0, -1], maxSpeed: 60, airborne: false, altitude: 1 });
  // A low pass: 30 m over the ground, the probes under the 75 m clearance, so
  // the pull-up demand lifts the nose even with the target below.
  const aimLow = aimAtDirection({ orientation: level, velocity: [0, 0, -60], dir: [0, -0.2, -0.98], maxSpeed: 60, altitudeAlong: () => 30 });
  // `towardsDirection` 0x08629fa0 against its x87 emulation (six random
  // cases, engine frame; lnxded/x87emu.py produced the outputs).
  const engineCases = [{"dir": [-0.993692, -0.074491, 0.083831], "R": [-0.561141, 0.255515, -0.787294], "U": [-0.340014, -0.938361, -0.062199], "F": [-0.754659, 0.232789, 0.613432], "omega": [-0.514232, -0.172274, 0.494024], "climbDemand": 14.315476, "clearance": 50.0, "takeoff": false, "throttleFloor": 0.5, "speed": 52.313803, "diveGuard": true, "out": {"throttle": 0.5, "yaw": 0.7752, "roll": 1.0, "pitch": 0.045827}}, {"dir": [-0.829655, 0.191291, 0.524481], "R": [-0.960014, 0.220102, -0.172995], "U": [0.131449, 0.899994, 0.41561], "F": [0.247171, 0.376251, -0.89294], "omega": [-1.214037, -0.89832, -1.089944], "climbDemand": -6.400518, "clearance": 50.0, "takeoff": false, "throttleFloor": 1.0, "speed": 79.655331, "diveGuard": false, "out": {"throttle": 1.0, "yaw": 1.0, "roll": 1.0, "pitch": -0.803188}}, {"dir": [0.266325, -0.383618, 0.884256], "R": [0.878611, -0.286405, -0.382119], "U": [0.400487, 0.006088, 0.916282], "F": [-0.260101, -0.958089, 0.120051], "omega": [-0.606245, 0.823312, 0.002819], "climbDemand": -4.501909, "clearance": 50.0, "takeoff": false, "throttleFloor": 0.5, "speed": 33.583312, "diveGuard": true, "out": {"throttle": 0.5, "yaw": 0.518796, "roll": -0.723797, "pitch": -0.929168}}, {"dir": [0.43917, 0.897749, 0.034316], "R": [-0.661937, 0.418265, 0.622008], "U": [0.684838, 0.000158, 0.728695], "F": [0.304689, 0.908325, -0.286548], "omega": [0.092303, -1.810458, 0.150234], "climbDemand": -7.886268, "clearance": 50.0, "takeoff": true, "throttleFloor": 1.0, "speed": 61.56176, "diveGuard": true, "out": {"throttle": 1.0, "yaw": -0.98549, "roll": 0.789041, "pitch": 0.218963}}, {"dir": [-0.658301, 0.640282, 0.395827], "R": [0.574338, 0.616582, 0.538482], "U": [0.340258, 0.418474, -0.842083], "F": [-0.744554, 0.666863, 0.030549], "omega": [3.668865, -1.261596, -0.941278], "climbDemand": 73.395255, "clearance": 50.0, "takeoff": false, "throttleFloor": 0.5, "speed": 0.766019, "diveGuard": true, "out": {"throttle": 1.0, "yaw": -0.850631, "roll": 0.80369, "pitch": 0.905995}}, {"dir": [-0.221476, -0.21368, -0.951467], "R": [-0.493111, -0.666941, -0.558598], "U": [0.766724, -0.029776, -0.641286], "F": [0.411066, -0.744516, 0.526043], "omega": [-1.182207, 0.779797, 0.892817], "climbDemand": -28.378307, "clearance": 50.0, "takeoff": false, "throttleFloor": 1.0, "speed": 19.959885, "diveGuard": true, "out": {"throttle": 1.0, "yaw": 0.982714, "roll": -0.617742, "pitch": -0.997419}}];
  const engineMaxErr = Math.max(...engineCases.map(c => {
    const r = towardsDirectionEngine({ ...c, maxClimb: 0.3333, maxRoll: 0.9999 });
    return Math.max(...['throttle', 'yaw', 'roll', 'pitch'].map(k => Math.abs(r[k] - c.out[k])));
  }));
  // Mode 0 (a soldier): no in-front gate, the trigger is the round's miss
  // inside the precision; a nose 2 deg off at 200 m misses by ~7 m.
  const s0 = { phase: 'approach', breakFrom: null };
  const soldier = (aimDir) => attackRunStep(s0, { position: [0, 100, 0], forward: [0, 0, -1], velocity: [0, 0, -60],
    target: [0, 100, -200], maxRange: 300, lineOfFire: true, mode: 0, precision: 1.44, aimDir, roundSpeed: 800, gravity: 0 });
  const onTarget = soldier([0, 0, -1]);
  const offTarget = soldier([Math.sin(2 * Math.PI / 180), 0, -Math.cos(2 * Math.PI / 180)]);
  const unseen = attackRunStep({ phase: 'approach' }, { position: [0, 100, 0], forward: [0, 0, -1], velocity: [0, 0, -60],
    target: [0, 100, -200], maxRange: 300, lineOfFire: false, mode: 0, precision: 1.44, roundSpeed: 800 });
  // A target 8 m ahead is not "in front" (ObjectInFront's 10 m).
  const close = attackRunStep({ phase: 'approach' }, { position: [0, 100, 0], forward: [0, 0, -1], velocity: [0, 0, -60],
    target: [0, 100, -8], maxRange: 300, lineOfFire: true, mode: 1, precision: 5, roundSpeed: 800 });
  // A moving target: the lead solution puts the miss at 0 for the led aim.
  const lead = roundMiss({ rel: [0, 0, -300], relVel: [30, 0, 0], dir: [0.1, 0, -0.995], speed: 300, gravity: 0 });
  return { breakPins, far: far.phase, inRange: inRange.phase, inRangeFire: inRange.fire, passed: passed.phase, breaking: breaking.phase, beyond: beyond.phase,
           again: again.phase, modes, aimUpPitch: aimUp.pitch, climb: PLANE_FIRE.maxClimbAngle,
           onTarget: [onTarget.phase, onTarget.fire, onTarget.miss], offTarget: [offTarget.fire, offTarget.miss],
           unseen: unseen.phase, closeInFront: close.inFront, leadMiss: lead.miss, leadT: lead.t,
           aimLowPitch: aimLow.pitch, takeoffAirborne: aimTakeoff.airborne, engineMaxErr, shape: [stickShape(0.05), stickShape(-1), stickShape(1)] };
}

/** `EntryPlaneAimAt` 0x0861f610's two Aimer branches, the precision tests'
 *  closest-approach variants (`BAPCConPrecision3d` 0x0854baf0,
 *  `BAPCConBombPrecision3d` 0x0854a8c0), the nearest approach
 *  (`Aimer::getNearestImpactPoint` 0x08539490), mode 2's missing range test
 *  and a seated player's position (ledger AI-75..AI-79). */
function planeAimScenario() {
  // A soldier 200 m ahead and 40 m below a plane doing 60 m/s level.
  const rel = [0, -40, -200];
  const ground = planeAimFor({ rel, velocity: [0, 0, -60], roundSpeed: 400, air: false });
  const air = planeAimFor({ rel, velocity: [0, 0, -60], roundSpeed: 400, air: true });
  const bomb = planeAimFor({ rel, velocity: [0, 0, -60], roundSpeed: 0, gravity: -14.73, air: false, indirect: true });
  const losDot = (d) => { const l = Math.hypot(...rel); return (d[0] * rel[0] + d[1] * rel[1] + d[2] * rel[2]) / l; };
  // The direct test fires on the tick the miss is inside; the closest
  // approach holds while the miss shrinks and fires on the tick after its
  // minimum (the minimum stored, then compared).
  const direct = [4, 1, 0.5, 2].map(m => precisionGate({}, { m2: m * m, p2: 1 }));
  const ca = {};
  const caFire = [4, 2, 0.8, 1.5, 3].map(m => precisionGate(ca, { m2: m * m, p2: 1, closest: true }));
  const caMissed = {};
  const caWide = [4, 2, 1.5, 3].map(m => precisionGate(caMissed, { m2: m * m, p2: 1, closest: true }));
  // The bomb class also takes the whole trajectory's closest approach.
  const bombDirect = precisionGate({}, { m2: 9, n2: 0.25, p2: 1, bomb: true });
  const bombNeither = precisionGate({}, { m2: 9, n2: 4, p2: 1, bomb: true });
  // A round along -z at 400 m/s past a target 200 m out and 3 m aside:
  // the nearest approach is the 3 m, at 0.5 s.
  const near = nearestMiss({ rel: [3, 0, -200], dir: [0, 0, -1], speed: 400 });
  // Mode 2 has no ObjectDistance in its trigger, but its attack (the If
  // around it) starts inside 0.9 R: out of range neither mode fires.
  const big = (mode) => attackRunStep({ phase: 'attack' }, { position: [0, 100, 0], forward: [0, 0, -1], velocity: [0, 0, -60],
    target: [0, 100, -400], maxRange: 300, lineOfFire: true, mode, precision: 10, roundSpeed: 400, burst: true }).fire;
  // A seated player is where his seat is, not where he boarded.
  const seated = playerPosition({ soldier: { x: 1, y: 2, z: 3 }, occupancy: { root: {} }, vehicle: {}, position: [100, 50, -20] });
  const onFoot = playerPosition({ soldier: { x: 1, y: 2, z: 3 }, occupancy: null, vehicle: null, position: [100, 50, -20] });
  return {
    groundRelVel: ground.relVel, groundSpeed: ground.speed, groundFloor: ground.throttleFloor, groundOnLos: losDot(ground.dir),
    airSpeed: air.speed, airFloor: air.throttleFloor, airRelVel: air.relVel, airOnLos: losDot(air.dir),
    bombDir: bomb.dir, bombSpeed: bomb.speed,
    direct, caFire, caWide, bombDirect, bombNeither, near, mode1: big(1), mode2: big(2),
    approachClearance: PLANE_FIRE.approachClearance, breakClearance: PLANE_FIRE.breakClearance,
    seated, onFoot,
  };
}

/** The water map: a sea 20 m deep around a 40 m island, the boats' map
 *  free on the deep water and blocked on the island and its 8 m shelf; the
 *  free run and the free box read the same map. */
function waterMapScenario() {
  const size = 128;
  const island = (x, z) => Math.hypot(x - 64, -z - 64) < 20;
  const c = {
    waterLevel: 20,
    heightfield: { height(x, z) { return island(x, z) ? 25 : (Math.hypot(x - 64, -z - 64) < 28 ? 16 : 0); } },
    surfaceHeight() { return 20; },
    statics: null,
  };
  const nav = buildNavMap(c, size, { waterMap: true, waterDepth: 5, maxSlopeDeg: 0, brush: 3, lowClip: 0.3, hiClip: 2.5 });
  const deep = gridAt(nav, 10, -10), centre = gridAt(nav, 64, -64), shelf = gridAt(nav, 64, -64 - 24);
  const run = freeRun(nav, 10, -64, 1, 0, 100);
  const box = freeBox(nav, 10, -10, 40);
  const infantry = buildNavMap(c, size, { waterDepth: 1.5, brush: 1 });
  return { deep, centre, shelf, run, boxShort: box.short, land: CELL_LAND, free: CELL_FREE, islandWalkable: gridAt(infantry, 64, -64) };
}

// --- Brief F: a mounted gunner's aim (bot-aim.js), on a real `TurretRig` ---
//
// A hull with a yaw axis, a pitch axis and a gun node turned 180 deg on its
// mount (the Sherman's turret Browning rests facing aft), stepped at the
// world's 30 Hz: the bot's counts go into `TurretRig.aim`, the servo turns
// `count x maxSpeed` deg/s, and the next tick aims from where the barrel
// then points.
function gunnerRig({ maxSpeed = 90, acceleration = 5000, pitchDirection = -1, gunYaw = Math.PI,
                     ctrl = null, velocity = 1000, gravity = 0, burst = 1 } = {}) {
  const hull = new THREE.Object3D();
  const yawNode = new THREE.Object3D();
  yawNode.position.set(0, 2, 0);
  const pitchNode = new THREE.Object3D();
  const gun = new THREE.Object3D();
  gun.rotation.y = gunYaw;
  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0, -1);
  hull.add(yawNode); yawNode.add(pitchNode); pitchNode.add(gun); gun.add(muzzle);
  const seat = { axes: {
    yaw: { node: yawNode, spec: { input: 'c_PIMouseLookX', maxSpeed, acceleration, direction: 1, free: true } },
    // Elevation is the servo's angle through `direction`: up to 80 deg either way.
    pitch: { node: pitchNode, spec: { input: 'c_PIMouseLookY', maxSpeed, acceleration, direction: pitchDirection,
                                      min: pitchDirection < 0 ? -10 : -80, max: pitchDirection < 0 ? 80 : 10, free: false } },
  } };
  const rig = new TurretRig(seat);
  hull.updateMatrixWorld(true);
  const group = { stats: { input: 'c_PIFire', velocity, projectile: { gravity } }, muzzles: [muzzle], node: gun };
  const bot = {
    vehicle: { kind: 'gun', groups: [], manned: [group], occupancy: { turret: rig }, controlInfo: ctrl },
    weapons: [{ weaponFire: 'PIFire', burst }], weaponIndex: 0, lookX: 0, lookY: 0, weaponData: {},
    _aimOrigin() { return aiming.aimOrigin(this); },
  };
  return { hull, rig, bot };
}

function barrelError(bot, dir) {
  const f = aiming.barrelFrame(bot).f;
  return Math.acos(Math.max(-1, Math.min(1, f[0] * dir[0] + f[1] * dir[1] + f[2] * dir[2]))) * 180 / Math.PI;
}

/** A fixed target 40 m out, 35 deg off the hull's nose: ticks to settle within
 *  0.5 deg, and the largest error once settled. */
function gunnerSettle(opts, target = [40 * Math.sin(0.61), 1.0, 40 * Math.cos(0.61)]) {
  const { hull, rig, bot } = gunnerRig(opts);
  const start = aiming.aimReference(bot);
  const errs = [];
  for (let tick = 0; tick < 90; tick++) {
    const aim = aiming.turretAimAt(bot, target, [0, 0, 0]);
    errs.push(barrelError(bot, aim.dir));
    rig.aim(bot.lookX, bot.lookY);
    rig.step(1 / 30);
    hull.updateMatrixWorld(true);
  }
  const settled = errs.findIndex((e, i) => errs.slice(i).every(x => x < 0.5));
  return { startYaw: start.yaw, settledTick: settled, settledSeconds: settled / 30,
           maxAfterSettle: Math.max(...errs.slice(Math.max(settled, 0))), errAt1s: errs[30],
           miss: aiming.turretMiss(bot) };
}

/** The old count law on the same rig, for the record: `lookX = -dYaw/3`,
 *  `lookY = -dPitch` (degrees), capped at 4, measured on the barrel. It swings. */
function oldLawSwing(opts) {
  const { hull, rig, bot } = gunnerRig(opts);
  const target = [40 * Math.sin(0.61), 1.0, 40 * Math.cos(0.61)];
  const errs = [];
  for (let tick = 0; tick < 90; tick++) {
    const r = aiming.aimReference(bot);
    const o = aiming.aimOrigin(bot);
    const want = aiming.faceTarget(o, target);
    const dYaw = aiming.wrapAngle(want.yaw - r.yaw) * 180 / Math.PI, dPitch = (want.pitch - r.pitch) * 180 / Math.PI;
    const clampC = v => Math.max(-4, Math.min(4, v));
    rig.aim(clampC(-dYaw / 3), clampC(-dPitch));
    errs.push(Math.hypot(dYaw, dPitch));
    rig.step(1 / 30);
    hull.updateMatrixWorld(true);
  }
  return { maxLastSecond: Math.max(...errs.slice(60)) };
}

/** An AA gun (AA_Allies: 100 deg/s, 1000 deg/s^2, ControlInfo scale 1.0, 300
 *  m/s rounds) against a plane crossing 150 m out at 55 m/s: the lead the
 *  aim settles on, the miss at the impact time and whether the precision
 *  condition lets the trigger down. */
function aaCrossing(start = [-80, 90, 120], vel = [55, 0, 0], ticks = 150) {
  const ctrl = { pitchSensitivity: 0.21817, rollSensitivity: -0.21817, pitchScale: 1.0, rollScale: 1.0 };
  const { hull, rig, bot } = gunnerRig({ maxSpeed: 100, acceleration: 1000, pitchDirection: 1, gunYaw: 0,
                                         ctrl, velocity: 300, gravity: 0 });
  const precision = aiming.precisionFor([11, 3.5, 9.1], true);
  const state = {};
  let fired = 0, firstFire = -1, bestMiss = Infinity;
  const trace = [];
  for (let tick = 0; tick < ticks; tick++) {
    const t = tick / 30;
    const target = [start[0] + vel[0] * t, start[1] + vel[1] * t, start[2] + vel[2] * t];
    const aim = aiming.turretAimAt(bot, target, vel);
    const miss = aiming.turretMiss(bot, aim);
    bestMiss = Math.min(bestMiss, miss);
    if (aiming.precisionHolds(miss, precision, true, state)) { fired++; if (firstFire < 0) firstFire = tick; }
    if (tick % 15 === 0) trace.push([tick, +miss.toFixed(2), +bot.lookX.toFixed(3), +bot.lookY.toFixed(3)]);
    rig.aim(bot.lookX, bot.lookY);
    rig.step(1 / 30);
    hull.updateMatrixWorld(true);
  }
  // The lead itself: a 300 m/s round to a 55 m/s crossing target 150 m out
  // flies about half a second, so the aim is about 27 m ahead.
  const lead = aiming.firingDirection({ rel: [0, 90, 120], relVel: vel, speed: 300 });
  return { precision, fired, firstFire, bestMiss, trace, leadTime: lead.time,
           leadAhead: Math.atan2(lead.dir[0], lead.dir[2]) * 180 / Math.PI };
}

function gunnerScenarios() {
  const counts = [0.5, 1, 2, 5, 10, 30, 90].map(deg => {
    const a = deg * Math.PI / 180;
    const basis = { f: [0, 0, 1], r: [-1, 0, 0], u: [0, 1, 0] };
    // A target `deg` to the camera's right, and `deg` above it.
    const right = aiming.lookAtCounts([-Math.sin(a), 0, Math.cos(a)], basis);
    const up = aiming.lookAtCounts([0, Math.sin(a), Math.cos(a)], basis);
    return [deg, +right.x.toFixed(4), +up.y.toFixed(4)];
  });
  const behind = aiming.lookAtCounts([-0.1, 0, -1], { f: [0, 0, 1], r: [-1, 0, 0], u: [0, 1, 0] });
  const scaled = aiming.lookAtCounts([-Math.sin(0.1), 0, Math.cos(0.1)], { f: [0, 0, 1], r: [-1, 0, 0], u: [0, 1, 0] },
    { pitchSensitivity: 0.21817, rollSensitivity: -0.21817, pitchScale: 1.0, rollScale: 1.0 });
  // A dropping round: 100 m/s under the world's -14.73 aims above the line.
  const drop = aiming.firingDirection({ rel: [0, 0, 200], speed: 100, gravity: -14.73 });
  const still = aiming.firingDirection({ rel: [30, 5, 40], speed: 1000 });
  return {
    counts, behind: [behind.x, behind.y], scaledX: scaled.x,
    browning: gunnerSettle({ maxSpeed: 90, acceleration: 5000 }),
    tower: gunnerSettle({ maxSpeed: 35, acceleration: 1000, pitchDirection: 1, gunYaw: 0 }),
    oldLaw: oldLawSwing({ maxSpeed: 90, acceleration: 5000 }),
    aa: aaCrossing(),
    aaPass: aaCrossing([150, 90, 600], [0, 0, -55], 450),
    dropUp: Math.asin(drop.dir[1]) * 180 / Math.PI, dropTime: drop.time,
    stillDir: still.dir,
    precision: [aiming.precisionFor([0.6, 1.8, 0.6]), aiming.precisionFor([0.2, 0.3, 0.2]),
                aiming.precisionFor([11, 3.5, 9.1], true), aiming.precisionFor([0.5, 0.5, 0.5], true)],
    closest: (() => {
      const st = {};
      return [3, 2, 1.5, 1.8, 2.5].map(m => aiming.precisionHolds(m, 2, false, st));
    })(),
  };
}

// --- Brief L: the soldier's count law, the yaw window, the fire correction,
// the sense sweep's reset ---------------------------------------------------

/** A soldier bot in the world turns onto a point `deg` off its facing and
 *  `up` degrees above: the engine's law with `SoldierCtrl` (bot-aim.js
 *  `aimLook`), applied by the world at 3 deg / 1 deg a count. */
function soldierTurn(deg, up = 0, ticks = 60) {
  const world = makeWorld();
  world.addBotPlayer('bot_0', { team: 2, flag: world.flags[0] });
  const bot = new BotController({ playerId: 'bot_0', world, botSkill: 0.75 });
  const s = world.player('bot_0').soldier;
  s.spawn(s.x, s.y, s.z, 0);
  bot.tick(WORLD_TICK_DT, 0);
  const yaw0 = s.yaw, want = yaw0 + deg * Math.PI / 180, wantPitch = up * Math.PI / 180;
  const errs = [], pitchErrs = [], xs = [];
  for (let i = 0; i < ticks; i++) {
    bot._resetInput();
    bot._aimLook(want, wantPitch, aiming.AIM_COUNTS_MAX);
    xs.push(bot.lookX);
    bot._writeInput();
    world.step(WORLD_TICK_DT);
    const p = world.player('bot_0').soldier;
    errs.push(Math.abs(wrap(want - p.yaw)) * 180 / Math.PI);
    pitchErrs.push(Math.abs(wantPitch - (p.pitch ?? 0)) * 180 / Math.PI);
  }
  const within = (arr, lim) => arr.findIndex((e, i) => arr.slice(i).every(x => x < lim));
  return { firstX: xs[0], yawWithinHalf: within(errs, 0.5), pitchWithinHalf: within(pitchErrs, 0.5),
           overshoot: errs.some((e, i) => i > 0 && e > errs[i - 1] + 1e-9), errAt10: errs[9], finalErr: errs.at(-1),
           finalPitchErr: pitchErrs.at(-1) };
}

function soldierLawScenario() {
  const basis = aiming.soldierFrame(0, 0);
  // The counts at a few offsets to the soldier's left (+yaw in the viewer's
  // sense), and above.
  const counts = [1, 5, 10, 30, 90].map(deg => {
    const a = deg * Math.PI / 180;
    const left = aiming.lookAtCounts([Math.sin(a), 0, Math.cos(a)], basis, aiming.SOLDIER_CONTROL);
    const up = aiming.lookAtCounts([0, Math.sin(a), Math.cos(a)], basis, aiming.SOLDIER_CONTROL);
    return [deg, +left.x.toFixed(4), +up.y.toFixed(4)];
  });
  return { basis, counts, turn35: soldierTurn(35), turn180: soldierTurn(179), up10: soldierTurn(0, 10) };
}

/** `mouseControlLookAtDirection`'s yaw window (0x08627c69..): a target past
 *  it is out of reach (both counts 0), or reached the long way round. */
function yawWindowScenario() {
  const R = Math.PI / 180;
  const basis = { f: [0, 0, 1], r: [-1, 0, 0], u: [0, 1, 0] };
  // `deg` to the camera's right (engine right = -x here).
  const at = deg => [-Math.sin(deg * R), 0, Math.cos(deg * R)];
  const w = (min, max, rel) => ({ min: min * R, max: max * R, rel: rel * R });
  const c = (deg, win) => {
    const r = aiming.lookAtCounts(at(deg), basis, aiming.DEFAULT_SEAT_CONTROL, 0, win);
    return { x: +r.x.toFixed(4), y: +r.y.toFixed(4), unreachable: r.unreachable };
  };
  return {
    inside: c(45, w(-90, 90, 0)),
    free: c(45, null),
    pastMax: c(120, w(-90, 90, 0)),
    pastMaxTurned: c(45, w(-90, 90, 60)),
    pastMin: c(-45, w(-90, 90, -60)),
    longWay: c(30, w(-170, 170, 160)),
    full: c(120, w(-180, 180, 0)),
    // A seat's window from its ControlInfo (degrees) and its rig's traverse.
    seat: aiming.seatYawWindow({ vehicle: { controlInfo: { cameraMinDeg: [-90, -30, 0], cameraMaxDeg: [90, 10, 0] },
                                            occupancy: { turret: { turretYawRadians: () => 0.25 } } } }),
    zeroWide: aiming.seatYawWindow({ vehicle: { controlInfo: { cameraMinDeg: [0, 0, 0], cameraMaxDeg: [0, 0, 0] } } }),
  };
}

/** `BAPAAimAt::correctAim` 0x0853a6d0 on hand-made observations. */
function correctAimScenario() {
  const bot = {};
  const rec = aiming.fireCorrection(bot);
  // Passed: the round crossed the target's range 5 m to its right.
  Object.assign(rec, { fresh: true, passed: true, origin: [0, 0, 0], post: [10, 0, 200], pre: [5, 0, 99],
                       target: [0, 0, 100], lastFire: 0 });
  const passed = [...aiming.correctAim(bot, 0.1)];
  const consumed = rec.fresh;
  // Short: it came down 40 m before the target's range.
  Object.assign(rec, { fresh: true, passed: false, pre: [0, 0, 60] });
  const short = [...aiming.correctAim(bot, 0.2)];
  // Nothing new, a round 5 s ago: kept; 11 s ago: x 0.99.
  const kept = [...aiming.correctAim(bot, 5)];
  const decayed = [...aiming.correctAim(bot, 11)];
  return { passed, consumed, short, kept, decayed };
}

/** The whole loop on the AA rig with a stand-in `GunFire`: rounds leave down
 *  the barrel while the precision holds (one every 0.1 s), fly straight at
 *  300 m/s, and are watched, observed and fed back (`trackOwnRounds`,
 *  `correctAim`). A plane on its approach from 600 m, passing 150 m abeam
 *  and 90 m up at 55 m/s, then going away: rounds fired and the closest
 *  miss with the correction and without it. */
function aaCorrectionRun(correct, { start = [150, 90, 600], vel = [0, 0, -55], seconds = 18 } = {}) {
  const ctrl = { pitchSensitivity: 0.21817, rollSensitivity: -0.21817, pitchScale: 1.0, rollScale: 1.0 };
  const { hull, rig, bot } = gunnerRig({ maxSpeed: 100, acceleration: 1000, pitchDirection: 1, gunYaw: 0,
                                         ctrl, velocity: 300, gravity: 0 });
  const group = bot.vehicle.manned[0];
  const guns = { tracers: [], projectiles: [], hits: [] };
  const plane = { id: 'plane' };
  bot.world = correct ? { guns, players: new Map([['plane', plane]]) } : null;
  bot.firingTarget = 'plane';
  bot.senses = { unitOwnerOf: p => (p === plane ? 77 : -1) };
  const precision = aiming.precisionFor([11, 3.5, 9.1], true);
  const state = {};
  let fired = 0, bestMiss = Infinity, cooldown = 0, hits = 0, maxCorr = 0;
  const dt = 1 / 30;
  for (let tick = 0; tick < seconds * 30; tick++) {
    const t = tick * dt;
    bot._now = t;
    const target = [start[0] + vel[0] * t, start[1] + vel[1] * t, start[2] + vel[2] * t];
    const aim = aiming.turretAimAt(bot, target, vel);
    const miss = aiming.turretMiss(bot, aim);
    bestMiss = Math.min(bestMiss, miss);
    maxCorr = Math.max(maxCorr, Math.hypot(...(aim.correction ?? [0, 0, 0])));
    cooldown -= dt;
    if (aiming.precisionHolds(miss, precision, true, state) && cooldown <= 0) {
      cooldown = 0.1;
      fired++;
      const f = aiming.barrelFrame(bot);
      guns.tracers.push({ group, lead: 0, travelled: 0, age: 0,
                          mesh: { position: new THREE.Vector3(...f.origin) },
                          velocity: new THREE.Vector3(f.f[0] * 300, f.f[1] * 300, f.f[2] * 300) });
    }
    rig.aim(bot.lookX, bot.lookY);
    rig.step(dt);
    hull.updateMatrixWorld(true);
    // The rounds: straight flight; within 5 m of the plane a hit on it, a
    // 3 s life otherwise.
    const at = [start[0] + vel[0] * (t + dt), start[1] + vel[1] * (t + dt), start[2] + vel[2] * (t + dt)];
    for (let i = guns.tracers.length - 1; i >= 0; i--) {
      const r = guns.tracers[i];
      r.mesh.position.addScaledVector(r.velocity, dt);
      r.travelled += 300 * dt; r.age += dt;
      const p = r.mesh.position;
      if (Math.hypot(p.x - at[0], p.y - at[1], p.z - at[2]) < 5) {
        hits++;
        guns.hits.unshift({ kind: 'mesh', firerGroup: group, point: [p.x, p.y, p.z], owner: 77, target: null });
        guns.tracers.splice(i, 1);
      } else if (r.age > 3) guns.tracers.splice(i, 1);
    }
  }
  const rec = bot._fireCorrection;
  return { fired, hits, bestMiss: +bestMiss.toFixed(2), maxCorr: +maxCorr.toFixed(2),
           observed: rec?.observed ?? 0, targetHits: rec?.hits ?? 0 };
}

/** The sense sweep's reset: a camera that turns past the next band's
 *  threshold since the last band sends it back to the near band. */
function senseResetScenario() {
  const world = { players: new Map(), collider: null };
  const me = { id: 'me', team: 1 };
  const frame = deg => {
    const y = deg * Math.PI / 180;
    return { f: [Math.sin(y), 0, Math.cos(y)], r: [Math.cos(y), 0, -Math.sin(y)], u: [0, 1, 0] };
  };
  const run = (turns, isMobile = false) => {
    const s = new BotSenses({ viewDistance: 300, isMobile });
    const subs = [];
    let yaw = 0;
    for (const t of turns) { yaw += t; s.sense(0, world, me, [0, 1.6, 0], yaw * Math.PI / 180, frame(yaw)); subs.push(s.substate); }
    return subs;
  };
  return { steady: run([0, 0, 0, 0]), turn20: run([0, 20, 0, 0]), turn10: run([0, 10, 10, 0]),
           mobileTurn5: run([0, 5, 5], true) };
}

/** Brief K item 2: aircraft spacing. `runwayClear` 0x0855f850 on a
 *  Spitfire-sized box (span 11.2, height 3.5, length 9.1) facing +z;
 *  `collisionPredicted` 0x0855d2f0; the avoid's urgency and its turn away. */
function airSpacingScenario() {
  const box = { min: [-5.6, 0, -4.55], max: [5.6, 3.5, 4.55] };
  const plane = ['ITUnit', 'ITMobile', 'ITAir'];
  const at = (x, y, z, types = plane) => ({ pos: [x, y, z], types });
  const clear = (others) => runwayClear({ position: [0, 0, 0], forward: [0, 1], box, others });
  const runway = {
    empty: clear([]),
    planeAhead: clear([at(0, 0, 50)]),
    planeFar: clear([at(0, 0, 140)]),
    planeBehind: clear([at(0, 0, -20)]),
    planeBeside: clear([at(12, 0, 50)]),
    soldierAhead: clear([at(0, 0, 50, ['ITUnit', 'ITMobile', 'ITSoldier'])]),
    shipAhead: clear([at(0, 0, 50, ['ITMobile', 'ITNaval'])]),
    parkedGun: clear([at(0, 0, 50, ['ITUnit', 'ITGround', 'ITFixed'])]),
  };
  const headOn = collisionPredicted([0, 0, 200], [0, 0, -100], 15, 5);
  const offset = collisionPredicted([30, 0, 200], [0, 0, -100], 15, 5);
  const late = collisionPredicted([0, 0, 800], [0, 0, -100], 15, 5);
  const opening = collisionPredicted([0, 0, 200], [0, 0, 100], 15, 5);
  const touching = collisionPredicted([5, 0, 0], [0, 0, 0], 15, 5);
  const self = { id: 'a', centre: [0, 100, 0], velocity: [0, 0, 50], radius: 7.5 };
  const u = airAvoidUrgency({ self, others: [
    { id: 'b', centre: [5, 100, 200], velocity: [0, 0, -50], radius: 7.5, mass: 2500 },
    { id: 'c', centre: [300, 100, 0], velocity: [0, 0, 50], radius: 7.5, mass: 2500 },
  ] });
  // A parked plane on the flight line (slower than 1.0 m/s) adds nothing,
  // one taxiing at 1.0 does; the neighbour test is flat, so a plane diving
  // from 260 m up, outside the 3D reach of 5 x 50 + 7.5 + 7.5, is still in.
  const one = o => airAvoidUrgency({ self, others: [o] }).urgency;
  const gate = {
    parked: one({ id: 'p', centre: [0, 100, 100], velocity: [0, 0, 0.9], radius: 7.5, mass: 2500 }),
    taxiing: one({ id: 'p', centre: [0, 100, 100], velocity: [0, 0, 1.0], radius: 7.5, mass: 2500 }),
    diving: one({ id: 'd', centre: [0, 380, 100], velocity: [0, -70, 25], radius: 7.5, mass: 2500 }),
    flatOut: one({ id: 'd', centre: [270, 100, 0], velocity: [-100, 0, 50], radius: 7.5, mass: 2500 }),
  };
  const right = airAvoidPoint({ position: [0, 100, 0], velocity: [50, 0, 0], other: [100, 100, 20], t: 2, altitude: 100, otherAltitude: 110 });
  const left = airAvoidPoint({ position: [0, 100, 0], velocity: [50, 0, 0], other: [100, 100, -20], t: 2, altitude: 120, otherAltitude: 110 });
  return { gate, runway, headOn, offset, late, opening, touching, urgency: u.urgency, best: u.best?.id ?? null, bestT: u.best?.t ?? null,
           right: right.point.map(v => +v.toFixed(3)), rightUntil: right.until, left: left.point.map(v => +v.toFixed(3)) };
}

/** Brief K item 4: the page's no-progress redeploy (INVENTION, ledger AI-101)
 *  measured per order. A follower 20 m behind a point that moves 1 m/s and
 *  holds pace never gets nearer: with one order object for the whole walk it
 *  is redeployed after 12 s; with a new order each second (the squad play's
 *  follow, the SAI's re-order) it never is. A bot that stands still under
 *  one order is still redeployed. */
function redeployScenario() {
  const run = ({ newOrderEvery = null, moving = true, seconds = 40 }) => {
    const bot = {
      position: [0, 0, 0], currentBehaviour: 'MoveTo', _bestGoalDist: null, _noProgress: 0, _needsRespawn: false,
      _distTo(p) { return Math.hypot(p[0] - this.position[0], p[2] - this.position[2]); },
      _nearestEnemyFlag: () => null,
    };
    let wp = { point: [0, 20], radius: 5 };
    let redeployAt = null;
    const dt = 1 / 30;
    for (let i = 0; i < seconds * 30; i++) {
      const t = i * dt;
      if (moving) { wp.point = [0, 20 + t]; bot.position = [0, 0, t]; }
      if (newOrderEvery && i % Math.round(newOrderEvery * 30) === 0) wp = { point: [...wp.point], radius: 5 };
      bot.waypoints = wp;
      updateObjectiveReadout(bot, dt);
      if (bot._needsRespawn && redeployAt === null) redeployAt = +t.toFixed(2);
    }
    return redeployAt;
  };
  return { oneOrder: run({}), newOrders: run({ newOrderEvery: 1 }), standing: run({ moving: false }) };
}

const results = {
  redeploy: redeployScenario(),
  airSpacing: airSpacingScenario(),
  strength: strengthScenario(),
  teleport: teleportScenario(),
  actionStatusFixture: actionStatusFixtureScenario(),
  actionStatus: actionStatusScenario(),
  searchBox: searchBoxScenario(),
  boatDecision: boatDecisionScenario(),
  vehicleFire: vehicleFireScenario(),
  antiAircraft: antiAircraftScenario(),
  planeFire: planeFireScenario(),
  frustum: (() => {
    // 0x08521cf0: a square frustum about the camera (aspect 1.0).
    const level = { f: [0, 0, 1], r: [1, 0, 0], u: [0, 1, 0] };
    const h = (deg) => deg * Math.PI / 360;
    const dir = (yawDeg, pitchDeg) => [Math.sin(yawDeg * Math.PI / 180) * Math.cos(pitchDeg * Math.PI / 180),
      Math.sin(pitchDeg * Math.PI / 180), Math.cos(yawDeg * Math.PI / 180) * Math.cos(pitchDeg * Math.PI / 180)];
    const t = (fov, yawDeg, pitchDeg) => inFrustum(level, 0, ...dir(yawDeg, pitchDeg), h(fov));
    return { below40inf: t(100, 0, -40), below40veh: t(75, 0, -40), behind: t(100, 180, 0), side30: t(75, 30, 0),
             yawOnlyBelow: inFrustum(null, 0, ...dir(0, -80), h(75)) };
  })(),
  water: waterMapScenario(),
  boatSpeed: (() => {
    // `BoatControl::speedControl` 0x0860cf40 underway: the factor table by
    // level (base 2) and angle, `simpleReg` on the speed, the damped rudder.
    const f = (level, deg) => boatSpeedControl({ angle: deg * Math.PI / 180, maxSpeed: 10, level }).factor;
    const open = [f(5, 10), f(5, 40), f(5, 60)];
    const oneClear = [f(3, 10), f(3, 30), f(3, 60)];
    const tight = [f(2, 1), f(2, 10), f(2, 20), f(2, 40)];
    const reg = [boatSpeedControl({ angle: 0, maxSpeed: 15.5, prevSpeed: 15 }).throttle,
                 boatSpeedControl({ angle: 0, maxSpeed: 15.5, prevSpeed: 16 }).throttle,
                 boatSpeedControl({ angle: 0, maxSpeed: 15.5, prevSpeed: 5 }).throttle];
    const r = boatSpeedControl({ angle: 0.2, maxSpeed: 10, yawRate: 0.5 });
    const rudder = +r.rudder.toFixed(6);
    const want = +(Math.sign(Math.sin(0.2) - 0.05) * Math.log10(9 * Math.abs(Math.sin(0.2) - 0.05) + 1)).toFixed(6);
    // The turn: above 3 m/s brake against the motion, at or below it push
    // with the motion; full rudder toward the target.
    const turnFast = boatControl({ forward: [0, -1], velocity: [0, -8], toTarget: [50, 0], maxSpeed: 10, prevThrottle: 0 });
    const turnSlow = boatControl({ forward: [0, -1], velocity: [0, -2], toTarget: [50, 0], maxSpeed: 10, prevThrottle: 0 });
    return { open, oneClear, tight, reg, rudder, want, turnFast: [turnFast.throttle, turnFast.steer],
             turnSlow: [turnSlow.throttle, turnSlow.steer] };
  })(),
  leftRamp: (() => {
    // The 15 s ramp keys on the hull the bot left, the candidates' `vehicleId`.
    const b = Object.create(BotController.prototype);
    b.vehicle = { id: 'hull-uuid:ShermanGunner', vehicleId: 'hull-uuid' };
    b.weapons = []; b._footWeapons = null; b._execInfantryResetControls = () => {};
    b.dismount(10);
    return b._leftVehicle;
  })(),
  fireArea: (() => {
    // `BBFire::calculateUrgency` 0x08563570: one factor F, 0.5 in range, the
    // area factor beyond it, applied to the strength and to the score.
    const w = [{ name: 'K98', maxRange: 100, minRange: 0, ammo: 10, strength: { Infantry: 4 } }];
    const score = (x, inside, targetInside = true) => scoreTargets({
      spotted: [{ id: 't', pos: [x, 0, 0], seen: true }], position: [0, 0, 0], weapons: w, now: 0,
      typeOf: () => 'Infantry', insideOrderedArea: inside,
      insideArea: () => targetInside,
    }).score;
    return { inRange: score(50, false) / score(50, true), beyond: score(110, false) / score(110, true),
             beyondBoth: score(110, false, false) / score(110, true) };
  })(),
  freeLevel: (() => {
    // `getLevel`: the largest aligned free block holding the point.
    const size = 64;
    const blocked = new Uint8Array(size * size).fill(CELL_FREE);
    blocked[40 * size + 40] = CELL_LAND;             // one blocked cell at (40, -40)
    const nav = { blocked, width: size, height: size, cellSize: 1 };
    return { onIt: freeLevel(nav, 40.5, -40.5), next: freeLevel(nav, 41.5, -40.5), far: freeLevel(nav, 5.5, -5.5),
             nearish: freeLevel(nav, 44.5, -44.5) };
  })(),
  medic: medicScenario(),
  security: securityScenario(),
  air: airScenario(),
  planeAim: planeAimScenario(),
  tankLaw: tankLawScenario(),
  change: changeScenario(),
  tickDt: WORLD_TICK_DT,
  aim: aimScenario(),
  friendly: friendlyScenario(),
  moveTo: moveToScenario(),
  captureRing: { narrow: captureRingScenario(5), wide: captureRingScenario(10), unset: captureRingScenario(null),
                 lifted: captureRingScenario(5, 4.1, STREET), outOfReach: captureRingScenario(5, 13.5, STREET),
                 footing: [footingAt(STREET, 0, 0), footingAt({ ...STREET, waterLevel: 1.4 }, 0, 0), footingAt({ ...STREET, waterLevel: 3 }, 0, 0),
                           footingAt({ ...STREET, waterLevel: null }, 0, 0), footingAt(FLAT, 0, 0)] },
  avoid: avoidScenario(),
  wedged: wedgedScenario(),
  steer: steerScenario(),
  look: lookScenario(),
};

// --- The stalemates (features/bot-stalemates) -------------------------------

function stalemateScenario() {
  // The single-shot trigger settles: a miss closing by less than 2 mm a tick
  // is the closest approach, inside the precision it fires.
  const settle = (() => {
    const st = {};
    return [3, 2, 1.2, 1.0, 0.999, 0.998].map(m => aiming.precisionHolds(m, 2, false, st));
  })();
  const outside = (() => {
    const st = {};
    return [6, 5.999, 5.998].map(m => aiming.precisionHolds(m, 2, false, st));
  })();
  // The approach's aim window in the hull's frame: a Sherman's -20 .. 5 deg
  // (20 up, 5 down), a target 12 deg below the horizon.
  const ctl = { cameraMinDeg: [-360, -20, 0], cameraMaxDeg: [360, 5, 0] };
  const pitched = deg => {
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), deg * Math.PI / 180);
    return { x: q.x, y: q.y, z: q.z, w: q.w };
  };
  const botAt = orientation => ({ position: [0, 0, 0], _aimOrigin: () => [0, 0, 0],
    vehicle: { controlInfo: ctl, drive: orientation ? { state: { orientation } } : null } });
  const down12 = [0, -Math.tan(12 * Math.PI / 180) * 100 - 1, -100];
  const up25 = [0, Math.tan(25 * Math.PI / 180) * 100 - 1, -100];
  const up11 = [0, Math.tan(11 * Math.PI / 180) * 45 - 1, -45];
  // The Change plan on foot (`BBPChange::createPlan` 0x0858b5c0, AI-138): a
  // hull's seat at the origin, its door 2 m to the side, a bot at d metres.
  const changePlan = (cand, at) => {
    const bot = { _changeResult: { best: { cand } }, vehicle: null, planBehaviour: null, currentPlan: [],
                  position: at, navGrid: null, _planIdle: () => [], vehicleCandidates: [cand] };
    const plan = planChange(bot, 0);
    const enter = plan.find(a => a.type === 'EnterVehicle');
    const presses = [];
    for (const z of [30, 12.6, 12.3, 2]) {
      bot.position = [0, 0, z];
      bot.enterRequest = null;
      execEnterVehicle(bot, enter);
      presses.push(!!bot.enterRequest);
    }
    return { types: plan.map(a => a.type), afterMove: plan.map(a => !!a.afterMove),
             walk: plan.find(a => a.waypoint)?.waypoint ?? null, presses };
  };
  const hull = { id: 'h:Lada', vehicleId: 'h', seatId: 'Lada', kind: 'ground', pos: [0, 0, 0], seatPos: [0, 0, 0],
                 entry: [2, 0], entryRadius: 2.3, hullYaw: 0 };
  const change = {
    near: changePlan(hull, [0, 0, 8]),
    far: changePlan(hull, [0, 0, 30]),
    // A sandbagged MG (`setUseNoPathfindingToGetToObject`) facing +z: walked
    // to from 12 m behind, Use only from behind it.
    gunBehind: changePlan({ ...hull, kind: 'gun', noPathfinding: true }, [0, 0, -8]),
    gunFront: (() => {
      const gun = { ...hull, kind: 'gun', noPathfinding: true };
      const bot = { position: [0, 0, 8], vehicle: null, vehicleCandidates: [gun], enterRequest: null };
      execEnterVehicle(bot, { vehicleId: gun.id, seatId: gun.seatId, behind: CHANGE.behindCos });
      return !!bot.enterRequest;
    })(),
    behind: [behindUnit(hull, [0, 0, -5]), behindUnit(hull, [2, 0, -5]), behindUnit(hull, [5, 0, 0]), behindUnit(hull, [0, 0, 5])],
    // A gun whose own cell is free on the map (as two of Bocage's are),
    // walked to from in front: the trace starts a soldier's radius past its
    // box, so the walk ends behind it, where Use is pressed.
    gunOpenCell: (() => {
      const size = 256;
      const nav = { blocked: new Uint8Array(size * size).fill(CELL_FREE), width: size, height: size, cellSize: 1 };
      const gun = { ...hull, kind: 'gun', noPathfinding: true, pos: [100, 0, -100], seatPos: [100, 0, -100], entry: [100, -100],
                    localBox: { min: [-1, 0, -2], max: [1, 2, 1.5] } };
      const bot = { _changeResult: { best: { cand: gun } }, vehicle: null, planBehaviour: null, currentPlan: [],
                    position: [100, 0, -80], navGrid: nav, _planIdle: () => [], vehicleCandidates: [gun], enterRequest: null };
      const plan = planChange(bot, 0);
      const walk = plan.find(a => a.waypoint)?.waypoint ?? null;
      // He stops inside the walk's arrival, on the side he came from.
      bot.position = walk ? [walk[0], 0, walk[2] + 0.98] : bot.position;
      execEnterVehicle(bot, plan.find(a => a.type === 'EnterVehicle'));
      return { walk, pressed: !!bot.enterRequest };
    })(),
    // A ship's seat object at the hull's origin, her deck 10.23 m over it
    // (the Hood's col1, AI-161): the walk ends 6.25 m off it in x/z, and from
    // there his origin (a metre over his feet) is 12.85 m from the seat, so
    // Use never comes, as retail's deck bots stand. Measured from his feet
    // the same spot was 11.99 m and seated him. A jeep's walk ends inside
    // 1.1 times its own radius.
    shipDeck: (() => {
      const ship = { ...hull, kind: 'ship', localBox: { min: [-15.8, -9, -131], max: [15.8, 49.7, 131] } };
      const bot = { _changeResult: { best: { cand: ship } }, vehicle: null, planBehaviour: null, currentPlan: [],
                    position: [-14.7, 10.23, -6.6], navGrid: null, _planIdle: () => [], vehicleCandidates: [ship], enterRequest: null };
      const plan = planChange(bot, 0);
      const walk = plan.find(a => a.waypoint);
      bot.position = [-6.25, 10.23, 0];
      execEnterVehicle(bot, plan.find(a => a.type === 'EnterVehicle'));
      const atStop = !!bot.enterRequest;
      bot.enterRequest = null;
      bot.position = [-4, 10.23, 0];
      execEnterVehicle(bot, plan.find(a => a.type === 'EnterVehicle'));
      return { arrive: walk?.arrive ?? null, atStop, closer: !!bot.enterRequest,
               jeep: +changeArrive({ localBox: { min: [-1, 0, -2], max: [1, 2, 2] } }).toFixed(3),
               boxless: changeArrive({}) };
    })(),
    // `isBailAllowed` 0x0855fd70 (AI-147): on a cell the soldier's map
    // blocks, a hull's crew may not get out and a fixed gun's may; on a free
    // cell, both may.
    bail: (() => {
      const size = 64;
      const nav = { blocked: new Uint8Array(size * size).fill(CELL_FREE), width: size, height: size, cellSize: 1 };
      nav.blocked[32 * size + 10] = CELL_OBJECT;                  // the cell at (10.5, -32.5)
      const at = [10.5, 0, -32.5], free = [20.5, 0, -32.5];
      return [bailAllowedAt(nav, at, { kind: 'tank' }), bailAllowedAt(nav, at, { kind: 'gun', noPathfinding: true }),
              bailAllowedAt(nav, free, { kind: 'tank' }), bailAllowedAt(null, at, { kind: 'tank' })];
    })(),
  };
  // The seat swap reaches a seat with no door of its own: the gun seat of an
  // M-109 whose driver's PCO has none (bot-units.js `doorless`).
  const swap = (() => {
    const unit = (seatId, isRoot, extra) => ({ id: `m:${seatId}`, vehicleId: 'm', seatId, isRoot, drives: isRoot,
      kind: 'tank', maxSpeed: isRoot ? 12 : 0, value: isRoot ? 20 : 5, weapons: [], strengths: {}, ...extra });
    const root = unit('M-109', true, { door: false });
    const gunner = unit('M-109_Gunner_PCO1', false, { door: true, doorless: [root] });
    const seats = [{ seatId: 'M-109', isRoot: true, door: false }, { seatId: 'M-109_Gunner_PCO1', isRoot: false, door: true }];
    gunner.seats = seats; root.seats = seats;
    const bot = { playerId: 'b', vehicle: { id: gunner.id, vehicleId: 'm', seatId: gunner.seatId, drives: false, kind: 'tank',
                                             seats, hullMaxSpeed: 12 },
                  vehicleCandidates: [gunner], waypoints: null, botSkill: 0.75, enterRequest: null,
                  _candidateFire: () => 0, _hasPlan: () => true };
    const withDoorless = urgencyChangeTeleport(bot, { mine: gunner, selfU: 1, split: [0.5, 0.5], driver: null, health: 1 });
    const without = urgencyChangeTeleport({ ...bot, vehicleCandidates: [{ ...gunner, doorless: [] }] },
                                          { mine: { ...gunner, doorless: [] }, selfU: 1, split: [0.5, 0.5], driver: null, health: 1 });
    return { to: withDoorless?.best?.cand?.seatId ?? null, teleport: !!withDoorless?.teleport, without: without?.best?.cand?.seatId ?? null };
  })();
  // The back-off for a target above the gun: 20 m up at 30 m.
  const tankBelow = { position: [0, 0, 30], _aimOrigin: () => [0, 2, 30], _nav: () => null,
    vehicle: { controlInfo: ctl } };
  const back = backOffGoal(tankBelow, [0, 21, 0], 225);
  // The garrison's gun rule (bot-mount.js `fixedAimable`): an enemy 200 m off
  // that nobody has spotted keeps a gun 'enemy' for the engine's law, and is
  // nothing to a bot whose order says `guns: 'engaged'`; a spotted one inside
  // the gun's 300 m counts for both, one at 400 m for the engine alone.
  const gunBot = (guns, spotted) => ({
    playerId: 'me', team: 1, position: [0, 0, 0], yaw: 0, weapons: [{ maxRange: 300 }],
    waypoints: guns ? { guns } : null,
    senses: { spottedEnemies: () => spotted.map(pos => ({ pos })) },
    world: { players: new Map([['foe', { team: 2, position: [0, 0, 200] }]]), armorOf: () => null },
    _nearestEnemyFlag: () => ({ position: [0, 0, 500] }),
  });
  const gunCand = { pos: [0, 0, 0], weapons: [{ maxRange: 300 }], yawLimits: null, hullYaw: 0 };
  const quietBot = (guns) => ({ ...gunBot(guns, []), world: { players: new Map(), armorOf: () => null } });
  const guns = {
    unseenEngine: fixedAimable(gunBot(null, []), gunCand),
    unseenEngaged: fixedAimable(gunBot('engaged', []), gunCand),
    spottedNear: [fixedAimable(gunBot(null, [[0, 0, 200]]), gunCand), fixedAimable(gunBot('engaged', [[0, 0, 200]]), gunCand)],
    spottedFar: [fixedAimable(gunBot(null, [[0, 0, 400]]), gunCand), fixedAimable(gunBot('engaged', [[0, 0, 400]]), gunCand)],
    quiet: [fixedAimable(quietBot(null), gunCand), fixedAimable(quietBot('engaged'), gunCand)],
    // Between a unit change and the next pass the bot holds no order: the
    // side's standing rule (`bot.gunsRule`) stands in, so the gun he weighs
    // seated is weighed as he weighed it on foot (BF1918's horse loop).
    unseenNoOrderEngaged: fixedAimable({ ...gunBot(null, []), gunsRule: 'engaged' }, gunCand),
    unseenNoOrderEngine: fixedAimable({ ...gunBot(null, []), gunsRule: null }, gunCand),
    // An order's own flag wins over the side's: a post (no `guns`) is the engine's.
    rule: [gunsRule({ waypoints: { guns: 'engaged' }, gunsRule: null }), gunsRule({ waypoints: { kind: 'WPPost' }, gunsRule: 'engaged' }),
           gunsRule({ waypoints: null, gunsRule: 'engaged' }), gunsRule({ waypoints: null })],
  };
  // A seated bot scores another hull's seat with the unit urgency it would
  // give it on foot (`calculateVehicleUrgency` 0x08583b10): x2.5 instead of
  // x4 on the move term when a bot already moves that hull, and age / 15
  // for a hull it left or that spawned within 15 s. Desert Combat's Pickups
  // looped without it (63 from the seat, 44 on foot).
  const seatedChange = (cand, leftAt = null) => {
    const now = 100;
    const mine = { id: 'A', vehicleId: 'A', pos: [0, 0, 0], seats: [{ isRoot: true, occupied: true }], value: 0 };
    const bot = {
      playerId: 'me', team: 1, position: [0, 0, 0], waypoints: null, navGrid: null,
      vehicleCandidates: [mine, cand], changedTarget: {}, _lastChangeAt: -100, _changeResult: null,
      _leftVehicle: leftAt === null ? null : { id: cand.vehicleId, at: leftAt },
      // A hull that stands still and fires nothing: staying is 0, so the
      // candidate's own score is what comes back.
      vehicle: { id: 'A', vehicleId: 'A', drives: true, maxSpeed: 0, kind: 'ground', template: 'Pickup' },
      world: { armorOf: () => null, occupiedDamageable: () => null },
      _fireStrengthOf: () => 0, _seatStrengths: () => ({}), _otherSeats: () => [], _myType: () => 'Infantry',
      _fixedAimable: () => true, _candidateFire: () => 0, _urgencyChangeTeleport: () => null,
      _insideOrderedArea: () => true,
    };
    urgencyChange(bot, 1, now);
    const best = bot._changeResult?.best ?? null;
    return best ? { id: best.id, u: best.u } : null;
  };
  const passenger = { id: 'Bp', vehicleId: 'B', pos: [0, 0, 10], maxSpeed: 25, value: 0, health: 1, kind: 'ground', seatFactor: 1 };
  const distF = Math.min(0.5, (CHANGE.searchRadius ** 2 - 100) / CHANGE.searchRadius ** 2) + 0.5;
  const seatedScore = {
    free: seatedChange({ ...passenger }),
    movedByBot: seatedChange({ ...passenger, movedByBot: true }),
    justLeft: seatedChange({ ...passenger }, 91),
    justSpawned: seatedChange({ ...passenger, spawnAge: 6 }),
    expect: {
      free: unitUrgency({ maxSpeed: 25 }) * distF,
      movedByBot: unitUrgency({ maxSpeed: 25, occupiedByBot: true }) * distF,
      justLeft: unitUrgency({ maxSpeed: 25, leftAge: 9 }) * distF,
      justSpawned: unitUrgency({ maxSpeed: 25, spawnAge: 6 }) * distF,
    },
  };
  return {
    settle, outside, guns, seatedScore,
    flatDown12: approachAimValid(botAt(null), down12),
    noseDown10Down12: approachAimValid(botAt(pitched(-10)), down12),
    flatUp11: approachAimValid(botAt(null), up11),
    flatUp25: approachAimValid(botAt(null), up25),
    change, swap,
    backDist: back ? Math.hypot(back[0], back[2]) : null,
  };
}

results.gunner = gunnerScenarios();
results.stalemate = stalemateScenario();
results.briefL = {
  soldier: soldierLawScenario(),
  yawWindow: yawWindowScenario(),
  correctAim: correctAimScenario(),
  aaWithCorrection: aaCorrectionRun(true),
  aaWithout: aaCorrectionRun(false),
  aaCrossWithCorrection: aaCorrectionRun(true, { start: [-400, 90, 150], vel: [55, 0, 0], seconds: 16 }),
  aaCrossWithout: aaCorrectionRun(false, { start: [-400, 90, 150], vel: [55, 0, 0], seconds: 16 }),
  senseReset: senseResetScenario(),
};

// AI-43: the engine heat of a unit and `airOverheatBail`.
{
  const { unitEngineHeat } = await import('./bot-mount.js');
  const { engineHeatInfluence } = await import('./bot-strength.js');
  // An `EngineHeat` stand-in: `step` is what `heatedEngine` recognises.
  const burn = (kind, heat) => unitEngineHeat({ kind, drive: { lawEngines: [{ heat: { heat, step() {} } }] } });
  results.engineHeat = {
    air: [burn('air', 0.5), burn('air', 1)], ground: burn('tank', 1), none: unitEngineHeat({ kind: 'air', drive: { lawEngines: [{}] } }),
    influence: [engineHeatInfluence(0.9), engineHeatInfluence(0.96), engineHeatInfluence(1)],
  };
}

// A guided launcher (`FixedGuidedMissileLauncher`: `BBFireGuided` /
// `BBPFireGuided`): the mode by its row, and the plan's aim, a straight look
// at the object and a trigger that waits for 2 deg once.
results.guided = (() => {
  const row = { behaviours: { MoveTo: 'MoveToFixed', Fire: 'FireGuided' } };
  // A launcher at the origin whose barrel points down -z.
  const node = { matrixWorld: { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] } };
  const bot = { vehicle: { kind: 'gun', row, manned: [{ node }] }, weapons: [], weaponIndex: 0 };
  const look = to => aiming.guidedLookAt(bot, to);
  const ahead = look([0, 100, -1000]);          // 5.7 deg above the barrel
  const near = look([0, 30, -1000]);            // 1.7 deg
  const state = {};
  const holds = [aiming.guidedHolds(ahead, state), aiming.guidedHolds(near, state), aiming.guidedHolds(ahead, state)];
  // The heat latch at the launcher's 0.8 / 0.7: holds at 0.8, still held at 0.75, free at 0.7.
  const cond = { latched: false };
  const heat = [0.5, 0.8, 0.75, 0.7, 0.75].map(h => aiming.GUIDED && weaponHeatHolds(cond, h, aiming.GUIDED.heatHigh, aiming.GUIDED.heatLow));
  // A harmless target (an enemy-manned hull that cannot hurt this one): the
  // plain large-bore rule scores it x 0.33, the guided one only keeps it
  // as the current target.
  const weapons = [{ name: 'missile', strength: { LightArmour: 7 }, minRange: 2, maxRange: 900, ammo: 4 }];
  const harmlessInfo = () => ({ type: 'LightArmour', air: false, table: {}, maxSpeed: 25, mobile: true, enemyManned: true,
    seats: [{ type: 'LightArmour', table: { HeavyArmour: 0 }, occupied: true }] });
  const score = o => scoreVehicleTargets({ position: [0, 0, 0], forward: [0, 0, -1], velocity: [0, 0, 0], weapons, now: 100,
    attackedBy: () => -1000, velocityOf: () => [0, 0, 0], infoOf: harmlessInfo, myType: 'HeavyArmour', myTable: unitTable(weapons),
    spotted: [], environment: [{ id: 'h', pos: [0, 0, -400] }], mode: 'largeBore', ...o });
  const harmless = {
    plain: score({}).score > 0, guidedNew: score({ guided: true }).targetId, guidedCurrent: score({ guided: true, currentTarget: 'h' }).targetId,
    ratio: score({ guided: true, currentTarget: 'h' }).score / score({}).score,
  };
  return {
    heat, harmless,
    mode: fireMode({ row, equipmentType: 17 }), plain: fireMode({ row: { behaviours: { Fire: 'FireLargeBore' } } }),
    dir: ahead.dir.map(v => +v.toFixed(6)), off: [ahead.off, near.off], time: ahead.time, holds,
    notGuided: aiming.guidedHolds({ valid: true, off: 0 }, {}),
    constants: aiming.GUIDED,
  };
})();

// A self-propelled gun's driver (ledger SPOT-16): the unit row, the urge
// A helm on a `BBMoveToFixed` row (the carriers' UnarmedBoat, 12) answers no MoveTo urgency whatever the order (ledger AI-202).
{
  const helm = row => ({ waypoints: { urgency: () => 1 }, position: [0, 0, 0], _pathRadius: () => 10, changedTarget: {}, _lastWaypointObject: null,
                         _fallbackWaypoint: () => null, vehicle: { drives: true, row: { behaviours: { MoveTo: row } } } });
  results.moveToFixedHelm = { fixed: urgencyMoveTo(helm('MoveToFixed'), 1), boat: urgencyMoveTo(helm('MoveTo'), 1) };
}
// curve, the hull-turn law and the back-off point.
results.artilleryDriver = {
  modes: [fireMode({ equipmentType: 14, drives: true }), fireMode({ equipmentType: 13 }), fireMode({ equipmentType: 0 })],
  drivers: [isArtilleryDriver({ equipmentType: 14, drives: true }), isArtilleryDriver({ equipmentType: 14, drives: false }),
            isArtilleryDriver({ equipmentType: 0, drives: true })],
  curves: [curveOf({ vehicle: { equipmentType: 14, drives: true } }, 'Fire')(10),
           curveOf({ vehicle: { equipmentType: 0, drives: true } }, 'Fire')(10)],
  turn: [
    tankTurnTowards({ angle: 0.5, speed: 0, tolerance: ARTILLERY_DRIVER.turnTolerance }),
    tankTurnTowards({ angle: 0.5, speed: 0.1, tolerance: ARTILLERY_DRIVER.turnTolerance }),
    tankTurnTowards({ angle: -2.0, speed: 0.9, tolerance: ARTILLERY_DRIVER.turnTolerance }),
    tankTurnTowards({ angle: -0.05, speed: 0, tolerance: ARTILLERY_DRIVER.turnTolerance }),
  ],
  back: backOffPoint({ position: [3, 7, 4], _nav: () => null }, [0, 0, 0], 25),
};

// The gravity a bot aims with is the round's own `gravityModifier`, 1.0 when
// undeclared, as the round flies (`groupBallistics`).
results.roundGravity = {
  rocket: groupBallistics({ stats: { velocity: 100, projectile: { kind: 'rocket', template: 'MLRSRocket' } } }).gravity,
  flatRocket: groupBallistics({ stats: { velocity: 150, projectile: { kind: 'rocket', gravity: 0 } } }).gravity,
  bomblet: groupBallistics({ stats: { velocity: 15, projectile: { kind: 'bullet', template: 'CBU87Prj' } } }).gravity,
  rifle: groupBallistics({ stats: { velocity: 1000, projectile: { kind: 'bullet', gravity: 0 } } }).gravity,
  shell: groupBallistics({ stats: { velocity: 250, projectile: { kind: 'shell' } } }).gravity,
  stale: groupBallistics({ stats: { velocity: 1000, projectile: 'barProjectile' } }).gravity,
};
// The Aimer's drag, `pi r^2 drag / mass` (ledger AI-146): DC's MLRS rocket
// (`mass 20`, `drag 1.0`) on a 1.5 m round, a bullet with no drag word, a
// round with no radius, one with a drag and no mass.
{
  const mlrs = { stats: { velocity: 72, projectile: { kind: 'rocket', mass: 20, drag: 1.0 } }, boundingRadius: 1.5 };
  const lead = drag => aiming.firingDirection({ rel: [0, 0, 300], speed: 72, gravity: -14.73, drag, indirect: true });
  const withDrag = lead(aimerDrag(mlrs)), without = lead(0);
  results.aimerDrag = {
    mlrs: aimerDrag(mlrs), ballistics: groupBallistics(mlrs).drag,
    bullet: aimerDrag({ stats: { projectile: { kind: 'bullet', gravity: 0 } }, boundingRadius: 0.05 }),
    noRadius: aimerDrag({ stats: { projectile: { mass: 20, drag: 1 } } }),
    noMass: aimerDrag({ stats: { projectile: { drag: 0.5 } }, boundingRadius: 1 }),
    pitch: [withDrag && Math.asin(withDrag.dir[1]), without && Math.asin(without.dir[1])],
    time: [withDrag?.time ?? null, without?.time ?? null],
  };
}

// `weaponTemplate.exitVelocity` / `useAimerOnly` (ledger AI-143).
{
  const { aimerOnlyHolds } = await import('./bot-aim.js');
  const group = { stats: { velocity: 100, projectile: { gravity: 1, kind: 'shell' } } };
  const node = new THREE.Object3D();                 // the barrel looks down -z
  node.updateMatrixWorld(true);
  const gunBot = weapon => ({ weapons: [weapon], weaponIndex: 0,
    vehicle: { kind: 'tank', groups: [{ ...group, node, muzzles: [node] }] } });
  const along = { valid: true, dir: [0, 0, -1] };
  const off = { valid: true, dir: [0, Math.sin(0.01), -Math.cos(0.01)] };
  results.exitVelocity = {
    // The template's own speed where it sets one, else the FireArms'.
    speeds: [groupBallistics(group, 600, { exitVelocity: 72 }).speed, groupBallistics(group, 600, { exitVelocity: 0 }).speed,
             groupBallistics(group, 600, null).speed, groupBallistics(group, 600, { exitVelocity: -5 }).speed],
    aimerOnly: [aimerOnlyHolds(gunBot({ useAimerOnly: true }), along), aimerOnlyHolds(gunBot({ useAimerOnly: true }), off),
                aimerOnlyHolds(gunBot({}), along), aimerOnlyHolds(gunBot({ useAimerOnly: true }), { valid: false, dir: [0, 0, -1] })],
  };
}

// The guided launcher's pins ride with the other mounted Fire rows'.
results.artilleryDriver.guided = results.guided;
process.stdout.write(JSON.stringify(results));
