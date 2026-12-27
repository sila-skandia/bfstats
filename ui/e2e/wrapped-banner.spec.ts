import { test, expect, type Page } from '@playwright/test';

/**
 * The Wrapped advert (features/wrapped-advert). The banners are seasonal, so every test pins
 * the browser clock: these must pass in July as they do in December.
 */
const IN_SEASON = new Date('2026-12-10T12:00:00Z');
const OUT_OF_SEASON = new Date('2026-12-26T00:00:00Z');
const PLAYER = 'Xanadu';
const SERVER = 'E2E Test Server';

const banner = (page: Page) => page.getByTestId('wrapped-banner');

test.describe('Wrapped advert', () => {
  test('landing page: the name box takes a visitor to their Wrapped', async ({ page }) => {
    await page.clock.setFixedTime(IN_SEASON);
    await page.goto('/v4/servers/bf1942');

    await expect(banner(page)).toBeVisible();
    await expect(page.getByTestId('wrapped-banner-title')).toContainText('2026');

    // Typed in the wrong case: the suggestion's stored spelling is what the URL must carry.
    await page.getByTestId('wrapped-banner-input').fill(PLAYER.toLowerCase());
    await expect(page.getByTestId('wrapped-banner-hits')).toContainText(PLAYER);
    await page.getByTestId('wrapped-banner-input').press('Enter');

    await expect(page).toHaveURL(new RegExp(`/v4/players/${PLAYER}/wrapped/2026$`));
  });

  test('player page: the banner names the player and links to their Wrapped', async ({ page }) => {
    await page.clock.setFixedTime(IN_SEASON);
    await page.goto(`/v4/players/${PLAYER}`);

    await expect(page.getByTestId('wrapped-banner-title')).toContainText(PLAYER);
    await expect(page.getByTestId('wrapped-banner-player-link')).toHaveAttribute(
      'href',
      `/v4/players/${PLAYER}/wrapped/2026`,
    );
  });

  test('server page: the banner shows, and hiding it sticks across pages', async ({ page }) => {
    await page.clock.setFixedTime(IN_SEASON);
    await page.goto(`/v4/servers/detail/${encodeURIComponent(SERVER)}`);

    await expect(banner(page)).toBeVisible();
    await page.getByTestId('wrapped-banner-dismiss').click();
    await expect(banner(page)).toHaveCount(0);

    await page.goto('/v4/servers/bf1942');
    await expect(page.getByTestId('landing-last-updated')).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
  });

  test('after Christmas the banners are gone across the site', async ({ page }) => {
    await page.clock.setFixedTime(OUT_OF_SEASON);
    await page.goto('/v4/servers/bf1942');

    await expect(page.getByTestId('landing-last-updated')).toBeVisible();
    await expect(banner(page)).toHaveCount(0);

    await page.goto(`/v4/players/${PLAYER}`);
    await expect(page.getByRole('heading', { level: 1, name: PLAYER })).toBeVisible();
    await expect(page.locator('.mm-stat__value.mm-num--kill')).toBeVisible();
    await expect(banner(page)).toHaveCount(0);

    await page.goto(`/v4/servers/detail/${encodeURIComponent(SERVER)}`);
    await expect(page.getByRole('heading', { level: 1, name: SERVER })).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
  });
});
