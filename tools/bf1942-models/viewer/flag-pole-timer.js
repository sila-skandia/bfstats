// Replay-only countdown at the foot of a control point (features/replay-flag-pole).
// Capture progress can be estimated. Only replay-round.js changes the flag
// itself, when the recording says the point changed hands.

import * as THREE from 'three';
import { controlPointSettings } from './control-point-law.js';

export const LABEL_HEIGHT = 1.1; // metres above the foot of the pole
export const LABEL_RANGE = 300;  // metres from the camera

/** capture-rings.js reports the fraction remaining when losing a point
 *  and the fraction completed when taking one. */
export function timerState(progress, settings) {
  if (!progress || !(progress.team > 0)) return null;
  const f = Number.isFinite(progress.fraction) ? Math.min(1, Math.max(0, progress.fraction)) : 0;
  if (progress.kind === 'losing') {
    return { team: progress.team, seconds: f * Math.max(0, settings?.timeToLose ?? 0) };
  }
  if (progress.kind === 'getting') {
    return { team: progress.team, seconds: (1 - f) * Math.max(0, settings?.timeToGet ?? 0) };
  }
  return null;
}

/** Round up and keep 1s on screen until the capture ends. */
export function secondsLabel(seconds) {
  return `${Math.max(1, Math.ceil(Number(seconds) - 1e-6) || 1)}s`;
}

export function createFlagPoleTimer(page) {
  const labels = new Map();
  let root = null;

  function createLabel(name) {
    const pole = root.getObjectByName(name) || root.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(name));
    if (!pole) return null;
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
    root.add(sprite);
    return { pole, sprite, canvas, texture, text: null, team: null, state: null };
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

  function placeLabel(label, state) {
    label.pole.getWorldPosition(label.sprite.position);
    label.sprite.position.y += LABEL_HEIGHT;
    const camera = page.camera?.();
    const far = camera ? camera.position.distanceTo(label.sprite.position) > LABEL_RANGE : false;
    label.sprite.visible = !far;
    if (!far) paintLabel(label, secondsLabel(state.seconds), state.team);
  }

  /** Once a frame, after the capture rings' tick. */
  function frame() {
    const current = page.active() ? page.root() : null;
    if (current !== root) { reset(); root = current; }
    if (!root) return;

    for (const flag of page.flags() ?? []) {
      const name = flag?.controlPointName;
      if (name == null) continue;
      let progress;
      try { progress = page.progressFor(name); } catch { progress = null; }
      const state = progress && timerState(progress, controlPointSettings(flag));
      if (state && !labels.has(name)) labels.set(name, createLabel(name));
      const label = labels.get(name);
      if (!label) continue;
      label.state = state;
      if (state) placeLabel(label, state);
      else label.sprite.visible = false;
    }
  }

  function reset() {
    for (const label of labels.values()) {
      if (!label) continue;
      const { sprite, texture } = label;
      sprite.removeFromParent();
      texture.dispose();
      sprite.material.dispose();
    }
    labels.clear();
    root = null;
  }

  function state() {
    return [...labels].filter(([, label]) => label?.state)
      .map(([name, label]) => ({ name, team: label.state.team, label: label.sprite.visible ? label.text : null }));
  }

  return { frame, reset, state };
}
