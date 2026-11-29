// The flag on its pole as the capture's clock, in a replay only: the page's
// own addition (features/replay-flag-pole), asked for by the owner on
// T-0015.3 in place of the Objective rings on a Conquest flag.
//
// Retail never moves a flag on its pole. The server runs the capture as two
// timers (`ControlPoint::gettingControl` 0x08283f20 and `losingControl`
// 0x08284030 count +0x16c / +0x168 down, and set the state +0x17c; nothing
// else), no timer reaches a client (NET-16), and the client swaps the whole
// cloth mesh when the point changes hands (`setTeamGeometry`, capture.js
// `hoistCaptureFlag`). A replay knows the timers (a server recording's `cpt`
// rows, replay-capture.js) or estimates them from the players' positions (a
// client recording, capture-rings.js `createCaptureEstimate`), so it can show
// them where a viewer is already looking:
//
//   - a point being run down lowers its holder's cloth, top to foot, over
//     `timeToLoseControl`;
//   - a point being taken raises the taker's cloth, foot to top, over
//     `timeToGetControl`;
//   - a label at the foot of the pole counts the seconds left, in the side's
//     map colour.
//
// The cloth hangs from one anchor per pole (`<point>_flag`, kind
// `flagAnchor`, at the point's flag height) and every side's cloth is skinned
// to that anchor's joints (flag-cloth-teams.js), so the slide moves the
// anchor and the swap is `showTeamCloth`. When the capture stops, either way,
// the anchor goes back to the top and the cloth to the point's holder: the
// recorded change itself is still `hoistCaptureFlag`'s, the frame it lands.
//
// The arithmetic is pure (`poleState`, `anchorHeight`, `secondsLabel`), so
// node tests it (tests/test_flag_pole_slide.py).

import * as THREE from 'three';
import { showTeamCloth, teamClothsOf } from './flag-cloth-teams.js';
import { controlPointSettings } from './control-point-law.js';

/** Metres the cloth's anchor keeps above the pole's foot at the bottom of a
 *  slide: the baked sheet hangs about 1.4 m below its anchor, so this leaves
 *  it clear of the ground. Ours. */
export const POLE_FOOT = 1.8;
/** Metres over the pole's foot the seconds label stands. Ours. */
export const LABEL_HEIGHT = 1.1;
/** Metres beyond which the label is not drawn. Ours. */
export const LABEL_RANGE = 300;

/**
 * What the pole shows for a capture's progress (capture-rings.js
 * `progressFor`: `{ kind, team, fraction }`, null when nothing moves).
 * `{ team, height, seconds }`: the side whose cloth is up, how far up its
 * travel the cloth is (0 the foot, 1 the top) and the seconds left; null when
 * the pole is the holder's at rest.
 *
 * Losing drains `fraction` from 1 to 0 (`lose / timeToLose`), so the cloth
 * comes down with it; getting fills it from 0 to 1 (`1 - get / timeToGet`),
 * so the taker's goes up.
 */
export function poleState(progress, settings) {
  if (!progress || !(progress.team > 0)) return null;
  const f = Number.isFinite(progress.fraction) ? Math.min(1, Math.max(0, progress.fraction)) : 0;
  if (progress.kind === 'losing') {
    return { team: progress.team, height: f, seconds: f * Math.max(0, settings?.timeToLose ?? 0) };
  }
  if (progress.kind === 'getting') {
    return { team: progress.team, height: f, seconds: (1 - f) * Math.max(0, settings?.timeToGet ?? 0) };
  }
  return null;
}

/** The anchor's height on its pole for a travel `height` in [0, 1]: from
 *  `POLE_FOOT` (or the top, on a pole shorter than that) up to `top`. */
export function anchorHeight(top, height) {
  const foot = Math.min(POLE_FOOT, top);
  return foot + (top - foot) * Math.min(1, Math.max(0, height));
}

/** The label's text: whole seconds left, rounded up, so it reads 1 until the
 *  capture lands and never 0 while the cloth is still moving. */
export function secondsLabel(seconds) {
  return `${Math.max(1, Math.ceil(Number(seconds) - 1e-6) || 1)}s`;
}

/**
 * Built once by the page. `page` hands in, as getters: `active()` (a replay
 * is playing), `root()` (the level's scene root), `flags()` (the level's
 * control points, the world's), `progressFor(name)` (capture-rings.js),
 * `cull` and `flattenCull()` (the distance-cull set the cloths live in),
 * `thaw(node)`, `teamTint` (`{ team: [r, g, b] }`) and `camera()`.
 */
export function createFlagPoleSlide(page) {
  // point name -> { pole, anchor, top, team, label }
  const poles = new Map();
  let lastRoot = null;

  function nodesFor(name) {
    const root = page.root?.();
    if (!root) return null;
    if (root !== lastRoot) { reset(); lastRoot = root; }
    let entry = poles.get(name);
    if (entry !== undefined) return entry;
    const stem = THREE.PropertyBinding.sanitizeNodeName(name);
    const pole = root.getObjectByName(name) || root.getObjectByName(stem);
    let anchor = null;
    pole?.traverse(obj => { if (!anchor && obj.userData?.kind === 'flagAnchor') anchor = obj; });
    entry = pole ? { pole, anchor, top: anchor ? anchor.position.y : null, team: null, label: null } : null;
    poles.set(name, entry);
    return entry;
  }

  function thawChain(entry) {
    const root = page.root?.();
    for (let n = entry.anchor ?? entry.pole; n && n !== root; n = n.parent) page.thaw?.(n);
  }

  /** The side whose cloth is up; a level with one cloth per pole (no team
   *  cloths) keeps the one it has. */
  function showCloth(name, team) {
    const root = page.root?.();
    if (!root || !teamClothsOf(root, name)) return;
    const swapped = showTeamCloth(root, name, team, page.cull);
    if (swapped?.changed) page.flattenCull?.();
  }

  function labelFor(entry) {
    if (entry.label) return entry.label;
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 64;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const material = new THREE.SpriteMaterial({ map: texture, depthTest: false, depthWrite: false,
      transparent: true, sizeAttenuation: false, fog: false });
    const sprite = new THREE.Sprite(material);
    sprite.name = 'flag pole countdown';
    sprite.renderOrder = 999;
    sprite.scale.set(0.1, 0.05, 1);
    sprite.userData.flagPoleLabel = true;
    entry.label = { sprite, canvas, texture, text: null, team: null };
    page.root?.().add(sprite);
    return entry.label;
  }

  function paintLabel(label, text, team) {
    if (label.text === text && label.team === team) return;
    label.text = text;
    label.team = team;
    const ctx = label.canvas.getContext('2d');
    const { width: w, height: h } = label.canvas;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(20, 20, 18, 0.82)';
    ctx.beginPath();
    ctx.roundRect?.(4, 6, w - 8, h - 12, 8) ?? ctx.rect(4, 6, w - 8, h - 12);
    ctx.fill();
    const [r, g, b] = page.teamTint?.[team] ?? [255, 255, 255];
    ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
    ctx.fillRect(4, 6, 8, h - 12);
    ctx.fillStyle = '#ffffff';
    ctx.font = '600 32px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, w / 2 + 4, h / 2 + 1);
    label.texture.needsUpdate = true;
  }

  function placeLabel(entry, state) {
    const label = labelFor(entry);
    entry.pole.updateWorldMatrix(true, false);
    const at = new THREE.Vector3().setFromMatrixPosition(entry.pole.matrixWorld);
    label.sprite.position.set(at.x, at.y + LABEL_HEIGHT, at.z);
    const camera = page.camera?.();
    const far = camera ? camera.position.distanceTo(label.sprite.position) > LABEL_RANGE : false;
    label.sprite.visible = !far;
    if (!far) paintLabel(label, secondsLabel(state.seconds), state.team);
  }

  /** The pole back to the holder's cloth, at the top, with no label. */
  function rest(name, entry, holder) {
    if (entry.team === null) return;
    if (entry.anchor && entry.top !== null) {
      entry.anchor.position.y = entry.top;
      entry.anchor.updateMatrixWorld(true);
    }
    showCloth(name, holder);
    if (entry.label) entry.label.sprite.visible = false;
    entry.team = null;
  }

  /** Once a frame, after the capture rings' tick. */
  function frame() {
    if (!page.active?.()) {
      if (poles.size) reset();
      return;
    }
    for (const flag of page.flags?.() ?? []) {
      const name = flag?.controlPointName;
      if (name == null) continue;
      const entry = nodesFor(name);
      if (!entry) continue;
      let progress = null;
      try { progress = page.progressFor?.(name) ?? null; } catch { progress = null; }
      const state = poleState(progress, controlPointSettings(flag));
      if (!state) { rest(name, entry, flag.team ?? 0); continue; }
      if (entry.team !== state.team) {
        showCloth(name, state.team);
        thawChain(entry);
        entry.team = state.team;
      }
      if (entry.anchor && entry.top !== null) {
        entry.anchor.position.y = anchorHeight(entry.top, state.height);
        entry.anchor.updateMatrixWorld(true);
      }
      placeLabel(entry, state);
    }
  }

  /** Every pole back as the level has it: a seek out of the replay, a level
   *  change. */
  function reset() {
    for (const entry of poles.values()) {
      if (!entry) continue;
      if (entry.anchor && entry.top !== null) entry.anchor.position.y = entry.top;
      if (entry.label) {
        entry.label.sprite.parent?.remove(entry.label.sprite);
        entry.label.texture.dispose();
        entry.label.sprite.material.dispose();
      }
    }
    poles.clear();
  }

  return { frame, reset, state: () => [...poles].filter(([, e]) => e?.team != null)
    .map(([name, e]) => ({ name, team: e.team, y: e.anchor ? +e.anchor.position.y.toFixed(2) : null,
      top: e.top, label: e.label?.sprite.visible ? e.label.text : null })) };
}
