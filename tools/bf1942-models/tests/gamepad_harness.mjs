// A phone with a USB controller, through the same poll, trigger, look and
// player input stages as map.html. No saved profile or pointer events.
import assert from 'node:assert/strict';
import { installModuleHooks, viewerDir } from '../sim/env.mjs';
import { createControls } from '../viewer/controls.js';
import { createPageInput } from '../viewer/page-input.js';
import { bag, from } from '../viewer/page-bag.js';

installModuleHooks(viewerDir());
const { createLocalLook } = await import('../viewer/local-look.js');
const { createLocalPlayer } = await import('../viewer/local-player.js');

const element = { addEventListener() {}, classList: { toggle() {} } };
globalThis.addEventListener = () => {};
globalThis.document = { ...element, getElementById: () => element };
let pad = null;
Object.defineProperty(globalThis, 'navigator', { value: {
  userAgent: 'Android', getGamepads: () => [null, pad],
} });
const actions = [];
const page = {
  mobileCycleWeapon: dir => actions.push(dir),
  openDeploy: () => actions.push('open'), deploySpawn: () => actions.push('spawn'),
  isTouchDevice: true, renderer: { domElement: element }, params: new URLSearchParams(),
  optOnFoot: { checked: true }, optPilot: { checked: false }, soldier: {}, occupancy: null,
  consoleCaptures: () => false, escMenuCaptures: () => false, deployActive: () => false,
  itemsLocked: () => false, altFireDemolitions: () => false, isZoomed: () => false,
  handWeapon: { data: { fireOnce: true, zoom: { toggle: true } } },
  vehicles: { seatOf: () => page.occupancy }, mannedActive: () => false,
  mobilePadAxis: () => 0, mobileRudderAxis: () => 0, clampMobileInput: n => n,
  feedMobileLook() {}, feedMobileTurretAim() {}, updateMobileControls() {},
  EMPTY_KEYS: new Set(), camera: { near: 0.1 },
};
const input = createPageInput(page);
const devices = bag(
  from(() => page, 'optPilot optOnFoot occupancy soldier'),
  from(() => input, 'keys captured padBlocked padTriggerDown padTriggerUp triggerHeld wireFirePress wireAltFire'),
);
const controls = createControls(devices);
const look = createLocalLook(bag(page, devices, from(() => controls, 'held')));
const player = createLocalPlayer(bag(page, devices, from(() => controls, 'axis held'),
  from(() => look, 'lookDelta pumpLook footLookPair footWirePair mouseInput lookNeedsKey lookKeyHeld')));
player.soldier = page.soldier;
input.captured = true;
const frame = () => {
  controls.pollGamepad();
  return player.sampleInput(page.optPilot.checked, true, 1, 1 / 30);
};
const before = controls.profilePayload();
assert.equal(frame().input.forward, 0);
for (const [id, mapping] of [['Standard Gamepad', 'standard'], ['Razer Kishi V2', ''], ['Android Gamepad', '']]) {
  // The analog trigger may cross the threshold before a pressed flag.
  pad = { id, mapping, connected: true, axes: [0.575, -1, 0.8, -0.6],
    buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: i === 0 || i === 6, value: i === 7 ? 0.8 : 0 })) };
  const shot = frame();
  assert.equal(shot.input.forward, 1, id + ' forward');
  assert.ok(Math.abs(shot.input.strafe - 0.5) < 1e-6);
  assert.ok(shot.look.x > 0 && shot.look.y < 0);
  assert.ok(shot.input.fire && shot.input.firePress && shot.input.altFire && shot.input.jump);
  assert.equal(shot.input.deploy, false);
  assert.ok(input.clickQueued && page.handWeapon.zoomed);
  input.dropClick();
  player.soldier.parachuteState = 'falling';
  const hold = frame().input;
  assert.equal(hold.deploy, true);
  player.soldier.parachuteState = null;
  assert.ok(hold.fire && !hold.firePress && !hold.altFire && !input.clickQueued);
  pad.axes = [0.03, -0.10, 0.07, -0.01];
  assert.equal(frame().look.x, 0);
  assert.equal(frame().input.forward, 0);
  pad = null;
  const released = frame().input;
  assert.ok(!released.fire && !released.jump && !input.triggerHeld);
  page.handWeapon.zoomed = false;
}
assert.deepEqual(controls.profilePayload(), before);

// A browser that reports a raw flight stick must not steer from its throttle.
navigator.userAgent = 'Desktop';
pad = { id: 'Flight stick', mapping: '', connected: true, axes: [0, -1, 0, 1],
  buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: i === 7 })) };
assert.equal(frame().input.forward, 0);
assert.ok(!input.triggerHeld && !frame().look.y);
pad = null;
frame();

pad = { id: 'Gamepad', mapping: 'standard', connected: true, axes: [0.575, -1, 1, -1],
  buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: i === 7 })) };
input.captured = false;
const menu = frame();
assert.ok(!menu.input.fire && !menu.input.forward && !menu.look.x);
input.captured = true;
input.keys.add('KeyA');
assert.equal(frame().input.strafe, -1);
input.keys.clear();
for (const gate of ['consoleCaptures', 'chatCaptures']) {
  page[gate] = () => true;
  const blocked = frame();
  assert.ok(!blocked.input.forward && !blocked.input.strafe && !blocked.look.x, gate);
  page[gate] = () => false;
}

// The same sticks steer and aim in a tank, fly an aircraft without
// injecting a second mouse movement, and leave custom bindings intact.
page.optPilot.checked = true;
page.occupancy = { rootKind: 'tank', isActiveRoot: () => true, turret: {} };
frame(); // changing sensitivity profile clears the pump
const tank = frame();
assert.ok(tank.input.fire && tank.input.forward === 1 && tank.input.strafe > 0 && tank.look.x > 0);
page.consoleCaptures = () => true;
assert.ok(!frame().input.fire, 'the console stops a held vehicle trigger');
page.consoleCaptures = () => false;
page.occupancy = { rootKind: 'air', isActiveRoot: () => true };
frame();
const plane = frame();
assert.ok(plane.input.rudder > 0 && plane.input.forwardKeys === 1 && plane.input.fire);
assert.equal(plane.input.roll, 1);
assert.equal(plane.input.pitch, 1);
assert.equal(look.mouseInput.x, 0);
await controls.importFiles([{ name: 'Air.con', text: [
  'ControlMap.create AirPlayerInputControlMap',
  'ControlMap.addAxisToAxisMapping c_PIRoll IDFGameController_0 IDAxis_0 0',
  'ControlMap.addButtonToTriggerMapping c_PIAltFire IDFGameController_0 IDButton_7 c_CMPushAndHold',
].join('\n') }]);
const custom = frame().input;
assert.ok(custom.roll > 0 && custom.roll < 1 && custom.rudder === 0);
assert.ok(custom.altFire && !custom.fire);
assert.deepEqual(controls.buttonTriggers(7), ['c_PIAltFire']);

pad = null;
frame();
page.optPilot.checked = false;
page.occupancy = null;
controls.resetDefaults();

// Explicit bindings isolate the trigger handlers from the default layout.
const triggers = ['c_PIFire', 'c_PIAltFire', 'c_PINextItem', 'c_PIPrevItem', 'c_GIInGameMenu'];
await controls.importFiles([{ name: 'Common.con', text: [
  'ControlMap.create defaultPlayerInputControlMap',
  ...triggers.map((t, i) => `ControlMap.addButtonToTriggerMapping ${t} IDFGameController_0 IDButton_${i} c_CMPushAndHold`),
].join('\n') }]);
function poll(...down) {
  pad = { connected: true, axes: [], buttons: triggers.map((_, i) => ({ pressed: down.includes(i) })) };
  controls.pollGamepad();
}

poll(0, 1);
assert.ok(input.triggerHeld && input.clickQueued, 'fire reaches the local hand weapon');
assert.equal(input.wireFirePress(), true);
assert.equal(page.handWeapon.zoomed, true);
assert.equal(input.wireAltFire(), true);
input.dropClick();
poll(0, 1);
assert.ok(input.triggerHeld && !input.clickQueued, 'held fire does not queue another click');
assert.equal(input.wireFirePress(), false);
assert.equal(page.handWeapon.zoomed, true);
assert.equal(input.wireAltFire(), false);
poll();
assert.equal(input.triggerHeld, false);

// A brief press still queues the shot and the knife's alternate attack.
page.handWeapon.alt = {};
poll(0, 1);
poll();
assert.ok(input.clickQueued && input.altQueued && !input.triggerHeld);
assert.ok(input.wireFirePress() && input.wireAltFire());
input.dropClick();
input.dropAlt();
page.handWeapon.alt = null;

// A touch release leaves a held pad alone. Disconnect releases both pad
// triggers, including the hold-to-aim path, without dropping a touch hold.
page.handWeapon.data.zoom.toggle = false;
poll(0, 1);
input.setTouchTriggers(true, false);
input.setTouchTriggers(false, false);
assert.ok(input.triggerHeld && input.aimHeld);
assert.ok(input.wireAltFire() && input.wireAltFire());
input.setTouchTriggers(true, false);
pad = null;
controls.pollGamepad();
assert.ok(input.triggerHeld && !input.aimHeld);
input.setTouchTriggers(false, false);
assert.equal(input.triggerHeld, false);
input.releaseButtons();

// The wheel's pending selection takes the shot first. A menu, chat, locked
// inventory, lost capture or a seat with the soldier still present cannot fire it.
for (const gate of ['weaponBarFire', 'escMenuCaptures', 'consoleCaptures', 'chatCaptures',
                    'itemsLocked', 'deployActive']) {
  page[gate] = () => true;
  poll(0, 1);
  assert.ok(!input.triggerHeld && !input.clickQueued && !input.wireAltFire(), gate);
  poll();
  page[gate] = () => false;
}
page.occupancy = {};
page.optPilot.checked = true;
poll(0, 1, 2);
assert.ok(!input.triggerHeld && !input.clickQueued && !input.wireAltFire());
poll();
page.occupancy = null;
page.optPilot.checked = false;
poll(3);
poll(3);
poll();
input.captured = false;
poll(0, 1, 2);
assert.ok(!input.triggerHeld && !input.clickQueued && !input.wireAltFire());
page.overlay = { briefingCaptures: () => true, acceptBriefing: () => actions.push('ready') };
poll(4);
page.overlay = null;
poll();
poll(4);
page.deployActive = () => true;
page.scoreFromSpawn = true;
poll();
poll(4);
page.scoreFromSpawn = false;
poll();
poll(4);
assert.deepEqual(actions, [1, -1, 'ready', 'open', 'spawn']);

// If the browser blocks access mid-game, the last hold releases and the
// keyboard keeps working.
page.deployActive = () => false;
input.captured = true;
poll(0);
assert.ok(input.triggerHeld);
navigator.getGamepads = () => { throw new DOMException('Denied', 'SecurityError'); };
input.keys.add('KeyW');
assert.equal(frame().input.forward, 1);
assert.ok(!input.triggerHeld);
