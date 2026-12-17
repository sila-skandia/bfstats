// Browser smoke test against a viewer with the BF1942 models and recorded fights.
// node tests/tank_school_browser.mjs https://play.bfstats.io/
import assert from 'node:assert/strict';
import { chromium } from '../../../ui/node_modules/playwright/index.mjs';

const url = new URL('tanks.html?mod=bf1942&arena=Kursk&yours=T34&theirs=Tiger', process.argv[2]);
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, hasTouch: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__tankSchool?.ready);
  await page.locator('[data-show="model"]').click();

  // A plain scene clone leaves the tracks at the source's origin between the tanks.
  const attached = await page.evaluate(() => window.__tankSchool.stage.pair.map(({ group, visual }) => {
    const tracks = visual.filter(mesh => mesh.isSkinnedMesh);
    return tracks.length > 0 && tracks.every(mesh =>
      mesh.skeleton.bones.every(bone => group.getObjectById(bone.id) === bone));
  }));
  assert.deepEqual(attached, [true, true]);

  await page.setViewportSize({ width: 320, height: 700 });
  await page.locator('[data-view="fights"]').tap();
  const link = page.locator('.tks-f-study').nth(9);
  await link.waitFor();
  assert.ok(await page.locator('.dfs-arena-now').isHidden());
  assert.equal(await page.locator('.tks-fights .dfs-mod-now').count(), 1);
  const fits = () => page.locator('.tks').evaluate(el => el.scrollWidth <= el.clientWidth);
  assert.ok(await fits(), 'Fight controls must fit the phone width');
  const id = await link.getAttribute('data-fight');
  await link.tap();
  await page.waitForFunction(id => window.__tankSchool.study.id === id, id);
  assert.equal(await page.locator('.tks').evaluate(el => el.scrollTop), 0);
  assert.ok(await page.locator('.dfs-arena-now').isHidden(), 'Matchup settings do not describe recorded fights');
  const map = page.locator('.tks-st-map');
  const checkMap = async () => {
    const names = await page.locator('.tks-st-name').allTextContents();
    assert.deepEqual(await map.locator('.tks-st-maplabel').allTextContents(), names);
    assert.equal(await map.locator('.tks-st-tank').count(), 2);
    assert.ok(await map.evaluate(svg => {
      const box = svg.getBoundingClientRect();
      const caption = svg.parentElement.querySelector('.tks-st-caption').getBoundingClientRect();
      return [...svg.querySelectorAll('text')].every(text => {
        const r = text.getBoundingClientRect();
        return r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom
          && (r.top >= caption.bottom || r.left >= caption.right);
      });
    }), 'The vehicle labels and scale must stay on the map');
    assert.ok(await fits(), 'Study controls must fit without horizontal scrolling');
  };
  await checkMap();
  const shots = page.locator('.tks-st-chip');
  await shots.last().tap();
  assert.equal(await page.locator('.tks-st-caption').getAttribute('data-result'), await shots.last().locator('small').textContent());
  assert.equal(await page.locator('.tks-st-mark.is-picked').getAttribute('data-shot'), await shots.last().getAttribute('data-shot'));
  assert.equal(await map.locator('.tks-st-shell').count(), 1, 'Only the selected shot should be highlighted');
  assert.equal(await shots.last().getAttribute('aria-pressed'), 'true');
  if (await shots.count() >= 2) {
    await page.locator('.tks-st-prev').tap();
    assert.equal(await page.evaluate(() => window.__tankSchool.study.pick), await shots.count() - 2);
  }
  // Both seats share the clock with the 2D map. A gunner can be
  // looking elsewhere, so looking at the opponent is a separate action.
  const sight = page.locator('.tks-st-sight');
  const view = page.locator('.tks-st-view');
  await sight.scrollIntoViewIfNeeded();
  await page.locator('.tks-st-sight[data-status="ready"]').waitFor({ timeout: 60000 });
  assert.equal(await sight.locator('canvas').count(), 1);
  assert.equal(await sight.locator('.tks-st-close').count(), 0);
  const frame = () => page.evaluate(() => [window.__tankSchool.study.t, window.__tankSchool.study.pick]);
  const selected = await frame();
  const viewpoints = view.locator('[data-pov]');
  assert.deepEqual(await viewpoints.allTextContents(), await page.locator('.tks-st-name').allTextContents());
  const first = view.locator('[data-pov][aria-pressed="true"]');
  assert.match(await sight.locator('.tks-st-eye').textContent(), /Recorded aim/);
  const shooter = Number(await first.getAttribute('data-pov'));
  // The selected fight can have the opponent outside the frame or behind cover.
  const toggle = view.locator('.tks-st-show-marker');
  const markerHidden = () => sight.locator('.tks-st-marker').evaluate(el => el.hidden);
  assert.equal(await toggle.isChecked(), true);
  const initiallyHidden = await markerHidden();
  await toggle.uncheck();
  assert.equal(await markerHidden(), true);
  assert.deepEqual(await frame(), selected);
  const before = await sight.locator('canvas').screenshot();
  await viewpoints.nth(1 - shooter).tap();
  assert.equal(await first.getAttribute('data-pov'), String(1 - shooter));
  assert.deepEqual(await frame(), selected);
  assert.equal(await view.locator('.tks-st-follow').isChecked(), false);
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await markerHidden(), true);
  assert.notDeepEqual(await sight.locator('canvas').screenshot(), before, 'Swapping seats changes the rendered frame');
  await sight.locator('.tks-st-look').tap();
  assert.equal(await sight.locator('.tks-st-cross').isVisible(), false);
  assert.match(await sight.locator('.tks-st-eye').textContent(), /Facing opponent/);
  await sight.locator('.tks-st-look').tap();
  assert.deepEqual(await frame(), selected);
  await view.locator('.tks-st-follow').check();
  assert.equal(await first.getAttribute('data-pov'), String(shooter));
  await toggle.check();
  assert.equal(await markerHidden(), initiallyHidden);
  assert.deepEqual(await frame(), selected);
  await checkMap();
  await view.locator('.tks-st-scrub').press('Home');
  assert.equal(await page.locator('.tks-st-overview .tks-st-scrub').inputValue(), '0');
  await view.locator('[data-rate="0.5"]').tap();
  assert.equal(await page.locator('.tks-st-overview [data-rate="0.5"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await map.locator('.tks-st-shell').count(), 0, 'Do not show a future shot before it happens');
  await view.locator('.tks-st-play').tap();
  const start = await page.evaluate(() => window.__tankSchool.study.t);
  await page.waitForFunction(t => window.__tankSchool.study.t !== t, start);
  assert.equal(await page.locator('.tks-st-overview .tks-st-play span').textContent(), 'Pause');
  await view.locator('.tks-st-play').tap();
  const clocks = await page.locator('.tks-st-clock').allTextContents();
  assert.equal(clocks[0], clocks[1]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await map.locator('image.tks-st-terrain').waitFor();
  await checkMap();
  await page.setViewportSize({ width: 320, height: 700 });
  // Reload as a shared Study link with the minimap offline. Matchup
  // shouldn't load its unrelated pair. Labels and playback still work.
  await page.route('**/scene.glb*', route => route.abort());
  await page.route('**/minimap/*', route => route.abort());
  const failedMap = page.waitForEvent('requestfailed', request => request.url().includes('/minimap/'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await failedMap;
  await page.waitForFunction(id => window.__tankSchool?.study?.id === id, id);
  await checkMap();
  assert.equal(await page.evaluate(() => window.__tankSchool.stage.pair.length), 0);
  assert.equal(await map.locator('image.tks-st-terrain').count(), 0);
  await sight.scrollIntoViewIfNeeded();
  await page.locator('.tks-st-sight[data-status="unavailable"]').waitFor();
  assert.match(await sight.locator('.tks-st-sight-wait').textContent(), /3D map/);
  await view.locator('.tks-st-scrub').press('Home');
  assert.equal((await frame())[0], 0);
  await page.locator('.tks-st-back').tap();
  await page.locator('[data-view="matchup"]').tap();
  await page.locator('.tks-board').waitFor();
  await page.waitForFunction(() => window.__tankSchool.ready);
  assert.ok(await page.locator('.dfs-arena-now').isVisible());
  assert.deepEqual(await page.evaluate(() => [window.__tankSchool.yours, window.__tankSchool.theirs]), ['T34', 'Tiger']);
  assert.deepEqual(errors, []);
  console.log('Tank School model, navigation, map, gunner views, shot selection and playback checks passed.');
} finally {
  await browser.close();
}
