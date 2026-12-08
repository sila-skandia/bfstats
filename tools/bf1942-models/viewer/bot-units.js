// The vehicles the page's bots can see and take: the referee's `units` layer
// (bot-referee.js) over the page's own vehicles.
//
// The Change behaviour (bot-vehicle.js) weighs every free door of every
// enterable unit the level ships AI data for (`vehicle-ai.json`); a bot that
// takes one holds a seat of the hull's one `VehicleInstance` exactly as the
// human does (`vehicle-instance.js`): its drive when it takes the root seat
// of a drivable hull, fed by its input word through `World.#vehicleTick`.
// Without the camera, the HUD or the cockpit -- those are the human's.

import * as THREE from 'three';
import { classifyRoot, surveyVehicle, seatYawLimits } from './seats.js';
import { buildNavMap, isWalkable, searchTypeMaps, OUTSIDE_MAP_MATERIAL } from './nav-grid.js';
import { craftTipped } from './doctrine-landing.js';
import { CHANGE } from './bot-vehicle.js';
import { mayEnterHull } from './vehicle-instance.js';
import { findEntryPoint, wantsSeat, SPAWN_SEAT_REACH_AI, SPAWN_STANDS } from './spawn-seat.js';
import { rowFor, rowFire, setRowsMod, botKind } from './bot-rows.js';
import { objectBlocker, restrictedExit } from './restricted-exit.js';

/** The body radius a land vehicle keeps on its map, and a plane's or ship's
 *  for its arrival circle (INVENTION). */
export const BOT_VEHICLE_RADIUS = 3.0;
export const BOT_VEHICLE_RADIUS_LARGE = 10.0;

/**
 * `env`:
 *  - `world()`, `referee()` (for its clock), `vehicles` (the VehicleRegistry);
 *  - `aiUrl()`: where `vehicle-ai.json` is;
 *  - `entryPoints()`: every door of every vehicle on the level, collected
 *    (the human's own `collectEntryPoints` list), and `recollect()`;
 *  - `currentRoot()`, `vehicleSpawnActive(node)`, `collider()`;
 *  - `localPlayerId`: the human's id, so a hull he drives is not "moved by a bot".
 */
export function createBotUnits(env) {
  const units = {
    /** Every vehicle's AI plug-in data (`extract_vehicle_ai.py`), by template. */
    ai: null,
    aiLoading: null,
    /** The land vehicles' map, built on first use. */
    navVehicle: null,
    /** The boats' and landing craft's maps, by name, built on first use. */
    navWater: new Map(),
    /** The maps built for a search type (`typeNav`), by search-map index. */
    navByMap: new Map(),
    candidateCache: { at: -1, list: [] },
    entriesCollectedAt: -Infinity,
  };
  const kinds = new Map();
  const spawnSeatIndex = { list: null, byDoor: new Map() };
  const seatSurveys = new WeakMap();
  const _entryWorld = new THREE.Vector3(), _seatWorld = new THREE.Vector3();
  const _exitPos = new THREE.Vector3(), _exitLocal = new THREE.Vector3(), _exitFwd = new THREE.Vector3();
  const _exitQuat = new THREE.Quaternion();
  const _up = new THREE.Vector3();
  const _quat = new THREE.Quaternion();
  const clock = () => env.referee()?.clock ?? 0;

  units.loadAi = () => {
    if (units.ai || units.aiLoading) return units.aiLoading;
    units.aiLoading = fetch(env.aiUrl())
      .then(r => (r.ok ? r.json() : null))
      .then(json => {
        units.ai = new Map();
        // The mod whose `AIbehaviours.con` rows the records' `equipmentType`
        // numbers index (bot-rows.js).
        units.aiMod = json?.mod ?? null;
        // The mod's `Game/AI/radio.con` rows, what its bots hear
        // (`extract_vehicle_ai.py` `radio_subscriptions`; bot-radio.js
        // `subscriptionsFrom`); null in a tree written before the key.
        units.aiRadio = Array.isArray(json?.radio) ? json.radio : null;
        // ...and its meshes' portal centres (`coverPortals`, extract_vehicle_ai.py
        // `cover_portals`): a cover object's doors and windows, by mesh name.
        units.aiCoverPortals = json?.coverPortals ?? null;
        // ...and each portal's plane (`coverPortalPlanes`, `portal_plane`): bot-portal.js.
        units.aiCoverPortalPlanes = json?.coverPortalPlanes ?? null;
        // ...and the row a bot on foot runs, for its modifier columns.
        setRowsMod(units.aiMod);
        for (const [name, info] of Object.entries(json?.vehicles ?? {})) units.ai.set(name.toLowerCase(), { name, ...info });
        return units.ai;
      })
      .catch(() => (units.ai = new Map()));
    return units.aiLoading;
  };

  /** Every object template that names a record: the record's own key and
   *  each seat's PlayerControlObject (`seatsAi` / `seats`), lower case. */
  let objectIndex = null, indexedFrom = null;
  const recordsByObject = () => {
    if (objectIndex && indexedFrom === units.ai) return objectIndex;
    objectIndex = new Map();
    indexedFrom = units.ai;
    for (const [key, rec] of units.ai ?? []) {
      objectIndex.set(key, rec);
      for (const pco of Object.keys(rec.seatsAi ?? rec.seats ?? {})) {
        const k = pco.toLowerCase();
        if (!objectIndex.has(k)) objectIndex.set(k, rec);
      }
    }
    return objectIndex;
  };

  /**
   * The AI record of a vehicle root node, or null when the game ships none.
   * The engine links an object to its AI by the object template's own
   * `ObjectTemplate.aiTemplate` line (`SimpleObject::SimpleObject` 0x081da0d0
   * reads the template's name at +0x40 and asks `AITemplateManager::
   * getTemplate` 0x0848a470 at 0x081da28f, AI-137), never by the folder the
   * record was extracted from: the node `flak38` is the PCO `flak38` of the
   * record `Flak_38`, whose AI template is `Flak38`. A hull that borrows
   * another's template (DC's `A10_B`) or shares a folder with other hulls
   * (DC Final's `OH-6`) has a record under its own name, which wins over
   * any record listing it as a seat. The name is tried as it
   * stands before an instance suffix is cut: DC Final's `Howitzer_155` is a
   * template whose own name ends in digits.
   */
  units.aiOf = node => {
    if (!units.ai) return null;
    const raw = String(node?.userData?.template ?? node?.userData?.control ?? node?.name ?? '').toLowerCase();
    const index = recordsByObject();
    return index.get(raw) ?? index.get(raw.replace(/_\d+$/, '')) ?? null;
  };

  /** A vehicle root's drive kind, surveyed once. */
  units.kindOf = node => {
    let kind = kinds.get(node);
    if (kind === undefined) {
      kind = classifyRoot ? classifyRoot(node) : null;
      kinds.set(node, kind ?? null);
    }
    return kind;
  };

  /** The land vehicles' map (`ai.addSearchMap Tank0 ...`), built on first use. */
  units.vehicleNav = () => {
    const world = env.world();
    if (units.navVehicle || !world) return units.navVehicle;
    const worldSize = world.extras?.worldSize || 2048;
    const sm = (world.extras?.ai?.searchMaps ?? []).find(m => /^Tank/i.test(m.name)) ?? null;
    const built = [...units.navByMap.values()].find(n => n && sm && n.searchMap === sm.name);
    if (built) return (units.navVehicle = built);
    const seeds = [];
    for (const spawn of world.extras?.objectSpawns ?? []) {
      if (spawn?.position) seeds.push([spawn.position[0], spawn.position[2]]);
    }
    for (const flag of world.flags ?? []) {
      for (const spawn of flag.spawns ?? []) if (spawn?.position) seeds.push([spawn.position[0], spawn.position[2]]);
    }
    const started = performance.now();
    units.navVehicle = buildNavMap(world.collider, worldSize, {
      waterLevel: world.collider?.waterLevel,
      waterDepth: sm?.waterDepth ?? 0.0,
      maxSlopeDeg: sm?.maxSlope ?? 30,
      brush: sm?.brush ?? 3.0,
      lowClip: sm?.lowClip ?? 0.3,
      hiClip: sm?.hiClip ?? 2.5,
      seeds,
      // The engine's painter blocks the outside-map material on a land map (AI-27).
      impassableMaterial: OUTSIDE_MAP_MATERIAL,
    });
    console.log(`[bots] vehicle nav map (${sm?.name ?? 'Tank defaults'}): ${(performance.now() - started).toFixed(0)} ms`);
    return units.navVehicle;
  };

  /** The boats' and landing craft's maps (`ai.addSearchMap Boat2 1 ...` /
   *  `LandingCraft3`), built on first use: the water at least the map's depth
   *  deep, the shore kept off by the brush. */
  units.waterNav = (name = 'Boat') => {
    const world = env.world();
    if (!world) return null;
    if (units.navWater.has(name)) return units.navWater.get(name);
    const maps = world.extras?.ai?.searchMaps ?? [];
    const re = new RegExp('^' + name, 'i');
    const sm = maps.find(m => re.test(m.name) && m.waterMap) ?? maps.find(m => re.test(m.name)) ?? null;
    if (!sm) { units.navWater.set(name, null); return null; }
    const built = [...units.navByMap.values()].find(n => n && n.searchMap === sm.name);
    if (built) { units.navWater.set(name, built); return built; }
    const worldSize = world.extras?.worldSize || 2048;
    const seeds = [];
    for (const spawn of world.extras?.objectSpawns ?? []) if (spawn?.position) seeds.push([spawn.position[0], spawn.position[2]]);
    const started = performance.now();
    const nav = buildNavMap(world.collider, worldSize, {
      waterLevel: world.collider?.waterLevel,
      waterMap: true,
      waterDepth: sm.waterDepth ?? 5.0,
      maxSlopeDeg: sm.maxSlope ?? 0,
      brush: sm.brush ?? 125.0,
      lowClip: sm.lowClip ?? 0.3,
      hiClip: sm.hiClip ?? 2.5,
      seeds,
    });
    console.log(`[bots] water nav map (${sm.name}): ${(performance.now() - started).toFixed(0)} ms`);
    units.navWater.set(name, nav);
    return nav;
  };

  /**
   * The search map a hull's root moves on when the Change test asks whether
   * it stands on its own map: a boat's `Boat2`, a landing craft's
   * `LandingCraft3` (the maps `mountRecord` gives a helm). Null for every
   * other kind: the engine applies the test to every mobile root that is not
   * an aircraft; every vanilla land root's own map is `Tank0`, jeeps
   * included (`vehicleNumber 0`, `typeNav` below, AI-118), and 6 of Wake's
   * Willys and 3 of El Alamein's land roots park off it, so the land test is
   * not applied yet.
   */
  units.ownMapOf = (node, kind = units.kindOf(node), ai = units.aiOf(node)) => {
    if (kind !== 'ship') return null;
    return units.waterNav(/lcvp|daihatsu|landing/i.test(ai?.name ?? '') ? 'LandingCraft' : 'Boat');
  };

  /**
   * The map of search type `vehicleNumber` (`aiTemplatePlugIn.vehicleNumber`,
   * `AITemplateMobile` +4): the type's own search map and strategic map
   * (`nav-baked.js searchTypeMaps`). The engine binds a unit to its map by
   * that number alone: `AIObjectMobile::init` 0x085d54b0 passes it to
   * `isVehicleUsed` / `isValidPosition`, and `BotMain::initPathfinding`
   * 0x0852a0d0 searches with it (the Mobile plug-in's template +4). So a
   * vanilla jeep (`vehicleNumber 0`) routes on the first search type (Tank0
   * on every vanilla level), not on `Car4`, which no vanilla unit names; the
   * XPack2 LVT4 and Schwimmwagen (4) route on the level's fifth type
   * (`Amphibius` where the level has one, `Car` elsewhere). `undefined`
   * when the level lists no search types (an older tree, or a level with no
   * `AI.con`): the caller keeps its own choice. Otherwise `{ nav, type }`,
   * `nav` null for a type with no map (the engine does no pathfinding).
   */
  units.typeNav = vehicleNumber => {
    const world = env.world();
    const sm = world?.collider?.searchMaps ?? null;
    if (!Array.isArray(sm?.index?.searchTypes)) return undefined;
    const t = searchTypeMaps(sm, vehicleNumber);
    if (!t) return undefined;
    if (!t.row) return { nav: null, type: t.type, row: null };
    const key = t.type.map;
    if (units.navByMap.has(key)) return { nav: units.navByMap.get(key), type: t.type, row: t.row };
    // The map a name-based builder already made for the same row is shared,
    // so a hull's map is one object whoever asked for it first.
    const same = [units.navVehicle, ...units.navWater.values()]
      .find(n => n && n.searchMap === t.row.name && n.source === 'baked');
    let nav = same ?? null;
    if (!nav) {
      const worldSize = world.extras?.worldSize || 2048;
      const seeds = [];
      for (const spawn of world.extras?.objectSpawns ?? []) if (spawn?.position) seeds.push([spawn.position[0], spawn.position[2]]);
      const r = t.row;
      const started = performance.now();
      nav = buildNavMap(world.collider, worldSize, {
        waterLevel: world.collider?.waterLevel, waterMap: !!r.waterMap,
        waterDepth: r.waterDepth, maxSlopeDeg: r.maxSlope, brush: r.brush,
        lowClip: r.lowClip, hiClip: r.hiClip, seeds, strategic: t.strategic ?? undefined,
        impassableMaterial: OUTSIDE_MAP_MATERIAL,
      });
      console.log(`[bots] ${t.type.name} nav map (${r.name}): ${(performance.now() - started).toFixed(0)} ms`);
    }
    units.navByMap.set(key, nav);
    // The water maps are also the name-keyed ones the landing orders and the
    // test hooks look up (`waterNav('Boat')`, `waterNav('LandingCraft')`).
    if (t.row.waterMap) {
      const name = /^LandingCraft/i.test(t.row.name) ? 'LandingCraft' : /^Boat/i.test(t.row.name) ? 'Boat' : null;
      if (name && !units.navWater.get(name)) units.navWater.set(name, nav);
    }
    return { nav, type: t.type, row: t.row };
  };

  /** Who holds a seat, human or bot: the hull's instance answers. */
  units.seatHolder = (node, seatId) => env.vehicles.holder(node, seatId);
  units.driverOf = node => env.vehicles.driverOf(node);
  /** The hull's team, its crew's side (0: nobody aboard). */
  units.hullTeam = node => env.vehicles.teamOf?.(node) ?? 0;

  /**
   * A hull's local bounding box, `{ min, max }` in its own frame, measured
   * once over its meshes (`AIObjectPhysical::getLocalBoundingBox`
   * 0x085d6820, the box `BBChange::runwayClear` 0x0855f850 and
   * `BBAvoid::calculateUrgency` 0x0855c650 read). The viewer's node frame
   * has z negated from the engine's; the extents are the same.
   */
  const localBoxes = new WeakMap();
  const _inv = new THREE.Matrix4();
  const _m = new THREE.Matrix4();
  const _b = new THREE.Box3();
  units.localBox = node => {
    let box = localBoxes.get(node);
    if (box) return box;
    node.updateWorldMatrix(true, true);
    _inv.copy(node.matrixWorld).invert();
    const out = new THREE.Box3();
    node.traverse(o => {
      const g = o.isMesh ? o.geometry : null;
      if (!g) return;
      // A round's template mesh (`userData.projectileMesh`: the shell, bomb
      // or beam the exporter parks on the gun that fires it) is the weapon's
      // round, not the hull's body. GCMOD's gunships carry a
      // `LaserSightProjectile` beam 9.2 km long: with it in the box the hull
      // read 4.6 km in radius, every soldier on the level predicted a
      // collision with it, and each planted its 587 sub-spheres (GC_BCanyon,
      // 2026-11-12: a 20 s match did not finish in seven minutes).
      for (let a = o; a && a !== node; a = a.parent) if (a.userData?.projectileMesh) return;
      if (!g.boundingBox) g.computeBoundingBox();
      if (!g.boundingBox || g.boundingBox.isEmpty()) return;
      _b.copy(g.boundingBox).applyMatrix4(_m.multiplyMatrices(_inv, o.matrixWorld));
      out.union(_b);
    });
    box = out.isEmpty() ? { min: [-2, 0, -3], max: [2, 2, 3] }
      : { min: [out.min.x, out.min.y, out.min.z], max: [out.max.x, out.max.y, out.max.z] };
    localBoxes.set(node, box);
    return box;
  };

  /** Each hull's seat survey (static per node): its seats, their nodes and doors. */
  function surveyOf(node) {
    let survey = seatSurveys.get(node);
    if (!survey) { survey = surveyVehicle(node); seatSurveys.set(node, survey); }
    return survey;
  }

  /** A seat's traverse limits. */
  units.seatYawLimits = (node, seatId) => seatYawLimits(surveyOf(node).seats.get(seatId));

  /** The candidate of one seat of a hull, its door-less seats included. */
  units.seatCandidate = (vehicleId, seatId) => {
    const list = units.candidates();
    const hull = list.filter(c => c.vehicleId === vehicleId);
    return hull.find(c => c.seatId === seatId) ?? hull[0]?.doorless?.find(c => c.seatId === seatId) ?? null;
  };

  /**
   * The gun seat of a self-propelled gun's hull (AI type 14, `ArtilleryDriver`:
   * the Priest, the Wespe, XPack2's Flakpanzer), or null for any other unit.
   * `BBFireArtilleryDriver::calculateUrgency` 0x0856a650 and `BBPFire2dDriver::
   * createPlan` 0x08596fa0 both take the root's first secondary object
   * (`getFirstSecondaryObject`, IAIObject vt+0x80, then vt+0x58 for the
   * bot's side) and score, aim and range from it (ledger SPOT-16). Here that
   * is the first seat the template marks `secondary`, in the order the
   * extractor kept (`Objects.con`'s; INFERRED: the vanilla and expansion
   * hulls have one). Its AI weapons (the table is theirs), ControlInfo (the
   * camera window `validateCameraDirectionPitch` / `Yaw` read), the rig's
   * traverse and its Armament's anti-aircraft word.
   */
  function artilleryGunSeat(node, ai) {
    // The row whose Fire is `BBFireDriver`: vanilla's 14 `ArtilleryDriver`,
    // BF1918's 7 `Artillery`, EoD's 20 `AmphibiousArty` too (bot-rows.js).
    const row = rowFor({ mod: units.aiMod, equipment: ai?.equipment, equipmentType: ai?.equipmentType });
    if (row ? rowFire(row) !== 'FireDriver' : ai?.equipmentType !== 14) return null;
    const entry = Object.entries(ai.seatsAi ?? {}).find(([, s]) => s?.secondary);
    if (!entry) return null;
    const [seatId, s] = entry;
    const weapons = Object.entries(s.aiWeapons ?? {}).map(([name, w]) => ({ ...w, name }));
    return { seatId, weapons, controlInfo: s.controlInfo ?? null, yawLimits: units.seatYawLimits(node, seatId),
             antiAircraft: !!s.isAntiAircraft };
  }

  /**
   * The seats a bot may take right now (`BBChange`'s environment list): every
   * door of every enterable unit with AI data -- a land vehicle's driver seat,
   * its gunner and passenger seats, a fixed gun -- with the seat's own AI
   * numbers (`vehicle-ai.json` `seatsAi`): the guns it reaches, its strategic
   * strength, and the hull's `maxSpeed` when the seat drives or rides a driven
   * hull. Rebuilt twice a second and shared by every bot (the engine's
   * environment query, INVENTION radius).
   */
  units.candidates = () => {
    const now = clock();
    if (now - units.candidateCache.at < 0.5) return units.candidateCache.list;
    // The vehicles land after the bots do, and respawn later: the door list
    // is recollected while empty and every ten seconds.
    let entryPoints = env.entryPoints(false);
    if (!entryPoints || ((!entryPoints.length || now - units.entriesCollectedAt > 10) && env.currentRoot())) {
      entryPoints = env.entryPoints(true);
      units.entriesCollectedAt = now;
    }
    const list = [];
    const collider = env.collider();
    const world = env.world();
    if (entryPoints && units.ai) {
      const byNode = new Map();
      for (const e of entryPoints) {
        if (!byNode.has(e.vehicle)) byNode.set(e.vehicle, []);
        byNode.get(e.vehicle).push(e);
      }
      for (const [node, doors] of byNode) {
        if (!env.vehicleSpawnActive(node)) continue;
        const ai = units.aiOf(node);
        if (!ai) continue;
        // An aircraft by its AI template, not its engines (bot-rows.js `botKind`).
        const kind = botKind(units.kindOf(node), ai);
        if (!['ground', 'tank', 'gun', 'air', 'ship'].includes(kind)) continue;
        const owner = collider?.statics?.ownerOf(node) ?? -1;
        const damage = world?.vehicleDamage?.get(owner) ?? null;
        if (damage?.destroyed) continue;
        node.getWorldPosition(_entryWorld);
        const pos = [_entryWorld.x, _entryWorld.y, _entryWorld.z];
        _up.set(0, 1, 0).applyQuaternion(node.getWorldQuaternion(_quat));
        // `BBChange::isUpsideDown` 0x0855fcf0: the hull's up (its matrix row
        // +0x10) against the ground normal under it (environment vt+0xa8 at
        // its x, z), refused below cos 45 deg, the 0.7071 the caller pushes
        // (0x0855f2ad, 0x0855f606; ledger AI-44, whose 0.6914 is corrected).
        // The normal is `BFEnvironment::getNormal` 0x085e50e0, which is
        // `terrainBase` (0x087435f0) vt+0x50, `PatchTerrain::getNormal`
        // 0x083d6b30: the heightmap's, statics ignored, so a level hull on a
        // stone bridge over a steep bank reads as upside down (as in retail).
        // Both callers skip an aircraft: the candidate test runs only on a
        // unit with a Mobile plug-in (+0x2c, 0x0855ed0c) that is neither
        // ITAir (0x10) nor ITSoldier (0x400000, 0x0855ed16..0x0855ed25), and
        // the own-unit test is skipped for ITAir equipment (0x0855e7a6). A
        // fixed gun (no Mobile plug-in, `mobile: kind !== 'gun'` below) is
        // never tested. Both frames agree: `heightfield.height` takes the
        // page's (x, z) and negates z itself, so its normal and the hull's
        // up are in the page's frame. World up where the page has no
        // heightfield.
        const hfUp = collider?.heightfield ?? null;
        const gn = hfUp ? hfUp.normal(pos[0], pos[2], [0, 0, 0]) : null;
        const upright = kind === 'air' || kind === 'gun'
          || (gn ? _up.x * gn[0] + _up.y * gn[1] + _up.z * gn[2] : _up.y) >= CHANGE.upsideDownCos;
        // The hull's heading, for a seat's traverse limits (its -z column).
        const hullYaw = Math.atan2(-node.matrixWorld.elements[8], -node.matrixWorld.elements[10]);
        const rootId = node.userData?.control || node.name || 'vehicle';
        const driver = units.driverOf(node);
        // The hull's team: its crew's side, 0 empty (vehicle-instance.js
        // `mayEnterHull`), which `isMannedByEnemy` reads (bot-vehicle.js).
        const hullTeam = units.hullTeam(node);
        const health = damage?.maxHitPoints > 0 ? damage.hitPoints / damage.maxHitPoints : 1;
        // `BBChange::calculateUrgency` 0x0855e0c0 offers a mobile root that
        // is not an aircraft (`Information+0x10` bit 2 set, `+4 & 0x10`
        // clear: 0x0855ee25..0x0855ee36) only where its own map holds it:
        // `IAIPathfinding` vt+0x78 (`isValidPosition`) at the root, the map
        // being the unit's Mobile template's search type (vt+0x98(2) +0x14
        // +4, 0x0855f0a0..0x0855f0f0). Its seats are weighed only after the
        // root passes (the child loop at 0x0855eee2 sits under the same
        // test), so a failing root takes every seat of the hull with it. A
        // beached landing craft is off its water map: its crew does not
        // climb back in.
        const ownMap = units.ownMapOf(node, kind, ai);
        const onOwnMap = ownMap ? isWalkable(ownMap, pos[0], pos[2]) : true;
        // A surface craft's two bail tests (`BBChangeLandingCraft` 0x085602b0,
        // doctrine-landing.js): `isTouchingLand` (0x085ebd80 -> 0x085d6700)
        // is the hull's terrain contact this tick (`Ship.aground`, the
        // `ResponsePhysics+0xd0` latch) while its AI physics runs, and off its
        // own map while it does not. A helm's move switches it on
        // (`EntryBoatMoveTo` 0x08614023, bot-plans.js `steerBoat` sets
        // `aiPhysics` on the drive), a driver's bail off (0x08560958,
        // bot-mount.js); a parked hull has it off. The tip test's two forms
        // read the water and the terrain under the hull.
        let touchingLand = null, tipped = null;
        if (kind === 'ship') {
          const drive = env.vehicles.instanceOf?.(node)?.drive ?? null;
          // No one at the helm reads as off too: a craft's driver leaves only
          // by that bail (or dies), and the beach order's executor may press
          // his Use before his own Change runs.
          touchingLand = driver && drive?.aiPhysics && typeof drive.aground === 'boolean' ? drive.aground : !onOwnMap;
          const hf = collider?.heightfield ?? null;
          const terrainNormal = hf ? hf.normal(pos[0], pos[2], [0, 0, 0]) : null;
          tipped = craftTipped({ up: [_up.x, _up.y, _up.z], waterLevel: collider?.waterLevel ?? null,
                                 terrainHeight: hf ? hf.height(pos[0], pos[2]) : NaN, terrainNormal });
        }
        const seen = new Set();
        // Every seat of the hull with its table and occupancy: the shares
        // `calculateFireStrength` adds and the seat swap's alternatives.
        const seats = [];
        const entries = [];
        // The hull's seats with no door of their own (`doorless`, below).
        const doorless = [];
        const gunSeat = artilleryGunSeat(node, ai);
        const survey = surveyOf(node);
        const addSeat = (seatId, door) => {
          if (seen.has(seatId)) return;
          seen.add(seatId);
          const isRoot = seatId === rootId;
          const seatAi = ai.seatsAi?.[seatId] ?? (isRoot ? ai.seatsAi?.[ai.name] : null) ?? null;
          const weapons = Object.entries(seatAi?.aiWeapons ?? (isRoot ? ai.aiWeapons : {}) ?? {})
            .map(([name, w]) => ({ ...w, name }));
          const strengths = {};
          for (const w of weapons) for (const [k, v] of Object.entries(w.strength ?? {})) strengths[k] = Math.max(strengths[k] ?? 0, v ?? 0);
          const drives = isRoot && kind !== 'gun';
          // `BBChange::modifyForDriver` 0x0855f7d0 over the root's type word
          // (`Information+4`, the `aiTemplate.addType` bits: ITAir 0x10,
          // ITGround 0x20, ITNaval 0x40 by the enum's parse at 0x084854eb..):
          // 1 while the root is occupied; else a naval root's seats 1, a
          // ground root's 0.77, an air root's 0.5. It scales the seat's whole
          // `calculateVehicleUrgency` (0x0855e0c0 multiplies the result).
          const holder = units.seatHolder(node, seatId);
          const rootTypes = ai.types ?? [];
          const seatFactor = isRoot || driver ? 1
            : rootTypes.includes('ITNaval') ? 1
            : rootTypes.includes('ITGround') ? 0.77
            : rootTypes.includes('ITAir') ? 0.5
            : (kind === 'air' ? 0.5 : kind === 'ship' ? 1 : 0.77);
          // The seat's own object, where `BBPChange`'s distances and
          // `validateBFEntryPoint` measure from (its PCO's absolute
          // position; the hull's for the root).
          ((isRoot ? node : survey.seats.get(seatId)?.node) ?? node).getWorldPosition(_seatWorld);
          let entry = null;
          if (door) {
            door.node.getWorldPosition(_entryWorld);
            entry = [_entryWorld.x, _entryWorld.z];
          }
          seats.push({ seatId, table: strengths, occupied: !!holder, strType: ai.strType ?? 'LightArmour', isRoot, door: !!door,
                       // `Information+0x14`, the seat's `basicTemp` (BBFireUnarmed sums it).
                       value: seatAi?.basicTemp ?? (isRoot ? ai.basicTemp : null) ?? 0 });
          (door ? entries : doorless).push({
            id: `${node.uuid}:${seatId}`, vehicleId: node.uuid, node, template: ai.name, kind,
            seatId, isRoot, drives, seats, turnRadius: ai.turnRadius ?? null,
            pos, entry, entryRadius: door ? door.radius : 0, door: !!door,
            seatPos: [_seatWorld.x, _seatWorld.y, _seatWorld.z],
            health, upright, onOwnMap, touchingLand, tipped,
            // `calculateVehicleMoveUrgency`: a driver moves the hull; a passenger
            // moves only when someone drives it (x2.5 of the bot driver's when
            // its order differs -- the driver's order is taken as the same).
            maxSpeed: drives ? (ai.maxSpeed ?? 0) : (driver ? (ai.maxSpeed ?? 0) : 0),
            movedByBot: !drives && !!driver && driver !== env.localPlayerId,
            strengths, weapons,
            // The seat's Armament `setIsAntiAircraft` (`IPIArmamentReal::
            // isAntiAircraft` 0x085e9b00): the fire scoring's AA rules.
            antiAircraft: !!(seatAi?.isAntiAircraft ?? (isRoot && ai.isAntiAircraft)),
            // The seat's ControlInfo aim numbers (`mouseControlLookAtDirection`
            // 0x08627b90; bot-aim.js `lookAtCounts`).
            controlInfo: seatAi?.controlInfo ?? (isRoot ? ai.controlInfo : null) ?? null,
            // `aiTemplatePlugIn.equipmentType`: the seat's `AIbehaviours.con`
            // vehicle row, which picks its Fire behaviour (bot-perception.js).
            equipmentType: seatAi?.equipmentType ?? (isRoot ? ai.equipmentType : null) ?? null,
            // ...and the row's name in the mod's own list, where the table
            // carries it (`extract_vehicle_ai.py` since 2026-11-09).
            equipment: seatAi?.equipment ?? (isRoot ? ai.equipment : null) ?? null,
            // A type-14 root's gun seat (`artilleryGunSeat`) and the hull's
            // `isTurnable` (AITemplateMobile +0x30), which its Fire reads.
            gunSeat: isRoot ? gunSeat : null, isTurnable: !!ai.isTurnable,
            // `Information+0x14`, which `calculateVehicleUrgency` 0x08583b10
            // adds to the unit's urgency (`fadds 0x14(%esi)` at 0x08583c34):
            // the seat's own `aiTemplate.basicTemp` (ConsoleClass489
            // 0x084ffe60 writes `AITemplate+0x14`; the `InformationReal` ctor
            // 0x085e8730 copies it). Not a strategic strength: those are the
            // SAI's (`AISettings::getNStrategicStrengths` 0x084843e0 = 2).
            value: seatAi?.basicTemp ?? (isRoot ? ai.basicTemp : null) ?? 0,
            seatFactor,
            // The seat's `setStrategicStrength 0|1` pair, the SAI's wanted
            // strength of the area it stands in (strategic-ai.js, AI-168).
            strategic: seatAi?.strategicStrength ?? (isRoot ? ai.strategicStrength : null) ?? null,
            // `setUseNoPathfindingToGetToObject` (AITemplateUnit +0x15): the
            // Change test is a trace 12 m behind the unit, not its own cell.
            noPathfinding: !!(seatAi?.useNoPathfinding ?? (isRoot && ai.useNoPathfinding)),
            occupiedBy: holder,
            strType: ai.strType ?? 'LightArmour',
            driver, hullTeam,
            // `validateCameraDirection` for this seat: its own traverse.
            hullYaw, yawLimits: units.seatYawLimits(node, seatId),
            // The hull's AI type words (`aiTemplate.addType`), its local box
            // and physics mass: the runway and collision tests read them.
            types: seatAi?.types ?? (isRoot ? ai.types : null) ?? [], hullTypes: ai.types ?? [],
            localBox: units.localBox(node), mass: node.userData?.physics?.mass ?? null,
          });
        };
        for (const door of doors) addSeat(door.seatId, door);
        // A seat with no door of its own: DC's five artillery hulls hang
        // their doors under the gun seat, so the driver's PCO has none. A
        // soldier's Use reaches a seat only through a door in its own
        // subtree (`validateBFEntryPoint` 0x0831d590 asks `getEntryPoint`
        // 0x0831d440, which never descends into a nested PCO; AI-138, AI-139), so
        // such a seat is no Change target on foot; the seat swap reaches it
        // from the hull's other seats (`BBChangeTeleport`, AI-52; the
        // switch is `enterVehicle`, which tests no door, SEAT-26). It rides
        // on the hull's candidates as `doorless`, outside the list.
        for (const seatId of survey.order) {
          if (ai.seatsAi?.[seatId] || (seatId === rootId && ai.seatsAi?.[ai.name])) addSeat(seatId, null);
        }
        for (const e of entries) {
          e.doorless = doorless;
          list.push(e);
        }
      }
    }
    units.candidateCache = { at: now, list };
    return list;
  };

  units.invalidate = () => { units.candidateCache.at = -1; };

  /**
   * The seat a spawn point gives a bot of `team`, as its candidate, or null:
   * `BFfindEntryPoint(point, 15.0, team, false, 0, 0)`, which both
   * `BFSpawnPoint::getActive(true, team)` 0x08163dd0 (is the point on) and
   * the spawn's `toggleEntryPoint(bot, true)` 0x0814f244 (which seat) run
   * (SPAWN-25, SPAWN-27; `spawn-seat.js`). The nearest door of a free seat
   * on a hull that is nobody's or his side's, whoever's point it is, and the
   * seat is taken as found: no driver first, no entry radius.
   *
   * A bot can only work a seat the level ships AI data for, so the doors
   * asked are the candidates' (`units.candidates`, which also drops wrecks);
   * the engine seats him in any. That makes this list narrower than the
   * engine's, so with no door in it a `setAIEnterOnSpawn` point is not
   * switched off as `getActive` would: he is stood on it as before
   * (`SPAWN_STANDS`), or a side whose only points are these (Battle of
   * Britain's towers) would wait for ever on a seat the page cannot give.
   * A `setEnterOnSpawn` point is a seat and nothing else, a held plane's
   * cockpit 300 m up: with no seat it is off.
   */
  units.spawnSeat = (spawn, team) => {
    const at = spawn?.position;
    if (!at || !wantsSeat(spawn, true)) return null;
    const list = units.candidates();
    if (spawnSeatIndex.list !== list) {
      spawnSeatIndex.list = list;
      spawnSeatIndex.byDoor = new Map(list.map(c => [c.id, c]));
    }
    const byDoor = spawnSeatIndex.byDoor;
    const far = SPAWN_SEAT_REACH_AI + 50;   // a door's matrix may be a tick old
    const idOf = door => `${door.vehicle.uuid}:${door.seatId}`;
    const free = e => {
      const m = e.node.matrixWorld.elements;
      if (Math.abs(m[12] - at[0]) > far || Math.abs(m[14] - at[2]) > far) return false;
      return units.seatHolder(e.vehicle, e.seatId) == null && mayEnterHull(units.hullTeam(e.vehicle), team);
    };
    const distanceOf = e => {
      e.node.getWorldPosition(_entryWorld);
      return Math.hypot(_entryWorld.x - at[0], _entryWorld.y - at[1], _entryWorld.z - at[2]);
    };
    const doors = env.entryPoints(false);
    const door = findEntryPoint(doors, SPAWN_SEAT_REACH_AI, {
      open: e => free(e) && byDoor.has(idOf(e)),
      distanceOf,
    });
    if (door) return byDoor.get(idOf(door));
    if (spawn.enterOnSpawn) return null;
    // `getActive` switches a seat point off when the finder returns nothing (SPAWN-25), whatever seats the page can work: a free door of
    // ANY seat within 15 m keeps the point on and he is put in it (a seat the page cannot work leaves him standing, `SPAWN_STANDS`), and
    // with none free the point is off. The old answer stood him on the point whenever no seat he could work was free, which on Wake left
    // a Japanese soldier on a ship's deck, with no route on the infantry map, for the no-progress net to redeploy to the same point every
    // 12 s for the round. Retail never does: 13 of 13 Japanese respawns in the lab (20261208-180021-survey-wake-coop) were in a craft or a
    // deck aeroplane, none on foot at a ship's point. A point with no door of any hull near it (a level whose AI data names no seat) is
    // not a seat point of the engine's reading and stands him as before.
    if (!doors) return SPAWN_STANDS;
    const near = doors.some(e => {
      const m = e.node.matrixWorld.elements;
      return Math.abs(m[12] - at[0]) <= far && Math.abs(m[14] - at[2]) <= far && distanceOf(e) < SPAWN_SEAT_REACH_AI;
    });
    if (!near) return SPAWN_STANDS;
    return doors.some(e => free(e) && distanceOf(e) < SPAWN_SEAT_REACH_AI) ? SPAWN_STANDS : null;
  };

  /** The controller's record of a seat taken (`BotController.mount`). */
  function mountRecord(cand, seat) {
    const inst = seat.instance;
    const node = inst.root;
    const ai = units.aiOf(node);
    const landingCraft = /lcvp|daihatsu|landing/i.test(ai?.name ?? '');
    const drive = seat.isActiveRoot() ? inst.drive : null;
    // The hull's own search type (`typeNav`, AI-118); a level that lists
    // none keeps the choice by drive kind (the Tank line for land, the
    // water maps by name).
    // The bot's kind of the hull (bot-rows.js `botKind`); `airframe` is the
    // drive's, whose input channels the world reads (bot-aim.js `writeInput`).
    const kind = botKind(inst.rootKind, ai);
    const typed = drive && kind !== 'air' && Number.isInteger(ai?.vehicleNumber)
      ? units.typeNav(ai.vehicleNumber) : undefined;
    const nav = typed !== undefined ? typed.nav
      : drive && ['ground', 'tank'].includes(kind) ? units.vehicleNav()
      : drive && kind === 'ship' ? units.waterNav(landingCraft ? 'LandingCraft' : 'Boat') : null;
    return {
      id: cand.id, vehicleId: cand.vehicleId, node, drive, occupancy: seat, kind, airframe: inst.rootKind === 'air',
      seatId: seat.seatId, drives: !!drive,
      // The seat's groups, live: the instance re-collects them on a seat swap.
      get groups() { return seat.groups.driven; },
      get manned() { return seat.groups.manned; },
      nav,
      // A helm routed on the landing craft's map orders as one (the SAI's
      // `LandingCraft` search type).
      landingCraft: typed?.type ? /^LandingCraft/i.test(typed.type.name) && !!nav
        : !!nav && nav === units.navWater.get('LandingCraft'),
      // The search type's name on a land map (the `setOrderPosition` key the
      // SAI's `getOrderPos` reads through the unit's map); the water types
      // keep the landing orders' own names.
      searchType: typed?.row && !typed.row.waterMap && !/^(Boat|LandingCraft)/i.test(typed.type.name)
        ? typed.type.name : null,
      turnRadius: ai?.turnRadius ?? null, strType: cand.strType, seats: cand.seats, isRoot: cand.isRoot,
      // The seat's strategic pair and battle table, for the SAI's area pass.
      strategic: cand.strategic ?? null, strengths: cand.strengths ?? null,
      // The hull's own velocity: its one drive, whoever holds the wheel.
      hullVelocity: () => inst.drive?.state?.velocity ?? null,
      radius: kind === 'air' || kind === 'ship' ? BOT_VEHICLE_RADIUS_LARGE : BOT_VEHICLE_RADIUS,
      maxSpeed: cand.maxSpeed,
      weapons: cand.weapons, template: cand.template, antiAircraft: !!cand.antiAircraft,
      controlInfo: cand.controlInfo ?? null, equipmentType: cand.equipmentType ?? null,
      // The seat's `AIbehaviours.con` row in the mod's own list: which
      // behaviours it registers and which Fire it runs (bot-rows.js).
      row: rowFor({ mod: units.aiMod, equipment: cand.equipment, equipmentType: cand.equipmentType }),
      // A type-14 driver's gun seat, whether anyone holds it now
      // (`AIObjectUnit::isOccupied` 0x085dc0d0: any player), and its gun
      // groups while it is held (bot-aim.js `gunSeatAim`).
      gunSeat: cand.gunSeat ?? null, isTurnable: !!cand.isTurnable,
      gunSeatHeld: () => !!cand.gunSeat && units.seatHolder(node, cand.gunSeat.seatId) != null,
      gunGroups: () => (cand.gunSeat ? inst.groupsOf(cand.gunSeat.seatId) : null),
      // A rider's move term follows whoever drives the hull right now.
      hullMaxSpeed: ai?.maxSpeed ?? 0,
      // The Mobile plug-in's `avoidCollisionLookAhead` (null: the 5 s of both
      // ctors; bot-route.js `hullLookAhead`).
      avoidCollisionLookAhead: ai?.avoidCollisionLookAhead ?? null,
      // The Mobile plug-in's `coverSearchRadius` (+0x14), which the hull's
      // TakeCover lists its cover objects by (bot-decision.js
      // `urgencyHullTakeCover`): the template's word, null when it sets
      // none, undefined in data extracted before the exporter carried it.
      coverSearchRadius: ai ? ai.coverSearchRadius : undefined,
      // The mod's cover portals, for the same behaviour (null: the file has none).
      coverPortals: () => units.aiCoverPortals ?? null,
      driverOf: () => env.vehicles.driverOf(node),
    };
  }

  /**
   * Seat a bot. The hull's instance does the rest: the entry rule (a hull
   * the other side crews refuses him, `vehicle-instance.js mayEnterHull`),
   * the drive built when he takes the root seat of a drivable hull (a helm
   * that builds none refuses him), the body adopted, the seat's guns
   * collected, the world's record mounted and the hull sounding, exactly as
   * for the human.
   */
  units.enter = (bot, cand) => {
    const node = cand.node;
    if (!node || !env.currentRoot()) return null;
    if (env.vehicles.holder(node, cand.seatId) != null) return null;
    const seat = env.vehicles.enter(node, cand.seatId, bot.playerId, { requireDrive: !!cand.drives });
    return seat ? mountRecord(cand, seat) : null;
  };

  /**
   * Where a soldier leaving `seat` steps out, `{x, y, z, yaw, allowed}`, or
   * null when nothing declares an exit: the seat's (or its hull's)
   * `setSoldierExitLocation`, in that node's frame with Refractor's z negated,
   * through the restricted-exit test the human's `exitPoseManned` runs
   * (`restricted-exit.js`, SEAT-42): blocked, the other side; both blocked,
   * `allowed` false. Read before the seat is given back.
   */
  function seatExit(seat) {
    const exitNode = seat?.exitLocationNode?.() ?? null;
    const physics = exitNode?.userData?.physics;
    const declared = physics?.soldierExitLocation;
    if (!declared?.position) return null;
    exitNode.getWorldPosition(_exitPos);
    exitNode.getWorldQuaternion(_exitQuat);
    const toWorld = (x, y, z) => {
      const w = _exitLocal.set(x, y, z).applyQuaternion(_exitQuat).add(_exitPos);
      return { x: w.x, y: w.y, z: w.z };
    };
    const collider = env.collider?.() ?? null;
    const owner = seat.root ? (collider?.statics?.ownerOf?.(seat.root) ?? -1) : -1;
    const choice = restrictedExit({
      restricted: physics.hasRestrictedExit === true,
      local: { x: declared.position[0], y: declared.position[1], z: -declared.position[2] },
      toWorld, origin: _exitPos, blocked: objectBlocker(collider, owner),
    });
    const at = toWorld(choice.local.x, choice.local.y, choice.local.z);
    const fwd = _exitFwd.set(0, 0, -1).applyQuaternion(_exitQuat);
    return { ...at, yaw: Math.atan2(fwd.x, fwd.z), allowed: choice.allowed };
  }

  /** Whether the bot's own Use would let it out now: false only for a
   *  restricted exit blocked on both sides (`isAllowedToExit` 0x08317490 is
   *  asked on every press, a bot's through `checkPlayerTriggers`). */
  units.mayExit = bot => seatExit(env.vehicles.seatOf(bot.playerId))?.allowed !== false;

  /** Give the seat back; returns where the body stands up beside: the hull's
   *  own simulated position when it has a drive, else its node's. */
  units.leave = (bot, { exited = false } = {}) => {
    const seat = env.vehicles.seatOf(bot.playerId);
    const drive = seat?.drive ?? null;
    let p;
    if (drive) {
      const s = drive.state.position;
      p = { x: s.x, y: s.y, z: s.z };
    } else {
      bot.vehicle.node.getWorldPosition(_entryWorld);
      p = { x: _entryWorld.x, y: _entryWorld.y, z: _entryWorld.z };
    }
    // Where the soldier steps out: the seat's (or its hull's)
    // `setSoldierExitLocation`, in that node's frame with Refractor's z
    // negated, as the human's `exitPoseManned` (vehicle-entry.js) places him.
    // Read before the seat is given back. Null when nothing declares one.
    const exit = seatExit(seat);
    if (exit) p.exit = exit;
    // The seat goes back to the hull: its guns released, the world's record
    // cleared, the audio claim dropped; the last one out parks the hull where
    // it stands (`vehicle-instance.js`).
    // `exited`: his own dismount, the exit `destroyOnExit` answers to.
    env.vehicles.leave(bot.playerId, { exited });
    return p;
  };

  units.switchSeat = (bot, cand) => {
    const seat = env.vehicles.switchSeat(bot.playerId, cand.seatId);
    return seat ? mountRecord(cand, seat) : null;
  };

  /** The hull the world bills damage to for this seat (`nodeOwners`), not the
   *  collider's owner of the node: an aircraft's differs. */
  units.destroyed = bot => !!env.world()?.occupiedDamageable?.(bot.playerId)?.destroyed;

  /** Who killed his hull: the attacker of the lethal hit, whom
   *  `GameServer::_giveDamage` credits with each crewman's death (lnxded
   *  0x0814c122; `vehicle-damage.js` `killedBy`), or for a hull that burned
   *  down or crashed, the last player to hurt it (`creditBurnDown`, ledger
   *  OBS-7). Null for a hull nobody hit, which the referee prints as `is no
   *  more`. */
  units.attackerOf = bot => env.world()?.occupiedDamageable?.(bot.playerId)?.killedBy ?? null;

  /** What the lethal call was dealt with, `{ weapon, splash }`
   *  (`vehicle-damage.js` `killedWith`): the template each crewman's kill line
   *  names, as `handleScore` is handed the lethal call's stamp (ledger
   *  KILLSTAMP-1). Null when no weapon was named. */
  units.killedWithOf = bot => env.world()?.occupiedDamageable?.(bot.playerId)?.killedWith ?? null;

  units.seatOf = playerId => {
    const seat = env.vehicles.seatOf(playerId);
    return seat ? { vehicleId: seat.root.uuid, seatId: seat.seatId } : null;
  };

  /**
   * A seated player's hull with every seat, for `scoreVehicleTargets`.
   *
   * Memoised per referee pass: the hull's box (`Box3.setFromObject` over its
   * whole tree, hundreds of nodes) is the expensive part, and nothing a
   * bot's pass does moves a hull or changes a seat, so the answer is the
   * same for every bot asking in one pass. The runner memoised the same call
   * per tick (sim/stage.mjs, which this makes redundant); the page asked it
   * per bot, per target, per frame -- 15 % of a vehicle match's whole sim
   * before this (features/bot-fight-performance).
   */
  const infoMemo = { at: -1, byId: new Map() };
  units.unitInfo = playerId => {
    const now = clock();
    if (infoMemo.at !== now) {
      infoMemo.at = now;
      infoMemo.byId.clear();
    }
    if (infoMemo.byId.has(playerId)) return infoMemo.byId.get(playerId);
    const info = computeUnitInfo(playerId);
    infoMemo.byId.set(playerId, info);
    return info;
  };
  function computeUnitInfo(playerId) {
    const world = env.world();
    const p = world?.player(playerId);
    const seat = env.vehicles.seatOf(playerId);
    if (!p || !seat) return null;
    const node = seat.root;
    const cands = units.candidates().filter(c => c.vehicleId === node.uuid);
    const ai = units.aiOf(node);
    const kind = botKind(units.kindOf(node), ai);
    const c = cands.find(x => x.seatId === seat.seatId) ?? cands[0] ?? null;
    const box = new THREE.Box3().setFromObject(node);
    const ext = box.isEmpty() ? [4, 2, 6] : [box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z];
    return {
      type: c?.strType ?? ai?.strType ?? p.vehicleStrType ?? 'LightArmour', air: kind === 'air',
      table: c?.strengths ?? {}, maxSpeed: ai?.maxSpeed ?? 0,
      seats: c?.seats ?? cands.map(x => ({ seatId: x.seatId, table: x.strengths, occupied: !!x.occupiedBy, strType: x.strType })),
      enemyManned: true, mobile: kind !== 'gun', vehicle: true, large: kind === 'ship', extents: ext,
    };
  }

  /**
   * A level change (`level-load.js` `show()`, through the page's
   * `resetBots`): every map and door goes with the old scene. The maps are
   * the old level's ground and would route the next level's hulls on it; the
   * candidate list holds the old scene's nodes, and its clock is the old
   * referee's, which starts again at 0, so without this the cache would read
   * as fresh until the new clock passed the old one. The drive kinds are
   * keyed by the old nodes. The AI records stay: they are the mod's
   * (`_shared/vehicle-ai.json`), and the mod is fixed for the page.
   */
  units.reset = () => {
    units.navVehicle = null;
    units.navWater.clear();
    units.navByMap.clear();
    units.candidateCache = { at: -1, list: [] };
    units.entriesCollectedAt = -Infinity;
    kinds.clear();
  };

  return units;
}
