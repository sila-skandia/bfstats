// The actual replay DOM, using synthetic recordings and no live API or assets.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const viewer = resolve(here, '../viewer');
const { chromium } = await import(resolve(here, '../../../ui/node_modules/playwright/index.mjs'));
let browser;
try { browser = await chromium.launch(); }
catch (error) {
  console.log(JSON.stringify({ skip: `chromium did not start: ${error.message.split('\n')[0]}` }));
  process.exit(0);
}

const origin = 'https://recordings-feed.test';
const recordings = Array.from({ length: 40 }, (_, i) => ({
  slug: `recording-${i}`, title: `Round ${i + 1}`, uploaderName: i < 5 || i === 26 ? 'Miki_03' : `Player ${i}`,
  level: 'fixture', mod: 'bf1942', gameMode: 'conquest', serverName: 'Fixture server', source: 'client',
  durationSeconds: 120, createdAt: new Date(Date.UTC(2026, 11, 26, 20, 0, -i)).toISOString(),
  viewCount: 40 - i, commentCount: 0, recordingUrl: `/stats/recordings/recording-${i}.ndjson`,
}));
const fixture = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<script type="importmap">{"imports":{"three":"/vendor/three.module.js"}}</script>
</head><body style="margin:0;background:#23231d"><script type="module">
import {createReplayFeed} from '/play/recordings-feed.js';
const feed = window.feed = createReplayFeed();
const place = () => feed.place({left:0,top:0,width:innerWidth,height:innerHeight});
place(); addEventListener('resize', place); feed.show();
</script></body></html>`;
const errors = [];
const context = await browser.newContext({ viewport: { width: 1000, height: 720 } });
const page = await context.newPage();
page.on('pageerror', error => errors.push(error.message));
let holdPage = null;
let failPage = false;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
await context.route('**/*', async route => {
  const url = new URL(route.request().url());
  const path = url.pathname;
  const json = data => route.fulfill({ json: data });
  if (url.origin !== origin) return route.fulfill({ status: 404, body: '' });
  if (path === '/play/') return route.fulfill({ body: fixture, contentType: 'text/html' });
  if (path === '/stats/auth/refresh') return route.fulfill({ status: 401, body: '' });
  if (path === '/stats/shorts') return json({ items: [], total: 0, page: 1 });
  if (path === '/stats/recordings/filters') return json({ servers: [{ name: 'Fixture server', count: 40 }], uploaders: [{ name: 'Miki_03', count: 6 }] });
  if (path === '/stats/recordings') {
    const n = Number(url.searchParams.get('page') || 1);
    const uploader = url.searchParams.get('uploader');
    const items = uploader ? recordings.filter(r => r.uploaderName === uploader) : recordings;
    if (n === 2 && holdPage) await holdPage;
    if (n === 2 && failPage) return route.fulfill({ status: 503, json: { message: 'Please retry' } });
    return json({ items: items.slice((n - 1) * 24, n * 24), totalCount: items.length, recordingCount: items.length,
      page: n, totalPages: Math.ceil(items.length / 24), shorts: [], storage: { usedBytes: 20 * 1024 ** 3 + (n - 1) * 8 * 1024 ** 2, quotaBytes: 25 * 1024 ** 3, targetBytes: 20 * 1024 ** 3 } });
  }
  if (path === '/models/mods.json') return json([]);
  if (path === '/maps/maps.json') return json([{ name: 'fixture', loading: { title: 'Fixture map', background: 'fixture.png' } }]);
  if (/\.png$|\.webp$/.test(path)) return route.fulfill({ body: png, contentType: 'image/png' });
  if (path.endsWith('.json')) return json({});
  if (path.endsWith('.js')) {
    try { return route.fulfill({ body: await readFile(resolve(viewer, `.${path}`)), contentType: 'text/javascript' }); }
    catch { return route.fulfill({ status: 404, body: '' }); }
  }
  return route.fulfill({ status: 404, body: '' });
});

try {
  const open = async () => {
    await page.goto(`${origin}/play/?tab=replay`);
    await page.waitForFunction(() => window.feed?.state.page === 1 && !window.feed.state.loading);
  };
  await open();
  const tiles = page.locator('.rf-grid > .rf-card');
  const stack = page.locator('.rf-uploader-link');
  assert.equal(await tiles.count(), 20);
  assert.equal(await stack.locator('.rf-uploader-count').textContent(), '5 recordings');
  assert.equal(await page.getByRole('button', { name: 'By uploader' }).getAttribute('aria-pressed'), 'true');
  await stack.click();
  await page.waitForFunction(() => window.feed.state.filter.uploader === 'Miki_03' && !window.feed.state.loading);
  assert.equal(await tiles.count(), 6);
  assert.equal(await stack.count(), 0);
  assert.equal(new URL(page.url()).searchParams.get('uploader'), 'Miki_03');
  await page.goBack();
  await page.waitForFunction(() => !window.feed.state.filter.uploader && !window.feed.state.loading);
  assert.equal(await stack.locator('.rf-uploader-count').textContent(), '5 recordings');

  // Keep the exact position even during a failed request, then retry in place.
  const more = page.getByRole('button', { name: 'Show more' });
  await more.scrollIntoViewIfNeeded();
  const scrollTop = () => page.locator('.rf-body').evaluate(node => node.scrollTop);
  const before = await scrollTop();
  assert.ok(before > 0);
  let release;
  holdPage = new Promise(resolve => { release = resolve; });
  failPage = true;
  await more.press('Enter');
  await page.locator('.rf-load-spinner').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Loading recordings' }).isDisabled(), true);
  assert.equal(await page.evaluate(() => document.activeElement.matches('.rf-more button')), true);
  assert.ok(Math.abs(await scrollTop() - before) < 2);
  assert.equal(await tiles.count(), 20);
  release();
  await page.getByRole('button', { name: 'Try again' }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Try again');
  assert.ok(Math.abs(await scrollTop() - before) < 2);
  failPage = false;
  holdPage = null;
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.feed.state.page === 2 && !window.feed.state.loading);
  assert.equal(await page.evaluate(() => document.activeElement.closest('[data-feed-key]')?.dataset.feedKey), 'recording-24');
  assert.equal(await tiles.count(), 35);
  assert.equal(await stack.locator('.rf-uploader-count').textContent(), '6 recordings');
  assert.ok(Math.abs(await scrollTop() - before) < 5);

  // The individual view survives a reload and a fresh page in this context.
  await page.getByRole('button', { name: 'Individual' }).click();
  assert.equal(await tiles.count(), 40);
  assert.equal(await stack.count(), 0);
  await open();
  assert.equal(await tiles.count(), 24);
  assert.equal(await page.getByRole('button', { name: 'Individual' }).getAttribute('aria-pressed'), 'true');
  assert.equal((await context.cookies()).find(c => c.name === 'bfstats_replay_layout')?.value, 'individual');
  await page.getByRole('button', { name: 'By uploader' }).click();
  assert.equal(await tiles.count(), 20);
  await open();
  assert.equal(await tiles.count(), 20);

  // Small screens retain the full tile and all the layout controls.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.querySelector('.rf-panel').clientWidth < 390);
  assert.ok(await page.getByRole('button', { name: 'Individual' }).isVisible());
  assert.ok(await stack.isVisible());
  assert.equal(await page.locator('.rf-body').evaluate(node => node.scrollWidth <= node.clientWidth), true);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true }));
} finally { await browser.close(); }
