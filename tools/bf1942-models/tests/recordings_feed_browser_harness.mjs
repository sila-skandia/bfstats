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
const recordings = Array.from({ length: 110 }, (_, i) => ({
  slug: `recording-${i}`, title: `Round ${i + 1}`, uploaderName: i < 5 || i === 49 || i === 50 ? 'Miki_03' : `Player ${i}`,
  level: 'fixture', mod: 'bf1942', gameMode: 'conquest', serverName: 'Fixture server', source: 'client',
  durationSeconds: 120, createdAt: new Date(Date.UTC(2026, 11, i < 50 ? 26 : 19, 20, 0, -i)).toISOString(),
  viewCount: 110 - i, commentCount: 0, recordingUrl: `/stats/recordings/recording-${i}.ndjson`,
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
let holdDetail = null;
let signIn = false;
const submitted = [];
const patches = [];
const listingRequests = [];
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
await context.route('**/*', async route => {
  const url = new URL(route.request().url());
  const path = url.pathname;
  const json = data => route.fulfill({ json: data });
  if (url.origin !== origin) return route.fulfill({ status: 404, body: '' });
  if (path === '/play/') return route.fulfill({ body: fixture, contentType: 'text/html' });
  if (path === '/stats/auth/refresh') return signIn
    ? json({ accessToken: 'fixture', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
    : route.fulfill({ status: 401, body: '' });
  if (path === '/stats/recordings/me') return json({ names: ['Recorder'] });
  if (path === '/stats/recordings' && route.request().method() === 'POST') {
    const body = new Response(route.request().postDataBuffer(), {
      headers: { 'content-type': route.request().headers()['content-type'] },
    });
    const form = await body.formData();
    const meta = JSON.parse(await form.get('meta').text());
    submitted.push(meta);
    return json({ ...recordings[0], ...meta });
  }
  if (path === '/stats/shorts') return json({ items: [], total: 0, page: 1 });
  if (path === '/stats/recordings/filters') return json({ servers: [{ name: 'Fixture server', count: recordings.length }], uploaders: [{ name: 'Miki_03', count: 7 }] });
  if (path === '/stats/recordings') {
    const n = Number(url.searchParams.get('page') || 1);
    const uploader = url.searchParams.get('uploader');
    const pageSize = Number(url.searchParams.get('pageSize'));
    listingRequests.push({ page: n, pageSize });
    const items = uploader ? recordings.filter(r => r.uploaderName === uploader) : recordings;
    if (n === 2 && holdPage) await holdPage;
    if (n === 2 && failPage) return route.fulfill({ status: 503, json: { message: 'Please retry' } });
    return json({ items: items.slice((n - 1) * pageSize, n * pageSize).map(r => ({ ...r, canManage: signIn && r.slug === recordings[0].slug })), totalCount: items.length, recordingCount: items.length,
      page: n, totalPages: Math.ceil(items.length / pageSize), shorts: [], storage: { usedBytes: 20 * 1024 ** 3 + (n - 1) * 8 * 1024 ** 2, quotaBytes: 25 * 1024 ** 3, targetBytes: 20 * 1024 ** 3 } });
  }
  if (path === '/stats/recordings/recording-0') {
    if (holdDetail) await holdDetail;
    if (route.request().method() === 'PATCH') {
      assert.equal(route.request().headers().authorization, 'Bearer fixture');
      const update = route.request().postDataJSON();
      patches.push(update);
      if (patches.length > 1) Object.assign(recordings[0], update);
    }
    return json({ ...recordings[0], canManage: signIn, players: [] });
  }
  if (path === '/stats/recordings/recording-0/comments') return json({ items: [], totalCount: 0, page: 1, totalPages: 1 });
  if (path === '/models/mods.json') return json([{ id: 'infantry', name: 'Infantry', paths: { maps: 'maps/mods/infantry' }, counts: { maps: 1 } }]);
  if (path === '/maps/maps.json' || path === '/maps/mods/infantry/maps.json') return json([{ name: 'fixture', loading: { title: 'Fixture map', background: 'fixture.png' } }]);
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
  const tiles = page.locator('.rf-body .rf-grid > .rf-card');
  const stack = page.locator('.rf-uploader-link');
  assert.deepEqual(listingRequests, [{ page: 1, pageSize: 48 }]);
  assert.equal(await tiles.count(), 44);
  assert.equal(await stack.locator('.rf-uploader-count').textContent(), '5 recordings');
  assert.equal(await page.getByRole('button', { name: 'By uploader' }).getAttribute('aria-pressed'), 'true');
  const fan = stack.locator('.rf-fan');
  assert.equal(await fan.locator('.rf-cover').count(), 3);
  assert.equal(await stack.locator('.rf-name').textContent(), 'Round 1');
  const size = await fan.boundingBox();
  const single = await page.locator('.rf-grid a.rf-cover').first().boundingBox();
  assert.ok(Math.abs(size.height - single.height) < 1 && Math.abs(size.width - single.width) < 1);
  const edges = await fan.locator('.rf-cover').evaluateAll(cards => cards.map(c => c.getBoundingClientRect().right));
  assert.ok(edges[0] > edges[1] && edges[1] > edges[2]);
  for (const index of [0, 1, 2]) {
    await fan.hover({ position: { x: size.width * (index + .5) / 3, y: size.height / 2 } });
    assert.equal(await fan.locator('.rf-cover.active').getAttribute('data-preview'), String(index));
    assert.equal(await stack.locator('.rf-name').textContent(), `Round ${index + 1}`);
  }
  await page.mouse.move(0, 0);
  assert.equal(await stack.locator('.rf-name').textContent(), 'Round 1');
  await stack.click();
  const browserPanel = page.locator('.rf-browse');
  await browserPanel.waitFor({ timeout: 2000 });
  assert.equal(new URL(page.url()).searchParams.has('uploader'), false);
  assert.equal(await browserPanel.getAttribute('role'), null);
  assert.equal(await browserPanel.locator('.rf-grid > .rf-card a.rf-cover').count(), 5);
  assert.equal(await browserPanel.locator('.rf-grid > .rf-card a.rf-name').count(), 5);
  assert.equal(await page.locator('.rf-body').isVisible(), false);
  assert.equal(await tiles.count(), 44);
  let releaseDetail;
  holdDetail = new Promise(resolve => { releaseDetail = resolve; });
  const firstRecording = browserPanel.locator('a.rf-name').first();
  await firstRecording.click();
  await browserPanel.getByRole('heading', { name: 'Round 1' }).waitFor({ timeout: 2000 });
  assert.equal(new URL(page.url()).searchParams.get('rec'), 'recording-0');
  assert.equal(await browserPanel.getByRole('status').textContent(), 'Loading recording');
  assert.equal(await tiles.count(), 44);
  await browserPanel.getByRole('button', { name: 'Back', exact: true }).click();
  await firstRecording.waitFor();
  assert.equal(await firstRecording.evaluate(link => link === document.activeElement), true);
  releaseDetail();
  holdDetail = null;
  await page.goForward();
  await browserPanel.getByRole('heading', { name: 'Round 1' }).waitFor();
  await browserPanel.getByRole('button', { name: 'Watch', exact: true }).waitFor();
  assert.equal(await browserPanel.getByRole('button', { name: 'Change mod', exact: true }).count(), 0);
  await page.goBack();
  await firstRecording.waitFor();
  await page.keyboard.press('Escape');
  await browserPanel.waitFor({ state: 'hidden' });
  assert.equal(await stack.evaluate(tile => tile === document.activeElement), true);

  // Scrolling near the bottom starts the next request without a click.
  const more = page.getByRole('button', { name: 'Show more' });
  const scrollFeed = () => page.locator('.rf-body').evaluate(node => { node.scrollTop = node.scrollHeight; });
  const scrollTop = () => page.locator('.rf-body').evaluate(node => node.scrollTop);
  let release;
  holdPage = new Promise(resolve => { release = resolve; });
  failPage = true;
  await scrollFeed();
  await page.locator('.rf-load-spinner').waitFor();
  const before = await scrollTop();
  assert.ok(before > 0);
  assert.equal(await more.count(), 0);
  const pending = page.getByRole('button', { name: 'Loading recordings' });
  assert.equal(await pending.isDisabled(), true);
  assert.equal(await stack.evaluate(tile => tile === document.activeElement), true);
  assert.equal(await tiles.count(), 44);
  assert.deepEqual(listingRequests.map(r => r.page), [1, 2]);

  // On failure the existing cards stay put. Further scroll or render events
  // must leave retries to the keyboard-accessible button.
  await pending.evaluate(button => button.focus({ preventScroll: true }));
  release();
  const retry = page.getByRole('button', { name: 'Try again' });
  await retry.waitFor();
  assert.equal(await retry.evaluate(button => button === document.activeElement), true);
  assert.ok(Math.abs(await scrollTop() - before) < 5);
  await page.locator('.rf-body').evaluate(node => { node.scrollTop = 0; });
  await scrollFeed();
  assert.deepEqual(listingRequests.map(r => r.page), [1, 2]);
  failPage = false;
  holdPage = null;
  await retry.press('Enter');
  await page.waitForFunction(() => window.feed.state.page === 2 && !window.feed.state.loading);
  assert.equal(await page.evaluate(() => document.activeElement.closest('[data-feed-key]')?.dataset.feedKey), 'recording-48');
  assert.equal(await tiles.count(), 91);
  assert.equal(await stack.locator('.rf-uploader-count').textContent(), '6 recordings');
  assert.equal(await page.locator('.rf-week [data-feed-key="recording-50"]').count(), 1);
  assert.ok(Math.abs(await scrollTop() - before) < 5);

  await scrollFeed();
  await page.waitForFunction(() => window.feed.state.page === 3 && !window.feed.state.loading);
  assert.equal(await tiles.count(), 105);
  assert.equal(await page.evaluate(() => document.activeElement.closest('[data-feed-key]')?.dataset.feedKey), 'recording-48');
  assert.equal(await more.count(), 0);
  assert.deepEqual(listingRequests, [1, 2, 2, 3].map(page => ({ page, pageSize: 48 })));

  // The individual view survives a reload and a fresh page in this context.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const olderLink = page.locator('[data-feed-key="recording-50"] a.rf-name');
  await olderLink.scrollIntoViewIfNeeded();
  const olderScroll = await scrollTop();
  await olderLink.click();
  await browserPanel.waitFor();
  assert.equal(await browserPanel.evaluate(el => el.getAnimations({ subtree: true }).length), 0);
  await page.goBack();
  await browserPanel.waitFor({ state: 'hidden' });
  assert.equal(await scrollTop(), olderScroll);
  assert.equal(await olderLink.evaluate(link => link === document.activeElement), true);
  await page.getByRole('button', { name: 'Individual' }).click();
  assert.equal(await tiles.count(), 110);
  assert.equal(await stack.count(), 0);
  await open();
  assert.equal(await tiles.count(), 48);
  assert.equal(await page.getByRole('button', { name: 'Individual' }).getAttribute('aria-pressed'), 'true');
  assert.equal((await context.cookies()).find(c => c.name === 'bfstats_replay_layout')?.value, 'individual');
  await page.getByRole('button', { name: 'By uploader' }).click();
  assert.equal(await tiles.count(), 44);
  await open();
  assert.equal(await tiles.count(), 44);

  // Small screens retain the full tile and all the layout controls.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.querySelector('.rf-panel').clientWidth < 390);
  assert.ok(await page.getByRole('button', { name: 'Individual' }).isVisible());
  assert.ok(await stack.isVisible());
  assert.equal(await page.locator('.rf-body').evaluate(node => node.scrollWidth <= node.clientWidth), true);
  // A dedicated round can name a level shared by several mods but carry no
  // join metadata. The dialog must require a choice before sending that file.
  signIn = true;
  await page.setViewportSize({ width: 1000, height: 720 });
  await open();
  await page.waitForFunction(() => window.feed.state.api.signedIn && window.feed.state.viewer?.names.length);
  const serverFile = (name, mod = null) => ({
    name, mimeType: 'application/x-ndjson',
    buffer: Buffer.from([
      { k: 'h', v: 5, plus: 'server-replay-recorder/3', start: '2026-12-26T02:53:42' },
      { k: 'e', t: 0, e: 'setLevel', level: 'fixture', mode: 'conquest' },
      ...(mod ? [{ k: 'e', t: 0, e: 'serverInfo', mod }] : []),
      { k: 's', t: 30, o: [] },
    ].map(row => JSON.stringify(row)).join('\n')),
  });
  const missing = serverFile('missing.ndjson');
  const known = serverFile('native.ndjson', 'infantry');
  const openShare = () => page.evaluate(() => window.feed.openShare());
  await openShare();
  const dialog = page.getByRole('dialog', { name: 'Share a recording' });
  const picker = dialog.getByLabel('Mod ID', { exact: true });
  const file = dialog.locator('input[type=file]');
  await file.setInputFiles(missing);
  await picker.waitFor({ timeout: 2000 });
  assert.equal(await picker.inputValue(), '');
  await dialog.getByRole('button', { name: 'Share', exact: true }).click();
  assert.match(await dialog.locator('[aria-live]').textContent(), /Choose the mod/i);
  assert.equal(submitted.length, 0);
  assert.equal(await picker.evaluate(input => input.ownerDocument.activeElement === input), true);
  await picker.fill('Infantry');
  await dialog.getByRole('button', { name: 'Share', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(submitted[0].mod, 'infantry');
  assert.equal(submitted[0].level, 'fixture');

  await openShare();
  await file.setInputFiles([missing, known]);
  await dialog.getByText('Its mod is not known. Share it on its own to choose it.').waitFor();
  await dialog.getByRole('button', { name: 'Share 1 recording' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(submitted.length, 2);
  assert.equal(submitted[1].mod, 'infantry');

  // The uploader can fix a mod even on an already-shared recording with
  // an explicit, but wrong, mod in its file. A metadata PATCH leaves its
  // title and recording URL intact and immediately updates the watch link.
  const editButton = browserPanel.getByRole('button', { name: 'Change mod', exact: true });
  await editButton.click({ timeout: 2000 });
  const modDialog = page.getByRole('dialog', { name: 'Change recording mod' });
  const modField = modDialog.getByLabel('Mod ID', { exact: true });
  const saveMod = modDialog.getByRole('button', { name: 'Save' });
  assert.equal(await modField.inputValue(), 'bf1942');
  assert.equal(await saveMod.isDisabled(), true);
  await modField.fill('Infantry 1.3');
  await modDialog.getByText('Use the mod ID, such as infantry.').waitFor();
  assert.equal(await saveMod.isDisabled(), true);
  assert.deepEqual(patches, []);
  await modField.fill('Infantry');
  await saveMod.click();
  await modDialog.getByText('The mod could not be saved. Try again.').waitFor();
  assert.equal(await modField.isEnabled(), true);
  await saveMod.click();
  await modDialog.waitFor({ state: 'hidden' });
  assert.deepEqual(patches, [{ mod: 'infantry' }, { mod: 'infantry' }]);
  const watchLink = browserPanel.locator('.rf-hero a.rf-cover');
  const watchUrl = new URL(await watchLink.getAttribute('href'), origin);
  assert.equal(watchUrl.searchParams.get('mod'), 'infantry');
  assert.equal(watchUrl.searchParams.get('replay'), '/stats/recordings/recording-0.ndjson');
  assert.equal(await watchLink.getAttribute('aria-label'), 'Watch Round 1');

  // The same authorized action is available from a card menu.
  await page.goto(origin + '/play/?tab=replay&uploader=Miki_03');
  await page.waitForFunction(() => window.feed.state.page === 1 && !window.feed.state.loading);
  await page.getByRole('button', { name: 'Manage Round 1', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Change mod' }).click();
  assert.equal(await modField.inputValue(), 'infantry');
  await modDialog.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(patches.length, 2);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true }));
} finally { await browser.close(); }
