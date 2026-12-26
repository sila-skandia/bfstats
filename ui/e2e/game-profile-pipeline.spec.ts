import { Buffer } from 'node:buffer';
import { expect, test } from '@playwright/test';
import { loginAsAdmin } from './helpers/auth';

// Exercises Program.cs registrations + real device-code and game-token middleware.
// All account writes and uploaded evidence are confined to verify.sh's disposable database.
test('signed-in aliases and private recording receipts use the real app pipeline', async ({ page }) => {
  test.setTimeout(90_000);
  await loginAsAdmin(page);
  const start = await page.request.post('/stats/game/link', { data: { device: 'PROFILE-PIPELINE-E2E' } });
  expect(start.status()).toBe(200);
  const link = await start.json();
  await page.goto(`/link?code=${encodeURIComponent(link.userCode)}`);
  await page.getByTestId('game-link-approve').click();
  await expect(page.getByTestId('game-link-done')).toBeVisible();
  const exchange = await page.request.post('/stats/game/link/token', { data: { deviceCode: link.deviceCode } });
  expect(exchange.status()).toBe(200);
  const session = await exchange.json();
  expect(session.scope.split(' ')).toEqual(expect.arrayContaining(['profile:read', 'profile:write', 'stats:upload']));
  const headers = { Authorization: `Bearer ${session.accessToken}` };
  const me = await page.request.get('/stats/game/me', { headers });
  expect(me.status()).toBe(200);
  expect((await me.json()).scope).toBe(session.scope);
  const rawName = ' Profile Pipeline Alias ';
  const added = await page.request.post('/stats/game/profile/aliases', { headers, data: { playerName: rawName } });
  expect(added.status()).toBe(200);
  expect((await added.json()).playerName).toBe(rawName);
  const aliases = await page.request.get('/stats/game/profile/aliases?pageSize=100', { headers });
  expect(aliases.status()).toBe(200);
  expect((await aliases.json()).items.some((a: { playerName: string }) => a.playerName === rawName)).toBeTruthy();
  const stats = await page.request.get(`/stats/game/profile/stats?playerName=${encodeURIComponent(rawName)}`, { headers });
  expect(stats.status()).toBe(200);
  const profile = await stats.json();
  expect(profile.playerName).toBe(rawName);
  expect(profile.summary.hasStatistics).toBe(false);
  expect(profile.summary.kd).toBeNull();
  expect(profile.recentRounds.items).toEqual([]);
  expect((await page.request.get('/stats/game/profile/aliases')).status()).toBe(401);

  const recording = [
    { k: 'h', v: 6, engine: 'unreal', game: 'bf1942', start: '2026-12-23T22:17:34' },
    { k: 'e', t: 0, e: 'serverName', name: 'Private fixture' },
    { k: 'e', t: 0, e: 'setLevel', level: 'bf1942/levels/wake/', mode: 'conquest.con' },
    { k: 'roster', t: 0, p: [[1, 1, 0, rawName, 1], [2, 2, 0, 'Fixture opponent', 0]] },
    { k: 'e', t: 1, e: 'score', kind: 3, pid: 1, victim: 2, weaponName: 'No4' },
    { k: 'end', t: 6 },
  ].map(row => JSON.stringify(row)).join('\n');
  const upload = () => page.request.post('/stats/game/recording-stats', { headers, multipart: {
    recording: { name: 'fixture.ndjson', mimeType: 'application/x-ndjson', buffer: Buffer.from(recording) },
  } });
  const accepted = await upload();
  expect(accepted.status(), await accepted.text()).toBe(200);
  const receipt = await accepted.json();
  expect(receipt.trust).toBe('client-unverified');
  expect(receipt.weaponKills).toEqual([{ playerName: rawName, weapon: 'No4', kills: 1 }]);
  expect(receipt.slug).toBeUndefined();
  const readback = await page.request.get(`/stats/game/recording-stats/${receipt.id}`, { headers });
  expect(readback.status()).toBe(200);
  expect((await readback.json()).id).toBe(receipt.id);
  expect(readback.headers()['cache-control']).toContain('no-store');
  const retry = await upload();
  expect(retry.status()).toBe(200);
  expect(await retry.json()).toMatchObject({ id: receipt.id, duplicate: true });
  expect((await page.request.get(`/stats/game/recording-stats/${receipt.id}`)).status()).toBe(401);
  const signedOut = await page.request.post('/stats/game/sign-out', { headers });
  expect(signedOut.status()).toBe(204);
  expect((await page.request.get('/stats/game/profile/aliases', { headers })).status()).toBe(401);
});
