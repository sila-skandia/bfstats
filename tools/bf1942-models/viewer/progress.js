// Load progress for the viewers.
//
// Two presentations share one API:
//   - placement: 'corner' — compact card for the models page
//   - anything else (map.html default) — authentic BF1942 loading screen:
//     fullscreen setLoadPicture art, menu_loading plate, loading_bar fill,
//     and optional loading music via LoadingAudioController
//
// Weighted steps keep the bar honest across an uneven pipeline (one ~70 MB
// scene glb against a 2 KB report and a handful of loose textures).

import { createLoadingAudioController } from './audio.js';

const STYLE_ID = 'ld-overlay-style';

const SHOW_DELAY_MS = 180;
/** The longest the loading picture waits on a hold (`handle.hold`) and the
 *  briefing's own art before the briefing goes up regardless: a hold that
 *  never settles must not strand the player on a full bar. An `uncapped` hold
 *  (the server's world dump on a relay page) is not cut short by it: it
 *  shows its progress instead (`status`), and Escape leaves (`cancelWith`). */
const BRIEFING_HOLD_MAX_MS = 30000;
/** How often an uncapped hold's `status` is read while it is open. */
const HOLD_STATUS_MS = 250;
/** How often the download line is read while the loading picture is up. */
const DETAIL_MS = 250;
const FADE_MS = 400;
const RATE_WINDOW_MS = 3000;

/** Retail's LOADING_PRESS_ESCAPE_TO_CANCEL, and what a touch screen, which
 *  has no Escape key, reads in its place: the line is a button there. */
const PROMPT_KEY = 'PRESS ESCAPE TO CANCEL';
const PROMPT_TOUCH = 'TAP HERE TO CANCEL';

/** A phone or tablet: its primary pointer is a finger, or it has touch and
 *  no fine pointer at all. Not map.html's `isTouchDevice`, whose narrow
 *  window rule would take Escape's prompt off a small desktop window. */
export function touchPrompt() {
  try {
    const mm = globalThis.matchMedia;
    if (typeof mm !== 'function') return false;
    if (mm('(pointer: coarse)').matches) return true;
    return (globalThis.navigator?.maxTouchPoints ?? 0) > 0 && !mm('(any-pointer: fine)').matches;
  } catch (_) {
    return false;
  }
}

const DEFAULT_CHROME = {
  plate: '_shared/load/menu_loading.png',
  bar: '_shared/load/loading_bar.png',
  music: '_shared/music/vehicle4.mp3',
  background: '_shared/load/western.webp',
};

function injectStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.ld-overlay {
  position: absolute;
  inset: 0;
  z-index: 20;
  display: block;
  pointer-events: none;
  opacity: 0;
  transition: opacity ${FADE_MS}ms cubic-bezier(0.4, 0, 0.2, 1);
  overflow: hidden;
  user-select: none;
  background: #000;
  font: 12px/1.5 var(--mm-font-mono, ui-monospace, "Geist Mono", "SF Mono", Menlo, monospace);
}
.ld-overlay[hidden] { display: none; }
.ld-overlay[data-shown="true"] { opacity: 1; }

.ld-overlay[data-placement="corner"] {
  display: grid;
  place-items: start end;
  padding: 16px;
  background: transparent;
  z-index: 6;
}
.ld-overlay[data-placement="corner"] .ld-bg-layer,
.ld-overlay[data-placement="corner"] .ld-stage {
  display: none;
}
.ld-overlay[data-placement="corner"] .ld-card { display: block; }
.ld-overlay:not([data-placement="corner"]) .ld-card { display: none; }

.ld-card {
  width: min(360px, calc(100% - 32px));
  padding: 12px 14px;
  background: var(--mm-bg, #131313);
  border: 1px solid var(--mm-rule-strong, #3d3d3d);
  border-radius: 2px;
  pointer-events: none;
}
.ld-overlay[data-placement="corner"] .ld-card { width: min(300px, 100%); }
.ld-card .ld-title {
  position: static;
  width: auto;
  height: auto;
  left: auto;
  top: auto;
  font: inherit;
  font-size: 10px;
  letter-spacing: .14em;
  text-transform: uppercase;
  color: var(--mm-accent-soft, #9aa666);
  margin-bottom: 9px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ld-bar {
  position: relative;
  height: 2px;
  background: var(--mm-bg-mute, #222222);
  overflow: hidden;
}
.ld-bar i {
  display: block;
  height: 100%;
  width: 0;
  background: var(--mm-accent, #7d8849);
  transition: width 160ms linear;
}
.ld-bar[data-indeterminate="true"] i {
  width: 34% !important;
  transition: none;
  animation: ld-sweep 1.1s ease-in-out infinite;
}
@keyframes ld-sweep {
  0%   { transform: translateX(-110%); }
  100% { transform: translateX(330%); }
}
.ld-meta {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  margin-top: 9px;
  color: var(--mm-ink, #ffffff);
  font-size: 11px;
}
.ld-phase { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ld-pct { color: var(--mm-accent-soft, #9aa666); font-variant-numeric: tabular-nums; }
.ld-sub {
  margin-top: 4px;
  color: var(--mm-ink-muted, #8a8a8a);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  min-height: 15px;
}
.ld-overlay[data-state="error"] .ld-card .ld-title,
.ld-overlay[data-state="error"] .ld-pct { color: var(--mm-load-busy, #c5a23a); }
.ld-overlay[data-state="error"] .ld-bar i { background: var(--mm-load-busy, #c5a23a); }

.ld-bg-layer {
  position: absolute;
  inset: 0;
  overflow: hidden;
}
.ld-bg-img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center;
  pointer-events: none;
}
.ld-overlay[data-art="none"] .ld-bg-img { display: none; }
/* A picture the game places in its 800x600 menu space rather than full
   screen (\`begin\`'s \`backgroundRect\`): the menu is stretched to the screen,
   so the rect is in percent of the pane and the picture fills it unscaled
   by aspect, as retail draws it. The join screen's Menu/Background.tga sits
   at (0, 85, 800, 450), letterboxed in black. */
.ld-overlay[data-bg-rect="true"] .ld-bg-img {
  inset: auto;
  left: var(--ld-bg-x); top: var(--ld-bg-y);
  width: var(--ld-bg-w); height: var(--ld-bg-h);
  object-fit: fill;
}
.ld-stage {
  position: absolute;
  width: 800px;
  height: 600px;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%) scale(var(--ld-scale, 1));
  transform-origin: center center;
  pointer-events: none;
}
.ld-box {
  position: absolute;
  left: 260px;
  top: 465px;
  width: 290px;
  height: 64px;
  background-image: var(--ld-menu-loading-img);
  background-size: 290px 64px;
  background-repeat: no-repeat;
  box-sizing: border-box;
}
.ld-stage .ld-title {
  position: absolute;
  left: 10px;
  top: 6px;
  width: 268px;
  height: 16px;
  font-family: "Trebuchet MS", "Lucida Grande", "Segoe UI", sans-serif;
  font-size: 11px;
  font-weight: 700;
  line-height: 16px;
  color: #000;
  letter-spacing: 0.5px;
  text-transform: uppercase;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ld-trough {
  position: absolute;
  left: 17px;
  top: 33px;
  width: 258px;
  height: 18px;
  border: 1px solid #8c8c8c;
  box-sizing: border-box;
  background: #000;
  overflow: hidden;
}
.ld-fill {
  position: absolute;
  left: 1px;
  top: 1px;
  height: 14px;
  width: 0;
  max-width: 256px;
  background-image: var(--ld-loading-bar-img);
  background-size: 256px 14px;
  background-repeat: no-repeat;
  background-color: var(--ld-fill-color, #847d4a);
  transition: width 120ms linear;
}
.ld-overlay[data-theme="eod"] {
  --ld-fill-color: #f7e7b5;
}
.ld-prompt {
  position: absolute;
  left: 0;
  top: 535px;
  width: 800px;
  height: 20px;
  text-align: center;
  font-family: var(--mm-font-mono, monospace);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 1.5px;
  color: #d7baa6;
  text-transform: uppercase;
}
.ld-overlay[data-state="error"] .ld-prompt { color: #c5a23a; }
/* On a touch screen the prompt is the way out (TAP HERE TO CANCEL): a framed
   line in the prompt's own colour and type, its hit area grown past the frame
   so a thumb finds it on a phone, where the 800x600 stage draws at ~0.6
   (nothing here may clip: the grown area is the ::before). */
.ld-overlay[data-touch="true"] .ld-prompt {
  left: 50%;
  top: 537px;
  width: auto;
  min-width: 200px;
  max-width: 720px;
  height: 26px;
  line-height: 24px;
  padding: 0 18px;
  box-sizing: border-box;
  transform: translateX(-50%);
  border: 1px solid rgba(215, 186, 166, 0.55);
  background: rgba(0, 0, 0, 0.45);
  white-space: nowrap;
  cursor: pointer;
  pointer-events: auto;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
}
.ld-overlay[data-touch="true"] .ld-prompt::before {
  content: '';
  position: absolute;
  inset: -18px -40px;
}
.ld-overlay[data-touch="true"] .ld-prompt:active {
  background: rgba(215, 186, 166, 0.18);
  border-color: #d7baa6;
}
.ld-overlay[data-touch="true"][data-state="error"] .ld-prompt { border-color: rgba(197, 162, 58, 0.6); }
/* The download and hold lines move down past the frame. */
.ld-overlay[data-touch="true"] .ld-detail { top: 569px; }
.ld-overlay[data-touch="true"] .ld-hold { top: 585px; }
/* A line over the plate about what is loading: a replay's date and server
   (\`note\`). Not the game's; lit and shadowed to read over any art. */
.ld-note {
  position: absolute;
  left: 40px;
  top: 440px;
  width: 720px;
  height: 18px;
  text-align: center;
  font-family: var(--mm-font-mono, monospace);
  font-size: 10px;
  font-weight: 600;
  line-height: 18px;
  letter-spacing: 1.5px;
  color: #efe4c4;
  text-transform: uppercase;
  text-shadow: 0 1px 2px rgba(0, 0, 0, .95), 0 0 8px rgba(0, 0, 0, .8);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ld-note:empty { display: none; }
/* What is downloading, under the prompt (\`downloads\`): files and bytes in
   against those asked for, so a bar parked on one number reads as working.
   Not the game's: retail loaded from disk. */
.ld-detail {
  position: absolute;
  left: 40px;
  top: 553px;
  width: 720px;
  height: 16px;
  text-align: center;
  font-family: var(--mm-font-mono, monospace);
  font-size: 9px;
  font-weight: 600;
  line-height: 16px;
  letter-spacing: 1.5px;
  color: #b9ad8c;
  text-transform: uppercase;
  font-variant-numeric: tabular-nums;
  text-shadow: 0 1px 2px rgba(0, 0, 0, .95);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ld-detail:empty { display: none; }
.ld-overlay[data-state="error"] .ld-detail { display: none; }
/* What an uncapped hold is waiting for, under the download line (\`hold\`'s
   \`status\`): the server's world as it arrives. Not the game's; retail's
   phase text is not known. */
.ld-hold {
  position: absolute;
  left: 40px;
  top: 569px;
  width: 720px;
  height: 16px;
  text-align: center;
  font-family: var(--mm-font-mono, monospace);
  font-size: 9px;
  font-weight: 600;
  line-height: 16px;
  letter-spacing: 1.5px;
  color: #b9ad8c;
  text-transform: uppercase;
  text-shadow: 0 1px 2px rgba(0, 0, 0, .95);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ld-hold:empty { display: none; }
/* --- the mission briefing screen (post-load, READY-gated) ----------------
   The game's second phase: over the live 3D scene, the mp_briefing plate
   with the map name, the teams, the game type, the settings block and the
   objectives/comments boxes, then the READY row. The pixels are the
   briefing-screen module's canvas (the game's own plate, faces and knapp
   plates); the overlay only hosts it and keeps the READY hit area, an
   invisible button laid over the drawn plate by the module's layout(). */
.ld-overlay[data-state="briefing"] { background: transparent; }
.ld-overlay[data-state="briefing"] .ld-bg-layer,
.ld-overlay[data-state="briefing"] .ld-box,
.ld-overlay[data-state="briefing"] .ld-note,
.ld-overlay[data-state="briefing"] .ld-hold,
.ld-overlay[data-state="briefing"] .ld-detail,
.ld-overlay[data-state="briefing"] .ld-prompt { display: none; }
.ld-brief-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: none;
  pointer-events: none;
  z-index: 1;
}
.ld-overlay[data-state="briefing"] .ld-brief-canvas { display: block; }
.ld-brief-btn {
  /* The drawn READY button is canvas; this is its hit area. */
  position: absolute;
  left: 0;
  top: 0;
  width: 108px;
  height: 25px;
  border: 0;
  padding: 0;
  background: transparent;
  color: transparent;
  cursor: pointer;
  outline: none;
  display: none;
  pointer-events: auto;
  z-index: 2;
  font-size: 0;
}
.ld-overlay[data-state="briefing"] .ld-brief-btn { display: block; }

body.is-portrait .ld-overlay { display: none; }
@media (prefers-reduced-motion: reduce) {
  .ld-overlay, .ld-bar i, .ld-fill { transition: none; }
  .ld-bar[data-indeterminate="true"] i { animation: none; }
}
`;
  document.head.appendChild(style);
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 MB';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

function formatRate(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return null;
  if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(0)} KB/s`;
  return `${(bytesPerSecond / 1048576).toFixed(1)} MB/s`;
}

/** A byte rate over the last RATE_WINDOW_MS, fed one total at a time. */
function rateMeter() {
  let samples = [];
  const read = loaded => {
    const now = performance.now();
    samples.push({ t: now, bytes: loaded });
    while (samples.length > 2 && now - samples[0].t > RATE_WINDOW_MS) samples.shift();
    const first = samples[0];
    const elapsed = (now - first.t) / 1000;
    if (elapsed < 0.35) return null;
    const moved = loaded - first.bytes;
    return moved > 0 ? moved / elapsed : null;
  };
  read.reset = () => { samples = []; };
  return read;
}

/** The download line: `23 / 41 FILES · 54.3 / 78.0 MB · 4.2 MB/S`, or with
 *  every file in, what the load is still doing (`phase`). The counts grow as
 *  the page asks for more (a replay's vehicles after the level's scene). */
export function downloadLine(snap, speed = null, phase = '') {
  if (!snap || !snap.files) return phase || '';
  const bytes = snap.total > 0 ? `${formatBytes(snap.loaded)} / ${formatBytes(snap.total)}` : '';
  if (snap.active > 0) {
    const parts = [`${snap.done} / ${snap.files} FILES`];
    if (bytes) parts.push(bytes);
    const rate = formatRate(speed);
    if (rate) parts.push(rate);
    return parts.join('  \u00b7  ');
  }
  const parts = [`${snap.files} ${snap.files === 1 ? 'FILE' : 'FILES'} IN`];
  if (snap.total > 0) parts.push(formatBytes(snap.total));
  if (phase) parts.push(phase);
  return parts.join('  \u00b7  ');
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 1) return 'almost there';
  if (seconds < 60) return `${Math.ceil(seconds)}s left`;
  return `${Math.floor(seconds / 60)}m ${String(Math.ceil(seconds % 60)).padStart(2, '0')}s left`;
}

function resolveUrl(base, rel) {
  if (!rel) return '';
  if (/^(?:https?:|data:|blob:)/i.test(rel)) return rel;
  const root = (base || '').replace(/\/+$/, '');
  const path = String(rel).replace(/^\/+/, '');
  return root ? `${root}/${path}` : path;
}

function cssUrl(url) {
  return `url("${String(url).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}")`;
}

function loadingTitle(name, explicit) {
  if (explicit) {
    const t = String(explicit).trim();
    return /^loading\b/i.test(t) ? t.toUpperCase() : `LOADING ${t.toUpperCase()}`;
  }
  const clean = String(name || 'MAP').replace(/_/g, ' ').trim().toUpperCase();
  return `LOADING ${clean}`;
}

/** `placement`: 'corner' for the models page, otherwise authentic map load.
 *  `briefing` hosts the mission-briefing screen ({ canvas, paint, layout,
 *  hover } — `briefing-screen.js`); the overlay parks on it once the level is
 *  up and the player has not accepted the briefing yet. */
export function createLoadOverlay(host, {
  placement = 'authentic',
  assetBase = 'maps',
  audioController = null,
  audioOptions = undefined,
  briefing = null,
  vanillaBase = 'maps',
  touch = touchPrompt(),
  downloads = null,
} = {}) {
  injectStyle();
  const promptText = touch ? PROMPT_TOUCH : PROMPT_KEY;

  const authentic = placement !== 'corner';
  const root = document.createElement('div');
  root.className = 'ld-overlay';
  root.dataset.placement = authentic ? 'authentic' : 'corner';
  root.hidden = true;
  root.setAttribute('role', 'status');
  root.setAttribute('aria-live', 'polite');
  // Whoever shows a load its own way watches it (`watch`): the dogfight
  // school's briefing (dogfight-briefing.js) mirrors the bar and waits for
  // the level.
  const watchers = new Set();
  let shownFraction = 0;
  /** What the last `fail` said, for a watcher that reports it elsewhere. */
  let failMessage = null;
  const watched = () => ({ fraction: shownFraction, state: root.dataset.state ?? 'idle', hidden: root.hidden,
                           message: root.dataset.state === 'error' ? failMessage : null });
  const emit = () => { for (const fn of watchers) { try { fn(watched()); } catch (_) { /* the watcher's problem */ } } };
  try { new MutationObserver(emit).observe(root, { attributes: true, attributeFilter: ['data-state', 'hidden'] }); } catch (_) { /* no DOM */ }

  if (authentic) {
    root.innerHTML =
      '<div class="ld-bg-layer" aria-hidden="true"><img class="ld-bg-img" alt=""></div>' +
      '<div class="ld-stage">' +
      '<div class="ld-note"></div>' +
      '<div class="ld-box">' +
      '<div class="ld-title"></div>' +
      '<div class="ld-trough" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">' +
      '<div class="ld-fill"></div>' +
      '</div></div>' +
      `<div class="ld-prompt">${promptText}</div>` +
      '<div class="ld-detail"></div>' +
      '<div class="ld-hold"></div>' +
      '</div>' +
      '<button class="ld-brief-btn" type="button" aria-label="Ready" hidden></button>' +
      '<div class="ld-card" hidden>' +
      '<div class="ld-title"></div>' +
      '<div class="ld-bar"><i></i></div>' +
      '<div class="ld-meta"><span class="ld-phase"></span><span class="ld-pct"></span></div>' +
      '<div class="ld-sub"></div>' +
      '</div>';
  } else {
    root.innerHTML =
      '<div class="ld-card">' +
      '<div class="ld-title"></div>' +
      '<div class="ld-bar"><i></i></div>' +
      '<div class="ld-meta"><span class="ld-phase"></span><span class="ld-pct"></span></div>' +
      '<div class="ld-sub"></div>' +
      '</div>';
  }
  host.appendChild(root);

  const elBg = root.querySelector('.ld-bg-img');
  const elStage = root.querySelector('.ld-stage');
  const elAuthTitle = authentic ? root.querySelector('.ld-box .ld-title') : null;
  const elReadyBtn = authentic ? root.querySelector('.ld-brief-btn') : null;
  const elTrough = root.querySelector('.ld-trough');
  const elFill = root.querySelector('.ld-fill');
  const elPrompt = root.querySelector('.ld-prompt');
  const elNote = root.querySelector('.ld-note');
  const elHold = root.querySelector('.ld-hold');
  const elDetail = root.querySelector('.ld-detail');
  const elCardTitle = root.querySelector('.ld-card .ld-title') || root.querySelector('.ld-title');
  const elBar = root.querySelector('.ld-bar');
  const elBarFill = root.querySelector('.ld-bar i');
  const elPhase = root.querySelector('.ld-phase');
  const elPct = root.querySelector('.ld-pct');
  const elSub = root.querySelector('.ld-sub');

  // The briefing module and its last payload; declared here so the canvas
  // can be hosted before the state machinery below assigns the rest.
  let briefingScreen = null;
  let lastBriefing = null;
  if (authentic && briefing?.canvas) {
    elStage.after(briefing.canvas);
    briefingScreen = briefing;
  }

  /** @type {Map<string, {label: string, weight: number, fraction: number|null, done: boolean, loaded: number, total: number, started: boolean}>} */
  const steps = new Map();
  let showTimer = null;
  let hideTimer = null;
  let visible = false;
  let generation = 0;
  let displayFraction = 0;
  let animFrame = 0;
  let backgroundGen = 0;
  let base = assetBase;
  let audio = audioController;
  if (authentic && !audio && audioOptions !== null) {
    try {
      audio = createLoadingAudioController(audioOptions || {});
    } catch (_) {
      audio = null;
    }
  }
  if (authentic && audio) {
    try { audio.attachUnmuteButton(root); } catch (_) { /* headless */ }
  }

  /** The briefing screen's handshake: `end()` parks the overlay on the
   *  briefing state and hands back a promise; READY settles it and fires the
   *  page's `onReady` (which opens the spawn screen). Both are per-generation
   *  state — a new `begin()` retires whatever the last load owed. */
  let readyResolve = null;
  let readyCallback = null;
  let acceptBriefing = null;
  /** What the load's last step leaves running that the briefing must wait
   *  for (`handle.hold`): the level's warm-up, whose program links and
   *  texture uploads block the page for a second or more after the bar is
   *  full. Per generation. */
  let holds = [];
  /** `end()`'s answer for this generation: the load ends once, however many
   *  of its paths call it (the texture queue and the level's own tail can
   *  both), and a second call must not raise the briefing again after READY. */
  let ending = null;
  /** Steps a hold keeps open past `end()` (`hold`'s `step`). */
  const heldSteps = new Set();
  /** Holds the cap does not cut short (`hold`'s `uncapped`). Per generation. */
  let uncappedHolds = [];
  /** The open holds' status readers and their poll (`hold`'s `status`). */
  const holdStatus = new Map();
  let holdStatusTimer = null;
  /** Escape's way out of a load in progress (`cancelWith`), kept across loads. */
  let cancelLoad = null;
  function pollHoldStatus() {
    if (!holdStatus.size) {
      clearInterval(holdStatusTimer);
      holdStatusTimer = null;
      if (elHold) elHold.textContent = '';
      return;
    }
    let text = '';
    for (const [key, read] of holdStatus) {
      let got = null;
      try { got = read(); } catch (_) { got = null; }
      if (!got) continue;
      const step = steps.get(key);
      if (step && !step.done && Number.isFinite(got.fraction)) {
        step.started = true;
        step.fraction = Math.max(step.fraction ?? 0, Math.min(0.99, Math.max(0, got.fraction)));
      }
      if (got.text) text = String(got.text);
    }
    if (elHold) elHold.textContent = text;
    render();
  }
  function stopHoldStatus() {
    holdStatus.clear();
    clearInterval(holdStatusTimer);
    holdStatusTimer = null;
    if (elHold) elHold.textContent = '';
  }
  // Escape on the loading screen is retail's LOADING_PRESS_ESCAPE_TO_CANCEL:
  // the load is given up and the player goes back to the menu. Captured ahead
  // of the page's own keys, and only while the screen is up and not on the
  // briefing (which has its own keys).
  const canCancel = () => Boolean(cancelLoad) && !root.hidden
    && (root.dataset.state === 'busy' || root.dataset.state === 'error');
  globalThis.addEventListener?.('keydown', e => {
    if (e.code !== 'Escape' || e.repeat || !canCancel()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    try { cancelLoad(); } catch (_) { /* the page's own concern */ }
  }, true);
  // A touch screen has no Escape: the prompt is a button that does what
  // Escape does, on the same screens (a phone's join, 2026-10-28).
  if (touch && elPrompt) {
    root.dataset.touch = 'true';
    elPrompt.setAttribute('role', 'button');
    elPrompt.setAttribute('tabindex', '0');
    elPrompt.addEventListener('click', e => {
      if (!canCancel()) return;
      e?.preventDefault?.();
      e?.stopPropagation?.();
      try { cancelLoad(); } catch (_) { /* the page's own concern */ }
    });
  }
  if (elReadyBtn) {
    // The READY click's own body: leave the briefing state, fade out and
    // settle — the button's click and Enter's accept share it.
    acceptBriefing = () => {
      root.dataset.state = 'done';
      const settle = readyResolve;
      const callback = readyCallback;
      readyResolve = null;
      readyCallback = null;
      const fade = audio?.fadeOut?.(800);
      if (visible) conceal();
      else hideRoot();
      if (callback) { try { callback(); } catch (_) { /* the page's problem */ } }
      if (settle) (fade || Promise.resolve()).then(settle, settle);
    };
    elReadyBtn.addEventListener('click', acceptBriefing);
    // The knapp hover lives on the canvas; the transparent hit area relays it.
    elReadyBtn.addEventListener('mouseenter', () => briefing?.hover?.(true));
    elReadyBtn.addEventListener('mouseleave', () => briefing?.hover?.(false));
  }

  function clearTimers() {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    showTimer = null;
    hideTimer = null;
  }

  function fitStage() {
    if (!elStage || !host) return;
    const w = host.clientWidth || 800;
    const h = host.clientHeight || 600;
    const s = Math.min(w / 800, h / 600);
    elStage.style.setProperty('--ld-scale', String(s > 0 ? s : 1));
    // The briefing canvas fills the pane itself and maps the virtual space
    // onto it at the current size (deploy-screen's trick), so it needs its
    // own layout pass — and the READY hit area rides along.
    if (briefing && visible && root.dataset.state === 'briefing') {
      briefing.layout(w, h, globalThis.devicePixelRatio || 1, elReadyBtn);
    }
  }

  let resizeObs = null;
  if (authentic && typeof ResizeObserver === 'function') {
    resizeObs = new ResizeObserver(fitStage);
    resizeObs.observe(host);
    fitStage();
  }

  function reveal() {
    showTimer = null;
    root.hidden = false;
    fitStage();
    void root.offsetWidth;
    root.dataset.shown = 'true';
    visible = true;
  }

  function conceal() {
    root.dataset.shown = 'false';
    visible = false;
    hideTimer = setTimeout(hideRoot, FADE_MS);
  }

  /** Hidden, the briefing's canvas lets its pane-sized pixels go
   *  (`briefing-screen.js` `release`); the next briefing lays it out again. */
  function hideRoot() {
    root.hidden = true;
    briefing?.release?.();
  }

  function totals() {
    let weightSum = 0;
    let progressed = 0;
    let loaded = 0;
    let total = 0;
    let unknown = false;
    let active = null;
    for (const step of steps.values()) {
      weightSum += step.weight;
      const fraction = step.done ? 1 : step.fraction;
      if (fraction == null) {
        if (step.started) unknown = true;
      } else {
        progressed += step.weight * fraction;
      }
      loaded += step.loaded;
      total += step.total;
      if (!active && !step.done) active = step;
    }
    return {
      fraction: weightSum ? progressed / weightSum : 0,
      unknown,
      loaded,
      total,
      active,
    };
  }

  const rate = rateMeter();
  const downloadRate = rateMeter();
  /** The download line's poll, while the loading picture is up. */
  let detailTimer = null;
  function paintDetail() {
    if (!elDetail) return;
    if (!downloads || root.dataset.state !== 'busy') { stopDetail(); return; }
    let snap = null;
    try { snap = downloads.snapshot(); } catch (_) { snap = null; }
    const speed = snap?.active ? downloadRate(snap.loaded) : null;
    const { active } = totals();
    elDetail.textContent = downloadLine(snap, speed, active ? active.label.replace(/ \d+\/\d+$/, '') : '');
  }
  function stopDetail() {
    clearInterval(detailTimer);
    detailTimer = null;
  }
  function startDetail() {
    stopDetail();
    downloadRate.reset();
    if (elDetail) elDetail.textContent = '';
    if (!elDetail || !downloads) return;
    try { downloads.reset(); } catch (_) { /* a nicety */ }
    paintDetail();
    detailTimer = setInterval(paintDetail, DETAIL_MS);
  }

  function stopAnim() {
    if (animFrame) {
      cancelAnimationFrame(animFrame);
      animFrame = 0;
    }
  }

  function tickAnim() {
    animFrame = 0;
    const { fraction, unknown } = totals();
    const target = unknown && fraction < 1 ? Math.max(displayFraction, fraction) : fraction;
    const delta = target - displayFraction;
    if (Math.abs(delta) > 0.0005) {
      displayFraction += delta * Math.min(1, 0.18);
      animFrame = requestAnimationFrame(tickAnim);
    } else {
      displayFraction = target;
    }
    paintBar(displayFraction, unknown && fraction < 1);
  }

  function paintBar(fraction, indeterminate) {
    const pct = Math.min(100, Math.max(0, fraction * 100));
    const shown = indeterminate ? Math.min(99, Math.floor(pct)) : (fraction >= 1 ? 100 : Math.min(99, Math.floor(pct)));
    if (elFill) {
      elFill.style.width = indeterminate ? `${Math.max(8, pct * 0.34).toFixed(1)}%` : `${((pct / 100) * 256).toFixed(1)}px`;
    }
    if (elTrough) elTrough.setAttribute('aria-valuenow', String(shown));
    if (elBar) elBar.dataset.indeterminate = String(!!indeterminate);
    if (elBarFill && !indeterminate) elBarFill.style.width = `${pct.toFixed(1)}%`;
    if (elPct) elPct.textContent = indeterminate ? '' : `${shown}%`;
    shownFraction = Math.min(1, Math.max(0, fraction));
    if (watchers.size) emit();
  }

  function render() {
    const { fraction, unknown, loaded, total, active } = totals();
    const indeterminate = unknown && fraction < 1;
    if (!animFrame) animFrame = requestAnimationFrame(tickAnim);

    if (elPhase) elPhase.textContent = active ? active.label : 'finishing';

    if (elSub) {
      const parts = [];
      if (total > 0) parts.push(`${formatBytes(loaded)} / ${formatBytes(total)}`);
      else if (loaded > 0) parts.push(formatBytes(loaded));
      const speed = loaded > 0 ? rate(loaded) : null;
      const speedText = formatRate(speed);
      if (speedText) parts.push(speedText);
      const eta = speed && total > loaded ? formatEta((total - loaded) / speed) : null;
      if (eta) parts.push(eta);
      if (!parts.length && active && active.total > 0) {
        parts.push(`${active.loaded} / ${active.total}`);
      }
      elSub.textContent = parts.join('  ·  ');
    }
  }

  function applyChrome(opts = {}) {
    base = opts.assetBase || base || assetBase;
    const theme = opts.theme || 'vanilla';
    root.dataset.theme = theme;
    const plate = resolveUrl(base, opts.plate || DEFAULT_CHROME.plate);
    const bar = resolveUrl(base, opts.bar || DEFAULT_CHROME.bar);
    root.style.setProperty('--ld-menu-loading-img', cssUrl(plate));
    root.style.setProperty('--ld-loading-bar-img', cssUrl(bar));
    if (elBg) paintBackground(opts);
  }

  /** The loading picture, with a way out of a 404. A tree can declare a
   *  picture it does not hold (a re-bake replaced the level's directory and
   *  its `load.webp` went with it), and an `<img>` with no picture is a black
   *  square on a black overlay. On an error the next of: whatever the page's
   *  `backgroundFallbacks()` names (vanilla's picture for the same level),
   *  this tree's default, vanilla's default (`level-art.js`). With none left
   *  the image is taken out, so no broken-image glyph is drawn. A level whose
   *  row names no picture at all asks `backgroundFallbacks()` first, so an
   *  inherited level shows vanilla's picture and not the theatre default. */
  function paintBackground(opts) {
    const gen = ++backgroundGen;
    const tried = new Set();
    const defaults = [
      resolveUrl(base, DEFAULT_CHROME.background),
      resolveUrl(vanillaBase, DEFAULT_CHROME.background),
    ];
    let queue = null;
    const show = url => {
      tried.add(url);
      elBg.src = url;
    };
    /** What the page names beyond the row's own picture, read once. */
    const named = async () => {
      try {
        const later = typeof opts.backgroundFallbacks === 'function'
          ? await opts.backgroundFallbacks() : opts.backgroundFallbacks;
        return Array.isArray(later) ? later.filter(Boolean) : [];
      } catch (_) {
        return [];   // the defaults still apply
      }
    };
    /** Show the next picture not yet tried; none left takes the image out. */
    const next = async () => {
      if (!queue) {
        const later = await named();
        if (gen !== backgroundGen) return;
        queue = [...later, ...defaults];
      }
      while (queue.length) {
        const url = queue.shift();
        if (url && !tried.has(url)) { show(url); return; }
      }
      elBg.removeAttribute('src');
      root.dataset.art = 'none';
    };
    elBg.onerror = () => { if (gen === backgroundGen) next(); };
    delete root.dataset.art;
    if (opts.background || !opts.backgroundFallbacks) show(resolveUrl(base, opts.background || DEFAULT_CHROME.background));
    else next();
  }

  /** Fill the mission-briefing screen. `data` is the report's `briefing`
   *  object (objectives/mapType/mapId — extracted, plain English from
   *  Menu/Init.con + the chain lexicon, so no player-name decoding applies)
   *  plus what the page composes at worldReady: `displayName` (maps.json's
   *  canonical title), `gameType` (the level's gameplay mode) and `flags`
   *  (the two sides' hud-pack flag URLs, null where a side has no drawable
   *  nation). A level that ships no trio shows the screen with empty boxes,
   *  the way the game does. `null` clears it between levels. */
  function setBriefing(data) {
    lastBriefing = (data && typeof data === 'object') ? data : null;
    if (briefingScreen) briefingScreen.paint(lastBriefing);
  }

  function handle(gen) {
    const live = () => gen === generation;
    return {
      /** The mission-briefing screen's data (the report's `briefing` from
       *  scene.json — objectives/mapType/mapId — plus the page's
       *  displayName/gameType/flags). The screen itself goes up when the
       *  load ends, over the live level, and gates the join behind READY. */
      briefing(data) {
        if (!live()) return;
        setBriefing(data);
      },

      /** Read the holds' status now rather than at the next poll: a stage
       *  that starts just before seconds of work on the main thread is said
       *  before it starts. */
      refreshStatus() {
        if (live() && holdStatus.size) pollHoldStatus();
      },

      /** Keep the loading picture up, its bar full, until `promise` settles
       *  as well as the bar: work the load starts and does not wait for
       *  (the level's warm-up) and that would otherwise stall the briefing
       *  screen's first frames. */
      hold(promise, { step = null, uncapped = false, status = null } = {}) {
        if (!live() || !promise) return;
        const settled = Promise.resolve(promise).catch(() => null);
        (uncapped ? uncappedHolds : holds).push(settled);
        if (step && typeof status === 'function') {
          holdStatus.set(step, status);
          if (!holdStatusTimer) holdStatusTimer = setInterval(pollHoldStatus, HOLD_STATUS_MS);
          settled.then(() => {
            if (!live() || holdStatus.get(step) !== status) return;
            holdStatus.delete(step);
            pollHoldStatus();
          });
        }
        if (step && steps.has(step)) {
          heldSteps.add(step);
          settled.then(() => {
            if (!live()) return;
            heldSteps.delete(step);
            const held = steps.get(step);
            if (held && !held.done) { held.done = true; held.fraction = 1; render(); }
          });
        }
      },

      step(key, { label, weight = 1 } = {}) {
        if (!live()) return;
        steps.set(key, {
          label: label || key,
          weight,
          fraction: null,
          started: false,
          done: false,
          loaded: 0,
          total: 0,
        });
        render();
      },

      bytes(key, loaded, total) {
        if (!live()) return;
        const step = steps.get(key);
        if (!step || step.done) return;
        step.started = true;
        step.loaded = loaded || 0;
        step.total = total > 0 ? total : 0;
        step.fraction = step.total ? Math.min(1, step.loaded / step.total) : null;
        render();
      },

      count(key, done, total) {
        if (!live()) return;
        const step = steps.get(key);
        if (!step || step.done) return;
        step.started = true;
        step.fraction = total > 0 ? Math.min(1, done / total) : null;
        step.label = total > 0
          ? `${step.label.replace(/ \d+\/\d+$/, '')} ${done}/${total}`
          : step.label;
        render();
      },

      finish(key) {
        if (!live()) return;
        const step = steps.get(key);
        if (!step) return;
        step.done = true;
        step.fraction = 1;
        if (step.total) step.loaded = step.total;
        render();
      },

      end() {
        if (!live()) return;
        if (ending) return ending;
        if (root.dataset.state === 'error') return;
        // A held step (`hold(promise, { step })`) stays open until its hold
        // settles, so the bar shows what is left instead of a full bar that
        // waits; every other step is done.
        const fill = () => {
          for (const step of steps.values()) {
            step.done = true;
            step.fraction = 1;
          }
          displayFraction = 1;
          paintBar(1, false);
          if (elPct) elPct.textContent = '100%';
          stopAnim();
        };
        clearTimeout(showTimer);
        showTimer = null;
        if (briefingScreen && heldSteps.size) {
          for (const [key, step] of steps) {
            if (heldSteps.has(key)) continue;
            step.done = true;
            step.fraction = 1;
          }
          render();
        } else {
          fill();
        }
        if (briefingScreen) {
          // The game's second phase: the splash goes down, the briefing
          // screen comes up over the live level, and the loading music keeps
          // playing until the player accepts it. READY fades the music and
          // conceals the overlay (and settles the promise below). The splash
          // stays up, its bar full, until the holds and the briefing's own
          // art are in (`hold`, `briefingScreen.ready`): the level's warm-up
          // blocked the page for a second after the bar filled, over a
          // briefing that had not drawn yet.
          if (!visible) reveal();
          const gate = Promise.all([...holds,
            Promise.resolve(briefingScreen.ready?.()).catch(() => null)]);
          let cap = null;
          const capped = Promise.race([gate,
            new Promise(resolve => { cap = setTimeout(resolve, BRIEFING_HOLD_MAX_MS); })])
            .finally(() => clearTimeout(cap));
          // An uncapped hold waits however long it takes (a slow server's
          // world dump): the cap is for work that might never settle, and
          // this one says how it is going and can be left with Escape.
          ending = Promise.all([capped, ...uncappedHolds]).then(() => {
            // A load that failed while it was held keeps its message: the
            // briefing over a level that never came up was a blank screen.
            if (!live() || root.dataset.state === 'error') return undefined;
            stopHoldStatus();
            fill();
            root.dataset.state = 'briefing';
            briefingScreen.layout(
              host?.clientWidth || 800, host?.clientHeight || 600,
              globalThis.devicePixelRatio || 1, elReadyBtn);
            briefingScreen.paint(lastBriefing);
            return new Promise(resolve => { readyResolve = resolve; });
          });
          return ending;
        }
        // Corner placement has no briefing screen: done means gone.
        root.dataset.state = 'done';
        const fade = audio?.fadeOut?.(800);
        if (visible) conceal();
        else hideRoot();
        ending = fade || Promise.resolve();
        return ending;
      },

      fail(message) {
        if (!live()) return;
        stopHoldStatus();
        stopDetail();
        clearTimers();
        stopAnim();
        failMessage = message || 'load failed';
        root.dataset.state = 'error';
        if (!visible) reveal();
        if (elBar) elBar.dataset.indeterminate = 'false';
        if (elPhase) elPhase.textContent = 'failed';
        if (elPct) elPct.textContent = '';
        if (elSub) elSub.textContent = message || 'load failed';
        if (elPrompt) elPrompt.textContent = (message || 'LOAD FAILED').toUpperCase();
        try { audio?.cancel?.(); } catch (_) { /* ignore */ }
      },
    };
  }

  return {
    /** Call `fn({ fraction, state, hidden, message })` now and whenever the
     *  bar or the overlay's state moves (`state`: busy, briefing, done,
     *  error; `message` what `fail` said, on error). Returns the way to stop. */
    watch(fn) {
      watchers.add(fn);
      try { fn(watched()); } catch (_) { /* the watcher's problem */ }
      return () => watchers.delete(fn);
    },
    /** True while the overlay parks on the briefing screen: the keyboard is
     *  the briefing's, the way it is the console's or the Escape menu's. */
    briefingCaptures() {
      return Boolean(elReadyBtn) && root.dataset.state === 'briefing';
    },
    /** True while the loading picture is up (not the briefing): a modal
     *  that must be read goes above it (net-room.js `roomIssueShow`). */
    loadingCaptures() {
      return !root.hidden && (root.dataset.state === 'busy' || root.dataset.state === 'error');
    },
    /** Escape on the loading screen calls `fn` (null turns it off); kept
     *  across loads. Retail's LOADING_PRESS_ESCAPE_TO_CANCEL. */
    cancelWith(fn) {
      cancelLoad = typeof fn === 'function' ? fn : null;
    },
    /** Enter's way to accept the briefing — the READY click's own body. */
    acceptBriefing() {
      acceptBriefing?.();
    },
    /** A line over the plate, kept across loads until changed ('' clears
     *  it): a replay says when and where it was recorded. */
    note(text) {
      if (elNote) elNote.textContent = text || '';
    },
    /** The headline of the load in progress, replaced as it is (the join
     *  screen names the server's address once the relay has said it). */
    retitle(text) {
      if (elAuthTitle) elAuthTitle.textContent = text || '';
      if (elCardTitle) elCardTitle.textContent = text || '';
    },

    /**
     * Start a load. Second argument carries authentic-screen art and music:
     * `{ background, backgroundFallbacks, music, theme, title, assetBase }`.
     * `backgroundFallbacks` (an array of URLs the page can fetch, or a function
     * returning one, awaited only when the picture does not load) is where to
     * look next.
     */
    begin(title, options = {}) {
      // The page's own loading screen takes over from the boot loader
      // (play/boot-loader/entry.js), the scene shown while this code arrived.
      try { const boot = globalThis.__bootLoader; if (boot && !boot.held) boot.end(); } catch (_) { /* a nicety */ }
      generation += 1;
      clearTimers();
      stopAnim();
      steps.clear();
      rate.reset();
      displayFraction = 0;
      readyResolve = null;
      holds = [];
      uncappedHolds = [];
      stopHoldStatus();
      ending = null;
      heldSteps.clear();
      readyCallback = (options && typeof options.onReady === 'function')
        ? options.onReady : null;
      root.dataset.state = 'busy';
      startDetail();

      const opts = (options && typeof options === 'object') ? options : {};
      if (opts.assetBase) base = opts.assetBase;
      // `headline` is taken as it is: retail's join screen reads "CONNECTING
      // TO <addr>" (lexicon BRIEFING_CONNECT, BF1942.exe 0x0069f5e0), not
      // "LOADING ...".
      const headline = opts.headline ? String(opts.headline) : loadingTitle(title, opts.title);
      if (elAuthTitle) elAuthTitle.textContent = headline;
      if (elCardTitle) elCardTitle.textContent = authentic ? headline : (title || 'Loading');
      if (elPhase) elPhase.textContent = '';
      if (elPct) elPct.textContent = '';
      if (elSub) elSub.textContent = '';
      if (elPrompt) elPrompt.textContent = promptText;
      if (elBarFill) elBarFill.style.width = '0%';
      if (elBar) elBar.dataset.indeterminate = 'true';
      paintBar(0, true);

      // `backgroundRect: [x, y, w, h]` in the game's 800x600 menu space.
      const rect = Array.isArray(opts.backgroundRect) && opts.backgroundRect.length === 4 ? opts.backgroundRect : null;
      if (rect) {
        root.dataset.bgRect = 'true';
        const [x, y, w, h] = rect;
        root.style.setProperty('--ld-bg-x', `${(x / 800) * 100}%`);
        root.style.setProperty('--ld-bg-y', `${(y / 600) * 100}%`);
        root.style.setProperty('--ld-bg-w', `${(w / 800) * 100}%`);
        root.style.setProperty('--ld-bg-h', `${(h / 600) * 100}%`);
      } else {
        delete root.dataset.bgRect;
      }

      if (authentic) applyChrome(opts);

      if (authentic && audio) {
        const music = resolveUrl(base, opts.music || DEFAULT_CHROME.music);
        const fallback = resolveUrl(base, DEFAULT_CHROME.music);
        try { audio.start(music, fallback); } catch (_) { /* autoplay / missing */ }
      }

      if (!visible) {
        if (authentic) reveal();
        else showTimer = setTimeout(reveal, SHOW_DELAY_MS);
      }
      return handle(generation);
    },
  };
}
