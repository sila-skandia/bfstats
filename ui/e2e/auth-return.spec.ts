import { createHash, randomBytes } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

const callback = 'https://bf42remastered.com/auth/callback';
const consentHeading = 'Allow BF1942 Remastered to use your account?';
const issuedCode = 'a'.repeat(43);

function bf42Request() {
  // Same request as BF42's website, with a full-length PKCE challenge and state.
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const query = new URLSearchParams({
    client: 'bf42-site',
    redirect_uri: callback,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return { path: '/auth/app?' + query, state, challenge };
}

async function stubLogin(page: Page) {
  const expiresAt = new Date(Date.now() + 3600e3).toISOString();
  const claims = Buffer.from(JSON.stringify({ exp: Math.floor(Date.parse(expiresAt) / 1000), role: 'Admin' })).toString('base64url');
  await page.route('**/stats/auth/login', route => route.fulfill({
    json: { user: { id: 1, name: 'skandia' }, accessToken: `header.${claims}.signature`, expiresAt },
  }));
}

async function startBf42SignIn(page: Page, path: string) {
  await page.goto(path);
  await expect(page).toHaveURL(/\/auth\/login\?returnTo=/);
  const returnTo = new URL(page.url()).searchParams.get('returnTo');
  expect(returnTo).toBe(path);
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
}

async function finishBf42SignIn(page: Page, request: ReturnType<typeof bf42Request>) {
  await expect(page).toHaveURL(new URL(request.path, page.url()).href);
  await expect(page.getByRole('heading', { name: consentHeading })).toBeVisible();
  await page.route('**/stats/auth/app/authorize', route => {
    expect(route.request().postDataJSON()).toMatchObject({
      client: 'bf42-site',
      redirectUri: callback,
      state: request.state,
      codeChallenge: request.challenge,
      codeChallengeMethod: 'S256',
    });
    return route.fulfill({ json: { code: issuedCode } });
  });
  await page.route(callback + '?*', route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>BF1942 Remastered</title>',
  }));
  await page.getByTestId('app-sign-in-allow').click();
  await expect(page).toHaveURL(callback + '?' + new URLSearchParams({ code: issuedCode, state: request.state }));
}

async function submitPassword(page: Page) {
  await page.getByLabel('Username').fill('skandia');
  await page.getByLabel('Password', { exact: true }).fill('a-test-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

test('password sign-in keeps BF42 consent through tab changes and reload', async ({ page, context }, testInfo) => {
  const request = bf42Request();
  await stubLogin(page);
  await startBf42SignIn(page, request.path);

  await page.getByRole('link', { name: 'Create account', exact: true }).click();
  await expect(page).toHaveURL(/\/auth\/register\?returnTo=/);
  await page.reload();
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/auth\/login\?returnTo=/);

  const other = await context.newPage();
  await other.goto('/auth/login?returnTo=/v4/dashboard');
  await expect(other.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();

  await submitPassword(page);
  await expect(page.getByRole('heading', { name: consentHeading })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('bf42-consent-after-password.png') });
  await finishBf42SignIn(page, request);
});

test('Discord sign-in returns to BF42 consent when another tab starts sign-in', async ({ page, context }) => {
  const request = bf42Request();
  await stubLogin(page);
  await startBf42SignIn(page, request.path);
  const startUrls: URL[] = [];
  await context.route('https://discord.com/api/oauth2/authorize?*', route => {
    startUrls.push(new URL(route.request().url()));
    return route.fulfill({ status: 204 });
  });

  await page.getByRole('button', { name: 'Continue with Discord' }).click();
  await expect.poll(() => startUrls.length).toBe(1);

  const other = await context.newPage();
  await other.goto('/auth/login?returnTo=/v4/dashboard');
  await other.getByRole('button', { name: 'Continue with Discord' }).click();
  await expect.poll(() => startUrls.length).toBe(2);

  const discordCallback = new URL(startUrls[0].searchParams.get('redirect_uri')!);
  discordCallback.searchParams.set('code', 'test-discord-code');
  await page.goto(discordCallback.href);
  await finishBf42SignIn(page, request);
});

test('a password sign-in rejects an off-site return address and discards an earlier destination', async ({ page }) => {
  const request = bf42Request();
  await stubLogin(page);
  await startBf42SignIn(page, request.path);
  await page.goto('/auth/login?returnTo=' + encodeURIComponent('https://bfstats.io.example.invalid/collect'));
  await submitPassword(page);
  await expect(page).toHaveURL(/\/v4\/dashboard$/);
});
