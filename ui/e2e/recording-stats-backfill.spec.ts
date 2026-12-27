import { test, expect, type Page, type APIResponse } from '@playwright/test';
import { loginAsAdmin } from './helpers/auth';

const endpoint = '/stats/admin/jobs/recording-stats-backfill';
const idle = {
  state: 'idle', runId: null, replace: false, replaced: 0, startedAt: null, finishedAt: null, afterId: 0,
  lastRecordingId: 0, upperBoundId: 0, scanned: 0, imported: 0, alreadyPresent: 0,
  missing: 0, rejected: 0, unmatched: 0, ineligible: 0, changed: 0,
  busyRetries: 0, busySkipped: 0, stopReason: null, hasMore: false,
};
const rowFor = (page: Page) => page.locator('.mm-admin-cron__item').filter({
  has: page.locator('.mm-admin-cron__name', { hasText: /^Recording stats backfill$/ }),
});

async function openCron(page: Page) {
  // Real development auth; only the new job endpoint is mocked by these UI tests.
  await loginAsAdmin(page);
  await page.goto('/v4/admin/data?tab=cron');
  await page.getByRole('button', { name: 'Cron', exact: true }).click();
}

test.describe('Recording stats backfill in Admin Cron', () => {
  test('shows a safe rerunnable job without changing other job buttons', async ({ page }) => {
    await page.route(`**${endpoint}`, route => route.fulfill({ json: idle }));
    await openCron(page);
    const row = rowFor(page);
    await expect(row).toBeVisible();
    await expect(row).toContainText('public stored BF1942 recordings');
    await expect(row).toContainText('Original files unchanged');
    await expect(row).toContainText('Safe to rerun');
    await expect(row.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
    await expect(page.locator('.mm-admin-cron__item').filter({ hasText: 'Daily Aggregate Refresh' }).getByRole('button')).toBeEnabled();
  });

  test('starts once, displays polled counts and stops polling on completion', async ({ page }) => {
    let posts = 0;
    let gets = 0;
    let started = false;
    await page.route(`**${endpoint}`, async route => {
      expect(route.request().headers().authorization).toMatch(/^Bearer /);
      if (route.request().method() === 'POST') {
        posts++;
        started = true;
        await route.fulfill({ status: 202, json: { ...idle, state: 'running' } });
      } else {
        gets++;
        await route.fulfill({ json: !started ? idle : gets < 3
          ? { ...idle, state: 'running', scanned: 3, imported: 2, alreadyPresent: 1 }
          : { ...idle, state: 'completed', scanned: 8,
              imported: 2, alreadyPresent: 1, missing: 1, rejected: 2, unmatched: 2 } });
      }
    });
    await openCron(page);
    const row = rowFor(page);
    await row.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(row.getByRole('button', { name: 'Running…', exact: true })).toBeDisabled();
    await expect(row.getByRole('status')).toContainText('Scanned 3');
    await expect(row.getByRole('status')).toContainText('Imported 2');
    await expect(page.locator('.mm-admin-cron__item').filter({ hasText: 'Daily Aggregate Refresh' }).getByRole('button')).toBeEnabled();
    await expect(row.getByRole('status')).toContainText('Completed');
    await expect(row.getByRole('status')).toContainText('Scanned 8');
    await expect(row.getByRole('status')).toContainText('Already present 1');
    await expect(row.getByRole('status')).toContainText('Missing 1');
    await expect(row.getByRole('status')).toContainText('Rejected 2');
    await expect(row.getByRole('status')).toContainText('Unmatched 2');
    await expect(row.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
    const terminalGets = gets;
    await page.waitForTimeout(2300);
    expect(gets).toBe(terminalGets);
    expect(posts).toBe(1);
  });

  test('uses skip mode by default and only replaces after explicit confirmation', async ({ page }) => {
    const bodies: unknown[] = [];
    let status = { ...idle, replace: false, state: 'idle' };
    await page.route(`**${endpoint}`, async route => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON();
        bodies.push(body);
        status = { ...idle, replace: body?.replace ?? false, state: 'completed' };
        await route.fulfill({ status: 202, json: status });
      } else await route.fulfill({ json: status });
    });
    await openCron(page);
    const row = rowFor(page);
    await row.getByRole('button', { name: 'Start', exact: true }).click();
    await expect.poll(() => bodies).toEqual([{ replace: false }]);
    await expect(row.getByRole('status')).toContainText('Skip existing');
    const replace = row.getByRole('checkbox', { name: 'Replace existing', exact: true });
    await expect(replace).not.toBeChecked();
    await expect(row).toContainText('Rebuild stats for stored recordings. Other imports stay unchanged.');
    await replace.check();
    page.once('dialog', async dialog => { expect(dialog.type()).toBe('confirm'); await dialog.dismiss(); });
    await row.getByRole('button', { name: 'Start', exact: true }).click();
    expect(bodies).toHaveLength(1);
    page.once('dialog', async dialog => { expect(dialog.message()).toContain('Other imports stay unchanged'); await dialog.accept(); });
    await row.getByRole('button', { name: 'Start', exact: true }).click();
    await expect.poll(() => bodies).toEqual([{ replace: false }, { replace: true }]);
    await expect(row.getByRole('status')).toContainText('Replace existing');
    await page.reload();
    await page.getByRole('button', { name: 'Cron', exact: true }).click();
    await expect(row.getByRole('status')).toContainText('Replace existing');
    await expect(replace).not.toBeChecked();
  });

  test('reattaches to a queued replacement after reload without allowing an overlapping start', async ({ page }) => {
    let posts = 0;
    let gets = 0;
    let state = 'queued';
    await page.route(`**${endpoint}`, async route => {
      if (route.request().method() === 'POST') posts++;
      else gets++;
      await route.fulfill({ json: { ...idle, state, replace: true, scanned: 4 } });
    });
    await openCron(page);
    const row = rowFor(page);
    await expect(row.getByRole('button', { name: 'Running…' })).toBeDisabled();
    await expect(row.getByRole('status')).toContainText('Queued · Replace existing');
    await expect(row.getByRole('checkbox', { name: 'Replace existing', exact: true })).toBeDisabled();
    await page.reload();
    await page.getByRole('button', { name: 'Cron', exact: true }).click();
    await expect(row.getByRole('button', { name: 'Running…' })).toBeDisabled();
    await expect(row.getByRole('checkbox', { name: 'Replace existing', exact: true })).not.toBeChecked();
    state = 'completed';
    await expect(row.getByRole('status')).toContainText('Completed');
    expect(gets).toBeGreaterThanOrEqual(3);
    expect(posts).toBe(0);
  });

  test('stops on status failure and retries a read without blindly starting again', async ({ page }) => {
    let gets = 0;
    let recover = false;
    let posts = 0;
    await page.route(`**${endpoint}`, async route => {
      if (route.request().method() === 'POST') posts++;
      else gets++;
      if (recover) await route.fulfill({ json: { ...idle, state: 'failed', stopReason: 'processing-failed' } });
      else await route.fulfill({ status: 503, json: { error: 'Status temporarily unavailable' } });
    });
    await openCron(page);
    const row = rowFor(page);
    await expect(row.getByRole('alert')).toContainText('Status temporarily unavailable');
    await expect(row.getByRole('button', { name: 'Start', exact: true })).toBeDisabled();
    await expect(row.getByRole('checkbox', { name: 'Replace existing', exact: true })).toBeDisabled();
    const failedGets = gets;
    await page.waitForTimeout(2300);
    expect(gets).toBe(failedGets);
    recover = true;
    await row.getByRole('button', { name: 'Retry status', exact: true }).click();
    await expect(row.getByRole('alert')).toHaveCount(0);
    await expect(row.getByRole('status')).toContainText('Failed');
    await expect(row.getByRole('status')).toContainText('processing-failed');
    await expect(row.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
    expect(posts).toBe(0);
  });

  test('continues a limited replacement from the server cursor and mode, not the unchecked checkbox', async ({ page }) => {
    let status = { ...idle, state: 'limited', replace: true, replaced: 3, scanned: 4,
      hasMore: true, lastRecordingId: 42, stopReason: 'recording-limit' };
    const starts: { url: string; body: unknown }[] = [];
    await page.route(`**${endpoint}*`, async route => {
      if (route.request().method() === 'POST') {
        starts.push({ url: route.request().url(), body: route.request().postDataJSON() });
        status = { ...status, state: 'completed', hasMore: false };
        await route.fulfill({ status: 202, json: status });
      } else await route.fulfill({ json: status });
    });
    await openCron(page);
    const row = rowFor(page);
    await expect(row.getByRole('status')).toContainText('Limited · Replace existing');
    await expect(row.getByRole('status')).toContainText('Replaced 3');
    await expect(row.getByRole('checkbox', { name: 'Replace existing', exact: true })).not.toBeChecked();
    page.once('dialog', dialog => dialog.dismiss());
    await row.getByRole('button', { name: 'Continue', exact: true }).click();
    expect(starts).toHaveLength(0);
    page.once('dialog', dialog => dialog.accept());
    await row.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(row.getByRole('status')).toContainText('Completed');
    expect(starts).toHaveLength(1);
    expect(new URL(starts[0].url).searchParams.get('afterId')).toBe('42');
    expect(starts[0].body).toEqual({ replace: true });
    await expect(row.getByRole('button', { name: 'Continue', exact: true })).toHaveCount(0);
  });

  test('ignores a late status response after unmount and clears an already scheduled poll', async ({ page }) => {
    let gets = 0;
    let release: (() => void) | undefined;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    await page.route(`**${endpoint}`, async route => {
      gets++;
      if (gets === 1) await delayed;
      await route.fulfill({ json: { ...idle, state: 'running' } });
    });
    await openCron(page);
    await expect(rowFor(page).getByRole('button', { name: 'Checking…' })).toBeDisabled();
    await page.getByRole('navigation', { name: 'Primary', exact: true }).getByRole('link', { name: 'Servers', exact: true }).click();
    await expect(rowFor(page)).toHaveCount(0);
    release!();
    await page.waitForTimeout(2500);
    expect(gets).toBe(1);
    await page.getByRole('navigation', { name: 'Primary', exact: true }).getByRole('link', { name: 'Admin', exact: true }).click();
    await page.getByRole('button', { name: 'Cron', exact: true }).click();
    await expect.poll(() => gets).toBe(2);
    await page.getByRole('navigation', { name: 'Primary', exact: true }).getByRole('link', { name: 'Servers', exact: true }).click();
    await expect(rowFor(page)).toHaveCount(0);
    await page.waitForTimeout(2500);
    expect(gets).toBe(2);
  });

  test('does not leave a running indicator spinning when a poll fails', async ({ page }) => {
    let gets = 0;
    await page.route(`**${endpoint}`, async route => {
      gets++;
      if (gets === 1) await route.fulfill({ json: { ...idle, state: 'running' } });
      else await route.fulfill({ status: 500, json: { error: 'Could not read status' } });
    });
    await openCron(page);
    const row = rowFor(page);
    await expect(row.getByRole('alert')).toContainText('Could not read status');
    await expect(row.getByRole('button', { name: 'Running…', exact: true })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Status unavailable', exact: true })).toBeDisabled();
    await expect(row.getByRole('status')).toContainText('Last confirmed: Running');
    const failedGets = gets;
    await page.waitForTimeout(2300);
    expect(gets).toBe(failedGets);
  });

  test('times out an unresponsive status request instead of checking forever', async ({ page }) => {
    await page.clock.install();
    await page.route(`**${endpoint}`, () => { /* Hold the actual browser request open. */ });
    await openCron(page);
    const row = rowFor(page);
    await expect(row.getByRole('button', { name: 'Checking…' })).toBeDisabled();
    await page.clock.fastForward(31_000);
    await expect(row.getByRole('alert')).toContainText('timed out');
    await expect(row.getByRole('button', { name: 'Checking…' })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Retry status', exact: true })).toBeEnabled();
  });

  for (const phase of ['initial status', 'start with expired auth', 'start 401 retry'] as const) {
    test(`bounds a stalled auth refresh during ${phase} and never sends a late job request`, async ({ page }) => {
      await page.clock.install();
      let releaseRefresh!: () => void;
      const heldRefresh = new Promise<void>(resolve => { releaseRefresh = resolve; });
      let refreshes = 0;
      let settledRefreshes = 0;
      let realRefresh: Promise<APIResponse> | undefined;
      let posts = 0;
      let gets = 0;
      await page.route(`**${endpoint}`, async route => {
        if (route.request().method() === 'POST') {
          posts++;
          if (phase === 'start 401 retry') await route.fulfill({ status: 401, json: { error: 'Expired' } });
          else await route.fulfill({ status: 202, json: { ...idle, state: 'completed' } });
        } else {
          gets++;
          await route.fulfill({ json: idle });
        }
      });
      await page.route('**/stats/auth/refresh', async route => {
        refreshes++;
        await heldRefresh;
        // Multiple app consumers may refresh on mount. Give them one real seeded-API
        // result so refresh-token rotation races do not obscure the job deadline test.
        realRefresh ??= route.fetch();
        await route.fulfill({ response: await realRefresh });
        settledRefreshes++;
      });
      if (phase === 'initial status') {
        await loginAsAdmin(page);
        await page.evaluate(() => localStorage.setItem('tokenExpiresAt', '2000-01-01T00:00:00Z'));
        await page.goto('/v4/admin/data?tab=cron');
        await page.getByRole('button', { name: 'Cron', exact: true }).click();
      } else {
        await openCron(page);
        await expect(rowFor(page).getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
        if (phase === 'start with expired auth') {
          await page.evaluate(() => localStorage.setItem('tokenExpiresAt', '2000-01-01T00:00:00Z'));
        }
        await rowFor(page).getByRole('button', { name: 'Start', exact: true }).click();
      }
      await expect.poll(() => refreshes).toBeGreaterThan(0);
      const postsBeforeTimeout = posts;
      const getsBeforeTimeout = gets;
      await page.clock.fastForward(31_000);
      const row = rowFor(page);
      await expect(row.getByRole('alert')).toContainText('timed out');
      await expect(row.getByRole('button', { name: 'Retry status', exact: true })).toBeEnabled();
      await expect(row.getByRole('button', { name: /^(Checking|Starting)…$/ })).toHaveCount(0);
      releaseRefresh();
      await expect.poll(() => settledRefreshes).toBe(refreshes);
      await page.waitForTimeout(100);
      expect(posts).toBe(postsBeforeTimeout);
      expect(gets).toBe(getsBeforeTimeout);
      await expect(row.getByRole('alert')).toContainText('timed out');
    });
  }

  test('treats a malformed status as unknown and blocks another run', async ({ page }) => {
    await page.route(`**${endpoint}`, route => route.fulfill({ json: {} }));
    await openCron(page);
    const row = rowFor(page);
    await expect(row.getByRole('alert')).toContainText('Invalid recording stats backfill status');
    await expect(row.getByRole('button', { name: 'Start', exact: true })).toBeDisabled();
    await expect(row.getByRole('button', { name: 'Retry status', exact: true })).toBeEnabled();
  });

  test('refreshes authentication for a 401 without losing the explicit default request mode', async ({ page }) => {
    let gets = 0;
    let posts = 0;
    let refreshes = 0;
    let completed = false;
    page.on('response', response => {
      if (new URL(response.url()).pathname === '/stats/auth/refresh' && response.ok()) refreshes++;
    });
    await page.route(`**${endpoint}`, async route => {
      if (route.request().method() === 'GET') {
        gets++;
        if (gets === 1) await route.fulfill({ status: 401, json: { error: 'Expired' } });
        else await route.fulfill({ json: { ...idle, state: completed ? 'completed' : 'idle' } });
      } else {
        posts++;
        expect(route.request().postDataJSON()).toEqual({ replace: false });
        if (posts === 1) await route.fulfill({ status: 401, json: { error: 'Expired' } });
        else {
          completed = true;
          await route.fulfill({ status: 202, json: { ...idle, state: 'completed' } });
        }
      }
    });
    await openCron(page);
    const row = rowFor(page);
    await row.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(row.getByRole('status')).toContainText('Completed');
    expect(posts).toBe(2);
    expect(refreshes).toBe(2);
    await expect(row.getByRole('alert')).toHaveCount(0);
  });

  test('keeps existing cron job keys and success feedback independent of the backfill', async ({ page }) => {
    let dailyPosts = 0;
    await page.route(`**${endpoint}`, route => route.fulfill({ json: { ...idle, state: 'running' } }));
    await page.route('**/stats/admin/jobs/daily-aggregate-refresh', async route => {
      expect(route.request().method()).toBe('POST');
      dailyPosts++;
      await route.fulfill({ json: { message: 'Daily aggregates refreshed.' } });
    });
    await openCron(page);
    await page.locator('.mm-admin-cron__item').filter({ hasText: 'Daily Aggregate Refresh' }).getByRole('button').click();
    await expect(page.locator('.mm-admin-alert--ok')).toHaveText('Daily aggregates refreshed.');
    await expect(rowFor(page).getByRole('button', { name: 'Running…' })).toBeDisabled();
    expect(dailyPosts).toBe(1);
  });
});
