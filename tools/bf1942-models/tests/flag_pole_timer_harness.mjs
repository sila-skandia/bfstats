// Exercise the replay timer against a pole with two team cloths.
import * as THREE from 'three';
import { timerState, secondsLabel, createFlagPoleTimer } from './flag-pole-timer.js';
import { showTeamCloth } from './flag-cloth-teams.js';

const out = {};
const settings = { timeToGet: 10, timeToLose: 6 };
out.losingFull = timerState({ kind: 'losing', team: 1, fraction: 1 }, settings);
out.losingHalf = timerState({ kind: 'losing', team: 1, fraction: 0.5 }, settings);
out.gettingStart = timerState({ kind: 'getting', team: 2, fraction: 0 }, settings);
out.gettingLate = timerState({ kind: 'getting', team: 2, fraction: 0.85 }, settings);
out.none = timerState(null, settings);
out.noTeam = timerState({ kind: 'getting', team: 0, fraction: 0.5 }, settings);
out.labels = [secondsLabel(10), secondsLabel(4.2), secondsLabel(0.3), secondsLabel(0), secondsLabel(3)];

// Record the text painted on the one pole's sprite.
let painted;
const context = {
  clearRect() { painted = null; },
  beginPath() {}, rect() {}, fill() {}, fillRect() {},
  fillText(text) { painted = text; },
};
globalThis.document = { createElement: () => ({ getContext: () => context }) };

const root = new THREE.Group();
const pole = new THREE.Group(); pole.name = 'beach'; pole.position.set(100, 20, 50); root.add(pole);
const anchor = new THREE.Group(); anchor.name = 'beach_flag'; anchor.userData.kind = 'flagAnchor'; anchor.position.y = 8.2; pole.add(anchor);
const cloth = (team, kind) => {
  const m = new THREE.SkinnedMesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
  m.name = 'beach_cloth'; m.userData = { kind, point: 'beach', teams: [team] }; root.add(m); return m;
};
const red = cloth(1, 'flagCloth');
const blue = cloth(2, 'flagClothAlt'); blue.visible = false;
const cull = [red];
let progress = null;
let active = true;
const camera = new THREE.PerspectiveCamera();
const flag = { controlPointName: 'beach', team: 1, timeToGetControl: 10, timeToLoseControl: 10 };
const timer = createFlagPoleTimer({
  active: () => active, root: () => root, flags: () => [flag],
  progressFor: () => progress, camera: () => camera,
  teamTint: { 1: [247, 52, 49], 2: [75, 126, 252] },
});

function frame(next) {
  progress = next;
  timer.frame();
  const label = root.children.find(c => c.userData?.flagPoleLabel);
  return {
    y: anchor.position.y, red: red.visible, blue: blue.visible,
    visible: label?.visible ?? null, position: label?.position.toArray(), painted, state: timer.state(),
  };
}

out.atRest = frame(null);
out.losing = frame({ kind: 'losing', team: 1, fraction: 0.5 });
out.cancelled = frame(null);

// The recording drives ownership changes independently of the countdown.
flag.team = 0;
showTeamCloth(root, flag.controlPointName, flag.team, cull);
out.getting = frame({ kind: 'getting', team: 2, fraction: 0.25 });
camera.position.set(401, 21.1, 50);
out.distant = frame(progress);
camera.position.set(100, 21.1, 55);
out.almostTaken = frame({ kind: 'getting', team: 2, fraction: 0.95 });
flag.team = 2;
showTeamCloth(root, flag.controlPointName, flag.team, cull);
out.taken = frame(null);
out.anotherTeam = frame({ kind: 'getting', team: 1, fraction: 0.5 });
active = false;
out.leftReplay = frame(progress);
console.log(JSON.stringify(out));
