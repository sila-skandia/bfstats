// MULTIPLAY, as the game draws it.
//
// `menu/InternetMenu` is the server browser: the plate, the sortable SERVER
// / PLAYERS / PING / GAME TYPE / MAP heads, the filter row, the list box and
// the "n/m  k PLAYERS ONLINE" footer. `extract_main_menu_layout.py`
// flattens it into `main-menu-layout.json` and this paints it leaf by leaf
// the way `skirmish.js` paints Instant Battle — the rectangles, the plates,
// the faces and the strings are the shipped files, and the page's own CSS is
// the black field the canvas sits in.
//
// What fills it is the real game's internet servers, read from the stats
// site (`server-list.js`, the endpoint its landing page reads), drawn row by
// row the way BF1942.exe builds `Join/Internet/InternetServerList`: the
// icon cells, the "> " before the name, the columns and the khaki text
// (`multiplay-layout.js`, "the server rows"). The room server's own rooms
// (`GET /netcode/rooms`) follow them when it answers.
//
// Three things in the shipped page are not drawn. The PunkBuster badge and
// the GameSpy logo name services that are not running here, and drawing them
// would be a claim, not a decoration. Nor are the filters' side panels. The
// rest of the page is the file's; the per-column filter boxes take typing
// and filter the list the way the game does (`multiplay-layout.js`, "the
// filters").
//
// JOIN and a row's double click on a server open its bf1942:// link, the
// one the stats site's join buttons use, which starts the installed game; on
// a room they go to `../map.html?room=<code>&name=`. CREATE GAME swaps in
// `menu/CreateGameMenu` and starts a room on the level picked there.
//
// The pieces: `server-list.js` polls the stats API, `lobby.js` the room
// server, `create-game.js` is the CREATE GAME dialog, `multiplay-layout.js`
// says what of the shipped pages is drawn and how a row is; this is the
// list and the screen.

import {
  drawBitmapText, elementVisible, inRect, measureText, paintElement, rgb,
} from './menu-screen.js';
import { beginStage, pointerToVirtual } from './stage.js';
import { createMenuPack } from './menu-pack.js';
import { createNavStrip } from './nav-strip.js';
import { createLobby } from './lobby.js';
import { asciiUpper, createServerList } from './server-list.js';
import { createGameDialog } from './create-game.js';
import {
  ALERT, CLIP_MARGIN, COLUMN_X, COLUMNS, DRAWER, FILTER_STRIP, FOOTER_Y, STRIP_INERT, THUMB_INSET,
  ICON_CELLS, ICON_SIZE, MASTER_DOWN, NAME_PREFIX, NOT_OURS, ROW_COLOR, ROW_INSET,
  SIDE_PANEL_X, SORT_ARROW, TEXT_COLUMNS, dedicatedIcon, filterInvalid, mentions, modIcon,
  overlaps, passesFilters, flagEmoji, locationText, LOCATION_LABEL,
  rowGeometry,
} from './multiplay-layout.js';
import { loadMods, menuLevels, servable, stored, treeOf, VANILLA } from '../mods.js';
import { loadHudPaths, hudPaths as plainHudPaths } from '../hud-pack.js';

/**
 * @param {object} options
 * @param {HTMLCanvasElement} options.canvas
 * @param {string} [options.root]   the viewer root from the mounting page
 * @param {URLSearchParams} [options.params]
 * @param {() => (string|null)} [options.playerName] the current browser identity
 * @param {(url: string) => void} [options.onStart]  JOIN / START INTERNET
 * @param {(text: string) => void} [options.onStatus]
 * @param {Array} [options.tabs]    the nav strip's rows (see nav-strip.js)
 * @param {(id: string) => void} [options.onTab]
 */
export function createMultiplayScreen({
  canvas,
  root = '../',
  params = new URLSearchParams(location.search),
  playerName = () => null,
  onStart = url => { location.href = url; },
  onStatus = () => {},
  tabs = null,
  onTab = () => {},
} = {}) {
  const qs = params;
  const bust = () => (qs.has('nocache') ? `?t=${Date.now()}` : '');
  const SCRATCH_PACK = qs.get('pack');
  let hudPaths = plainHudPaths('bf1942', null, { root });
  const packUrl = rel => (SCRATCH_PACK ? `${SCRATCH_PACK}/${rel}` : hudPaths.menuUrl(rel));

  const ctx = canvas.getContext('2d');
  const pack = createMenuPack({ url: packUrl, bust, onImage: () => paintSoon() });

  let layout = null;
  let strip = null;
  let levels = [];          // the level records CREATE GAME picks from
  let hover = null;

  const state = {
    index: 0,          // the selected row
    scroll: 0,
    sort: 0,           // the column the list is sorted by, 0 = none
    asc: true,
    create: null,      // the CREATE GAME dialog's own state, or null
    filters: {},       // what is typed in each filter box, by its variable
    editing: null,     // the filter box that has the keyboard, or null
    get name() { return playerName(); },
    rosterScrollAxis: 0,
    rosterScrollAllies: 0,
  };

  // The dialog's level thumbnail rides the same slot the file gives it.
  pack.env.thumbnail = () => thumbnailOf(state.create?.level);

  function thumbnailOf(level) {
    if (level?.thumbnail) return pack.ready(pack.image(packUrl(level.thumbnail)));
    if (level?.previewBg) return pack.ready(pack.image(`${MAPS}/${level.previewBg}`));
    return null;
  }

  let MAPS = `${root}maps`;

  // --- the lobby and the dialog ----------------------------------------------

  function polled() {
    onStatus('');
    const count = sorted().length;
    state.index = Math.min(state.index, Math.max(0, count - 1));
    state.scroll = Math.min(state.scroll, Math.max(0, count - visibleRows()));
    paintSoon();
  }

  const servers = createServerList({ onPolled: polled });

  const lobby = createLobby({
    decorate: row => decorate(row),
    onPolled: () => {
      // A room server that goes away under an open CREATE GAME takes the
      // dialog with it, rather than leaving a START that cannot work.
      if (state.create && !online()) dialog.close();
      polled();
    },
  });

  /** Whether the room server answered the last time this asked
   *  (`lobby.js`). */
  const online = () => lobby.online();

  const dialog = createGameDialog({
    ctx, pack, state, root, onStart,
    get layout() { return layout; },
    get levels() { return levels; },
    // A level's report (its `scene.json`), for the game types it offers.
    report: level => (level?.report ? pack.json(`${MAPS}/${level.report}`).catch(() => null)
      : Promise.resolve(null)),
    online,
    serverFull: () => lobby.full,
    page: name => page(name),
    paintPage: (name, table, skip) => paintPage(name, table, skip),
    thumbnailOf,
    paint: () => paint(),
    paintSoon: () => paintSoon(),
  });

  // --- the variable table ----------------------------------------------------

  /** What the page's `CullNode` conditions read: the file's own values with
   *  the live ones written over them. The sort arrows, the PunkBuster tick
   *  and the server-info drawer are all gated on variables in here. */
  function vars() {
    const list = rows();
    const table = { ...(layout.variables || {}) };
    table[SORT_ARROW] = state.sort;
    for (const [i, column] of COLUMNS.entries()) {
      table[column.asc] = state.sort === i + 1 ? state.asc : true;
    }
    // Shown of all, as the game counts them; the players are everyone's.
    table['Join/NumServers'] = sorted().length;
    table['Join/TotServers'] = list.length;
    table['Join/NumPlayers'] = list.reduce((n, r) => n + (r.players || 0), 0);
    // The bar under the list is the engine's own readout of the highlighted
    // server: name, address, ping. A room's address is its code (what a
    // player types to get in). Neither has a ping this page can take, and
    // an empty slot is not drawn.
    const row = sorted()[state.index];
    table['ServerInfo/ServerInfoName'] = row ? row.name : '';
    table['ServerInfo/ServerIpPort'] = row ? row.address : '';
    // The ping slot says where the server is (see the PING column), cut to
    // the room the slot has before it would run into the address.
    table['ServerInfo/ServerPing'] = row?.kind === 'server' ? placeText(row) : '';
    return table;
  }

  // --- geometry off the page -------------------------------------------------

  const page = name => layout.pages[name]?.elements || [];
  const byKey = (name, key) => page(name).find(el => el.key === key);

  /** The leaves of `menu/InternetMenu` this front end does not draw: the
   *  two side panels, the filter strip, the SERVER INFO drawer and the
   *  badges above. A pointer region left over one of them goes too — what
   *  is not drawn must not be clickable — which is why this is a set built
   *  once rather than a predicate over one element. */
  let skip = null;
  function notOurs(el) {
    if (skip) return skip.has(el);
    skip = new Set();
    for (const leaf of page('internet')) {
      if (NOT_OURS.has(leaf.texture)
          || leaf.rect[0] >= SIDE_PANEL_X
          || (leaf.rect[1] >= FILTER_STRIP[0] && leaf.rect[1] < FILTER_STRIP[1]
              && STRIP_INERT.has(leaf.kind))
          || leaf.rect[1] > FOOTER_Y
          || mentions(leaf.when, DRAWER)) {
        skip.add(leaf);
      }
    }
    const orphans = page('internet').filter(
      leaf => leaf.kind === 'hit' && !skip.has(leaf)
        && [...skip].some(gone => gone.kind !== 'hit' && overlaps(leaf.rect, gone.rect)));
    for (const orphan of orphans) skip.add(orphan);
    return skip.has(el);
  }

  const listBox = () => page('internet').find(
    el => el.kind === 'listbox' && el.data === 'Join/Internet/InternetServerList');

  /** The scroll track beside the list: the file's own tall, narrow quad
   *  between the two arrows, `Join/ScrollbarHeight - 23` high. Found the
   *  way `menu-screen.js` finds the level list's — by shape, inside the
   *  box — rather than by index. */
  function trackRect() {
    const box = listBox();
    if (!box) return null;
    const [bx, , bw] = box.rect;
    return page('internet').find(el => el.kind === 'fill' && el.rect[3] > 40
      && el.rect[2] < 20 && el.rect[0] > bx && el.rect[0] < bx + bw)?.rect ?? null;
  }

  /** Where the engine draws the rows (`rowGeometry`): the first a row
   *  below the box's top, where the filter strip would be. */
  const geometry = () => rowGeometry(listBox());
  const visibleRows = () => (layout ? geometry().count : 1);

  // --- the rows ----------------------------------------------------------------

  /** A lobby room as a row. The room server names a level by its
   *  directory; the MAP column shows the level's own menu title. */
  function decorate(room) {
    const level = levels.find(l => l.map?.toLowerCase() === String(room.level).toLowerCase()
                                || l.dir?.toLowerCase() === String(room.level).toLowerCase());
    return {
      kind: 'room', code: room.code, level: room.level,
      name: String(room.code), address: String(room.code),
      players: room.players || 0, max: room.max || 0, reserved: 0, ping: null,
      gameType: asciiUpper(room.mode), map: asciiUpper(level?.title || room.level),
    };
  }

  /** The internet servers, then this site's own rooms. */
  const rows = () => [...servers.servers, ...lobby.rooms];

  function sorted() {
    const list = rows().filter(row => passesFilters(row, state.filters));
    if (!state.sort) return list;
    const column = COLUMNS[state.sort - 1];
    const key = column.sort;
    const out = [...list].sort((a, b) => {
      const x = key(a), y = key(b);
      return typeof x === 'number' && typeof y === 'number'
        ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
    });
    return state.asc ? out : out.reverse();
  }

  function start() { servers.start(); lobby.start(); }
  function stop() {
    servers.stop();
    lobby.stop();
    dialog.stopCaret();
    stopEditing();
  }

  // --- the filter boxes --------------------------------------------------------

  /** The strip's five edit fields, each with the 0.8-alpha box it sits in
   *  (the box is what the pointer is tested against: the field's own rect
   *  runs below it). */
  let filterFields = null;
  function fields() {
    if (filterFields) return filterFields;
    const strip = page('internet').filter(el => el.rect[1] >= FILTER_STRIP[0]
                                               && el.rect[1] < FILTER_STRIP[1]);
    filterFields = strip.filter(el => el.kind === 'edit').map(field => ({
      field,
      box: strip.find(el => el.kind === 'fill' && overlaps(el.rect, field.rect))?.rect
        ?? field.rect,
    }));
    return filterFields;
  }

  let blink = null;
  function startEditing(name) {
    state.editing = name;
    if (blink === null) blink = setInterval(() => { if (state.editing) paint(); }, 500);
    paintSoon();
  }
  function stopEditing() {
    state.editing = null;
    if (blink !== null) clearInterval(blink);
    blink = null;
    paintSoon();
  }

  /** The list moved under the selection: keep it and the scroll in range. */
  function refiltered() {
    const count = sorted().length;
    state.index = Math.min(state.index, Math.max(0, count - 1));
    state.scroll = Math.min(state.scroll, Math.max(0, count - visibleRows()));
    paintSoon();
  }

  /** A key into the focused box. Tab moves along the strip; Enter and
   *  Escape let go of the keyboard. */
  function typeIntoFilter(event) {
    const name = state.editing;
    if (!name) return false;
    const { field } = fields().find(f => f.field.var === name) || {};
    const text = state.filters[name] || '';
    if (event.key === 'Backspace') {
      state.filters[name] = text.slice(0, -1);
      refiltered();
    } else if (event.key === 'Tab') {
      const all = fields();
      const at = all.findIndex(f => f.field.var === name);
      startEditing(all[(at + (event.shiftKey ? all.length - 1 : 1)) % all.length].field.var);
    } else if (event.key === 'Enter' || event.key === 'Escape') {
      stopEditing();
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
      if (text.length >= (field?.maxChars ?? 32)) return true;
      state.filters[name] = text + event.key;
      refiltered();
    } else {
      return false;
    }
    return true;
  }

  /** What is typed in each box, in the list's face, and the caret in the
   *  one that has the keyboard. Text wider than its box shows its end. A
   *  number the game would refuse is said in red. */
  function paintFilters() {
    const font = pack.env.font(listBox().font);
    if (!font) return;
    ctx.globalAlpha = 1;
    ctx.imageSmoothingEnabled = false;
    for (const { field, box } of fields()) {
      const name = field.var;
      let text = state.filters[name] || '';
      const room = box[0] + box[2] - field.rect[0] - 4;
      while (text && measureText(font, text) > room) text = text.slice(1);
      const x = Math.round(field.rect[0]);
      const y = box[1] + Math.round((box[3] - font.meta.lineHeight) / 2);
      drawBitmapText(ctx, font, pack.env.tint, text, x, y,
                     filterInvalid(name, state.filters[name]) ? ALERT : ROW_COLOR, true);
      if (state.editing === name && Math.floor(Date.now() / 500) % 2 === 0) {
        ctx.fillStyle = rgb(ROW_COLOR);
        ctx.fillRect(x + measureText(font, text) + 1, y, 1, font.meta.lineHeight);
      }
    }
  }

  // --- loading ---------------------------------------------------------------

  /** The levels CREATE GAME picks from: the same join `skirmish.js` makes —
   *  the game's own menu list narrowed to the levels this viewer has a scene
   *  for — because a room can only be started on a level the browser can
   *  draw. */
  function buildLevels(menuList, manifest) {
    const have = new Map(manifest.map(entry => [entry.name.toLowerCase(), entry]));
    const out = [];
    for (const level of menuList.levels || []) {
      const entry = have.get(level.dir) || have.get(level.level.toLowerCase());
      if (!entry) continue;
      out.push({ ...level, map: entry.name, title: level.title || entry.name, report: entry.report ?? null });
    }
    out.sort((a, b) => a.title.localeCompare(b.title));
    return out;
  }

  async function load() {
    const available = servable(await loadMods(), 'maps');
    const wanted = (qs.get('mod') || stored() || VANILLA.id).toLowerCase();
    const activeMod = available.find(mod => mod.id === wanted) || available[0];
    MAPS = qs.get('maps') || `${root}${activeMod.paths.maps}`;
    hudPaths = await loadHudPaths(treeOf(activeMod), { bust, root });

    layout = await pack.load(await pack.json(packUrl('main-menu-layout.json')));
    // The PING head over the location column (COLUMNS).
    for (const el of layout.pages.internet?.elements || []) {
      if (el.kind === 'text' && el.key === 'MULTIPLAYER_PING') el.text = LOCATION_LABEL;
    }
    const [menuList, manifest] = await Promise.all([
      pack.json(packUrl('menu-levels.json')).catch(() => ({ levels: [] })),
      pack.json(`${MAPS}/maps.json`).catch(() => []),
    ]);
    levels = menuLevels(activeMod, available, buildLevels(menuList, manifest));

    if (tabs) {
      strip = createNavStrip({ layout, env: pack.env, rows: tabs,
                               active: 'multiplay', onPick: onTab });
    }
    start();
    paint();
  }

  /** JOIN. A server opens its bf1942:// link, which hands the address to
   *  the installed game. A room's level travels with the code: a bare
   *  `map.html?room=`
   *  names no level, and `map.html` sends anything that names no level
   *  straight back here (its `MENU_URL` redirect), so the join would never
   *  be attempted. The room server's word still wins — the HELLO carries
   *  the room's own level and the page switches to it — this only gets the
   *  page as far as asking. */
  function join(row) {
    if (!row) return;
    if (row.kind === 'server') {
      if (row.joinLink) onStart(row.joinLink);
      return;
    }
    const args = new URLSearchParams({ room: row.code });
    if (state.name) args.set('name', state.name);
    if (row.level) args.set('map', row.level);
    onStart(`${root}map.html?${args}`);
  }

  // --- painting --------------------------------------------------------------

  let pending = false;
  function paintSoon() {
    if (pending || !layout) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; paint(); });
  }

  function paintPage(name, table, skip = null) {
    for (const el of page(name)) {
      if (skip?.(el)) continue;
      if (!elementVisible(el, table)) continue;
      paintElement(ctx, el, layout, state, pack.env);
    }
  }

  /** The rows. The one part of the screen no file holds: the engine
   *  builds each from a server's GameSpy reply, and this builds them the
   *  same way from the stats API's copy of it — the same cells, at the
   *  same places, in the same colour (`multiplay-layout.js`). The list has
   *  no hover state of its own, so none is drawn. */
  function paintRows() {
    const box = listBox();
    const font = pack.env.font(box.font);
    const geo = geometry();
    const left = box.rect[0] + ROW_INSET;
    const list = sorted();
    for (let i = 0; i < geo.count; i++) {
      const index = state.scroll + i;
      const row = list[index];
      if (!row) break;
      const baseline = geo.baseline(i);
      if (index === state.index) {
        const [sx, sy, sw, sh] = geo.select(i);
        ctx.globalAlpha = box.select[3];
        ctx.fillStyle = rgb(box.select);
        ctx.fillRect(sx, sy, sw, sh);
      }
      ctx.globalAlpha = 1;
      ctx.imageSmoothingEnabled = false;
      for (const [cell, name] of Object.entries(rowIcons(row))) {
        const image = name && pack.env.texture(name);
        if (!image) continue;
        const [, x, y] = ICON_CELLS[cell];
        ctx.drawImage(image, left + x, baseline - y, ICON_SIZE, ICON_SIZE);
      }
      if (!font) continue;
      for (const [c, column] of COLUMNS.entries()) {
        const at = TEXT_COLUMNS[c];
        if (c === 2) {
          paintLocation(font, row, left + COLUMN_X[at], baseline);
          continue;
        }
        let text = String(column.value(row));
        if (c === 0) text = NAME_PREFIX + text;
        text = clipped(font, text, COLUMN_X[at + 1] - COLUMN_X[at] - CLIP_MARGIN);
        drawBitmapText(ctx, font, pack.env.tint, text, left + COLUMN_X[at],
                       baseline - font.meta.baseline, ROW_COLOR, true);
      }
    }
    // An empty list with the stats API not answering says so, where the
    // rows would be.
    if (!list.length && font && servers.lastError) {
      ctx.globalAlpha = 1;
      drawBitmapText(ctx, font, pack.env.tint, MASTER_DOWN, left + COLUMN_X[TEXT_COLUMNS[0]],
                     geo.baseline(0) - font.meta.baseline, ALERT);
    }
    paintThumb(box, list.length);
    ctx.globalAlpha = 1;
  }

  /** The right panel: selected server dossier + dual-team rosters (AXIS / ALLIED). */
  function paintRosterPanel() {
    const list = sorted();
    const row = list[state.index];
    if (!row) return;

    const font = pack.env.font(listBox()?.font) || pack.env.font('standard6_latin');
    if (!font) return;

    const Px = 596, Py = 142, Pw = 176, Ph = 328;

    ctx.save();
    ctx.globalAlpha = 1;
    ctx.imageSmoothingEnabled = false;

    // Dark panel background with subtle border
    ctx.fillStyle = 'rgba(14, 18, 16, 0.92)';
    ctx.fillRect(Px, Py, Pw, Ph);
    ctx.strokeStyle = 'rgba(108, 114, 82, 0.55)';
    ctx.lineWidth = 1;
    ctx.strokeRect(Px + 0.5, Py + 0.5, Pw - 1, Ph - 1);

    if (row.kind === 'room') {
      ctx.fillStyle = 'rgba(46, 54, 40, 0.9)';
      ctx.fillRect(Px + 1, Py + 1, Pw - 2, 22);
      drawBitmapText(ctx, font, pack.env.tint, `ROOM ${row.code}`, Px + 6, Py + 6, [0.96, 0.94, 0.88], true);
      drawBitmapText(ctx, font, pack.env.tint, `LEVEL: ${row.map}`, Px + 6, Py + 32, ROW_COLOR, true);
      drawBitmapText(ctx, font, pack.env.tint, `MODE: ${row.gameType}`, Px + 6, Py + 48, ROW_COLOR, true);
      drawBitmapText(ctx, font, pack.env.tint, `PLAYERS: ${row.players}/${row.max}`, Px + 6, Py + 64, [0.96, 0.94, 0.88], true);
      ctx.restore();
      return;
    }

    // 1. Server Header
    ctx.fillStyle = 'rgba(24, 28, 24, 0.85)';
    ctx.fillRect(Px + 1, Py + 1, Pw - 2, 36);
    ctx.strokeStyle = 'rgba(108, 114, 82, 0.3)';
    ctx.beginPath();
    ctx.moveTo(Px + 1, Py + 37.5);
    ctx.lineTo(Px + Pw - 1, Py + 37.5);
    ctx.stroke();

    const srvName = fitText(row.name, Pw - 12);
    drawBitmapText(ctx, font, pack.env.tint, srvName, Px + 6, Py + 5, [0.96, 0.94, 0.88], true);

    let meta = `${row.country || '--'} · ${row.gameType || 'CONQUEST'}`;
    if (row.roundTimeRemain > 0) {
      const mm = Math.floor(row.roundTimeRemain / 60);
      const ss = String(row.roundTimeRemain % 60).padStart(2, '0');
      meta += ` · ${mm}:${ss}`;
    }
    drawBitmapText(ctx, font, pack.env.tint, fitText(meta, Pw - 12), Px + 6, Py + 20, ROW_COLOR, true);

    // 2. Dual Team Rosters
    const team1Label = row.teams?.find(t => t.index === 1)?.label?.toUpperCase() || 'AXIS';
    const team2Label = row.teams?.find(t => t.index === 2)?.label?.toUpperCase() || 'ALLIED';
    const tix1 = row.teams?.find(t => t.index === 1)?.tickets ?? (row.tickets1 >= 0 ? row.tickets1 : null);
    const tix2 = row.teams?.find(t => t.index === 2)?.tickets ?? (row.tickets2 >= 0 ? row.tickets2 : null);

    const players = row.playersList || [];
    let axisList = players.filter(p => p.team === 1).sort((a, b) => (b.score || 0) - (a.score || 0));
    let alliedList = players.filter(p => p.team === 2).sort((a, b) => (b.score || 0) - (a.score || 0));
    const unassigned = players.filter(p => p.team !== 1 && p.team !== 2).sort((a, b) => (b.score || 0) - (a.score || 0));
    if (unassigned.length > 0 && !axisList.length && !alliedList.length) {
      alliedList = unassigned;
    }

    const boxH = 142;
    const drawTeam = (bAxis, boxTop, teamList, scrollVal) => {
      // Banner
      ctx.fillStyle = bAxis ? 'rgba(108, 38, 34, 0.92)' : 'rgba(36, 68, 102, 0.92)';
      ctx.fillRect(Px + 2, boxTop, Pw - 4, 16);

      const title = `${bAxis ? team1Label : team2Label} (${teamList.length})`;
      drawBitmapText(ctx, font, pack.env.tint, title, Px + 6, boxTop + 3, [0.96, 0.94, 0.88], true);

      const tix = bAxis ? tix1 : tix2;
      if (tix != null && tix >= 0) {
        const tixStr = `${tix} TIX`;
        const tw = measureText(font, tixStr);
        drawBitmapText(ctx, font, pack.env.tint, tixStr, Px + Pw - 8 - tw, boxTop + 3, [0.96, 0.90, 0.67], true);
      }

      // Column Header
      const colY = boxTop + 17;
      ctx.fillStyle = 'rgba(0, 0, 0, 0.4)';
      ctx.fillRect(Px + 2, colY, Pw - 4, 12);
      drawBitmapText(ctx, font, pack.env.tint, 'SOLDIER', Px + 6, colY + 2, [0.55, 0.58, 0.48], true);
      drawBitmapText(ctx, font, pack.env.tint, 'SCR', Px + Pw - 74, colY + 2, [0.55, 0.58, 0.48], true);
      drawBitmapText(ctx, font, pack.env.tint, 'K', Px + Pw - 52, colY + 2, [0.55, 0.58, 0.48], true);
      drawBitmapText(ctx, font, pack.env.tint, 'D', Px + Pw - 36, colY + 2, [0.55, 0.58, 0.48], true);
      drawBitmapText(ctx, font, pack.env.tint, 'PNG', Px + Pw - 20, colY + 2, [0.55, 0.58, 0.48], true);

      // Player Rows
      const listTop = colY + 13;
      const listH = boxH - (listTop - boxTop) - 2;
      const maxVis = Math.max(1, Math.floor(listH / 13));

      if (!teamList.length) {
        drawBitmapText(ctx, font, pack.env.tint, 'EMPTY', Px + Math.round((Pw - measureText(font, 'EMPTY')) / 2), listTop + 18, [0.45, 0.48, 0.42], true);
        return;
      }

      const maxStart = Math.max(0, teamList.length - maxVis);
      const s0 = Math.min(maxStart, Math.max(0, scrollVal));
      for (let r = 0; r < maxVis && (s0 + r) < teamList.length; r++) {
        const pl = teamList[s0 + r];
        const ry = listTop + r * 13;
        if (r % 2 === 1) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.03)';
          ctx.fillRect(Px + 2, ry, Pw - 4, 12);
        }
        const dispName = fitText(pl.name + (pl.isAiBot ? ' [AI]' : ''), 82);
        const nameInk = pl.isAiBot ? [0.6, 0.6, 0.55] : [0.88, 0.88, 0.82];
        drawBitmapText(ctx, font, pack.env.tint, dispName, Px + 6, ry + 2, nameInk, true);

        const scr = String(pl.score ?? 0);
        drawBitmapText(ctx, font, pack.env.tint, scr, Px + Pw - 74, ry + 2, [0.94, 0.88, 0.60], true);

        const k = String(pl.kills ?? 0);
        drawBitmapText(ctx, font, pack.env.tint, k, Px + Pw - 52, ry + 2, [0.88, 0.88, 0.82], true);

        const d = String(pl.deaths ?? 0);
        drawBitmapText(ctx, font, pack.env.tint, d, Px + Pw - 36, ry + 2, [0.65, 0.65, 0.60], true);

        const png = pl.ping > 0 ? String(pl.ping) : '—';
        drawBitmapText(ctx, font, pack.env.tint, png, Px + Pw - 20, ry + 2, [0.65, 0.65, 0.60], true);
      }
    };

    drawTeam(true, Py + 41, axisList, state.rosterScrollAxis || 0);
    drawTeam(false, Py + 185, alliedList, state.rosterScrollAllies || 0);

    ctx.restore();
  }

  /** The bar's location: "Country, Region", or the country alone when both
   *  will not fit the slot's room, cut only as a last resort. */
  function placeText(row) {
    const ROOM = 80;
    const font = pack.env.font(listBox()?.font);
    const full = locationText(row);
    if (!font || measureText(font, full) <= ROOM) return full;
    return fitText(locationText({ country: row.country }), ROOM);
  }

  /** As much of `text` as fits in `width` px of the list's face. */
  function fitText(text, width) {
    const font = pack.env.font(listBox()?.font);
    if (!font) return text;
    let out = text;
    while (out && measureText(font, out) > width) out = out.slice(0, -1);
    return out;
  }

  /** The location cell: the country's flag in the system's emoji face, as
   *  the landing page draws it, then its code in the list's own face. */
  function paintLocation(font, row, x, baseline) {
    if (!row.country) return;
    const flag = flagEmoji(row.country);
    let pen = x;
    if (flag) {
      ctx.save();
      ctx.font = '11px "Noto Color Emoji", "Apple Color Emoji", "Segoe UI Emoji", sans-serif';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(flag, pen, baseline + 1);
      pen += Math.ceil(ctx.measureText(flag).width) + 2;
      ctx.restore();
    }
    drawBitmapText(ctx, font, pack.env.tint, row.country, pen,
                   baseline - font.meta.baseline, ROW_COLOR);
  }

  /** A row's icon cells by name; a room has none. */
  function rowIcons(row) {
    if (row.kind !== 'server') return {};
    return {
      mod: modIcon(row.gameId, layout.modBadges),
      password: row.password ? 'menu_icon_password_16x16' : null,
      dedicated: dedicatedIcon(row.dedicated, row.status),
      pure: row.pure ? 'menu_icon_pure_16x16' : null,
      punkbuster: row.punkbuster ? 'menu_icon_punkb_16x16' : null,
    };
  }

  /** As much of `text` as the engine draws in `limit` px: glyphs until the
   *  pen has passed the limit, the one that crosses it included. */
  function clipped(font, text, limit) {
    let pen = 0;
    let out = '';
    for (const ch of text) {
      if (pen > limit) break;
      out += ch;
      pen += measureText(font, ch);
    }
    return out;
  }

  function paintThumb(box, count) {
    const track = trackRect();
    const rows = visibleRows();
    if (!track || count <= rows) return;
    const [ix, iy] = THUMB_INSET;
    const span = track[3] - 2 * iy;
    const size = Math.max(0.08, rows / count);
    const offset = (state.scroll / (count - rows)) * (1 - size);
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(track[0] + ix, track[1] + iy + offset * span,
                 box.scrollbarWidth ?? 6, size * span);
  }

  function paint() {
    if (!layout) return;
    if (!beginStage(canvas, ctx, layout.virtual)) return;

    const table = vars();
    pack.values = table;
    pack.env.hover = hover;
    paintPage('background', table);
    if (state.create) {
      dialog.paint(table);
    } else {
      paintPage('internet', table, el => notOurs(el)
        || (el.var?.startsWith('ServerInfo/') && !table[el.var]));
      paintFilters();
      paintRows();
      paintRosterPanel();
      // The JOIN button only — the rest of `menu/InternetNavigation` is
      // REFRESH, STOP and the four filter and favourite buttons, none of
      // which this site answers for (the lobby refreshes itself).
      // JOIN goes with the rows. With none — an empty lobby, or a room
      // server that is not answering — there is nothing for it to do.
      if (sorted().length) paintPage('internetNav', table, el => el.rect[1] < FOOTER_Y);
    }
    strip?.paint(ctx);
    ctx.globalAlpha = 1;
  }

  const observer = new ResizeObserver(() => paint());
  observer.observe(canvas);

  // --- input -----------------------------------------------------------------

  function at(event) {
    return pointerToVirtual(canvas, event, layout.virtual);
  }

  const joinButton = () => page('internetNav').find(
    el => el.kind === 'button' && el.calls?.includes('Join/Internet/JoinInternetGame'));

  /** What the pointer is over. The dialog is modal: while it is up nothing
   *  behind it is live, which is what the engine's own page layers do. */
  function hitTest(x, y) {
    if (state.create) return dialog.hitTest(x, y);
    const navHit = strip?.hover(x, y);
    if (navHit) return navHit;
    if (x >= 596 && x <= 772 && y >= 142 && y <= 470) {
      return { kind: 'roster', side: y < 326 ? 'axis' : 'allies' };
    }
    const geo = geometry();
    for (let i = 0; i < geo.count; i++) {
      if (!inRect(geo.select(i), x, y)) continue;
      const index = state.scroll + i;
      return index < sorted().length ? { kind: 'row', index } : null;
    }
    for (const { field, box } of fields()) {
      if (inRect(box, x, y)) return { kind: 'filter', name: field.var };
    }
    const table = vars();
    for (const el of page('internet')) {
      if (notOurs(el) || !elementVisible(el, table) || !inRect(el.rect, x, y)) continue;
      const column = COLUMNS.findIndex(c => el.calls?.includes(c.call));
      if (el.kind === 'hit' && column >= 0) return { kind: 'sort', column: column + 1 };
      if (el.kind === 'button' && el.texture?.includes('scrollpil')) {
        return { kind: 'button', action: 'scroll',
                 by: el.texture.includes('upp') ? -1 : 1, rect: el.rect };
      }
    }
    const go = joinButton();
    if (go && sorted().length && inRect(go.rect, x, y)) {
      return { kind: 'button', action: 'join', rect: go.rect };
    }
    return null;
  }

  function scrollBy(by) {
    const max = Math.max(0, sorted().length - visibleRows());
    state.scroll = Math.min(max, Math.max(0, state.scroll + by));
    paintSoon();
  }

  canvas.addEventListener('pointermove', event => {
    if (!layout) return;
    const [x, y] = at(event);
    const next = hitTest(x, y);
    const changed = JSON.stringify(next) !== JSON.stringify(hover);
    hover = next;
    canvas.style.cursor = next && next.kind !== 'modal' ? 'pointer' : 'default';
    if (changed) paintSoon();
  });

  canvas.addEventListener('pointerleave', () => { hover = null; paintSoon(); });

  canvas.addEventListener('click', event => {
    if (!layout) return;
    const [x, y] = at(event);
    canvas.focus();
    const hit = hitTest(x, y);
    if (!hit) {
      // Outside everything, with the dialog up, is the way back out of it.
      if (state.create) dialog.close();
      if (state.editing) stopEditing();
      return;
    }
    // While the dialog is up every hit is the dialog's (it is modal).
    if (state.create) { dialog.click(hit); return; }
    if (hit.kind === 'filter') { startEditing(hit.name); return; }
    if (state.editing) stopEditing();
    if (hit.action === 'nav') strip.click(x, y);
    else if (hit.kind === 'row') { state.index = hit.index; paintSoon(); }
    else if (hit.kind === 'sort') {
      state.asc = state.sort === hit.column ? !state.asc : true;
      state.sort = hit.column;
      paintSoon();
    } else if (hit.action === 'scroll') scrollBy(hit.by);
    else if (hit.action === 'join') join(sorted()[state.index]);
  });

  canvas.addEventListener('dblclick', event => {
    if (!layout || state.create) return;
    const [x, y] = at(event);
    // The list box's own "Select action" is `Join/Internet/JoinInternetGame`.
    const hit = hitTest(x, y);
    if (hit?.kind === 'row') join(sorted()[hit.index]);
  });

  canvas.addEventListener('wheel', event => {
    if (!layout) return;
    event.preventDefault();
    const [x, y] = at(event);
    if (x >= 596 && x <= 772 && y >= 142 && y <= 470) {
      const step = Math.sign(event.deltaY) * 2;
      if (y < 326) {
        state.rosterScrollAxis = Math.max(0, (state.rosterScrollAxis || 0) + step);
      } else {
        state.rosterScrollAllies = Math.max(0, (state.rosterScrollAllies || 0) + step);
      }
      paintSoon();
      return;
    }
    scrollBy(Math.sign(event.deltaY));
  }, { passive: false });

  function keydown(event) {
    if (!layout) return false;
    if (state.create) return dialog.keydown(event);
    if (typeIntoFilter(event)) return true;
    const count = sorted().length;
    if (event.key === 'ArrowDown') { select(state.index + 1); return true; }
    if (event.key === 'ArrowUp') { select(state.index - 1); return true; }
    if (event.key === 'Enter' && count) { join(sorted()[state.index]); return true; }
    return false;
  }

  function select(index) {
    const count = sorted().length;
    if (!count) return;
    state.index = Math.min(count - 1, Math.max(0, index));
    const rows = visibleRows();
    if (state.index < state.scroll) state.scroll = state.index;
    else if (state.index >= state.scroll + rows) state.scroll = state.index - rows + 1;
    paintSoon();
  }

  return {
    load,
    paint,
    paintSoon,
    keydown,
    start,
    stop,
    select,
    openCreate: () => dialog.open(),
    closeCreate: () => dialog.close(),
    createRoom: () => dialog.createRoom(),
    get online() { return online(); },
    get codeOk() { return dialog.codeOk(); },
    join: () => join(sorted()[state.index]),
    get state() { return state; },
    get rows() { return sorted(); },
    setFilter(name, text) { state.filters[name] = text; refiltered(); },
    get rooms() { return lobby.rooms; },
    get servers() { return servers; },
    get levels() { return levels; },
    get strip() { return strip; },
  };
}
