// A phone's window of built hulls (replay.js `buildHulls`, `hullWindow`,
// `releaseFarHulls`) under node: real hulls built from a small recording's
// lives, the playhead moved, and what is built, let go and built again
// read back. Prints one JSON object for test_replay_hull_window.py.
//
// features/replay-performance, "A phone's memory": a hull is some 300 KB of
// nodes, and Sector 318's 324 kept 69 MB of a phone's page for the 99 any
// minute shows.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installModuleHooks, viewerDir } from '../sim/env.mjs';

const viewer = viewerDir();
installModuleHooks(viewer);
const imp = name => import(pathToFileURL(path.join(viewer, name)).href);

// A hull that cannot be built is a warning (replay.js `extra`); the report
// carries what was said.
const warnings = [];
console.warn = (...args) => warnings.push(args.map(a => (a instanceof Error ? a.message : String(a))).join(' '));

const [THREE, recording, { ReplayPlayer }, { dynamicCast }] = await Promise.all([
  imp('vendor/three.module.js'), imp('replay-recording.js'), imp('replay.js'), imp('replay-gunfire.js'),
]);

// Five vehicles: nid, template, made, destroyed (null: never), x.
const OBJECTS = [
  [101, 'Willy', 1, 30, 0],
  [102, 'Sherman', 1, null, 20],
  [105, 'Stuka', 100, 140, 40],
  [103, 'Tiger', 200, 260, 60],
  [104, 'Tiger', 400, null, 80],
];
const line = o => JSON.stringify(o);
const events = [];
for (const [nid, tmpl, made, destroyed, x] of OBJECTS) {
  const tid = 1000 + nid;
  events.push([made, 0, { k: 'e', t: made, e: 'createObject', tid, netId: nid, tmpl, pos: [x, 0, 0], rot: [0, 0, 0] }]);
  events.push([made, 1, { k: 'o', t: made, id: nid, gid: 1, tmpl, tid, team: 1, maxhp: 100, crit: 10 }]);
  events.push([made, 2, { k: 's', t: made, o: [[nid, x, 0, 0, 0, 0, 0, 1]] }]);
  if (destroyed !== null) events.push([destroyed, 3, { k: 'e', t: destroyed, e: 'destroyObject', netId: nid }]);
}
events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
const rec = recording.parseRecording([line({ k: 'h', v: 5, start: '', hz: 10 }), ...events.map(e => line(e[2]))].join('\n'));
const lives = new Map(rec.lives.map(l => [l.nid, l]));

/** A template's model: a vehicle root with a 2 x 1 x 4 box. */
function model(name) {
  const root = new THREE.Group();
  root.name = name;
  root.userData = { templateKind: 'PlayerControlObject' };
  const body = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 4), new THREE.MeshBasicMaterial());
  body.name = `${name} body`;
  root.add(body);
  const scene = new THREE.Group();
  scene.add(root);
  return scene;
}
const hullModels = new Map([...new Set(OBJECTS.map(o => o[1]))].map(name => [name, { normal: model(name), wreck: null }]));

/** A replay player with no page around it but its hulls: `hullWindow` is
 *  the page's `ctx.hullWindow`. */
function player(hullWindow) {
  return Object.assign(Object.create(ReplayPlayer.prototype), {
    ctx: { scene: new THREE.Scene(), hullWindow },
    rec, time: 0, showGhosts: true,
    hulls: new Map(), hullsVersion: 0, hullModels,
    root: new THREE.Group(),
    camera: { firstPersonHull: null },
    unbuilt: [...rec.lives],
  });
}

const built = p => [...p.hulls.keys()].map(l => l.nid).sort((a, b) => a - b);
const pending = p => (p.unbuilt ?? []).map(l => l.nid);
/** Frames at `t` until nothing more is built, the window's look for hulls
 *  to let go run on the first (`releasedAt` cleared: two seconds passed). */
const settle = (p, t, dragging = false) => {
  p.releasedAt = undefined;
  p.time = t;
  for (let i = 0; i < 40; i++) p.buildHulls(t, dragging);
};
const hullOf = (p, nid) => p.hulls.get(lives.get(nid));
const show = (p, nids) => { for (const hull of p.hulls.values()) hull.group.visible = nids.includes(hull.life.nid); };
const state = p => ({ built: built(p), pending: pending(p), version: p.hullsVersion });

const out = { lives: rec.lives.map(l => [l.nid, l.created, l.destroyed === Infinity ? null : l.destroyed]) };

// A phone: a minute either side of the playhead.
{
  const p = player(60);
  const steps = {};
  settle(p, 5);
  steps.start = state(p);

  // The playhead leaves the jeep behind: it is let go, the Sherman (drawn)
  // is kept, and the Stuka and the first Tiger, within a minute, are built.
  const jeep = hullOf(p, 101);
  show(p, [102]);
  p.tagBases = new Map([[jeep, 1], [hullOf(p, 102), 2]]);
  settle(p, 150);
  steps.leftBehind = {
    ...state(p),
    jeepParent: jeep.group.parent === null ? null : 'still under the replay',
    jeepGuns: jeep.groups.length,
    jeepTried: Boolean(p.hullTried?.has(lives.get(101))),
    tagBases: [...p.tagBases.values()],
  };

  // Seated in the Stuka at 500 s: it is kept however far its life is; the
  // first Tiger is let go, the second built.
  const stuka = hullOf(p, 105);
  p.camera.firstPersonHull = stuka;
  show(p, [102]);
  settle(p, 500);
  steps.seated = { ...state(p), stukaKept: hullOf(p, 105) === stuka };

  // Out of the Stuka: not let go until two seconds have passed since the
  // last look.
  p.camera.firstPersonHull = null;
  const soon = p.releaseFarHulls(500, 60);
  const soonVersion = p.hullsVersion;
  p.releasedAt -= 2001;
  const later = p.releaseFarHulls(500, 60);
  steps.throttle = { soon, soonVersion, later, ...state(p) };

  // Back to the start: the jeep is built again, a hull of its own.
  show(p, [102]);
  settle(p, 10);
  const again = hullOf(p, 101);
  steps.back = { ...state(p), newJeep: Boolean(again) && again !== jeep, underReplay: again?.group.parent === p.root };

  // Dragging the timeline: nothing ahead is built, only what is due.
  show(p, [102]);
  settle(p, 145, true);
  steps.dragging = state(p);
  settle(p, 145);
  steps.dropped = state(p);
  out.phone = steps;
}

// A computer: every hull built, none let go.
{
  const p = player(null);
  settle(p, 5);
  const start = state(p);
  show(p, []);
  settle(p, 500);
  out.computer = { start, later: state(p), looked: p.releasedAt !== undefined };
}

// What counts as a window.
{
  const p = player(null);
  out.windows = [60, 0, -5, NaN, undefined, null, Infinity, '60'].map(v => {
    p.ctx.hullWindow = v;
    return p.hullWindow();
  });
}

// The rounds' list of drawn hulls follows a hull let go and another built
// at the same clock, the count unchanged: the Tiger built where the jeep
// was let go is struck.
{
  const p = player(60);
  settle(p, 5);
  const sherman = hullOf(p, 102);
  sherman.group.visible = true;
  sherman.root.position.set(20, 0, 0);
  p.root.updateMatrixWorld(true);
  p.time = 150;
  const ray = [60, 0, -30, 0, 0, 1, 100];
  const first = dynamicCast(p, ...ray);
  const size = p.hulls.size;
  // Let go of the jeep and build the Tiger in the same frame, the clock
  // where it was.
  p.releasedAt = undefined;
  p.releaseFarHulls(150, 60);
  p.buildHull(lives.get(103));
  const tiger = hullOf(p, 103);
  tiger.group.visible = true;
  tiger.root.position.set(60, 0, 0);
  p.root.updateMatrixWorld(true);
  const second = dynamicCast(p, ...ray);
  out.cast = {
    sameSize: p.hulls.size === size,
    first: first ? first.owner : null,
    second: second ? second.owner : null,
    tigerTag: tiger.ownerTag,
    listed: p._drawnHulls.list.map(h => h.life.nid).sort((a, b) => a - b),
  };
}

out.warnings = warnings;
console.log(JSON.stringify(out));
