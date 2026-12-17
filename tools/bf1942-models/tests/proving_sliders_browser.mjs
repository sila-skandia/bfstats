// Exercise the actual Range loadout screen without a menu pack or level bake.
// node tests/proving_sliders_browser.mjs
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../../ui/node_modules/playwright/index.mjs';

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, hasTouch: true, reducedMotion: 'reduce' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== 'http://range.test') return route.abort();
    if (pathname === '/play/') return route.fulfill({ contentType: 'text/html', body: `
      <!doctype html><style>body{margin:0}canvas{display:block;width:100vw;height:100vh}</style>
      <script type="importmap">{"imports":{"three":"/vendor/three.module.js"}}</script>
      <canvas></canvas>` });
    if (pathname.endsWith('.js')) {
      return route.fulfill({ path: fileURLToPath(new URL('../viewer' + pathname, import.meta.url)) });
    }
    if (pathname.endsWith('/main-menu-layout.json')) return route.fulfill({ json: { virtual: [800, 600] } });
    if (pathname.endsWith('/models.json')) return route.fulfill({ json: [] });
    return route.abort();
  });
  await page.goto('http://range.test/play/?battle=Aberdeen');
  await page.evaluate(async () => {
    const { createProvingGroundScreen } = await import('./proving-ground-screen.js');
    window.menu = createProvingGroundScreen({
      canvas: document.querySelector('canvas'),
      levels: () => [{ map: 'Aberdeen', title: 'Operation Aberdeen' }],
      onStart: url => { window.deployed = url; },
    });
    await menu.load();
    menu.show();
  });

  const slider = name => page.locator(`input[type=range][name="${name}"]`);
  const counts = () => page.locator('.pgm-bot-slider:visible b').allInnerTexts();
  const auto = slider('soldiers');
  const toggle = page.locator('.pgm-bot-toggle input');
  const deploy = page.locator('.pgm-enter');
  const launch = async () => {
    await page.evaluate(() => { window.deployed = null; });
    await deploy.click();
    const query = new URL(await page.evaluate(() => window.deployed)).searchParams;
    return ['botCount', 'landBots', 'airBots'].map(key => query.get(key));
  };
  assert.equal(await auto.inputValue(), '4');
  assert.deepEqual(await counts(), ['4 / 32']);
  await auto.press('Home');
  assert.deepEqual(await launch(), ['0', null, null]);
  await auto.press('End');
  assert.deepEqual(await launch(), ['32', null, null]);
  await auto.press('ArrowLeft');
  assert.deepEqual(await counts(), ['31 / 32']);
  assert.deepEqual(await launch(), ['31', null, null]);

  await toggle.check();
  const foot = slider('foot'), land = slider('land'), air = slider('air');
  assert.deepEqual(await launch(), ['31', '0', '0']);
  await air.press('ArrowRight');
  assert.deepEqual(await launch(), ['32', '0', '1']);
  await air.press('ArrowRight');
  assert.ok(await deploy.isDisabled());
  assert.match(await page.locator('.pgm-bot-total').innerText(), /Reduce by 1/);
  assert.equal(await page.evaluate(() => menu.launchUrl()), null);

  // Only input fires while dragging. Check the total before releasing the thumb.
  await foot.fill('3');
  await land.scrollIntoViewIfNeeded();
  const track = await land.boundingBox();
  await page.mouse.move(track.x + 6, track.y + track.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width / 2, track.y + track.height / 2);
  assert.equal(await land.inputValue(), '16');
  assert.deepEqual(await counts(), ['3', '16', '2']);
  assert.match(await page.locator('.pgm-bot-total').innerText(), /21\s*\/\s*32/);
  await page.mouse.up();
  await land.fill('4');
  assert.deepEqual(await counts(), ['3', '4', '2']);
  assert.match(await page.locator('.pgm-bot-total').innerText(), /9\s*\/\s*32/);
  assert.deepEqual(await launch(), ['9', '4', '2']);

  for (const [width, height] of [[390, 844], [640, 360]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => menu.paint());
    for (const input of [foot, land, air]) {
      await input.scrollIntoViewIfNeeded();
      assert.ok(await input.evaluate(el => {
        const { left, right, top, height } = el.getBoundingClientRect();
        return [left + 2, right - 2].every(x => document.elementFromPoint(x, top + height / 2) === el);
      }), `both ends of ${await input.getAttribute('name')} are reachable at ${width}px`);
    }
  }
  await toggle.uncheck();
  assert.deepEqual(await counts(), ['31 / 32']);
  assert.deepEqual(await launch(), ['31', null, null]);
  assert.deepEqual(errors, []);
  console.log('ok Range sliders, automatic and custom deployment, live totals, cap and small screens');
} finally {
  await browser.close();
}
