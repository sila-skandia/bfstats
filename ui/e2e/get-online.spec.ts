import { expect, test } from '@playwright/test';

for (const width of [1280, 390, 320]) {
  test(`installation guides stay clickable above the server list at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/servers/bf1942');
    const toggle = page.getByRole('button', { name: width > 720 ? 'Get Online' : 'Install', exact: true });
    await toggle.click();
    const menu = page.locator('.mm-install__menu');
    await expect(menu).toBeInViewport({ ratio: 1 });
    const guides = menu.getByRole('menuitem');
    await expect(guides).toHaveCount(3);
    // Visibility alone also passes for links covered by a table header.
    for (const guide of await guides.all()) await guide.click({ trial: true });
    await toggle.click();
    await expect(menu).toBeHidden();
  });
}
