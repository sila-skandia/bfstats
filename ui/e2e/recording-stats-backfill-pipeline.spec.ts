import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { gzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { loginAsAdmin } from './helpers/auth';

const endpoint = '/stats/admin/jobs/recording-stats-backfill';

// No endpoint interception: public upload, admin worker, private receipts and UI all
// run through Program.cs against the verification runner's disposable databases.
test('admin backfill imports stored recordings, skips repeats and replaces only on request', async ({ page }) => {
  test.setTimeout(180_000);
  await loginAsAdmin(page);
  const websiteToken = await page.evaluate(() => localStorage.getItem('authToken'));
  const adminHeaders = { Authorization: `Bearer ${websiteToken}` };
  expect((await page.request.get(endpoint)).status()).toBe(401);
  const alias = await page.request.post('/stats/auth/player-names', {
    headers: adminHeaders, data: { playerName: 'Admin' },
  });
  expect([200, 201]).toContain(alias.status());

  const supplied = (process.env.BFSTATS_BACKFILL_SAMPLES ?? '').split('|').filter(Boolean);
  const fixture = Buffer.from([
    { k: 'h', v: 6, plus: 'client', engine: 'unreal', game: 'bf1942', start: '2026-12-24T00:41:43' },
    { k: 'e', t: 0, e: 'serverName', name: 'Backfill pipeline fixture' },
    { k: 'e', t: 0, e: 'setLevel', level: 'bf1942/levels/bocage/', mode: 'conquest.con' },
    { k: 'roster', t: 0, p: [[1, 1, 0, 'Admin', 1], [2, 2, 0, 'Backfill opponent', 0]] },
    { k: 'e', t: 1, e: 'score', kind: 3, pid: 1, victim: 2, weaponName: 'No4' },
    { k: 'end', t: 60 },
  ].map(row => JSON.stringify(row)).join('\n'));
  const sources = supplied.length ? supplied.map(path => ({ name: basename(path), raw: readFileSync(path) }))
    : [{ name: 'backfill-fixture.ndjson', raw: fixture }];
  const stored: { slug: string; hash: string }[] = [];
  for (const source of sources) {
    const upload = await page.request.post('/stats/recordings', {
      headers: adminHeaders,
      multipart: {
        meta: JSON.stringify({ title: `Backfill ${source.name}`, authorName: 'Admin', visibility: 'public' }),
        recording: { name: `${source.name}.gz`, mimeType: 'application/gzip', buffer: gzipSync(source.raw) },
      },
      timeout: 60_000,
    });
    expect(upload.status(), await upload.text()).toBe(201);
    stored.push({ slug: (await upload.json()).slug, hash: createHash('sha256').update(source.raw).digest('hex') });
  }

  const linkResponse = await page.request.post('/stats/game/link', { data: { device: 'BACKFILL-PIPELINE-E2E' } });
  expect(linkResponse.status()).toBe(200);
  const link = await linkResponse.json();
  await page.goto(`/link?code=${encodeURIComponent(link.userCode)}`);
  await page.getByTestId('game-link-approve').click();
  await expect(page.getByTestId('game-link-done')).toBeVisible();
  const exchange = await page.request.post('/stats/game/link/token', { data: { deviceCode: link.deviceCode } });
  expect(exchange.status()).toBe(200);
  const gameHeaders = { Authorization: `Bearer ${(await exchange.json()).accessToken}` };
  expect([401, 403]).toContain((await page.request.post(endpoint, { headers: gameHeaders })).status());
  const unrelatedUpload = await page.request.post('/stats/game/recording-stats', {
    headers: gameHeaders,
    multipart: { recording: {
      name: 'unrelated-private.ndjson', mimeType: 'application/x-ndjson',
      buffer: Buffer.from(fixture.toString().replace('Backfill pipeline fixture', 'Private unrelated backfill fixture')),
    } },
  });
  expect(unrelatedUpload.status()).toBe(200);
  const unrelated = await unrelatedUpload.json();

  await page.goto('/v4/admin/data?tab=cron');
  await page.getByRole('button', { name: 'Cron', exact: true }).click();
  const row = page.locator('.mm-admin-cron__item').filter({
    has: page.locator('.mm-admin-cron__name', { hasText: /^Recording stats backfill$/ }),
  });
  await expect(row).toBeVisible();
  const start = async () => {
    const [response] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === endpoint && response.request().method() === 'POST'),
      row.getByRole('button', { name: 'Start', exact: true }).click(),
    ]);
    expect(response.status()).toBe(202);
    const accepted = await response.json();
    expect(accepted.runId).toBeTruthy();
    return accepted.runId as string;
  };
  const finish = async (runId: string) => {
    await expect.poll(async () => {
      const response = await page.request.get(endpoint, { headers: adminHeaders });
      expect(response.status()).toBe(200);
      expect(response.headers()['cache-control']).toContain('no-store');
      const status = await response.json();
      return { runId: status.runId, state: status.state };
    }, { timeout: 90_000, intervals: [250, 500, 1000] }).toEqual({ runId, state: 'completed' });
    return (await page.request.get(endpoint, { headers: adminHeaders })).json();
  };
  const firstRun = await start();
  const first = await finish(firstRun);
  expect(first.imported).toBe(sources.length);
  expect(first.alreadyPresent).toBe(0);
  expect(first.replace).toBe(false);
  await expect(row.getByRole('status')).toContainText('Completed');

  const receipts = async () => {
    const response = await page.request.get('/stats/game/recording-stats', { headers: gameHeaders });
    expect(response.status()).toBe(200);
    return response.json();
  };
  const initial = await receipts();
  const sourceHashes = new Set(stored.map(source => source.hash));
  const initialIds = initial.filter((receipt: { contentHash: string }) => sourceHashes.has(receipt.contentHash))
    .map((receipt: { id: string }) => receipt.id).sort();
  const allIds = initial.map((receipt: { id: string }) => receipt.id).sort();
  expect(allIds).toContain(unrelated.id);
  expect(initialIds).toHaveLength(sources.length);
  for (const receipt of initial) {
    const observations = await page.request.get(`/stats/game/recording-stats/${receipt.id}/observations`, { headers: gameHeaders });
    expect(observations.status()).toBe(200);
    expect((await observations.json()).length).toBeGreaterThan(0);
  }

  await expect(row.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
  const secondRun = await start();
  expect(secondRun).not.toBe(firstRun);
  const second = await finish(secondRun);
  expect(second.imported).toBe(0);
  expect(second.alreadyPresent).toBe(sources.length);
  expect((await receipts()).map((receipt: { id: string }) => receipt.id).sort()).toEqual(allIds);

  await expect(row.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
  await row.getByRole('checkbox', { name: 'Replace existing', exact: true }).check();
  page.once('dialog', dialog => dialog.accept());
  const replacementRun = await start();
  expect(replacementRun).not.toBe(secondRun);
  const replaced = await finish(replacementRun);
  expect(replaced.replace).toBe(true);
  expect(replaced.replaced).toBe(sources.length);
  expect((await receipts()).map((receipt: { id: string }) => receipt.id).sort()).toEqual(allIds);
  const unrelatedAfter = await page.request.get(`/stats/game/recording-stats/${unrelated.id}`, { headers: gameHeaders });
  expect(unrelatedAfter.status()).toBe(200);
  expect(await unrelatedAfter.json()).toMatchObject({ contentHash: unrelated.contentHash, observationCounts: unrelated.observationCounts });
  const unrelatedEvents = await page.request.get(`/stats/game/recording-stats/${unrelated.id}/observations`, { headers: gameHeaders });
  expect((await unrelatedEvents.json()).length).toBeGreaterThan(0);
  for (const source of stored) {
    const recording = await page.request.get(`/stats/recordings/${source.slug}.ndjson`);
    expect(recording.status()).toBe(200);
    expect(createHash('sha256').update(await recording.body()).digest('hex')).toBe(source.hash);
  }
  await expect(row.getByRole('status')).toContainText('Completed');
  await page.screenshot({ path: test.info().outputPath('admin-recording-stats-backfill.png'), fullPage: true });
  expect((await page.request.post('/stats/game/sign-out', { headers: gameHeaders })).status()).toBe(204);
});
