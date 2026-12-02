import { test, expect, type Page } from '@playwright/test';
import { stubServerMedia, serverMediaItem } from './helpers/serverMedia';

test.describe('Landing Page - Server Browser', () => {
  test('should load the servers page', async ({ page }) => {
    await page.goto('/servers/bf1942');

    // Wait for page to load
    await page.waitForLoadState('networkidle');

    // Page should have loaded. The V4 landing page is built from `mm-*`
    // classes — the old Tailwind `bg-slate-900` shell no longer exists.
    await expect(page.locator('main')).toBeVisible();
    await expect(page.locator('.mm-landing__top')).toBeVisible();

    // URL should be correct
    expect(page.url()).toContain('/v4/servers/bf1942');
  });

  test('should display game mode filter buttons', async ({ page }) => {
    await page.goto('/servers/bf1942');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('.mm-landing__top')).toBeVisible();

    // BF1942 is the only tracked game, so there is no game switcher — this
    // just guards that the landing page renders its interactive controls.
    const gameButtons = page.locator('button');
    await expect(gameButtons.first()).toBeVisible();
    const buttonCount = await gameButtons.count();

    // Should have some buttons for game selection
    expect(buttonCount).toBeGreaterThan(0);
  });

  test('should land retired game-mode URLs on the BF1942 list', async ({ page }) => {
    await page.goto('/servers/bf1942');
    await page.waitForLoadState('networkidle');

    // Retired deeplink — must reach the BF1942 list, not a dead end.
    await page.goto('/servers/fh2');
    await page.waitForLoadState('networkidle');

    expect(page.url()).toContain('/v4/servers/bf1942');
    await expect(page.locator('.mm-landing__top')).toBeVisible();
  });

  test('should display server data/content', async ({ page }) => {
    await page.goto('/servers/bf1942');
    await page.waitForLoadState('networkidle');

    // Wait a bit for data to load
    await page.waitForTimeout(1000);

    // Look for server information - table cells, divs with server data, etc.
    const content = page.locator('body');
    const bodyText = await content.textContent();

    // Page should have loaded with some content
    expect(bodyText?.length).toBeGreaterThan(100);
  });

  test('revisiting via the site banner refetches live player counts', async ({ page }) => {
    await page.goto('/servers/bf1942');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('.mm-landing__top')).toBeVisible();

    await page.locator('.mm-nav__link', { hasText: 'Players' }).click();
    await expect(page).toHaveURL(/\/v4\/players/);

    const refresh = page.waitForResponse(
      r => r.url().includes('/stats/liveservers/bf1942/servers') && r.request().method() === 'GET',
      { timeout: 15_000 },
    );
    await page.locator('a.mm-brand').click();
    await refresh;
    await expect(page.locator('.mm-landing__top')).toBeVisible();
    expect(page.url()).toContain('/v4/servers/bf1942');
  });

  test('should allow clicking on a server link to view details', async ({ page }) => {
    await page.goto('/servers/bf1942');
    await page.waitForLoadState('networkidle');

    // Find links that navigate to server details (href contains /servers/)
    const serverLinks = page.locator('a[href*="/servers/"]').filter({
      hasNot: page.locator('[href="/servers/bf1942"]')
    });

    const linkCount = await serverLinks.count();

    // If there are server detail links, try clicking one
    if (linkCount > 0) {
      const firstLink = serverLinks.first();
      const href = await firstLink.getAttribute('href');

      if (href && href !== '/servers/bf1942') {
        await firstLink.click();
        await page.waitForLoadState('networkidle');

        // Should be on a server details page
        expect(page.url()).toContain('/servers/');
      }
    }
  });

  test('does not fetch population trend until View trend is clicked', async ({ page }) => {
    const trendUrls: string[] = []
    page.on('request', (req) => {
      if (req.url().includes('/game-trends/player-trend')) trendUrls.push(req.url())
    })

    await page.goto('/servers/bf1942')
    await page.waitForLoadState('networkidle')
    expect(trendUrls).toHaveLength(0)

    await page.getByTestId('open-population-trend').click()
    await expect(page.getByTestId('population-trend-drawer')).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'Network player trend' })).toBeVisible()
  });

  test('supports configurable columns, density toggle, and localStorage persistence', async ({ page }) => {
    // The table only renders with servers in it, so stub one rather than depend on the
    // E2E API happening to hold a live snapshot (an empty one failed this run).
    const servers = [{
      guid: 'wake-1', name: 'Wake Island Host', ip: '10.0.0.1', port: 14567,
      numPlayers: 24, maxPlayers: 64, mapName: 'Wake Island', gameType: 'Conquest',
      joinLink: 'bf1942://10.0.0.1:14567', roundTimeRemain: 400, tickets1: 200, tickets2: 180,
      players: [], teams: [], country: 'US', password: false, gameVersion: '1.61',
    }];
    await page.route('**/stats/liveservers/bf1942/servers**', async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ servers, lastUpdated: new Date().toISOString() }),
      });
    });

    await page.goto('/servers/bf1942');
    await page.waitForLoadState('networkidle');

    // Table and toolbar controls are present
    const densityBtn = page.locator('button', { hasText: /COMPACT|COMFORTABLE/ });
    await expect(densityBtn).toBeVisible();

    const columnsBtn = page.locator('button', { hasText: /COLUMNS/ });
    await expect(columnsBtn).toBeVisible();

    // Toggle density
    const table = page.locator('.lb-table');
    await densityBtn.click();
    await expect(table).toHaveClass(/lb-table--compact/);

    // Open columns popover and toggle a column
    await columnsBtn.click();
    const colPopover = page.locator('.lb-col-popover');
    await expect(colPopover).toBeVisible();

    // Check localStorage preference was saved
    const storedLayout = await page.evaluate(() => localStorage.getItem('bfstats_landing_table_layout_v1'));
    expect(storedLayout).toBeTruthy();
    const parsed = JSON.parse(storedLayout || '{}');
    expect(parsed.density).toBe('compact');
    expect(parsed.sort).toBeUndefined();

    // Close the popover first, as a visitor would: it hangs over the header row.
    await page.keyboard.press('Escape');
    await expect(colPopover).toBeHidden();
    await page.getByTestId('col-header-map').click();
    await expect(page.getByTestId('col-header-map').locator('.lb-sort-arrow')).toBeVisible();
    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('col-header-players').locator('.lb-sort-arrow')).toBeVisible();
    await expect(page.getByTestId('col-header-map').locator('.lb-sort-arrow')).toHaveCount(0);
  });

  test('filters from the column filter panel with literal text and a number range', async ({ page }) => {
    const servers = [
      {
        guid: 'wake-1',
        name: 'Wake Island Host',
        ip: '10.0.0.1',
        port: 14567,
        numPlayers: 24,
        maxPlayers: 64,
        mapName: 'Wake Island',
        gameType: 'Conquest',
        joinLink: 'bf1942://10.0.0.1:14567',
        roundTimeRemain: 400,
        tickets1: 200,
        tickets2: 180,
        players: [],
        teams: [],
        country: 'US',
        password: false,
        gameVersion: '1.61',
      },
      {
        guid: 'berlin-1',
        name: 'Berlin Host',
        ip: '10.0.0.2',
        port: 14567,
        numPlayers: 2,
        maxPlayers: 32,
        mapName: 'Battle of Berlin',
        gameType: 'Conquest',
        joinLink: 'bf1942://10.0.0.2:14567',
        roundTimeRemain: 900,
        tickets1: 100,
        tickets2: 90,
        players: [],
        teams: [],
        country: 'DE',
        password: true,
        gameVersion: '1.6',
      },
    ];

    await page.route('**/stats/liveservers/bf1942/servers**', async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ servers, lastUpdated: new Date().toISOString() }),
      });
    });

    await page.goto('/servers/bf1942');
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('link', { name: 'Wake Island Host' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Berlin Host' })).toBeVisible();
    await expect(page.getByTestId('landing-filter-panel')).toHaveCount(0);
    await expect(page.getByTestId('col-menu-filter')).toHaveCount(0);

    await page.getByTestId('landing-filters-open').click();
    const panel = page.getByTestId('landing-filter-panel');
    await expect(panel).toBeVisible();
    await page.getByTestId('filter-col-map').click();
    await page.getByTestId('col-filter-map').fill('Wake');

    await expect(page.getByRole('link', { name: 'Wake Island Host' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Berlin Host' })).toHaveCount(0);
    await expect(page.locator('.lb-empty-chip', { hasText: /Map:\s*Wake/i })).toBeVisible();

    await page.getByRole('button', { name: 'Back to all filters' }).click();
    await page.getByTestId('filter-col-players').click();
    await page.getByTestId('col-filter-players-min').fill('10');
    await expect(page.getByRole('link', { name: 'Wake Island Host' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Berlin Host' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(panel).toHaveCount(0);

    await page.locator('button', { hasText: /COLUMNS/ }).click();
    await expect(page.locator('.lb-col-popover')).toContainText('Version');
    await expect(page.locator('.lb-col-popover')).toContainText('Password');
    await expect(page.locator('.lb-col-popover')).toContainText('Discord');
    await expect(page.locator('.lb-col-popover')).toContainText('GUID');
  });

  test('applies shared column-filter URLs without opening the filter panel', async ({ page }) => {
    const servers = [
      {
        guid: 'wake-1',
        name: 'Wake Island Host',
        ip: '10.0.0.1',
        port: 14567,
        numPlayers: 24,
        maxPlayers: 64,
        mapName: 'Wake Island',
        gameType: 'Conquest',
        joinLink: 'bf1942://10.0.0.1:14567',
        roundTimeRemain: 400,
        tickets1: 200,
        tickets2: 180,
        players: [],
        teams: [],
        country: 'US',
        password: false,
        gameVersion: '1.61',
      },
      {
        guid: 'berlin-1',
        name: 'Berlin Host',
        ip: '10.0.0.2',
        port: 14567,
        numPlayers: 2,
        maxPlayers: 32,
        mapName: 'Battle of Berlin',
        gameType: 'Conquest',
        joinLink: 'bf1942://10.0.0.2:14567',
        roundTimeRemain: 900,
        tickets1: 100,
        tickets2: 90,
        players: [],
        teams: [],
        country: 'DE',
        password: true,
        gameVersion: '1.6',
      },
    ];

    await page.route('**/stats/liveservers/bf1942/servers**', async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ servers, lastUpdated: new Date().toISOString() }),
      });
    });

    await page.goto('/servers/bf1942?f.map=Wake&f.players=10..64');
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('landing-filter-panel')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Wake Island Host' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Berlin Host' })).toHaveCount(0);
    await expect(page.locator('.lb-empty-chip', { hasText: /Map:\s*Wake/i })).toBeVisible();
  });

  test('slash focuses search and CSV export control is present', async ({ page }) => {
    await page.goto('/servers/bf1942');
    await page.waitForLoadState('networkidle');

    await page.keyboard.press('/');
    await expect(page.getByRole('textbox', { name: 'Filter servers' })).toBeFocused();
    await expect(page.locator('button', { hasText: /^CSV$/ })).toBeVisible();
    await expect(page.locator('button', { hasText: /^JSON$/ })).toBeVisible();
  });

  test('shows in-combat count as text rather than an olive section bar', async ({ page }) => {
    await page.goto('/servers/bf1942');
    await page.waitForLoadState('networkidle');

    const summary = page.getByTestId('landing-summary');
    await expect(summary).toBeVisible();
    await expect(summary).toContainText(/in combat/i);
    await expect(page.locator('.lb-section-bar')).toHaveCount(0);
  });

  test('expanded roster shows Axis and Allied boards side by side', async ({ page }) => {
    const servers = [
      {
        guid: 'wake-1',
        name: 'Wake Island Host',
        ip: '10.0.0.1',
        port: 14567,
        numPlayers: 2,
        maxPlayers: 64,
        mapName: 'Wake Island',
        gameType: 'Conquest',
        joinLink: 'bf1942://10.0.0.1:14567',
        roundTimeRemain: 400,
        tickets1: 200,
        tickets2: 180,
        teams: [
          { index: 1, label: 'Axis', tickets: 200 },
          { index: 2, label: 'Allied', tickets: 180 },
        ],
        players: [
          { name: 'AxisAce', score: 42, kills: 8, deaths: 3, ping: 40, team: 1, teamLabel: 'Axis' },
          { name: 'AlliedAce', score: 35, kills: 6, deaths: 4, ping: 55, team: 2, teamLabel: 'Allied' },
        ],
        country: 'US',
        password: false,
        gameVersion: '1.61',
      },
    ];

    await page.route('**/stats/liveservers/bf1942/servers**', async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ servers, lastUpdated: new Date().toISOString() }),
      });
    });

    await page.goto('/servers/bf1942');
    await page.waitForLoadState('networkidle');

    const row = page.locator('tr.lb-row', { has: page.getByRole('link', { name: 'Wake Island Host' }) });
    await row.locator('.lb-rank-cell').click();

    const roster = page.getByTestId('landing-roster-scroll');
    await expect(roster).toBeVisible();
    const axis = page.getByTestId('roster-team-axis');
    const allies = page.getByTestId('roster-team-allies');
    await expect(axis).toBeVisible();
    await expect(allies).toBeVisible();
    await expect(axis).toContainText('AXIS');
    await expect(allies).toContainText('ALLIED');
    await expect(axis.getByRole('link', { name: 'AxisAce' })).toBeVisible();
    await expect(allies.getByRole('link', { name: 'AlliedAce' })).toBeVisible();

    const axisBox = await axis.boundingBox();
    const alliesBox = await allies.boundingBox();
    const paneBox = await page.getByTestId('landing-table-scroll').boundingBox();
    const rosterBox = await roster.boundingBox();
    expect(axisBox).toBeTruthy();
    expect(alliesBox).toBeTruthy();
    expect(paneBox).toBeTruthy();
    expect(rosterBox).toBeTruthy();
    expect(Math.abs(axisBox!.y - alliesBox!.y)).toBeLessThan(12);
    expect(alliesBox!.x).toBeGreaterThan(axisBox!.x + 100);
    expect(rosterBox!.x).toBeGreaterThanOrEqual(paneBox!.x - 2);
    expect(rosterBox!.x + rosterBox!.width).toBeLessThanOrEqual(paneBox!.x + paneBox!.width + 2);
    expect(axisBox!.x).toBeGreaterThanOrEqual(paneBox!.x - 2);
    expect(alliesBox!.x + alliesBox!.width).toBeLessThanOrEqual(paneBox!.x + paneBox!.width + 2);
  });

  test('expanded roster stays inside the pane when the table is wider than the viewport', async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 800 });

    const servers = [
      {
        guid: 'wake-1',
        name: 'Wake Island Host',
        ip: '10.0.0.1',
        port: 14567,
        numPlayers: 2,
        maxPlayers: 64,
        mapName: 'Wake Island',
        gameType: 'Conquest',
        joinLink: 'bf1942://10.0.0.1:14567',
        roundTimeRemain: 400,
        tickets1: 200,
        tickets2: 180,
        teams: [
          { index: 1, label: 'Axis', tickets: 200 },
          { index: 2, label: 'Allied', tickets: 180 },
        ],
        players: [
          { name: 'AxisAce', score: 42, kills: 8, deaths: 3, ping: 40, team: 1, teamLabel: 'Axis' },
          { name: 'AlliedAce', score: 35, kills: 6, deaths: 4, ping: 55, team: 2, teamLabel: 'Allied' },
        ],
        country: 'US',
        password: false,
        gameVersion: '1.61',
      },
    ];

    await page.route('**/stats/liveservers/bf1942/servers**', async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ servers, lastUpdated: new Date().toISOString() }),
      });
    });

    await page.goto('/servers/bf1942');
    await page.waitForLoadState('networkidle');

    const pane = page.getByTestId('landing-table-scroll');
    const row = page.locator('tr.lb-row', { has: page.getByRole('link', { name: 'Wake Island Host' }) });
    await row.locator('.lb-rank-cell').click();

    const roster = page.getByTestId('landing-roster-scroll');
    const axis = page.getByTestId('roster-team-axis');
    const allies = page.getByTestId('roster-team-allies');
    await expect(roster).toBeVisible();
    await expect(axis.getByRole('link', { name: 'AxisAce' })).toBeVisible();
    await expect(allies.getByRole('link', { name: 'AlliedAce' })).toBeVisible();

    const assertRosterFitsPane = async () => {
      const axisBox = await axis.boundingBox();
      const alliesBox = await allies.boundingBox();
      const paneBox = await pane.boundingBox();
      const rosterBox = await roster.boundingBox();
      expect(axisBox).toBeTruthy();
      expect(alliesBox).toBeTruthy();
      expect(paneBox).toBeTruthy();
      expect(rosterBox).toBeTruthy();
      expect(Math.abs(axisBox!.y - alliesBox!.y)).toBeLessThan(12);
      expect(alliesBox!.x).toBeGreaterThan(axisBox!.x + 40);
      expect(rosterBox!.x).toBeGreaterThanOrEqual(paneBox!.x - 2);
      expect(rosterBox!.x + rosterBox!.width).toBeLessThanOrEqual(paneBox!.x + paneBox!.width + 2);
      expect(axisBox!.x).toBeGreaterThanOrEqual(paneBox!.x - 2);
      expect(alliesBox!.x + alliesBox!.width).toBeLessThanOrEqual(paneBox!.x + paneBox!.width + 2);
    };

    await assertRosterFitsPane();

    const overflow = await pane.evaluate((el) => el.scrollWidth > el.clientWidth + 8);
    expect(overflow).toBe(true);
    await pane.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    await assertRosterFitsPane();
  });

  test('expanding a roster collapses the previously open one', async ({ page }) => {
    const rosterServer = (guid: string, name: string, player: string) => ({
      guid,
      name,
      ip: '10.0.0.1',
      port: 14567,
      numPlayers: 1,
      maxPlayers: 64,
      mapName: 'Wake Island',
      gameType: 'Conquest',
      joinLink: `bf1942://10.0.0.1:14567`,
      roundTimeRemain: 400,
      tickets1: 200,
      tickets2: 180,
      teams: [
        { index: 1, label: 'Axis', tickets: 200 },
        { index: 2, label: 'Allied', tickets: 180 },
      ],
      players: [
        { name: player, score: 12, kills: 4, deaths: 2, ping: 40, team: 1, teamLabel: 'Axis' },
      ],
      country: 'US',
      password: false,
      gameVersion: '1.61',
    });

    await page.route('**/stats/liveservers/bf1942/servers**', async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          servers: [
            rosterServer('wake-1', 'Wake Island Host', 'WakeAce'),
            rosterServer('berlin-1', 'Berlin Host', 'BerlinAce'),
          ],
          lastUpdated: new Date().toISOString(),
        }),
      });
    });

    await page.goto('/servers/bf1942');
    await page.waitForLoadState('networkidle');

    const wake = page.locator('tr.lb-row', { has: page.getByRole('link', { name: 'Wake Island Host' }) });
    const berlin = page.locator('tr.lb-row', { has: page.getByRole('link', { name: 'Berlin Host' }) });
    await wake.locator('.lb-rank-cell').click();
    await expect(page.getByTestId('landing-roster-scroll')).toHaveCount(1);
    await expect(page.getByRole('link', { name: 'WakeAce' })).toBeVisible();

    await berlin.locator('.lb-rank-cell').click();
    await expect(page.getByTestId('landing-roster-scroll')).toHaveCount(1);
    await expect(page.getByRole('link', { name: 'BerlinAce' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'WakeAce' })).toHaveCount(0);
  });

  // The landing page shows whatever snapshot it last got, and never tells the viewer
  // the data is old — it just keeps trying to replace it. These three cover that
  // contract: chase quietly, hold the last snapshot when a refresh fails, and say how
  // old the data is in the meta row.

  const liveServer = (name: string, numPlayers: number) => ({
    guid: 'srv-1',
    name,
    ip: '10.0.0.1',
    port: 14567,
    numPlayers,
    maxPlayers: 64,
    mapName: 'Wake Island',
    gameType: 'Conquest',
    joinLink: 'bf1942://10.0.0.1:14567',
    country: 'US',
    password: false,
    gameVersion: '1.61',
  });

  const row = (page: Page, name: string) =>
    page.locator('tr.lb-row', { has: page.getByRole('link', { name }) });

  test('data older than a minute is chased without warning the viewer', async ({ page }) => {
    let fetchCount = 0;
    const anHourAgo = new Date(Date.now() - 3_600_000).toISOString();

    await page.route('**/stats/liveservers/bf1942/servers**', async (route) => {
      fetchCount++;
      const first = fetchCount === 1;
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          servers: [liveServer(first ? 'Old Snapshot Server' : 'Fresh Server', first ? 2 : 5)],
          lastUpdated: first ? anHourAgo : new Date().toISOString(),
        }),
      });
    });

    await page.goto('/servers/bf1942');
    await expect(row(page, 'Old Snapshot Server')).toBeVisible();

    // Data an hour old: the page refetches on its own, well inside the 30s steady-state
    // cadence, and swaps in the fresh snapshot.
    await expect(row(page, 'Fresh Server')).toBeVisible({ timeout: 15_000 });

    // Nothing about staleness was ever said out loud.
    await expect(page.locator('body')).not.toContainText(/temporarily unavailable/i);
  });

  test('a failed refresh keeps the last snapshot on screen', async ({ page }) => {
    let fetchCount = 0;
    const fiveMinutesAgo = new Date(Date.now() - 300_000).toISOString();

    await page.route('**/stats/liveservers/bf1942/servers**', async (route) => {
      fetchCount++;
      if (fetchCount > 1) {
        await route.abort('failed');
        return;
      }
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          servers: [liveServer('Last Good Host', 7)],
          lastUpdated: fiveMinutesAgo,
        }),
      });
    });

    await page.goto('/servers/bf1942');
    await expect(row(page, 'Last Good Host')).toBeVisible();

    // The snapshot is old enough to be chased, so a retry runs and fails. The rows it
    // failed to replace stay exactly where they were.
    await expect.poll(() => fetchCount, { timeout: 15_000 }).toBeGreaterThan(1);
    await expect(row(page, 'Last Good Host')).toBeVisible();
    await expect(page.locator('body')).not.toContainText(/temporarily unavailable/i);
  });

  test('meta row reports how old the live data is and refreshes on click', async ({ page }) => {
    let fetchCount = 0;

    await page.route('**/stats/liveservers/bf1942/servers**', async (route) => {
      fetchCount++;
      const first = fetchCount === 1;
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          servers: [liveServer(first ? 'Initial Server' : 'Woken Up Server', first ? 3 : 10)],
          lastUpdated: new Date().toISOString(),
        }),
      });
    });

    await page.goto('/servers/bf1942');
    await expect(row(page, 'Initial Server')).toBeVisible();

    const lastUpdated = page.getByTestId('landing-last-updated');
    await expect(lastUpdated).toContainText(/just now|seconds? ago|minutes? ago/);

    await lastUpdated.click();
    await expect(row(page, 'Woken Up Server')).toBeVisible({ timeout: 10_000 });
  });
});

test.describe('Landing Page - media beside a server', () => {
  test('a server with Shorts, replays and dogfights shows a few small thumbnails by its name', async ({ page }) => {
    const { first } = await stubServerMedia(page, [
      serverMediaItem('short', 'shortaaaaa'),
      serverMediaItem('replay', 'recaaaaaaa', { imageUrl: '/stats/recordings/recaaaaaaa.jpg?v=1' }),
      serverMediaItem('dogfight', 'recaaaaaaa-2'),
    ])

    await page.goto('/servers/bf1942')
    const name = await first
    const row = page.locator('.lb-row').filter({ has: page.locator(`a.lb-server-link[href="/v4/servers/detail/${encodeURIComponent(name)}"]`) }).first()
    const strip = row.getByTestId('server-media')
    await expect(strip).toBeVisible({ timeout: 15_000 })

    await expect(strip.getByTestId('server-media-short')).toHaveAttribute('href', 'https://play.bfstats.io/play/?tab=replay&short=shortaaaaa')
    await expect(strip.getByTestId('server-media-replay')).toHaveAttribute('href', 'https://play.bfstats.io/play/?tab=replay&rec=recaaaaaaa')
    await expect(strip.getByTestId('server-media-dogfight')).toHaveAttribute('href', 'https://play.bfstats.io/dogfight.html?fight=recaaaaaaa-2')
    // 9 in all, 3 shown: the rest are on the server's page.
    await expect(strip.getByTestId('server-media-more')).toHaveText('+6')
    await expect(strip.getByTestId('server-media-more')).toHaveAttribute('href', `/v4/servers/detail/${encodeURIComponent(name)}`)

    // Compact: no taller than the name and its subline, and it does not open the roster.
    const [stripBox, rowBox] = await Promise.all([strip.boundingBox(), row.boundingBox()])
    expect(stripBox!.height).toBeLessThanOrEqual(26)
    expect(stripBox!.width).toBeLessThanOrEqual(110)
    expect(stripBox!.y).toBeGreaterThanOrEqual(rowBox!.y)
    expect(stripBox!.y + stripBox!.height).toBeLessThanOrEqual(rowBox!.y + rowBox!.height)

    // Only that server has any.
    await expect(page.getByTestId('server-media')).toHaveCount(1)
  })

  test('no media, no strip, and the list still loads when the media request fails', async ({ page }) => {
    await page.route(/\/stats\/server-media/, route => route.fulfill({ status: 500, body: '' }))
    await page.goto('/servers/bf1942')
    await expect(page.locator('.lb-row').first()).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('server-media')).toHaveCount(0)
  })
})
