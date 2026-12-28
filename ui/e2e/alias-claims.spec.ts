import { Buffer } from 'node:buffer';
import { expect, test } from '@playwright/test';

const createdAt = '2026-12-27T10:00:00Z';
const owned = { id: 1, playerName: 'ClaimTestOwned', createdAt };
const available = { id: 2, playerName: 'ClaimTestAvailable', createdAt };
const untracked = { id: 3, playerName: ' ClaimTestUntracked ', createdAt };
const blocked = { playerName: 'ClaimTestBlocked', reason: 'Alias already claimed' };

test.beforeEach(async ({ page }) => {
  const claims = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, role: 'User' })).toString('base64url');
  await page.addInitScript(token => {
    localStorage.setItem('authToken', token);
    localStorage.setItem('userProfile', JSON.stringify({ id: 1, name: 'AliasTester' }));
  }, `header.${claims}.signature`);
  await page.route('**/stats/auth/dashboard', route => route.fulfill({
    json: { onlineBuddies: [], favoriteServers: [], offlineBuddies: [] },
  }));
  await page.route('**/stats/admin/tournaments', route => route.fulfill({ json: [] }));
});

test('alias search shows which selected name was blocked and keeps the successful links', async ({ page }) => {
  const linked = [owned];
  await page.route('**/stats/auth/player-names', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: linked });

    const { playerName } = route.request().postDataJSON();
    if (playerName === owned.playerName) return route.fulfill({ status: 200, json: owned });
    if (playerName === blocked.playerName) return route.fulfill({ status: 409, json: { message: blocked.reason } });
    expect(playerName).toBe(available.playerName);
    linked.push(available);
    return route.fulfill({ status: 201, json: available });
  });
  await page.route('**/stats/Players/search?*', route => route.fulfill({
    json: {
      items: [owned, available, blocked].map(({ playerName }) => ({ playerName, lastSeen: createdAt, isActive: false })),
      totalItems: 3,
    },
  }));

  await page.goto('/v4/dashboard?tab=aliases');
  await page.getByRole('button', { name: '+ Add', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search players' }).fill('ClaimTest');
  const results = page.locator('.mm-add-list');
  await results.getByText(blocked.playerName, { exact: true }).click();
  await results.getByText(owned.playerName, { exact: true }).click();
  await results.getByText(available.playerName, { exact: true }).click();
  await page.getByRole('button', { name: 'Add (3)', exact: true }).click();

  const result = page.getByRole('status').filter({ hasText: 'aliases linked' });
  await expect(result).toContainText('2 of 3 aliases linked');
  await expect(result.getByRole('listitem')).toContainText(blocked.playerName);
  await expect(result.getByRole('listitem')).toContainText(blocked.reason);
  await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: owned.playerName, exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: available.playerName, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: blocked.playerName, exact: true })).toHaveCount(0);
});

test('alias import reports skipped claims separately from linked names without tracked profiles', async ({ page }) => {
  let linked = [owned];
  await page.route('**/stats/auth/player-names', route => route.fulfill({ json: linked }));
  await page.route('**/stats/auth/player-names/bulk', route => {
    expect(route.request().postDataJSON()).toEqual({
      playerNames: [owned.playerName, blocked.playerName, untracked.playerName],
      replaceExisting: false,
    });
    linked = [owned, untracked];
    return route.fulfill({
      json: {
        added: linked,
        warnings: [blocked, { playerName: untracked.playerName, reason: 'No matching player found — added anyway' }],
      },
    });
  });

  await page.goto('/v4/dashboard?tab=aliases');
  await page.getByRole('button', { name: '+ Add', exact: true }).click();
  await page.getByRole('button', { name: 'Bulk import', exact: true }).click();
  await page.getByRole('textbox', { name: 'Names to import' }).fill([
    owned.playerName,
    blocked.playerName,
    `  game.addPlayerToBuddyListByName "${untracked.playerName}"  `,
  ].join('\n'));
  await page.getByRole('button', { name: 'Add 3', exact: true }).click();

  const result = page.getByRole('status').filter({ hasText: 'aliases linked' });
  await expect(result).toContainText('2 aliases linked · 1 skipped');
  await expect(result.getByRole('listitem').filter({ hasText: blocked.playerName })).toContainText(blocked.reason);
  await expect(result.getByRole('listitem').filter({ hasText: untracked.playerName })).toContainText('No matching player found — added anyway');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('button', { name: owned.playerName, exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: untracked.playerName, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: blocked.playerName, exact: true })).toHaveCount(0);
});
