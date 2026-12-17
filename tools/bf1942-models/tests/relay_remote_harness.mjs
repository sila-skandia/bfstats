// Deterministic relay frames, without a socket, game install or asset fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installModuleHooks, viewerDir } from '../sim/env.mjs';

installModuleHooks(viewerDir());
const THREE = await import('../viewer/vendor/three.module.js');
const { createRelayClient, createRelayState } = await import('../viewer/net-relay.js');
const { createRemoteRenderer } = await import('../viewer/netcode-render.js');
const { createServerEntities } = await import('../viewer/server-entities.js');
const { relayCopiesByTemplate } = await import('../viewer/relay-copies.js');

test('the hull index skips control-tagged child parts and retains free copies in level order', () => {
  const a = { name: 'Truck' }, b = { name: 'TRUCK' };
  const rows = new Map([[1, a], [2, { name: 'truck', parent: a }], ['pool:0', b]]);
  assert.deepEqual(relayCopiesByTemplate(rows, n => n?.name).get('truck'), [[1, a], ['pool:0', b]]);
});

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);
const turn = degrees => [0, Math.sin(degrees * Math.PI / 360), 0, Math.cos(degrees * Math.PI / 360)];
const pose = (tick, x, q = turn(0)) => ({ k: 's', tick, t: tick / 30, o: [[20, x, 5, 3, ...q]] });
const make = { k: 'e', e: 'createObject', netId: 20, tid: 1, tmpl: 'Truck', pos: [7, 8, 9] };
const scope = { k: 'o', id: 20, cls: 'SimpleObjectNetworkable' };
const player = { k: 'e', e: 'createPlayer', pid: 4, team: 1, vehNetId: 20, camNetId: 9, netId: 8 };
const soldier = { k: 'o', id: 20, cls: 'BFSoldierNetworkable' };
const part = { k: 'jn', o: [[20, 1000, 'Pivot']] };
const joint = (tick, degrees) => ({ k: 'j', tick, o: [[20, 1000, ...turn(degrees)]] });
const aim = (tick, pitch) => ({ k: 'st', tick, o: [[20, 0, 1, pitch, 0, 2, 0]] });

function client(remoteClock) {
  let now = 1000;
  const c = createRelayClient({ ws: { send() {} }, now: () => now, remoteClock });
  const feed = (...rows) => c.handleMessage(rows.map(r => JSON.stringify(r)).join('\n'));
  feed({ k: 'e', e: 'createPlayer', pid: 1, name: 'local', team: 2, netId: 1, vehNetId: 2, camNetId: 2 },
       { k: 'me', pid: 1 });
  return { c, feed, at: t => { now = t; } };
}

test('clock uses queued and in-flight words plus page inputs the relay has yet to see', () => {
  const { c, feed } = client();
  for (let i = 0; i < 12; i++) c.sendInput({}, { x: 0, y: 0 });
  feed(pose(300, 0), { k: 'ack', tick: 300, seq: 2, sentSeq: 10, backlog: 3 });
  close(c.renderTime(1000), 10 + (3 + 2) / 30 - 0.2);
  // An older relay only echoes page sequence numbers.
  const old = client();
  for (let i = 0; i < 12; i++) old.c.sendInput({}, { x: 0, y: 0 });
  old.feed(pose(300, 0), { k: 'ack', tick: 300, seq: 2 });
  close(old.c.renderTime(1000), 10 + 10 / 30 - 0.2);
});

test('auto ping counts pending words, independent of gaps in the echoed sequence', () => {
  const { c, feed, at } = client();
  for (let i = 0; i <= 240; i++) {
    const ms = 1000 + i * 50;
    at(ms);
    c.sendInput({}, { x: 0, y: 0 });
    const tick = Math.round(i * 1.5) + 300;
    feed(pose(tick, i), { k: 'ack', tick, seq: Math.max(0, i - 20), sentSeq: i + 1, backlog: 3 });
    c.renderTime(ms);
  }
  close(c.interpolationTime(), 0.150);
});

test('same-tick corrections replace only the tail, late samples cannot rewind a moving track', () => {
  const s = createRelayState();
  [player, soldier, pose(300, 1), aim(300, 0), pose(302, 2), pose(302, 3), aim(302, 10),
   pose(301, 99), aim(301, 99)].forEach(s.ingest);
  close(s.state.clock, 302 / 30);
  close(s.playerRow(5, 301 / 30).x, 2);
  close(s.playerRow(5, 301 / 30).aim, 5);
  close(s.playerRow(5, 303 / 30).x, 4);
  close(s.playerRow(5, 299 / 30).x, 3);
  close(s.playerRow(5, 299 / 30).aim, 10);
  close(s.playerRow(5, 300 / 30).x, 1);
  s.ingest(pose(317, 40));
  close(s.playerRow(5, 310 / 30).x, 40); // No blend across a 500 ms break.
});

test('invalid transforms cannot poison the next frame or the velocity estimate', () => {
  const s = createRelayState();
  [scope, pose(300, 0), pose(301, 1), pose(302, null), pose(303, Infinity)].forEach(s.ingest);
  close(s.xfAt(20).x, 1);
  close(s.xfAt(20, 302 / 30).x, 2);
  s.ingest(pose(304, 4, [0, 0, 0, 0]));
  close(Math.hypot(...s.xfAt(20).q), 1);
});

test('feet and the rig follow the interpolated body up axis on a slope', () => {
  const s = createRelayState();
  [player, soldier, pose(300, 1), pose(304, 1, [0, 0, Math.SQRT1_2, Math.SQRT1_2])].forEach(s.ingest);
  const row = t => s.playerRow(5, t / 30);
  const p = row(301), a = Math.PI / 8;
  close(p.x, 1 + Math.sin(a));
  close(p.y, 5 - Math.cos(a));
  const renderer = createRemoteRenderer({
    scene: new THREE.Scene(), loader: { load: () => {}, loadAsync: async () => null },
    modelsBase: 'offline', bust: () => '', replicateVehicles: () => false,
  });
  const c = { vehicles: new Map(), remoteSlots: () => [5], remotePlayer: (_, t) => row(t) };
  renderer.update(1 / 60, c, 300);
  renderer.update(1 / 60, c, 301);
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(renderer.root.children[0].quaternion);
  close(up.x, -Math.sin(a));
  close(up.y, Math.cos(a));
  close(renderer.debugSoldiers()[0].speed, 0); // No running in place from a lean.
  renderer.reset();
});

test('an in-scope fixed root can turn without receiving any transform rows', async () => {
  const { c, feed } = client();
  feed(make, scope, part, joint(300, 0), joint(303, 60));
  const model = new THREE.Group(), pivot = new THREE.Group();
  pivot.name = 'Pivot';
  model.add(pivot);
  const entities = createServerEntities({ scene: new THREE.Scene(), model: async () => model });
  entities.sync(c, 1000);
  await Promise.resolve();
  entities.sync(c, 1010);
  const entity = entities.entityFor(20);
  close(entity.group.position.x, 7);
  close(entity.group.getObjectByName('Pivot').quaternion.y, -0.5);
  feed({ k: 'd', id: 20 });
  entities.sync(c, 1020);
  assert.equal(entities.entityFor(20), null);
  entities.dispose();
});

test('scope return has no residual movement or turn from before the gap', () => {
  const { c, feed } = client('fixed');
  feed(make, scope, part, pose(300, 1), joint(300, 1), pose(302, 1.2), joint(302, 5));
  c.remoteVehicle(20, 1170);
  feed({ k: 'd', id: 20 }, scope, pose(303, 2), joint(303, 10));
  const v = c.remoteVehicle(20, 1190);
  close(v.x, 2);
  close(v.joints[0].q[1], -turn(10)[1]);
});

test('leaving a seat waits for the first fresh soldier pose without projecting the ride', () => {
  const { c, feed, at } = client('fixed');
  const dismount = { k: 'e', e: 'control', derived: 1, pid: 4, netId: 20, t: 15 };
  feed(player, soldier, { k: 'e', e: 'enterVehicle', pid: 4, netId: 33 },
       { k: 's', tick: 300, t: 10, o: [[20, 0, 0, 0, ...turn(0)]] });
  at(6000);
  feed({ k: 'e', e: 'exitVehicle', pid: 4, t: 15 }, dismount);
  assert.equal(c.remotePlayer(5, 6000).alive, false);
  const attached = { k: 's', tick: 450, t: 15, o: [[20, 0, 0, 0, 0, 0, 0, 1]] };
  feed(attached);
  assert.equal(c.remotePlayer(5, 6010).alive, false);
  feed(pose(451, 1398));
  close(c.remotePlayer(5, 6250).x, 1398);
  // A fresh pose can arrive before the control row. Keep that sample.
  feed({ ...dismount, t: 15.05 }, attached);
  close(c.remotePlayer(5, 6260).x, 1398);
});

test('a stale boarding point stays in scope but never appears at the exit', () => {
  const s = createRelayState();
  [player, soldier, pose(300, 110), { k: 'e', e: 'control', derived: 1, pid: 4, netId: 20, t: 15 }].forEach(s.ingest);
  assert.equal(s.state.inScope.has(20), true);
  assert.equal(s.playerRow(5).alive, false);
  s.ingest(pose(451, 150));
  close(s.playerRow(5, 452 / 30).x, 150);
});

test('a long silent gap ends the velocity estimate even without a seat event', () => {
  const s = createRelayState();
  [player, soldier, pose(300, 10), pose(451, 1398)].forEach(s.ingest);
  close(s.playerRow(5, 452 / 30).x, 1398);
  s.ingest(pose(453, 1398.2));
  close(s.playerRow(5, 454 / 30).x, 1398.3);
});

test('reusing a root or a pooled id drops its pose, passengers and transient state', () => {
  const { c, feed } = client();
  feed(make, scope, player, { k: 'e', e: 'enterVehicle', pid: 4, netId: 21 }, pose(300, 3),
       part, joint(300, 10), { k: 'a', a: [[20, 0]] }, { k: 'g', o: [[20, 0.6]] });
  feed({ ...make, tid: 2, tmpl: 'Boat' });
  assert.equal(c.vehicles.get(20).inScope, false);
  assert.equal(c.remoteVehicle(20), null);
  assert.equal(c.remotePlayer(5).inVehicle, false);
  feed(scope, pose(301, 9));
  const v = c.remoteVehicle(20);
  assert.equal(v.hp, null);
  assert.equal(v.joints, null);
  assert.equal(c.vehicles.get(20).revs, undefined);
  feed({ k: 'e', e: 'projPool', netId: 20, count: 1, tmpl: 'Round' });
  assert.equal(c.vehicles.has(20), false);
  assert.deepEqual(c.serverRounds(), []);
  feed(pose(302, 4));
  close(c.serverRounds()[0].x, 4);
});

test('a new player in a departed slot starts without the old kit, score or wait', () => {
  const s = createRelayState();
  [player, { k: 'e', e: 'pickupKit', pid: 4, netId: 32, kitTmpl: 'Scout' },
   { k: 'ps', pid: 4, sw: 9, sc: 27 }, { k: 'e', e: 'destroyPlayer', pid: 4 }, player].forEach(s.ingest);
  assert.equal(s.playerRow(5).kit, null);
  assert.equal(s.statsOf(5).score, 0);
  assert.equal(s.state.spawnWait.has(4), false);
});

test('movement and status rows do not walk the entire vehicle table', () => {
  const { c, feed } = client();
  feed(make, scope, { ...make, netId: 40, tmpl: 'Truck2' });
  const other = c.vehicles.get(40);
  let touched = 0;
  Object.defineProperty(other, 'template', { set() { touched++; } });
  feed(pose(300, 1), { k: 'e', e: 'chat', pid: 4, text: 'hi' }, { k: 'g', o: [[20, 0.3]] });
  assert.equal(touched, 0);
  assert.equal(c.vehicles.get(20).revs[0], 0.3);
});

test('player and camera ids can be reused after leave without a stale pose', () => {
  const { c, feed } = client();
  feed(player, soldier, pose(300, 9), { k: 'o', id: 8 }, { k: 'o', id: 9 },
    { k: 's', tick: 301, o: [[9, 1, 5, 3, ...turn(0)]] },
    { k: 'e', e: 'destroyPlayer', pid: 4 });
  assert.equal(c.vehicles.has(8), false);
  assert.equal(c.remoteVehicle(9), null);
  assert.equal(c.vehicles.has(20), true); // The soldier has its own lifetime.
});

test('the deck, its passengers and carried craft share one clock while an overflight stays delayed', async () => {
  const { c, feed, at } = client();
  feed({ ...make, tmpl: 'Ship' }, scope, { ...player, vehNetId: 21 }, { ...soldier, id: 21 },
    { ...scope, id: 22, tmpl: 'Boat' }, { ...scope, id: 23, tmpl: 'Plane' });
  for (let i = -14; i <= 0; i++) {
    at(1000 + i * 1000 / 30);
    feed({ k: 's', tick: 300 + i, o: [
      [20, 100 + i * 0.5, 0, 0, ...turn(0)], [21, 103 + i * 0.5, 10, 0, ...turn(0)],
      [22, 102 + i * 0.5, 5, 20, ...turn(0)], [23, 110 + i * 1.5, 20, 0, ...turn(0)],
    ] });
  }
  const collider = { addOwner: () => 44, setMovedOwner() {} };
  const model = new THREE.Group();
  model.userData = { armor: {}, physics: { vehicleCategory: 'VCSea' } };
  const entities = createServerEntities({ scene: new THREE.Scene(), collider: () => collider,
    model: async tmpl => tmpl === 'Ship' ? model : null });
  entities.sync(c, 1000);
  await Promise.resolve();
  const prior = new Float64Array(17);
  const walker = { floorOwner: 44, _deckTrack: { prev: new Map([[44, prior]]) } };
  entities.prepareDeck(c, 1000, walker);
  entities.sync(c, 1000);
  close(entities.entityFor(20).group.position.x, 100);
  close(c.remotePlayer(5, 1000).x, 103);
  close(c.remotePlayer(5, 1000).groundSpeed, 0);
  close(c.remoteVehicle(22, 1000).x, 102);
  close(c.remoteVehicle(23, 1000).x, 101);
  close(c.remoteVehicle(20).x, 100); // Raw reads always use the newest packet.
  close(prior[12], 3); // A change of time must not launch the local walker.
  walker.floorOwner = -1;
  entities.prepareDeck(c, 1010, walker);
  close(c.remoteVehicle(20, 1010).x, 100.15); // Keep the correction through a jump.
  feed({ k: 'd', id: 20 }, scope, pose(301, 1));
  entities.prepareDeck(c, 1020, walker);
  close(c.remoteVehicle(20, 1020).x, 1);
  entities.dispose();
});

test('an overlapping allocation retires drawn objects even between frames', async () => {
  const { createServerRounds } = await import('../viewer/net-server-rounds.js');
  const rounds = createServerRounds({ scene: new THREE.Scene(), guns: () => null });
  const { c, feed } = client();
  c.onevent = row => rounds.onRow(row);
  feed({ k: 'e', e: 'projPool', netId: 20, count: 2, tmpl: 'First' }, pose(300, 4));
  rounds.update(c);
  assert.equal(rounds.debug().drawn, 1);
  feed({ k: 'e', e: 'projPool', netId: 19, count: 2, tmpl: 'Second' });
  assert.equal(rounds.debug().drawn, 0);
  rounds.dispose();
});

test('joint-only updates get a live interpolation clock before the first transform', () => {
  const { c, feed, at } = client();
  feed(make, scope, part, joint(300, 0));
  at(1100);
  feed(joint(303, 60));
  close(c.remoteVehicle(20, 1250).joints[0].q[1], -turn(30)[1]);
});

test('a cold track and late packets do not kick a runner backwards', () => {
  const { c, feed, at } = client();
  feed(soldier, player);
  const frames = [];
  for (let i = 0; i < 80; i++) {
    const ms = 1000 + i * 1000 / 60;
    at(ms);
    if (i % 4 === 0) feed(pose(300 + i / 2, 10 + i / 12));
    frames.push(c.remotePlayer(5, ms).x);
  }
  const worst = Math.max(...frames.slice(1).map((x, i) => Math.abs(x - frames[i])));
  assert.ok(worst < 0.35, `largest step ${worst}m`);
  close(frames.at(-1), 10 + (79 - 12) / 12);
});

test('only live passengers joining or leaving my hull produce a notice', () => {
  const { c, feed } = client();
  const messages = [];
  c.onevent = row => { if (row.type === 'chat') messages.push(row.text); };
  const enter = (pid, netId) => ({ k: 'e', e: 'enterVehicle', pid, netId });
  const exit = pid => ({ k: 'e', e: 'exitVehicle', pid });
  feed(make, scope, { ...player, name: 'Guest' }, enter(1, 20), enter(4, 21), exit(4));
  feed({ k: 'live' }, { k: 'server', state: 'joined' }, enter(4, 21), enter(4, 21), exit(4), exit(4));
  assert.deepEqual(messages, ['Guest entered your vehicle', 'Guest left your vehicle']);
});

test('the main draw skips only offscreen foot rigs and restores their visibility', async () => {
  const cull = await import('../viewer/draw-cull.js');
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  const renderer = createRemoteRenderer({
    scene: new THREE.Scene(), loader: { load: () => {}, loadAsync: async () => null },
    modelsBase: 'offline', bust: () => '', replicateVehicles: () => false,
  });
  const positions = [-20, 20, -102, -150];
  renderer.update(1 / 60, {
    remoteSlots: () => [0, 1, 2, 3],
    remotePlayer: slot => ({ slot, team: 1, alive: true, x: 0, y: 0, z: positions[slot], yaw: 0 }),
  }, 1000);
  const rigs = renderer.root.children.map(group => {
    const rig = new THREE.Group();
    group.add(rig);
    return rig;
  });
  const parked = new THREE.Group(), alreadyHidden = new THREE.Group();
  parked.position.z = 80;
  renderer.root.add(parked);
  alreadyHidden.visible = false;
  rigs[1].parent.add(alreadyHidden);
  const visible = () => rigs.map(rig => rig.visible);
  try {
    const restore = cull.hideRemoteBodies(camera, renderer.root);
    assert.deepEqual(visible(), [true, false, true, false]);
    assert.equal(cull.lastHidden, 2);
    assert.ok(renderer.debugSoldiers().every(s => s.visible));
    assert.equal(parked.visible, true);
    restore();
    assert.deepEqual(visible(), [true, true, true, true]);
    assert.equal(alreadyHidden.visible, false);
    camera.rotation.y = Math.PI;
    const back = cull.hideRemoteBodies(camera, renderer.root);
    assert.deepEqual(visible(), [false, true, false, false]);
    back();
    cull.setDrawCull(false);
    assert.equal(cull.hideRemoteBodies(camera, renderer.root), null);
    assert.deepEqual(visible(), [true, true, true, true]);
  } finally {
    cull.setDrawCull(true);
    renderer.reset();
  }
});

test('inactive objects skip per-frame classification except the occupied hull', () => {
  const checks = [];
  const entities = createServerEntities({ scene: new THREE.Scene(), model: async () => null, ownId: () => 3,
    isKit: name => { checks.push(name); return false; } });
  entities.sync({ vehicles: new Map([
    [1, { template: 'Absent', inScope: false }],
    [2, { template: 'Present', inScope: true }],
    [3, { template: 'Occupied', inScope: false }],
    [4, { template: 'Legacy' }],
  ]) }, 1000);
  assert.deepEqual(checks, ['Present', 'Occupied', 'Legacy']);
  entities.dispose();
});
