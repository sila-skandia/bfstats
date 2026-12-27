import { expect, test } from '@playwright/test';
import { loginAsAdmin } from './helpers/auth';

// New privileges and public derived data must be visible before approval.
test('game consent discloses public derived stats before approval', async ({ page }) => {
  test.setTimeout(90_000);
  await loginAsAdmin(page);
  const started = await page.request.post('/stats/game/link', { data: { device: 'PROFILE-CONSENT-E2E' } });
  expect(started.ok()).toBeTruthy();
  const link = await started.json();
  await page.goto(`/link?code=${encodeURIComponent(link.userCode)}`);
  await expect(page.getByTestId('game-link-approve')).toBeVisible();
  await expect(page.getByText('read your linked player names', { exact: true })).toBeVisible();
  await expect(page.getByText('link player names you create in the game to your account', { exact: true })).toBeVisible();
  await expect(page.getByText('Derived player and round statistics are public.', { exact: false })).toBeVisible();
  await expect(page.getByText('Recording files and uploader identity are not exposed.', { exact: false })).toBeVisible();
  await expect(page.getByText('automatically send multiplayer recordings for stats extraction', { exact: true })).toBeVisible();
  await expect(page.getByText('automatically send multiplayer recordings for private stats extraction', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Stats uploads do not publish your recording. The server keeps extracted gameplay data, not the recording file.', { exact: true })).toBeVisible();
  await page.getByTestId('game-link-approve').click();
  await expect(page.getByTestId('game-link-done')).toBeVisible();
  const exchanged = await page.request.post('/stats/game/link/token', { data: { deviceCode: link.deviceCode } });
  expect(exchanged.status()).toBe(200);
  const session = await exchanged.json();
  expect(session.scope.split(' ')).toContain('stats:upload');
  const headers = { Authorization: `Bearer ${session.accessToken}` };
  const me = await page.request.get('/stats/game/me', { headers });
  expect(me.status()).toBe(200);
  expect((await me.json()).scope).toBe(session.scope);
  expect((await page.request.post('/stats/game/sign-out', { headers })).status()).toBe(204);
  expect((await page.request.get('/stats/game/me', { headers })).status()).toBe(401);
});
