import { expect, test } from '@playwright/test';
import { loginAsAdmin } from './helpers/auth';

// New privileges must be visible before a player approves a fresh game token.
test('game consent explains alias sync and private stats collection', async ({ page }) => {
  test.setTimeout(90_000);
  await loginAsAdmin(page);
  const started = await page.request.post('/stats/game/link', { data: { device: 'PROFILE-CONSENT-E2E' } });
  expect(started.ok()).toBeTruthy();
  const link = await started.json();
  await page.goto(`/link?code=${encodeURIComponent(link.userCode)}`);
  await expect(page.getByTestId('game-link-approve')).toBeVisible();
  await expect(page.getByText('read your linked player names', { exact: true })).toBeVisible();
  await expect(page.getByText('link player names you create in the game to your account', { exact: true })).toBeVisible();
  await expect(page.getByText('automatically send multiplayer recordings for private stats extraction', { exact: true })).toBeVisible();
  await expect(page.getByText('Stats uploads do not publish your recording.', { exact: false })).toBeVisible();
  await page.getByTestId('game-link-deny').click();
  await expect(page.getByTestId('game-link-done')).toBeVisible();
});
