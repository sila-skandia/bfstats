import { test, expect } from '@playwright/test';

test('a dismissed notice returns on reload when the admin makes it mandatory', async ({ page }) => {
  const siteNotice = {
    id: 'maintenance-update',
    content: 'Maintenance window updated',
    type: 'info',
    dismissible: true,
    createdAt: new Date().toISOString(),
  };
  await page.route('**/stats/app/initialdata*', route => route.fulfill({
    json: {
      badgeDefinitions: [],
      categories: [],
      tiers: [],
      generatedAt: new Date().toISOString(),
      siteNotice,
    },
  }));

  await page.goto('/servers/bf1942');
  const banner = page.locator('.mm-site-notice');
  const dismiss = banner.getByRole('button', { name: 'Dismiss notice' });
  await dismiss.click();
  await expect(banner).toBeHidden();

  // Editing a notice keeps its ID, so the original dismissal is still in storage.
  siteNotice.dismissible = false;
  await page.reload();
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(siteNotice.content);
  await expect(dismiss).toHaveCount(0);
});

test('startup data cannot be reused after an admin changes the notice', async ({ page }) => {
  const startup = page.waitForResponse(response => new URL(response.url()).pathname === '/stats/app/initialdata');
  await page.goto('/servers/bf1942');
  const response = await startup;
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toContain('no-store');
});
