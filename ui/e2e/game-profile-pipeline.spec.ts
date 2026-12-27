import { Buffer } from 'node:buffer';
import { request as httpRequest } from 'node:http';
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
  const added = await page.request.post('/stats/auth/player-names', { headers, data: { playerName: rawName } });
  expect([200, 201]).toContain(added.status());
  expect((await added.json()).playerName).toBe(rawName);
  const aliases = await page.request.get('/stats/auth/player-names', { headers });
  expect(aliases.status()).toBe(200);
  expect(aliases.headers()['cache-control']).toContain('no-store');
  expect((await aliases.json()).some((a: { playerName: string }) => a.playerName === rawName)).toBeTruthy();
  const websiteToken = await page.evaluate(() => localStorage.getItem('authToken'));
  expect(websiteToken).toBeTruthy();
  const websiteAliases = await page.request.get('/stats/auth/player-names', {
    headers: { Authorization: `Bearer ${websiteToken}` },
  });
  expect(websiteAliases.status()).toBe(200);
  expect((await websiteAliases.json()).some((a: { playerName: string }) => a.playerName === rawName)).toBeTruthy();
  // Exercise pre-model-binding limits through the real HTTP stack, without Content-Length.
  const oversizedStatus = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(new URL('/stats/auth/player-names', page.url()), {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
    req.setTimeout(10_000, () => req.destroy(new Error('chunked alias request timed out')));
    req.on('error', reject);
    req.write(' '.repeat(8193));
    req.end(JSON.stringify({ playerName: 'Oversized Pipeline Alias' }));
  });
  expect(oversizedStatus).toBe(413);
  const afterOversized = await page.request.get('/stats/auth/player-names', { headers });
  expect((await afterOversized.json()).some((a: { playerName: string }) => a.playerName === 'Oversized Pipeline Alias')).toBeFalsy();
  // The same public statistics contract serves both the website and native UI.
  // No game credential is supplied for either read.
  const stats = await page.request.get(`/stats/players/${encodeURIComponent(rawName)}`);
  expect(stats.status()).toBe(200);
  const profile = await stats.json();
  expect(profile.totalPlayTimeMinutes).toBe(0);
  expect(profile.totalKills).toBe(0);
  expect(profile.totalDeaths).toBe(0);
  expect(profile.totalSessions).toBe(0);
  expect(profile.recentSessions).toEqual([]);
  const rounds = await page.request.get('/stats/rounds', { params: { playerNames: rawName, page: 1, pageSize: 6 } });
  expect(rounds.status()).toBe(200);
  expect((await rounds.json()).items).toEqual([]);
  expect((await page.request.get('/stats/auth/player-names')).status()).toBe(401);
  expect((await page.request.get('/stats/game/profile/stats', { headers })).status()).toBe(404);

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
  const observations = await page.request.get(`/stats/game/recording-stats/${receipt.id}/observations`, { headers });
  expect(observations.status()).toBe(200);
  expect(await observations.json()).toEqual([
    expect.objectContaining({ kind: 'kill', playerName: rawName, victimName: 'Fixture opponent', weapon: 'No4' }),
  ]);
  const retry = await upload();
  expect(retry.status()).toBe(200);
  expect(await retry.json()).toMatchObject({ id: receipt.id, duplicate: true });
  expect((await page.request.get(`/stats/game/recording-stats/${receipt.id}`)).status()).toBe(401);
  // New recording-derived reads are anonymous, not another authenticated profile feed.
  // This upload has no canonical round match, so it must not inflate public totals.
  const derivedUrl = `/stats/recording-stats/players/${encodeURIComponent(rawName)}`;
  const derived = await page.request.get(derivedUrl);
  expect(derived.status()).toBe(200);
  expect(derived.headers()['cache-control']).toContain('no-store');
  const summary = await derived.json();
  expect(summary).toMatchObject({
    playerName: rawName, roundCount: 0, provenance: 'client-unverified',
    aggregationMethod: 'single-recording-per-player-round', partialCoverage: true,
    metrics: { kills: 0, deaths: 0, captures: 0, finalCounts: { fired: null, hit: null } },
  });
  expect(summary.coverage.excludedUnmatchedOrQuarantined).toBeGreaterThanOrEqual(1);
  expect(JSON.stringify(summary)).not.toMatch(/"(?:userId|accountId|importId|receiptId|contentHash|evidenceJson)"/i);
  const absentRound = await page.request.get(`/stats/recording-stats/rounds/not-a-canonical-round/players/${encodeURIComponent(rawName)}`);
  expect(absentRound.status()).toBe(404);
  const signedOut = await page.request.post('/stats/game/sign-out', { headers });
  expect(signedOut.status()).toBe(204);
  expect((await page.request.get('/stats/auth/player-names', { headers })).status()).toBe(401);
  expect((await page.request.get(derivedUrl)).status()).toBe(200);
});
