// The page a phone closed under the player (features/replay-performance,
// "A phone's memory"): `viewer/reload-loop-guard.js`'s note, kept and read
// under node with stand-ins for the page, then the real thing in WebKit (the
// engine of every iPhone and iPad browser): a real reload, a note left as a
// page iOS killed leaves it, the notice, its two buttons, and two windows at
// one address. Prints one JSON object for test_reload_loop_guard.py; `page`
// is {"skip": why} when no browser starts.

import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BEAT_MS, CONFIRM_MS, FRESH_MS, NOTE_KEY, endedNoticeText, endedUnderPlayer, noteAddress, watchPageEnds,
} from '../viewer/reload-loop-guard.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const VIEWER = resolve(HERE, '..', 'viewer');
const out = { constants: { BEAT_MS, CONFIRM_MS, FRESH_MS, NOTE_KEY } };

/** `promise`'s value if it has one now, else 'waiting'. */
const settledNow = promise => Promise.race([promise, Promise.resolve('waiting')]);

// --- the address and the note ---------------------------------------------

out.noteAddress = {
  sorted: noteAddress('https://play.test/map.html?replay=r.ndjson&mod=fhsw&map=x'),
  withoutT: noteAddress('https://play.test/map.html?map=x&mod=fhsw&replay=r.ndjson&t=95'),
  bare: noteAddress('https://play.test/map.html'),
  junk: noteAddress('not a url'),
};
const here = noteAddress('https://play.test/map.html?replay=r.ndjson');
const t0 = 1_000_000;
out.endedUnderPlayer = {
  fresh: endedUnderPlayer({ address: here, at: t0 - 5000, shown: true }, here, t0),
  slowPhone: endedUnderPlayer({ address: here, at: t0 - 50000, shown: true }, here, t0),
  stale: endedUnderPlayer({ address: here, at: t0 - FRESH_MS - 1, shown: true }, here, t0),
  offScreen: endedUnderPlayer({ address: here, at: t0 - 5000, shown: false }, here, t0),
  elsewhere: endedUnderPlayer({ address: '/map.html?replay=other.ndjson', at: t0 - 5000, shown: true }, here, t0),
  fromTheFuture: endedUnderPlayer({ address: here, at: t0 + 5000, shown: true }, here, t0),
  none: endedUnderPlayer(null, here, t0),
  notAnObject: endedUnderPlayer('x', here, t0),
};

// --- keeping the note -------------------------------------------------------

/** localStorage, a window and a document, enough for the note. */
function stage({ href = 'https://play.test/map.html?replay=r.ndjson', note = null, throws = false } = {}) {
  let t = t0;
  const items = new Map(note ? [[NOTE_KEY, JSON.stringify(note)]] : []);
  const storage = {
    getItem: k => { if (throws) throw new Error('denied'); return items.has(k) ? items.get(k) : null; },
    setItem: (k, v) => { if (throws) throw new Error('denied'); items.set(k, String(v)); },
    removeItem: k => { if (throws) throw new Error('denied'); items.delete(k); },
  };
  const listeners = target => {
    const map = new Map();
    return {
      addEventListener: (type, fn) => { if (!map.has(type)) map.set(type, new Set()); map.get(type).add(fn); },
      removeEventListener: (type, fn) => map.get(type)?.delete(fn),
      fire: (type, event = {}) => { for (const fn of map.get(type) ?? []) fn(event); },
      count: () => [...map.values()].reduce((n, s) => n + s.size, 0),
      target,
    };
  };
  const win = listeners('window');
  const doc = { ...listeners('document'), visibilityState: 'visible' };
  // Every timer on one clock that moves only when told: the beats
  // (intervals) and the wait before an end is believed (a timeout).
  const jobs = new Map();
  let id = 0;
  const timers = {
    setInterval: (fn, ms) => { jobs.set(++id, { fn, ms, next: t + ms, once: false }); return id; },
    clearInterval: k => jobs.delete(k),
    setTimeout: (fn, ms) => { jobs.set(++id, { fn, ms, next: t + ms, once: true }); return id; },
    clearTimeout: k => jobs.delete(k),
  };
  return {
    storage, win, doc, timers, items,
    now: () => t,
    href: () => href,
    setHref: h => { href = h; },
    note: () => (items.has(NOTE_KEY) ? JSON.parse(items.get(NOTE_KEY)) : null),
    /** What another window writes: its own beat. */
    plant: n => items.set(NOTE_KEY, JSON.stringify(n)),
    beats: () => [...jobs.values()].filter(j => !j.once).length,
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...jobs.entries()].filter(([, j]) => j.next <= end).sort(([, a], [, b]) => a.next - b.next)[0];
        if (!due) break;
        const [key, job] = due;
        t = job.next;
        if (job.once) jobs.delete(key);
        else job.next += job.ms;
        job.fn();
      }
      t = end;
    },
  };
}
const watch = s => watchPageEnds({
  storage: s.storage, href: s.href, now: s.now, win: s.win, doc: s.doc, timers: s.timers,
});

{
  // A first visit: nothing left before it; the note is written at once and
  // again every beat.
  const s = stage();
  const w = watch(s);
  const first = s.note();
  s.advance(BEAT_MS * 3 + 10);
  const later = s.note();
  // Put away (another app, the phone locked): off screen in the note.
  s.doc.visibilityState = 'hidden';
  s.doc.fire('visibilitychange');
  const away = s.note();
  s.doc.visibilityState = 'visible';
  s.doc.fire('visibilitychange');
  const back = s.note();
  // A sign-in sends the page to a moment of the round (`t`): the same page.
  s.setHref('https://play.test/map.html?replay=r.ndjson&t=95');
  s.advance(BEAT_MS);
  const signedIn = s.note();
  // A recording from disk, shared: the page is now that one's, and so is
  // the note.
  s.setHref('https://play.test/map.html?replay=shared.ndjson&serverlog=s.json');
  s.advance(BEAT_MS);
  const moved = s.note();
  // Left the ordinary way: the note is gone, and so are the beats.
  s.win.fire('pagehide', { persisted: true });
  const gone = s.note();
  const beatsAfterHide = s.beats();
  // Back from the page cache: running again.
  s.win.fire('pageshow', { persisted: true });
  const restored = s.note();
  out.keeping = {
    ended: await settledNow(w.ended), address: w.address,
    first: { ...first, at: first.at - t0 },
    later: later.at - t0,
    away: away.shown, back: back.shown,
    signedIn: signedIn.address,
    moved: moved.address,
    gone, beatsAfterHide,
    restored: restored && { shown: restored.shown, beats: s.beats() },
  };
  w.stop();
  out.keeping.stopped = { note: s.note(), beats: s.beats(), listeners: s.win.count() + s.doc.count() };
}

{
  // The page iOS killed: its note is still there, moments old and on screen.
  // Nobody writes it again while the new page waits.
  const killedNote = { address: here, at: t0 - 8000, shown: true };
  const s = stage({ note: killedNote });
  const w = watch(s);
  // The old note stays as it was while the new page waits: writing its own
  // would hide the one it is watching.
  const keptWhileWaiting = s.note().at === killedNote.at && s.beats() === 0;
  s.advance(CONFIRM_MS - 1);
  const stillWaiting = await settledNow(w.ended) === 'waiting';
  s.advance(1);
  const killed = await w.ended;
  // Then the new page keeps its own note.
  const replaced = s.note().at === t0 + CONFIRM_MS && s.beats() === 1;

  // The same page still running in another window beside this one (an iPad
  // shows two at once): it checks in during the wait, so nothing ended.
  const t = stage({ note: { address: here, at: t0 - 1000, shown: true } });
  const twinWatch = watch(t);
  t.advance(BEAT_MS - 1000);
  t.plant({ address: here, at: t.now(), shown: true });
  t.advance(CONFIRM_MS - (BEAT_MS - 1000));
  const twin = await twinWatch.ended;
  const twinKeeps = t.note().at === t0 + CONFIRM_MS && t.beats() === 1;

  // A page at another address writing meanwhile says nothing of this one:
  // the page at this address was still ended.
  const e = stage({ note: killedNote });
  const elsewhereWatch = watch(e);
  e.advance(1000);
  e.plant({ address: '/map.html?replay=other.ndjson', at: e.now(), shown: true });
  e.advance(CONFIRM_MS - 1000);
  const elsewhereWrote = await elsewhereWatch.ended;

  // Stopped while it waits: no note kept after.
  const q = stage({ note: killedNote });
  const quitWatch = watch(q);
  quitWatch.stop();
  q.advance(CONFIRM_MS);
  await quitWatch.ended;
  const stoppedWhileWaiting = { note: q.note(), beats: q.beats() };

  // The page put away before iOS ended it in the background.
  const bg = stage({ note: { address: here, at: t0 - 8000, shown: false } });
  // Another recording's page.
  const other = stage({ note: { address: '/map.html?replay=other.ndjson', at: t0 - 8000, shown: true } });
  // A storage that refuses: no note, so nothing to tell, and no throw.
  let refused;
  try { refused = await settledNow(watch(stage({ throws: true })).ended); } catch (error) { refused = `threw ${error.message}`; }
  out.reading = {
    keptWhileWaiting, stillWaiting, killed, replaced,
    twin, twinKeeps, elsewhereWrote, stoppedWhileWaiting,
    // Neither waits: their answer is there at once.
    background: await settledNow(watch(bg).ended),
    otherPage: await settledNow(watch(other).ended),
    refused,
  };
}

out.text = {
  replay: endedNoticeText('replay'),
  level: endedNoticeText('play'),
  tablet: endedNoticeText('replay', 'tablet'),
};

// --- in WebKit --------------------------------------------------------------

const ORIGIN = 'http://guard.test';
const fixture = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="./tokens.css"></head><body style="margin:0;background:#0c0c0c">
<script type="module">
  import { showEndedNotice, watchPageEnds } from './reload-loop-guard.js';
  window.__log = [];
  const log = { warn: text => window.__log.push(text) };
  // A shorter wait where the test asks for one (?confirm=ms); the shipped
  // one otherwise.
  const confirm = Number(new URLSearchParams(location.search).get('confirm'));
  const from = performance.now();
  const ends = watchPageEnds(confirm > 0 ? { confirmMs: confirm } : {});
  window.__went = null;
  const ended = await ends.ended;
  window.__ended = ended;
  window.__waitedMs = performance.now() - from;
  if (ended) {
    await showEndedNotice({ what: 'replay', backHref: '/play/index.html?tab=replay', log,
      go: href => { window.__went = href; } });
  }
  window.__continued = true;
</script></body></html>`;

async function inWebKit() {
  const pw = await import(resolve(HERE, '../../../ui/node_modules/playwright/index.mjs'));
  let browser;
  let engine = 'webkit';
  try {
    browser = await pw.webkit.launch();
  } catch {
    try { browser = await pw.chromium.launch(); engine = 'chromium'; } catch (error) {
      return { skip: `no browser started: ${String(error.message).split('\n')[0]}` };
    }
  }
  const context = await browser.newContext({
    viewport: { width: 393, height: 852 }, deviceScaleFactor: 2, hasTouch: engine === 'chromium' ? true : undefined,
  });
  const errors = [];
  context.on('page', p => p.on('pageerror', error => errors.push(error.message)));
  const page = await context.newPage();
  await context.route(`${ORIGIN}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/map.html') return route.fulfill({ body: fixture, contentType: 'text/html' });
    if (path === '/other.html') return route.fulfill({ body: '<!doctype html><title>other</title>', contentType: 'text/html' });
    try {
      const body = await readFile(join(VIEWER, path));
      return route.fulfill({ body, contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript' });
    } catch {
      return route.fulfill({ status: 404, body: '' });
    }
  });
  // The wait before an end is believed, cut short for the pages a killed one
  // left its note for; the two windows below wait the shipped time.
  const url = `${ORIGIN}/map.html?replay=r.ndjson&confirm=600`;
  const settledOn = p => p.waitForFunction(() => window.__continued === true || !!document.querySelector('.rlg-veil'),
    null, { timeout: 20000 });
  const settled = () => settledOn(page);
  const result = { engine, errors };

  // The first open, and an ordinary reload: no notice either time.
  await page.goto(url);
  await settled();
  result.first = await page.evaluate(() => ({ ended: window.__ended, veil: !!document.querySelector('.rlg-veil') }));
  await page.reload();
  await settled();
  result.reload = await page.evaluate(() => ({ ended: window.__ended, veil: !!document.querySelector('.rlg-veil') }));

  // Left for another page: the note is gone.
  await page.goto(`${ORIGIN}/other.html`);
  result.leftNote = await page.evaluate(key => localStorage.getItem(key), NOTE_KEY);

  // The page iOS killed: opened again with its note still there.
  await page.evaluate(([key, address]) => {
    localStorage.setItem(key, JSON.stringify({ address, at: Date.now() - 4000, shown: true }));
  }, [NOTE_KEY, noteAddress(url)]);
  await page.goto(url);
  await settled();
  result.killed = await page.evaluate(() => {
    const veil = document.querySelector('.rlg-veil');
    const box = veil?.querySelector('.rlg-card')?.getBoundingClientRect();
    return {
      ended: window.__ended,
      waitedMs: window.__waitedMs,
      continued: window.__continued === true,
      role: veil?.getAttribute('role'),
      title: veil?.querySelector('h2')?.textContent,
      body: veil?.querySelector('p')?.textContent,
      buttons: [...(veil?.querySelectorAll('button') ?? [])].map(b => b.textContent),
      focused: document.activeElement?.textContent ?? null,
      covers: veil ? getComputedStyle(veil).position === 'fixed' && veil.getBoundingClientRect().width === innerWidth : false,
      onScreen: box ? box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight : false,
      tallestButton: Math.min(...[...(veil?.querySelectorAll('button') ?? [])].map(b => b.getBoundingClientRect().height)),
      log: window.__log,
    };
  });
  const shotPath = process.env.RELOAD_GUARD_SHOT;
  if (shotPath) await page.screenshot({ path: shotPath });

  // Back: the page leaves for the feed.
  await page.click('.rlg-back');
  result.back = await page.evaluate(() => ({ went: window.__went, continued: window.__continued === true }));

  // Try again: the notice goes and the page carries on loading. (The note
  // is left from another page: the guarded one takes its own away as it
  // goes, which is the point.)
  await page.goto(`${ORIGIN}/other.html`);
  await page.evaluate(([key, address]) => {
    localStorage.setItem(key, JSON.stringify({ address, at: Date.now() - 4000, shown: true }));
  }, [NOTE_KEY, noteAddress(url)]);
  await page.goto(url);
  await settled();
  await page.click('.rlg-retry');
  await page.waitForFunction(() => window.__continued === true);
  result.retry = await page.evaluate(() => ({
    continued: window.__continued === true, veil: !!document.querySelector('.rlg-veil'), logged: window.__log.length,
  }));
  // Left, so its beats stop and its note goes.
  await page.goto(`${ORIGIN}/other.html`);

  // Two windows at one address (an iPad shows two at once): the second finds
  // the first's note, moments old and on screen, waits the shipped time, sees
  // the first check in, and loads without a notice.
  const twinUrl = `${ORIGIN}/map.html?replay=twin.ndjson`;
  const one = await context.newPage();
  await one.goto(twinUrl);
  await settledOn(one);
  // A beat in, so its note is its own and fresh.
  await one.waitForTimeout(BEAT_MS + 200);
  const found = await one.evaluate(key => JSON.parse(localStorage.getItem(key)), NOTE_KEY);
  const two = await context.newPage();
  await two.goto(twinUrl);
  await settledOn(two);
  result.twin = {
    found: found && { address: found.address, shown: found.shown },
    first: await one.evaluate(() => ({ ended: window.__ended, veil: !!document.querySelector('.rlg-veil') })),
    second: await two.evaluate(() => ({
      ended: window.__ended, veil: !!document.querySelector('.rlg-veil'),
      continued: window.__continued === true, waitedMs: window.__waitedMs,
    })),
  };
  await browser.close();
  return result;
}

out.page = await inWebKit();
process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
