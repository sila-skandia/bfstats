// The headless runner's vehicle path (`sim/stage.mjs`) on a real extracted
// level: one recipe per run, printed as one JSON line. Run by
// `tests/test_sim_vehicles.py`, which finds the untracked maps tree.
//
//   node tests/sim_vehicles_harness.mjs <viewer assets dir> <recipe>
//
// The recipes are the live ones from features/bf1942-ai-research-2026-09-21/
// PARITY_STATUS_2026-09-23.md (a bot seated with the page's `__botMount`
// law: the nearest free seat of a template; a target frozen with
// `soldier.spawn` + `setPosition` + `tick = () => {}`), played in the runner.

import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIM = path.join(HERE, '..', 'sim');
const { viewerDir, loadViewerModules, seedMathRandom, routeConsole } = await import(path.join(SIM, 'env.mjs'));
const { realLevel } = await import(path.join(SIM, 'level.mjs'));
const { Match } = await import(path.join(SIM, 'match.mjs'));

const [assets, recipe] = process.argv.slice(2);
const SEED = 7;
/** The loader the stage hands the wreck path. A run that only wants the fall
 *  leaves it null (`stage.mjs` then never resolves a load). */
let wreckLoader = null;
const M = await loadViewerModules(viewerDir(path.join(HERE, '..', 'viewer')));
routeConsole(true);

async function start(map, botsPerSide = 4, seed = SEED, mod = null) {
  seedMathRandom(seed);
  const maps = mod ? path.join(assets, 'maps', 'mods', mod) : path.join(assets, 'maps');
  const level = await realLevel(M, { maps, models: path.join(assets, 'models'), map });
  seedMathRandom(seed);
  const match = new Match({ M, level, botsPerSide, duration: 3600, seed, sink: null, wreckLoader });
  match.setup();
  return match;
}

const bot = (match, id) => match.bots.find(b => b.playerId === id);

/** The wreck glb the page would fetch, read off disk and parsed through the
 *  viewer's own `GLTFLoader` the way the level's scene is (`sim/level.mjs`).
 *  `placeWreck` awaits `loadAsync` and takes `.scene` off it, so this does what
 *  the page's loader does when the file is there and the network is not.
 *
 *  Textures are stripped before the parse: three's loader decodes images
 *  through `self`, which node does not have, and a model glb carries them
 *  (the scene glb does not — which is why `sim/level.mjs` can parse one).
 *  What this run has to answer is whether the graph arrives and what it is
 *  parented to, not what it looks like. */
async function realWreckLoader() {
  const GLTFLoader = await M.loadGltfLoader();
  const dir = path.join(assets, 'models');
  return {
    async loadAsync(url) {
      const name = path.basename(String(url).split('?')[0]);
      const buf = await fs.readFile(path.join(dir, name));
      // The glb's own bytes, not the Buffer's backing store: a Buffer under
      // 4 KB is a view into Node's shared pool, at an offset.
      const stripped = stripTextures(buf);
      const data = stripped.buffer.slice(stripped.byteOffset, stripped.byteOffset + stripped.byteLength);
      return await new Promise((resolve, reject) => new GLTFLoader().parse(data, '', resolve, reject));
    },
  };
}

/** The same glb with every material reference and image/texture table gone,
 *  the JSON chunk re-padded to its original length (trailing spaces are legal
 *  padding, and the new JSON is always shorter). */
function stripTextures(buf) {
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  for (const mesh of json.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      delete prim.material;
      for (const key of ['extensions', 'extras']) if (key in prim) delete prim[key];
    }
  }
  json.images = [];
  json.textures = [];
  json.samplers = [];
  delete json.materials;
  let text = Buffer.from(JSON.stringify(json), 'utf8');
  if (text.length > jsonLen) throw new Error(`stripped JSON grew: ${text.length} > ${jsonLen}`);
  if (text.length < jsonLen) text = Buffer.concat([text, Buffer.alloc(jsonLen - text.length, 0x20)]);
  const out = Buffer.concat([buf.subarray(0, 20), text, buf.subarray(20 + jsonLen)]);
  return out;
}

/** Whether a hull's pad is a free cell of the vehicle map. The viewer's map
 *  paints the pad of El Alamein's nearest Allied Sherman (1685, -736) inside
 *  a 30 x 25 m blocked patch (nav-map.js fills an object's clip band per
 *  cell, an INVENTION; the engine draws outlines), so a bot seated there has
 *  never stood on a valid cell, `actionStatusDecision` has no box of its own,
 *  and its route out ends pressed on a static 1.8 m off the bow that the
 *  map does not show (ledger AI-85). */
function padFree(match, cand) {
  const nav = match.stage.units.vehicleNav();
  if (!nav) return true;
  const gx = Math.floor(cand.pos[0] / nav.cellSize), gz = Math.floor(-cand.pos[2] / nav.cellSize);
  return nav.blocked[gz * nav.width + gx] === 0;
}

/** `__botMount`: the nearest free seat of `template` (`driver`: its root);
 *  `freePad` skips a hull whose pad the vehicle map paints blocked. */
function mount(match, b, template, seat = 'driver', { freePad = false } = {}) {
  const p = b.getPosition();
  const cands = match.stage.units.candidates().filter(c => !c.occupiedBy && c.template === template
    && (seat === 'driver' ? c.isRoot : c.seatId === seat) && (!freePad || padFree(match, c)));
  cands.sort((x, y) => Math.hypot(x.pos[0] - p[0], x.pos[2] - p[2]) - Math.hypot(y.pos[0] - p[0], y.pos[2] - p[2]));
  if (!cands.length) throw new Error(`no free ${template} ${seat}`);
  if (!match.referee.enterVehicle(b, cands[0])) throw new Error(`could not seat ${b.playerId} in ${template}`);
  return cands[0];
}

/** Point some bots' orders somewhere else, held the way the SAI holds an
 *  order: one object per bot for as long as the SAI's own order stands. The
 *  referee reads `waypointsOf` every tick and `planMoveTo` keeps its plan
 *  only while that is the same object, so the fresh copy per read these
 *  recipes used to return rebuilt the plan every tick, and its
 *  `InfanteryResetControls` threw the route away with it. `goals` maps a
 *  player id to the fields that replace the order's own. */
function redirectOrders(match, goals) {
  const sai = match.referee.strategy;
  const waypointsOf = sai.waypointsOf.bind(sai);
  const held = new Map();
  sai.waypointsOf = id => {
    const wp = waypointsOf(id);
    if (!goals[id] || !wp) return wp;
    let h = held.get(id);
    if (h?.from !== wp) held.set(id, h = { from: wp, order: { ...wp, ...goals[id] } });
    return h.order;
  };
}

/** Every other bot stops thinking, out of the way (the recipes' freeze). */
function freezeOthers(match, keep) {
  for (const b of match.bots) if (!keep.includes(b.playerId)) b.tick = () => {};
}

/** A frozen soldier at (x, z) on the ground, facing `yaw`. */
function plant(match, b, x, z, yaw = 0) {
  const y = match.groundAt(x, z);
  match.world.player(b.playerId).soldier.spawn(x, y, z, yaw);
  b.setPosition(x, y, z);
  b.route = null;
  b.onRespawn();
  b.tick = () => {};
}

/** The hull's forward on x/z (its -z column), and its position. */
function hullFrame(match, b) {
  const node = b.vehicle.node;
  node.updateWorldMatrix(true, false);
  const e = node.matrixWorld.elements;
  const f = [-e[8], -e[10]];
  const len = Math.hypot(f[0], f[1]) || 1;
  return { x: e[12], y: e[13], z: e[14], fx: f[0] / len, fz: f[1] / len };
}

function run(match, seconds, until = null) {
  const end = match.clock + seconds;
  while (match.clock < end - 1e-9) {
    match.step();
    if (until?.()) break;
  }
}

const eventsOf = (match, type) => match.events.filter(e => e.type === type);
const round = v => Math.round(v * 1000) / 1000;

const recipes = {
  /** A bot takes a tank's wheel: the hull's one drive is the real
   *  `TrackedVehicle`, adopted into the body world, and it moves the node. */
  async drive() {
    const match = await start('el_alamein');
    const b = bot(match, 'bot_1');
    const cand = mount(match, b, 'Sherman', 'driver', { freePad: true });
    const drive = b.vehicle.drive;
    const owner = match.stage.ownerOf(b.vehicle.node);
    const from = { ...drive.state.position };
    const bodyWorld = match.world.bodyWorld;
    const parked = [...bodyWorld.entries.values()].filter(e => e.parked).length;
    const adopted = !!bodyWorld.get(owner)?.driven;
    const trail = createHash('sha256');
    for (let i = 0; i < 40 * 30; i++) {
      match.step();
      const s = drive.state.position;
      trail.update(`${round(s.x)},${round(s.y)},${round(s.z)};`);
    }
    const s = drive.state.position;
    const node = b.vehicle.node;
    node.updateWorldMatrix(true, false);
    const e = node.matrixWorld.elements;
    return {
      template: cand.template, driveClass: drive.constructor.name, adopted, parkedBodies: parked,
      moved: Math.hypot(s.x - from.x, s.z - from.z), nodeOff: Math.hypot(e[12] - s.x, e[13] - s.y, e[14] - s.z),
      stillMounted: !!b.vehicle, trail: trail.digest('hex'),
    };
  },

  /** Parked hulls are obstacles: a Sherman on its pad is in the static
   *  index (a round's ray stops on it) and is a parked body; driven away, it
   *  answers where it stands (`setMovedOwner`) and not on its pad. */
  async obstacle() {
    const match = await start('el_alamein');
    const b = bot(match, 'bot_1');
    const cand = match.stage.units.candidates().filter(c => c.template === 'Sherman' && c.isRoot && padFree(match, c))
      .sort((x, y) => Math.hypot(x.pos[0] - b.position[0], x.pos[2] - b.position[2])
        - Math.hypot(y.pos[0] - b.position[0], y.pos[2] - b.position[2]))[0];
    const owner = match.stage.ownerOf(cand.node);
    const collider = match.stage.collider;
    // A ray straight down onto the hull's origin from 20 m up.
    const rayAt = (x, y, z) => {
      const hit = collider.cast(x, y + 20, z, 0, -1, 0, 40, -1);
      return hit ? { owner: hit.owner, t: round(hit.t) } : null;
    };
    const pad = [...cand.pos];
    const before = rayAt(...pad);
    const parked = !!match.world.bodyWorld.get(owner)?.parked;
    const bodyOwner = !!collider.statics._body?.[owner];
    if (!match.referee.enterVehicle(b, cand)) throw new Error('could not seat the driver');
    run(match, 40);
    const s = b.vehicle.drive.state.position;
    const moved = Math.hypot(s.x - pad[0], s.z - pad[2]);
    return {
      owner, parked, bodyOwner, before, moved: round(moved),
      atPad: rayAt(...pad), atHull: rayAt(s.x, s.y, s.z),
    };
  },

  /** The same tank against a frozen soldier 40 m ahead: its guns are the
   *  page's `GunFire` groups, and the round that lands is billed through
   *  `applyVehicleHit` (the direct hit on a soldier body, or the splash). */
  async gun() {
    const match = await start('el_alamein');
    const b = bot(match, 'bot_1');
    const target = match.bots.find(o => o.team !== b.team);
    mount(match, b, 'Sherman');
    freezeOthers(match, [b.playerId]);
    run(match, 1);
    const h = hullFrame(match, b);
    plant(match, target, h.x + h.fx * 40, h.z + h.fz * 40, Math.atan2(-h.fx, -h.fz));
    const armor = match.world.armorOf(target.playerId);
    run(match, 30, () => armor.destroyed);
    const kill = eventsOf(match, 'kill').find(e => e.victim === target.playerId) ?? null;
    return {
      killed: armor.destroyed, kill, rounds: match.stats.get(b.playerId).vehicleRounds,
      fired: eventsOf(match, 'vehicle_fire').map(e => `${e.template}:${e.gun}`), t: round(match.clock),
    };
  },

  /** A fixed gun: a bot takes an AA gun (`bot-units.js` lists the level's
   *  `gun` roots; it has no drive) and fires at a frozen soldier down its
   *  rest line. The gun sits in a sandbag pit whose lip is above its
   *  muzzle. A Fixed unit's Fire is `BBFireInfantery` (Brief R, ledger
   *  AI-124): it scores only what its side has spotted, and in range only
   *  with a clear line from its camera, so the soldier stands at the first
   *  spot 40 m or more out (and within 30 m of the rest line) that the
   *  seat's camera sees at 0.3 m (the lowest of the page's soldier sense
   *  heights): the lip hides the flat, a rise 100 m out does not (`hidden`
   *  plants him 60 m out behind the lip instead: no spot, no round). The
   *  rounds fly and land, which is the page's flight and impact. */
  async fixedGun(hidden = false) {
    const match = await start('el_alamein');
    const b = bot(match, 'bot_1');
    const target = match.bots.find(o => o.team !== b.team);
    const cand = mount(match, b, 'AA_Allies');
    freezeOthers(match, [b.playerId]);
    run(match, 1);
    const h = hullFrame(match, b);
    const seat = b.vehicle.occupancy;
    const cam = seat.seatInfo(seat.seatId)?.camera;
    cam.updateWorldMatrix(true, false);
    const eye = [cam.matrixWorld.elements[12], cam.matrixWorld.elements[13], cam.matrixWorld.elements[14]];
    const collider = match.stage.collider;
    const sees = (x, z, up = 0.3) => {
      const to = [x, match.groundAt(x, z) + up, z];
      const d = [to[0] - eye[0], to[1] - eye[1], to[2] - eye[2]];
      const len = Math.hypot(...d);
      return !collider.cast(eye[0], eye[1], eye[2], d[0] / len, d[1] / len, d[2] / len, len - 0.05, b._selfOwner());
    };
    let spot = null;
    for (let r = 40; !hidden && r <= 200 && !spot; r += 5) {
      for (const s of [0, 10, -10, 20, -20, 30, -30]) {
        const x = h.x + h.fx * r - h.fz * s, z = h.z + h.fz * r + h.fx * s;
        if (sees(x, z)) { spot = [x, z]; break; }
      }
    }
    spot ??= [h.x + h.fx * 60, h.z + h.fz * 60];
    plant(match, target, spot[0], spot[1], Math.atan2(-h.fx, -h.fz));
    const armor = match.world.armorOf(target.playerId);
    const hp = armor.hitPoints;
    let bodyHits = 0;
    const landed = new Map();
    const onImpact = match.stage.guns.onImpact;
    match.stage.guns.onImpact = record => {
      const name = record?.target ?? match.stage.collider.statics.ownerNodes[record?.owner]?.name ?? 'terrain';
      landed.set(name, (landed.get(name) ?? 0) + 1);
      if (record?.target === target.playerId) bodyHits++;
      onImpact(record);
    };
    // The gun first finds him by its Scout sweep (about 20 s here).
    run(match, 45, () => armor.destroyed);
    const kill = eventsOf(match, 'kill').find(e => e.victim === target.playerId) ?? null;
    return {
      kind: cand.kind, seat: b.vehicle?.seatId ?? null, drive: !!b.vehicle?.drive,
      rounds: match.stats.get(b.playerId).vehicleRounds, landed: Object.fromEntries(landed), bodyHits,
      lost: round(hp - armor.hitPoints), killed: armor.destroyed, kill,
      fired: eventsOf(match, 'vehicle_fire').map(e => `${e.kind}:${e.template}:${e.gun}`),
      spot: round(Math.hypot(spot[0] - h.x, spot[1] - h.z)), spotted: !!b.senses.memory.get(target.playerId),
    };
  },

  async fixedGunHidden() { return recipes.fixedGun(true); },

  /** Brief K item 1: a bot takes a fixed gun by itself. An Allied bot stands
   *  30 m from the free AA gun by the airfield (the only unit within the
   *  Change radius); an Axis bot's Bf 109 is held 40 m up, 80 m out,
   *  crossing at 50 m/s, where the Allied bot sees it (`spottedAt`). Nothing seats him:
   *  his own Change weighs the gun (`basicTemp` 9 plus its fire strength)
   *  against staying on foot. Before the fix the gun scored its strategic
   *  strength 0 and its door, inside its own footprint, failed the map
   *  test, so no bot ever took one. */
  async takeAA() {
    const match = await start('el_alamein');
    const gunner = match.bots.find(o => o.team === 2);
    const pilot = match.bots.find(o => o.team === 1);
    const gun = match.stage.units.candidates().find(c => c.template === 'AA_Allies' && c.isRoot && !c.occupiedBy
      && Math.hypot(c.pos[0] - 1575, c.pos[2] + 679) < 5);
    if (!gun) throw new Error('no AA_Allies_1');
    const plane = mount(match, pilot, 'bf109');
    freezeOthers(match, [gunner.playerId]);
    pilot.tick = () => {};
    const drive = pilot.vehicle.drive;
    const [gx, gy, gz] = gun.pos;
    const hold = () => {
      const t = match.clock;
      const s = drive.state;
      s.position.set(gx - 100 + ((t * 50) % 200), gy + 40, gz - 80);
      s.velocity.set(50, 0, 0);
    };
    hold();
    // The gunner 30 m from the gun, facing the plane's pass.
    const ax = gx - 30, az = gz;
    const ay = match.groundAt(ax, az);
    match.world.player(gunner.playerId).soldier.spawn(ax, ay, az, Math.atan2(30, -80));
    gunner.setPosition(ax, ay, az);
    gunner.route = null;
    gunner.onRespawn();
    let best = null, took = null, spottedAt = null;
    run(match, 30, () => {
      hold();
      const r = gunner._changeResult;
      if (r?.best?.cand && !best) best = { template: r.best.cand.template, t: round(match.clock), u: round(r.urgency ?? 0) };
      if (gunner.vehicle && !took) took = { template: gunner.vehicle.template, seat: gunner.vehicle.seatId, t: round(match.clock) };
      if (spottedAt === null && gunner.senses.spottedEnemies().some(m => m.id === pilot.playerId)) spottedAt = round(match.clock);
      return !!took;
    });
    return { gunDist: round(Math.hypot(ax - gx, az - gz)), plane: plane.template, best, took, spottedAt,
             value: gun.value, noPathfinding: gun.noPathfinding };
  },

  /** Brief K item 2: two Allied Spitfires head-on. Both bots' planes are put
   *  in the air 600 m apart at 150 m, each flying at 55 m/s toward the other
   *  and ordered to the other's start; every other bot is frozen. The pilots
   *  see each other's hull as their own side's and `BBAvoid` predicts the
   *  collision 5 s out; `avoid` counts their ticks in Avoid, `closest` is the
   *  least distance between the hulls. `headOnNoAvoid` is the control, the
   *  Avoid behaviour switched off. */
  async headOn(noAvoid = false) {
    const match = await start('el_alamein');
    const allies = match.bots.filter(o => o.team === 2);
    const [a, b] = allies;
    mount(match, a, 'Spitfire');
    mount(match, b, 'Spitfire');
    freezeOthers(match, [a.playerId, b.playerId]);
    const cx = 1000, cz = -1000;
    const gy = match.groundAt(cx, cz) + 150;
    const place = (bot, x, z, dirX) => {
      const s = bot.vehicle.drive.state;
      s.position.set(x, gy, z);
      s.velocity.set(55 * dirX, 0, 0);
      // The nose (-z in the model) along +x or -x: a yaw of -90 or +90 deg.
      s.orientation.setFromAxisAngle({ x: 0, y: 1, z: 0 }, dirX > 0 ? -Math.PI / 2 : Math.PI / 2);
      s.angularVelocity?.set?.(0, 0, 0);
      bot._airborne = true;
    };
    place(a, cx - 300, cz, 1);
    place(b, cx + 300, cz, -1);
    redirectOrders(match, { [a.playerId]: { point: [cx + 600, cz], radius: 40 },
                            [b.playerId]: { point: [cx - 600, cz], radius: 40 } });
    // They fly their orders: nothing to shoot at, no seat to change to.
    for (const bot of [a, b]) { bot._urgencyFire = () => 0; bot._urgencyChange = () => 0; bot._urgencyScout = () => 0; }
    if (noAvoid) for (const bot of [a, b]) bot._urgencyAvoid = () => 0;
    let closest = Infinity, avoid = 0;
    run(match, 15, () => {
      const pa = a.vehicle?.drive?.state?.position, pb = b.vehicle?.drive?.state?.position;
      if (pa && pb) closest = Math.min(closest, Math.hypot(pa.x - pb.x, pa.y - pb.y, pa.z - pb.z));
      for (const bot of [a, b]) if (bot.currentBehaviour === 'Avoid') avoid++;
      return !a.vehicle || !b.vehicle;
    });
    return { closest: round(closest), avoid, destroyed: eventsOf(match, 'vehicle_destroyed').map(e => e.vehicle),
             mounted: [!!a.vehicle, !!b.vehicle] };
  },

  async headOnNoAvoid() { return recipes.headOn(true); },

  /** Brief K item 3: a Sherman and a PanzerIV ordered onto North outpost
   *  (874, -1816, radius 50) from their bases, every other bot frozen.
   *  While both are within 250 m of the flag each second samples each
   *  driver's behaviour, its Fire and MoveTo urgencies, whether it holds the
   *  other as its target, and the line between them from the eye
   *  (`_eye()`, the sensing ray) and from the gun (`_aimOrigin()`): blocked
   *  by the terrain or a static. Reports the captures, the rounds each side
   *  fired, who died and how close each hull came to the flag. */
  async tankDuel() {
    const match = await start('el_alamein');
    const axis = match.bots.find(o => o.team === 1);
    const allied = match.bots.find(o => o.team === 2);
    mount(match, axis, 'PanzerIV');
    mount(match, allied, 'Sherman', 'driver', { freePad: true });
    freezeOthers(match, [axis.playerId, allied.playerId]);
    const flag = [874.005, 51.59, -1815.98];
    const onFlag = { point: [flag[0], flag[2]], radius: 20 };
    redirectOrders(match, { [axis.playerId]: onFlag, [allied.playerId]: onFlag });
    const collider = match.stage.collider;
    const blocked = (from, to, self = -1) => {
      const d = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
      const len = Math.hypot(...d);
      const hit = collider.cast(from[0], from[1], from[2], d[0] / len, d[1] / len, d[2] / len, len - 3, self);
      return hit ? (collider.statics.ownerNodes?.[hit.owner]?.name ?? (hit.owner < 0 ? 'terrain' : `owner ${hit.owner}`)) : null;
    };
    const samples = [];
    let next = 0;
    const toFlag = b => Math.hypot(b.position[0] - flag[0], b.position[2] - flag[2]);
    const near = b => b.vehicle && toFlag(b) < 250;
    const nearest = { axis: Infinity, allied: Infinity };
    run(match, 240, () => {
      if (axis.vehicle) nearest.axis = Math.min(nearest.axis, toFlag(axis));
      if (allied.vehicle) nearest.allied = Math.min(nearest.allied, toFlag(allied));
      if (match.clock >= next && near(axis) && near(allied)) {
        next = match.clock + 1;
        const row = { t: round(match.clock), d: round(Math.hypot(axis.position[0] - allied.position[0], axis.position[2] - allied.position[2])) };
        for (const [name, b, o] of [['axis', axis, allied], ['allied', allied, axis]]) {
          const target = [o.position[0], o.position[1] + 1.5, o.position[2]];
          row[name] = { beh: b.currentBehaviour, fire: round(b.urgency.Fire), moveTo: round(b.urgency.MoveTo), target: b.firingTarget,
                        eyeBlocked: blocked(b._eye(), target, b._selfOwner()), gunBlocked: blocked(b._aimOrigin(), target, b._selfOwner()),
                        seen: b.senses.memory.get(o.playerId)?.seen ?? null };
        }
        samples.push(row);
      }
      return !axis.vehicle || !allied.vehicle;
    });
    const stats = id => match.stats.get(id);
    return {
      samples: samples.length, first: samples[0] ?? null, last: samples[samples.length - 1] ?? null,
      nearest: { axis: round(nearest.axis), allied: round(nearest.allied) },
      captures: eventsOf(match, 'capture').map(e => `${round(e.t)} ${e.flag} ${e.from}->${e.to} ${e.by}`),
      rounds: { axis: stats(axis.playerId).vehicleRounds, allied: stats(allied.playerId).vehicleRounds },
      destroyed: eventsOf(match, 'vehicle_destroyed').map(e => `${round(e.t)} ${e.vehicle} by ${e.killer}`),
      share: (() => {
        const out = { axis: {}, allied: {} };
        for (const r of samples) for (const k of ['axis', 'allied']) out[k][r[k].beh] = (out[k][r[k].beh] ?? 0) + 1;
        return out;
      })(),
      blockedShare: (() => {
        const out = { axisEye: 0, axisGun: 0, alliedEye: 0, alliedGun: 0, axisSeen: 0, alliedSeen: 0, axisTarget: 0, alliedTarget: 0 };
        for (const r of samples) {
          if (r.axis.eyeBlocked) out.axisEye++; if (r.axis.gunBlocked) out.axisGun++;
          if (r.allied.eyeBlocked) out.alliedEye++; if (r.allied.gunBlocked) out.alliedGun++;
          if (r.axis.seen) out.axisSeen++; if (r.allied.seen) out.alliedSeen++;
          if (r.axis.target === allied.playerId) out.axisTarget++; if (r.allied.target === axis.playerId) out.alliedTarget++;
        }
        return out;
      })(),
      end: { axis: axis.position.map(round), allied: allied.position.map(round), alliedRouteFailures: stats(allied.playerId).routeFailures, alliedBeh: allied.currentBehaviour, alliedMounted: !!allied.vehicle },
    };
  },

  /** Brief P item 3: K's North outpost pair (`tankDuel`, 2026-09-24 at
   *  363d6dc1: both in Fire 158.7 m apart for 68 of 75 samples, the line
   *  blocked by `Stones_Africa_L_M1_4` one way and the terrain the other, 0
   *  rounds) set down where K's run left them, facing each other, every
   *  other bot frozen and both ordered onto the flag. Each second: the gap,
   *  each driver's behaviour and approach move; then the rounds each side
   *  fired and who died. `noApproach` holds both in the old plan (the
   *  approach's S forced true) as the control. */
  async tankApproach(noApproach = false) {
    const match = await start('el_alamein');
    const axis = match.bots.find(o => o.team === 1);
    const allied = match.bots.find(o => o.team === 2);
    mount(match, axis, 'PanzerIV');
    mount(match, allied, 'Sherman', 'driver', { freePad: true });
    freezeOthers(match, [axis.playerId, allied.playerId]);
    const flag = [874.005, 51.59, -1815.98];
    const onFlag = { point: [flag[0], flag[2]], radius: 20 };
    redirectOrders(match, { [axis.playerId]: onFlag, [allied.playerId]: onFlag });
    const at = { [axis.playerId]: [869.492, -1806.509], [allied.playerId]: [987.678, -1700.602] };
    const place = (b, other) => {
      const [x, z] = at[b.playerId], [ox, oz] = at[other.playerId];
      const s = b.vehicle.drive.state;
      s.position.set(x, match.groundAt(x, z) + 1.0, z);
      s.velocity?.set?.(0, 0, 0);
      s.angularVelocity?.set?.(0, 0, 0);
      // The nose (-z in the model) toward the other hull.
      s.orientation.setFromAxisAngle({ x: 0, y: 1, z: 0 }, Math.atan2(-(ox - x), -(oz - z)));
      b.setPosition(x, match.groundAt(x, z) + 1.0, z);
      b.route = null;
    };
    place(axis, allied);
    place(allied, axis);
    if (noApproach) for (const b of [axis, allied]) b._noApproach = true;
    const gap = () => Math.hypot(axis.position[0] - allied.position[0], axis.position[2] - allied.position[2]);
    const start0 = gap();
    let closest = start0, firstRound = null;
    const moves = { axis: {}, allied: {} };
    const behs = { axis: {}, allied: {} };
    const trace = [];
    let next = 0;
    const roundsOf = id => match.stats.get(id).vehicleRounds;
    run(match, 120, () => {
      closest = Math.min(closest, gap());
      if (firstRound === null && (roundsOf(axis.playerId) || roundsOf(allied.playerId))) firstRound = round(match.clock);
      if (match.clock >= next) {
        next = match.clock + 1;
        if (Math.round(match.clock) % 5 === 0) {
          trace.push([round(match.clock), round(gap()), axis._fireApproachDbg?.move ?? axis.currentBehaviour,
                      allied._fireApproachDbg?.move ?? allied.currentBehaviour,
                      !!axis._fireApproachDbg?.seen, !!allied._fireApproachDbg?.seen,
                      ...[axis, allied].map(b => { const a = match.world.occupiedDamageable?.(b.playerId); return a ? round(a.hitPoints) : null; })]);
        }
        for (const [k, b] of [['axis', axis], ['allied', allied]]) {
          const m = b._fireApproachDbg?.move ?? '-';
          moves[k][m] = (moves[k][m] ?? 0) + 1;
          behs[k][b.currentBehaviour] = (behs[k][b.currentBehaviour] ?? 0) + 1;
          b._fireApproachDbg = null;
        }
      }
      return !axis.vehicle || !allied.vehicle;
    });
    return {
      start: round(start0), closest: round(closest), end: round(gap()), firstRound,
      rounds: { axis: roundsOf(axis.playerId), allied: roundsOf(allied.playerId) },
      destroyed: eventsOf(match, 'vehicle_destroyed').map(e => `${round(e.t)} ${e.vehicle} by ${e.killer}`),
      moves, behs, clock: round(match.clock), trace,
      mounted: [!!axis.vehicle, !!allied.vehicle],
      hp: [axis, allied].map(b => { const a = match.world.occupiedDamageable?.(b.playerId); return a ? round(a.hitPoints) : null; }),
      left: eventsOf(match, 'dismount').map(e => `${round(e.t)} ${e.bot ?? e.id} ${e.reason ?? ''}`),
    };
  },

  async tankApproachControl() { return recipes.tankApproach(true); },

  /** A self-propelled gun's crew (ledger SPOT-14, SPOT-16). A driver in the
   *  hull (AI type 14, `ArtilleryDriver`) and, with `gunner`, a second bot of
   *  his side on the gun (the hull's first secondary seat), their orders held
   *  on the hull's pad; the hull moved `ahead` metres along its nose first
   *  (the recipes' `place`). A frozen enemy soldier stands `dist` m out,
   *  `bearing` deg to the right of the nose. The driver's Fire
   *  (`BBFireArtilleryDriver`) is scored from the gun seat while it is held
   *  and is 0 while it is empty (`BBFireUnarmed` returns 0); its plan
   *  (`BBPFire2dDriver`) turns and places the hull and never fires. */
  async artilleryCrew({ template = 'Priest', map = 'el_alamein', mod = null, gunner = true, bearing = 32,
                        dist = 150, ahead = 0, seconds = 60 } = {}) {
    const match = await start(map, 4, SEED, mod);
    const driver = match.bots.find(o => o.team === 2);
    const loader = match.bots.find(o => o.team === 2 && o !== driver);
    const target = match.bots.find(o => o.team !== driver.team);
    const hull = mount(match, driver, template);
    if (gunner) {
      const gun = match.stage.units.candidates().find(c => c.vehicleId === hull.vehicleId && !c.isRoot && !c.occupiedBy
        && c.weapons?.length);
      if (!gun || !match.referee.enterVehicle(loader, gun)) throw new Error(`could not seat the ${template} gunner`);
    }
    const crew = gunner ? [driver, loader] : [driver];
    freezeOthers(match, crew.map(b => b.playerId));
    let pad = [hull.pos[0], hull.pos[2]];
    if (ahead) {
      const h = hullFrame(match, driver);
      const x = h.x + h.fx * ahead, z = h.z + h.fz * ahead;
      const s = driver.vehicle.drive.state;
      s.position.set(x, match.groundAt(x, z) + 1.0, z);
      s.velocity?.set?.(0, 0, 0);
      s.angularVelocity?.set?.(0, 0, 0);
      driver.setPosition(x, match.groundAt(x, z) + 1.0, z);
      pad = [x, z];
    }
    redirectOrders(match, Object.fromEntries(crew.map(b => [b.playerId, { point: pad, radius: 20 }])));
    run(match, 1);
    const h0 = hullFrame(match, driver);
    const a = bearing * Math.PI / 180;
    // The nose turned `bearing` toward the hull's right, (-fz, fx) on x/z.
    const dir = [h0.fx * Math.cos(a) - h0.fz * Math.sin(a), h0.fz * Math.cos(a) + h0.fx * Math.sin(a)];
    const tx = h0.x + dir[0] * dist, tz = h0.z + dir[1] * dist;
    plant(match, target, tx, tz, Math.atan2(-dir[0], -dir[1]));
    const armor = match.world.armorOf(target.playerId);
    const off = () => {
      const h = hullFrame(match, driver);
      const bx = tx - h.x, bz = tz - h.z;
      const len = Math.hypot(bx, bz) || 1;
      return Math.abs(Math.atan2(h.fx * bz / len - h.fz * bx / len, h.fx * bx / len + h.fz * bz / len)) * 180 / Math.PI;
    };
    const off0 = off();
    const behs = { driver: {}, gunner: {} };
    const steps = {};
    let next = 0, minOff = off0, firstRound = null, driverTarget = 0;
    const roundsOf = b => match.stats.get(b.playerId).vehicleRounds;
    run(match, seconds, () => {
      minOff = Math.min(minOff, off());
      if (firstRound === null && gunner && roundsOf(loader) > 0) firstRound = round(match.clock);
      // The fight's seconds: a sample due on the tick of the kill would read
      // the plan after its target is gone.
      if (match.clock >= next && !armor.destroyed) {
        next = match.clock + 1;
        behs.driver[driver.currentBehaviour] = (behs.driver[driver.currentBehaviour] ?? 0) + 1;
        if (gunner) behs.gunner[loader.currentBehaviour] = (behs.gunner[loader.currentBehaviour] ?? 0) + 1;
        if (driver.firingTarget === target.playerId) driverTarget++;
        const step = driver.currentBehaviour === 'Fire' ? (driver._artilleryDbg?.step ?? '-') : '-';
        steps[step] = (steps[step] ?? 0) + 1;
        driver._artilleryDbg = null;
      }
      return armor.destroyed || !driver.vehicle;
    });
    const h1 = hullFrame(match, driver);
    return {
      template, gunner, bearing, gunSeat: hull.gunSeat?.seatId ?? null, off0: round(off0), minOff: round(minOff),
      offEnd: round(off()), moved: round(Math.hypot(h1.x - h0.x, h1.z - h0.z)), behs, steps, driverTarget, firstRound,
      rounds: { driver: roundsOf(driver), gunner: gunner ? roundsOf(loader) : 0 },
      fired: [...new Set(eventsOf(match, 'vehicle_fire').map(e => `${e.template}:${e.gun}`))],
      killed: armor.destroyed, clock: round(match.clock),
    };
  },

  async artilleryCrewEmptyGun() { return recipes.artilleryCrew({ gunner: false }); },

  /** XPack2's Flakpanzer: its driver seat (type 14) reaches the coaxial MG
   *  (`Coaxial_MG42AI`); the flak gun is its type-4 secondary seat. A
   *  soldier 60 m dead ahead, the gun seat empty, then held. */
  /** The lab's Sherman at Wake's South Base, driven by the relay one word
   *  per tick (2026-10-16, `features/viewer-ground-hull-collision`, "The lab
   *  Sherman"): 46 idle words, 45 of W from rest, 75 of W+D, 76 of coast. A
   *  bot on the same hull, frozen, its words fed straight to the world. The
   *  lab's ended W at 5.86 m/s in second and was in third on the first W+D
   *  tick; it turned 115.6 and 118.2 degrees (two runs) in the W+D and 44.4
   *  more in the coast. */
  async shermanLabWords() {
    const match = await start('wake', 1);
    const b = match.bots.find(o => o.team === 1) ?? match.bots[0];
    freezeOthers(match, []);
    const lab = [980.45, -846.53];
    const cand = match.stage.units.candidates().filter(c => c.template === 'Sherman' && c.isRoot)
      .sort((x, y) => Math.hypot(x.pos[0] - lab[0], x.pos[2] - lab[1]) - Math.hypot(y.pos[0] - lab[0], y.pos[2] - lab[1]))[0];
    if (!match.referee.enterVehicle(b, cand)) throw new Error('could not seat the Sherman driver');
    const drive = b.vehicle.drive;
    const fwd = new M.THREE.Vector3();
    const heading = () => {
      fwd.set(0, 0, -1).applyQuaternion(drive.state.orientation);
      return Math.atan2(fwd.x, -fwd.z) * 180 / Math.PI;
    };
    let yaw = 0, last = heading();
    const words = (n, forward, strafe) => {
      for (let i = 0; i < n; i++) {
        match.world.setInput(b.playerId, { forward, strafe });
        match.step();
        const h = heading();
        yaw += ((h - last + 540) % 360) - 180;
        last = h;
      }
    };
    const along = () => drive.state.velocity.dot(fwd.set(0, 0, -1).applyQuaternion(drive.state.orientation));
    words(46, 0, 0);
    const pad = { x: round(drive.state.position.x), z: round(drive.state.position.z), off: round(Math.hypot(drive.state.position.x - lab[0], drive.state.position.z - lab[1])) };
    words(45, 1, 0);
    const endW = { speed: round(along()), gear: drive.engine.gear };
    let from = yaw;
    words(1, 1, 1);
    const turnGear = drive.engine.gear;
    words(74, 1, 1);
    const turned = round(yaw - from);
    from = yaw;
    words(76, 0, 0);
    return { pad, endW, turnGear, turned, coasted: round(yaw - from) };
  },

  async flakpanzerDriver() {
    return recipes.artilleryCrew({ template: 'Flakpanzer', map: 'telemark', mod: 'xpack2', gunner: false,
                                   bearing: 0, dist: 60, seconds: 30 });
  },
  // 60 s: the soldier stands 11 m up the slope, and from where the hull
  // settles on its springs the gunner first has him at 26 s
  // (test_sim_vehicles, 2026-10-17).
  async flakpanzerCrew() {
    return recipes.artilleryCrew({ template: 'Flakpanzer', map: 'telemark', mod: 'xpack2', gunner: true,
                                   bearing: 0, dist: 60, seconds: 60 });
  },

  /** Raid on Agheila declares its Greyhound, M4A1, MunitionsPanzer, Krupp and
   *  RocketPlatform in the level's own archive, in none of the mod chain's, so
   *  `collision-meshes.json` had no hull for them and the load settle threw
   *  each 60 m up and over. Where each placed hull rests after the load. */
  async levelOwnHulls() {
    const match = await start('raid_on_agheila', 1, SEED, 'xpack2');
    const world = match.world;
    const field = world.collider.heightfield;
    const hulls = [];
    for (const [owner] of world.vehicleDamage.byOwner) {
      const node = match.stage.wrecks.damageVisuals.get(owner)?.node;
      if (!node || !/^(Greyhound|M4A1|MunitionsPanzer|Krupp|RocketPlatform)/i.test(node.name)) continue;
      node.updateWorldMatrix(true, false);
      const e = node.matrixWorld.elements;
      hulls.push({ name: node.name, aboveGround: round(e[13] - field.height(e[12], e[14])), up: round(e[5]) });
    }
    return { hulls };
  },

  /** Kharkov's Katyusha pads hold the other side's Wespe at the same pose
   *  (`loadPadVariants`). Settled on the deck in one world the two pushed each
   *  other off the slab: a Katyusha ended on its side, a Wespe at 50 degrees. */
  async padVariantsAtLoad() {
    const match = await start('kharkov', 1);
    const hulls = [];
    for (const [owner] of match.world.vehicleDamage.byOwner) {
      const node = match.stage.wrecks.damageVisuals.get(owner)?.node;
      if (!node || !/^(Katyusha|Wespe)/i.test(node.name)) continue;
      node.updateWorldMatrix(true, false);
      hulls.push({ name: node.name, up: round(node.matrixWorld.elements[5]) });
    }
    return { hulls };
  },

  /** A landing craft: Wake's Daihatsus are split off their ships at load
   *  (`detachSpawnedCraft`); a bot at the helm drives the page's `Ship` on
   *  the level's landing-craft map (`bot-units.js waterNav`). The SAI sends
   *  no craft to a beach yet (Brief D), so the order is a point by hand, as
   *  in the live check: open water 150..300 m off the craft's bow. */
  async ship() {
    const match = await start('wake');
    const b = match.bots.find(o => o.team === 1);
    const cand = mount(match, b, 'Daihatsu');
    freezeOthers(match, [b.playerId]);
    const drive = b.vehicle.drive;
    const from = { ...drive.state.position };
    const nav = b.vehicle.nav;
    const h = hullFrame(match, b);
    let point = null;
    for (let d = 150; d <= 300 && !point; d += 10) {
      for (const turn of [0, 0.5, -0.5, 1, -1, 1.5, -1.5]) {
        const fx = h.fx * Math.cos(turn) - h.fz * Math.sin(turn), fz = h.fx * Math.sin(turn) + h.fz * Math.cos(turn);
        const x = h.x + fx * d, z = h.z + fz * d;
        if (M.isWalkable(nav, x, z)) { point = [x, z]; break; }
      }
    }
    if (!point) throw new Error('no open water off the bow');
    redirectOrders(match, { [b.playerId]: { point, radius: 15 } });
    let low = Infinity, high = -Infinity;
    run(match, 60, () => {
      const y = drive.state.position.y;
      low = Math.min(low, y); high = Math.max(high, y);
      return false;
    });
    const s = drive.state.position;
    return {
      template: cand.template, driveClass: drive.constructor.name, landingCraft: !!b.vehicle?.landingCraft,
      navWater: !!nav?.waterMap || nav === match.stage.botUnits.navWater.get('LandingCraft'),
      waterLevel: match.stage.collider.waterLevel, y: [round(low), round(high)],
      moved: round(Math.hypot(s.x - from.x, s.z - from.z)), stillMounted: !!b.vehicle,
      toGo: round(Math.hypot(s.x - point[0], s.z - point[1])),
      routeFailures: match.stats.get(b.playerId).routeFailures,
    };
  },

  /** A landing craft to a beach under the SAI's own order: an Axis bot at a
   *  Daihatsu's helm and one in its passenger seat, every other bot frozen;
   *  the helm gets the SAI's beach order to WesternMainBaseExit
   *  (`CentreLanding`) once. The crew bails only aground in the zone
   *  (`BBChangeLandingCraft` 0x085602b0), the ramp's `PIPitch` is held on the
   *  beach leg, and the beached craft, off its water map, is offered to
   *  nobody afterwards (`BBChange` 0x0855ee25 -> 0x0855f0f0): no bot climbs
   *  back in over the next 30 s. */
  async beach() {
    const { pathToFileURL } = await import('node:url');
    const strat = await import(pathToFileURL(path.join(viewerDir(path.join(HERE, '..', 'viewer')), 'strategic.js')).href);
    let order = null;
    strat.registerDoctrine('beachpin', ({ side, sai }) => ({
      name: 'beachpin',
      orders(view) {
        const out = new Map();
        const drv = view.bots.find(x => x.seat?.drives);
        if (side !== 1 || order || !drv) return out;
        sai._alive = view.alive;
        order = sai._order(sai.bots.get(drv.id), sai.layer.areas.find(a => a.name === 'WesternMainBaseExit'), side);
        out.set(drv.id, order);
        return out;
      },
    }));
    seedMathRandom(SEED);
    const level = await realLevel(M, { maps: path.join(assets, 'maps'), models: path.join(assets, 'models'), map: 'wake' });
    seedMathRandom(SEED);
    const match = new Match({ M, level, botsPerSide: 4, duration: 3600, seed: SEED, sink: null, doctrine: 'axis=beachpin' });
    match.setup();
    const [helm, rider] = match.bots.filter(o => o.team === 1);
    const cand = mount(match, helm, 'Daihatsu');
    const seat = match.stage.units.candidates().find(c => c.vehicleId === cand.vehicleId && !c.isRoot && !c.occupiedBy);
    if (!match.referee.enterVehicle(rider, seat)) throw new Error('could not seat the rider');
    freezeOthers(match, [helm.playerId, rider.playerId]);
    const units = match.stage.units;
    const root = () => { units.invalidate(); return units.candidates().find(c => c.vehicleId === cand.vehicleId && c.isRoot); };
    let pitchHeld = 0, pitchSeen = 0, bail = null, beachLegAt = null;
    run(match, 200, () => {
      if (helm.waypoints?.insideZone && beachLegAt === null) beachLegAt = match.clock;
      pitchHeld = Math.max(pitchHeld, helm._heldPitch ?? 0);
      const pending = match.world.players.get(helm.playerId)?.pending?.input;
      if (helm.vehicle && pending) pitchSeen = Math.max(pitchSeen, pending.pitch ?? 0);
      if (!helm.vehicle && !rider.vehicle) {
        const r = root();
        bail = { t: round(match.clock), touchingLand: r?.touchingLand ?? null, onOwnMap: r?.onOwnMap ?? null,
                 pos: helm.position.map(round) };
        return true;
      }
      return false;
    });
    const zone = level.extras?.ai?.landingZones?.find(z => z.name === 'CentreLanding');
    const inZone = (p) => zone && p[0] >= zone.min[0] && p[0] <= zone.max[0] && p[2] >= zone.min[1] && p[2] <= zone.max[1];
    const mountsBefore = eventsOf(match, 'mount').length;
    run(match, 30);
    const remounts = eventsOf(match, 'mount').slice(mountsBefore).filter(e => e.vehicle === cand.template || e.vehicle?.startsWith?.('Daihatsu'));
    const after = root();
    return {
      order: order ? { kind: order.kind, zone: order.zone?.name } : null,
      beachLegAt: beachLegAt === null ? null : round(beachLegAt), pitchHeld, pitchSeen,
      bail: bail ? { ...bail, inZone: inZone(bail.pos) } : null,
      remounts: remounts.map(e => `${e.bot}:${e.seat}`),
      after: after ? { onOwnMap: after.onOwnMap, touchingLand: after.touchingLand, occupied: !!after.occupiedBy } : null,
    };
  },

  /** A bot takes a Spitfire against a frozen soldier 260 m down its nose:
   *  the airframe is the page's `Aircraft`, it leaves the ground, and its
   *  guns' rounds are cast against the soldier's body. */
  async air() {
    const match = await start('el_alamein');
    const b = bot(match, 'bot_1');
    const target = match.bots.find(o => o.team !== b.team);
    const cand = mount(match, b, 'Spitfire');
    freezeOthers(match, [b.playerId]);
    const h = hullFrame(match, b);
    plant(match, target, h.x + h.fx * 260, h.z + h.fz * 260, Math.atan2(-h.fx, -h.fz));
    const armor = match.world.armorOf(target.playerId);
    let bodyHits = 0;
    const onImpact = match.stage.guns.onImpact;
    match.stage.guns.onImpact = record => { if (record?.target === target.playerId) bodyHits++; onImpact(record); };
    let top = -Infinity;
    const ground = () => {
      const s = b.vehicle?.drive?.state?.position;
      if (s) top = Math.max(top, s.y - match.groundAt(s.x, s.z));
      return false;
    };
    run(match, 60, ground);
    const kill = eventsOf(match, 'kill').find(e => e.victim === target.playerId) ?? null;
    return {
      driveClass: b.vehicle?.drive?.constructor.name ?? null, template: cand.template, topAgl: round(top),
      takeoff: eventsOf(match, 'takeoff').map(e => e.t), killed: armor.destroyed, kill, bodyHits,
      rounds: match.stats.get(b.playerId).vehicleRounds, stillMounted: !!b.vehicle,
    };
  },
};

/** A plane with an AI pilot — which is what an enemy plane is — killed in the
 *  air. The crew dies with the hull, so nothing is left on the stick: the wreck
 *  glides down on its own flight law with its engine stopped (`world.falling`,
 *  one integration a tick, HP-15, HP-24) and the crash at the bottom is what
 *  places the wreck, under the hull's own template name — the model the viewer
 *  will fetch as `models/<Template>.wreck.glb`. Killed at 30 m so the glide
 *  reaches the ground inside the wreck's 10 s to live (HP-19). The list of air
 *  templates the level places comes back with it, so the test can check that
 *  file exists for every one.
 *
 *  `BF42_DOWNED_MAP` / `BF42_DOWNED_TEMPLATE` point the three recipes at
 *  another level, for a checkout that holds only part of the vanilla tree. */
recipes.downedAir = async function downedAir() {
  return downedAirOn('el_alamein', 'Spitfire');
};

/** The same kill at 200 m: the glide outlasts the time to live, so the wreck
 *  is still in the air, well downrange, when the clock removes it. */
recipes.downedAirHigh = async function downedAirHigh() {
  return downedAirOn('el_alamein', 'Spitfire', { agl: 200 });
};

/** The same run on the planes the reports come from: a BF109 over Bocage. The
 *  owner's own report is that a 109 killed in the air keeps its intact model
 *  while his Mustang does not, which is a template the Spitfire run does not
 *  exercise. */
recipes.downedAir109 = async function downedAir109() {
  return downedAirOn('bocage', 'bf109');
};

async function downedAirOn(map, template, { agl = 30 } = {}) {
  map = process.env.BF42_DOWNED_MAP || map;
  template = process.env.BF42_DOWNED_TEMPLATE || template;
  wreckLoader = await realWreckLoader();
  const match = await start(map);
  const b = bot(match, 'bot_1');
  const attacker = match.bots.find(o => o.team !== b.team) ?? b;
  const cand = mount(match, b, template);
  freezeOthers(match, [b.playerId]);
  const node = cand.node;
  const wrecked = [];
  match.stage.hooks.onWreck = (owner, n, killer) => wrecked.push({
    owner, template: n.userData?.control ?? n.name, killer, t: round(match.clock),
  });
  // The drive the hull was last flown by, which is where its position is read
  // from once the crew has left it (the instance is gone with them).
  const drive = () => match.stage.vehicles.lastFlightOf(node)?.drive ?? b.vehicle?.drive ?? null;
  const at = () => drive()?.state?.position ?? null;

  // Put it in LEVEL flight at cruise before the kill, along its own nose. A
  // dead airframe's descent is decided by the energy it had, so the run has
  // to set one: taken from the AI's own climb it stalls and drops quickly.
  // `__plane().place` sets exactly this on the live page.
  const cruise = drive();
  let topAgl = -Infinity;
  const level = () => {
    const s = cruise?.state;
    if (!s?.position?.set || !s.velocity?.set) return;
    const ground = match.groundAt(s.position.x, s.position.z);
    const nose = new M.THREE.Vector3(0, 0, -1).applyQuaternion(s.orientation);
    const flat = Math.hypot(nose.x, nose.z) || 1;
    s.position.set(s.position.x, ground + agl, s.position.z);
    s.velocity.set(60 * nose.x / flat, 0, 60 * nose.z / flat);
    topAgl = Math.max(topAgl, agl);
  };
  level();
  match.step();
  // A second of its pilot's own flying so the surfaces and the engine are
  // settled, then back on the height the kill is asked at.
  run(match, 1, () => false);
  level();
  match.step();
  const death = at() ? { x: at().x, y: at().y, z: at().z } : null;
  match.stage.damageHull(b, 1e6, { attackerId: attacker.playerId });
  match.step();
  const flying = !!drive() && match.world.falling.has(drive());
  // Read now: a glide is long enough for the pilot to respawn and board again.
  const stillMounted = !!b.vehicle;
  const frozen = Object.hasOwn(node, 'updateMatrixWorld');
  // A wreck keeps the stick its pilot died holding (HP-15: nothing forwards
  // an input to a destroyed hull again), and this pilot, set down in level
  // flight a second ago, is still pushing the nose over. The run measures the
  // glide of a plane killed flying straight, so the stick is centred once.
  const stick = drive() ? ['c_PIPitch', 'c_PIRoll', 'c_PIYaw'].map(c => drive().input(c)) : null;
  for (const channel of ['c_PIPitch', 'c_PIRoll', 'c_PIYaw']) drive()?.setInput(channel, 0);

  // Until the fall ends: the wreck list hands the drive back on the crash.
  let minY = Infinity, crashAfter = null, crashY = null, crashX = null, crashZ = null;
  let lastSpeed = null, removedInAir = false;
  const span = match.clock;
  const visualOf = () => match.stage.wrecks.damageVisuals.get(b.playerId)
    ?? [...match.stage.wrecks.damageVisuals.values()].find(v => v.node === node) ?? null;
  run(match, 300, () => {
    const d = drive();
    const p = at();
    if (p) minY = Math.min(minY, p.y);
    if (!d || !match.world.falling.has(d)) {
      crashAfter = round(match.clock - span);
      if (p) { crashY = round(p.y); crashX = p.x; crashZ = p.z; }
      // The clock took it in the air (HP-19), or the ground did.
      removedInAir = !!visualOf()?.removed;
      return true;
    }
    lastSpeed = d.state.velocity.length();
    return false;
  });

  // The wreck model itself. `placeWreck` awaits the loader, so the swap lands a
  // macrotask after the crash; step a few frames, then ask the hull node what it
  // is carrying: the wreck under `wreck:<Template>` and the intact mesh hidden.
  await new Promise(r => setTimeout(r, 60));
  for (let i = 0; i < 3; i++) match.step();
  const childNames = node.children.map(c => c.name);
  const wreckNode = node.children.find(c => c.name?.startsWith('wreck:'))?.name ?? null;
  const shownChildren = node.children.filter(c => c.visible).map(c => c.name);
  // Diagnostic: what the loader hands back for this template, and whether
  // `placeWreck`'s guards are satisfied for this hull's owner.
  let loadError = null;
  let loadedScene = false;
  // The URL `placeWreck` builds: the hull's own template (its scene node's
  // control), not the AI table's spelling the seat search was given.
  const wreckTemplate = node.userData?.control ?? node.name.replace(/_\d+$/, '');
  try {
    const g = await wreckLoader.loadAsync(`models/${wreckTemplate}.wreck.glb`);
    loadedScene = !!g?.scene;
  } catch (e) {
    loadError = String(e?.message ?? e).slice(0, 300);
  }
  const visual = match.stage.wrecks.damageVisuals.get(b.playerId);
  const rec = match.stage.world.vehicleDamage?.get?.(b.playerId) ?? null;
  const guardVisual = match.stage.wrecks.damageVisuals.get(rec?.owner) === visual;

  return {
    template: cand.template, topAgl: round(topAgl), stillMounted, flying, frozen,
    deathY: death ? round(death.y) : null,
    deathAgl: death ? round(death.y - match.groundAt(death.x, death.z)) : null,
    fellBy: death && Number.isFinite(minY) ? round(death.y - minY) : null,
    stickAtKill: stick, crashAfter, crashY, removedInAir, lastSpeed: lastSpeed === null ? null : round(lastSpeed),
    crashAgl: crashY === null ? null : round(crashY - match.groundAt(crashX, crashZ)),
    drift: death && crashX !== null
      ? round(Math.hypot(crashX - death.x, crashZ - death.z))
      : null,
    wrecked,
    wreckNode, shownChildren, childCount: childNames.length,
    loadedScene, loadError, hasDamageRecord: !!rec, guardVisual,
    // Every plane this level places, off the page's own candidate scan.
    airTemplates: [...new Set(match.stage.units.candidates().filter(c => c.isRoot && c.kind === 'air').map(c => c.template))],
    destroyed: eventsOf(match, 'vehicle_destroyed').map(e => `${round(e.t)} ${e.vehicle} by ${e.killer}`),
  };
};

/** Brief Q on Midway, seed 1: a bot takes each carrier's first deck plane
 *  (the Corsair on the Enterprise, the Zero on the Shokaku) and takes off; the
 *  carriers do not move. Then a frozen bot drives the Enterprise at full
 *  throttle and the parked SBD the spawner still holds rides her deck. */
recipes.deckAir = async function deckAir() {
  const match = await start('midway', 8, 1);
  const hb = match.stage.hullBodies;
  const V = () => new M.THREE.Vector3();
  const held = hb.heldCraft.map(r => ({ plane: r.node.name, ship: r.host.name }));
  const side = name => match.stage.units.candidates().find(c => c.template === name && c.isRoot);
  const pilots = {};
  for (const template of ['Corsair', 'Zero']) {
    const team = side(template)?.team;
    const b = match.bots.find(o => !o.vehicle && (team == null || o.team === team)) ?? match.bots.find(o => !o.vehicle);
    mount(match, b, template);
    pilots[template] = b;
  }
  freezeOthers(match, Object.values(pilots).map(b => b.playerId));
  const recs = Object.fromEntries(Object.keys(pilots).map(t => [t, hb.heldCraft.find(r => r.node.name === t)]));
  const shipAt = Object.fromEntries(Object.values(recs).map(r => [r.host.name, r.host.getWorldPosition(V()).clone()]));
  const pad = Object.fromEntries(Object.entries(recs).map(([t, r]) => [t, r.node.getWorldPosition(V()).clone()]));
  const out = {};
  for (const t of Object.keys(recs)) out[t] = { ship: recs[t].host.name, releasedAt: null, leftDeckAt: null, top: -Infinity, padDriftHeld: 0 };
  run(match, 40, () => {
    for (const [t, r] of Object.entries(recs)) {
      const o = out[t];
      const p = r.node.getWorldPosition(V());
      if (!r.released) o.padDriftHeld = Math.max(o.padDriftHeld, p.distanceTo(pad[t]));
      else if (o.releasedAt === null) o.releasedAt = round(match.clock);
      o.top = Math.max(o.top, p.y - pad[t].y);
      const e = r.host.matrixWorld.elements;
      if (o.leftDeckAt === null && Math.hypot(p.x - e[12], p.z - e[14]) > 150) o.leftDeckAt = round(match.clock);
    }
    return false;
  });
  for (const [t, r] of Object.entries(recs)) {
    out[t].top = round(out[t].top);
    out[t].padDriftHeld = round(out[t].padDriftHeld);
    out[t].shipMoved = round(r.host.getWorldPosition(V()).distanceTo(shipAt[r.host.name]));
  }
  // The Enterprise under way with her SBD parked on the deck.
  const sbd = hb.heldCraft.find(r => r.node.name === 'SBD');
  const helm = match.bots.find(o => !o.vehicle && !Object.values(pilots).includes(o));
  mount(match, helm, 'Enterprise');
  helm.tick = () => {};
  const shipStart = sbd.host.getWorldPosition(V()).clone();
  let sbdOff = 0;
  run(match, 90, () => {
    match.world.setInput(helm.playerId, { forward: 1, forwardKeys: 1 });
    const m = sbd.host.matrixWorld.clone().multiply(sbd.local);
    const want = new M.THREE.Vector3().setFromMatrixPosition(m);
    sbdOff = Math.max(sbdOff, sbd.node.getWorldPosition(V()).distanceTo(want));
    return sbd.host.getWorldPosition(V()).distanceTo(shipStart) > 200;
  });
  const sp = sbd.node.getWorldPosition(V());
  const deck = hb.shipDeckAt(sp.x, sp.z, sp.y + 0.5, 6);
  return {
    held, planes: out,
    enterprise: { moved: round(sbd.host.getWorldPosition(V()).distanceTo(shipStart)), seconds: round(match.clock - 40),
                  sbdHeld: !sbd.released, sbdOffPad: round(sbdOff), sbdAboveDeck: deck ? round(sp.y - deck.y) : null },
  };
};

// --- the horse in a turn at speed (TANK-14) --------------------------------
//
// Retail was measured off the 2026-10-17 lab recording of this same level
// (`surveys/measure_horse_lean.py`): entering a turn at 10.7 m/s the lean
// goes 0.0 to -5.0 degrees AWAY from the turn centre as the yaw rate rises
// 8.6 -> 109 deg/s, mean -1.23 over every sample above 4 m/s and 8 deg/s,
// and the speed falls to 4.5 m/s. This measures the page the same way, from
// the body axes rather than eulers, which are degenerate here, so the two
// sides are comparable numbers instead of "leans out" against "leans in".
recipes.horseLean = async function horseLean() {
  const match = await start('operation_springawakening', 2, SEED, 'fhsw');
  const V = () => new M.THREE.Vector3();
  const b = match.bots.find(o => !o.vehicle);
  let seated = null;
  const cav = match.stage.units.candidates().filter(c => /Cavalry|Horse/i.test(c.template || ''));
  // The page's drivable root is `Horse`; `Cavalry_K98` is the rider variant
  // the lab recording names. Same animal.
  try { seated = mount(match, b, 'Horse'); }
  catch (err) {
    return { seatError: String(err.message),
             cavalryCandidates: cav.slice(0, 12).map(c => ({
               template: c.template, isRoot: c.isRoot, seatId: c.seatId,
               occupied: !!c.occupiedBy, team: c.team })),
             cavalryCount: cav.length };
  }
  freezeOthers(match, [b.playerId]);
  const node = seated.node;
  const samples = [];
  // Hold forward to build speed, then forward + right lock, as the lab client
  // did (W, then W+D).
  run(match, 8, () => {
    match.world.setInput(b.playerId, { forward: 1, forwardKeys: 1 });
    return false;
  });
  run(match, 12, () => {
    // A/D is `strafe` for a ground hull, as the drive recipes above use it;
    // `right` is a soldier's input and never reaches the drive (my first cut
    // of this probe steered with it and got 330 samples with no turn in them).
    match.world.setInput(b.playerId, { forward: 1, forwardKeys: 1, strafe: 1 });
    const p = node.getWorldPosition(V());
    const q = node.getWorldQuaternion(new M.THREE.Quaternion());
    samples.push([round(match.clock), p.x, p.z,
                  round(q.x, 5), round(q.y, 5), round(q.z, 5), round(q.w, 5)]);
    return false;
  });
  // Reduce to the same measure the retail script prints: speed, yaw rate and
  // the lean into the turn, over a half-second window.
  const up = q => {
    const v = new M.THREE.Vector3(0, 1, 0).applyQuaternion(
      new M.THREE.Quaternion(q[3], q[4], q[5], q[6]));
    return v;
  };
  const fwd = q => {
    const v = new M.THREE.Vector3(0, 0, 1).applyQuaternion(
      new M.THREE.Quaternion(q[3], q[4], q[5], q[6]));
    return v;
  };
  const W = 15, out = [];
  for (let i = W; i < samples.length - W; i++) {
    const a = samples[i - W], c = samples[i + W], m = samples[i];
    const dt = c[0] - a[0];
    if (!(dt > 0)) continue;
    const vx = (c[1] - a[1]) / dt, vz = (c[2] - a[2]) / dt;
    const sp = Math.hypot(vx, vz);
    if (sp < 0.5) continue;
    const f0 = fwd(a), f1 = fwd(c);
    let dyaw = Math.atan2(f1.x, f1.z) - Math.atan2(f0.x, f0.z);
    dyaw = ((dyaw + Math.PI) % (2 * Math.PI) - Math.PI) / dt;
    const u = up(m);
    const rx = vz / sp, rz = -vx / sp;
    const lean = Math.asin(Math.max(-1, Math.min(1, u.x * rx + u.z * rz))) * 180 / Math.PI;
    out.push({ t: m[0], speed: round(sp, 2), yawRate: round(dyaw * 180 / Math.PI, 1),
               leanIntoTurn: round(dyaw > 0 ? lean : -lean, 2) });
  }
  const fast = out.filter(r => r.speed > 4 && Math.abs(r.yawRate) > 8);
  return {
    template: seated.template, samples: out.length, atSpeedTurning: fast.length,
    topSpeed: round(Math.max(0, ...out.map(r => r.speed)), 2),
    meanLeanAtSpeed: fast.length
      ? round(fast.reduce((a, r) => a + r.leanIntoTurn, 0) / fast.length, 2) : null,
    trace: fast.filter((_, i) => i % Math.max(1, Math.floor(fast.length / 12)) === 0),
  };
};

// --- FHSW Monster des Stahles: the catapult craft that will not go (FHX-28) --
//
// The Oyodo's E16A1 and the Yamato's A6M2-N sit on the same kind of
// `holdObject 1` spawner. The hold drops when the throttle passes 0.1
// (AI-121, `holdSpawnedCraft`), so the two should behave alike. This reports,
// per held craft of the level: whether a drive was found at all, the throttle
// the page spooled, when it released, and how far it got.
recipes.catapult = async function catapult() {
  const match = await start('monster_des_stahles', 2, SEED, 'fhsw');
  const hb = match.stage.hullBodies;
  const V = () => new M.THREE.Vector3();
  const held = hb.heldCraft.map(r => ({ craft: r.node.name, host: r.host.name }));
  const want = ['E16A1', 'A6M2-N', 'F1M2', 'A6M5c', 'Kate', 'F4F-3S_Catfish'];
  const out = {};
  for (const name of want) {
    let rec = hb.heldCraft.find(r => r.node.name === name
      || String(r.node.name || '').startsWith(name));
    if (!rec) { out[name] = { absent: true }; continue; }
    const b = match.bots.find(o => !o.vehicle);
    let seated = null;
    try { seated = mount(match, b, rec.node.name); } catch (err) { out[name] = { seatError: String(err.message) }; continue; }
    // `mount` seats the bot in the nearest FREE candidate of that template,
    // which need not be the held record we picked: the battleships carry
    // eight Catfish and the first held record was a different copy. Follow
    // the one he is actually sitting in.
    const seatedRec = hb.heldCraft.find(r => r.node === seated?.node);
    if (seatedRec) rec = seatedRec;
    let inst = match.stage.vehicles?.instanceOf?.(rec.node) ?? null;
    if (!inst && seated?.node) inst = match.stage.vehicles?.instanceOf?.(seated.node) ?? null;
    const dbg = {
      recNode: rec.node?.name ?? null,
      recNodeParent: rec.node?.parent?.name ?? null,
      seatNode: seated?.node?.name ?? null,
      seatTemplate: seated?.template ?? null,
      byRec: !!match.stage.vehicles?.instanceOf?.(rec.node),
      bySeat: !!(seated?.node && match.stage.vehicles?.instanceOf?.(seated.node)),
    };
    const occ = inst?.occupancy ?? inst?.occ ?? null;
    const drive = inst?.drive ?? null;
    const start0 = rec.node.getWorldPosition(V()).clone();
    const t0 = match.clock;
    const o = { host: rec.host.name, template: rec.node.name, seated: !!seated,
                instance: !!inst, dbg,
                rootKind: occ?.rootKind ?? inst?.rootKind ?? null,
                drive: drive ? (drive.constructor?.name ?? true) : null,
                maxThrottle: 0, releasedAt: null, moved: 0, topSpeed: 0 };
    run(match, 25, () => {
      match.world.setInput(b.playerId, { forward: 1, forwardKeys: 1, throttle: 1 });
      const d = match.stage.vehicles?.instanceOf?.(rec.node)?.drive ?? null;
      if (d?.state) {
        o.maxThrottle = Math.max(o.maxThrottle, Math.abs(d.state.throttle ?? 0));
        o.topSpeed = Math.max(o.topSpeed, d.state.velocity ? d.state.velocity.length() : 0);
      }
      if (rec.released && o.releasedAt === null) o.releasedAt = round(match.clock - t0);
      o.moved = Math.max(o.moved, rec.node.getWorldPosition(V()).distanceTo(start0));
      const t = Math.round((match.clock - t0) * 2) / 2;
      if (t !== o._last && t <= 6) {
        o._last = t;
        const pos = rec.node.getWorldPosition(V());
        (o.trace ??= []).push([t, round(d?.state?.throttle ?? 0),
                               round(d?.state?.velocity ? d.state.velocity.length() : 0),
                               round(pos.y), rec.released ? 1 : 0]);
      }
      return false;
    });
    o.maxThrottle = round(o.maxThrottle);
    o.moved = round(o.moved);
    o.topSpeed = round(o.topSpeed);
    out[name] = o;
    freezeOthers(match, []);
  }
  return { held, craft: out };
};

// --- FH's flying spawn: the craft a static's spawner holds (FHR-10) ----------
//
// Tarawa's `Hellcatspawnrotator` turns its arm 7 deg/s with an ObjectSpawner
// on it, `holdObject 1`. The spawner's root is the static, whose
// `StaticPhysicsNode::getTangentSpeed` 0x0825e6c0 is zero (SPAWN-23): the
// Hellcat rides the arm at rest and is let go at rest (one `_holdVel` feeds
// the parked body, the drive and the release), where the page once gave it
// the arm's 17 m/s. The runner plays no level clip, so the recipe turns the
// arm itself. The spawner's second slot (`MaxNrOfObjectSpawned 2`,
// SPAWN-24) is a copy of the plane that is not in the world yet.
recipes.flyingSpawn = async function flyingSpawn() {
  const match = await start('tarawa-1943', 2, SEED, 'fh');
  const hb = match.stage.hullBodies;
  const V = () => new M.THREE.Vector3();
  const recs = hb.heldCraft.filter(r => r.node.name === 'F6F_Hellcat');
  const rec = recs.find(r => !r.node.userData.heldSlot);
  const twin = recs.find(r => r.node.userData.heldSlot === 1);
  freezeOthers(match, []);
  const owner = match.stage.collider.statics.ownerOf(rec.node);
  const body = () => hb.bodyWorld?.get(owner)?.parked?.body ?? null;
  const hub = rec.host.getWorldPosition(V()).clone();
  const from = rec.node.getWorldPosition(V()).clone();
  let heldSpeed = 0, armOff = 0, ticks = 0;
  run(match, 5, () => {
    rec.host.rotateY((7 * Math.PI / 180) / 30);
    rec.host.updateMatrix();
    rec.host.updateMatrixWorld(true);
    const v = body()?.v;
    if (v) { heldSpeed = Math.max(heldSpeed, Math.hypot(v[0], v[1], v[2])); ticks++; }
    const p = rec.node.getWorldPosition(V());
    if (ticks > 1) armOff = Math.max(armOff, Math.abs(Math.hypot(p.x - hub.x, p.z - hub.z) - 140));
    return false;
  });
  return {
    slots: recs.length, twinInWorld: match.stage.statics.vehicleSpawnActive(twin.node),
    bodyTicks: ticks, heldSpeed: round(heldSpeed), armOff: round(armOff),
    carried: round(rec.node.getWorldPosition(V()).distanceTo(from)),
    held: !rec.released, twinHeld: !twin.released,
  };
};

// --- a land hull driven into a steep terrain face ------------------------------
//
// The lattice face nearest `deg`: two cells rising steadily along an axis, dry,
// a flat run-up of six cells behind it and nothing static in the way. Before
// the driven hull met the terrain (`body-world.js` `#drivenTerrain`) and the
// spring probe solved its crossing (`suspension.js` `probeAlongAxis`), a Willy
// left Gazala's 45-degree escarpment at 94 m/s and 174 m up, a Humvee Medina
// Ridge's at 86 m/s and an M1A1 its 64-degree face at 40 m/s and 59 m up.
function findFace(match, deg) {
  const col = match.stage.collider, hf = col.heightfield;
  const wl = col.waterLevel ?? -Infinity;
  const n1 = hf.dim + 1, sp = hf.spacing, FACE = 2, RUN = 6, BACK = 18;
  const h = (i, j) => hf.heights[j * n1 + i];
  const found = [];
  for (let j = RUN + 2; j < hf.dim - RUN - FACE - 2; j++) for (let i = RUN + 2; i < hf.dim - RUN - FACE - 2; i++) {
    if (!(h(i, j) > wl + 1)) continue;
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      let lo = 90, hi = 0, ok = true;
      for (let k = 0; k < FACE; k++) {
        const a = Math.atan((h(i + di * (k + 1), j + dj * (k + 1)) - h(i + di * k, j + dj * k)) / sp) * 180 / Math.PI;
        lo = Math.min(lo, a); hi = Math.max(hi, a);
      }
      if (!(hi - lo <= 10) || Math.abs((lo + hi) / 2 - deg) >= 6) continue;
      for (let k = 1; k <= RUN && ok; k++) {
        const a = h(i - di * k, j - dj * k), b = h(i - di * (k - 1), j - dj * (k - 1));
        if (!(a > wl + 1) || Math.abs(Math.atan((b - a) / sp)) > 8 * Math.PI / 180) ok = false;
        const s1 = h(i - di * k + dj, j - dj * k + di), s2 = h(i - di * k - dj, j - dj * k - di);
        if (!(Math.abs(s1 - a) < sp * 0.15 && Math.abs(s2 - a) < sp * 0.15)) ok = false;
      }
      if (ok) found.push({ i, j, di, dj, deg: (lo + hi) / 2 });
    }
  }
  found.sort((a, b) => Math.abs(a.deg - deg) - Math.abs(b.deg - deg));
  const clear = c => {
    const x0 = c.i * sp, z0 = -c.j * sp, dx = c.di, dz = -c.dj, len = BACK + FACE * sp + 12;
    for (const hy of [0.4, 1.4, 2.6]) for (const off of [-1.8, 0, 1.8]) {
      for (let s = 0; s < len; s += 2) {
        const px = x0 - dx * BACK - dz * off + dx * s, pz = z0 - dz * BACK + dx * off + dz * s;
        if (col.statics?.cast(px, hf.height(px, pz) + hy, pz, dx, 0, dz, 2.2, -1, col.hit)) return false;
      }
    }
    return true;
  };
  return found.slice(0, 400).find(clear) ?? null;
}

/** One face, on a match of its own: the hull parked 18 m short of the toe,
 *  a second to settle, then eight at full throttle. */
async function faceRun(map, template, deg, mod) {
  const match = await start(map, 4, SEED, mod);
  // The first bot that takes the wheel of one: a side's own hulls only.
  let b = null;
  for (const c of match.stage.units.candidates()) {
    if (b || c.occupiedBy || c.template !== template || !c.isRoot) continue;
    b = match.bots.find(o => match.referee.enterVehicle(o, c) && o.vehicle?.drive) ?? null;
  }
  if (!b) throw new Error(`no bot took a ${template}`);
  freezeOthers(match, []);
  b.tick = () => {};
  const drive = b.vehicle.drive;
  const st = drive.state, hf = match.stage.collider.heightfield;
  // Crash damage is not what this measures: the bleed is topped up. A nose-in
  // that wrecks the hull outright (COL-4: a Humvee into Medina's face at
  // 16 m/s) still puts its driver out, and the numbers end there (`seated`).
  const owner = match.stage.ownerOf(b.vehicle.node);
  const hull = () => match.world.vehicleDamage?.get?.(owner);
  const pl = match.world.player(b.playerId);
  const face = findFace(match, deg);
  if (!face) return { deg, face: null };
  const sp = hf.spacing, dx = face.di, dz = -face.dj;
  const tx = face.i * sp, tz = -face.j * sp, sx = tx - dx * 18, sz = tz - dz * 18;
  st.position.set(sx, hf.height(sx, sz) + 1.2, sz);
  st.velocity.set(0, 0, 0); st.angularVelocity.set(0, 0, 0);
  st.orientation.setFromAxisAngle(new st.position.constructor(0, 1, 0), Math.atan2(-dx, -dz));
  let vmax = 0, vyMax = -Infinity, above = -Infinity;
  const t0 = match.clock;
  while (match.clock < t0 + 9) {
    if (hull() && hull().hitPoints < 50) hull().heal(50);
    pl.pending = { input: { forward: match.clock < t0 + 1 ? 0 : 1, strafe: 0 }, lookX: 0, lookY: 0 };
    match.step();
    const P = st.position;
    vmax = Math.max(vmax, st.velocity.length());
    vyMax = Math.max(vyMax, st.velocity.y);
    above = Math.max(above, P.y - hf.height(P.x, P.z));
  }
  const P = st.position;
  return { deg, face: round(face.deg), drive: drive.constructor.name, seated: b.vehicle?.drive === drive,
           vmax: round(vmax), vyMax: round(vyMax), maxAbove: round(above),
           along: round((P.x - tx) * dx + (P.z - tz) * dz) };
}

async function faceRuns(map, template, mod = null) {
  const runs = [];
  for (const deg of [45, 55, 70]) runs.push(await faceRun(map, template, deg, mod));
  return { runs };
}

recipes.faceWilly = () => faceRuns('gazala', 'Willy');
recipes.faceM1A1 = () => faceRuns('dc_medina_ridge', 'M1A1', 'desertcombat');
recipes.faceHumvee = () => faceRuns('dc_medina_ridge', 'Humvee', 'desertcombat');

// --- a helicopter boarded on a static carrier's deck ---------------------------
//
// Desert Combat's Wake Nimitz writes `hasMobilePhysics 0` (PHY-17) and is no
// float host. `shipDeckAt` asked the floating hulls alone, so an aircraft
// taken on her deck had the sea for its floor and stood on its hull's
// push-out from the deck: the MH-53 on the stern pad pitched 15 degrees and
// rolled 13 within three seconds of being boarded, nobody touching a key.
recipes.staticDeck = async function staticDeck() {
  const match = await start('wake', 4, SEED, 'desertcombat');
  const hb = match.stage.hullBodies;
  let b = null;
  for (const c of match.stage.units.candidates()) {
    if (b || c.occupiedBy || c.template !== 'H-53' || !c.isRoot) continue;
    b = match.bots.find(o => match.referee.enterVehicle(o, c) && o.vehicle?.drive) ?? null;
  }
  if (!b) throw new Error('no bot took the MH-53');
  freezeOthers(match, []);
  b.tick = () => {};
  const st = b.vehicle.drive.state;
  const at = st.position.clone();
  const deck = hb.shipDeckAt(at.x, at.z, at.y + 0.5, 6);
  const deckY = deck ? deck.y : null;
  const up = new M.THREE.Vector3();
  let tilt = 0, moved = 0;
  run(match, 6, () => {
    up.set(0, 1, 0).applyQuaternion(st.orientation);
    tilt = Math.max(tilt, Math.acos(Math.min(1, up.y)) * 180 / Math.PI);
    moved = Math.max(moved, st.position.distanceTo(at));
    return false;
  });
  return { deckUnder: deckY === null ? null : round(at.y - deckY), tilt: round(tilt), moved: round(moved), grounded: st.grounded };
};

// --- a land hull at rest meets the terrain with its springs alone ------------
//
// The driven hull's own col0 now meets the heightfield (`body-world.js`
// `#drivenTerrain`). Standing on its wheels on level ground no hull vertex
// may be in it, or the push-out would hold the hull off its springs at rest.
// The Sherman's turret part tests one vertex (a three-vertex col0) 0.81 m
// under the hull origin, 0.17 m over its road wheels' probes: the closest
// call of the vanilla set. Every land hull of El Alamein, boarded on its
// flattest open patch, two seconds idle after one of settling.
recipes.idleHulls = async function idleHulls() {
  const match = await start('el_alamein', 16);
  freezeOthers(match, []);
  const hf = match.stage.collider.heightfield, wl = match.stage.collider.waterLevel ?? -Infinity;
  const n1 = hf.dim + 1, sp = hf.spacing, H = (i, j) => hf.heights[j * n1 + i];
  let best = null;
  for (let j = 20; j < hf.dim - 20; j += 7) for (let i = 20; i < hf.dim - 20; i += 7) {
    let lo = Infinity, hi = -Infinity;
    for (let dj = -7; dj <= 7; dj++) for (let di = -7; di <= 7; di++) {
      const h = H(i + di, j + dj); lo = Math.min(lo, h); hi = Math.max(hi, h);
    }
    if (lo > wl + 1 && (!best || hi - lo < best.relief)) best = { i, j, relief: hi - lo };
  }
  const cx = best.i * sp, cz = -best.j * sp;
  const hulls = [], seen = new Set();
  for (const c of match.stage.units.candidates()) {
    if (!c.isRoot || c.occupiedBy || seen.has(c.template)) continue;
    const b = match.bots.find(o => !o.vehicle && match.referee.enterVehicle(o, c) && o.vehicle?.drive);
    if (!b) continue;
    const drive = b.vehicle.drive;
    if (!Array.isArray(drive.hullContacts)) { match.referee.leaveVehicle(b, { silent: true }); continue; }
    seen.add(c.template);
    const st = drive.state, pl = match.world.player(b.playerId);
    st.position.set(cx, hf.height(cx, cz) + 1.5, cz);
    st.velocity.set(0, 0, 0); st.angularVelocity.set(0, 0, 0); st.orientation.set(0, 0, 0, 1);
    let contacts = 0;
    for (let t = 0; t < 90; t++) {
      pl.pending = { input: { forward: 0, strafe: 0 }, lookX: 0, lookY: 0 };
      match.step();
      if (t >= 30 && drive.hullContacts.length) contacts++;
    }
    hulls.push({ template: c.template, drive: drive.constructor.name, contacts,
                 speed: round(st.velocity.length(), 3) });
    st.position.set(cx + 200, hf.height(cx + 200, cz) + 2, cz);
  }
  return { relief: round(best.relief), hulls };
};

// BF1918's armoured train driven along Gebirgspass's track (ledger COL-25,
// features/bf1918-armoured-train): a bot takes the locomotive, the throttle
// is held open for 40 s, and every second the walls are looked for either
// side of the hull at its guide wheels' height (a level ray across the hull
// at 1.3 m under its origin, against the level's statics: the
// `*_guide_m1` walls are 2.93 m apart). `onRails` counts the samples with a
// wall within 1.6 m on both sides.
recipes.armouredTrain = async function armouredTrain() {
  const match = await start('gebirgspass', 2, SEED, 'bf1918');
  const b = match.bots.find(o => !o.vehicle);
  const seated = mount(match, b, 'ArmouredTrain_GILI');
  freezeOthers(match, [b.playerId]);
  const node = seated.node;
  const collider = match.stage.terrain.collider;
  const V = () => new M.THREE.Vector3();
  const start0 = node.getWorldPosition(V());
  const samples = [];
  let onRails = 0, wallsSeen = 0;
  for (let s = 0; s < 40; s++) {
    run(match, 1, () => { match.world.setInput(b.playerId, { forward: 1, forwardKeys: 1 }); return false; });
    node.updateWorldMatrix(true, false);
    const p = node.getWorldPosition(V());
    const q = node.getWorldQuaternion(new M.THREE.Quaternion());
    const right = new M.THREE.Vector3(1, 0, 0).applyQuaternion(q);
    const down = new M.THREE.Vector3(0, -1.3, 0).applyQuaternion(q);
    const o = p.clone().add(down);
    const side = sign => {
      const hit = collider.cast(o.x, o.y, o.z, sign * right.x, sign * right.y, sign * right.z, 3);
      return hit && hit.kind === 'object' ? round(hit.t) : null;
    };
    const l = side(-1), r = side(1);
    if (l !== null || r !== null) wallsSeen++;
    if (l !== null && r !== null && l < 1.6 && r < 1.6) onRails++;
    samples.push({ t: s + 1, x: round(p.x), y: round(p.y), z: round(p.z), left: l, right: r });
  }
  const end = node.getWorldPosition(V());
  return { template: seated.template, travelled: round(end.distanceTo(start0)), onRails, wallsSeen,
           samples: samples.length, trace: samples };
};

// --- A ship's landing craft respawned: back on her spawner's hold ---------------
//
// Wake's Shokaku holds her Daihatsus on her davits (every vanilla ship
// spawner's `holdObject 1`, `spawned-craft.js`): each rides her until its helm
// opens the throttle (FEEDBACK 83). One let go and sailed off, then respawned
// (`respawnVehicleBody`) with her 120 m on from where she lay: `spawnObject`
// 0x083140a0 sets the hold on every spawn, so it comes back on the hold where
// she is now and goes with her as she sails on. Until 2026-12-06 the page
// floated it at its draft there and left the hold let go, and she sailed off
// without it.
recipes.craftRespawn = async function craftRespawn() {
  const match = await start('wake', 1, SEED);
  freezeOthers(match, []);
  const hb = match.stage.hullBodies;
  const { THREE } = M;
  const V = () => new THREE.Vector3();
  const named = (node, re) => re.test(node.userData?.control ?? node.name ?? '');
  const recs = hb.heldCraft.filter(r => named(r.node, /^daihatsu/i) && named(r.host, /^shokaku/i) && !r.node.userData?.heldSlot);
  const rec = recs[0];
  const ship = rec.host;
  const water = match.stage.collider.waterLevel;
  const holdAt = () => { ship.updateWorldMatrix(true, false); return V().setFromMatrixPosition(ship.matrixWorld.clone().multiply(rec.local)); };
  const offHold = () => round(rec.node.getWorldPosition(V()).distanceTo(holdAt()));
  const atLoad = { held: !rec.released, offHold: offHold(), overWater: round(rec.node.getWorldPosition(V()).y - water) };
  // Its coxswain opened the throttle and took it 60 m off; she sailed 120 m on.
  rec.released = true;
  if (rec.hold) rec.hold.released = true;
  rec.node.position.x += 60;
  rec.node.updateMatrixWorld(true);
  ship.position.x += 120;
  ship.updateMatrixWorld(true);
  const owner = match.stage.collider.statics.ownerOf(rec.node);
  hb.respawnVehicleBody(owner);
  const p = rec.node.getWorldPosition(V());
  const respawned = { held: !rec.released, holdLetGo: rec.hold?.released ?? null, offHold: offHold(),
                      overWater: round(p.y - water) };
  // She sails on another 50 m: it goes with her.
  ship.position.x += 50;
  ship.updateMatrixWorld(true);
  run(match, 1);
  return { craft: recs.length, atLoad, respawned, rides: { held: !rec.released, offHold: offHold() } };
};

const fn = recipes[recipe];
if (!fn) throw new Error(`unknown recipe ${recipe} (${Object.keys(recipes).join(', ')})`);
process.stdout.write(JSON.stringify(await fn()) + '\n');
