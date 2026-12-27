// Drive the renderer used by ReplaySoldiers through a moving death.
import assert from 'node:assert/strict';
import { installModuleHooks, viewerDir } from '../sim/env.mjs';

installModuleHooks(viewerDir());
const THREE = await import('three');
const { createBotVisuals } = await import('../viewer/bot-visuals.js');
globalThis.fetch = async () => ({ ok: false, status: 404 });

const figure = new THREE.Group();
const root = new THREE.Bone();
root.name = 'Bip01';
const spine = new THREE.Bone();
spine.name = 'Bip01_Spine';
root.add(spine);
figure.add(root);

function clip(name, bone, value) {
  const track = new THREE.VectorKeyframeTrack(`${bone}.position`, [0, 1], [0, value, 0, 0, value, 0]);
  const clip = new THREE.AnimationClip(name, 1, [track]);
  clip.userData = { morph: 5, speed: 1, loop: false };
  return clip;
}

const gaits = [
  clip('stand.lower', root.name, 1),
  clip('stand.upper', spine.name, 0.4),
  clip('run.lower', root.name, 0.7),
  clip('run.upper', spine.name, 0.3),
  clip('Lb_DieChestStand', root.name, 0.1),
  clip('Ub_DieChestStand', spine.name, 0.2),
];

const soldier = { x: 1, y: 0, z: 1, yaw: 0, stance: 'stand' };
const player = {
  playerId: 'replay:0', stance: 'stand', kitPrimary: 'Mp40', recordedLower: 'Lb_Stand',
  getPosition: () => [soldier.x, soldier.y, soldier.z],
  strafeLean: 0,
};
const renderer = createBotVisuals({
  scene: new THREE.Group(),
  MODELS_BASE: 'models/mods/infantry',
  bots: [player],
  world: { player: () => ({ team: 1, soldier }), armorOf: () => null },
  presentAlpha: 1,
  bust: () => '',
  footBodyLoader: { loadAsync: async () => ({ scene: figure, animations: [] }) },
  footBodyClips: async () => gaits,
  bindDynamicShading() {},
  disposeFootBodyScene() {},
});
renderer.ensureRoot();
await renderer.ensureBotVisual(player);
const { rig } = renderer.botVisuals.get(player.playerId);
const drawnRoot = rig.scene.getObjectByName(root.name);
renderer.captureBotPresentationTick(true);
const step = () => renderer.updateBotVisuals(1 / 60);
for (let frame = 0; frame < 20; frame++) step();

player.recordedLower = 'Lb_StrafeRight';
player.strafeLean = 0.5;
for (let frame = 0; frame < 6; frame++) step();
assert.ok(rig.halves.lower.blend.held, 'the strafe is still blending in');
assert.notEqual(drawnRoot.quaternion.y, 0, 'the legs turn into the strafe');
assert.ok(drawnRoot.position.y > 0.7 && drawnRoot.position.y < 1, 'the running pose is already visible');

const alive = { q: drawnRoot.quaternion.clone(), y: drawnRoot.position.y };
assert.equal(renderer.killBot(player, { family: 'dieChestStand' }), 'dieChestStand');
step();
assert.equal(rig.anim.lower.name, 'Lb_DieChestStand');
assert.ok(drawnRoot.quaternion.angleTo(alive.q) < 1e-6, 'the fall starts with the drawn strafe lean');
assert.equal(drawnRoot.position.y, alive.y, 'the fall starts from the in-progress run pose');
for (let frame = 0; frame < 20; frame++) step();
assert.ok(drawnRoot.quaternion.angleTo(new THREE.Quaternion()) < 1e-6, 'the lean leaves with the transition');
assert.ok(Math.abs(drawnRoot.position.y - 0.1) < 1e-6, 'the death clip reaches its lying pose');
