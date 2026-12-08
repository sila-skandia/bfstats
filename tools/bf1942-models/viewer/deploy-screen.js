// The deploy screen: the game's spawn screen over the M map (the kit column,
// the dimmed map with its spawn rings, the footer buttons), its chosen side,
// flag, group and kit, the BfMap zoom it eases through, and the painting of
// the game's own `spawn-layout.json` with its bitmap fonts. Lifted out of
// map.html (features/vehicle-instance-refactor Part 2); the flow that opens
// and commits it is `spawning.js`.

import { kitPhotoSprite, spriteState } from './kit-icon.js';
import { drawBitmapText, measureBitmapText } from './bitmap-text.js';
import { respawnPlateLabel } from './spawn-timer.js';
import { TIME_DEFAULT } from './hud.js';

/**
 * Built once by the page, where this code used to sit. `page` hands in
 * what it reads of the rest of the page, as getters (a binding the page
 * reassigns is read live):
 * `bfmap`, `bust`, `cameraHeading`, `deployHoverBtn`, `deployHoverVar`,
 * `deployKit`, `deployRejoin`, `deployTeamId`, `drawFullMap`,
 * `feedTicketVars`, `fullmapBox`, `fullmapCanvas`, `hudPack`, `hudPaths`, `respawnHud`,
 * `bots`, `roomClient`, `world`, `KIT_ROW_KEYS`, `KIT_ACTIVE_ROW_KEYS`, `kitLoadout`, `kitRowLabelFor`,
 * `kitActiveLabelFor`, `loadouts`, `loadoutsLoad`,
 * `scoreFromSpawn`, `setScoreboard`, `sprite`, `teamNation`,
 * `updateKitAriaLabels`, `worldReady`.
 */
export function createDeployScreen(page) {
  const deployScreen = {};

  // --- the deploy screen ------------------------------------------------------
  //
  // The game never drops a joining player straight into the world: the round
  // opens on its spawn screen, and this is that screen — the kit column on the
  // left, the dimmed map with its spawn rings on the right, footer buttons
  // underneath (SUICIDE/SCORE BOARD/RESUME when alive, CLOSE/SCORE BOARD/DONE
  // when dead). Same canvas, same projection as the M map;
  // `.deploy` on #fullmap is the whole of the state, and `toggleFullMap(false)`
  // strips it on any close. The column is the game's, row for row, and so is
  // what a row means: `deployKit` is read at spawn by `weaponTemplateFor`,
  // which resolves the row through the level's `game.setKit` binding to the
  // kit's primary weapon (`kitLoadout`, above).
  const deployChrome = document.getElementById('deploy-chrome');
  const fullmapFrame = page.fullmapBox.querySelector('.fm-map-frame');
  const deployTabs = [...page.fullmapBox.querySelectorAll('.fm-tab')];

  // The rows in the game's order; the index is its `Kit/SelectedKit`, which
  // is the `game.setKit <team> <slot>` slot the level binds a kit to. The
  // first five are vanilla's rows, named by their class. Desert Combat's
  // column has a sixth (its `BfSelectButtonNode` rows run `Index` 0..5 and
  // its levels bind slots 0..5), which has no vanilla class to be named by.
  const KITS = ['scout', 'assault', 'antitank', 'medic', 'engineer', 'slot5'];

  // The page carries a button per vanilla row; a row beyond them gets its
  // own here, hidden until a layout puts a row under it (`layoutDeploy`).
  // Built before `spawning.js` wires the rows, so it is wired with the rest.
  const deployKitHits = [...page.fullmapBox.querySelectorAll('.fm-kit')];
  for (const kit of KITS.slice(deployKitHits.length)) {
    const hit = document.createElement('button');
    hit.type = 'button';
    hit.className = 'fm-hit fm-kit';
    hit.dataset.kit = kit;
    hit.tabIndex = -1;
    hit.setAttribute('aria-label', `Kit ${KITS.indexOf(kit) + 1}`);
    hit.style.display = 'none';
    deployKitHits.at(-1).after(hit);
    deployKitHits.push(hit);
  }
  // The `BfSelectButtonNode` row under the pointer, by its `Index`: the node
  // tracks that itself (its update, 0x007da2d0) rather than through a
  // `Kit/MouseOver/*` variable the way vanilla's rows do.
  let deploySelectHover = null;
  for (const hit of deployKitHits) {
    const slot = KITS.indexOf(hit.dataset.kit);
    hit.addEventListener('pointerenter', () => { deploySelectHover = slot; paintDeploySoon(); });
    hit.addEventListener('pointerleave', () => {
      if (deploySelectHover === slot) deploySelectHover = null;
      paintDeploySoon();
    });
  }
  const deploySuicideBtn = document.getElementById('deploy-suicide');
  const deployScoreBtn = document.getElementById('deploy-score');
  const deployResumeBtn = document.getElementById('deploy-resume');

  // --- the open/close animation ------------------------------------------------
  //
  // The spawn map is the HUD minimap in the engine: one BfMap object, and
  // showing the deploy screen eases its zoom fraction z toward 1 as
  //   z += (target - z) * (1 - exp(-9*dt))
  // (BfMap__animate 0x00468fb0; ledger MMAP-1 — pure exponential, ~0.11 s time
  // constant, which is why the whole move reads in about 0.3 s). While z runs,
  // the map quad interpolates from the closed minimap's (620,30) 175x175 to the
  // spawn map's measured (280,33) 512x512 (MEME-13), and the displayed rotation
  // is (1 - z) x the heading (MMAP-2): the art enters turned with the camera
  // and settles north-up, while the quad's own edge stays axis-aligned — the
  // capture's grid is visibly tilted inside a vertical-edged pane. On the way
  // down everything runs in reverse, back onto the minimap corner. The engine
  // fades the open-map quad by the same easing (MEME-10's +0x4c), which here is
  // the pane's opacity: it comes up from nothing because the viewer's pane is
  // not the always-visible minimap widget the game starts from.
  const BFMAP_EASE_RATE = 9;
  const BFMAP_CLOSED_RECT = [620, 30, 175, 175];
  // The chrome is plain CullNode visibility (MEME-4) — the capture pops it in
  // fully formed about 0.13 s after the pane starts moving, which is z crossing
  // 0.7 (1 - exp(-9*0.134) ~= 0.7). `.deploy-ready` is that threshold.
  const BFMAP_CHROME_Z = 0.7;

  deployScreen.deployZ = 0;        // the eased zoom fraction: 0 minimap, 1 spawn map
  deployScreen.deployZTarget = 0;  // where BfMap__animate is easing it
  /** Ease the map open; `fresh` when the pane was hidden (reopening mid-close
   *  just flips the target). */
  deployScreen.easeOpen = fresh => {
    if (fresh) deployScreen.deployZ = 0;
    deployScreen.deployZTarget = 1;
  };
  deployScreen.easeClose = () => { deployScreen.deployZTarget = 0; };

  function deployTransitionActive() {
    return deployScreen.deployZ !== deployScreen.deployZTarget;
  }

  /** One tick of the ease, then the pane rewritten from it. Runs from the
   *  frame loop; a no-op once the fraction has landed on its target. */
  function deployAnimate(dt) {
    if (deployScreen.deployZ === deployScreen.deployZTarget) return;
    deployScreen.deployZ += (deployScreen.deployZTarget - deployScreen.deployZ) * (1 - Math.exp(-BFMAP_EASE_RATE * dt));
    if (Math.abs(deployScreen.deployZTarget - deployScreen.deployZ) < 0.001) deployScreen.deployZ = deployScreen.deployZTarget;
    applyDeployFrame();
    if (deployScreen.deployZ === 0 && deployScreen.deployZTarget === 0) finishDeployClose();
  }

  /** Landed back on the minimap corner: gone for real, exactly what the
   *  instant close used to do — chrome stripped so a level switch or a plain
   *  Escape can never leave the screen armed behind a hidden overlay. */
  function finishDeployClose() {
    if (page.scoreFromSpawn) page.setScoreboard(false);
    page.fullmapBox.hidden = true;
    page.fullmapBox.classList.remove('deploy', 'deploy-ready');
    // A hidden button gets no pointerleave.
    deploySelectHover = null;
    fullmapFrame.removeAttribute('style');
    page.fullmapCanvas.style.transform = '';
  }

  /** The pane this tick: the interpolated rect, the game's (1 - z) x heading
   *  content rotation — negated so the closed map reads with the camera's
   *  forward up — over-scaled by the square's cover factor so the turned art
   *  never shows a corner gap, and the fade. Flips the chrome on past the
   *  threshold. */
  function applyDeployFrame() {
    const s = deployScale();
    const rect = spawnLayout.data?.map?.rect || [280, 33, 512, 512];
    const [x, y, w, h] = BFMAP_CLOSED_RECT.map((c, i) => c + (rect[i] - c) * deployScreen.deployZ);
    fullmapFrame.style.left = `${s.ox + x * s.sx}px`;
    fullmapFrame.style.top = `${s.oy + y * s.sy}px`;
    fullmapFrame.style.width = `${w * s.sx}px`;
    fullmapFrame.style.height = `${h * s.sy}px`;
    fullmapFrame.style.opacity = deployScreen.deployZ.toFixed(3);
    // `bfmap.rotation` is that law with the static byte honoured: north-up all
    // the way under the shipped `game.setStaticMinimap 1`, turned in with the
    // camera under 0 (the profile the reference capture was recorded with).
    const theta = page.bfmap.rotation(deployScreen.deployZ, page.cameraHeading());
    const cover = Math.abs(Math.cos(theta)) + Math.abs(Math.sin(theta));
    page.fullmapCanvas.style.transform = `rotate(${theta}rad) scale(${cover.toFixed(4)})`;
    // The threshold only arms on the way up: a close strips the chrome in the
    // same breath that flips the target, exactly like the game's culls flip.
    page.fullmapBox.classList.toggle('deploy-ready',
      deployScreen.deployZTarget === 1 && deployScreen.deployZ >= BFMAP_CHROME_Z);
  }

  /** Which photograph a kit row shows: the level's own kit for this row and
   *  team, through `_shared/loadouts.json`'s `kitIcon.icon` (`setKitIcon`'s raw
   *  path -- `kit-icon.js` handles the casing, the extension and the
   *  directory-qualified name a nation collision earns it) resolved against
   *  the pack's sprites, mod's own first. Falls back to the vanilla-table
   *  guess below whenever the loadout, the icon field or the sprite itself is
   *  not there -- a mod whose pack has not caught up, or a level
   *  `_shared/loadouts.json` does not know. Null while that cannot be told
   *  yet (`kitPhotoSprite`), which the painter draws as a row still loading,
   *  as it does a named sprite that has not arrived. The theatre variants in
   *  that fallback exist only where the game drew them: Japanese assault and
   *  engineer, Soviet and Canadian assault; everything else is the plain
   *  allies/axis picture. */
  function kitPhoto(role, nation, team) {
    watchLoadouts();
    const { kit } = page.kitLoadout(team, role);
    const icon = loadoutsSettled
      ? (kit && page.loadouts?.kits?.[kit]?.kitIcon?.icon) || null : undefined;
    const variants = {
      jp: { assault: 'jap', engineer: 'jap' },
      rus: { assault: 'russian' },
      can: { assault: 'canadian' },
    };
    const side = variants[nation]?.[role] || (team === 1 ? 'axis' : 'allies');
    return kitPhotoSprite(icon, `icon_${role}_${side}_selected`, page.hudPack);
  }

  // `_shared/loadouts.json` in or given up on; until then a row's kit is
  // unknown, not absent. Watched from the first paint, not at construction:
  // the page builds this before the kit module the promise belongs to.
  let loadoutsSettled = false;
  let loadoutsWatched = false;
  function watchLoadouts() {
    if (loadoutsWatched) return;
    loadoutsWatched = true;
    Promise.resolve(page.loadoutsLoad).catch(() => {}).then(() => {
      loadoutsSettled = true;
      paintDeploySoon();
    });
  }

  function deployActive() {
    return !page.fullmapBox.hidden && page.fullmapBox.classList.contains('deploy');
  }

  // --- the layout and its fonts -----------------------------------------------
  //
  // `spawn-layout.json`: the spawn interface out of `menu/InGame`, flattened
  // to draw lists in 800x600 virtual units, each leaf with the CullNode
  // conditions the game evaluates before drawing it, and the bitmap fonts its
  // text nodes name. The atlases are white with the glyph as alpha; a tinted
  // copy is made per colour the layout asks for.
  const spawnLayout = { data: null, fonts: new Map(), pending: false };

  async function loadSpawnLayout() {
    let data;
    try {
      data = await fetch(`${page.hudPaths.url('spawn-layout.json')}${page.bust()}`).then(r => r.json());
    } catch (error) {
      console.warn('spawn layout unavailable', error);
      return;
    }
    // The round's time left (`menu/InGame` top 28, the ticket bar's middle
    // cell), another sibling top the game draws over this screen too; a file
    // written before `extract_spawn_layout.py` carried it gets vanilla's leaf
    // and its font from the same pack.
    if (data.groups?.tickets && !data.groups.time) data.groups.time = structuredClone(TIME_DEFAULT);
    for (const el of data.groups?.time?.elements ?? []) {
      if (el.font && !data.fontFiles?.[el.font]) {
        (data.fontFiles ??= {})[el.font] = { file: `fonts/${el.font}.png`, glyphs: `fonts/${el.font}.json` };
      }
    }
    spawnLayout.data = data;
    await Promise.all(Object.entries(data.fontFiles || {}).map(async ([id, entry]) => {
      const meta = await fetch(`${page.hudPaths.url(entry.glyphs)}${page.bust()}`).then(r => r.json());
      const img = new Image();
      await new Promise(resolve => {
        img.onload = resolve;
        img.onerror = resolve;
        img.src = `${page.hudPaths.url(entry.file)}${page.bust()}`;
      });
      spawnLayout.fonts.set(id, { meta, img, tinted: new Map() });
    }));
    if (deployActive()) layoutDeploy();
  }
  loadSpawnLayout();

  // --- the game's variables and conditions -------------------------------------

  /** The variable table the layout's conditions read: the file's defaults
   *  under this page's state. */
  function deployVars() {
    const vars = { ...(spawnLayout.data?.variables || {}) };
    vars['Kit/ShowKit'] = page.deployTeamId;
    vars['Kit/SelectedKit'] = Math.max(0, KITS.indexOf(page.deployKit));
    vars['Kit/IsAlive'] = page.deployRejoin;
    vars['ChangeTeam/ShowChangeTeam'] = true;
    page.feedTicketVars(vars);
    for (const k of Object.keys(vars)) if (k.startsWith('Kit/MouseOver/')) vars[k] = false;
    if (page.deployHoverVar) vars[page.deployHoverVar] = true;
    return vars;
  }

  function condOk(c, vars) {
    if (c.op === 'and') return c.terms.every(t => condOk(t, vars));
    if (c.op === 'or') return c.terms.some(t => condOk(t, vars));
    const v = vars[c.var];
    const want = (c.value && typeof c.value === 'object') ? vars[c.value.var] : c.value;
    switch (c.op) {
      case 'eq': return v === want || Number(v) === Number(want);
      case 'ne': return !(v === want || Number(v) === Number(want));
      case 'lt': return Number(v) < Number(want);
      case 'le': return Number(v) <= Number(want);
      // `gt`/`ge` come out of the extractor's own operand flip (`FLIP_CMP` in
      // extract_hud_layout.py) whenever the MemeFile puts the literal on the
      // left, e.g. `0 < Outside/OutsideTime`. Missing here they fell through to
      // the permissive default and drew a leaf that should have been culled --
      // the same bug fixed in hud.js's copy of this function. No group in
      // `spawn-layout.json` uses either today; they are implemented so this
      // evaluator and hud.js's stay the same function.
      case 'gt': return Number(v) > Number(want);
      case 'ge': return Number(v) >= Number(want);
      default: return true;
    }
  }

  const elementVisible = (el, vars) => (el.when || []).every(c => condOk(c, vars));

  /** The sprite a picture leaf shows: the variable pictures are the team's
   *  flag and the kit photographs, resolved for this level's nations. */
  function deployTexture(el, vars) {
    if (!el.var) return el.texture;
    const nation = page.teamNation(page.deployTeamId);
    if (el.var === 'ChangeTeam/AxisTeamFlag' || el.var === 'ChangeTeam/AlliedTeamFlag') {
      return `icon_flag_${nation}`;
    }
    const kit = /^Kit\/Icons\/KitIcon(\d)$/.exec(el.var);
    if (kit) return kitPhoto(KITS[Number(kit[1]) - 1], nation, page.deployTeamId);
    // Anything else bound to a live variable resolves the way `hud.js` does it:
    // strip the path and the extension, lower-case. This is only reached for
    // leaves nothing above claims — today the two ticket flags. Note that
    // `deployVars()` seeds the table from the layout's own sample values, so
    // this must stay BELOW the cases that derive art from the level rather than
    // from a variable, or a sample literal would win over a real lookup.
    const live = vars && vars[el.var];
    if (typeof live === 'string' && live) {
      const base = live.slice(live.lastIndexOf('/') + 1);
      const dot = base.lastIndexOf('.');
      return (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
    }
    return el.texture;
  }

  /** `Kit/NrOf<class>`: the other living soldiers on the viewed team whose kit is
   *  that row's kit (`SpawnInterface::update` tallies them by kit slot). Bots
   *  and a room's remote players count; the local player never does. */
  const NROF_ROLE = { Scout: 'scout', Assault: 'assault', AT: 'antitank', Medic: 'medic', Engineer: 'engineer' };
  function kitCount(cls) {
    const role = NROF_ROLE[cls];
    const team = page.deployTeamId;
    const kit = role ? String(page.kitLoadout(team, role).kit || '').toLowerCase() : '';
    if (!kit) return 0;
    let n = 0;
    for (const bot of page.bots || []) {
      if (bot.team === team && String(bot.kit || '').toLowerCase() === kit
          && !page.world?.armorOf(bot.playerId)?.destroyed) n++;
    }
    const client = page.roomClient;
    if (client?.remoteSlots) {
      for (const slot of client.remoteSlots()) {
        const p = client.remotePlayer?.(slot);
        if (p && p.alive && client.teamOf(slot) === team && String(p.kit || '').toLowerCase() === kit) n++;
      }
    }
    return n;
  }

  /** The string a text leaf shows. The counts are the other living soldiers
   *  on the viewed team in each kit (`kitCount`); the commit
   *  button reads LOADING while the scene still streams. */
  function deployText(el, vars) {
    if (el.key === 'RESPAWN_SUICIDE' && !page.worldReady) return 'LOADING';
    if (el.var && /^Kit\/NrOf/.test(el.var)) return String(kitCount(el.var.slice(8)));
    // The five kit-row labels: the level's kit for the row, its own
    // `setKitName` resolved through the mod chain's lexicon — not the leaf's
    // own text, which is the menu's string for the class, and a mod re-points
    // the row's kit (and its name) without touching the menu.
    const role = page.KIT_ROW_KEYS[el.key];
    if (role) return page.kitRowLabelFor(role, el.text);
    // The label beside each row's live count (`Kit/Strings/ActiveKitName<n>`):
    // the kit's own `setKitActiveName`, which is BF1918's class name.
    const activeRole = page.KIT_ACTIVE_ROW_KEYS?.[el.key];
    if (activeRole && page.kitActiveLabelFor) return page.kitActiveLabelFor(activeRole, el.text);
    // A bound string the page actually feeds wins over the layout's own sample
    // ("300"/"500" on the ticket counters). Only values this page wrote count:
    // `deployVars()` seeds the table from those same samples, so an untouched
    // key would otherwise look fed.
    if (el.var && TICKET_TEXT_VARS.has(el.var) && vars && vars[el.var] != null) {
      return String(vars[el.var]);
    }
    return el.text || '';
  }

  const TICKET_TEXT_VARS = new Set(['AxisTicket', 'AlliedTicket', 'Time/Time']);

  // --- laying out and painting -------------------------------------------------

  /** Virtual-to-stage mapping. The game stretches 800x600 to the screen; a
   *  portrait phone gets a uniform, letterboxed scale instead so nothing turns
   *  to a sliver. */
  function deployScale() {
    const W = page.fullmapBox.clientWidth || 800;
    const H = page.fullmapBox.clientHeight || 600;
    const [vw, vh] = spawnLayout.data?.virtual || [800, 600];
    if (W / H < 1) {
      const s = Math.min(W / vw, H / vh);
      return { sx: s, sy: s, ox: (W - vw * s) / 2, oy: (H - vh * s) / 2, W, H };
    }
    return { sx: W / vw, sy: H / vh, ox: 0, oy: 0, W, H };
  }

  function placeHit(btn, rect, s) {
    const [x, y, w, h] = rect;
    btn.style.left = `${s.ox + x * s.sx}px`;
    btn.style.top = `${s.oy + y * s.sy}px`;
    btn.style.width = `${w * s.sx}px`;
    btn.style.height = `${h * s.sy}px`;
  }

  /** The layout's kit rows and the `Kit/SelectedKit` slot each one sets.
   *  Vanilla's are the pointer regions that raise a `Kit/MouseOver/*` flag,
   *  one per row in file order, and the row's click sets the slot of its
   *  place in that order (scout 0 .. engineer 4). Desert Combat's are
   *  `select` leaves (`BfSelectButtonNode`), which carry their slot as
   *  `index` and sit in the file bottom row first. */
  function kitRows(group) {
    const hover = group.elements.filter(el => el.kind === 'hit' && el.hover)
      .map((el, slot) => ({ el, slot }));
    const select = group.elements.filter(el => el.kind === 'select')
      .map(el => ({ el, slot: el.index }));
    return [...hover, ...select];
  }

  /** Where everything sits for the stage's current size: the map in its
   *  rectangle, the pointer regions over the game's own, then a paint. */
  function layoutDeploy() {
    const data = spawnLayout.data;
    if (!data || !deployActive()) return;
    const s = deployScale();
    // While the open/close transition owns the pane (applyDeployFrame), its
    // rect is the eased interpolation, not the layout's final one.
    if (!deployTransitionActive()) placeHit(fullmapFrame, data.map.rect, s);
    const group = data.groups.spawn;
    for (const el of group.elements) {
      if (el.kind === 'hit' && el.label === 'RESPAWN_AXIS') placeHit(deployTabs[0], el.rect, s);
      if (el.kind === 'hit' && el.label === 'RESPAWN_ALLIED') placeHit(deployTabs[1], el.rect, s);
    }
    // Each kit button over the row that sets its slot; a slot the layout has
    // no row for is not offered.
    const rows = kitRows(group);
    for (const hit of deployKitHits) {
      const row = rows.find(r => r.slot === KITS.indexOf(hit.dataset.kit));
      if (row) placeHit(hit, row.el.rect, s);
      hit.style.display = row ? '' : 'none';
    }
    const buttons = { RESPAWN_SUICIDE: deploySuicideBtn, RESPAWN_CLOSE: deploySuicideBtn,
                      RESPAWN_RESUME: deployResumeBtn, RESPAWN_DONE: deployResumeBtn,
                      RESPAWN_SCOREBOARD: deployScoreBtn };
    for (const el of group.elements) {
      if (el.kind === 'button' && buttons[el.id]) placeHit(buttons[el.id], el.rect, s);
    }
    page.updateKitAriaLabels();
    paintDeployChrome();
    page.drawFullMap(true);
  }

  // --- a kit row whose photograph has not arrived ------------------------------
  //
  // The viewer's own, not the game's (its art is on disk before the screen
  // opens): LOADING in the row labels' face over a short bar with a runner,
  // centred in the photograph's rectangle on a small dark plate of its own, so
  // it reads on whatever the layout put there (Desert Combat's rows are drawn
  // over the open sky until their plates arrive). Still under reduced motion.
  const LOADING_RGB = [0.82, 0.78, 0.6];
  const LOADING_BAR = [44, 2];
  const LOADING_PLATE = [60, 22];
  const LOADING_PERIOD_MS = 1100;
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');

  function paintKitLoading(ctx, rect, font) {
    const [x, y, w, h] = rect;
    const cx = Math.round(x + w / 2);
    const cy = Math.round(y + h / 2);
    const [bw, bh] = LOADING_BAR;
    const bx = cx - bw / 2;
    const alpha = ctx.globalAlpha;
    const [pw, ph] = LOADING_PLATE;
    ctx.globalAlpha = 0.5;
    ctx.fillStyle = '#000';
    ctx.fillRect(cx - pw / 2, cy - ph / 2 - 1, pw, ph);
    if (font) {
      ctx.imageSmoothingEnabled = false;
      ctx.globalAlpha = 0.85;
      drawBitmapText(ctx, font, 'LOADING', cx, cy - font.meta.baseline - 3,
                     { rgb: LOADING_RGB, align: 'center' });
    }
    ctx.globalAlpha = 0.6;
    ctx.fillStyle = '#000';
    ctx.fillRect(bx, cy + 2, bw, bh);
    const run = bw / 3;
    const phase = reducedMotion?.matches ? 0.5
      : (performance.now() % LOADING_PERIOD_MS) / LOADING_PERIOD_MS;
    // The runner enters and leaves past the bar's ends, clipped to it.
    const rx = bx - run + (bw + run) * phase;
    const left = Math.max(bx, rx);
    const right = Math.min(bx + bw, rx + run);
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = `rgb(${LOADING_RGB.map(v => Math.round(v * 255)).join(',')})`;
    if (right > left) ctx.fillRect(left, cy + 2, right - left, bh);
    ctx.globalAlpha = alpha;
  }

  /** The layout's leaves that are a kit row's photograph: vanilla's bound
   *  `Kit/Icons/KitIcon<n>` pictures, and Desert Combat's plain pictures laid
   *  on a `select` row's corner. */
  function kitPictures(group) {
    const rows = group.elements.filter(el => el.kind === 'select').map(el => el.rect);
    return new Set(group.elements.filter(el => el.kind === 'picture' && (
      /^Kit\/Icons\/KitIcon\d$/.test(el.var || '')
      || rows.some(([x, y, w, h]) => el.rect[0] >= x && el.rect[0] < x + w
        && el.rect[1] >= y && el.rect[1] < y + h && el.rect[3] >= h / 2))));
  }

  /** One frame of the chrome: the layout's leaves in file order, each drawn
   *  only when its conditions hold under `deployVars()`. */
  function paintDeployChrome() {
    const data = spawnLayout.data;
    if (!data || !deployActive()) return;
    const s = deployScale();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const cw = Math.round(s.W * dpr);
    const ch = Math.round(s.H * dpr);
    if (deployChrome.width !== cw || deployChrome.height !== ch) {
      deployChrome.width = cw;
      deployChrome.height = ch;
    }
    const ctx = deployChrome.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    ctx.setTransform(s.sx * dpr, 0, 0, s.sy * dpr, s.ox * dpr, s.oy * dpr);
    const vars = deployVars();
    const buttonHover = { RESPAWN_SUICIDE: 'suicide', RESPAWN_CLOSE: 'suicide',
                          RESPAWN_SCOREBOARD: 'score', RESPAWN_RESUME: 'resume', RESPAWN_DONE: 'resume' };
    // The ticket counter is its own top-level entry of menu/InGame, gated by
    // `ShowTicket` rather than by `Kit/ShowKit`, so it is a sibling of the spawn
    // group in the file and is drawn alongside it here — in the file's own
    // order, which puts it over the spawn plates the way the game draws it.
    const chrome = [...data.groups.spawn.elements,
                    ...(data.groups.tickets?.elements || []),
                    ...(data.groups.time?.elements || [])];
    const pack = page.hudPack;
    const photos = kitPictures(data.groups.spawn);
    const labelFont = spawnLayout.fonts.get(
      data.groups.spawn.elements.find(el => el.kind === 'text' && page.KIT_ROW_KEYS[el.key])?.font)
      || spawnLayout.fonts.values().next().value;
    // What this frame went without, asked for ahead of the rest of the pack.
    const missing = [];
    let loading = false;
    for (const el of chrome) {
      if (!elementVisible(el, vars)) continue;
      const [x, y, w, h] = el.rect;
      const color = el.color || [1, 1, 1, 1];
      ctx.globalAlpha = color[3];
      switch (el.kind) {
        case 'fill':
          ctx.fillStyle = `rgb(${color.slice(0, 3).map(v => Math.round(v * 255)).join(',')})`;
          ctx.fillRect(x, y, w, h);
          break;
        case 'picture': {
          const name = deployTexture(el, vars);
          const img = name && page.sprite(name);
          if (!img) {
            if (name) missing.push(name);
            if (photos.has(el) && (!name || spriteState(name, pack) === 'pending')) {
              paintKitLoading(ctx, el.rect, labelFont);
              loading = true;
            }
            break;
          }
          // Point art at its own size — the 16 px class glyphs — stays crisp;
          // the plates and photographs get the card's bilinear filtering.
          ctx.imageSmoothingEnabled = !(img.width <= 16 && img.height <= 16);
          ctx.drawImage(img, x, y, w, h);
          break;
        }
        case 'button': {
          // A button plate is drawn at its texture's own size (the 109x25
          // art sits inside a 128x128 sheet); the node's Width/Height is the
          // pointer region, not a scale.
          const img = page.sprite(page.deployHoverBtn === buttonHover[el.id] ? el.hover : el.texture);
          if (!img) { missing.push(el.texture, el.hover); break; }
          ctx.imageSmoothingEnabled = true;
          ctx.drawImage(img, x, y, img.width, img.height);
          break;
        }
        case 'select': {
          // A `BfSelectButtonNode` row's plate: selected while its variable
          // holds its `Index`, else lit under the pointer, else at rest; drawn
          // at the texture's own size like a button's (the 205x69 art sits in
          // a 256x128 sheet, and the rect is the pointer region).
          const chosen = el.var != null && Number(vars[el.var]) === el.index;
          const name = chosen ? el.clicked
            : deploySelectHover === el.index ? el.hover : el.texture;
          const img = page.sprite(name);
          if (!img) { missing.push(el.texture, el.hover, el.clicked); break; }
          ctx.imageSmoothingEnabled = true;
          ctx.drawImage(img, x, y, img.width, img.height);
          break;
        }
        case 'text': {
          const font = spawnLayout.fonts.get(el.font);
          if (!font) break;
          const text = deployText(el, vars);
          const width = measureBitmapText(font, text);
          const tx = el.align === 'center' ? x + (w - width) / 2
            : el.align === 'right' ? x + w - width : x;
          ctx.imageSmoothingEnabled = false;
          drawBitmapText(ctx, font, text, Math.round(tx), y, { rgb: color.slice(0, 3) });
          break;
        }
        default:
          break;
      }
    }
    ctx.globalAlpha = 1;
    // The "TIME TO SPAWN" bar is NOT drawn on the deploy chrome: retail shows it
    // (and the status line) as a top bar over the chrome and, once the window is
    // closed on commit, over the world -- so it has its own always-on-top canvas
    // (`paintSpawnTimer`), painted every frame by the main loop.
    if (missing.length) pack.want?.(missing);
    // The runner moves: keep painting while a row is waiting.
    if (loading && !reducedMotion?.matches) paintDeploySoon();
  }

  /** A repaint on the next frame, coalescing a burst of sprite loads or
   *  pointer moves into one. */
  function paintDeploySoon() {
    if (spawnLayout.pending || !deployActive()) return;
    spawnLayout.pending = true;
    requestAnimationFrame(() => {
      spawnLayout.pending = false;
      paintDeployChrome();
    });
  }

  new ResizeObserver(() => { if (deployActive()) layoutDeploy(); }).observe(page.fullmapBox);

  // --- the respawn wait (authority mode) ----------------------------------------
  //
  // Retail's "TIME TO SPAWN:" plate and the spawn-point line under it are
  // `menu/InGame` groups (`hud-layout.json` `spawnTimer`, `spawnText`), drawn
  // over the spawn screen and, once it closes on commit, over the world. The
  // client feeds them every frame it has no body (BF1942.exe `FUN_006ad0a0`):
  // `Timer` the whole seconds left, `TimerText` the `TIME_TO_SPAWN` string,
  // `SpawnText` `RESPAWN_SPAWN_POINT_SELECTED` or `..._NOT_SELECTED`
  // (`FUN_006cd610`, the committed group, `spawning.js` `deployCommitted`).
  // The plate culls on `Timer`, so it is gone at 0 while the
  // spawn-point line stays. `hud.js` paints them on `#spawn-timer`, above the
  // spawn screen; this only feeds the variables.

  function paintSpawnTimer() {
    const hud = page.respawnHud;
    const cv = hud?.canvas;
    if (!cv) return;
    // A retail relay's own wait, else the page's wave (`spawning.js`).
    const cd = page.spawnCountdown?.() ?? page.waveCountdown?.() ?? null;
    const strings = hud.layout?.strings || {};
    // The status line under them is fed every frame, body or not
    // (`status-message.js`, HUD-24), so it also stands over the world.
    const status = page.statusPlate?.(strings) ?? null;
    // The warning plate (connection problems, the chat flood warning), fed
    // the same way (`net-room.js` `warningPlate`, `GameClient::update`).
    const warning = page.warningPlate?.(strings) ?? null;
    // A tooltip up over the spawn screen is this canvas's too (`tooltips.js`
    // feeds its variables: the welcome and the respawn interface's help).
    const tip = hud.vars['ToolTip/ShowToolTip'] === true;
    if (!cd && !status?.show && !warning?.show && !tip) { if (!cv.hidden) cv.hidden = true; return; }
    const vars = hud.vars;
    vars['StatusMessage/ShowStatusMessage'] = !!status?.show;
    vars['StatusMessage/StatusMessage'] = status?.show ? status.text : '';
    vars['DisconnectMessage/ShowDisconnectMessage'] = !!warning?.show;
    vars['DisconnectMessage/DisconnectMessage'] = warning?.show ? warning.text : '';
    vars.Timer = cd?.countdown ?? 0;
    // The same wait, labelled by the game status (`spawn-timer.js`).
    vars.TimerText = respawnPlateLabel(strings, !!page.serverPreGame?.());
    vars.ShowSpawnText = !!cd;
    vars.ShowLostSpawnPoint = false;
    // SELECTED once a close has committed a group, NOT_SELECTED before the
    // first close, after a change of side and once the committed group has
    // passed to the other side (0x006cd610: the menu's `+0x18` and the
    // player's `+0xc4`, both written by the close, 0x004679e0). A ring
    // clicked and not yet committed is still NOT_SELECTED.
    page.watchCommitted?.();
    vars.SpawnText = !page.deployCommitted
      ? (strings.RESPAWN_SPAWN_POINT_NOT_SELECTED ?? 'SPAWN POINT NOT SELECTED, PLEASE SELECT ONE')
      : (strings.RESPAWN_SPAWN_POINT_SELECTED ?? 'SPAWN POINT SELECTED');
    if (cv.hidden) { cv.hidden = false; hud.requestRepaint(); }
    hud.paint(cv.clientWidth, cv.clientHeight);
  }

  Object.assign(deployScreen, {
    KITS,
    applyDeployFrame,
    deployActive,
    deployAnimate,
    deployKitHits,
    deployResumeBtn,
    deployScoreBtn,
    deploySuicideBtn,
    deployTabs,
    deployVars,
    drawBitmapText,
    finishDeployClose,
    fullmapFrame,
    layoutDeploy,
    measureText: measureBitmapText,
    paintDeployChrome,
    paintDeploySoon,
    paintSpawnTimer,
    placeHit,
    spawnLayout,
  });
  return deployScreen;
}
