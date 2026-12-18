// The round a recording is about, of every round it holds (replay-recording.js
// `playedRound`), and where playback opens (`playFromOf`). A server on one
// level on repeat wrote every round into one file before the recorder split
// them (owlserver's q8uwcxrjcg: two empty rounds, a round waited out alone, a
// reset for the player minimum, then the 1v1). Same pattern as
// `replay_debrief_harness.mjs`: the viewer's modules in place, one JSON report.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installModuleHooks, viewerDir } from '../sim/env.mjs';

const viewer = viewerDir();
installModuleHooks(viewer);
const { parseRecording, playFromOf } = await import(pathToFileURL(path.join(viewer, 'replay-recording.js')).href);

const text = lines => [{ k: 'h', v: 5, plus: 'server-replay-recorder/3', hz: 30 }, ...lines].map(l => JSON.stringify(l)).join('\n');
const ev = (t, e, fields) => ({ k: 'e', t, e, ...fields });
const status = (t, s, more = {}) => ev(t, 'gameStatus', { status: s, ...more });
const kill = (t, pid, victim) => ev(t, 'score', { pid, kind: 3, victim, weaponName: 'Mp40' });
const summary = rec => ({
  started: rec.roundStarted, ended: rec.roundEnded, kills: rec.kills.map(k => k.t),
  result: rec.roundResult, playFrom: playFromOf(rec),
});
const results = {};

// owlserver's shape: empty rounds ending at 1220 and 2450, a join in play at
// 3046 (its status repeated), a reset with no end at 3148, the 1v1's kills,
// its end at 4731.
results.owl = summary(parseRecording(text([
  status(0, 3), status(19.9, 1), status(1220, 2, { winner: 1, victory: 3 }),
  status(1230, 3), status(1250, 1), status(2450, 2, { winner: 1, victory: 3 }),
  status(2460, 3), status(2480, 1),
  ev(3045.9, 'createPlayer', { pid: 0, name: 'heph', team: 1, ai: 0 }), status(3046, 1),
  ev(3145.3, 'createPlayer', { pid: 1, name: 'Black Mamba', team: 2, ai: 0 }), status(3145.4, 1),
  status(3148.3, 3), status(3168.3, 1),
  kill(3194.3, 0, 1), kill(3231.6, 0, 1), kill(3386.0, 1, 0),
  status(4731.2, 2, { winner: 1, victory: 3 }), status(4731.3, 5, { winner: 1, victory: 3 }),
])));

// One round, as every file the recorder split is: unchanged.
results.one = summary(parseRecording(text([
  status(0, 3), status(5, 1), kill(40, 0, 1), status(900, 2, { winner: 2, victory: 1 }), kill(905, 1, 0),
])));

// A join mid-round: no pre-game, so the round's start is not in the file.
results.joined = summary(parseRecording(text([status(0, 1), kill(30, 0, 1), status(300, 2)])));

// Two rounds, no kills in either: the first, as before.
results.quiet = summary(parseRecording(text([status(0, 3), status(5, 1), status(100, 2), status(110, 3), status(130, 1)])));

// Arnhem 93kmkqhqzc. The camera used to stare at the empty room while
// loading, then seek to three seconds before play and stare at it again.
const imp = name => import(pathToFileURL(path.join(viewer, name)).href);
const [THREE, { ReplayCamera, focusLife }, { ReplaySoldiers }, { ReplayPlayer }] = await Promise.all([
  imp('vendor/three.module.js'), imp('replay-camera.js'), imp('replay-bodies.js'), imp('replay.js'),
]);
const rec = parseRecording(text([
  { k: 'roster', t: 0, p: [[5, 2, 0, 'rec', 1]] },
  status(1.51, 3), status(66.241, 1),
  ev(66.636, 'control', { pid: 5, netId: 868 }),
  { k: 'o', t: 66.636, id: 868, gid: 1, tmpl: 'BritishSoldier', tid: 1, team: 2 },
  { k: 's', t: 66.721, o: [[868, 767, 16, 642, 0, 0, 0, 1]] },
  { k: 's', t: 67.721, o: [[868, 767, 16, 644, 0, 0, 0, 1]] },
  { k: 'end', t: 120 },
]));
const camera = new THREE.PerspectiveCamera();
let covered = true;
const player = Object.assign(Object.create(ReplayPlayer.prototype), {
  ctx: { camera, waitingToShow: () => covered, hideBakedVehicles() {} },
  rec, followPid: 5, recordingPids: [5], kills: [], assets: {},
  time: 0, lastFiredTime: 0, speed: 1, playing: true, hulls: new Map(), entities: [], markers: [],
  props: { load() {}, update() {} }, flights: { async load() {}, update() {} }, feed: { update() {} },
  ui: { timeline: { takeScrub: () => null, plan() {} }, update() {}, status() {}, renderFeed() {}, activity() {} },
});
player.camera = new ReplayCamera(player);
// Capture what the real loader warms. Its network timeouts need not
// keep node running after these immediately resolved loads.
let warmed;
player.soldiers = { available: true, async warmAt(_, t) { warmed = t; } };
const timeout = globalThis.setTimeout;
globalThis.setTimeout = (...args) => timeout(...args).unref();
try {
  results.link = [];
  for (const t of [0, 45, 75]) {
    globalThis.location = { search: '?t=' + t };
    await player.load();
    results.link.push([player.time, warmed]);
  }
  delete globalThis.location;
  await player.load();
} finally {
  globalThis.setTimeout = timeout;
}
const from = player.time;
player.soldiers = new ReplaySoldiers(player);
player.update(0.1);
const eye = camera.position.clone();
results.arnhem = {
  from, warmed, covered: player.time, rate: player.feedRate(), target: player.camera.target?.kind,
  drawn: player.soldiers.drawn.map(a => a.pid), unknown: playFromOf(rec, 6),
  late: playFromOf({ ...rec, roundStarted: 61 }, 5),
};
covered = false;
for (let i = 0; i < 10; i++) player.update(0.1);
results.arnhem.moved = eye.distanceTo(camera.position);
results.arnhem.errors = player.guard.report();

// Caen c8z2nt8m7u: the other soldiers are active at 25 s. The recording
// player is still on a spawn camera until 47.565, with a pose at 47.596.
const client = lines => parseRecording([
  { k: 'h', v: 5, plus: '2.0', hz: 10 },
  { k: 'roster', t: 0, p: [[2, 2, 0, 'rec', 1], [3, 2, 0, 'other', 0]] },
  ...lines, { k: 'end', t: 180 },
].map(l => JSON.stringify(l)).join('\n'));
const spawn = (pid, id, t, first) => [
  ev(t, 'control', { pid, netId: id }),
  { k: 'o', t, id, gid: id, tmpl: 'BritishSoldier', tid: 1, team: 2 },
  { k: 's', t: first, o: [[id, 110, 12, 120, 0, 0, 0, 1]] },
  { k: 's', t: first + 1, o: [[id, 115, 12, 120, 0, 0, 0, 1]] },
];
const caen = client([
  status(0, 3), ev(3.991, 'control', { pid: 2, netId: 6 }),
  { k: 'o', t: 3.991, id: 6, gid: 6, tmpl: 'MultiPlayerFreeCamera', tid: 1, team: 2 },
  { k: 'p', t: 4.568, p: [[2, 2, 6, 6, 0]] },
  { k: 's', t: 4.568, o: [[6, 10, 5, 20, 0, 0, 0, 1]] },
  status(25.362, 1), ...spawn(3, 834, 25.6, 25.7), ...spawn(2, 835, 47.565, 47.596),
  { k: 'p', t: 48.596, p: [[2, 2, 835, 835, 0]] },
]);
const vehicle = client([
  ev(0, 'control', { pid: 2, netId: 42 }),
  { k: 'o', t: 0, id: 42, gid: 42, tmpl: 'Sherman', tid: 9, team: 2 },
  { k: 's', t: 0, o: [[42, 50, 1, 80, 0, 0, 0, 1]] },
  ...spawn(2, 200, 32, 32.2),
]);
results.client = {
  caen: playFromOf(caen, 2), unselected: playFromOf(caen),
  beforeSeatUpdate: focusLife({ rec: caen, followPid: 2 }, 47.596)?.nid,
  midRound: playFromOf(client(spawn(2, 100, 2.76, 2.83)), 2),
  vehicle: playFromOf(vehicle, 2),
  waiting: playFromOf(client([status(0, 3), status(10, 1)]), 2),
};

console.log(JSON.stringify(results));
