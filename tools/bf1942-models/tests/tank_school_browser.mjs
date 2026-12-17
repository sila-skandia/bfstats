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
  const fits = () => page.locator('.tks').evaluate(el => el.scrollWidth <= el.clientWidth);
  assert.ok(await fits(), 'Fight controls must fit the phone width');
  const id = await link.getAttribute('data-fight');
  await link.tap();
  await page.waitForFunction(id => window.__tankSchool.study.id === id, id);
  assert.equal(await page.locator('.tks').evaluate(el => el.scrollTop), 0);
  await page.locator('.tks-st-play').tap();
  const start = await page.evaluate(() => window.__tankSchool.study.t);
  await page.waitForFunction(t => window.__tankSchool.study.t !== t, start);
  await page.locator('.tks-st-back').tap();
  await page.locator('[data-view="matchup"]').tap();
  await page.locator('.tks-board').waitFor();
  assert.deepEqual(errors, []);
  console.log('Tank School model, phone navigation and study playback checks passed.');
} finally {
  await browser.close();
}
