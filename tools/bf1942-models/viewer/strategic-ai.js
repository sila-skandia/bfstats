// The strategic AI (`SAI`) that runs over the strategic layer: split out of
// `strategic.js`, which re-exports it beside `strategic-layer.js`, the area
// data this reads.

import { INFANTRY_TYPE } from './strategic-layer.js';
import { captureReach, captureStandRadius } from './control-point-law.js';
import { LANDING, landingZonesOf, beachTarget, beachLandingOrder, strategicRoutes, vehicleGroupOf } from './doctrine-landing.js';
import { sCurveExact } from './bot-behaviours.js';

// ---------------------------------------------------------------------------
// The strategic AI itself: `dice::bf::ai::SAI`, read 2026-09-23
// (features/bf1942-ai-research-2026-09-21/bot-behaviours.md §7).
//
//  * `SAI::update` runs a strategic pass at most once per
//    `getSAIUpdateFrequency` seconds (default not in the corpus; 5 s here).
//  * `SAI::updateStates` 0x086348c0 fills a 48-float state array per side:
//    Ticket, ControlPoint, Time, StartTime (seconds since the strategy was
//    chosen), Attacks, Defences, NumberOfFriendly/Neutral/HostileAreas, the
//    flag counts (Flank, Base, Close, Centre, Remote, Route, Bridge, North,
//    West, South, East) with `Front*` variants for an owned area with a
//    hostile neighbour, Front, Safe, FrontNeutral, EnemyObject, UnReachable.
//  * `SAI::chooseStrategy` 0x08631cd0: every strategy's score is its
//    prerequisite (`StrategyPrerequisite::evaluate` 0x0863aa50: a Required
//    condition below zero kills it, Advisory ones sum, abort conditions only
//    count while active; `SCConstant::compare` 0x08639250 with Crisp +-1 or
//    Fuzzy signed distance); the active one is kept while every score ratio
//    stays inside 0.83 .. 1.2 and its TimeLimit has not passed (then 1.5x,
//    1.75x ...); otherwise a roulette over the positive scores picks.
//    Changing a strategy frees every bot.
//  * `AIStrategicArea::update` 0x0863d6d0 (read again 2026-12-08, ledger
//    AI-198): everything it counts comes from the side's and the neutral
//    information grids asked for the area's own centre box, p1 .. 2 p2 - p1.
//    Attack temperature (+0x9c[side]) = the `create` radius (+0x94) + the
//    sum of `security x Information+0x14` (the template's `basicTemp`: a
//    soldier 1, a Tiger 30) over EVERY object there, an empty vehicle too;
//    defence temperature (+0xa4[side]) = the radius + the same sum over the
//    objects that are not units. The viewer counts one per bot, no vehicle
//    (NOT the binary's, see below). Status: with a control point, from its
//    team and the status the area had (`StrategicLayer.updatePointStatus`);
//    without one, by who stands in the box (`updatePresenceOwner`). The
//    wanted strength is the enemy's (`wantedStrength` below, ledger AI-168). `updateTemperature` 0x0863e8b0 multiplies both
//    by the strategy's modifier for each flag under the area's status, then
//    Enemy / Front / Safe / Neutral. `calculateAttackValue` 0x0863e3f0 (read
//    again 2026-12-08): not owned (+0x70[side] != 0) with an owned
//    neighbour (vt+0x30 status 0) -> `(1 + X) * attackTemp`, X = +0xac[side]
//    = 0, then x1 with a hostile neighbour (status 1), else x1.5 with a
//    neutral one (status 2), else x1.25; minus `calculateAttackCost`
//    0x0863e490 (vt+0x28; `_attackValue`). No `setTakeable` test: an uncapturable enemy base next to an
//    owned area is a target, which is how DICE's Kharkov `finalPush` (Base
//    x10 when Hostile) is meant to play. `calculateDefenseNeed` 0x0863e360:
//    owned -> `(enemyStrength + attackTemp) * (2 - SCurve(X))` = x2, then
//    x1.5 with a hostile neighbour, else x1.25 with a neutral one.
//  * `SAI::distributeResources` 0x086329b0 splits free bots into attackers
//    and defenders by the strategy's Aggression. `distributeDefence`
//    0x08633320 runs before `distributeAttack` 0x08633c70, each over its own
//    pool, and neither stops at the wanted strength (read 2026-12-08, see
//    `_distribute`): `categoryDistributeDefence` 0x086333b0 keeps the needs
//    above 0.1 down to rank 2N and on while within 0.9x of the 2N-th, and
//    takes the first N; `categoryDistributeAttack` 0x08633d00 keeps the
//    values above 0.1 down to rank N and on to 2N while within 0.8x of the
//    N-th, and takes up to N + 1, the current targets first; a target first
//    collects to its wanted strength (`collectResources` 0x0863eb50), and
//    then every free bot of the pool goes, one at a time, to the target the
//    least filled (`collectAdditionalResources` 0x0863ee80 through vt+0x50,
//    over a heap) until none is left.
//  * `AIStrategicArea::orderNormalBot` 0x08640bd0 hands the bot a `WPMoveTo`
//    at the area's position (randomised inside 0.8 of its radius, 20 tries
//    for a valid point, else the order position) with radius `0.25 * area
//    radius + 2 * unit radius`, at least 5 (`WPMoveTo` ctor). `WPMoveTo::
//    getUrgency` 0x085374a0 on the last point: `clamp(d^2 / (4 R^2), 0.1, 1)
//    x 2` for a non-owned area, x1 owned and outside, 0 owned and inside;
//    arrived when `d^2 < 2 R^2`. `SAI::updateBotPositions` 0x08635bc0
//    re-orders an idle present bot every 20 s.
//
//  * The wanted strength, `AIStrategicArea::update` 0x0863d6d0 (+0xd4[side],
//    an integer; read 2026-11-13, ledger AI-168). Zeroed each pass
//    (0x0863d936). Every occupied unit the side's and the neutral grids
//    return in the area that the SAI calls an enemy (`ISAI` vt+0x2c; the
//    branches at 0x0863e035 and 0x0863e1b6) adds its unit plug-in's
//    strategic strength (`IPIUnit+0xc`, two floats: the template's
//    `setStrategicStrength 0|1` x the unit's health, `calculateStrengths`
//    0x085ec3c0), index 1 where the side owns the area and index 0 where it
//    does not (`sete` on the status at 0x0863e0fa / 0x0863e294), truncated
//    after every add (`fistpl` under a chop control word, 0x0863e124 /
//    0x0863e2be). Then, owned: `trunc((2 - SCurve(+0xac[side])) x max(1,
//    w))` (0x0863de2b..0x0863de89; 2.0 at 0x86c08c4), where +0xac[side]
//    (+0xb0 / +0xb4) is zeroed by the ctor 0x08643441 and written by nothing,
//    so the factor is 2. Not owned: `trunc((2 - SCurve(f)) x 1.25 x max(1,
//    w))` (0x0863dec3..0x0863df0b; 1.25 at 0x87023d0) with `f` = +0xb4[side],
//    the side's share of the battle strength in the area this pass:
//    `friendly / (friendly + enemy)`, 0 when both are 0 (0x0863dce2..
//    0x0863dd5c), each side's sum `security x (the six battle strengths
//    summed)` over its occupied units there. The same loop hands
//    `SampleHelper::addSample` 0x0862e0a0 each enemy's two vectors and
//    `EnemyStatistics::sample` 0x0862dfa0 stores the pass's sums (its blend
//    weight `n / (n + 1)` has n = +0x34, which nothing raises, so it keeps
//    only the latest pass); `SAI::updateStrategicObjects` 0x08631ae0 adds
//    them into SAI +0x104 / +0x13c, which nothing reads, and
//    `AreaAssignment` has no caller. So no kill or loss history enters: the
//    commander wants more where it KNOWS more enemy, and that is all.
//
// NOT the binary's, labelled: the temperatures count one per bot in the box
// (a soldier's `basicTemp` is 1), known to the side or not, and no vehicle,
// manned or empty, where the binary adds each object's `basicTemp` x the
// side's security of it. The area factor `X` is 0 as in the binary.

/** `SCConstant::compare`: Crisp gives +-1, Fuzzy the signed distance. */
export function compareCondition(cond, a, b = null) {
  const v = cond.value;
  const diff = b === null ? a : a - b;
  const crisp = cond.fuzzy === 'Crisp';
  switch (cond.op) {
    case 'Equal': case 'Difference':
      return crisp ? (diff === v ? 1 : -1) : -Math.abs(diff - v);
    case 'EqualGreater': case 'DifferenceGreater':
      return crisp ? (diff >= v ? 1 : -1) : diff - v;
    case 'EqualSmaller': case 'DifferenceSmaller':
      return crisp ? (diff <= v ? 1 : -1) : v - diff;
    case 'Quotient':
      if (!b) return crisp ? -1 : -1000;
      return crisp ? (a / b === v ? 1 : -1) : -Math.abs(a / b - v);
    case 'QuotientGreater':
      if (!b) return crisp ? 1 : 1000;
      return crisp ? (a / b >= v ? 1 : -1) : a / b - v;
    case 'QuotientSmaller':
      if (!b) return crisp ? -1 : -1000;
      return crisp ? (a / b <= v ? 1 : -1) : v - a / b;
    default:
      return 0;
  }
}

export const SAI = {
  /** Seconds between strategic passes: `AISettings` +0x28 = 2.0 (`reset`
   *  0x0848461a, no vanilla level sets it), read through vt+0x44 by
   *  `SAI::update` 0x086306d0 against the last pass (+0x1d8). */
  updateFrequency: 2.0,
  hysteresisLow: 0.83,
  hysteresisHigh: 1.2,
  candidateMin: 0.1,
  attackKeep: 0.8,
  defenceKeep: 0.9,
  /** `calculateAttackValue` 0x0863e3f0: x1.5 with a neutral neighbour (and
   *  no hostile one), x1.25 with neither; x1 with a hostile neighbour. */
  attackNeutralNeighbour: 1.5,
  attackQuietNeighbour: 1.25,
  /** `calculateAttackCost` 0x0863e490: 1.5 (0x86be4d0) - 0.5 (0x86b05e8) x
   *  the area factor +0xac[side], which is 0. */
  attackCostBase: 1.5,
  /** `calculateDefenseNeed` 0x0863e360: x1.5 with a hostile neighbour, else
   *  x1.25 with a neutral one. */
  defenceHostileNeighbour: 1.5,
  defenceNeutralNeighbour: 1.25,
  wantedNotOwned: 1.25,
  reorderIdle: 20.0,
  /** `SAI::updateBotPositions` 0x08635bc0: an arrived bot is re-ordered after
   *  20 s on foot, 35 s in a vehicle, while it sees fewer than 2 objects. */
  reorderMounted: 35.0,
  /** `orderAirBot` 0x08640810: ground + 75 m, radius at most 40, the
   *  WPAltitudeMoveTo's 120 m vertical band and 50 m clearance. */
  airOrderHeight: 75.0,
  airRadiusMax: 40.0,
  airVertical: 120.0,
  airClearance: 50.0,
  reorderSpottedMax: 2,
  randomizeFraction: 0.8,
  waypointRadiusFraction: 0.25,
  waypointRadiusMin: 5.0,
  unitRadius: 1.0,
  unitValue: 1.0,
  /** The soldier's `aiTemplatePlugIn.setStrategicStrength 0 1` / `1 1`
   *  (`Objects/Soldiers/Common/AI/Objects.con`): index 0 counts where the
   *  watching side does not own the area, index 1 where it does. */
  soldierStrategic: [1, 1],
  /** The soldier's six `setBattleStrength` values summed (4 + 2 + 1 + 0 + 0
   *  + 1), the weight of one soldier in an area's battle-strength share. */
  soldierStrength: 8.0,
  /** `AIStrategicArea::update`: 2.0 at 0x86c08c4, the `2 - SCurve(..)`. */
  wantedBase: 2.0,
};

/**
 * `AIStrategicArea::update` 0x0863d6d0, the wanted strength of one area for
 * one side (ledger AI-168). `enemies` are the occupied enemy units the side
 * knows in the area, each `{ strategic: [notOwned, owned], health }`;
 * `friendly` and `enemy` the two sides' battle strength there (security x
 * the unit's six strengths summed).
 */
export function wantedStrength(owned, enemies, friendly = 0, enemy = 0) {
  let w = 0;
  for (const u of enemies) {
    const s = (u.strategic ?? SAI.soldierStrategic)[owned ? 1 : 0] ?? 0;
    w = Math.trunc(w + s * (u.health ?? 1));
  }
  w = Math.max(1, w);
  if (owned) return Math.trunc((SAI.wantedBase - sCurveExact(0)) * w);
  const total = friendly + enemy;
  const share = total !== 0 ? friendly / total : 0;
  return Math.trunc((SAI.wantedBase - sCurveExact(share)) * SAI.wantedNotOwned * w);
}

export class StrategicAI {
  /**
   * @param {StrategicLayer} layer
   * @param {object} [opt]  `random`, `isWalkable(x, z)` (the infantry map),
   *   `unitOf(id)` -> `{ type, isWalkable, radius, pathRadius, mounted }`: the
   *   bot's unit, its search type (`Infantery`/`Tank`/`Car`), the test of its
   *   own search map, its bounding radius and its `getMaxPathPosRemovalDistance`;
   *   `spottedOf(id)` -> how many objects the bot sees;
   *   `sampleOf(id, toSide)` -> what side `toSide` holds of the unit bot `id`
   *   occupies, `{ strategic: [notOwned, owned], health, strength, security }`,
   *   or null when that side has no information of it (never in a frustum
   *   band of its bots, never heard). Without it every bot is a soldier
   *   known to everyone.
   */
  constructor(layer, { random = Math.random, isWalkable = null, unitOf = null, spottedOf = null, sampleOf = null } = {}) {
    this.layer = layer;
    this.random = random;
    this.isWalkable = isWalkable;
    this.unitOf = unitOf;
    this.spottedOf = spottedOf;
    this.sampleOf = sampleOf;
    /** The level's landing zones by name (`extras.ai.landingZones`), for the
     *  beach orders `_order` gives a landing craft. */
    this.zones = landingZonesOf(layer.ai);
    /** The alive map of the pass being distributed, for `_order`. */
    this._alive = null;
    this.time = 0;
    this.lastPass = -Infinity;
    /** Passes made: the spawner's group weights read the areas' temperatures only once there is one (bot-referee.js `groupWeight`). */
    this.passes = 0;
    /** Per side: the strategy container list and the active one. */
    this.sides = {};
    for (const side of [1, 2]) {
      this.sides[side] = {
        containers: layer.sideStrategies[side].map(s => ({ strategy: s, heat: 0, score: 0, chosenAt: 0, count: 1 })),
        active: null,
        states: new Map(),
        attacks: [],
        defences: [],
        /** The hold-only fallback holds the side (`_holdOnlyFallback`). */
        fallback: false,
      };
      if (this.sides[side].containers.length) this.sides[side].active = this.sides[side].containers[0];
    }
    /** Per area per side: temperatures and bookkeeping. */
    this.areaState = new Map();
    for (const a of layer.areas) {
      this.areaState.set(a, { 1: this._blankArea(a), 2: this._blankArea(a) });
    }
    /** Per bot id: { side, area, assignedTo, isAttack, orderedAt, waypoints }. */
    this.bots = new Map();
  }

  _blankArea(a) {
    return { attackTemp: a.radius, defenceTemp: a.radius, friendly: 0, enemy: 0, present: [], wanted: 1, isAttack: false, assigned: new Set(),
             known: [], friendlyStrength: 0, enemyStrength: 0 };
  }

  /** Register a bot (`{ id, side, position() }`) with the strategic layer. */
  addBot(id, side, positionOf) {
    this.bots.set(id, { id, side, positionOf, area: null, assignedTo: null, isAttack: false, orderedAt: -Infinity, waypoints: null, free: true, post: null, lastPost: null });
  }

  removeBot(id) {
    this.bots.delete(id);
  }

  /** A bot died: it is freed and its order dropped. */
  botDied(id) {
    const b = this.bots.get(id);
    if (!b) return;
    b.assignedTo = null; b.waypoints = null; b.free = true; b.area = null; b.post = null; b.lastPost = null;
  }

  /**
   * The bot's controlled object changed (`SAI::handleChangingBot`
   * 0x08631450 through `setBotHasChangedEquipment` 0x08635990): its
   * assignment is removed and it is free, so the next distribution orders it
   * as the unit it now is (`orderBot` 0x08640760 picks the air, fixed or
   * normal order by the unit).
   */
  botChangedUnit(id) {
    const b = this.bots.get(id);
    if (!b) return;
    b.assignedTo = null; b.waypoints = null; b.free = true;
    // A garrison post (doctrine-garrison.js) is given up with the rest; the
    // flag keeps him as its last guard, for the next pass.
    if (b.post) { b.lastPost = b.post; b.post = null; }
  }

  /** The order a bot currently holds, or null. */
  waypointsOf(id) {
    return this.bots.get(id)?.waypoints ?? null;
  }

  /**
   * One strategic tick. Cheap between passes; a full pass every
   * `updateFrequency` seconds. `livePositions` maps bot id -> [x, y, z] of
   * every alive bot (dead ones are skipped).
   */
  update(dt, alive) {
    this.time += dt;
    if (this.time - this.lastPass < SAI.updateFrequency) return;
    this.lastPass = this.time;
    this.beginPass(alive);
    for (const side of [1, 2]) this.sidePass(side, alive);
  }

  /**
   * The half of a pass both sides share: the flags bound to the areas and
   * each area's presence, owner, status and temperatures (`_updateAreas`).
   * `alive` is every alive bot of both sides. The strategic command
   * (doctrine.js) calls this and then `sidePass` per side, which is what
   * `update` does.
   */
  beginPass(alive) {
    this.passes++;
    this.layer.bindFlags(this.layer.flags);
    this._updateAreas(alive);
  }

  /**
   * One side's half of a pass: the states, the strategy, the temperatures
   * and the distribution of the side's bots in `alive`. A doctrine that
   * hands only some of its bots to the SAI (doctrine-squad.js: the squad
   * leaders) passes those alone; the areas were counted with everyone in
   * `beginPass`. `opts.garrison` is the garrison play's hook
   * (doctrine-garrison.js, INVENTION): see `_distribute`; the 'sai' doctrine
   * passes none, and without it nothing here changes.
   */
  sidePass(side, alive, opts = null) {
    this._updateStates(side);
    this._chooseStrategy(side);
    this._updateTemperatures(side);
    if (this._holdOnlyFallback(side)) return;
    this._distribute(side, alive, opts);
  }

  /**
   * INVENTION, labelled (features/bot-map-generation/no-live-strategy.md and
   * flag-binding.md; KNOBS.md "hold-only side"): on a GENERATED layer
   * (`ai.generated`, the marker the bake copies from `generated.json`), a side
   * the SAI can only order to hold, gives every bot the order a level with no
   * layer gives (bot-decision.js `fallbackWaypoint`: the nearest flag the side
   * does not hold), and goes back to the SAI at
   * the first pass where it can attack again. A side holds-only when its
   * strategy has no attack target (no area above `SAI.candidateMin`, or
   * NumberOfAttacks 0) while there is a flag for it to take:
   *
   *  - with no strategy scoring (the strategy kept): any capturable flag it
   *    does not hold, one the generator took out of play (`setTakeable
   *    <side> 0`, "unreachable" by the walk test) included. This is the
   *    rule's first form, unchanged (no-live-strategy.md).
   *  - with a live strategy: a capturable flag it does not hold in an area
   *    it may take, a flag in play. Counting the flags out of play here too
   *    took The Maze's sides at times (its flags `3` and `4` are out of
   *    play) and doubled its own-hand deaths over three seeds
   *    (flag-binding.md).
   *
   * A side that holds every such flag is defending, and is left to the SAI.
   *
   * Why: a generated layer copies DICE's strategy template unchanged and its
   * area graph from the walk test. Where a side's own areas touch no area it
   * could take (FHSW Edson's Ridge before the flag binding was put right,
   * `StrategicLayer.bindFlags`; The Fortress, whose Axis base links to no
   * area; Knife Championship, The Corridor and Omaturi Channel Cannon), the
   * SAI orders every bot to hold where it stands for the whole match. The
   * first form of the rule (2026-11-11) also asked for no strategy to score;
   * once the `ControlPoint` state counted as the engine counts it, strategies
   * came alive on those levels with still nothing to attack, and that clause
   * kept their sides at home (no-live-strategy.md, flag-binding.md).
   *
   * Why the attack-target clause: a side with a target is the SAI's to play,
   * live strategy or not. Without it the fallback took over The Maze for 56 %
   * (Axis) and 78 % (Allies) of the match and its kills fell from 68 to 29
   * in the census match; DC_Basrah_Nights' from 52 to 36.
   *
   * The engine has no such rule: `SAI::chooseStrategy` 0x08631cd0 keeps the
   * strategy it has when none scores (AI-38; ai-spec strategic.md section 3),
   * and a side with no attack target holds (`retainBot`). A layer DICE or a
   * mod team wrote is never touched: what the retail engine does there is
   * what it does.
   *
   * Sets `sides[side].fallback`; true when it holds, after releasing every
   * bot of the side (no order, no assignment, a garrison post given up to
   * `lastPost`) and clearing the side's targets. `StrategicCommand` then
   * drops the side's orders, whatever its doctrine.
   */
  _holdOnlyFallback(side) {
    const S = this.sides[side];
    const noTarget = (S.active?.strategy.attacks ?? 1) <= 0
      || !this.layer.areas.some(a => this._attackValue(a, side) > SAI.candidateMin);
    const live = S.containers.some(c => c.score > 0);
    const toTake = f => f.position && !f.uncapturable && f.team !== side;
    const on = !!this.layer.ai?.generated && S.containers.length > 0 && noTarget
      && (live
        // A live strategy: a flag in play it could take (an area it may take).
        ? this.layer.areas.some(a => this.layer.takeableBy(a, side) && a.controlPoints.some(toTake))
        // None scoring: any capturable flag it does not hold (the rule's first form).
        : this.layer.flags.some(toTake));
    S.fallback = on;
    if (!on) return false;
    S.attacks = [];
    S.defences = [];
    for (const b of this.bots.values()) {
      if (b.side !== side) continue;
      b.assignedTo = null; b.free = true; b.isAttack = false; b.waypoints = null;
      if (b.post) { b.lastPost = b.post; b.post = null; }
    }
    for (const [, st] of this.areaState) { st[side].assigned.clear(); st[side].isAttack = false; }
    return true;
  }

  // --- the area pass --------------------------------------------------------

  _updateAreas(alive) {
    for (const [, st] of this.areaState) {
      for (const side of [1, 2]) {
        const s = st[side];
        s.present = []; s.friendly = 0; s.enemy = 0;
        // The wanted strength's inputs (`wantedStrength`): the enemy units
        // the side knows here, and the two battle-strength sums.
        s.known = []; s.friendlyStrength = 0; s.enemyStrength = 0;
      }
    }
    for (const b of this.bots.values()) {
      if (!alive.has(b.id)) { b.area = null; continue; }
      const p = alive.get(b.id);
      // The bot's own area (the nearest, for a free bot's hold and the
      // arrived test) is the page's notion, kept.
      b.area = this.layer.areaAt(p[0], p[2]);
      // `AIStrategicArea::update` 0x0863d6d0 counts the side's and the
      // enemy's units in the area (the two counts its hold is decided by,
      // after the loops) over the objects the side and neutral grids return
      // there, skipping one whose Information type word has the air bit
      // (+4 & 0x10: the `testb $0x10,0x4(%ecx)` before each `inc`, at
      // 0x0863e182 and 0x0863e1e5), and then over each object's secondary objects
      // (`getFirstSecondaryObject` / `getSecondaryObject`, vt+0x80 at
      // 0x0863db67 and vt+0x78 at 0x0863dc73) with no such test. So a
      // plane's own seat never holds or contests an area, a gunner's seat of
      // it (a B17's) does; the strength sums take both (Brief R item 5,
      // ledger AI-127). The viewer counts bots: one in an aircraft's root
      // seat is left out of the count.
      const unit = this.unitOf?.(b.id) ?? null;
      // The unit as each side holds it. Its own side's information is real
      // (security 1); the other side's exists only once the unit has been in
      // a frustum band of one of its bots or heard (bot-sense.js
      // `SideKnowledge`, AI-75), and a side with none does not count it.
      const other = b.side === 1 ? 2 : 1;
      const own = this.sampleOf ? this.sampleOf(b.id, b.side) : null;
      const seen = this.sampleOf ? this.sampleOf(b.id, other) : { security: 1 };
      // The grids are asked for the area's own box, p1 .. 2 p2 - p1 (the
      // four `IAIInformationGrid` vt+0x1c calls at 0x0863d985..0x0863da58
      // with +0x10c and position + (position - +0x10c)): the centre box
      // `isInside` tests, each area for itself. Until 2026-12-08 the viewer
      // counted a bot into the one area `areaAt` gave (the box grown by the
      // create radius, else the NEAREST area anywhere), so an area with no
      // control point changed hands to whoever stood within its radius:
      // Berlin's RussianBaseExit (a 17 x 13 m box, radius 50) went to the
      // Axis from the street, and with it the Soviets' only way out (ledger
      // AI-198).
      for (const [area, st] of this.areaState) {
        if (!this.layer.isInside(area, p[0], p[2])) continue;
        if (!(unit?.air && unit?.root)) st[b.side].present.push(b.id);
        st[b.side].friendly += SAI.unitValue;
        st[other].enemy += SAI.unitValue;
        st[b.side].friendlyStrength += own?.strength ?? SAI.soldierStrength;
        if (seen) {
          st[other].known.push(seen);
          st[other].enemyStrength += (seen.security ?? 1) * (seen.strength ?? SAI.soldierStrength);
        }
      }
    }
    for (const [area, st] of this.areaState) {
      this.layer.updatePresenceOwner(area, st[1].present.length, st[2].present.length);
      this.layer.updatePointStatus(area);
    }
    for (const [area, st] of this.areaState) {
      for (const side of [1, 2]) {
        const s = st[side];
        s.status = this.layer.statusOf(area, side);
        const owned = s.status === 'Owned';
        s.attackTemp = s.friendly + s.enemy + area.radius;
        s.defenceTemp = area.radius;
        s.wanted = wantedStrength(owned, s.known, s.friendlyStrength, s.enemyStrength);
        // `calculateAttackCost`'s two inputs (0x0863e490): the strategic
        // statistics' second sum (`EnemyStatistics::sample` 0x0862dfa0 keeps
        // this pass's `SampleHelper` sums: +8 is strategic strength 1 x
        // health over the enemy units the side knows here, whatever the
        // status) and the side's share of the battle strength (+0xb4[side]).
        s.enemyStrategic = 0;
        for (const u of s.known) s.enemyStrategic += ((u.strategic ?? SAI.soldierStrategic)[1] ?? 0) * (u.health ?? 1);
        const total = s.friendlyStrength + s.enemyStrength;
        s.share = total !== 0 ? s.friendlyStrength / total : 0;
      }
    }
  }

  _hasNeighbourWithStatus(area, side, status) {
    for (const n of this.layer.neighboursOf(area)) {
      if (this.areaState.get(n)[side].status === status) return true;
    }
    return false;
  }

  _updateStates(side) {
    const S = this.sides[side];
    const other = side === 1 ? 2 : 1;
    const f = new Map(), e = new Map();
    const inc = (m, k, v = 1) => m.set(k, (m.get(k) ?? 0) + v);
    // `ControlPoint` (state slot 0x12). NOT the engine's count, kept. The
    // engine's is `IAIEnvironment` vt+0x94 for the side,
    // `BFEnvironment::getNumberOfControlPoints(team)` (0x085e4f80): the
    // control points in the object manager's vector whose team (+0x174) is
    // the side's, so no stand-in (a spawn group no point claims, a ship's
    // decks; strategic-layer.js `isStandIn`), and `SAI::updateStates` adds no
    // area type flag to it (read from the third-party decompile of the 1.61
    // Linux server and the Mac client). The page counts every world flag the
    // side holds, stand-ins with them, and (the flag loop below) each owned
    // area typed `ControlPoint` again. Either change moves the strategy a
    // generated layer's template chooses on every level that has stand-ins
    // or such areas: with both, DC_LostVillage lost a third of its captures
    // and Tunis 39 %; with the stand-ins alone out, Battle for Ortona lost
    // half its kills, three seeds each; DICE's four levels and every bar and
    // verdict measured on them move with the area term
    // (features/bot-map-generation/flag-binding.md, section 5). Its own
    // change, with the generator's template choice beside it: not made here.
    inc(f, 'ControlPoint', this.layer.flags.filter(fl => fl.team === side).length);
    inc(e, 'ControlPoint', this.layer.flags.filter(fl => fl.team === other).length);
    inc(f, 'Time', this.time);
    inc(f, 'StartTime', S.active ? this.time - S.active.chosenAt : 0);
    inc(f, 'Attacks', S.attacks.length);
    inc(f, 'Defences', S.defences.length);
    inc(f, 'Security', 1); inc(e, 'Security', 1);
    for (const area of this.layer.areas) {
      const st = this.areaState.get(area)[side];
      const hostileNb = this._hasNeighbourWithStatus(area, side, 'Hostile');
      if (st.status === 'Owned') {
        inc(f, 'NumberOfFriendlyAreas'); inc(e, 'NumberOfHostileAreas');
        if (hostileNb) { inc(f, 'Front'); inc(e, 'EnemyObject'); } else { inc(f, 'Safe'); inc(e, 'UnReachable'); }
      } else if (st.status === 'Hostile') {
        inc(f, 'NumberOfHostileAreas'); inc(e, 'NumberOfFriendlyAreas');
        if (this._hasNeighbourWithStatus(area, side, 'Owned')) { inc(e, 'Front'); inc(f, 'EnemyObject'); } else { inc(e, 'Safe'); inc(f, 'UnReachable'); }
      } else {
        inc(f, 'NumberOfNeutralAreas'); inc(e, 'NumberOfNeutralAreas');
        if (this._hasNeighbourWithStatus(area, side, 'Owned')) inc(f, 'FrontNeutral');
      }
      for (const flag of area.flags) {
        // NOT the engine's, kept: the type flag `ControlPoint` shares its name
        // with the state slot above, and so an owned area typed
        // `ControlPoint` adds one to the side's `ControlPoint` again; the
        // engine counts that type flag into no slot (see above for why it is
        // kept).
        // Flag counts are per ownership: an owned area with the flag counts
        // for the friendly array, a hostile one for the enemy's.
        const target = st.status === 'Owned' ? f : st.status === 'Hostile' ? e : null;
        if (target) {
          inc(target, flag);
          if (hostileNb || st.status === 'Hostile') inc(target, 'Front' + flag);
        }
      }
    }
    S.states = { friendly: f, enemy: e };
  }

  _evaluatePrerequisite(side, strategy, isActive) {
    const S = this.sides[side];
    const prereq = this.layer.prerequisites.get(strategy.prerequisite);
    if (!prereq) return 1;
    let sum = 0;
    for (const { name, weight } of prereq.conditions) {
      const cond = this.layer.conditions.get(name);
      if (!cond) continue;
      if (!isActive && cond.abort) continue;
      const arr = cond.subject === 'Enemy' ? S.states.enemy : S.states.friendly;
      const a = arr.get(cond.object) ?? 0;
      const v = compareCondition(cond, a) * (weight ?? 1);
      // `StrategyPrerequisite::evaluate` 0x0863aa50: a Required condition
      // that holds adds its value like any other (0x0863aafd); only a failing
      // one ends the sum at 0. Advisory-positive / -negative clip theirs.
      const strength = cond.strength[0] ?? 'Required';
      if (strength === 'Required' || strength === 'RequiredPositive') { if (v < 0) return 0; sum += v; }
      else if (strength === 'RequiredNegative') { if (v > 0) return 0; sum += v; }
      else if (strength === 'AdvisoryPositive') sum += Math.max(0, v);
      else if (strength === 'AdvisoryNegative') sum += Math.min(0, v);
      else sum += v;
    }
    return sum;
  }

  _chooseStrategy(side) {
    const S = this.sides[side];
    if (!S.containers.length) return;
    let significant = false;
    for (const c of S.containers) {
      c.score = Math.max(0, this._evaluatePrerequisite(side, c.strategy, c === S.active));
      const ratio = c.score > 0 ? c.heat / c.score : (c.heat > 0 ? Infinity : 1);
      if (ratio <= SAI.hysteresisLow || ratio >= SAI.hysteresisHigh) significant = true;
    }
    if (!significant && S.active) {
      const limit = (S.active.strategy.timeLimit ?? 1e9) * (2 - Math.pow(2, 1 - S.active.count));
      if (this.time - S.active.chosenAt < limit) return;
      S.active.count++;
    }
    let total = 0;
    for (const c of S.containers) { c.heat = c.score; total += Math.max(0, c.heat); }
    let chosen = S.active;
    if (total > 0) {
      let r = this.random() * total;
      for (const c of S.containers) { r -= Math.max(0, c.heat); chosen = c; if (r <= 0) break; }
    }
    if (chosen && chosen !== S.active) {
      S.active = chosen;
      chosen.chosenAt = this.time;
      chosen.count = 1;
      // A change frees every bot of the side (a garrison post too: `post` is
      // set only while a bot is posted, `lastPost` keeps the flag's guard).
      for (const b of this.bots.values()) {
        if (b.side !== side) continue;
        b.assignedTo = null; b.free = true;
        if (b.post) { b.lastPost = b.post; b.post = null; }
      }
      for (const [, st] of this.areaState) { st[side].assigned.clear(); st[side].isAttack = false; }
    }
  }

  _updateTemperatures(side) {
    const S = this.sides[side];
    const mods = S.active?.strategy.modifiers ?? [];
    for (const area of this.layer.areas) {
      const st = this.areaState.get(area)[side];
      let factor = 1;
      for (const m of mods) {
        const applies = m.owner === null || m.owner === undefined || m.owner === st.status;
        if (!applies) continue;
        if (area.flags.has(m.flag)) factor *= m.factor ?? 1;
        if (m.flag === 'Enemy' && st.status === 'Hostile') factor *= m.factor ?? 1;
        if (m.flag === 'Neutral' && st.status === 'Neutral') factor *= m.factor ?? 1;
        if (m.flag === 'Front' && st.status === 'Owned' && this._hasNeighbourWithStatus(area, side, 'Hostile')) factor *= m.factor ?? 1;
        if (m.flag === 'Safe' && st.status === 'Owned' && !this._hasNeighbourWithStatus(area, side, 'Hostile')) factor *= m.factor ?? 1;
      }
      st.attackTemp *= factor;
      st.defenceTemp *= factor;
    }
  }

  /**
   * `AIStrategicArea::calculateAttackValue` 0x0863e3f0 (see the header),
   * less `calculateAttackCost` 0x0863e490 (vt+0x28, subtracted on every
   * path at 0x0863e411..0x0863e41a): `(1.5 - 0.5 X) x S x (1 + share)`, X =
   * +0xac[side] = 0, S the strategic strength of the enemy the side knows
   * in the area, share the side's part of the battle strength there (1.5 at
   * 0x86be4d0, 0.5 at 0x86b05e8). An area held in strength costs more than
   * a small one is worth: 16 known soldiers in a radius-20 waypoint leave
   * 20 + 16 - 24 = 12 at best and nothing once the side has a third of the
   * strength there.
   */
  _attackValue(area, side) {
    const st = this.areaState.get(area)[side];
    const cost = SAI.attackCostBase * (st.enemyStrategic ?? 0) * (1 + (st.share ?? 0));
    if (st.status === 'Owned') return -cost;
    if (!this._hasNeighbourWithStatus(area, side, 'Owned')) return -cost;
    const v = st.attackTemp;
    if (this._hasNeighbourWithStatus(area, side, 'Hostile')) return v - cost;
    if (this._hasNeighbourWithStatus(area, side, 'Neutral')) return v * SAI.attackNeutralNeighbour - cost;
    return v * SAI.attackQuietNeighbour - cost;
  }

  /** `AIStrategicArea::calculateDefenseNeed` 0x0863e360: the enemy term is
   *  +0xc4[side], the enemy's battle strength in the area (`enemyStrength`). */
  _defenceNeed(area, side) {
    const st = this.areaState.get(area)[side];
    if (st.status !== 'Owned') return 0;
    let v = (st.enemyStrength + st.attackTemp) * (SAI.wantedBase - sCurveExact(0));
    if (this._hasNeighbourWithStatus(area, side, 'Hostile')) v *= SAI.defenceHostileNeighbour;
    else if (this._hasNeighbourWithStatus(area, side, 'Neutral')) v *= SAI.defenceNeutralNeighbour;
    return v;
  }

  /**
   * The distribution of one side's bots over its targets (`SAI::
   * updateDistribution` 0x08632180, read 2026-12-08). Free bots join the
   * attacker or defender pool (`distributeResources` 0x086329b0); then
   * `distributeDefence` 0x08633320 and `distributeAttack` 0x08633c70 each
   * pick their targets (`_defenceTargets`, `_attackTargets`) and hand out
   * their own pool:
   *
   *  - Attack: each target first books bots up to its wanted strength
   *    (`collectResources` 0x0863eb50 through vt+0x4c). One that books none
   *    and holds no more than 0.1 of what it wants gives its place to the
   *    next candidate (0x086342a0).
   *  - Both: every target then goes on a heap ordered by the share of its
   *    wanted strength it holds, and the least filled books one more bot
   *    (`collectAdditionalResources(1)` 0x0863ee80, vt+0x50, which has no
   *    wanted test) until no target can book one. So no free bot of the pool
   *    stays behind while there is a target.
   *  - Attack: bots still free open the kept candidates left over, to their
   *    wanted strength each (0x08634700).
   *
   * Until 2026-12-08 the viewer and the port stopped every target at its
   * wanted strength, which the binary does only on the first pass; the rest
   * held where they stood, at their own base, for the whole round (Kharkov,
   * Kursk: two thirds of a side at its main base after five minutes).
   *
   * A bot released from a target stays in its pool, free, for the same pass
   * to book again. A bot keeps its booking while its area is still a kept
   * candidate of its own kind; otherwise it is released (the binary's
   * `releaseAssignedResources` for the cut candidates, and on a status
   * change through `AIStrategicArea::update`'s changed flag).
   *
   * NOT the binary's: the attacker share's 1.2x re-roll (SAI +0x214..+0x216,
   * which frees the over-represented pool on the next pass) is not modelled;
   * the nearest free bot is booked rather than the strategic-route order of
   * the areas (+0x178[side]), and every unit can reach every area; each bot
   * counts one towards the strength it is booked for.
   *
   * `opts.garrison` (the garrison play, doctrine-garrison.js; INVENTION,
   * labelled at each branch): every free bot attacks whatever the strategy's
   * aggression; the strategy's defence targets are not collected; before the
   * collection `garrison.post({ sai, side, bots, alive })` posts at most one
   * bot on each flag it chooses (the record's `post`, not free, no SAI
   * order: the play gives the post its own).
   */
  _distribute(side, alive, opts = null) {
    const garrison = opts?.garrison ?? null;
    this._alive = alive;
    this._routeCache = null;
    const S = this.sides[side];
    const strategy = S.active?.strategy;
    const f = S.states.friendly;
    let aggression = strategy?.aggression ?? 0.5;
    if ((f.get('NumberOfFriendlyAreas') ?? 0) === 0) aggression = 1;
    else if ((f.get('NumberOfNeutralAreas') ?? 0) === 0 && (f.get('NumberOfHostileAreas') ?? 0) === 0) aggression = 0;
    const myBots = [...this.bots.values()].filter(b => b.side === side && alive.has(b.id));
    // Free bots split by aggression.
    let attackers = 0, defenders = 0;
    for (const b of myBots) if (!b.free) { if (b.isAttack) attackers++; else defenders++; }
    for (const b of myBots) {
      if (!b.free) continue;
      const total = attackers + defenders;
      // The garrison: a free bot attacks (its posts are its own).
      const attack = garrison ? true : total === 0 ? aggression >= 0.5
        : aggression > 0 && ((1 - aggression) <= 0 || attackers / total <= aggression);
      b.isAttack = attack;
      if (attack) attackers++; else defenders++;
    }
    const nAttacks = Math.max(0, strategy?.attacks ?? 1);
    // The garrison collects no defenders: one post a flag stands for them.
    const nDefences = garrison ? 0 : Math.max(0, strategy?.defences ?? 0);
    const defence = this._defenceTargets(side, nDefences);
    const attack = this._attackTargets(side, nAttacks);
    // Release a booking whose area is no longer a kept candidate of its kind.
    for (const b of myBots) {
      if (b.post && !b.free) continue;   // a garrison post: the play releases it
      if (!b.assignedTo) continue;
      const kept = b.isAttack ? attack.kept : defence.kept;
      if (!kept.includes(b.assignedTo)) { b.assignedTo = null; b.free = true; }
    }
    if (garrison) garrison.post({ sai: this, side, bots: myBots, alive });
    // Defence first: no first collection, straight to the heap.
    this._spread(defence.targets, side, false, myBots, alive);
    // Attack: the first collection, a target that books nothing gives way.
    const targets = attack.targets;
    const spare = attack.kept.filter(a => !targets.includes(a));
    for (let i = 0; i < targets.length; i++) {
      const area = targets[i];
      const satisfied = this._collect(area, side, true, myBots, alive);
      if (!satisfied && this._assignedPart(area, side, myBots) <= SAI.candidateMin) {
        if (spare.length) targets.push(spare.shift());
        targets.splice(i, 1);
        i--;
      }
    }
    this._spread(targets, side, true, myBots, alive);
    for (const area of spare) {
      if (!myBots.some(b => b.free && b.isAttack)) break;
      this._collect(area, side, true, myBots, alive);
    }
    S.attacks = targets;
    S.defences = defence.targets;
    for (const [area, st] of this.areaState) st[side].isAttack = targets.includes(area);
    // Free bots hold where they are (`retainBot`: an empty route = this
    // area), re-ordered every 20 s while idle: a pool with no target.
    for (const b of myBots) {
      if (!b.free) continue;
      if (this.time - b.orderedAt < SAI.reorderIdle) continue;
      const p = alive.get(b.id);
      const area = b.area ?? this.layer.nearestArea(p[0], p[2]);
      // A unit is not held in an area its group may not enter (a boat in
      // Midway's land `Base`: its order position is the world's corner).
      if (area && this._canReach(b, area)) this._order(b, area, side);
    }
    // INVENTION (`_captureRing`): a ring order whose bot found no route to
    // the flag is drawn again, now the engine's way.
    for (const b of myBots) {
      const o = b.waypoints;
      if (o?.captureFlag && b.ringless?.has(o.captureFlag)) this._order(b, o.area, side);
    }
    this._reorderArrived(myBots, side);
  }

  /**
   * `categoryDistributeDefence` 0x086333b0: the owned areas whose need is
   * above 0.1, highest first, kept down to rank 2N and on while within 0.9x
   * of the 2N-th; the first N are the targets. Nothing when N is 0
   * (`distributeDefence` 0x08633320).
   */
  _defenceTargets(side, n) {
    if (n <= 0) return { kept: [], targets: [] };
    const cands = this.layer.areas.map(a => ({ area: a, value: this._defenceNeed(a, side) }))
      .filter(c => c.value > SAI.candidateMin).sort((x, y) => y.value - x.value);
    let cut = cands.length, at2N = 0;
    for (let i = 0; i < cands.length; i++) {
      const rank = i + 1;
      if (rank === 2 * n) at2N = cands[i].value;
      else if (rank > 2 * n && cands[i].value < at2N * SAI.defenceKeep) { cut = i; break; }
    }
    const kept = cands.slice(0, cut).map(c => c.area);
    return { kept, targets: kept.slice(0, n) };
  }

  /**
   * `categoryDistributeAttack` 0x08633d00: the areas whose value is above
   * 0.1, highest first, kept down to rank N and on to rank 2N while within
   * 0.8x of the N-th. The targets are the kept areas already attacked, then
   * the rest in order, while there are no more than N of them: so N + 1 at
   * most (the list's size is tested before each add). Nothing when N is 0.
   */
  _attackTargets(side, n) {
    if (n <= 0) return { kept: [], targets: [] };
    const cands = this.layer.areas.map(a => ({ area: a, value: this._attackValue(a, side) }))
      .filter(c => c.value > SAI.candidateMin).sort((x, y) => y.value - x.value);
    let cut = cands.length, atN = 0;
    for (let i = 0; i < cands.length; i++) {
      const rank = i + 1;
      if (rank <= n) { atN = cands[i].value; continue; }
      if (rank > 2 * n || cands[i].value < atN * SAI.attackKeep) { cut = i; break; }
    }
    const kept = cands.slice(0, cut).map(c => c.area);
    const current = this.sides[side].attacks;
    const targets = [];
    for (const a of kept) if (targets.length <= n && current.includes(a)) targets.push(a);
    for (const a of kept) if (targets.length <= n && !targets.includes(a)) targets.push(a);
    return { kept, targets };
  }

  /** The share of its wanted strength a target holds
   *  (`getAssignedPartOfWantedStrength`). */
  _assignedPart(area, side, myBots) {
    const have = myBots.filter(b => b.assignedTo === area).length;
    return have / Math.max(1, this.areaState.get(area)[side].wanted);
  }

  /**
   * Whether the engine could hand `bot` an order into `area` (ledger AI-201):
   * `collectResources` 0x0863eb50 takes a bot only from an area that has a
   * route to the target for the bot's vehicle group (bit `1 << group` of the
   * route's word, written by `getDistances` 0x0863f530, which gives a target
   * that does not allow the group, `allowsSomeVehicleGroups` 0x08644d50, no
   * route at all and never expands through such an area). The group is the
   * level's `addVehicleToVehicleGroup` line for the unit's type index, its
   * seat's `setVehicle` row: Midway's land group is the tanks, the infantry,
   * the cars, so a soldier is never sent to a sea area, and its sea group
   * (the boats) is never sent to a land one. A unit of no group, or a level
   * with none, goes anywhere. Connectivity does not depend on the side, so
   * the routes are kept for the pass (`_routeCache`).
   */
  _canReach(b, area) {
    const ai = this.layer.ai;
    if (!ai?.vehicleGroups) return true;
    const typeIndex = this.unitOf?.(b.id)?.typeIndex;
    if (!Number.isInteger(typeIndex) || typeIndex < 0) return true;
    const group = vehicleGroupOf(ai, typeIndex);
    if (!group) return true;
    const cache = this._routeCache ??= new Map();
    const key = `${group}|${area.name}`;
    let routes = cache.get(key);
    if (!routes) { routes = strategicRoutes(this.layer, area, 1, { group }); cache.set(key, routes); }
    if (!routes.has(area)) return false;
    const p = this._alive?.get(b.id);
    const from = b.area ?? (p ? this.layer.nearestArea(p[0], p[2]) : null);
    return !from || routes.has(from);
  }

  /** The free bot of the pool nearest the area's order position, or null. */
  _nearestFree(area, attack, myBots, alive) {
    const centre = this.layer.orderPosition(area);
    let best = null, bestD = Infinity;
    for (const b of myBots) {
      if (!b.free || b.isAttack !== attack) continue;
      if (!this._canReach(b, area)) continue;
      const p = alive.get(b.id);
      const d = Math.hypot(p[0] - centre[0], p[2] - centre[1]);
      if (d < bestD) { bestD = d; best = b; }
    }
    return best;
  }

  _book(b, area, side) {
    this._order(b, area, side);
    b.free = false;
    b.assignedTo = area;
  }

  /** `collectResources` 0x0863eb50: book free bots of the pool until the
   *  area holds its wanted strength. True when it does. */
  _collect(area, side, attack, myBots, alive) {
    const wanted = this.areaState.get(area)[side].wanted;
    let have = myBots.filter(b => b.assignedTo === area).length;
    while (have < wanted) {
      const b = this._nearestFree(area, attack, myBots, alive);
      if (!b) break;
      this._book(b, area, side);
      have++;
    }
    return have >= wanted;
  }

  /** The heap loop of both category distributions: the least filled target
   *  books one more free bot of the pool (`collectAdditionalResources(1)`
   *  0x0863ee80) until none can. Ties go to the earlier target. */
  _spread(targets, side, attack, myBots, alive) {
    if (!targets.length) return;
    for (;;) {
      let best = null, bestPart = Infinity;
      for (const area of targets) {
        const part = this._assignedPart(area, side, myBots);
        if (part < bestPart) { bestPart = part; best = area; }
      }
      const b = this._nearestFree(best, attack, myBots, alive);
      if (!b) return;
      this._book(b, best, side);
    }
  }

  /**
   * `SAI::updateBotPositions` 0x08635bc0 (the assigned, attacker and
   * defender lists alike): a bot whose single-point order has arrived
   * (WPMoveTo +5) is ordered again into the area it holds once 20 s (on foot)
   * or 35 s (in a vehicle: `getControlledObject` != the soldier) have passed
   * since its last order, while it sees fewer than 2 objects and is present
   * in that area. A new random point moves it on.
   */
  _reorderArrived(myBots, side) {
    for (const b of myBots) {
      if (b.free || !b.assignedTo || !b.waypoints?.arrived) continue;
      const mounted = !!this.unitOf?.(b.id)?.mounted;
      if (this.time - b.orderedAt <= (mounted ? SAI.reorderMounted : SAI.reorderIdle)) continue;
      if ((this.spottedOf?.(b.id) ?? 0) >= SAI.reorderSpottedMax) continue;
      if (b.area !== b.assignedTo) continue;
      this._order(b, b.assignedTo, side);
    }
  }

  /**
   * `AIStrategicArea::orderNormalBot` 0x08640bd0 (no route: the bot is
   * ordered into this area directly). The point is `randomizePos(side, 0.8)`,
   * tried up to 20 times against the bot's OWN unit map (IAIPathfinding
   * vt+0x78 on the Mobile plug-in's map), else `getOrderPos(map, side)`. The
   * WPMoveTo radius is 0.25 x the side's radius + 2 x the unit's bounding
   * radius, at least 5 (`WPMoveTo` ctor 0x08537200).
   */
  _order(bot, area, side) {
    const unit = this.unitOf?.(bot.id) ?? null;
    if (unit?.air) return this._orderAir(bot, area, side, unit);
    const type = unit?.type ?? INFANTRY_TYPE;
    if (type === LANDING.unitType && this.zones.size) {
      const beach = this._orderBeach(bot, area, side, unit);
      if (beach) return beach;
    }
    const valid = unit?.isWalkable ?? this.isWalkable;
    const bounding = unit?.radius ?? SAI.unitRadius;
    const R = Math.max(SAI.waypointRadiusMin,
                       this.layer.sideRadius(area, side) * SAI.waypointRadiusFraction + 2 * bounding);
    // INVENTION (the capture ring, `_captureRing`): on foot, to a flag
    // narrower than this order's own arrival distance, the point is the flag.
    const ring = this._captureRing(bot, area, side, unit, R, valid);
    let point = ring?.point ?? null;
    for (let i = 0; !point && i < 20; i++) {
      const cand = this.layer.randomizePos(area, SAI.randomizeFraction, this.random);
      if (!valid || valid(cand[0], cand[1])) { point = cand; break; }
    }
    if (!point) point = this.layer.orderPosition(area, type, valid);
    const layer = this.layer;
    bot.orderedAt = this.time;
    bot.waypoints = {
      kind: 'WPMoveTo',
      area,
      point,
      // The plan's arrival radius (bot-plans.js `planMoveTo`): the engine's
      // R, or the ring's when the order is bound to a flag's.
      radius: ring ? ring.radius : R,
      /** The flag whose capture ring this order ends in, else null. */
      captureFlag: ring?.flag ?? null,
      /** The bot's routes to the ring's point keep failing (bot-decision.js
       *  `urgencyMoveTo`): it stops asking for this flag's ring, and the
       *  next pass draws its order again (`_distribute`). */
      noRoute() { if (ring) (bot.ringless ??= new Set()).add(ring.flag); },
      unitType: type,
      owned: () => layer.ownerOf(area) === side,
      /** Whether a point is in the ordered area: `AIStrategicArea::isInside`
       *  0x08641d40, the test `BBFire::calculateUrgency` (0x085639f3) and
       *  `WPMoveTo::getUrgency` make. */
      inside: (x, z) => layer.isInside(area, x, z),
      /**
       * `WPMoveTo::getUrgency` 0x085374a0 on the last point. R' = ceil(R) (`frndint` under
       * a round-up control word, 0x085374ce..0x085374df)
       * + the unit's `getMaxPathPosRemovalDistance` (Bot vt+0xf8,
       * `BotMain` 0x0852b780). Inside R' the order has arrived and asks for
       * nothing. Otherwise: x2 in an area the side does not hold (area
       * +0x70[side] is the side's status, 0 Owned / 1 Hostile / 2 Neutral by
       * `operator<<` 0x08489660); in a held one 0 inside its box, else x1 with the
       * side's radius taken off d^2. Arrived again when d^2 < 2 R'^2; the
       * urgency is clamp(d^2 / 4R'^2, 0.1, 1) x the factor.
       */
      urgency(x, z, pathRadius = SAI.unitRadius) {
        const Rr = Math.ceil(R) + pathRadius;
        const R2 = Rr * Rr;
        let d2 = (x - point[0]) ** 2 + (z - point[1]) ** 2;
        // INVENTION (`_captureRing`): while the flag is still to take, the
        // order has arrived only inside its ring, and between the ring and
        // R' it keeps the urgency the engine's order has at R' (0.25 x 2),
        // so the last metres are asked for as firmly as the approach was.
        // A ring the ground cut (`ring.cut`: the pole on a floor over the
        // street, or in a pit) is the exception: its urgency is the engine's
        // law with the ring's own radius where it has R',
        // clamp(d^2 / 4 r^2, 0.25, 1) x 2. Measured against R' those metres
        // asked 0.5 all the way in, under the Scout behaviour's 1.0 for an
        // enemy lost from sight, and a soldier who had seen one stood
        // between the ring and R' turning to and fro until shot (the lifted
        // shigaisen_B test level, seed 2, 27 s at 3.6 m from a 1.86 m ring).
        // A flat ring keeps R': with its own radius for every ring, the real
        // shigaisen_B at 16 a side went from 1.78 to 2.23 stuck seconds a
        // bot-minute over ten seeds, and Stalingrad's traces changed. Once
        // the side holds the flag the engine's rule below reads the same
        // point, and a bot in the ring is inside R'.
        if (ring?.wanted()) {
          const r2 = ring.radius * ring.radius;
          if (d2 < r2) { this.arrived = true; return 0; }
          this.arrived = false;
          return Math.min(1, Math.max(0.25, d2 / (4 * (ring.cut ? r2 : R2)))) * 2.0;
        }
        if (d2 < R2) { this.arrived = true; return 0; }
        let factor;
        if (!this.owned()) factor = 2.0;
        else if (layer.isInside(area, x, z)) { factor = 0; d2 = 0; }
        else { factor = 1.0; d2 -= layer.sideRadius(area, side) ** 2; }
        this.arrived = d2 < 2 * R2;
        return Math.min(1, Math.max(0.1, d2 / (4 * R2))) * factor;
      },
      arrived: false,
    };
    return bot.waypoints;
  }

  /**
   * INVENTION, labelled (the engine has no such rule; `orderNormalBot` and
   * `WPMoveTo::getUrgency` never read a control point's radius): a bot on
   * foot ordered to a flag ends inside its capture ring.
   *
   * The engine's order has arrived inside R' = ceil(R) + the path radius of
   * a random point of the area's box, R at least 5, so 6 m on foot at the
   * least. A capture counts a body inside the flag's own radius
   * (control-point-law.js). Where that radius is under R', even a point
   * drawn on the pole stops the bot outside the ring: at a 5 m flag
   * (Stalingrad's `Railroads`, seven of the community map shigaisen_B's
   * eight) bots stopped 5 to 7 m out, scouted there and took nothing but
   * what a route happened to cross. DICE's wider flags hide it.
   *
   * So for a soldier, when the area holds a control point that can change
   * hands, whose reach across the ground is under this order's R', and which
   * the side does not hold or is losing (the lose timer running, state 2),
   * the order's point is the flag itself (the nearest point of the bot's own
   * map inside the ring when the flag's cell is blocked, as the engine tests
   * its own draws) and it has arrived only within `captureStandRadius` of
   * the flag. Returns `{ flag, point, radius, cut, wanted() }`, or null and the
   * engine's order stands untouched: every flag at least R' wide on the
   * ground, a held flag, an area with no point, a flag no cell of the map
   * reaches.
   *
   * The ring is the 3D radius cut by the ground. A capture is measured in 3D
   * and an order across the ground, so where the unit knows the ground a
   * soldier stands on under the pole (`unit.groundAt`) the flag's reach is
   * what its radius leaves there, sqrt(r^2 - dy^2) (control-point-law.js
   * `captureReach`), and the stand radius is that less the body's metre once
   * the flat figure no longer fits (`captureStandRadius`). The community map
   * shigaisen_C stands its six 5 m flags on a floor 4.1 m over the street:
   * 2.8 m of reach, so a soldier must come within 1.8 m of the pole's foot,
   * and the engine's order stopped them 6 m out. A wide flag on a height is
   * narrow on the ground the same way (10 m, 8.5 m up: 5.3 m of reach).
   *
   * Two things keep a ring that cannot be stood in from being ordered. A
   * pole the ground does not reach: where the radius leaves less than a
   * body's width on the ground, or nothing, the engine's order stands. Two of
   * Stalingrad's three flags are on an upper floor, 13.5 m over the street;
   * bound to their rings, bots failed 31 routes in 300 s where they had
   * failed none, walked at the walls and were redeployed. And a valid cell
   * is not a route: a bot whose routes to the ring's point fail twice running
   * gives that flag's ring up for the match (`noRoute`, the record's
   * `ringless`) and is ordered again the engine's way on the next pass.
   *
   * Not a mounted bot: a hull's R' carries twice its bounding radius, which
   * is wider than most flags, and a ring is no promise of room for a hull at
   * the pole; it keeps the engine's order.
   */
  _captureRing(bot, area, side, unit, R, valid) {
    if (unit?.mounted) return null;
    const arrive = Math.ceil(R) + SAI.unitRadius;
    const wanted = flag => flag.team !== side || flag._cp?.state === 2;
    for (const flag of area.controlPoints) {
      if (!flag.position || flag.uncapturable || bot.ringless?.has(flag)) continue;
      if (!wanted(flag)) continue;
      const [fx, fz] = [flag.position[0], flag.position[2]];
      // The pole over (or under) the ground a soldier stands on at its foot.
      const ground = unit?.groundAt?.(fx, fz);
      const dy = Number.isFinite(ground) ? flag.position[1] - ground : 0;
      if (captureReach(flag, dy) >= arrive) continue;
      const stand = captureStandRadius(flag, dy);
      if (!(stand > 0)) continue;
      // The flag's own cell, else the nearest valid one on rings 1 m apart,
      // keeping at least 1 m of arrival radius about the point.
      let point = !valid || valid(fx, fz) ? [fx, fz] : null;
      let off = 0;
      for (let d = 1; !point && d <= stand - 1; d++) {
        for (let k = 0; !point && k < 8; k++) {
          const x = fx + d * Math.cos(k * Math.PI / 4), z = fz + d * Math.sin(k * Math.PI / 4);
          if (valid(x, z)) { point = [x, z]; off = d; }
        }
      }
      // `cut`: the ground left less than the flat figure (`_order`'s urgency).
      if (point) return { flag, point, radius: stand - off, cut: stand < captureStandRadius(flag), wanted: () => wanted(flag) };
    }
    return null;
  }

  /**
   * `orderNormalBot` 0x08640bd0 for a landing craft (the unit type
   * `LandingCraft`): the area's own beach when it uses a zone for the unit
   * with no route or already in it (`WPBeachLanding`), else the beach of
   * the first zone-using area on the engine's route to it, with the route's
   * points (`WPMoveToBeachLanding`); null when neither applies, and the
   * order is the ordinary `WPMoveTo`. doctrine-landing.js has the laws.
   */
  _orderBeach(bot, area, side, unit) {
    const p = this._alive?.get(bot.id);
    if (!p) return null;
    const target = beachTarget({ layer: this.layer, zones: this.zones, area, side, unit, x: p[0], z: p[2],
                                 ai: this.layer.ai, random: this.random, isValid: unit?.isWalkable ?? null });
    if (!target) return null;
    const order = beachLandingOrder({ target, area, side, layer: this.layer, isValid: unit?.isWalkable ?? null,
                                      random: this.random, zones: this.zones });
    if (!order) return null;
    bot.orderedAt = this.time;
    bot.waypoints = order;
    return order;
  }

  /**
   * `AIStrategicArea::orderAirBot` 0x08640810 (`orderBot` 0x08640760 sends
   * a unit whose information carries the air flag here): no random point,
   * the area's own position (vt+0xc) at the ground + 75 m, a
   * `WPAltitudeMoveTo(min(40, side radius), 120, 50, 2)` (0x08640982). Its
   * +0x14 (50) is the clearance `BBPGotoWaypoint3d::createPlan` 0x085b81e0
   * hands `BAPAMoveTo3d`. `WPAltitudeMoveTo::getUrgency` 0x08535610 on the
   * last point: 1 unless within the radius across and 120 m up or down, then
   * (dy^2 + d^2) / (r^2 + 120^2); it never marks the order arrived.
   */
  _orderAir(bot, area, side, unit) {
    const [x, z] = area.centre;
    const g = unit.groundAt ? unit.groundAt(x, z) : NaN;
    const point = [x, z];
    const y = (Number.isFinite(g) ? g : 0) + SAI.airOrderHeight;
    const R = Math.min(SAI.airRadiusMax, this.layer.sideRadius(area, side));
    const layer = this.layer;
    bot.orderedAt = this.time;
    bot.waypoints = {
      kind: 'WPAltitudeMoveTo',
      area,
      point,
      y,
      radius: R,
      clearance: SAI.airClearance,
      owned: () => layer.ownerOf(area) === side,
      inside: (x, z) => layer.isInside(area, x, z),
      urgency(px, pz, _pathRadius, py = y) {
        const d2 = (px - x) ** 2 + (pz - z) ** 2;
        const dy2 = (py - y) ** 2;
        const V = SAI.airVertical;
        if (R * R <= d2 || V * V <= dy2) return 1;
        return (dy2 + d2) / (R * R + V * V);
      },
      arrived: false,
    };
    return bot.waypoints;
  }
}
