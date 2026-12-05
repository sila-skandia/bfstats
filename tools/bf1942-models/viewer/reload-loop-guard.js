// A page the phone closed under the player, opened again
// (features/replay-performance, "A phone's memory").
//
// iOS and iPadOS end a page that goes over its memory limit, and the browser
// opens it again at once: the same page, which goes over again, round and
// round. The player sees the level load, and load, and never the round
// (Strasbourg Day Two on an iPhone 17, 2026-12-05). Nothing tells a page it
// was ended that way, so a running page keeps a note: its address, when it
// last checked in, and whether it was on screen. A page left the ordinary
// way (a link, Back, a reload, a closed tab: `pagehide`) takes its note away,
// and one put away (another app, the phone locked) marks it off screen, so a
// page iOS ends in the background is not taken for one. A note still there
// when the same address opens again, on screen and moments old, may be a
// page ended under the player, or the same page still running in another
// window beside this one (an iPad shows two at once): the new page waits
// `CONFIRM_MS` before it writes its own, and a running page checks in within
// that time. A note nobody wrote again was a page ended under the player.
// That page says so on screen, in plain words, before it loads anything, and
// loads the level only if the player asks it to: the loop becomes one try
// and a reason.
//
// One note for the whole site (localStorage): two pages of it open at once
// write over each other's note, which can hide an end. A page beside this one
// at the same address, so busy it misses every check-in for `CONFIRM_MS`,
// would be taken for one: a notice the player answers with Try again.

/** Where the note lives (localStorage). */
export const NOTE_KEY = 'bfstats.page-running';

/** How often a running page checks in, ms. */
export const BEAT_MS = 2000;

/** How old a note may be and still be a page ended under the player, ms: a
 *  phone busy parsing a level can go many seconds without running a timer,
 *  and its browser takes a moment to open the page again. */
export const FRESH_MS = 60000;

/** How long a page that finds such a note waits to see it written again,
 *  ms, before taking it for an end: a page still running at the address
 *  checks in every `BEAT_MS`, and a busy one a little late. */
export const CONFIRM_MS = 5000;

/** The page's address as its note keeps it: path and query, the query
 *  sorted, without the moment of a round a sign-in comes back to (`t`). */
export function noteAddress(href) {
  try {
    const url = new URL(href);
    url.searchParams.delete('t');
    url.searchParams.sort();
    return `${url.pathname}?${url.searchParams}`;
  } catch {
    return String(href ?? '');
  }
}

/** Whether `note` was left by a page at `address` that was ended under the
 *  player: on screen, and checked in within `FRESH_MS` of `now`. */
export function endedUnderPlayer(note, address, now) {
  if (!note || typeof note !== 'object') return false;
  if (note.address !== address || note.shown !== true) return false;
  const age = now - note.at;
  return Number.isFinite(age) && age >= 0 && age < FRESH_MS;
}

/**
 * Read the note the page before this one left, then keep this page's own.
 * Returns `{ ended, address, stop }`: `ended` is a promise of whether the
 * page before this one, at this address, was ended under the player (false
 * at once where the note says nothing of the kind; after `confirmMs` where it
 * might, the note watched meanwhile); `stop` takes the note away and stops
 * keeping it. Everything it reads from the page can be stood in for.
 */
export function watchPageEnds({
  storage = globalThis.localStorage,
  href = () => globalThis.location?.href ?? '',
  now = () => Date.now(),
  win = globalThis.window,
  doc = globalThis.document,
  timers = globalThis,
  confirmMs = CONFIRM_MS,
} = {}) {
  const read = () => {
    try { return JSON.parse(storage?.getItem(NOTE_KEY) ?? 'null'); } catch { return null; }
  };
  const left = read();
  const address = noteAddress(href());
  let timer = null;
  let stopped = false;

  const write = () => {
    try {
      storage?.setItem(NOTE_KEY, JSON.stringify({
        address: noteAddress(href()),
        at: now(),
        shown: doc?.visibilityState !== 'hidden',
      }));
    } catch { /* storage full or refused: no note, so no guard */ }
  };
  const clear = () => {
    try { storage?.removeItem(NOTE_KEY); } catch { /* nothing to take away */ }
  };
  const start = () => {
    if (timer !== null || stopped) return;
    write();
    timer = timers.setInterval(write, BEAT_MS);
  };
  const halt = () => {
    if (timer !== null) timers.clearInterval(timer);
    timer = null;
  };
  const onHide = () => { halt(); clear(); };
  // Back from the browser's page cache: running again.
  const onShow = event => { if (event?.persisted) start(); };
  const onVisibility = () => { if (timer !== null) write(); };
  win?.addEventListener?.('pagehide', onHide);
  win?.addEventListener?.('pageshow', onShow);
  doc?.addEventListener?.('visibilitychange', onVisibility);

  let ended = Promise.resolve(false);
  if (endedUnderPlayer(left, address, now())) {
    // An end, or the page still running in another window: wait for it to
    // check in, and keep this page's own note only after, so as not to
    // write over the one it is watching.
    ended = new Promise(resolve => timers.setTimeout(resolve, confirmMs)).then(() => {
      const again = read();
      const running = !!again && again.address === left.address && again.at !== left.at;
      start();
      return !running;
    });
  } else {
    start();
  }

  return {
    ended,
    address,
    stop() {
      stopped = true;
      halt();
      clear();
      win?.removeEventListener?.('pagehide', onHide);
      win?.removeEventListener?.('pageshow', onShow);
      doc?.removeEventListener?.('visibilitychange', onVisibility);
    },
  };
}

/** What the notice says, for a recording (`replay`) or a level to play, on a
 *  phone or a tablet (`replay-phone.js` `touchDevice`). */
export function endedNoticeText(what, device = 'phone') {
  const thing = what === 'replay' ? 'replay' : 'level';
  const on = device === 'tablet' ? 'tablet' : 'phone';
  return {
    title: `Your ${on} closed this ${thing}`,
    body: 'Its browser stopped the page, most likely because the level needs more memory '
      + `than the browser gives one page, then opened it again. The ${thing} plays on a computer.`,
    retry: 'Try again',
    back: 'Back',
  };
}

const STYLE = `
.rlg-veil { position: fixed; inset: 0; z-index: 2147483600; display: flex; align-items: center;
  justify-content: center; padding: 24px; background: rgba(12, 12, 12, 0.97);
  font-family: var(--mm-font-display, -apple-system, BlinkMacSystemFont, sans-serif); }
.rlg-card { max-width: 420px; width: 100%; padding: 24px 22px 20px; box-sizing: border-box;
  background: var(--mm-bg-soft, #1a1a1a); border: 1px solid var(--mm-rule-strong, #3d3d3d);
  border-top: 2px solid var(--mm-load-busy, #c5a23a); border-radius: 8px; color: var(--mm-ink-soft, #c8c8c8); }
.rlg-card h2 { margin: 0 0 10px; font-size: 18px; font-weight: 600; line-height: 1.3; color: var(--mm-ink, #fff); }
.rlg-card p { margin: 0 0 20px; font-size: 15px; line-height: 1.5; }
.rlg-row { display: flex; gap: 10px; }
.rlg-row button { flex: 1; min-height: 44px; padding: 10px 14px; border-radius: 6px; font: inherit;
  font-size: 15px; font-weight: 600; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.rlg-back { background: var(--mm-accent, #7d8849); border: 1px solid var(--mm-accent-soft, #9aa666); color: #fff; }
.rlg-retry { background: transparent; border: 1px solid var(--mm-rule-strong, #3d3d3d); color: var(--mm-ink-soft, #c8c8c8); }
.rlg-row button:focus-visible { outline: 2px solid var(--mm-load-busy, #c5a23a); outline-offset: 2px; }
`;

/**
 * Say over the page that the phone (or the tablet: `device`) closed it, and
 * wait for the player.
 * Resolves when they choose Try again (the notice gone); Back goes to
 * `backHref` and never resolves. The words are logged once (`[phone]`), so a
 * report carries what the player saw.
 */
export function showEndedNotice({
  doc = globalThis.document,
  what = 'replay',
  device = 'phone',
  backHref = '/',
  go = href => globalThis.location.assign(href),
  log = globalThis.console,
} = {}) {
  const text = endedNoticeText(what, device);
  log?.warn?.(`[phone] ${text.title}. ${text.body}`);
  if (!doc.getElementById('rlg-style')) {
    const style = doc.createElement('style');
    style.id = 'rlg-style';
    style.textContent = STYLE;
    doc.head.appendChild(style);
  }
  const veil = doc.createElement('div');
  veil.className = 'rlg-veil';
  veil.setAttribute('role', 'alertdialog');
  veil.setAttribute('aria-modal', 'true');
  veil.setAttribute('aria-labelledby', 'rlg-title');
  veil.setAttribute('aria-describedby', 'rlg-body');
  const card = doc.createElement('div');
  card.className = 'rlg-card';
  const title = doc.createElement('h2');
  title.id = 'rlg-title';
  title.textContent = text.title;
  const body = doc.createElement('p');
  body.id = 'rlg-body';
  body.textContent = text.body;
  const row = doc.createElement('div');
  row.className = 'rlg-row';
  const retry = doc.createElement('button');
  retry.type = 'button';
  retry.className = 'rlg-retry';
  retry.textContent = text.retry;
  const back = doc.createElement('button');
  back.type = 'button';
  back.className = 'rlg-back';
  back.textContent = text.back;
  row.append(retry, back);
  card.append(title, body, row);
  veil.append(card);
  doc.body.appendChild(veil);
  back.focus?.({ preventScroll: true });
  return new Promise(resolve => {
    retry.addEventListener('click', () => {
      veil.remove();
      resolve(true);
    }, { once: true });
    back.addEventListener('click', () => {
      back.disabled = true;
      retry.disabled = true;
      go(backHref);
    });
  });
}
