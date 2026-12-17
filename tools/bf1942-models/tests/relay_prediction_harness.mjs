import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installModuleHooks, viewerDir } from '../sim/env.mjs';

installModuleHooks(viewerDir());
const { decodeInput } = await import('../viewer/netcode.js');
const { createRelayClient, createRelayState } = await import('../viewer/net-relay.js');
const { createReconciler } = await import('../viewer/netcode-reconcile.js');
const { createInputPacer } = await import('../viewer/input-pace.js');
const { SoldierBody } = await import('../viewer/walking-body.js');
const { createCorrectionBlend } = await import('../viewer/correction-blend.js');

test('the local position belongs to the acknowledged word, even across another death', () => {
  const r = createRelayState();
  r.ingest({ k: 'me', pid: 1 });
  r.ingest({ k: 'e', e: 'createPlayer', pid: 1, name: 'Test', team: 1 });
  r.ingest({ k: 'e', e: 'control', pid: 1, netId: 33 });
  r.ingest({ k: 's', tick: 19, o: [[33, 7, 8, 9, 0, 0, 0, 1]] });
  r.ingest({ k: 'ack', seq: 5, id: 33, tick: 20, foot: [2, 3, 4], vel: [1, 2, 3], hp: 77, aim: 1 });
  r.ingest({ k: 'e', e: 'score', kind: 5, pid: 2 });
  r.ingest({ k: 'ack', seq: 4, id: 33, tick: 18, foot: [0, 1, 2], hp: 55, aim: 2 });
  const row = r.playerRow(r.slotOfPid(1));
  assert.deepEqual([row.x, row.y, row.z, row.hp, row.ack], [2, 2, -4, 77, 5]);
  assert.deepEqual(row.motion.vel, { x: 1, y: 2, z: -3 });
  r.ingest({ k: 'e', e: 'score', kind: 4, pid: 1 });
  assert.equal(r.state.selfHp, null);
  assert.equal(r.state.selfMotion, null);
});

test('late victory changes the result once and a new level forgets old timing', () => {
  const r = createRelayState();
  const evt = (e, data) => r.ingest({ k: 'e', e, ...data });
  evt('setLevel', { level: 'A' });
  r.ingest({ k: 'live' });
  r.ingest({ k: 'ack', id: 12, seq: 1, aim: 2, iq: 5, sq: 2, ld: 80 });
  evt('gameStatus', { status: 2, t: 1 });
  r.settleRoundEnd(true);
  r.ingest({ k: 'win', w: 1, vt: 2 });
  r.ingest({ k: 'win', w: 1, vt: 2 });
  assert.deepEqual(r.state.events.filter(e => e.type === 'roundEnd').map(e => e.winner), [0, 1]);
  evt('setLevel', { level: 'B' });
  assert.deepEqual([r.state.ack, r.state.pathRows.length, r.state.result.w], [0, 0, 0]);
});

test('a delayed jump preserves post-ack vertical motion and repeated echoes only move the difference', () => {
  const r = createReconciler({ relay: true, facing: 'acked' });
  r.recordTick(1, 0, 1, 1);
  r.recordTick(2, 0, 1.4, 2);
  const local = { x: 0, y: 1.4, z: 2 };
  const first = r.accept({ x: 5, y: 3, z: 1, ack: 1 }, local);
  assert.equal(first.y, 3.4);
  const next = r.accept({ x: 10, y: 5, z: 1, ack: 1 }, first);
  assert.equal(next.y, 5.4);
  assert.equal(next.z, 2);
  assert.equal(r.pending(), 1);
});

test('the movement solver replays each pending step from server velocity, once', () => {
  const r = createReconciler({ relay: true, facing: 'acked' });
  const body = new SoldierBody({ position: { x: 0, y: 20, z: 0 } });
  body.recordPrediction = true;
  const local = { body, get x() { return body.position.x; }, get y() { return body.position.y; },
    get z() { return body.position.z; }, yaw: 0 };
  const reference = new SoldierBody({ position: { x: 0, y: 20, z: 0 } });
  const inputs = [{}, { forward: 1 }, { strafe: -0.4 }];
  const rows = [];
  for (const [i, input] of inputs.entries()) {
    body.step(1/30, input);
    reference.step(1/30, input);
    if (i === 0) reference.body.setVelocity(4, 7, 0);
    rows.push({ ...reference.position, ack: i + 1, motion: { vel: { ...reference.velocity } } });
    r.recordTick(i + 1, local.x, local.y, local.z, 0, 0, null, body.capturePrediction());
  }
  const result = r.accept(rows[0], local);
  assert.ok(result.replayedMotion);
  assert.deepEqual(body.position, reference.position);
  assert.deepEqual(body.velocity, reference.velocity);
  const again = r.accept(rows[1], local);
  assert.equal(again?.replayedMotion ?? false, false);
  assert.deepEqual(body.position, reference.position);
});

test('a launch can ease across several metres, a teleport still snaps', () => {
  const b = createCorrectionBlend();
  assert.equal(b.shift(0, 2.8, 0, 8), true);
  assert.equal(b.shift(0, 10, 0), false);
  assert.equal(b.active(), false);
});

test('a sustained surplus brakes, but latency and a duplicate echo do not count as surplus', () => {
  const p = createInputPacer();
  const ack = (n, seq, backlog, rtt) => p.update({ now: 50*n, frameMs: 16, rows: [{ n, seq, backlog, rtt, ld: 24 }] });
  for (let i = 1; i < 7; i++) assert.ok(ack(i, i, 8, 240) >= .94);
  assert.ok(ack(7, 7, 14, 240) < .9);
  assert.ok(ack(8, 7, 8, 240) < .9);
  assert.ok(ack(9, 8, 8, 240) >= .94);
  assert.equal(p.update({now: 1000, frameMs: 16}), 1);
});

test('a change in transit time cannot turn an old lead minimum into a queue', () => {
  const p = createInputPacer();
  const ack = (n, backlog, rtt) => p.update({ now: 230 * n, frameMs: 16.7,
    rows: [{ n, seq: 7 * n, backlog, rtt, ld: 30 }] });
  for (let n = 1; n <= 6; n++) ack(n, 3, 95);
  for (let n = 7; n <= 20; n++) assert.ok(ack(n, 9, 271) >= .94);
  assert.ok(ack(21, 14, 271) < .9);
});

test('only sustained slow tick progress changes the clock, and it recovers', () => {
  const p = createInputPacer();
  let n = 0, t = 0;
  function ack(seconds) {
    t += seconds;
    n++;
    p.update({ now: t * 1000, frameMs: 16, rows: [{ n, seq: n, tick: n * 6, t, ld: 25 }] });
    return p.state().serverRate;
  }
  for (let i = 0; i < 10; i++) ack(.2);
  ack(.38);
  for (let i = 0; i < 10; i++) assert.equal(ack(.2), 1);
  for (let i = 0; i < 10; i++) ack(.25);
  assert.equal(ack(.25), .8);
  p.update({ now: t * 1000 + 435, frameMs: 16 });
  assert.equal(p.state().serverRate, .8);
  ack(.45);
  for (let i = 0; i < 6; i++) ack(.2);
  assert.equal(ack(.2), 1);
  p.reset();
  assert.equal(p.state().serverRate, 1);
});

test('only one missed direct selection is retried, on the same soldier', () => {
  function run(slot, held, wait = 100, intervening = {}) {
    const menus = [];
    let t = 100;
    const ws = { send: a => menus.push(decodeInput(a.slice(5)).input.menu) };
    const c = createRelayClient({ ws, now: () => t });
    const feed = (...rows) => c.handleMessage(rows.map(r => JSON.stringify(r)).join('\n'));
    const ack = (seq, skippedMenu) => ({ k: 'ack', seq, skippedMenu, id: 33, aim: 1 });
    feed({ k: 'e', e: 'createPlayer', pid: 1, name: 'local', team: 2, vehNetId: 33 },
      { k: 'me', pid: 1 }, { k: 'st', o: [[33, 0, 1, 0, 0, held, 0]] }, ack(0));
    c.sendInput({ menu: slot });
    c.sendInput(intervening);
    t += wait;
    feed(ack(2, 1));
    c.sendInput({});
    feed(ack(3, 1));
    c.sendInput({});
    return menus;
  }
  assert.deepEqual(run(3, 2), [3, 0, 3, 0]);
  assert.deepEqual(run(3, 3), [3, 0, 0, 0]);
  assert.deepEqual(run(4, 2), [4, 0, 0, 0]);
  assert.deepEqual(run(3, 2, 2050), [3, 0, 0, 0]);
  assert.deepEqual(run(3, 2, 10, { fire: true }), [3, 0, 0, 0]);
});

test('a multi-engine correction updates each input-bound engine independently', async () => {
  const { Aircraft } = await import('../viewer/aircraft.js');
  const r = createRelayState();
  r.ingest({ k: 'ack', id: 33, seq: 4, hp3: [1, 2, 3], hq: [0, 0, 0, 1], hv: [0, 0, 0],
    hengines: [{ revs: .8, load: .2 }, { revs: .4, load: .6 }] });
  const engines = [{ revs: .1 }, { input: 'A' }, { input: 'B' }];
  Aircraft.prototype.adopt.call({ state: {}, lawEngines: engines }, r.state.selfHull.body);
  assert.deepEqual(engines.map(e => e.revs), [.1, 1, .5]);
  assert.deepEqual(engines.slice(1).map(e => e.load), [.25, .75]);
});

test('sustained hull corrections fill the display offset without clearing it', () => {
  const b = createCorrectionBlend();
  const turn = a => [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
  b.hull(1.8, 0, 0, turn(.4));
  b.hull(1.2, 0, 0, turn(.4));
  assert.equal(b.offset.x, -2);
  assert.ok(Math.abs(b.offset.q[1] + Math.sin(.25)) < 1e-6);
  assert.equal(b.snaps, 0);
  b.hull(3.9, 0, 0, turn(.9));
  assert.equal(b.offset.x, -2);
  b.hull(4.1, 0, 0, turn(.01));
  assert.equal(b.active(), false);
  assert.equal(b.snaps, 1);
});

test('large launch offsets decay at a bounded speed', () => {
  const b = createCorrectionBlend();
  b.shift(6, 0, 0, 8);
  b.decay(.05);
  assert.ok(b.offset.x < -5 && b.offset.x > -6);
});

test('a slow echo does not drain a queue the server reports as empty', () => {
  const p = createInputPacer();
  for (let n = 1; n <= 10; n++) {
    const rate = p.update({ now: 170 * n, frameMs: 16.7,
      rows: [{ n, seq: 5 * n, st: n % 2, iq: n % 2, backlog: 8, ld: 180, rtt: 95 }] });
    assert.ok(rate >= 1 && rate <= 1.04);
  }
  const drain = p.update({ now: 1800, frameMs: 16.7,
    rows: [{ n: 11, seq: 55, st: 0, iq: 6, backlog: 14, ld: 200, rtt: 95 }] });
  assert.ok(drain < .9);
});

test('sustained loss of prediction history restores the authoritative pose once', () => {
  let t = 0;
  const r = createReconciler({ relay: true, now: () => t });
  const sample = ack => r.accept({ x: 40, y: 6, z: 2, ack, motion: { id: 11 } }, { x: 1, y: 2, z: 3 });
  assert.equal(sample(1), null);
  t = 190; assert.equal(sample(2), null);
  t = 400; assert.equal(sample(2), null);
  const plan = sample(3);
  assert.deepEqual([plan.recovery, plan.hard, plan.x, plan.y, plan.z], ['history', true, 40, 6, 2]);
  t = 500; assert.equal(sample(4), null);
  r.reset();
  t = 1000; assert.equal(sample(5), null);
});

test('repeated divergence clears the stale path and uses the server position', () => {
  let t = 0;
  const r = createReconciler({ relay: true, now: () => t });
  let plan;
  for (let seq = 1; seq <= 4; seq++) {
    r.recordTick(seq, 1, 0, 1);
    t += 180;
    plan = r.accept({ x: 4.8, y: 0, z: 1, ack: seq, motion: { id: 11 } }, { x: 2, y: 0, z: 1 });
  }
  assert.deepEqual([plan.recovery, plan.x, plan.hard], ['divergence', 4.8, true]);
  assert.equal(r.pending(), 0);
});

test('a rejected prone press changes the predicted stance without a second toggle', () => {
  const levels = [];
  const c = createRelayClient({ ws: { send: a => levels.push(decodeInput(a.slice(5)).input.prone) } });
  const feed = (...rows) => c.handleMessage(rows.map(r => JSON.stringify(r)).join('\n'));
  const ack = seq => ({ k: 'ack', seq, id: 33, aim: 1 });
  feed({ k: 'e', e: 'createPlayer', pid: 1, team: 2, vehNetId: 33 }, { k: 'me', pid: 1 },
    { k: 'anim', states: ['Lb_Stand', 'Lb_StandToLie', 'Lb_LieToCrouch'] },
    { k: 'st', o: [[33, 0, 0]] }, ack(0));
  c.sendInput({ prone: true, lieLevel: true });
  assert.equal(c.selfProne(true), null);
  feed(ack(1));
  assert.equal(c.selfProne(true), false);
  c.sendInput({ prone: false, lieLevel: true });
  assert.equal(c.selfProne(false), null);
  c.sendInput({ prone: true, lieLevel: false });
  feed({ k: 'st', o: [[33, 1, 0]] }, ack(3));
  assert.equal(c.selfProne(false), true);
  feed({ k: 'st', o: [[33, 2, 0]] }, ack(4));
  assert.equal(c.selfProne(false), false);
  assert.deepEqual(levels, [true, true, false]);
});

test('a repeated echo may report an empty server tick and release a brake', () => {
  const p = createInputPacer();
  const next = n => p.update({ now: n * 16, frameMs: 16, rows: [
    { n, seq: Math.min(n, 5), st: n > 5 ? 1 : 0, iq: 0, backlog: n < 5 ? 2 : 9, rtt: 66, ld: 100 },
  ] });
  for (let i = 1; i < 5; i++) next(i);
  assert.equal(next(5), .5);
  assert.ok(next(6) >= 1);
  assert.equal(p.state().starvedEvents, 1);
});

test('a lost baseline advances pacing without reconciling against a stale pose', () => {
  const r = createRelayState();
  const replay = createReconciler({ relay: true, facing: 'acked' });
  r.ingest({ k: 'me', pid: 1 });
  r.ingest({ k: 'e', e: 'createPlayer', pid: 1, vehNetId: 33, team: 1 });
  r.ingest({ k: 's', tick: 71, o: [[33, 1, 2, 3, 0, 0, 0, 1]] });
  const pose = () => r.playerRow(r.slotOfPid(1));
  const local = { x: 10, y: 2, z: -3, yaw: 0, pitch: 0 };
  replay.recordTick(2, 10, 2, -3, 0, 0);
  r.ingest({ k: 'ack', id: 33, seq: 2, tick: 72, timingOnly: true, sq: 1, st: 2 });
  assert.equal(r.state.pathRows.at(-1).seq, 2);
  assert.equal(r.state.starved, 2);
  assert.equal(replay.accept(pose(), local), null);
  r.ingest({ k: 'ack', id: 33, seq: 2, tick: 73, foot: [10.25, 3, 3] });
  assert.equal(replay.accept(pose(), local).error, .25);
});

test('an aim-only acknowledgement cannot pull the body back to an earlier transform', () => {
  const r = createRelayState();
  const replay = createReconciler({ relay: true, facing: 'acked' });
  r.ingest({ k: 'me', pid: 1 });
  r.ingest({ k: 'e', e: 'createPlayer', pid: 1, vehNetId: 33, team: 1 });
  r.ingest({ k: 's', tick: 71, o: [[33, 1, 2, 3, 0, 0, 0, 1]] });
  r.ingest({ k: 'ack', id: 33, seq: 1, tick: 72, foot: [2, 3, 4], aim: 0 });
  for (const [seq, tick] of [[2, 73], [2, 74]]) {
    replay.recordTick(seq, 3, 2, -4, 0, 0);
    r.ingest({ k: 'ack', id: 33, seq, tick, aim: 1 });
    const state = r.playerRow(r.slotOfPid(1));
    const a = replay.accept(state, { x: 3, y: 2, z: -4, yaw: 0, pitch: 0 });
    assert.equal(a.x, 3);
    assert.equal(a.error, 0);
    assert.notEqual(a.pitchDelta, 0);
  }
});

test('a zoom change waits for its own input to be acknowledged', () => {
  const c = createRelayClient({ ws: { send() {} } });
  const feed = r => c.handleMessage(JSON.stringify(r));
  feed({ k: 'e', e: 'createPlayer', pid: 1, team: 1, vehNetId: 33 });
  feed({ k: 'me', pid: 1 });
  feed({ k: 'ack', seq: 0, id: 33, aim: 1, zoom: 0 });
  c.sendInput({ altFire: true });
  c.sendInput({ altFire: true });
  assert.equal(c.selfZoom(), null);
  feed({ k: 'ack', seq: 1, id: 33, aim: 1, zoom: 1 });
  assert.equal(c.selfZoom(), true);
});
