// Drives `viewer/progress.js`'s mission-briefing screen outside a browser.
//
// `createLoadOverlay` needs a DOM, so this harness stands a minimal one up
// (just enough of `querySelector`/`dataset`/`textContent`/event listeners for
// the screen's paths) and imports the copied module. `test_load_briefing_js.py`
// copies the viewer files in under their own names, so the file under test is
// the file the page loads, byte for byte. The overlay module imports
// `./audio.js`, stubbed here the same way. The briefing screen's pixels are
// `briefing-screen.js`'s, exercised live in the browser; here the module is a
// stub and only the handshake is under test.
//
// What is pinned here:
//   * the authentic overlay hosts the briefing module's canvas and the READY
//     hit area, and no longer carries a DOM briefing dialog;
//   * `load.briefing(...)` forwards its payload (and `null`) to the module's
//     paint — the module renders, the overlay only stores and forwards;
//   * `end()` on the authentic placement lays the screen out, parks the
//     overlay in the `briefing` state and returns a promise; clicking READY
//     resolves it, fires the `onReady` the page handed `begin`, and once the
//     overlay has faded and hidden the module lets its canvas go — the corner
//     placement (the models page, no briefing module) keeps the old
//     done-means-gone behaviour.

import { createLoadOverlay } from './progress.js';

const results = {};

// -- a DOM stub -------------------------------------------------------------
function makeEl(tag = 'div') {
  const listeners = {};
  const el = {
    children: {},
    dataset: {},
    style: { setProperty() {}, left: '', top: '', width: '', height: '' },
    textContent: '',
    hidden: false,
    className: '',
    setAttribute() {},
    removeAttribute() {},
    appendChild() {},
    after() {},
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    dispatch(type) { for (const fn of listeners[type] || []) fn({}); },
    querySelector(sel) { return this.children[sel] || null; },
    querySelectorAll(sel) { return this.children[`${sel}[]`] || []; },
  };
  return el;
}

// The module builds its tree as one innerHTML string and then queries it, so
// the stub resolves every selector the module uses to a hand-made element.
function seedOverlay(el, buttons) {
  const btn = makeEl('button');
  el.children = {
    '.ld-bg-img': makeEl(),
    '.ld-stage': makeEl(),
    '.ld-box .ld-title': makeEl(),
    '.ld-trough': makeEl(),
    '.ld-fill': makeEl(),
    '.ld-prompt': makeEl(),
    '.ld-note': makeEl(),
    '.ld-hold': makeEl(),
    '.ld-brief-btn': btn,
    '.ld-card .ld-title': makeEl(),
    '.ld-bar': makeEl(),
    '.ld-phase': makeEl(),
    '.ld-pct': makeEl(),
    '.ld-sub': makeEl(),
  };
  el.appendChild = child => { el._children = el._children || []; el._children.push(child); };
  btn.addEventListener('click', () => buttons.push(btn));
  return el.children;
}

const overlays = [];
const markup = [];
const buttons = [];
let makeElement = tag => makeEl(tag);
globalThis.document = {
  createElement(tag) {
    const el = makeElement(tag);
    if (tag === 'div') {
      let cls = '';
      Object.defineProperty(el, 'className', {
        get: () => cls,
        set(v) {
          cls = v;
          if (v === 'ld-overlay') { seedOverlay(el, buttons); overlays.push(el); }
        },
      });
      let inner = '';
      Object.defineProperty(el, 'innerHTML', {
        get: () => inner,
        set(v) { inner = v; if (el.className === 'ld-overlay') markup.push(String(v)); },
      });
    }
    return el;
  },
  createElementNS() { return makeEl(); },
  getElementById() { return null; },
  head: { appendChild() {} },
  addEventListener() {},
};
globalThis.window = globalThis;
// The window's keydown listeners (progress.js takes Escape on the loading
// screen ahead of the page).
const windowKeys = [];
globalThis.addEventListener = (type, fn) => { if (type === 'keydown') windowKeys.push(fn); };
const pressKey = code => {
  const e = { code, repeat: false, prevented: false, stopped: false,
              preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
  for (const fn of windowKeys) fn(e);
  return e;
};
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
globalThis.performance = { now: () => 0 };

await import('./audio.js');

// The briefing module as progress.js sees it: paint/layout/hover recorded.
function makeBriefingStub() {
  const calls = { paint: [], layout: [], hover: [], release: 0 };
  return {
    canvas: makeEl('canvas'),
    calls,
    paint(p) { calls.paint.push(p); },
    layout(...args) { calls.layout.push(args); },
    hover(on) { calls.hover.push(on); },
    release() { calls.release += 1; },
  };
}

function build(briefing) {
  const host = makeEl();
  host.querySelector = () => null;
  return createLoadOverlay(host, { placement: 'authentic', briefing });
}

// -- markup: the canvas is the screen; the DOM dialog is gone ----------------
build(makeBriefingStub());
const screen = markup[markup.length - 1] || '';
results.markupNoDomDialog = !screen.includes('ld-brief-name') && !screen.includes('ld-brief-settings');
results.markupHasHitButton = screen.includes('ld-brief-btn') && screen.includes('aria-label="Ready"');
results.markupNoSplashPanel = !screen.includes('ld-briefing');
results.markupNoHeading = !screen.includes('MISSION BRIEFING');

// -- the briefing data is forwarded to the module ----------------------------
const briefingStub = makeBriefingStub();
const overlay = build(briefingStub);
const root = overlays[overlays.length - 1];
const els = root.children;
let readyClicks = 0;
const handle = overlay.begin('Wake', { onReady: () => { readyClicks += 1; } });
results.handleHasBriefing = typeof handle.briefing === 'function';

handle.briefing({
  objectives: 'This is a Conquest: Assault map.',
  mapType: 'ASSAULT MAP',
  mapId: 'BF1942',
  displayName: 'WAKE ISLAND',
  gameType: 'Conquest',
  flags: ['maps/_shared/hud/flag_ticket_jp.png', null],
});
const painted = briefingStub.calls.paint.at(-1);
results.paintForwardedName = painted.displayName;
results.paintForwardedFlags = painted.flags && painted.flags[0];

// survives null / undefined / an empty object
handle.briefing(null);
results.paintCleared = briefingStub.calls.paint.at(-1) === null;
handle.briefing(undefined);
handle.briefing({});
const storedGarbage = briefingStub.calls.paint.at(-1);
results.paintSurvivesEmpty = storedGarbage !== undefined
  && Object.keys(storedGarbage).length === 0;

// -- end() parks on the briefing screen until READY --------------------------
handle.step('report', { label: 'level report' });
handle.finish('report');
const ended = handle.end();
results.endReturnsPromise = ended instanceof Promise;
results.endOnce = handle.end() === ended;
await new Promise(resolve => setTimeout(resolve, 0));
results.stateBriefing = root.dataset.state === 'briefing';
results.layoutRan = briefingStub.calls.layout.length === 1;
results.paintRanOnEnd = typeof briefingStub.calls.paint.at(-1) === 'object';
els['.ld-brief-btn'].dispatch('mouseenter');
els['.ld-brief-btn'].dispatch('click');
results.readyFiresOnReady = readyClicks === 1;
results.readyClearsState = root.dataset.state === 'done';
results.hoverRelayed = briefingStub.calls.hover.includes(true);
// The screen fades for FADE_MS, then the overlay hides and the canvas lets
// its pane-sized pixels go; not before.
results.releasedDuringFade = briefingStub.calls.release;
await new Promise(resolve => setTimeout(resolve, 450));
results.releasedOnceHidden = { hidden: root.hidden, release: briefingStub.calls.release };

// -- a hold keeps the loading picture up, its step open, until it settles ----
// The level's warm-up (`level-load.js` `hold(warmups.level, { step: 'world' })`)
// and the briefing module's own art (`ready()`): the briefing never goes up
// over a level still building or a plate still loading.
{
  let artLoaded;
  const art = new Promise(resolve => { artLoaded = resolve; });
  const stub = { ...makeBriefingStub(), ready: () => art };
  const held = build(stub);
  const heldRoot = overlays[overlays.length - 1];
  let releaseWorld;
  const world = new Promise(resolve => { releaseWorld = resolve; });
  const h = held.begin('Bocage', {});
  h.step('scene', { weight: 88 });
  h.step('world', { weight: 6 });
  h.hold(world, { step: 'world' });
  const done = h.end();
  await new Promise(resolve => setTimeout(resolve, 0));
  results.heldStateBusy = heldRoot.dataset.state;
  results.heldPct = heldRoot.children['.ld-pct'].textContent;
  releaseWorld();
  await new Promise(resolve => setTimeout(resolve, 0));
  results.heldUntilArt = heldRoot.dataset.state;
  artLoaded();
  await new Promise(resolve => setTimeout(resolve, 0));
  results.releasedState = heldRoot.dataset.state;
  results.releasedPct = heldRoot.children['.ld-pct'].textContent;
  heldRoot.children['.ld-brief-btn'].dispatch('click');
  results.afterReady = heldRoot.dataset.state;
  // A second path's `end()` after READY must not raise the briefing again.
  await h.end();
  results.secondEndAfterReady = heldRoot.dataset.state;
  void done;
}

// -- an uncapped hold: the server's world dump, however long it takes ---------
// The cap (30 s) releases the ordinary holds; an uncapped one keeps the
// loading picture up, shows its status under the prompt, and Escape calls the
// page's way out while it waits (and not once the briefing is up).
{
  const held = build({ ...makeBriefingStub(), ready: () => Promise.resolve() });
  const heldRoot = overlays[overlays.length - 1];
  let cancels = 0;
  held.cancelWith(() => { cancels += 1; });
  let releaseServer;
  const server = new Promise(resolve => { releaseServer = resolve; });
  const realTimeout = globalThis.setTimeout;
  // Every long timer fires at once: the cap is spent.
  globalThis.setTimeout = (fn, ms, ...a) => realTimeout(fn, ms >= 1000 ? 0 : ms, ...a);
  const h = held.begin('Midway', {});
  h.step('scene', { weight: 88 });
  h.step('server', { weight: 20 });
  h.hold(new Promise(() => {}), {});                     // an ordinary hold that never settles
  h.hold(server, { step: 'server', uncapped: true,
                   status: () => ({ fraction: 0.4, text: "THE SERVER'S WORLD  ·  412 OBJECTS  ·  31 S" }) });
  const ended = h.end();
  await new Promise(resolve => realTimeout(resolve, 400));
  globalThis.setTimeout = realTimeout;
  results.uncappedStateAfterCap = heldRoot.dataset.state;
  results.uncappedStatus = heldRoot.children['.ld-hold'].textContent;
  results.uncappedCaptures = held.loadingCaptures();
  const esc = pressKey('Escape');
  results.uncappedEscCancels = cancels;
  results.uncappedEscStopped = esc.stopped;
  releaseServer(true);
  await new Promise(resolve => realTimeout(resolve, 0));
  await new Promise(resolve => realTimeout(resolve, 0));
  results.uncappedReleasedState = heldRoot.dataset.state;
  results.uncappedStatusCleared = heldRoot.children['.ld-hold'].textContent;
  pressKey('Escape');
  results.uncappedEscOnBriefing = cancels;
  held.cancelWith(null);
  void ended;
}

// -- a touch screen: no Escape key, so the prompt is the way out --------------
// A phone's join (2026-10-28) showed PRESS ESCAPE TO CANCEL with no key to press.
// With `touch` the prompt reads TAP HERE TO CANCEL and a tap on it is
// Escape's cancel, on the same screens; without it (node has no matchMedia,
// so `touchPrompt()` is false) the desktop line is unchanged.
{
  const keyed = build(makeBriefingStub());
  const keyedRoot = overlays[overlays.length - 1];
  keyed.begin('Wake', {});
  results.keyPrompt = keyedRoot.children['.ld-prompt'].textContent;
  results.keyPromptMarkup = (markup[markup.length - 1] || '').includes('PRESS ESCAPE TO CANCEL');
  results.keyNoTouchFlag = keyedRoot.dataset.touch === undefined;
  const host = makeEl();
  host.querySelector = () => null;
  const touched = createLoadOverlay(host, { placement: 'authentic', briefing: { ...makeBriefingStub(), ready: () => Promise.resolve() }, touch: true });
  const touchRoot = overlays[overlays.length - 1];
  results.touchPromptMarkup = (markup[markup.length - 1] || '').includes('TAP HERE TO CANCEL');
  results.touchFlag = touchRoot.dataset.touch;
  let cancels = 0;
  const tap = () => touchRoot.children['.ld-prompt'].dispatch('click');
  tap();
  results.touchTapBeforeCancelWith = cancels;
  touched.cancelWith(() => { cancels += 1; });
  const h = touched.begin('Midway', {});
  results.touchPrompt = touchRoot.children['.ld-prompt'].textContent;
  tap();
  results.touchTapBusy = cancels;
  h.fail('the server closed the connection');
  tap();
  results.touchTapError = cancels;
  const h2 = touched.begin('Midway', {});
  results.touchPromptAfterFail = touchRoot.children['.ld-prompt'].textContent;
  const ended = h2.end();
  await new Promise(resolve => setTimeout(resolve, 0));
  results.touchBriefingState = touchRoot.dataset.state;
  tap();
  results.touchTapOnBriefing = cancels;
  touched.cancelWith(null);
  void ended;
}

// -- the line over the plate: a replay's date and server, kept across loads ---
const noted = build(makeBriefingStub());
const notedRoot = overlays[overlays.length - 1];
noted.note('Replay  ·  27 Sep 2026, 14:09');
noted.begin('Kursk', {});
results.markupHasNote = screen.includes('class="ld-note"');
results.noteKeptAcrossBegin = notedRoot.children['.ld-note'].textContent;
noted.note('');
results.noteCleared = notedRoot.children['.ld-note'].textContent;

// -- corner placement: no briefing module, done means gone --------------------
const corner = build(null);
const cornerRoot = overlays[overlays.length - 1];
const cornerHandle = corner.begin('X', {});
results.cornerHasBriefing = typeof cornerHandle.briefing === 'function';
cornerHandle.briefing({ objectives: 'text' });
await cornerHandle.end();
results.cornerEndConceals = cornerRoot.dataset.state === 'done';

console.log(JSON.stringify(results));