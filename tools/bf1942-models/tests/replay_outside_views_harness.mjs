// The replay's outside views (features/replay-feature-sweep-2026-11-01, entry
// 8): the game's chase, front chase and fly-by of a recorded hull, gated on
// the seat Camera's `CVM*` words, and the soldier's chase on foot, reached by
// F9-F12 (`ReplayCamera.cameraKey`).
//
// The real `ReplayCamera` (replay-camera.js) over a parsed recording under
// node: a tank driven forward at 5 m/s by pid 1, a second whose Camera says
// `CVMChase 0` driven by pid 2, a rifleman, pid 3, on foot, and pid 4 riding a
// rocket whose template holds the server's camera after it dies (CAM-4). The hulls are
// stand-ins carrying what the camera reads (root, Camera node, seat ids). One
// JSON report on stdout; `tests/test_replay_outside_views.py` asserts on it.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installModuleHooks, viewerDir } from '../sim/env.mjs';

const viewer = viewerDir();
installModuleHooks(viewer);
const imp = name => import(pathToFileURL(path.join(viewer, name)).href);
const [THREE, recording, cameraMod] = await Promise.all([
  imp('vendor/three.module.js'), imp('replay-recording.js'), imp('replay-camera.js'),
]);
const { ReplayCamera } = cameraMod;

const line = o => JSON.stringify(o);
const q = yaw => [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
const lines = [
  line({ k: 'h', v: 5, start: '', hz: 10 }),
  line({ k: 'roster', t: 0.5, p: [[1, 2, 0, 'driver', 0], [2, 2, 0, 'locked', 0], [3, 2, 0, 'rifleman', 1]] }),
  line({ k: 'e', t: 1, e: 'gameRules', extViews: 1, noseCam: 1, soldierFF: 1, ticketRatio: 1, timeLimit: 0, worldTime: 0, crosshair: 1 }),
  line({ k: 'e', t: 1, e: 'createObject', tid: 1, netId: 80, tmpl: 'Sherman', pos: [0, 0, 0], rot: [0, 0, 0] }),
  line({ k: 'o', t: 1, id: 80, gid: 1, tmpl: 'Sherman', tid: 1, team: 2, maxhp: 100 }),
  line({ k: 'e', t: 1, e: 'createObject', tid: 1, netId: 81, tmpl: 'Sherman', pos: [100, 0, 0], rot: [0, 0, 0] }),
  line({ k: 'o', t: 1, id: 81, gid: 1, tmpl: 'Sherman', tid: 1, team: 2, maxhp: 100 }),
  line({ k: 'p', t: 1, p: [[1, 2, 80, 80, 0, 0], [2, 2, 81, 81, 0, 0]] }),
  line({ k: 'e', t: 1, e: 'createObject', tid: 1763, netId: 50, tmpl: 'USSoldier', pos: [-50, 1, 0], rot: [0, 0, 0] }),
  line({ k: 'e', t: 1, e: 'control', pid: 3, netId: 50 }),
  line({ k: 'o', t: 1, id: 50, gid: 1, tmpl: 'USSoldier', tid: 1763, team: 2, maxhp: 30 }),
  // pid 4 rides a rocket whose template says cameraDelayTime 5,
  // cameraDelayDistance 15 (CAM-4) from 3 s; it is destroyed at 6 s and the
  // server puts him back on his soldier.
  line({ k: 'e', t: 1, e: 'createObject', tid: 1763, netId: 60, tmpl: 'GermanSoldier', pos: [0, 1, 300], rot: [0, 0, 0] }),
  line({ k: 'e', t: 1, e: 'control', pid: 4, netId: 60 }),
  line({ k: 'o', t: 1, id: 60, gid: 1, tmpl: 'GermanSoldier', tid: 1763, team: 1, maxhp: 30 }),
];
const rocketAt = {
  3: [
    line({ k: 'e', t: 3, e: 'createObject', tid: 2, netId: 82, tmpl: 'WasserfallRocket', pos: [0, 50, 300], rot: [0, 0, 0] }),
    line({ k: 'o', t: 3, id: 82, gid: 1, tmpl: 'WasserfallRocket', tid: 2, team: 1, maxhp: 100 }),
    line({ k: 'e', t: 3, e: 'control', pid: 4, netId: 82 }),
    line({ k: 'a', t: 3, a: [[82, 100]] }),
  ],
  6: [
    line({ k: 'a', t: 6, a: [[82, 0]] }),
    line({ k: 'e', t: 6, e: 'destroyObject', netId: 82 }),
    line({ k: 'e', t: 6, e: 'control', pid: 4, netId: 60 }),
  ],
};
for (let i = 0; i <= 100; i++) {
  const t = +(1 + i * 0.1).toFixed(1);
  if (rocketAt[t]) lines.push(...rocketAt[t]);
  const o = [[80, 0, 0, 5 * (t - 1), ...q(0)], [81, 100, 0, 0, ...q(0)], [50, -50, 2, 0, ...q(0)], [60, 0, 1, 300, ...q(0)]];
  // The rocket climbs away along its forward, +Z in the file, at 40 m/s.
  if (t >= 3 && t < 6) o.push([82, 0, 50, 300 + 40 * (t - 3), ...q(0)]);
  lines.push(line({ k: 's', t, o }));
}
lines.push(line({ k: 'end', t: 11 }));
const rec = recording.parseRecording(lines.join('\n'));
const lifeOf = nid => rec.lives.find(l => l.nid === nid);

/** A hull as the camera reads it: its root (a 3 x 2 x 6 m box, so CVM-2's R
 *  is the box's 3.5 m reach), and its one seat's Camera 2 m over the root. */
function hull(name, cameraView) {
  const root = new THREE.Group();
  root.name = name;
  root.add(new THREE.Mesh(new THREE.BoxGeometry(3, 2, 6)));
  const eye = new THREE.Group();
  eye.name = `${name}Camera`;
  eye.userData = { templateKind: 'Camera', cameraView };
  eye.position.set(0, 2, 0);
  root.add(eye);
  root.updateMatrixWorld(true);
  return { root, group: root, eye, kind: 'ground', drive: null, occupancy: { rootId: name, cameraNodeOf: () => eye }, seatIdAt: () => name };
}
const tank = hull('Sherman', { cvm: {} });
const locked = hull('ShermanLocked', { cvm: { CVMChase: 0 } });
const rocket = hull('WasserfallRocket', { cvm: {} });
rocket.root.userData.physics = { cameraDelayTime: 5, cameraDelayDistance: 15 };
const hulls = new Map([[lifeOf(80), tank], [lifeOf(81), locked], [lifeOf(82), rocket]]);

const cam = new THREE.PerspectiveCamera(60, 1.6, 0.5, 8000);
const player = { rec, followPid: 1, time: 2, playing: true, hulls, kills: rec.kills,
                 ctx: { camera: cam, groundHeight: () => -10, waterLevel: () => -100 } };
const camera = new ReplayCamera(player);
player.camera = camera;

/** The hulls where the recording has them at `t`, as replay.js draws them. */
function placeHulls(t) {
  for (const [life, h] of hulls) {
    const p = recording.positionAt(life, t, [0, 0, 0]);
    h.root.position.set(p[0], p[1], -p[2]);
    h.root.updateMatrixWorld(true);
  }
}
/** Play the round from `t0` to `t1` at 60 frames a second. */
function play(t0, t1) {
  let t = t0;
  for (; t <= t1 + 1e-9; t += 1 / 60) {
    player.time = t;
    placeHulls(t);
    camera.update(1 / 60, t);
  }
  return t1;
}
const r3 = v => v.map(x => +x.toFixed(3));
const fwdOf = () => new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
/** Degrees between the camera's forward and the line to `p`. */
const offAxis = p => +THREE.MathUtils.radToDeg(fwdOf().angleTo(p.clone().sub(cam.position))).toFixed(3);
const shot = () => {
  const o = camera.outsideShot;
  return o ? { kind: o.kind, mode: o.mode, rel: r3(o.rel), anchor: r3(o.anchor), radius: o.radius ?? null, law: o.law ?? null } : null;
};
const eyeWorld = h => h.eye.getWorldPosition(new THREE.Vector3());

const results = {};

// Arnhem 93kmkqhqzc, 1:16: the arrows could land on an unseen soldier's
// spawn point. Only 0 and 7 on foot and 3 in a vehicle can be watched at 5 s.
{
  const { ReplayUi } = await imp('replay-ui.js');
  const pids = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const object = pid => ({ k: 'o', t: 1, id: 100 + pid, team: 2,
    tmpl: pid === 3 ? 'Sherman' : pid === 4 ? 'MultiPlayerFreeCamera' : 'USSoldier' });
  const pose = pid => [100 + pid, pid * 10, 1, 2, ...q(0)];
  const replay = recording.parseRecording([
    { k: 'h', v: 5, hz: 10 },
    { k: 'roster', t: 0, p: pids.map(pid => [pid, 2, 0, String(pid), 0]) },
    { k: 'e', t: 1, e: 'createObject', netId: 101, tmpl: 'USSoldier', pos: [10, 0, 2], rot: [0, 0, 0] },
    { k: 'e', t: 1, e: 'createObject', netId: 103, tmpl: 'Sherman', pos: [30, 0, 2], rot: [0, 0, 0] },
    ...pids.filter(pid => pid !== 1).map(object),
    { k: 'p', t: 1, p: pids.map(pid => [pid, 2, 100 + pid, 100 + pid, 0, 0]) },
    { k: 's', t: 1, o: [0, 2, 4, 5, 7, 8].map(pose) },
    { k: 'd', t: 2, id: 102 },
    { k: 'd', t: 2, id: 108 },
    { k: 'e', t: 3, e: 'score', kind: 4, pid: 5 },
    { ...object(8), t: 4 }, // in range again, but still at the old position until 6 s
    { k: 's', t: 6, o: [6, 8].map(pose) },
    { k: 'end', t: 10 },
  ].map(line).join('\n'));
  const ui = Object.assign(Object.create(ReplayUi.prototype), {
    player: { rec: replay, follow(pid) { this.followPid = pid; } },
    syncMode() {}, flash() {},
  });
  const cycle = (from, dir, time = 5, fight = null) => {
    Object.assign(ui.player, { followPid: from, time, highlights: { fightPeople: () => fight?.map(pid => ({ pid })) } });
    return Array.from({ length: 3 }, () => { ui.stepPlayer(dir); return ui.player.followPid; });
  };
  results.cycle = {
    next: cycle(0, 1), prev: cycle(0, -1), inFight: cycle(7, 1, 5, [7, 2, 3]),
    intoFight: cycle(0, -1, 5, [7, 2, 3]), fromDead: cycle(5, -1),
    before: cycle(7, 1, 0), later: cycle(3, 1, 7),
  };
  ui.follow(5);
  results.cycle.byName = ui.player.followPid;
}

// --- the tank: chase, front chase, fly-by -----------------------------------------------
play(2, 2.5);
results.orbitFirst = { mode: camera.mode, toEye: +cam.position.distanceTo(eyeWorld(tank)).toFixed(2) };
results.keyChase = camera.cameraKey(2);
// The swoop: the first frame starts from the orbit's view, then eases.
play(2.5 + 1 / 60, 2.5 + 1 / 60);
results.chaseFirst = { toEye: +cam.position.distanceTo(eyeWorld(tank)).toFixed(2) };
play(2.6, 8);
results.chase = { ...shot(), offAxis: offAxis(eyeWorld(tank)), lens: [cam.fov, cam.near], sight: camera.sight?.kind ?? null,
                  firstPersonHull: Boolean(camera.firstPersonHull) };
results.keyFront = camera.cameraKey(3);
play(8, 13);
results.front = { ...shot(), offAxis: offAxis(eyeWorld(tank)) };
// A seek settles it where it rests at once.
results.seekBack = (() => {
  play(4, 4);
  return shot();
})();
results.keyFlyby = camera.cameraKey(4);
// The first frame plants the tripod (CVM-5); it stays put while the tank
// drives on, looking at its Camera.
play(4.1, 4.1);
const planted = { at: cam.position.clone(), rel: shot().rel, plant: camera.outsideShot?.flyby ?? null };
play(4.1 + 1 / 60, 5);
results.flyby = { ...shot(), toHull: +cam.position.distanceTo(tank.root.position).toFixed(1),
                  offAxis: offAxis(eyeWorld(tank)), plantRel: planted.rel, plantT: planted.plant?.t ?? null,
                  moved: +cam.position.distanceTo(planted.at).toFixed(4) };
// The page's own cameras are unchanged: F9 is his eyes, 1 the orbit.
results.keyInside = camera.cameraKey(1);
play(5.1, 5.2);
results.inside = { mode: camera.mode, sight: camera.sight?.kind ?? null, toEye: +cam.position.distanceTo(eyeWorld(tank)).toFixed(3),
                   outside: shot() };
camera.setMode('orbit');
play(5.3, 5.5);
results.orbitAfter = { mode: camera.mode, outside: shot(), toEye: +cam.position.distanceTo(eyeWorld(tank)).toFixed(1) };

// --- a seat whose Camera says CVMChase 0 ------------------------------------------------
player.followPid = 2;
camera.followChanged();
play(5.6, 5.8);
results.lockedModes = camera.outsideModesAt(5.8);
results.lockedChase = camera.cameraKey(2);
results.lockedFront = camera.cameraKey(3);
play(5.9, 6.5);
results.lockedFrontShot = shot();
// Put in the chase anyway (a kept clip, a mode carried from another seat):
// the seat's own inside, as `setViewMode` keeps a seat in mode 3.
camera.setMode('chase');
play(6.6, 6.8);
results.lockedForced = { mode: camera.mode, sight: camera.sight?.kind ?? null, outside: shot(),
                         toEye: +cam.position.distanceTo(eyeWorld(locked)).toFixed(3) };

// --- on foot ------------------------------------------------------------------------------
player.followPid = 3;
camera.followChanged();
camera.setMode('pov');
play(6.9, 7);
const footEye = cam.position.clone();
results.footPov = r3(footEye.toArray());
results.footChase = camera.cameraKey(2);
results.footFront = camera.cameraKey(3);
results.footFlyby = camera.cameraKey(4);
play(7.1, 9);
results.foot = { ...shot(), mode: camera.mode, aim: camera.footChase.aim, hidePid: camera.hidePid,
                 lookAt: r3(camera.footChase.aimAt.toArray()), offAxis: offAxis(camera.footChase.aimAt) };

// Arnhem 93kmkqhqzc at 2:55: a wall 1.49 m along the orbit hid the
// followed soldier, though his name tag was drawn over it.
{
  camera.setMode('orbit');
  camera.snap();
  play(9, 9);
  const at = camera.target.point;
  const back = cam.position.clone().sub(at).setY(0).normalize();
  const view = () => ({
    back: +cam.position.clone().sub(at).dot(back).toFixed(3),
    range: +cam.position.distanceTo(at).toFixed(3),
    offAxis: offAxis(at),
  });
  const clear = view();
  let wall = 1.4;
  let ceiling = Infinity;
  player.ctx.guns = { collider: {
    cast(x, y, z, dx, dy, dz, reach) {
      const side = (wall - (x - at.x) * back.x - (z - at.z) * back.z) / (dx * back.x + dz * back.z);
      const t = Math.min(side, (ceiling - y + at.y) / dy);
      return t > 0 && t < reach ? { t } : null;
    },
  } };
  play(9.1, 9.1);
  const blocked = view();
  wall = Infinity;
  play(9.2, 9.2);
  const leaving = view();
  play(9.3, 10);
  const clearAgain = view();
  wall = 0.25;
  play(10.1, 10.1);
  const tight = view();
  ceiling = 1.2;
  play(10.2, 10.2);
  const underRoof = view();
  camera.snap();
  wall = ceiling = Infinity;
  play(8, 8);
  results.orbitWall = { clear, blocked, leaving, clearAgain, tight, underRoof, afterSeek: view() };
  delete player.ctx.guns;
}

// --- the server's temporary camera behind the rocket (CAM-4) -----------------------------
player.followPid = 4;
camera.followChanged();
camera.setMode('pov');
play(5, 5.9);
results.tempBefore = camera.tempShot;
play(6, 6.5);
const temp = { at: r3(cam.position.toArray()), fwd: r3(fwdOf().toArray()), shot: camera.tempShot };
play(6.6, 10.9);
temp.held = r3(cam.position.toArray());
temp.heldShot = camera.tempShot;
play(11, 11);
temp.after = { shot: camera.tempShot, sight: camera.sight?.kind ?? null };
camera.setMode('orbit');
player.time = 7;
camera.snap();
play(7, 7.2);
temp.orbit = camera.tempShot;
results.temp = temp;

// --- the creator's cameras: the game's three, filmed by the replay's camera ---------------
{
  const [{ CutRig }, cuts] = await Promise.all([imp('replay-camtrack.js'), imp('replay-cuts.js')]);
  const asked = [];
  const scene = { gameView: mode => { asked.push(mode); return true; } };
  const rig = new CutRig(scene, []);
  const scratch = new THREE.PerspectiveCamera();
  const take = { f: { pid: 1 }, kill: { victim: 2 } };
  results.creator = {
    filmed: ['gamechase', 'gamefront', 'gameflyby'].map(id => rig.poseOf({ cam: id }, 5, scratch, 0)),
    asked,
    drag: (rig.active = { cam: 'gamechase' }, rig.drag(1, 1)),
    usable: ['gamechase', 'gamefront', 'gameflyby'].map(id => cuts.camsFor(take).includes(id)),
    noTake: ['gamechase', 'gamefront', 'gameflyby'].some(id => cuts.camsFor(null).includes(id)),
    recipes: cuts.CAM_RECIPES.filter(([id]) => id.startsWith('game')).map(([id, , , cams]) => [id, cuts.camsOf(cams, take)?.[0]?.cam ?? null]),
    labels: ['gamechase', 'gamefront', 'gameflyby'].map(cuts.camLabel),
  };
}

process.stdout.write(JSON.stringify(results));
