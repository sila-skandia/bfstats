// Drives flag-pole-slide.js under node: the pure arithmetic, then the page
// object against a hand-built pole (anchor, two team cloths) and a fake
// progress source. Prints one JSON object for test_flag_pole_slide.py.
import * as THREE from 'three';
import { poleState, anchorHeight, secondsLabel, createFlagPoleSlide, POLE_FOOT } from './flag-pole-slide.js';

const out = {};
const settings = { timeToGet: 10, timeToLose: 10 };
out.losingFull = poleState({ kind: 'losing', team: 1, fraction: 1 }, settings);
out.losingHalf = poleState({ kind: 'losing', team: 1, fraction: 0.5 }, settings);
out.gettingStart = poleState({ kind: 'getting', team: 2, fraction: 0 }, settings);
out.gettingLate = poleState({ kind: 'getting', team: 2, fraction: 0.85 }, settings);
out.none = poleState(null, settings);
out.noTeam = poleState({ kind: 'getting', team: 0, fraction: 0.5 }, settings);
out.heights = [anchorHeight(8.2, 0), anchorHeight(8.2, 0.5), anchorHeight(8.2, 1), anchorHeight(1, 0)];
out.labels = [secondsLabel(10), secondsLabel(4.2), secondsLabel(0.3), secondsLabel(0), secondsLabel(3)];
out.foot = POLE_FOOT;

// A pole: `beach` with its anchor at 8.2 and a red and a blue cloth.
globalThis.document = {
  createElement: () => ({ width: 0, height: 0, getContext: () => new Proxy({}, { get: (t, k) => (k in t ? t[k] : () => {}), set: (t, k, v) => { t[k] = v; return true; } }) }),
};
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
const flag = { controlPointName: 'beach', team: 1, timeToGetControl: 10, timeToLoseControl: 10 };
const slide = createFlagPoleSlide({
  active: () => active, root: () => root, flags: () => [flag],
  progressFor: () => progress, cull, flattenCull: () => {}, thaw: () => {},
  teamTint: { 1: [247, 52, 49], 2: [75, 126, 252] }, camera: () => null,
});
const look = () => ({ y: +anchor.position.y.toFixed(3), red: red.visible, blue: blue.visible,
  label: root.children.find(c => c.userData?.flagPoleLabel)?.visible ?? null, state: slide.state() });
slide.frame(); out.atRest = look();
progress = { kind: 'losing', team: 1, fraction: 0.5 }; slide.frame(); out.lowering = look();
progress = null; flag.team = 0; slide.frame(); out.neutral = look();
progress = { kind: 'getting', team: 2, fraction: 0.25 }; slide.frame(); out.raising = look();
progress = null; flag.team = 2; slide.frame(); out.taken = look();
progress = { kind: 'getting', team: 1, fraction: 0.5 }; slide.frame();
active = false; slide.frame(); out.leftReplay = look();
console.log(JSON.stringify(out));
