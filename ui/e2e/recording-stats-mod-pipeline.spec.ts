import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginAsAdmin } from './helpers/auth';

// Real Program.cs + device consent + anonymous HTTP reads, never route interception.
// Requires three canonical rounds in a disposable DB (ignored run_browser.py seeds
// ONLY its new OUT/playertracker.db). Never point this test at a shared database.
test.skip(process.env.BFSTATS_MOD_CANONICAL_FIXTURE !== '1',
  'Opt-in proof requires BFSTATS_MOD_CANONICAL_FIXTURE=1 after the owned runner seeds its guarded disposable canonical rounds; standard verify/CI does not provide this fixture.');

test('recorded serverInfo mod separates identical No4 weapons without splitting total metrics', async ({ page, playwright }, testInfo) => {
  test.setTimeout(120_000);
  const fixtures = [
    { roundId: 'mod-e2e-vanilla', mod: 'bf1942', hour: '00', kills: 1 },
    { roundId: 'mod-e2e-dc', mod: 'dc', hour: '01', kills: 2 },
    { roundId: 'mod-e2e-unknown', mod: null, hour: '02', kills: 3 },
  ];
  await loginAsAdmin(page);
  const started = await page.request.post('/stats/game/link', { data: { device: 'RECORDING-MOD-PIPELINE-E2E' } });
  expect(started.status(), await started.text()).toBe(200);
  const link = await started.json();
  await page.goto(`/link?code=${encodeURIComponent(link.userCode)}`);
  await expect(page.getByTestId('game-link-approve')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('real-device-consent.png'), fullPage: true });
  await page.getByTestId('game-link-approve').click();
  await expect(page.getByTestId('game-link-done')).toBeVisible();
  const exchanged = await page.request.post('/stats/game/link/token', { data: { deviceCode: link.deviceCode } });
  expect(exchanged.status()).toBe(200);
  const session = await exchanged.json();
  expect(session.scope.split(' ')).toEqual(expect.arrayContaining(['profile:read', 'profile:write', 'stats:upload']));
  const headers = { Authorization: `Bearer ${session.accessToken}` };
  expect((await page.request.get('/stats/game/recording-stats')).status()).toBe(401);
  const anonymous = await playwright.request.newContext({ baseURL: new URL(page.url()).origin });
  const evidence: Record<string, unknown> = { auth: 'real seeded website login; device UI approval; exchanged stats:upload grant', fixtures: [] };
  const results = evidence.fixtures as unknown[];
  try {
    for (const [index, fixture] of fixtures.entries()) {
      const start = `2026-12-24T${fixture.hour}:00:00`;
      const rows = [
        { k: 'h', v: 6, plus: 'client', engine: 'unreal', game: 'bf1942', start, startUtc: `${start}Z` },
        { k: 'e', t: 0, e: 'serverName', name: 'E2E Test Server' },
        ...(fixture.mod === null ? [] : [
          // The recorder may publish a campaign fallback before learning the real mod.
          ...(fixture.mod === 'bf1942' ? [{ k: 'e', e: 'serverInfo', mod: 'infantry', modSource: 'campaignEntry' }] : []),
          { k: 'e', t: 0, e: 'serverInfo', mod: fixture.mod, modSource: 'serverSetup' },
          // A later fallback must not overwrite or conflict with authoritative metadata.
          ...(fixture.mod === 'dc' ? [{ k: 'e', e: 'serverInfo', mod: 'bf1942', modSource: 'campaignEntry' }] : []),
        ]),
        { k: 'e', t: 0, e: 'setLevel', level: 'bf1942/levels/bocage/', mode: 'conquest.con' },
        { k: 'roster', t: 0, p: [[1, 1, 0, 'Admin', 1], [2, 2, 0, 'Alpha Player', 0], [3, 2, 0, 'Bravo Player', 0]] },
        ...Array.from({ length: fixture.kills }, (_, kill) => ({
          k: 'e', t: kill + 1, e: 'score', kind: 3, pid: 1, victim: kill % 2 === 0 ? 2 : 3, weaponName: 'No4',
        })),
        { k: 'end', t: 10 },
      ];
      const buffer = Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      // Generic filenames, no multipart metadata, and identical bf1942 level/game:
      // only serverInfo.mod can distinguish DC from vanilla and unknown.
      const name = `evidence-${index}.ndjson`;
      await testInfo.attach(name, { body: buffer, contentType: 'application/x-ndjson' });
      const upload = () => page.request.post('/stats/game/recording-stats', {
        headers, multipart: { recording: { name, mimeType: 'application/x-ndjson', buffer } },
      });
      const response = await upload();
      expect(response.status(), await response.text()).toBe(200);
      const receipt = await response.json();
      expect(receipt).toMatchObject({
        duplicate: false, trust: 'client-unverified', retentionVersion: 2,
        roundMatch: { status: 'matched-inferred', roundId: fixture.roundId, serverGuid: 'e2e-server-1', matchedPlayers: 3 },
        weaponKills: [{ playerName: 'Admin', weapon: 'No4', kills: fixture.kills }],
      });
      expect(receipt.contentHash).toBe(createHash('sha256').update(buffer).digest('hex'));
      expect.soft(receipt, `new receipt.mod must preserve ${fixture.mod ?? 'unknown/null'}`).toHaveProperty('mod', fixture.mod);
      const readback = await page.request.get(`/stats/game/recording-stats/${receipt.id}`, { headers });
      expect(readback.status()).toBe(200);
      expect.soft(await readback.json(), 'persisted receipt mod').toHaveProperty('mod', fixture.mod);
      const repeat = await upload();
      expect(repeat.status()).toBe(200);
      const repeated = await repeat.json();
      expect(repeated).toMatchObject({ id: receipt.id, duplicate: true, contentHash: receipt.contentHash, roundMatch: receipt.roundMatch });
      expect.soft(repeated, 'deduplicated receipt mod').toHaveProperty('mod', fixture.mod);
      const publicResponse = await anonymous.get(`/stats/recording-stats/rounds/${fixture.roundId}/players/Admin`);
      expect(publicResponse.status(), await publicResponse.text()).toBe(200);
      expect(publicResponse.headers()['cache-control']).toContain('no-store');
      const round = await publicResponse.json();
      expect(round).toMatchObject({ roundId: fixture.roundId, playerName: 'Admin', metrics: { kills: fixture.kills }, provenance: 'client-unverified' });
      expect(round.weapons).toHaveLength(1);
      expect.soft(round, 'public selected round mod').toHaveProperty('mod', fixture.mod);
      expect.soft(round.weapons[0], 'round weapon mod key').toMatchObject({ mod: fixture.mod, weapon: 'No4', metrics: { kills: fixture.kills } });
      results.push({ expected: fixture, receipt, repeat: repeated, publicRound: round });
    }
    const getSummary = async () => {
      const response = await anonymous.get('/stats/recording-stats/players/Admin');
      expect(response.status(), await response.text()).toBe(200);
      expect(response.headers()['cache-control']).toContain('no-store');
      return response.json();
    };
    const summary = await getSummary();
    evidence.publicPlayer = summary;
    expect(summary).toMatchObject({ playerName: 'Admin', roundCount: 3, metrics: { kills: 6 }, coverage: { selectedRounds: 3 }, partialCoverage: true });
    const keys = summary.weapons.map((row: { mod?: string | null; weapon: string; metrics: { kills: number } }) => ({
      mod: row.mod, weapon: row.weapon, kills: row.metrics.kills,
    }));
    expect.soft(keys, 'No4 must have three (mod, weapon) keys, not one merged six-kill bucket').toEqual(expect.arrayContaining([
      { mod: 'bf1942', weapon: 'No4', kills: 1 }, { mod: 'dc', weapon: 'No4', kills: 2 }, { mod: null, weapon: 'No4', kills: 3 },
    ]));
    expect.soft(keys).toHaveLength(3);
    expect((await page.request.post('/stats/game/sign-out', { headers })).status()).toBe(204);
    expect((await page.request.get('/stats/game/recording-stats', { headers })).status()).toBe(401);
    expect(await getSummary()).toEqual(summary);
  } finally {
    await testInfo.attach('mod-pipeline-evidence.json', { body: Buffer.from(JSON.stringify(evidence, null, 2)), contentType: 'application/json' });
    await anonymous.dispose();
  }
});
