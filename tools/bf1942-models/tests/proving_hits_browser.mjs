// Exercise the Range HUD with deterministic contacts in a browser, without a level bake.
// node tests/proving_hits_browser.mjs
import { chromium } from '../../../ui/node_modules/playwright/index.mjs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { checkRangeLaunches } from './proving_launches.mjs';

const host = 'http://range.test';
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
const failures = [];
function check(ok, message) {
  if (!ok) failures.push(message);
  console.log(ok ? 'ok' : 'FAIL', message);
}
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.on('pageerror', e => failures.push(e.message));
  // Serve the actual viewer modules directly. Starting a loopback server for
  // the import graph can drop parallel requests under load.
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== host || !/\.(js|css)$/.test(url.pathname)) return route.abort();
    return route.fulfill({ path: fileURLToPath(new URL('../viewer' + url.pathname, import.meta.url)) });
  });
  await page.route('**/range-fixture', route => route.fulfill({ contentType: 'text/html', body: `
    <!doctype html><html class="shell-playing"><link rel="stylesheet" href="map.css">
    <script type="importmap">{"imports":{"three":"./vendor/three.module.js"}}</script>
    <body><div id="stage" style="background:#eee"></div></body></html>` }));
  await page.goto(host + '/range-fixture');
  await page.evaluate(async () => {
    const T = await import('three');
    const { createProvingGroundPage } = await import('./proving-ground-page.js');
    const vehicle = new T.Group();
    vehicle.name = 'TestCar_1';
    for (let i = 0; i < 2; i++) {
      const geometry = new T.BoxGeometry(3 - i, 1, 4 - i);
      geometry.userData = { collision: true, defenseMaterial: 51 + i };
      const part = new T.Mesh(geometry);
      part.position.y = i;
      vehicle.add(part);
    }
    // The painted exterior deliberately differs from either collision box.
    const paint = new T.DataTexture(new Uint8Array([32, 80, 240, 255]), 1, 1);
    paint.needsUpdate = true;
    const shell = new T.Mesh(new T.BoxGeometry(3, 3, 4), new T.MeshBasicMaterial({ map: paint }));
    const top = new T.Mesh(new T.BoxGeometry(2, 1, 2), shell.material);
    top.position.y = 2;
    vehicle.add(shell, top);
    const group = { weapon: 'Practice' };
    const guns = { tracers: [], materials: { 1: { damage: 20 } }, modifiers: { 1: { 51: 1, 52: 0.5 } } };
    const scene = new T.Scene();
    scene.add(vehicle);
    const level = { extras: { provingGround: { source: 'Fixture' } },
      vehicleDamage: new Map([[7, { armor: { hitPoints: 90, maxHitPoints: 100 } }]]) };
    const hud = window.hud = createProvingGroundPage(window.fixture = {
      scene, level, guns, camera: new T.PerspectiveCamera(), localId: 2,
      stage: document.getElementById('stage'), damageVisuals: new Map([[7, { node: vehicle }]]),
      handGroup: () => group, isLocalGroup: g => g === group,
      captured: true, paused: false,
      release() { this.captured = false; }, capture() { this.captured = true; },
      setPaused(on) { this.paused = on; return true; },
    });
    hud.frame(0);
    window.fire = (sampled, override = {}) => {
      const origin = [0, 1, 12];
      const shot = { origin, mesh: new T.Group(), velocity: new T.Vector3(0, 0, -100), group, age: 0 };
      shot.mesh.position.set(...origin);
      guns.tracers.push(shot);
      guns.onLaunch?.(shot);
      if (sampled) hud.frame(0.01);
      shot.mesh.position.set(0, 1, 1.5);
      shot.age = 0.105;
      guns.onImpact({ kind: 'object', point: [0, 1, 1.5], normal: [0, 0, 1], owner: 7,
        origin, firerGroup: group, attacker: 1, material: 52, damage: 10, incidence: 1, ...override });
      guns.tracers.pop();
      hud.frame(0.01);
    };
    window.fire(false);
  });
  check(await page.locator('.pg-card').isVisible(), 'a hit in the first frame is shown');
  await page.evaluate(() => window.fire(true));
  check(await page.locator('.pg-card').isVisible(), 'a sampled vehicle hit is shown');
  check(await page.locator('.pg-log-row small').first().evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 14),
    'shot numbers at least 14px');
  await page.locator('.pg-card').click();
  check(await page.getByRole('dialog').isVisible(), 'the hit card opens a review');
  check(await page.evaluate(() => fixture.paused && !fixture.captured), 'inspection pauses and releases mouse look');
  const texturedPixels = selector => page.evaluate(selector => {
    const canvas = document.querySelector(selector);
    if (!canvas) return 0;
    window.hud.cardSnapshot();
    const gl = canvas.getContext('webgl2');
    const px = new Uint8Array(canvas.width * canvas.height * 4);
    gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let blue = 0;
    for (let i = 0; i < px.length; i += 4) if (px[i+2] > 1.5 * px[i] && px[i+2] > 1.5 * px[i+1]) blue++;
    return blue;
  }, selector);
  check(await texturedPixels('.pg-review canvas') > 1000, 'the review draws the actual model texture');
  const camera = () => page.evaluate(() => hud.cardSnapshot().camera);
  const start = await camera();
  const rect = await page.locator('.pg-review canvas').boundingBox();
  await page.mouse.move(rect.x + 60, rect.y + 60);
  await page.mouse.down();
  await page.mouse.move(rect.x + 120, rect.y + 90);
  await page.mouse.up();
  assert.notDeepEqual(await camera(), start, 'drag rotates the view');
  await page.locator('.pg-regions button').last().click();
  check(await page.locator('.pg-armour').getAttribute('aria-pressed') === 'true', 'selecting a region enables the overlay');
  await page.locator('.pg-spread').press('End');
  await page.locator('.pg-zoom').press('End');
  check(await page.evaluate(() => fixture.scene.getObjectByName('TestCar_1').children.at(-1).position.y === 2),
    'separating parts leaves the live model intact');
  await page.locator('.pg-reset').click();
  assert.deepEqual(await camera(), start, 'reset restores the initial framing');
  assert.equal(await page.locator('.pg-armour').getAttribute('aria-pressed'), 'false');
  await page.keyboard.press('Escape');
  check(await page.evaluate(() => !fixture.paused && fixture.captured), 'closing restores the prior game state');
  check(await texturedPixels('.pg-card canvas') > 500, 'the preview also uses the textured model');
  check(!await page.locator('.pg-spotter').isVisible(), 'no duplicate spotter in the middle of the Range');
  const expand = page.getByRole('button', { name: 'Expand hit log' });
  await expand.click();
  assert.equal(await page.locator('.pg-history .pg-log-row').count(), 2);
  await page.locator('.pg-history button').last().click();
  assert.match(await page.locator('.pg-review-kicker').textContent(), /#1$/);
  await page.locator('.pg-history button').first().click();
  assert.match(await page.locator('.pg-review-kicker').textContent(), /#2$/);
  check(await page.evaluate(() => fixture.paused && !fixture.captured), 'switching history keeps the review paused');
  await page.keyboard.press('Escape');
  await page.locator('.pg-log-row button').last().click();
  assert.match(await page.locator('.pg-review-kicker').textContent(), /#1$/);
  await page.locator('.pg-close').click();
  // The same vehicle may be the last target and the player's new ride.
  await page.evaluate(() => hud.noteIncoming({ owner: 7, kind: 'object', material: 51,
    point: [0, 0, -2], travel: [0, 0, 1], normal: [0, 0, -1], travelled: 30 }));
  check(await page.locator('.pg-received canvas').isVisible(), 'an incoming vehicle contact shows a location immediately');
  await page.locator('.pg-received').click();
  assert.match(await page.locator('.pg-review-kicker').textContent(), /HIT TAKEN/);
  assert.equal(await page.evaluate(() => hud.cardSnapshot().parts), 2);
  await page.keyboard.press('Escape');
  check(await page.locator('.pg-received canvas').isVisible() && await page.locator('.pg-card canvas').isVisible(),
    'both previews survive inspection');
  await page.evaluate(() => hud.noteIncoming({ target: 2, kind: 'soldier', bone: 'Bip01_L_Calf',
    point: [0, 1, 1.5], travel: [0, 0, -1], travelled: 12 }));
  assert.match(await page.locator('.pg-received').textContent(), /left calf.*No damage/);
  assert.equal(await page.locator('.pg-log-row').count(), 2);
  await page.keyboard.press('Shift+i');
  assert.match(await page.locator('.pg-review h2').textContent(), /You · left calf/);
  check(await page.locator('.pg-no-model').isVisible() && !await page.locator('.pg-review canvas').isVisible(),
    'a missing model keeps the report without substituting a diagram');
  await page.keyboard.press('Escape');
  await page.keyboard.press('i');
  assert.match(await page.locator('.pg-review-kicker').textContent(), /#2$/);
  await page.keyboard.press('Escape');
  // Model the first-person case: the live rig is hidden, and its pose may
  // already have changed by the time the player opens the hit.
  await page.evaluate(async () => {
    const T = await import('three');
    const rig = new T.Group();
    rig.visible = false;
    const bone = new T.Bone();
    const geo = new T.BoxGeometry(1, 2, 1);
    const n = geo.attributes.position.count;
    geo.setAttribute('skinIndex', new T.Uint16BufferAttribute(new Uint16Array(4 * n), 4));
    geo.setAttribute('skinWeight', new T.Float32BufferAttribute(Array.from({ length: n * 4 }, (_, i) => +(i % 4 === 0)), 4));
    const mesh = new T.SkinnedMesh(geo, new T.MeshBasicMaterial());
    rig.add(bone, mesh);
    mesh.bind(new T.Skeleton([bone]));
    bone.position.y = 1;
    fixture.soldierModel = () => rig;
    hud.noteIncoming({ target: 2, kind: 'soldier', bone: 'Bip01_Spine2', point: [0, 1, 0], travel: [0, 0, -1] });
    bone.position.y = 7;
    rig.updateMatrixWorld(true);
  });
  check(await page.locator('.pg-received canvas').isVisible() && !await page.locator('.pg-received svg').count(),
    'the incoming soldier card uses the captured rig');
  await page.keyboard.press('Shift+i');
  const pose = await page.evaluate(() => hud.cardSnapshot());
  check(pose?.lit > 1000 && Math.abs(pose.centre[1] - 1) < 1e-4, 'review retains the hit-time pose of a hidden soldier');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  check(await page.locator('.pg-card').isVisible(), 'a narrow screen still shows the latest hit');
  check(await page.locator('.pg-card canvas').isVisible(), 'phones keep the real model preview');
  await expand.click();
  check(await page.locator('.pg-history button').first().isVisible(), 'expanded mobile log exposes history');
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.fire(false, { target: 'bot', bone: 'Bip01_Spine2', owner: null }));
  check(await page.locator('.pg-card canvas').isVisible() && !await page.locator('.pg-card svg').count(),
    'the outgoing soldier card uses the captured rig');
  // On a busy frame Chromium can deliver the very next key to the closed
  // dialog's former focus target, before focus returns to the game.
  await page.locator('.pg-close').dispatchEvent('keydown', { code: 'KeyJ', bubbles: true });
  check(!await page.locator('.pg-card').isVisible() && !await page.locator('.pg-received').isVisible(),
    'clearing removes both hit indicators');
  await page.evaluate(() => window.fire(false, { owner: -1, kind: 'ground' }));
  await expand.click();
  check(await page.locator('.pg-history .is-floor').isVisible(), 'the log expands even when all shots missed');
  await page.keyboard.press('Escape');
  await page.keyboard.press('j');
  await checkRangeLaunches(page);
  assert.deepEqual(failures, []);
} finally {
  await browser.close();
}
