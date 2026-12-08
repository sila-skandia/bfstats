// `viewer/bot-route.js predictObstacles` (a soldier's 5 s collision
// look-ahead, `BBAvoid::calculateUrgency` 0x0855c650, ledger AI-119) and the
// route's leg widenings (one search a tick, `extendRoute`) under node, for
// tests/test_bot_route.py. Prints one JSON object.

import {
  predictObstacles, ageObstacles, subSpheres2d, SOLDIER_AVOID, BOT_RADIUS,
  ensureRoute, extendRoute, popPassed, lookAhead, execInfantryMoveTo,
  newPathBudget, PATH_BUDGET_NODES, PATH_SEARCH_OVERDUE_TICKS,
} from './bot-route.js';
import { CELL_FREE, CELL_OBJECT } from './nav-map.js';
import { findLocalPath, beginLocalSearch, stepLocalSearch } from './nav-grid.js';

/** A soldier bot walking at `speed` along +z (yaw 0) from the origin. */
function walker(speed = 5) {
  return {
    vehicle: null, position: [0, 0, 0], yaw: 0, obstacles: [],
    route: { goal: [0, 100], points: [[0, 50]], coarse: [], failed: false },
    _player: () => ({ soldier: { speed, yaw: 0 } }),
    _radius: () => BOT_RADIUS,
  };
}
const body = (id, x, z, vx = 0, vz = 0, r = BOT_RADIUS) => ({ id, x, z, vx, vz, r });

const out = { lookAhead: SOLDIER_AVOID.lookAhead, maxSpeed: SOLDIER_AVOID.potentialObstacleMaxSpeed };

// A friend standing 8 m ahead: contact predicted in (8 - 2) / 5 = 1.2 s.
let b = walker();
out.stillAhead = { planted: predictObstacles(b, [body('p:a', 0, 8)]), obstacles: b.obstacles.map(o => [o.x, o.z, o.r]),
                   routeCleared: b.route === null };
// Planted once: the same body again adds nothing.
out.again = predictObstacles(b, [body('p:a', 0, 8)]);

// 30 m ahead is beyond 5 s x 5 m/s + 1 m.
b = walker();
out.beyondReach = predictObstacles(b, [body('p:a', 0, 30)]);

// 24 m ahead is inside it (contact at 4.4 s).
b = walker();
out.insideReach = predictObstacles(b, [body('p:a', 0, 24)]);

// A body walking the same way at the same speed: never closer.
b = walker();
out.pacing = predictObstacles(b, [body('p:a', 0, 8, 0, 5)]);

// A body crossing the path: predicted, but moving faster than the
// potential-obstacle speed (1.0, the `AIPathfinding` ctor), so no obstacle.
b = walker();
out.crossing = predictObstacles(b, [body('p:a', -6, 8, 5, 0)]);

// A moving body already touching: contact now (t = 0) plants it anyway.
b = walker();
out.touching = predictObstacles(b, [body('p:a', 0, 1.5, 3, 0)]);

// A standing bot does not predict anything.
b = walker(0);
out.standing = predictObstacles(b, [body('p:a', 0, 8)]);

// The cluster: a still hull 10 m ahead is hit; a still friend 20 m to its
// side (inside 5 x 5 + r of it) comes with it, one 40 m off does not.
b = walker();
out.cluster = {
  planted: predictObstacles(b, [body('h:tank', 0, 10, 0, 0, 3.5), body('p:near', 20, 10), body('p:far', 40, 10)]),
  ids: b.obstacles.map(o => o.id), tankRadius: b.obstacles.find(o => o.id === 'h:tank')?.r ?? null,
};

// In a hull the prediction is not the soldier's.
b = walker();
b.vehicle = { kind: 'tank' };
out.mounted = predictObstacles(b, [body('p:a', 0, 8)]);

// A hull's sub-spheres (`getSubSpheres2d` 0x085d64b0): a 3.5 x 7 m box is
// two spheres of 7 / 3 along its length; a square box one of its half
// diagonal; a hull with spheres is planted as one circle a sphere.
const tank = subSpheres2d({ min: [-1.75, 0, -3.5], max: [1.75, 2.5, 3.5] });
const crate = subSpheres2d({ min: [-1, 0, -1], max: [1, 2, 1] });
b = walker();
predictObstacles(b, [{ ...body('h:t', 0, 10, 0, 0, 3.9), spheres: [[0, 8.8], [0, 11.2]], sphereR: 7 / 3 }]);
out.subSpheres = {
  tank: { r: tank.r, points: tank.points }, crate: { r: crate.r, points: crate.points },
  planted: b.obstacles.map(o => [o.id, o.x, o.z, +o.r.toFixed(3)]),
};

// The soldier's circles go when he takes a hull; a contact circle stays.
b = walker();
predictObstacles(b, [body('p:a', 0, 8)]);
b.obstacles.push({ x: 0, z: 3, r: 1.5, age: 0 });
ageObstacles(b, 0.1);
const onFoot = b.obstacles.length;
b.vehicle = { kind: 'tank', vehicleId: 'hull-1' };
ageObstacles(b, 0.1);
out.mountDrops = { onFoot, mounted: b.obstacles.length, kept: b.obstacles.map(o => o.id ?? 'contact') };

// A hull planted before the plan chose it goes once the plan is to board it.
b = walker();
predictObstacles(b, [{ ...body('h:gun', 0, 8, 0, 0, 2), spheres: [[0, 8]], sphereR: 2 }, body('p:a', 3, 8)]);
const before = b.obstacles.map(o => o.id);
b.currentPlan = [{ type: 'InfanteryMoveTo' }];
b.currentPlan.vehicleId = 'gun:AA_Allies';
ageObstacles(b, 0.1);
out.boardTarget = { before, after: b.obstacles.map(o => o.id) };

// A slow walker (0.8 m/s, under the potential-obstacle speed 1.0) predicted
// in the way is planted as a still one is.
b = walker();
out.slowWalker = predictObstacles(b, [body('p:a', 0, 8, 0.8, 0)]);

// `updatePotentialObstacles` 0x0852d880: a planted body that moves faster
// than 1.0 x 1.2 m/s goes, one at 1.1 m/s stays; one no longer there goes;
// under 10 s old a planted body stays however far off, past it the 25.5 m
// rule drops it; a contact circle keeps the distance rule alone.
{
  const plantAt = (id, x, z) => { const w = walker(); predictObstacles(w, [body(id, x, z)]); return w; };
  let w = plantAt('p:a', 0, 8);
  ageObstacles(w, 0.1, [body('p:a', 0, 8, 2, 0)]);
  const walkedOn = w.obstacles.length;
  w = plantAt('p:a', 0, 8);
  ageObstacles(w, 0.1, [body('p:a', 0, 8, 1.1, 0)]);
  const ambling = w.obstacles.length;
  w = plantAt('p:a', 0, 8);
  ageObstacles(w, 0.1, []);
  const gone = w.obstacles.length;
  w = plantAt('p:a', 0, 8);
  w.position = [0, 0, 60];
  ageObstacles(w, 5, [body('p:a', 0, 8)]);
  const youngFar = w.obstacles.length;
  ageObstacles(w, 6, [body('p:a', 0, 8)]);
  const oldFar = w.obstacles.length;
  w = walker();
  w.obstacles.push({ x: 0, z: 3, r: 1.5, age: 0 });
  w.position = [0, 0, 60];
  ageObstacles(w, 0.1, []);
  out.dropRules = { walkedOn, ambling, gone, youngFar, oldFar, contactFar: w.obstacles.length };
}

// --- A route's first leg, widened one search a tick -------------------------
//
// A flat 200 m map of 1 m cells. The hull stands at cell (100, 100) and is
// ordered 20 m on, to (100, 120) -- under the two coarse cells, so the route
// is the one leg. A wall across row 110 runs from x = 0 to 157: the way round
// is its end, 58 cells over. The local search box is the start's cell +- the
// radius, `10 + rand * 14 + 1` plus 16 m a widening, so the base box and the
// first two widenings (at most 57 m) cannot reach the end of the wall and the
// third (at least 59 m) always does, whatever the draw.
function flatNav(size = 200) {
  const n = size * size;
  return { width: size, height: size, cellSize: 1, blocked: new Uint8Array(n).fill(CELL_FREE),
           heights: new Float32Array(n), normalY: new Float32Array(n).fill(1) };
}
const wallNav = flatNav();
for (let gx = 0; gx <= 157; gx++) wallNav.blocked[110 * wallNav.width + gx] = CELL_OBJECT;
// The same map with the goal walled in on every side: no widening reaches it.
const shutNav = flatNav();
for (let gz = 117; gz <= 123; gz++) {
  for (let gx = 97; gx <= 103; gx++) {
    if (Math.max(Math.abs(gx - 100), Math.abs(gz - 120)) === 3) shutNav.blocked[gz * shutNav.width + gx] = CELL_OBJECT;
  }
}
const cellCentre = (gx, gz) => [gx + 0.5, -(gz + 0.5)];

/** A driven hull on `nav` whose bot methods are the module's own functions. */
function hullBot(nav) {
  const [x, z] = cellCentre(100, 100);
  const bot = {
    position: [x, 0, z], vehicle: { kind: 'tank', drive: { state: { velocity: { x: 0, y: 0, z: 0 } } } },
    obstacles: [], route: null, _pathFailures: 0, _now: 0, moveForward: 0, moveStrafe: 0, steered: 0,
    _nav: () => nav, _radius: () => 3, _player: () => null, _trackObstruction: () => false,
    _ensureRoute: goal => ensureRoute(bot, goal), _extendRoute: () => extendRoute(bot),
    _popPassed: () => popPassed(bot), _lookAhead: () => lookAhead(bot),
    _steerToward: () => { bot.steered++; bot.moveForward = 1; },
  };
  return bot;
}

/** `execInfantryMoveTo` at 30 Hz for `ticks`: the first tick the hull was
 *  given a point, the first tick its route stood failed, the widest search. */
function driveTicks(nav, ticks = 90) {
  const bot = hullBot(nav);
  const [gx, gz] = cellCentre(100, 120);
  const action = { type: 'InfanteryMoveTo', waypoint: [gx, 0, gz], arrive: 3 };
  let steeredAt = null, failedAt = null, widest = 0;
  for (let t = 0; t < ticks; t++) {
    bot._now = t / 30;
    const before = bot.steered;
    execInfantryMoveTo(bot, action, 1 / 30);
    if (steeredAt === null && bot.steered > before) steeredAt = t;
    if (failedAt === null && bot.route?.failed) failedAt = t;
    widest = Math.max(widest, bot.route?.widen ?? 0);
  }
  return { steeredAt, failedAt, widest, pathFailures: bot._pathFailures,
           points: bot.route?.points?.length ?? 0, throttle: bot.moveForward };
}
out.firstLegWidening = driveTicks(wallNav);
out.goalWalledIn = driveTicks(shutNav);

// --- The search stepped in slices answers as the one-shot search does ------
//
// Round the wall's end: a box of 80 m reaches it. The one-shot search and
// the same search stepped 37 cells at a time must walk the same cells and
// hand back the same waypoints.
{
  const [fx, fz] = cellCentre(100, 100), [tx, tz] = cellCentre(100, 120);
  const one = { expanded: 0, searches: 0 };
  const whole = findLocalPath(wallNav, fx, fz, tx, tz, { radius: 80, stats: one });
  const sliced = { expanded: 0, searches: 0 };
  const s = beginLocalSearch(wallNav, fx, fz, tx, tz, { radius: 80, stats: sliced });
  let steps = 0, step;
  do { step = stepLocalSearch(s, 37); steps++; } while (!step.done);
  out.slicedSearch = { samePath: JSON.stringify(whole) === JSON.stringify(step.path), points: whole?.length ?? null,
                       expandedWhole: one.expanded, expandedSliced: sliced.expanded, steps };
}

// --- The tick's budget, shared by three hulls ------------------------------
//
// Three hulls on the walled-in map, every leg of which exhausts its box
// (about 2,300 cells), under a budget of 600 nodes a tick. The budget holds
// whatever the three want: no tick expands more than 600 cells, a hull whose
// search is mid-way stands deferred rather than failed, and every hull's
// first search still concludes (its route widens) within a few ticks.
function driveShared(nav, nodes = 600, ticks = 40) {
  const budget = newPathBudget(nodes);
  const bots = [0, 1, 2].map(() => hullBot(nav));
  for (const b of bots) b.pathBudget = budget;
  const [gx, gz] = cellCentre(100, 120);
  const action = { type: 'InfanteryMoveTo', waypoint: [gx, 0, gz], arrive: 3 };
  let maxExpanded = 0, maxExpandedCapped = 0, deferredSteps = 0, overdueTicks = 0, failedEarly = false;
  const firstWidenAt = [null, null, null];
  for (let t = 0; t < ticks; t++) {
    budget.begin();
    bots.forEach((bot, i) => {
      bot._now = t / 30;
      execInfantryMoveTo(bot, action, 1 / 30);
      if (firstWidenAt[i] === null && (bot.route?.widen ?? 0) >= 1) firstWidenAt[i] = t;
      if (firstWidenAt[i] === null && bot.route?.failed) failedEarly = true;
    });
    maxExpanded = Math.max(maxExpanded, budget.expanded);
    // The cap holds on every tick that served no overdue search whole.
    if (budget.overdue === 0) maxExpandedCapped = Math.max(maxExpandedCapped, budget.expanded); else overdueTicks++;
    deferredSteps += budget.deferred;
  }
  return { maxExpanded, maxExpandedCapped, overdueTicks, deferredSteps, firstWidenAt, failedEarly,
           standing: bots.map(b => !!b.route && !b.route.failed), throttles: bots.map(b => b.moveForward) };
}
out.sharedBudget = driveShared(shutNav);
out.budgetDefault = PATH_BUDGET_NODES;

// --- A search that stands too long is served whole ----------------------
//
// The same three hulls under a budget of 60 nodes a tick: no search (about
// 2,300 cells) can finish inside its shares, so once a search has stood
// `PATH_SEARCH_OVERDUE_TICKS` it is run to its end that tick, the budget
// notwithstanding: every hull's first search concludes within a few ticks
// of the cap, no route fails for want of a turn, and no hull stands
// deferred longer than the cap.
function driveStarved(nav, nodes = 60, ticks = 120) {
  const budget = newPathBudget(nodes);
  const bots = [0, 1, 2].map(() => hullBot(nav));
  for (const b of bots) b.pathBudget = budget;
  const [gx, gz] = cellCentre(100, 120);
  const action = { type: 'InfanteryMoveTo', waypoint: [gx, 0, gz], arrive: 3 };
  let overdue = 0, longestDeferred = 0, maxExpanded = 0;
  const deferredRun = [0, 0, 0];
  const firstWidenAt = [null, null, null];
  for (let t = 0; t < ticks; t++) {
    budget.begin();
    bots.forEach((bot, i) => {
      bot._now = t / 30;
      execInfantryMoveTo(bot, action, 1 / 30);
      if (bot.route?.deferred) { deferredRun[i]++; longestDeferred = Math.max(longestDeferred, deferredRun[i]); } else deferredRun[i] = 0;
      if (firstWidenAt[i] === null && (bot.route?.widen ?? 0) >= 1) firstWidenAt[i] = t;
    });
    overdue += budget.overdue;
    maxExpanded = Math.max(maxExpanded, budget.expanded);
  }
  return { overdue, longestDeferred, maxExpanded, firstWidenAt, maxTicks: PATH_SEARCH_OVERDUE_TICKS,
           failedEarly: bots.some(b => b.route?.failed && (b.route?.widen ?? 0) === 0 && b._pathFailures > 0 && firstWidenAt[bots.indexOf(b)] === null) };
}
out.starvedBudget = driveStarved(shutNav);

// A static Physical object (a fence 16 m long, 0.2 m thin, across x, 8 m ahead): planted as its sub-spheres, once; the
// bot standing in its box plants nothing (INVENTION `standsIn`). Its frame is the box in the object's heading.
{
  const fence = { id: 's:1', x: 0, z: 8, vx: 0, vz: 0, r: 8, sphereR: 0.2,
    spheres: Array.from({ length: 5 }, (_, k) => [-8 + (k + 1) * (16 / 6), 8]),
    frame: { cos: 1, sin: 0, min: [-8, 0, 7.9], max: [8, 2, 8.1] } };
  const f = walker();
  const planted = predictObstacles(f, [fence]);
  const inside = walker();
  inside.position = [0, 0, 8];
  out.staticFence = { planted, ids: f.obstacles.map(o => o.id), radius: f.obstacles[0]?.r, inside: predictObstacles(inside, [fence]) };
}

console.log(JSON.stringify(out));
