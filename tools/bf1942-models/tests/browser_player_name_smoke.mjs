// Run with Node and ui's Playwright. Requires the viewer's menu and map packs.
// Set BFSTATS_CHROME to use an installed Chrome instead of Playwright Chromium.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startStandin } from './game_profiles_standin.mjs';
import { MSG_JOIN } from '../viewer/netcode.js';

const require = createRequire(import.meta.url);
const { chromium } = require('../../../ui/node_modules/playwright');
const browser = await chromium.launch(
  process.env.BFSTATS_CHROME ? { executablePath: process.env.BFSTATS_CHROME } : {},
);
const server = await startStandin({ staticRoot: fileURLToPath(new URL('../viewer/', import.meta.url)) });
server.profiles.push(
  {
    name: 'Ranger', playerName: 'Pilot', joinName: 'Wing Leader', isActive: true,
    files: { 'GeneralOptions.con': 'game.setPlayerName "Pilot"\n' },
  },
  { name: 'Infantry', playerName: 'Scout', isActive: false, files: {} },
);

try {
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const rooms = [{ code: 'TEST', level: 'wake', players: 1, max: 16 }];
  await page.route('**/netcode/rooms', route => route.fulfill({ json: { rooms } }));
  const joins = [];
  await page.routeWebSocket('**/netcode', socket => socket.onMessage(message => {
    if (message[0] === MSG_JOIN) joins.push(JSON.parse(message.subarray(1).toString()));
  }));

  const menuUrl = new URL('/play/index.html', server.url);
  menuUrl.search = new URLSearchParams({ api: server.url, tab: 'options' });
  const openMenu = async () => {
    await page.goto(menuUrl.href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__profileSync?.state === 'synced'
      && !document.getElementById('screen-opt').hidden);
    await page.evaluate(() => window.__menu.optionsScreen.setSection('general'));
  };
  const edit = page.getByRole('button', { name: 'Edit player name' });
  const assertName = async (name, joinName = name) => {
    await edit.filter({ hasText: name + ' · Edit' }).waitFor();
    assert.equal(await page.evaluate(() => window.__menu.multiplay.state.name), joinName);
  };
  const saveName = async value => {
    await edit.click();
    const input = page.getByRole('textbox', { name: 'Player name' });
    await input.fill(value);
    await input.press('Enter');
  };
  const assertJoin = async name => {
    const deadline = Date.now() + 10000;
    while (!joins.length && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    assert.equal(joins.shift()?.name, name);
  };
  const assertLocalRoster = async name => {
    const localRow = await page.evaluate(() => {
      window.__console.executeLine('game.listPlayers');
      return window.__console.getLines(64).findLast(line => line.endsWith(' is local.'));
    });
    assert.match(localRow ?? '', new RegExp(`^Id:\\d+ - ${name} is local\\.$`));
  };
  const assertSinglePlayer = async name => {
    await page.evaluate(() => window.__menu.show('singleplay'));
    await page.waitForFunction(() => window.__menu.levels.includes('WAKE ISLAND'));
    await page.evaluate(() => {
      window.__menu.select(window.__menu.levels.indexOf('WAKE ISLAND'));
      window.__menu.start();
    });
    await page.waitForURL('**/map.html?**');
    const briefing = page.locator('.ld-overlay[data-state="briefing"]');
    const score = page.getByRole('button', { name: 'Score board', exact: true });
    await briefing.or(score).first().waitFor({ timeout: 60000 });
    if (await briefing.isVisible()) await page.keyboard.press('Enter');
    await score.click({ timeout: 60000 });
    await page.locator('#scoreboard').waitFor();
    await assertLocalRoster(name);
  };

  await openMenu();
  await assertName('Pilot', 'Wing Leader');
  await assertSinglePlayer('Pilot');
  await page.getByRole('button', { name: 'Close score board' }).click();
  await page.evaluate(() => {
    window.__escMenu.open();
    window.__escMenu.showTab('options');
  });
  await page.waitForFunction(() => window.__escMenu.optionsScreen?.strip);
  await page.evaluate(() => window.__escMenu.optionsScreen.setSection('general'));
  await edit.click();
  const inGameInput = page.getByRole('textbox', { name: 'Player name' });
  await inGameInput.pressSequentially('Island Pilot');
  await inGameInput.press('Enter');
  await assertLocalRoster('Island Pilot');
  await edit.click();
  await inGameInput.fill('Cancelled name');
  await inGameInput.press('Escape');
  await edit.waitFor();
  await assertLocalRoster('Island Pilot');
  assert.equal(server.profiles[0].files['GeneralOptions.con'], 'game.setPlayerName "Pilot"\n');
  await openMenu();
  await assertName('Island Pilot');
  await saveName('');
  await assertName('Pilot', 'Wing Leader');
  assert.equal(await page.evaluate(() => window.__profileSync.activate('Infantry')), true);
  await assertName('Scout');
  await saveName('  Browser Ace  ');
  await assertName('Browser Ace');
  await openMenu();
  await assertName('Browser Ace');
  await assertSinglePlayer('Browser Ace');
  await openMenu();

  await page.evaluate(() => window.__menu.show('multiplay'));
  await page.waitForFunction(() => window.__menu.multiplay.rooms.length === 1);
  await page.evaluate(() => {
    const lobby = window.__menu.multiplay;
    lobby.select(lobby.rows.findIndex(row => row.kind === 'room'));
    lobby.join();
  });
  await assertJoin('Browser Ace');

  await openMenu();
  await page.evaluate(() => window.__menu.show('multiplay'));
  await page.waitForFunction(() => window.__menu.multiplay.online && window.__menu.multiplay.levels.length);
  await page.evaluate(() => {
    window.__menu.multiplay.openCreate();
    window.__menu.multiplay.createRoom();
  });
  await assertJoin('Browser Ace');

  await openMenu();
  await saveName('');
  await assertName('Scout');
  await openMenu();
  await assertName('Scout');
  await page.goto(new URL('/map.html?map=wake&room=TEST', server.url).href, { waitUntil: 'domcontentloaded' });
  await assertJoin('Scout');
  console.log('Browser player name follows the active profile, persists edits, clears, and reaches Instant Battle and room joins.');
} finally {
  await browser.close();
  await server.close();
}
