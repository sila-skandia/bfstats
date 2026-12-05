// Every occupied vehicle's own noise: the engine note of whoever is driving
// and the report of every gun aboard, heard from the page's camera.
//
// Until now this page built one engine and one set of gun patches, for the
// seat the local player held — the FPOV assumption. A bot that took the
// driver's seat of a Sherman drove in silence: `botEnterVehicle` built its
// drivetrain and collected its guns, and nothing ever asked `engine-audio.js`
// about it. The `.ssc` data was never the problem. A land engine's layers
// carry `Volume <- Distance` ramps written for a listener standing off the
// hull, an aircraft's guns hand over from `CAMG1/CAMG2` to `CAMGdist/BFMGdist`
// at 4 m so a chase camera hears the same gun as the cockpit, and `#play`
// starts every loop at a random point in its own buffer specifically so two
// Corsairs do not lock together. The machinery is multi-vehicle already; the
// page only ever gave it one.
//
// So this module is the rack: one entry per **vehicle**, claimed by the seats
// that are occupied on it. The driver's claim carries the drivetrain (and so
// the hull's Engine `.ssc`); every claim's gun groups gate that hull's gun
// patches. Two Shermans are two entries and two engine notes; a driver and a
// hull gunner in one Sherman are one entry and one note. The listener is the
// camera, wherever it is — first person, chase, fly-by, or standing on a hill
// watching a bot's tank cross a field. Distance is the data's own job
// (`Volume <- Distance`), exactly as it already is for the map's area sounds.
//
// What is NOT here, and why:
//
//   * **Hand weapons.** A bot's rifle is a different path (`playHandFire` and
//     `handFireBus`) and is still the local player's alone. Bots report their
//     shots to each other as AI hearing (`onShotFired`); the page does not yet
//     play them into the room.
//   * **Empty hulls.** An unoccupied vehicle has no drivetrain and no trigger,
//     so it has nothing to say. Its engine is off.
//   * **Voice arithmetic beyond the cap.** The cap is a budget, not a
//     reproduction of the engine's own 32-voice pool. See `MAX_LIVE_VEHICLES`.
//
// The coherence invariant of `engine-audio.js` does not hold across the rack on
// its own. Each patch settles its own twins, but two guns of one hull are two
// patches (a PanzerIV's coaxial and cupola MG42s both play `MG42_fire`), and
// so are two hulls; a panner delays nothing, so their loops comb wherever they
// stand. `update` therefore evaluates every patch, settles the twins between
// them (`ssc-coherent.js` `resolveAcross`), and only then applies them all.

import {
  loadEngineAudio, findEngineSpec, findWeaponSpecs,
  findWeaponSpecsByFireArms, WEAPON_HEADROOM,
} from './engine-audio.js';
import { resolveAcross } from './ssc-coherent.js';
import { attachesToListener, findPartSpecs } from './ssc-specs.js';

/**
 * A tree's vehicle sound table (`_shared/vehicle-sounds.json`) as the
 * extractor built it: each part the file writes once (in `shared`, with
 * `{ $: n }` in each of its places: extract_vehicle_sounds.py `pack_shared`)
 * put back, one object wherever it stands. FHSW Europe's table is 2.3 MB that
 * way and was 113 MB written out in full, which a phone downloaded and
 * parsed, and kept 51 MB of objects for, to sound the few vehicles a round
 * fields (features/replay-performance, "A phone's memory"). Nothing writes to
 * a part it reads from the table, so sharing them is safe. A table with no
 * `shared` (one written before it was packed) is returned as it is.
 */
export function unpackSharedTable(doc) {
  const pool = doc?.shared;
  if (!Array.isArray(pool)) return doc;
  const walk = value => {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) value[i] = walk(value[i]);
      return value;
    }
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === '$') return pool[value.$] ?? null;
    for (const key of keys) value[key] = walk(value[key]);
    return value;
  };
  // Each entry refers only to entries before it, which are whole by then.
  for (let i = 0; i < pool.length; i++) pool[i] = walk(pool[i]);
  const { shared: _parts, ...rest } = doc;
  for (const key of Object.keys(rest)) rest[key] = walk(rest[key]);
  return rest;
}

/** Every sample a vehicle's sound entry names, at any depth (its engine's
 *  layers, its guns' and their burst edges', its parts' patches). */
export function sampleFiles(entry, out = new Set()) {
  if (Array.isArray(entry)) {
    for (const item of entry) sampleFiles(item, out);
  } else if (entry && typeof entry === 'object') {
    for (const [key, value] of Object.entries(entry)) {
      if (key === 'file' && typeof value === 'string') out.add(value);
      else if (value && typeof value === 'object') sampleFiles(value, out);
    }
  }
  return out;
}

/**
 * How a vehicle part plays its own script, by the class the exporter ships as
 * `kind` (`extract_map.PART_SOUND_KINDS`). Every object's patches are all
 * triggered once when its sound is built (ledger SND-19); then:
 *
 *   `turn`    a RotationalBundle -- a turret, a gun's elevation, a ramp --
 *             triggers every patch each frame it turns and releases them
 *             each frame it does not, its turning rate in `Default`
 *             (`RotationalBundle::updateSound`, SND-20). Building it idle
 *             is the creation trigger plus the first still frame's release.
 *   `gear`    a LandingGear plays its patch 0 while it travels up and its
 *             patch 1 while it comes down, letting the other go, and lets
 *             go of the one it last played when it stops (SND-21). Its
 *             constructor releases the creation trigger.
 *   `always`  a Wing, an AnimatedBundle or a PlayerControlObject never
 *             touches its sound again (SND-22): it plays from creation, on
 *             its own Speed, Acceleration and Distance, `Default` 0. Its
 *             one-shots went off when the object was made, before any
 *             claim, so only its loops are built.
 */
export const PART_RULES = {
  rotationalbundle: 'turn',
  landinggear: 'gear',
  wing: 'always',
  animatedbundle: 'always',
  playercontrolobject: 'always',
};

/** Below this a part is standing still, deg/s. The engine's test is `> 0` on
 *  its own registers; this one reads the turn off the node, whose pose a rig
 *  re-applies exactly when nothing moved. */
export const PART_STILL = 1e-3;

/** A landing gear turning faster than this many times its fastest axis's
 *  `setMaxSpeed` is being re-posed, not travelling (`_partTick`). Two, not
 *  one: a leg's axes travel together, each at its own speed. */
export const GEAR_SNAP = 2;

/** The fastest `maxSpeed` of a part's rig axes, deg/s; Infinity when the node
 *  carries none, so nothing is taken for a snap. */
function gearSpeed(node) {
  let fastest = 0;
  for (const axis of Object.values(node?.userData?.rig?.axes ?? {})) {
    fastest = Math.max(fastest, Math.abs(axis?.maxSpeed ?? 0));
  }
  return fastest > 0 ? fastest : Infinity;
}

/**
 * How many occupied hulls keep a sounding graph at once.
 *
 * A Sherman's engine is 11 loops and its coax another couple of voices; five
 * live hulls is already sixty-odd buffer sources. Beyond this the *nearest*
 * hulls keep their patches and the rest are held silent (master 0) — a bot
 * convoy crossing a valley is three engines, not eleven.
 *
 * Not the engine's own mixer size. DICE packs a fixed 32-voice pool; Web
 * Audio has no such limit and this cap is about CPU and the page's limiter,
 * measured against what a level with a dozen bot-driven vehicles actually
 * asks for.
 */
export const MAX_LIVE_VEHICLES = 5;

/** Seconds a demoted hull's shut-down tail runs before its graph goes away:
 *  the release ramps are 0.2 s; twice that clears them. */
export const DEMOTE_TAIL_S = 0.4;

// The longest shut-down one-shot in the vanilla set is willyenginestp at
// 1.94 s; the loops are gone 0.2 s in. Same number the single-seat path used.
export const RELEASE_MS = 2400;

const ACCEL_SMOOTHING = 5;          // 1/s

/**
 * How long one hull's build may wait on its samples before the rack stops
 * waiting. The build awaits one fetch-and-decode after another, and a load
 * that never settles -- a request the server never answers, a decode the
 * renderer drops -- used to hold the entry at `building: true` for the rest
 * of the page's life: the hull sat silent and `_rebalance` never tried it
 * again, because a building entry is one it leaves alone (the behaviour
 * audit's `veh.audio-not-built`, features/vehicle-sound-coverage
 * 2026-10-28). The slowest honest build measured is a 14-layer fighter at
 * 23 s on a loaded headless page; twice that is a hang.
 */
export const BUILD_DEADLINE_MS = 45000;

/** Builds an entry gets before it settles for what it could load. A build
 *  whose deadline cut a sample off is thrown away and tried again, from a
 *  fresh request (`forget`), up to this many times; the last one keeps what
 *  it has, so a hull with one dead sample still sounds the rest. */
export const MAX_BUILD_ATTEMPTS = 3;

/** Seconds before a failed or cut-short build is tried again. */
export const BUILD_RETRY_S = 1;

const now = () => (globalThis.performance?.now?.() ?? Date.now());

/** A FireArms node name with the scene-wide instance suffix taken off.
 *
 *  The exporter numbers the second and later copy of a vehicle across the
 *  whole level, and the numbering reaches every node inside it: the first
 *  BF109 on Kasserine fires `BF109Guns`, the second fires `BF109Guns_1`.
 *  Sound specs are per template and only ever carry the bare name. */
export function bareFireArmsName(name) {
  return String(name || '').replace(/_\d+$/, '');
}

/** Every FireArms node name under `root`, bare of the instance suffix. */
export function listSeatFireArms(root) {
  if (!root) return [];
  const names = new Set();
  root.traverse(obj => {
    if (obj.userData?.fireArms && obj.name) {
      names.add(bareFireArmsName(obj.name));
    }
  });
  return [...names];
}

/** The FireArms node under `root` a spec's bare name refers to. */
/**
 * A gun spec's burst edges, built beside its firing patch: `press` (the
 * latched Fire Loop's one-shots, once a burst), `release` (slot -> patch,
 * what a stop triggers), from `extract_map._trigger_slots`, and `reload`, the
 * Reload slot a magazine change triggers as it starts (SND-17). Looping layers
 * are left out: nothing releases slots 2..4 (`FireArms::updateSound` releases
 * only slot 5), so a loop in them would never stop, and no published script
 * puts one there. A table from before the edges existed gives none.
 */
export async function loadBurstEdges(spec, options) {
  const oneShots = layers => (layers || []).filter(layer => !layer.loop);
  const build = layers => {
    const kept = oneShots(layers);
    return kept.length ? loadEngineAudio({ ...spec, layers: kept }, options) : null;
  };
  // All at once, not one patch's samples after another's.
  const slots = Object.entries(spec.release || {});
  const [press, reload, ...released] = await Promise.all([
    build(spec.press),
    // The magazine change's patch, triggered as a reload starts (SND-17).
    build(spec.reload),
    ...slots.map(([, layers]) => build(layers)),
  ]);
  const release = new Map();
  slots.forEach(([slot], i) => { if (released[i]) release.set(slot, released[i]); });
  return { press, release, reload };
}

/** A gun's burst-edge patches (`loadBurstEdges`). */
function edgePatches(weapon) {
  const edges = weapon.edges;
  if (!edges) return [];
  const list = edges.press ? [edges.press] : [];
  for (const audio of edges.release.values()) list.push(audio);
  if (edges.reload) list.push(edges.reload);
  return list;
}

/** Every patch a gun sounds through: the rounds' own, then the edges. */
function weaponPatches(weapon) {
  return [weapon.audio, ...edgePatches(weapon)];
}

/** Every patch a hull's parts sound through (`PART_RULES`). */
function partPatches(entry) {
  return entry.parts.flatMap(part => part.patches.filter(Boolean));
}

/** The node a part spec names under `root`: exact, else the first whose
 *  name without the scene-wide instance suffix matches without case. */
export function partNodeOf(root, name) {
  if (!root || !name) return null;
  const exact = root.getObjectByName?.(name);
  if (exact) return exact;
  const want = String(name).toLowerCase();
  let found = null;
  root.traverse?.(obj => {
    if (!found && obj.name && bareFireArmsName(obj.name).toLowerCase() === want) found = obj;
  });
  return found;
}

/** How fast `node` turned since `part.prev`, deg/s, as `RotationalBundle::
 *  updateSound` measures it (lnxded 0x081d8630, ledger SND-20): the LARGEST
 *  of its per-axis rates (`|speed register| + |continousRotationSpeed|` for
 *  each of its three axes, kept by `fucom` at 0x081d86a4 / 0x081d86df), not
 *  the total angle. The page reads the axes off the node's own motion: the
 *  frame's rotation in the bundle's local frame, `conj(prev) * now`, as a
 *  rotation vector whose components are the per-axis angles. A turret slewing
 *  30 deg/s in yaw and 30 in pitch at once reads 30, not 42. DELIBERATE, not
 *  retail: the motion, not the speed register, so a hand pushing a turret
 *  against its stop is silent here where the client's servo keeps running
 *  (features/vehicle-sound-coverage, "Not done here"). */
export function turnRate(part, dt) {
  const q = part.node?.quaternion;
  if (!q) return 0;
  const p = part.prev;
  let rate = part.rate ?? 0;
  if (!p) {
    part.prev = { x: q.x, y: q.y, z: q.z, w: q.w };
    part.rate = 0;
    return 0;
  }
  if (dt > 0) {
    // d = conj(p) * q
    let dw = p.w * q.w + p.x * q.x + p.y * q.y + p.z * q.z;
    let dx = p.w * q.x - p.x * q.w - p.y * q.z + p.z * q.y;
    let dy = p.w * q.y + p.x * q.z - p.y * q.w - p.z * q.x;
    let dz = p.w * q.z - p.x * q.y + p.y * q.x - p.z * q.w;
    if (dw < 0) { dw = -dw; dx = -dx; dy = -dy; dz = -dz; }
    const s = Math.hypot(dx, dy, dz);
    const angle = 2 * Math.atan2(s, dw);
    const axis = s > 0 ? Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) / s : 0;
    rate = (angle * axis * 180 / Math.PI) / dt;
  }
  p.x = q.x; p.y = q.y; p.z = q.z; p.w = q.w;
  part.rate = rate;
  return rate;
}

export function fireArmsNode(root, fireArms) {
  if (!root || !fireArms) return null;
  const exact = root.getObjectByName(fireArms);
  if (exact) return exact;
  let found = null;
  root.traverse(obj => {
    if (!found && obj.name && bareFireArmsName(obj.name) === fireArms) found = obj;
  });
  return found;
}

/**
 * One sounding hull. Claimed by every occupied seat on it; built once.
 *
 * `claims` is seatKey -> `{ drive, groups }`. A hull's engine comes from
 * whichever claim holds a drivetrain (there is at most one — the driver); its
 * gun patches are built once per FireArms node and gated by the union of
 * every claim's gun groups.
 */
class VehicleAudio {
  constructor(key) {
    this.key = key;
    this.node = null;
    this.claims = new Map();
    this.engineAudio = null;
    this.engineNode = null;
    this.weapons = [];
    // The parts that sound by their class's rule (`PART_RULES`): `{ spec,
    // rule, node, patches, prev, rate }`.
    this.parts = [];
    this.built = false;
    this.building = false;
    this.want = true;
    this.engineMissing = false;
    // `Acceleration` is a control source in its own right — the Corsair's
    // right cockpit whine pitches off it — and the flight model publishes
    // velocity, not acceleration. Differenced and one-pole smoothed, per
    // hull, because two aircraft accelerating together must not share one
    // filter state.
    this.prevVelocity = null;
    this.accel = 0;
    this.worldPos = null;
    this.worldQuat = null;
    this.engineSpec = null;
    this.demoting = false;
    this.demoteIn = 0;
    // Build attempts so far, and when the next may start (`now()` ms): a
    // failed or cut-short build waits `BUILD_RETRY_S` rather than spinning
    // on every rebalance beat.
    this.attempts = 0;
    this.retryAt = 0;
  }

  get drive() {
    for (const claim of this.claims.values()) {
      if (claim.drive) return claim.drive;
    }
    return null;
  }

  /** Every gun group every seat aboard can fire. */
  get groups() {
    const list = [];
    for (const claim of this.claims.values()) {
      for (const group of claim.groups || []) list.push(group);
    }
    return list;
  }

  dispose() {
    this.engineAudio?.dispose();
    this.engineAudio = null;
    for (const weapon of this.weapons) {
      for (const audio of weaponPatches(weapon)) audio.dispose();
    }
    this.weapons = [];
    for (const audio of partPatches(this)) audio.dispose();
    this.parts = [];
    this.engineNode = null;
    this.built = false;
    this.demoting = false;
    this.demoteIn = 0;
    this.prevVelocity = null;
    this.accel = 0;
  }

  release() {
    this.engineAudio?.release();
    for (const weapon of this.weapons) {
      for (const audio of weaponPatches(weapon)) audio.release();
    }
    for (const audio of partPatches(this)) audio.release();
  }

  /**
   * Give up the graph: the shut-down tail plays, then the rack tears the
   * patches down and the entry waits unbuilt for `_rebalance` to re-arm it.
   * Same primitives a crew leaving uses (`release` + timed `dispose`), so a
   * returning hull rebuilds exactly the way a fresh claim does.
   */
  demote() {
    if (!this.built || this.demoting) return;
    this.demoting = true;
    this.demoteIn = DEMOTE_TAIL_S;
    this.release();
  }
}

/**
 * Every occupied hull's audio, built and torn down as crews board and leave.
 *
 * The host (map.html) owns the listener, the decode cache and the report; this
 * owns the graphs, their controls and the budget. `claim` is fire-and-forget
 * async — the caller does not await it — and a `releaseClaim` during a load is
 * what the generation counter is for.
 */
export class VehicleAudioRack {
  /**
   * @param {object} opts
   * @param {() => object} opts.listener  `ensureListener()`, may return null
   *   before the first gesture.
   * @param {(dir: string, relPath: string) => Promise<AudioBuffer|null>} opts.getBuffer
   * @param {() => object} opts.report   `() => extras`, the level report whose
   *   `.sounds.vehicles` the spec helpers read
   * @param {() => Promise<object|null>} [opts.shared]  the tree's table of
   *   every vehicle in the same shape (`_shared/vehicle-sounds.json`), for a
   *   template the level's own report does not place
   * @param {() => string} opts.dir      `() => currentDir`, for `getBuffer`
   * @param {() => number} opts.master  0..1, the page's own volume
   * @param {(node: object) => number} [opts.reloadOf]  seconds of reload left
   *   on the gun at a FireArms node (its `FireState`), whose start triggers
   *   the gun's Reload slot (SND-17); absent, no gun reloads aloud
   * @param {(dir: string, relPath: string) => void} [opts.forget]  evict a
   *   sample the build deadline gave up on from the host's decode cache
   * @param {number} [opts.buildDeadlineMs]  `BUILD_DEADLINE_MS`
   * @param {number} [opts.buildRetryMs]  `BUILD_RETRY_S`, in ms; each further
   *   failed try waits that much longer, up to 30 times it
   */
  constructor({ listener, getBuffer, report, shared = null, dir, master = () => 1,
                reloadOf = null, forget = null, buildDeadlineMs = BUILD_DEADLINE_MS,
                buildRetryMs = BUILD_RETRY_S * 1000 }) {
    this.getListener = listener;
    this.getBuffer = getBuffer;
    this.getReport = typeof report === 'function' ? report : () => report;
    this.getShared = shared;
    this.getDir = typeof dir === 'function' ? dir : () => dir;
    this.getMaster = master;
    this.reloadOf = reloadOf;
    // `(dir, relPath) => void`: drop a load the deadline gave up on from the
    // host's cache, so the retry asks again instead of re-awaiting the same
    // promise that never settled.
    this.forget = forget;
    this.buildDeadlineMs = buildDeadlineMs;
    this.buildRetryMs = buildRetryMs;
    this.vehicles = new Map();
    this.generation = 0;
    this.disposed = false;
  }

  /**
   * Fetch and decode, ahead of any claim, every sample of `templates`' sound
   * entries (the level's report first, then the tree's shared table), all at
   * once. A replay knows from its first frame every hull it will show; built
   * on first claim, each hull's engine and guns were fetched sample by
   * sample as it drove into view, the last ones two minutes in. Resolves
   * when they are in; never throws. `load(dir, relPath)` is what in means:
   * `getBuffer`, decoded, unless the host gives its own (a phone's page
   * fetches the bytes and decodes on the claim, `page-audio.js`
   * `primeSound`).
   */
  async prime(templates, { load = null } = {}) {
    if (this.disposed) return 0;
    const fetchOne = load ?? ((dir, file) => this.getBuffer(dir, file));
    const dir = this.getDir();
    const level = this.getReport();
    const want = [...new Set([...(templates ?? [])].filter(Boolean))];
    const needShared = want.some(t => !findEngineSpec(level, t));
    const shared = needShared ? await Promise.resolve(this.getShared?.() ?? null).catch(() => null) : null;
    const files = new Set();
    for (const template of want) sampleFiles(findEngineSpec(level, template) ?? findEngineSpec(shared, template), files);
    if (this.disposed) return 0;
    const got = await Promise.all([...files].map(file => Promise.resolve()
      .then(() => fetchOne(dir, file)).catch(() => null)));
    return got.filter(Boolean).length;
  }

  /**
   * A seat came aboard `node`. Builds the hull's patches when there is
   * budget, or records the want and builds it when a nearer hull gives up its
   * slot.
   *
   * `claim` is `{ seatKey, node, template, drive, groups }`. `drive` is the
   * seat's drivetrain (null for a bare gun/seat root or a passenger); only a
   * driven seat carries an engine note. `groups` are the gun groups this seat
   * fires — `vehicleGuns` + `mannedGuns` for the player, `vehicle.groups` +
   * `vehicle.manned` for a bot.
   */
  claim(claim) {
    if (this.disposed || !claim?.node || !claim.seatKey) return;
    const key = claim.node.uuid || claim.node.name || claim.seatKey;
    let entry = this.vehicles.get(key);
    if (!entry) {
      entry = new VehicleAudio(key);
      entry.node = claim.node;
      this.vehicles.set(key, entry);
    }
    // A hull whose last crewman has just left is still built for the length
    // of its shut-down tail, but its patches are `release`d, and a released
    // patch never comes back: its loops fade out on `timerelease` and
    // `trigger()` refuses every round. Re-crewed inside that window (a bot
    // taking the tank another has just stepped out of, or climbing back into
    // his own) it kept that dead graph for as long as he stayed aboard -- no
    // engine, no MG, no main gun. Tear it down so `_rebalance` builds it
    // fresh, as it would for any hull boarded cold.
    if (!entry.want && entry.built) entry.dispose();
    entry.want = true;
    entry.claims.set(claim.seatKey, {
      drive: claim.drive ?? null,
      groups: claim.groups ?? [],
    });
    // A driver arriving after a gunner has to be able to add the engine the
    // gunner's build skipped: tear down and let `_rebalance` rebuild with
    // the drive in place. Everything else goes through `_rebalance`, which
    // is the one place the live-hull budget is enforced.
    if (claim.drive && entry.built && !entry.engineAudio && !entry.engineMissing) {
      entry.dispose();
    }
    this._rebalance();
  }

  /** A seat left, or its crew died. The hull stays sounding while anyone
   *  remains aboard; the last one off releases, then tears down after the
   *  shut-down tail, exactly as the single-seat `stopEngineAudio` did. */
  releaseClaim(seatKey, node) {
    const key = node?.uuid || node?.name;
    const entry = (key && this.vehicles.get(key))
      || [...this.vehicles.values()].find(v => v.claims.has(seatKey));
    if (!entry) return;
    entry.claims.delete(seatKey);
    if (entry.claims.size > 0) return;
    entry.want = false;
    entry.release();
    const gen = this.generation;
    setTimeout(() => {
      if (gen !== this.generation) return;
      const live = this.vehicles.get(entry.key);
      if (!live || live.want || live.claims.size > 0) return;
      live.dispose();
      this.vehicles.delete(entry.key);
      this._rebalance();
    }, RELEASE_MS);
  }

  /**
   * One hull, silent now and forgotten: it has been destroyed. Every other
   * hull's claims stay, which is the difference from `dispose` -- the local
   * player's wreck used to dispose the whole rack, and every bot-crewed hull
   * on the map went quiet until its crew next changed seats.
   */
  cut(node) {
    const key = node?.uuid || node?.name;
    const entry = key ? this.vehicles.get(key) : null;
    if (!entry) return;
    entry.dispose();
    this.vehicles.delete(key);
    this._rebalance();
  }

  /** A level change: everything, now. */
  dispose() {
    this.disposed = true;
    this.generation++;
    for (const entry of this.vehicles.values()) entry.dispose();
    this.vehicles.clear();
  }

  /**
   * Give the nearest `MAX_LIVE_VEHICLES` wanted hulls a graph and hold the
   * rest unbuilt. Called on every claim and release, and on a slow beat from
   * `update` -- churn (bots boarding and leaving hulls all over the map) has
   * to be able to demote a built hull that has drifted out of the front of
   * the queue, not only cap new builds. A demoted hull plays its shut-down
   * tail and then loses its graph; when it comes near again `_build` re-arms
   * it, which re-rolls the loop phases the way any fresh claim does. That
   * matters only when the hull is far away, which is the only time a demote
   * fires.
   */
  _rebalance(listenerPos = null) {
    if (this.disposed) return;
    const want = this._sortedWanted(listenerPos);
    let slot = 0;
    for (const entry of want) {
      if (entry.built || entry.building || entry.demoting) {
        if (slot >= MAX_LIVE_VEHICLES) entry.demote();
        else slot += 1;
        continue;
      }
      if (slot < MAX_LIVE_VEHICLES) {
        // A hull waiting out its retry keeps its place in the queue.
        if (entry.retryAt <= now()) this._build(entry);
        slot += 1;
      }
    }
  }

  /** The wanted hulls, nearest first. */
  _sortedWanted(listenerPos = null) {
    const want = [...this.vehicles.values()].filter(v => v.want);
    const at = listenerPos ?? this._listenerPos();
    want.sort((a, b) => this._distance(a, at) - this._distance(b, at));
    return want;
  }

  _listenerPos() {
    // The world point: three's AudioListener rides the camera, so its own
    // `position` is its offset from the camera -- always the origin.
    const listener = this.getListener?.();
    const e = listener?.matrixWorld?.elements;
    if (e) return { x: e[12], y: e[13], z: e[14] };
    const pos = listener?.position ?? listener?.context?.listener?.position;
    if (!pos) return null;
    return { x: pos.x ?? 0, y: pos.y ?? 0, z: pos.z ?? 0 };
  }

  /**
   * Is this part's sound attached to the listener this frame? The client's
   * `SimpleObject::attachToListener` (BF1942.exe 0x00536390, lnxded
   * 0x081db610; ledger SND-2): the part's template carries the flag, the
   * local player is in a vehicle, the nearest PlayerControlObject up from his
   * vehicle is the nearest one up from the part (a part's `control` extra
   * names exactly that PCO; the hull is checked first so two T-34s are two
   * answers), and his camera is in view mode 3, Inside (CAM-1). So a tank's
   * engine stops following the turret round for its driver in first person,
   * and is spatialised again for him in the chase view, for a passenger in a
   * nested seat, and for anyone outside.
   */
  _attached(entry, part, spec, kind) {
    const seat = this.listenerSeat;
    if (!seat?.inside || !part || seat.root !== entry.node) return false;
    if (!attachesToListener(spec, kind)) return false;
    return (part.userData?.control ?? seat.rootId) === seat.seatId;
  }

  _distance(entry, at) {
    if (!at || !entry.node) return 0;
    if (entry.node.updateWorldMatrix) entry.node.updateWorldMatrix(true, false);
    const e = entry.node.matrixWorld?.elements;
    if (!e) return 0;
    const dx = e[12] - at.x, dy = e[13] - at.y, dz = e[14] - at.z;
    return Math.hypot(dx, dy, dz);
  }

  /** Build one hull's engine and gun patches. Generation-guarded. */
  async _build(entry) {
    if (this.disposed || entry.built || entry.building || !entry.want) return;
    const gen = this.generation;
    const node = entry.node;
    const template = node?.userData?.control || node?.name;
    entry.building = true;
    // Every load this build awaits races one deadline. Past it, whatever is
    // still pending resolves null and is forgotten by the host, and every
    // load after it is skipped: the build always finishes, and a cut-short
    // one is tried again (`MAX_BUILD_ATTEMPTS`). The last try gives each load
    // a deadline of its own instead, so one sample that never arrives costs
    // the hull that sample and not every one queued behind it.
    const dir = this.getDir();
    const cut = new Set();
    let expired = false;
    let timer = null;
    const expiry = new Promise(resolve => {
      timer = setTimeout(() => { expired = true; resolve(null); }, this.buildDeadlineMs);
    });
    const timers = [];
    const settle = (work, what, onLate) => {
      const last = entry.attempts >= MAX_BUILD_ATTEMPTS;
      if (expired && !last) { cut.add(what); return Promise.resolve(null); }   // never asked
      const loaded = Promise.resolve().then(work).catch(e => {
        console.warn(`vehicle audio: ${what} failed for ${template}:`, e);
        return null;
      });
      const late = last
        ? new Promise(resolve => timers.push(setTimeout(() => resolve('late'), this.buildDeadlineMs)))
        : expiry.then(() => 'late');
      return Promise.race([loaded, late]).then(got => {
        if (got !== 'late') return got;
        onLate();
        return null;
      });
    };
    const getBuffer = relPath => settle(() => this.getBuffer(dir, relPath), relPath, () => {
      cut.add(relPath);
      try { this.forget?.(dir, relPath); } catch { /* a nicety */ }
    });
    const getShared = () => settle(() => this.getShared?.() ?? null, 'the shared sound table',
      () => cut.add('(shared table)'));
    let committed = false;
    try {
      const levelReport = this.getReport();
      const listener = this.getListener?.();
      if (!listener || !node) return;
      entry.attempts += 1;

      // A template the level's own report does not place -- a round replay's
      // server can spawn any -- is looked up in the tree's table of every
      // vehicle, whose entries have the same shape and sample paths.
      const shared = findEngineSpec(levelReport, template) ? null : await getShared();
      const report = shared && findEngineSpec(shared, template) ? shared : levelReport;

      // The engine. A bare gun/seat root, or a hull nobody drives, has no
      // live drivetrain and therefore no Engine `.ssc` of its own — the
      // driver's claim is the one that carries the hull's note.
      let engineAudio = null;
      let engineNode = null;
      let engineSpec = null;
      let engineMissing = false;
      if (entry.drive) {
        const spec = findEngineSpec(report, template);
        engineSpec = spec;
        if (spec) {
          // The voices hang off the `Engine` node the script is bound to, not
          // the vehicle origin: on a Corsair that is the propeller hub at
          // z -4.15, four metres ahead of the pilot's ear.
          engineNode = node.getObjectByName(spec.engine) || node;
          const built = await loadEngineAudio(spec, { listener, getBuffer });
          if (built) engineAudio = built;
        } else {
          // A stale scene.json and a vehicle with no Engine script are
          // otherwise indistinguishable. The guns are not the engine's to
          // lose (D6 in features/vehicle-sound-coverage): fall through and
          // build whatever gun patches the FireArms names can find.
          console.info(`no engine sound for ${template}: re-extract this map if it `
                       + 'predates the vehicle-sound pipeline');
          engineMissing = true;
        }
      }

      // The guns. Keyed on the vehicle's template first, then — for a bare
      // furniture mount, or a template missing from the report — on the
      // FireArms node names the scene itself carries.
      let specs = findWeaponSpecs(report, template);
      if (!specs.length) {
        const arms = listSeatFireArms(node);
        const byArms = source => findWeaponSpecsByFireArms(source, arms).map(found => {
          const local = arms.find(a => a === found.fireArms
                                       || a === `${found.fireArms}_unlimited`);
          return local ? { ...found, fireArms: local } : found;
        });
        specs = byArms(levelReport);
        if (!specs.length) {
          const table = shared ?? await getShared();
          if (table) specs = byArms(table);
        }
      }
      const weapons = [];
      const gunOptions = {
        listener,
        getBuffer,
        // The gun bus keeps its own scale — measured against the hand
        // weapon it is already where it should be (D5's whole lesson).
        headroom: WEAPON_HEADROOM,
        // A gun patch is the report of one round, so its one-shots wait for
        // `trigger()` instead of firing once at setup and leaving nothing
        // behind to un-mute.
        oneShotsOnTrigger: true,
      };
      // Every gun at once (each its report, then its edges), in the
      // order the report lists them.
      const guns = await Promise.all(specs.map(async spec => {
        const audio = await loadEngineAudio(spec, gunOptions);
        if (!audio) return null;
        return {
          spec,
          audio,
          // The burst's edges, `press` and `release` (SND-12, SND-16).
          edges: await loadBurstEdges(spec, gunOptions),
          burst: false,
          // The voices belong on the gun, not the vehicle origin: a
          // Corsair's guns are 2.2 m out each wing.
          node: fireArmsNode(node, spec.fireArms) || node,
        };
      }));
      for (const gun of guns) if (gun) weapons.push(gun);

      // The parts (`PART_RULES`): one relatched patch per patch of the part's
      // script, in its order, the silent ones null.
      const parts = [];
      for (const spec of findPartSpecs(report, template)) {
        const rule = PART_RULES[String(spec.kind || '').toLowerCase()];
        const partNode = rule ? partNodeOf(node, spec.node) : null;
        if (!partNode) continue;
        const patches = await Promise.all((spec.patches || []).map(raw => {
          const layers = rule === 'always' ? (raw || []).filter(layer => layer.loop) : (raw || []);
          return layers.length ? loadEngineAudio(
            { template, engine: spec.node, script: spec.script, level: report?.level ?? null,
              layers, attachToListener: spec.attachToListener },
            { listener, getBuffer, oneShotsOnTrigger: true, relatch: true }) : null;
        }));
        if (patches.some(Boolean)) {
          parts.push({ spec, rule, node: partNode, patches, prev: null, rate: 0 });
        }
      }

      // Decoding took several awaits; anything could have happened. A build
      // the deadline cut short is also thrown away while it has tries left:
      // its missing samples were a stall, not a file that is not there.
      const stale = gen !== this.generation || this.disposed || !entry.want
          || this.vehicles.get(entry.key) !== entry;
      const retry = !stale && cut.size > 0 && entry.attempts < MAX_BUILD_ATTEMPTS;
      if (stale || retry) {
        engineAudio?.dispose();
        for (const weapon of weapons) {
          for (const audio of weaponPatches(weapon)) audio.dispose();
        }
        for (const part of parts) for (const audio of part.patches) audio?.dispose();
        if (retry) {
          console.warn(`vehicle audio: ${template} still waiting on ${[...cut].slice(0, 3).join(', ')}`
            + ` after ${this.buildDeadlineMs / 1000} s; trying again (${entry.attempts}/${MAX_BUILD_ATTEMPTS})`);
        }
        return;
      }
      if (cut.size) {
        console.warn(`vehicle audio: ${template} built without ${[...cut].slice(0, 3).join(', ')}`
          + ` after ${entry.attempts} attempts`);
      }

      if (engineAudio) {
        engineAudio.setMaster(this.getMaster());
        engineAudio.start();
      }
      for (const weapon of weapons) {
        weapon.audio.setMaster(0);   // silent until the trigger is pulled
        weapon.audio.start();
        for (const audio of edgePatches(weapon)) audio.start();
      }
      for (const part of parts) {
        for (const audio of part.patches) {
          if (!audio) continue;
          audio.setMaster(0);
          audio.start();
          // The creation trigger that a part of this class never lets go of.
          if (part.rule === 'always') audio.trigger();
        }
      }
      entry.parts = parts;
      entry.engineAudio = engineAudio;
      entry.engineNode = engineNode;
      entry.engineSpec = engineAudio ? engineSpec : null;
      entry.engineMissing = engineMissing;
      entry.weapons = weapons;
      entry.built = true;
      committed = true;
      entry.attempts = 0;
      const state = entry.drive?.state;
      if (state?.velocity) {
        entry.prevVelocity = {
          x: state.velocity.x, y: state.velocity.y, z: state.velocity.z,
        };
      }
    } catch (e) {
      // A nicety: a hull whose graph will not build is a silent hull, never
      // a page that stops. It is tried again on the retry beat.
      console.warn(`vehicle audio: could not build ${template}:`, e);
    } finally {
      clearTimeout(timer);
      for (const t of timers) clearTimeout(t);
      entry.building = false;
      if (!committed && entry.want && !this.disposed) {
        entry.retryAt = now() + this.buildRetryMs * Math.min(30, Math.max(1, entry.attempts));
      }
    }
  }

  /**
   * The gun patch bolted to the FireArms node this group fires, or null.
   *
   * Matched on node identity first — two Shermans carry the same bare
   * `Coaxial_browning` name and a suffix-stripping fallback would hand both
   * groups the first one's patch — then on the bare name, which is what
   * catches a group whose node was rebuilt.
   */
  /** Whether `node` is part of the hull `weapon`'s patch was built for. */
  _onHull(weapon, node) {
    for (const entry of this.vehicles.values()) {
      if (!entry.weapons.includes(weapon)) continue;
      for (let n = node; n; n = n.parent) if (n === entry.node) return true;
      return false;
    }
    return false;
  }

  weaponFor(groupNode) {
    if (!groupNode) return null;
    for (const entry of this.vehicles.values()) {
      for (const weapon of entry.weapons) {
        if (weapon.node === groupNode) return weapon;
      }
    }
    const name = groupNode.name;
    const bare = bareFireArmsName(name);
    for (const entry of this.vehicles.values()) {
      for (const weapon of entry.weapons) {
        if (weapon.spec.fireArms === name || weapon.spec.fireArms === bare) {
          return weapon;
        }
      }
    }
    return null;
  }

  /**
   * One round out of `groupNode`, if this rack holds its patch: Fire and Fire
   * Loop (SND-13). The first round of a burst also starts the latched Fire
   * Loop's one-shots, once (SND-14): a minigun's spin-up.
   */
  trigger(groupNode) {
    const weapon = this.weaponFor(groupNode);
    if (!weapon) return;
    // One patch serves every mount of its name on the hull, and it sounds
    // from the one that fired: the Prince of Wales's eight AA_POW_GunBarrel2
    // mounts shared the first's place, 192 m from a gunner at the fifth, and
    // his own gun was all but silent there (its 150..200 m ramp).
    if (weapon.node !== groupNode && this._onHull(weapon, groupNode)) weapon.node = groupNode;
    if (!weapon.burst) {
      weapon.burst = true;
      weapon.edges?.press?.trigger();
    }
    weapon.audio.trigger();
  }

  /**
   * The rounds out of `groupNode` have stopped (`gun-cycle.js`, SND-12,
   * SND-16): Release and Shell Bounce every time, MG distance when `distance`
   * says its 0.5..1.5 s gate has opened. The loops fall silent with the
   * trigger's gain gate, as they always have.
   */
  release(groupNode, { distance = false } = {}) {
    const weapon = this.weaponFor(groupNode);
    if (!weapon) return;
    weapon.burst = false;
    for (const [slot, audio] of weapon.edges?.release ?? []) {
      if (slot === '4' && !distance) continue;
      audio.trigger();
    }
  }

  /** One frame. `listenerPosition` and `listenerForward` are the camera's;
   *  `listenerSeat` (set by the page) is the seat it belongs to. */
  update(dt, listenerPosition, listenerForward = null) {
    if (this.disposed) return;
    // Churn beat: claims and releases used to be the only rebalances, and a
    // hull crewed for minutes could keep its graph long after it fell out of
    // the budget (measured at nine live hulls with twelve bots on Bocage).
    this.rebalanceIn = (this.rebalanceIn ?? 0) - dt;
    if (this.rebalanceIn <= 0) {
      this._rebalance(listenerPosition
        ? { x: listenerPosition.x, y: listenerPosition.y, z: listenerPosition.z }
        : null);
      this.rebalanceIn = 0.5;
    }
    const master = this.getMaster();
    const at = listenerPosition
      ? { x: listenerPosition.x, y: listenerPosition.y, z: listenerPosition.z }
      : this._listenerPos();
    const patches = [];
    for (const entry of this.vehicles.values()) {
      if (entry.demoting) {
        entry.demoteIn -= dt;
        if (entry.demoteIn <= 0) entry.dispose();
        continue;
      }
      if (!entry.built) continue;
      // No range gate: a voice has no maximum distance (`SetMaxDistance(1e9)`,
      // ledger SND-6), so a hull flying off thins as `minDistance / d` and
      // its script's own `Volume <- Distance` ramps, and never drops out. A
      // 300 m mute stood here until 2026-10-11 and cut FH's Zero, whose far
      // layer says `minDistance 55`, from 0.18 of full to nothing.
      const entryMaster = master;
      if (entry.engineAudio) {
        // `Engine::updateSound` (lnxded `0x0823e930`) stops the patch while
        // the Engine's running byte is clear, i.e. while nobody holds the
        // driver's seat (ledger PHY-14); a drive that keeps no byte plays.
        entry.engineAudio.setMaster(entry.drive?.engineRunning === false ? 0 : entryMaster);
        entry.engineAudio.setAttachedToListener(
          this._attached(entry, entry.engineNode, entry.engineSpec, 'engine'));
        const control = this._engineControl(entry, dt, listenerPosition);
        control.listenerForward = listenerForward;
        entry.engineAudio.evaluate(control);
        patches.push(entry.engineAudio);
      }
      for (const weapon of entry.weapons) {
        // A gain gate is only meaningful for a patch that has something
        // running to gate. A gun built entirely out of one-shots is silent
        // between rounds on its own.
        weapon.audio.setMaster(
          weapon.audio.hasLoops && !this._gunFiring(entry, weapon.spec.fireArms) ? 0 : entryMaster);
        weapon.audio.setAttachedToListener(
          this._attached(entry, weapon.node, weapon.spec, 'weapon'));
        // The edges are one-shots only, so no gain gate: silent between
        // their own triggers.
        for (const audio of edgePatches(weapon)) {
          audio.setMaster(entryMaster);
          audio.setAttachedToListener(weapon.audio.attached);
        }
        this._watchReload(weapon);
        this._weaponControl(weapon, dt, listenerPosition, listenerForward);
        for (const audio of weaponPatches(weapon)) patches.push(audio);
      }
      for (const part of entry.parts) {
        this._partTick(entry, part, dt, entryMaster, listenerPosition, listenerForward);
        for (const audio of part.patches) if (audio) patches.push(audio);
      }
    }
    // Every patch evaluated and none applied: the one moment the twins
    // between them can be settled (the file header, and `resolveAcross`).
    resolveAcross(patches);
    for (const patch of patches) patch.apply();
  }

  /**
   * A magazine change on this gun has just begun: its Reload slot, once
   * (`FireArms::Reload`, SND-17). Read off the gun's own reload clock
   * (`reloadOf`, the page's `FireState`) as it comes off zero, or starts over
   * on the frame the last change ended -- the edge `bot-visuals.js`
   * `watchReload` reads for a bot's torso.
   */
  _watchReload(weapon) {
    const left = this.reloadOf?.(weapon.node) ?? 0;
    const was = weapon.reloadLeft ?? 0;
    if (left > 0 && (!(was > 0) || left > was + 1e-6)) weapon.edges?.reload?.trigger();
    weapon.reloadLeft = left;
  }

  /**
   * One part's frame: its class's rule (`PART_RULES`) pressing and letting go
   * of its patches, then every patch evaluated against the part's own node.
   * Evaluated only: `update` applies it once the twins between patches are
   * settled, so the two tracks of one M1A1, both `moderntreads` at one rate,
   * are one voice.
   *
   * `Speed` and `Acceleration` are the hull's: the engine reads them off the
   * voice's own motion (the patch's velocity, ledger SND-18, whose writer was
   * not traced), and a part rides its hull.
   */
  _partTick(entry, part, dt, master, listenerPosition, listenerForward) {
    const rate = turnRate(part, dt);
    const moving = rate > PART_STILL;
    if (part.rule === 'turn') {
      for (const audio of part.patches) {
        if (!audio) continue;
        if (moving) audio.trigger();
        else audio.release();
      }
    } else if (part.rule === 'gear') {
      // Patch 0 travels up, patch 1 comes down (SND-21); `c_PILandingGear`
      // is the aircraft's own state, 1 up (aircraft.js `autoGear`).
      const [goingUp, comingDown] = part.patches;
      const up = (entry.drive?.input?.('c_PILandingGear') ?? 0) >= 0.5;
      const [playing, other] = up ? [goingUp, comingDown] : [comingDown, goingUp];
      // A leg travels at its own `setMaxSpeed` (vehicle-base.js
      // `advanceSurfaces`). Faster than that is the page re-posing it -- a
      // replay's seek, a hull put back at its spawn -- not travel, and an
      // engine object never jumps (the ctor seeds the last angles from the
      // current ones, lnxded 0x08241350), so nothing plays for it.
      if (moving && rate > GEAR_SNAP * gearSpeed(part.node)) {
        part.rate = 0;
      } else if (moving) {
        playing?.trigger();
        other?.release();
      } else {
        playing?.release();
      }
    }
    if (!part.pos) {
      part.pos = { x: 0, y: 0, z: 0 };
      part.quat = { x: 0, y: 0, z: 0, w: 1 };
    }
    if (part.node.updateWorldMatrix) part.node.updateWorldMatrix(true, false);
    const e = part.node.matrixWorld?.elements;
    if (e) {
      part.pos.x = e[12]; part.pos.y = e[13]; part.pos.z = e[14];
      quatFromElements(e, part.quat);
    }
    const state = entry.drive?.state;
    const v = state?.velocity;
    const control = {
      dt,
      rpm: 0,
      // A RotationalBundle's slot 0 is its turning rate (SND-20); a part
      // that writes none reads 0 (SND-18).
      default: part.rule === 'turn' ? rate : 0,
      speed: state ? (state.airspeed || (v ? Math.hypot(v.x, v.y, v.z) : 0)) : 0,
      acceleration: entry.accel,
      position: part.pos,
      quaternion: part.quat,
      listenerPosition,
      listenerForward,
    };
    // Only a RotationalBundle hands its sound the listener test (SND-3).
    const attached = part.rule === 'turn' && this._attached(entry, part.node, part.spec, 'part');
    for (const audio of part.patches) {
      if (!audio) continue;
      audio.setMaster(master);
      audio.setAttachedToListener(attached);
      audio.evaluate(control);
    }
  }

  /** Every `.ssc` control source one hull's engine is worth this frame. */
  _engineControl(entry, dt, listenerPosition) {
    const state = entry.drive?.state;
    if (entry.worldPos === null) {
      // Lazily allocated: most hulls are cold most of the time and a Vector3
      // each would be pure waste. Plain objects are enough — EngineAudio
      // reads `.x/.y/.z` and nothing else.
      entry.worldPos = { x: 0, y: 0, z: 0 };
      entry.worldQuat = { x: 0, y: 0, z: 0, w: 1 };
    }
    let e = null;
    if (entry.engineNode) {
      if (entry.engineNode.updateWorldMatrix) {
        entry.engineNode.updateWorldMatrix(true, false);
      }
      e = entry.engineNode.matrixWorld?.elements ?? null;
      if (e) {
        entry.worldPos.x = e[12]; entry.worldPos.y = e[13]; entry.worldPos.z = e[14];
        quatFromElements(e, entry.worldQuat);
      }
    }
    let speed = 0;
    let diveAngle = 0;
    if (state) {
      const v = state.velocity;
      speed = state.airspeed || (v ? Math.hypot(v.x, v.y, v.z) : 0);
      if (dt > 0 && v && entry.prevVelocity) {
        const a = Math.hypot(v.x - entry.prevVelocity.x,
                             v.y - entry.prevVelocity.y,
                             v.z - entry.prevVelocity.z) / dt;
        entry.accel += (a - entry.accel) * Math.min(1, dt * ACCEL_SMOOTHING);
        entry.prevVelocity.x = v.x;
        entry.prevVelocity.y = v.y;
        entry.prevVelocity.z = v.z;
      }
    }
    // `Engine::DiveAngle` is the Engine's control slot 1, which
    // `Engine::updateSound` (lnxded 0x0823e930, ledger SND-24) writes as
    // `(pi/2 - acos(clamp(d, 0, 1))) * 2/pi` = `(2/pi) asin(d)`, `d` the
    // descent of the Engine's own nose (its row 2 dotted with (0, -1, 0)):
    // the dive in degrees over 90, 0 level or nose-up, 1 straight down, and
    // no speed in it. The page's frame has the nose on local -Z (aircraft.js
    // FORWARD), so the descent is the world matrix's column 2 y over its
    // length; a hull without an engine node reads its drive's orientation.
    const descent = noseDescent(e, state?.orientation);
    if (descent > 0) diveAngle = (2 / Math.PI) * Math.asin(Math.min(1, descent));
    return {
      dt,
      // The already-spooled engine value, NOT the stick. Cars write gearbox
      // revs; tanks write the feedbackLoop load reading. Land `.ssc` scripts
      // read the same value as controlSource Default. An aircraft answers
      // for the Engine its script is loaded on: that engine's own revs, up
      // to the gearbox's 1.2 (`Aircraft.engineRpm`, `Engine::updateSound`
      // `0x0823e930`), which is what brings in a jet's afterburner layer.
      rpm: entry.drive?.engineRpm?.(entry.engineSpec?.engine) ?? (state ? state.throttle : 0),
      speed,
      acceleration: entry.accel,
      diveAngle,
      position: entry.worldPos,
      quaternion: entry.worldQuat,
      listenerPosition,
    };
  }

  /** A gun patch needs none of the engine's rpm/speed/dive plumbing. Evaluated
   *  only: `update` applies it once the twins between patches are settled. */
  _weaponControl(weapon, dt, listenerPosition, listenerForward = null) {
    if (!weapon._pos) {
      weapon._pos = { x: 0, y: 0, z: 0 };
      weapon._quat = { x: 0, y: 0, z: 0, w: 1 };
    }
    if (weapon.node?.updateWorldMatrix) weapon.node.updateWorldMatrix(true, false);
    const e = weapon.node?.matrixWorld?.elements;
    if (e) {
      weapon._pos.x = e[12]; weapon._pos.y = e[13]; weapon._pos.z = e[14];
      quatFromElements(e, weapon._quat);
    }
    const control = {
      dt,
      position: weapon._pos,
      quaternion: weapon._quat,
      listenerPosition,
      listenerForward,
    };
    for (const audio of weaponPatches(weapon)) audio.evaluate(control);
  }

  /**
   * Whether a gun this patch belongs to is firing, tolerating the instance
   * suffix: the hull's own claimed groups of the patch's FireArms name —
   * two Shermans must not gate each other's coax — else the page's player
   * groups, which is what the single-seat path consulted. Any one of them:
   * a destroyer's four `Browning` mounts share the one patch, and a gunner
   * on the third used to leave it shut because only the first was asked.
   *
   * `firing` is the trigger (play); `sounding` is a replayed gun's, whose
   * rounds come from a recording rather than a trigger and which the replay
   * holds up while they leave (replay-hulls.js `holdSound`).
   */
  _gunFiring(entry, fireArms) {
    const want = bareFireArmsName(fireArms);
    const named = group => group && bareFireArmsName(group.node?.name) === want;
    const own = entry.groups.filter(named);
    const groups = own.length ? own : (this.playerGroups || []).filter(named);
    return groups.some(group => group.firing || group.sounding);
  }

  /** What the rack is doing, for headless checks. */
  snapshot() {
    const vehicles = [];
    for (const entry of this.vehicles.values()) {
      vehicles.push({
        key: entry.key,
        want: entry.want,
        built: entry.built,
        building: entry.building,
        attempts: entry.attempts,
        demoting: entry.demoting,
        template: entry.node?.userData?.control || entry.node?.name || null,
        driven: !!entry.drive,
        claims: entry.claims.size,
        engine: entry.engineAudio ? entry.engineAudio.snapshot() : null,
        engineControl: entry.engineNode?.userData?.control ?? null,
        weapons: entry.weapons.map(w => ({
          fireArms: w.spec.fireArms,
          node: w.node?.name ?? null,
          ...w.audio.snapshot(),
          burst: w.burst,
          press: w.edges?.press?.snapshot() ?? null,
          release: Object.fromEntries([...(w.edges?.release ?? [])]
            .map(([slot, audio]) => [slot, audio.snapshot()])),
          reload: w.edges?.reload?.snapshot() ?? null,
        })),
        parts: entry.parts.map(p => ({
          node: p.spec.node,
          kind: p.spec.kind,
          rule: p.rule,
          rate: p.rate,
          patches: p.patches.map(audio => audio?.snapshot() ?? null),
        })),
      });
    }
    return {
      vehicles,
      live: vehicles.filter(v => v.built).length,
      maxLive: MAX_LIVE_VEHICLES,
    };
  }
}

/** A column-major THREE matrix's upper 3x3, as a quaternion. */
/**
 * How far an Engine's nose points down: the world y of its local -Z axis,
 * negated, for a column-major world matrix `m`, else for a unit quaternion
 * `q`. 0 level, 1 straight down, negative nose-up.
 */
export function noseDescent(m, q) {
  if (m) {
    const len = Math.hypot(m[8], m[9], m[10]);
    return len > 0 ? m[9] / len : 0;
  }
  if (q) {
    // -Z rotated by q: its y is -2 (y z - w x); the descent is minus that.
    return 2 * (q.y * q.z - q.w * q.x);
  }
  return 0;
}

function quatFromElements(m, out) {
  const t = m[0] + m[5] + m[10];
  let x, y, z, w;
  if (t > 0) {
    const s = Math.sqrt(t + 1) * 2;
    w = 0.25 * s;
    x = (m[6] - m[9]) / s; y = (m[8] - m[2]) / s; z = (m[1] - m[4]) / s;
  } else if (m[0] > m[5] && m[0] > m[10]) {
    const s = Math.sqrt(1 + m[0] - m[5] - m[10]) * 2;
    w = (m[6] - m[9]) / s; x = 0.25 * s;
    y = (m[4] + m[1]) / s; z = (m[8] + m[2]) / s;
  } else if (m[5] > m[10]) {
    const s = Math.sqrt(1 + m[5] - m[0] - m[10]) * 2;
    w = (m[8] - m[2]) / s; x = (m[4] + m[1]) / s;
    y = 0.25 * s; z = (m[9] + m[6]) / s;
  } else {
    const s = Math.sqrt(1 + m[10] - m[0] - m[5]) * 2;
    w = (m[1] - m[4]) / s; x = (m[8] + m[2]) / s;
    y = (m[9] + m[6]) / s; z = 0.25 * s;
  }
  out.x = x; out.y = y; out.z = z; out.w = w;
  return out;
}
