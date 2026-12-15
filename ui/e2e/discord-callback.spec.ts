import { expect, test } from '@playwright/test';

// Discord authorization codes are one-time. After a successful exchange the
// callback must leave history without `?code=` so Back cannot re-POST the
// spent code (features/discord-callback-spent-code).

test.describe('Discord callback spends the code', () => {
  test('Back after sign-in does not POST the same code again', async ({ page }) => {
    let loginPosts = 0;
    await page.route('**/stats/auth/login', async route => {
      loginPosts += 1;
      await route.fulfill({
        json: {
          user: { id: 1, email: 'player@example.com', name: 'player' },
          accessToken: 'header.payload.signature',
          expiresAt: new Date(Date.now() + 3600e3).toISOString(),
        },
      });
    });

    await page.goto('/v4/servers/bf1942');
    await page.goto('/auth/discord/callback?code=once-only');
    await page.waitForURL(/\/v4\/dashboard/);
    expect(loginPosts).toBe(1);
    expect(page.url()).not.toContain('code=');

    await page.goBack();
    await expect(page).not.toHaveURL(/code=once-only/);
    expect(loginPosts).toBe(1);
  });
});
