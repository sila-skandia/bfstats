// The REPLAY tab's Shorts (features/replay-shorts, "The strip and the
// player"): the week's 9:16 clips of notable kills, cut from the shared
// recordings by the render job. They appear with their recordings and in the
// recent strip, and open in a full-screen player, one Short a screen.
//
// The strip is a row of cards that scrolls sideways; a card previews its clip
// muted under a mouse and opens the player on a click. The player is a
// vertical scroller snapped a Short a screen: the wheel, a swipe and the arrow
// keys move a Short at a time, the next one loading while this one plays. Each
// Short leads back into its recording, at the kill, with Watch the round.
//
// The Shorts are a nicety: a Shorts call that fails leaves the feed as it was,
// with no strip.

import { ago, clock, count, shortShareHref, watchHref } from '../recordings-api.js';
import { unrealBadge } from '../unreal-badge.js';
import { decodePlayerName } from '../vehicle-players.js';
import { createShortLoader, endBootShortLoader } from './short-loader.js';
import { createShortSocial } from './short-social.js';

const PAGE_SIZE = 24;
export const SHORTS_DAYS = 7;
/** Seconds of play that count as a view. */
const VIEW_AFTER = 2;
/** Fired on `document` as the Short player opens and closes, with
 *  `detail.open`. The front end silences the menu music while it is open. */
export const SHORT_PLAYER_EVENT = 'replay-short-player';

/** Whether `viewer` (recordings-api.js `viewer()`: `{ names, isAdmin }`) may
 *  take `short` down: an admin any, a creator the Shorts shared under one of
 *  their linked names. The API decides; this only shows the button. */
export function mayTakeDown(short, viewer) {
  if (!short || !viewer) return false;
  if (viewer.isAdmin) return true;
  return Boolean(short.creatorName) && (viewer.names ?? []).includes(short.creatorName);
}

/** Seconds of the round before the kill that Watch the round opens on. */
const LEAD_IN = 5;
const MUTE_KEY = 'bf42-shorts-sound';
const FILTER_KEY = 'bf42-shorts-filter';
const PLAYER_KEY = 'bf42-shorts-player';
const QUALITY_KEY = 'bf42-rolls-quality';

/** The strip's filters (the owner, 2026-11-04): each the kinds it pages
 *  through and the game's own radio-menu plate for it (`menu/Texture/Radio`,
 *  in the HUD pack). Crash reels and the rest are under All only. */
export const SHORT_FILTERS = Object.freeze([
  Object.freeze({ id: 'all', label: 'All', kinds: null, plate: null }),
  Object.freeze({ id: 'air', label: 'Air', kinds: ['air-to-air'], plate: 'icon_air_support' }),
  Object.freeze({ id: 'ground-to-air', label: 'Ground to air', kinds: ['tank-to-air', 'ground-to-air'], plate: 'icon_air_spotted' }),
  Object.freeze({ id: 'vehicle', label: 'Vehicle', kinds: ['tank-to-tank', 'tank-buster', 'naval'], plate: 'icon_armor_spotted' }),
  Object.freeze({ id: 'soldier', label: 'Soldier', kinds: ['long-shot'], plate: 'icon_inf_spotted' }),
  Object.freeze({ id: 'streak', label: 'Streak', kinds: ['streak'], plate: 'icon_attacking' }),
  Object.freeze({ id: 'asmr', label: 'ASMR', kinds: ['asmr'], plate: 'icon_fire' }),
  Object.freeze({ id: 'creators', label: 'Creators', kinds: ['creator'], plate: 'icon_follow' }),
  // The action rolls (features/action-roll): no radio plate says "a reel", so
  // a strip of film, drawn.
  Object.freeze({ id: 'rolls', label: 'Rolls', kinds: ['roll'], plate: null, glyph: 'reel' }),
  // Match recaps (features/match-recap): a round's moments one after another,
  // drawn as frames stacked behind a play mark.
  Object.freeze({ id: 'recaps', label: 'Recaps', kinds: ['recap'], plate: null, glyph: 'recap' }),
]);
/** A filter by its id; anything else is All. */
export const shortFilter = id => SHORT_FILTERS.find(f => f.id === id) ?? SHORT_FILTERS[0];

/** A Short's kind as its badge says it; `other` and unknown kinds are a Kill. */
const KINDS = {
  'air-to-air': 'Air to air',
  'tank-to-air': 'Tank downs plane',
  'ground-to-air': 'Ground to air',
  'tank-to-tank': 'Tank to tank',
  'tank-buster': 'Tank buster',
  naval: 'Naval',
  'long-shot': 'Long shot',
  'own-goal': 'Own goal',
  'spawn-death': 'Spawn and die',
  streak: 'Streak',
  creator: 'Creator',
  asmr: 'ASMR',
  roll: 'Roll',
  recap: 'Recap',
};
export const shortKindLabel = kind => KINDS[kind] ?? 'Kill';

/** Whether `short` is a landscape item, an action roll (features/action-roll,
 *  "Rolls in the strip") or a match recap (features/match-recap): 16:9 on its
 *  card and in the player. */
export const isLandscape = short => Boolean(short?.landscape) || short?.kind === 'roll' || short?.kind === 'recap';

/** A roll's length on its card, `1:12`; '' when it does not say. */
export function shortLength(seconds) {
  const s = Number(seconds);
  return Number.isFinite(s) && s > 0 ? clock(s) : '';
}

/** Below this many device pixels across, a roll plays its 1080p source. */
const HD_BELOW = 2560;

/** The quality a roll opens in: `'hd'` on a screen under 2560 device pixels
 *  across or with Save-Data on, else `'4k'`; always `'4k'` (its only source)
 *  when it has no HD. `null` for a Short, which has one source. */
export function rollQuality(short, { screenWidth = 0, pixelRatio = 1, saveData = false } = {}) {
  if (!isLandscape(short)) return null;
  if (!short.hdVideoUrl) return '4k';
  return saveData || screenWidth * (pixelRatio || 1) < HD_BELOW ? 'hd' : '4k';
}

/** The video for `short` at `quality` (`rollQuality`): the HD MP4 when asked
 *  for and there, else `videoUrl`. */
export const shortSource = (short, quality) => (quality === 'hd' && short?.hdVideoUrl ? short.hdVideoUrl : short?.videoUrl);

/** This screen, for `rollQuality`. */
function screenNow() {
  return {
    screenWidth: Number(globalThis.screen?.width) || 0,
    pixelRatio: Number(globalThis.devicePixelRatio) || 1,
    saveData: Boolean(globalThis.navigator?.connection?.saveData),
  };
}

/** `Gazala` for `gazala`, `El Alamein` for `el_alamein`: a level's name when
 *  the feed has not said its title. */
const levelWords = level => String(level || '').replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).trim();

/** `192 m`, or '' where no distance was measured. */
export function shortDistance(metres) {
  const m = Number(metres);
  return Number.isFinite(m) && m > 0 ? `${Math.round(m)} m` : '';
}

/** `1.2K views · 3 days ago`. */
export function shortMeta(short, now = Date.now()) {
  return [count(short?.views, 'view'), ago(short?.createdAt, now)].filter(Boolean).join(' · ');
}

/** Where in its round Watch the round opens a Short: a few seconds before the kill. */
export const shortWatchAt = killTime => Math.max(0, (Number(killTime) || 0) - LEAD_IN);

/** Where Watch the round opens `short`: a few seconds before a Short's kill,
 *  and a roll where it starts (`killTime` is the round second its take
 *  begins; there is no one kill to lead into). */
export const shortWatchTime = short => (isLandscape(short) ? Math.max(0, Number(short.killTime) || 0) : shortWatchAt(short?.killTime));

/** The replay page for a Short's round at the kill: the feed's own Watch for
 *  its recording (the API's recording, fetched by `recordingSlug`). */
export function shortWatchHref(short, recording, { root, fileUrl = path => path }) {
  return watchHref(recording, { root, fileUrl, at: shortWatchTime(short) });
}

/** The page's address with `short` open in the player, or none (`null`). */
export function shortAddress(href, slug) {
  const url = new URL(href);
  if (slug) url.searchParams.set('short', slug);
  else url.searchParams.delete('short');
  return url.href;
}

/** The page's address showing the strip's filters, so a filtered strip can be
 *  shared (the owner, 2026-11-04): `shorts=<filter id>` (none for All) and
 *  `shortsBy=<raw player name>` (none for everyone's). */
export function shortsFilterAddress(href, { filter = 'all', player = null } = {}) {
  const url = new URL(href);
  if (filter && filter !== 'all') url.searchParams.set('shorts', filter);
  else url.searchParams.delete('shorts');
  if (player) url.searchParams.set('shortsBy', player);
  else url.searchParams.delete('shortsBy');
  return url.href;
}

/** The filters a shared address asks for: `{ filter, player }`, each
 *  undefined when the address does not say (then the remembered one). */
export function shortsFilterOf(href) {
  const q = new URL(href).searchParams;
  return {
    filter: q.has('shorts') ? shortFilter(q.get('shorts')).id : undefined,
    player: q.has('shortsBy') ? q.get('shortsBy') || null : undefined,
  };
}

/** What the killer did to whom, decoded for display: `{ killer, victim,
 *  weapon, distance }`. */
export function shortLine(short) {
  return {
    killer: decodePlayerName(short?.killer ?? ''),
    victim: decodePlayerName(short?.victim ?? ''),
    weapon: short?.weapon || short?.killerVehicle || '',
    distance: shortDistance(short?.distance),
  };
}

const ICONS = {
  prev: '<path d="M10 3.2 5.2 8 10 12.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  next: '<path d="M6 3.2 10.8 8 6 12.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  up: '<path d="M3.2 10 8 5.2 12.8 10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  down: '<path d="M3.2 6 8 10.8 12.8 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  close: '<path d="M3.5 3.5l9 9M12.5 3.5l-9 9" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
  muted: '<path d="M2.5 6h2.4L8 3.3v9.4L4.9 10H2.5z" fill="currentColor"/><path d="M10.6 6.1l3.6 3.8M14.2 6.1l-3.6 3.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  sound: '<path d="M2.5 6h2.4L8 3.3v9.4L4.9 10H2.5z" fill="currentColor"/><path d="M10.2 5.6a3.2 3.2 0 0 1 0 4.8M12 3.8a5.8 5.8 0 0 1 0 8.4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  play: '<path d="M5 3.2v9.6L13 8z" fill="currentColor"/>',
  round: '<path d="M5 3.2v9.6L13 8z" fill="currentColor"/>',
  // A link: two rounded loops, interlocked.
  link: '<path d="M6.6 9.4 9.4 6.6M7.2 4.6l1-1a2.6 2.6 0 0 1 3.7 3.7l-1 1M8.8 11.4l-1 1a2.6 2.6 0 0 1-3.7-3.7l1-1" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  eye: '<path d="M1.5 8S4 3.8 8 3.8 14.5 8 14.5 8 12 12.2 8 12.2 1.5 8 1.5 8z" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="2" fill="currentColor"/>',
  // Take it down: a bin.
  bin: '<path d="M2.8 4.4h10.4M6.2 4.4V2.9h3.6v1.5M4.2 4.4l.7 8.7h6.2l.7-8.7M6.8 6.8v4M9.2 6.8v4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
  // The kill: the killer's weapon pointing at the victim.
  arrow: '<path d="M2 8h10.2M8.8 4.6 12.2 8l-3.4 3.4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  // A roll: a strip of film, its sprocket holes along both edges.
  reel: '<rect x="1.6" y="3.4" width="12.8" height="9.2" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M4.4 3.4v9.2M11.6 3.4v9.2" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M2.4 5.2h1.2M2.4 7.4h1.2M2.4 9.6h1.2M12.4 5.2h1.2M12.4 7.4h1.2M12.4 9.6h1.2" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/><path d="M6.8 6.2v3.6L9.8 8z" fill="currentColor"/>',
  // A recap: moments one after another, frames stacked behind a play mark.
  recap: '<rect x="4.6" y="2.2" width="9.8" height="7" rx="1" fill="none" stroke="currentColor" stroke-width="1.1" opacity=".55"/><rect x="1.6" y="5.6" width="10.4" height="7.6" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5.6 7.6v3.6l3-1.8z" fill="currentColor"/>',
};
const icon = name => `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[name] ?? ''}</svg>`;

const STYLE = `
.rs-strip { margin: 20px 0; border: 1px solid var(--rf-edge); border-radius: 8px; background: var(--rf-plate-deep); overflow: hidden; }
.rs-strip[hidden] { display: none; }
.rs-head { display: flex; align-items: center; gap: 10px; min-height: 28px; padding: 0 8px 0 12px; background: var(--rf-khaki);
  color: var(--rf-khaki-ink); font: 800 11.5px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .16em; text-transform: uppercase; }
.rs-head h2 { margin: 0; font: inherit; }
.rs-browse { margin: 4px 0 4px auto; }
.rs-browsing .rs-related { display: none; }
.rs-related { border-top: 1px solid var(--rf-edge); padding: 6px 0 0; margin-top: 7px; min-width: 0; }
.rs-related h3 { margin: 0 0 5px; color: var(--rf-muted); font-size: 11px; }
.rs-related-clip { color: var(--rf-ink); display: flex; align-items: center; gap: 8px; min-width: 0; padding: 4px;
  border: 1px solid transparent; border-radius: 5px; text-decoration: none; }
.rs-related-clip:hover, .rs-related-clip:focus-visible { border-color: var(--rf-edge-strong); background: var(--rf-card); }
.rs-related-image { display: grid; place-items: center; width: 72px; height: 54px; flex: none; border-radius: 5px;
  position: relative; overflow: hidden; background: #11110d; }
.rs-related-image img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.rf-root .rs-related-image svg { width: 20px; height: 20px; position: relative; z-index: 1; color: white; filter: drop-shadow(0 1px 2px #000); }
.rs-related-text { overflow: hidden; min-width: 0; }
.rs-related-title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
  line-height: 1.25; overflow: hidden; overflow-wrap: anywhere; text-wrap: balance; }
.rs-related-kind { display: block; color: var(--rf-muted); font-size: 11.5px; margin-top: 2px; }
.rs-related-more summary { cursor: pointer; padding: 4px; color: var(--rf-muted); }
.rs-related-more summary:hover, .rs-related-more summary:focus-visible { color: var(--rf-ink); }
.rs-related-list { max-height: min(210px, 45svh); overflow-y: auto; scrollbar-gutter: stable;
  scrollbar-width: thin; scrollbar-color: var(--rf-edge-strong) var(--rf-plate-deep); }
.rf-root .rs-related-list::-webkit-scrollbar-track { background: var(--rf-plate-deep); }
.rf-root .rs-related-list::-webkit-scrollbar-thumb { background: var(--rf-edge-strong); }
.rs-related-more:not(:has(.rs-related-clip)) { display: none; }
.rs-head .rs-total { font-weight: 700; letter-spacing: .08em; opacity: .7; }
.rs-filters { display: flex; gap: 6px; padding: 9px 12px 0; overflow-x: auto; scrollbar-width: none; }
.rs-filters::-webkit-scrollbar { display: none; }
.rs-filter { flex: none; display: inline-flex; align-items: center; gap: 7px; height: 30px; padding: 0 10px 0 4px; border-radius: 5px;
  border: 1px solid var(--rf-edge); background: rgba(0, 0, 0, .35); color: var(--rf-ink); cursor: pointer;
  font: 800 10.5px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .12em; text-transform: uppercase;
  transition: border-color .15s ease, background-color .15s ease, color .15s ease; }
.rs-filter.plain { padding: 0 12px; }
.rs-filter img { width: 44px; height: 22px; image-rendering: pixelated; opacity: .78; transition: opacity .15s ease; }
.rs-filter.glyph { padding: 0 11px 0 9px; }
.rf-root .rs-filter.glyph svg, .rs-filter.glyph svg { width: 18px; height: 18px; flex: none; opacity: .78; transition: opacity .15s ease; }
.rs-filter.glyph:hover svg, .rs-filter.glyph[aria-pressed="true"] svg { opacity: 1; }
.rs-filter:hover { border-color: var(--rf-edge-strong); }
.rs-filter:hover img { opacity: 1; }
.rs-filter[aria-pressed="true"] { border-color: var(--rf-gold); background: rgba(232, 195, 90, .12); color: var(--rf-gold);
  box-shadow: 0 0 0 1px rgba(232, 195, 90, .25) inset; }
.rs-filter[aria-pressed="true"] img { opacity: 1; }
.rs-filter:focus-visible { outline: 1px solid var(--rf-gold); outline-offset: 1px; }
.rs-find { flex: none; width: 168px; height: 30px; padding: 0 10px; border-radius: 5px; border: 1px solid var(--rf-edge);
  background: rgba(0, 0, 0, .35); color: var(--rf-ink); font: 700 11.5px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .04em; }
.rs-find::placeholder { color: var(--rf-ink); opacity: .55; letter-spacing: .1em; text-transform: uppercase; font-size: 10.5px; }
.rs-find:focus-visible { outline: 1px solid var(--rf-gold); outline-offset: 1px; }
.rs-find[hidden], .rs-who-chip[hidden] { display: none; }
.rs-who-chip { padding: 0 8px 0 12px; text-transform: none; letter-spacing: .03em; font-size: 12px; }
.rs-who-chip svg { width: 12px; height: 12px; opacity: .8; }
.rs-who { appearance: none; border: 0; padding: 0; background: none; color: inherit; font: inherit; cursor: pointer;
  text-decoration: underline; text-decoration-color: rgba(246, 241, 226, .35); text-underline-offset: 3px; }
.rs-who:hover, .rs-who:focus-visible { color: var(--rf-gold); text-decoration-color: currentColor; outline: none; }
.rs-featuring { margin: 2px 0 6px; font: 700 12.5px/1.3 'Trebuchet MS', 'Segoe UI', sans-serif; }
.rs-toast { position: fixed; left: 50%; bottom: 28px; z-index: 2147482000; display: flex; align-items: center; gap: 12px;
  max-width: min(440px, calc(100vw - 32px)); padding: 12px 16px 12px 14px; border-radius: 8px;
  background: rgba(18, 18, 14, .95); border: 1px solid var(--rf-edge-strong, #5a5640); border-left: 3px solid var(--rf-gold, #e8c35a);
  box-shadow: 0 14px 40px rgba(0, 0, 0, .45); color: var(--rf-ink, #ece6cf);
  font: 700 13px/1.4 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .02em;
  opacity: 0; transform: translate(-50%, 14px); pointer-events: none;
  transition: opacity .28s ease, transform .32s cubic-bezier(.2, .8, .2, 1); }
.rs-toast.show { opacity: 1; transform: translate(-50%, 0); pointer-events: auto; }
.rs-toast svg { flex: none; width: 15px; height: 15px; color: var(--rf-gold, #e8c35a); }
.rs-toast button { flex: none; margin-left: 4px; padding: 0; border: 0; background: none; color: inherit; opacity: .6; cursor: pointer; }
.rs-toast button:hover, .rs-toast button:focus-visible { opacity: 1; outline: none; }
@media (prefers-reduced-motion: reduce) { .rs-toast { transition: opacity .2s ease; transform: translate(-50%, 0); } }
.rs-none { flex: 1 0 auto; align-self: center; padding: 26px 4px; white-space: nowrap; color: var(--rf-ink); opacity: .7;
  font: 700 12px/1.4 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .06em; }
.rs-frame { position: relative; }
/* Cards in a row at one height: a Short's 9:16 card is --rs-card-w across, a
   roll's 16:9 card as tall and so (16/9)^2 as wide, but never wider than the
   strip shows at once (then shorter, centred on the row). */
.rs-row { --rs-card-w: 156px; display: flex; align-items: center; gap: 10px; padding: 12px; overflow-x: auto; overflow-y: hidden;
  scroll-snap-type: x mandatory; scroll-padding: 0 12px; overscroll-behavior-x: contain; scrollbar-width: none; }
.rs-row::-webkit-scrollbar { display: none; }
.rs-card { position: relative; display: block; flex: none; width: var(--rs-card-w); aspect-ratio: 9 / 16; border-radius: 6px; overflow: hidden; scroll-snap-align: start;
  background: #0d0d0b; border: 1px solid var(--rf-edge); color: #f4f1dc; text-decoration: none; isolation: isolate;
  transition: border-color .15s ease, transform .2s cubic-bezier(.2, .8, .2, 1); }
.rs-card.landscape { width: calc(var(--rs-card-w) * 256 / 81); max-width: calc(100% - 8px); aspect-ratio: 16 / 9; }
.rs-card:hover { border-color: var(--rf-edge-strong); }
.rs-card-link { display: block; width: 100%; height: 100%; color: inherit; text-decoration: none; }
.rs-card:has(> .rs-card-link:focus-visible) { outline: 1px solid var(--rf-gold); outline-offset: 1px; }
.rs-card img, .rs-card video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.rs-card video { opacity: 0; transition: opacity .2s ease; }
.rs-card-link.previewing video { opacity: 1; }
.rs-card::after { content: ''; position: absolute; inset: 0; z-index: 1; pointer-events: none;
  background: linear-gradient(to top, rgba(0, 0, 0, .86), rgba(0, 0, 0, .25) 42%, rgba(0, 0, 0, 0) 62%); }
.rs-badge { position: absolute; top: 7px; left: 7px; z-index: 2; display: inline-flex; align-items: center; gap: 5px; max-width: calc(100% - 14px);
  height: 18px; padding: 0 6px 0 5px; border-radius: 4px; background: rgba(0, 0, 0, .74); color: var(--rf-ink);
  box-shadow: 0 0 0 1px rgba(200, 194, 152, .32) inset; font: 800 9px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .11em;
  text-transform: uppercase; white-space: nowrap; overflow: hidden; }
.rs-badge::before { content: ''; flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--rs-kind, var(--rf-khaki));
  box-shadow: 0 0 6px var(--rs-kind, var(--rf-khaki)); }
.rs-card > .rs-origin { position: absolute; z-index: 3; top: 30px; left: 7px; }
.rs-labels { display: flex; align-items: center; gap: 7px; }
.rs-labels .rs-origin-preview { top: auto; bottom: 100%; }
.rs-kind-air-to-air { --rs-kind: #8fc0e8; }
.rs-kind-ground-to-air { --rs-kind: #e0a96a; }
.rs-kind-tank-to-air { --rs-kind: #f0c060; }
.rs-kind-tank-to-tank { --rs-kind: #a3b46a; }
.rs-kind-tank-buster { --rs-kind: #c9a05a; }
.rs-kind-naval { --rs-kind: #5aa9c9; }
.rs-kind-long-shot { --rs-kind: #e8c35a; }
.rs-kind-own-goal { --rs-kind: #d6524a; }
.rs-kind-spawn-death { --rs-kind: #c58be0; }
.rs-kind-streak { --rs-kind: #e2793f; }
.rs-kind-creator { --rs-kind: #7fd0b4; }
.rs-kind-asmr { --rs-kind: #b7a6e8; }
.rs-kind-roll { --rs-kind: #e8c35a; }
.rs-length { position: absolute; top: 7px; right: 7px; z-index: 2; height: 18px; padding: 0 6px; border-radius: 4px; background: rgba(0, 0, 0, .78);
  color: #f4f1dc; font: 700 10.5px/18px ui-monospace, 'SF Mono', Menlo, monospace; letter-spacing: .02em; }
.rs-level { color: rgba(238, 236, 217, .86); font: 800 10px/1.2 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .12em; text-transform: uppercase;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-shadow: 0 1px 3px rgba(0, 0, 0, .9); }
.rs-by { margin: 0 0 6px; font: 700 12.5px/1.3 'Trebuchet MS', 'Segoe UI', sans-serif; opacity: .85; }
.rs-text { position: absolute; left: 8px; right: 8px; bottom: 8px; z-index: 2; display: grid; gap: 4px; }
.rs-title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere;
  font: 700 12.5px/1.25 'Trebuchet MS', 'Segoe UI', sans-serif; text-shadow: 0 1px 4px rgba(0, 0, 0, .9); }
.rs-views { display: flex; align-items: center; gap: 4px; color: rgba(238, 236, 217, .78); font: 700 10.5px/1 'Trebuchet MS', 'Segoe UI', sans-serif;
  letter-spacing: .03em; }
.rf-root .rs-views svg { width: 11px; height: 11px; }
.rs-arrow { position: absolute; top: 50%; z-index: 3; display: none; place-items: center; width: 34px; height: 34px; margin-top: -17px;
  padding: 0; border: 1px solid rgba(200, 194, 152, .55); border-radius: 50%; background: rgba(20, 20, 17, .9); color: var(--rf-ink);
  box-shadow: 0 4px 14px rgba(0, 0, 0, .55); cursor: pointer; transition: opacity .15s ease, border-color .15s ease, background-color .15s ease; }
.rs-arrow:hover { border-color: var(--rf-edge-strong); background: rgba(48, 48, 40, .96); }
.rs-arrow:focus-visible { outline: 1px solid var(--rf-gold); outline-offset: 1px; }
.rs-arrow:disabled { opacity: 0; pointer-events: none; }
.rs-arrow.prev { left: 6px; }
.rs-arrow.next { right: 6px; }
.rf-root .rs-arrow svg { width: 16px; height: 16px; }
@media (hover: hover) and (pointer: fine) {
  .rs-arrow { display: grid; }
  .rs-card:hover { transform: translateY(-2px); }
}
@container rf (max-width: 560px) {
  .rs-row { --rs-card-w: calc((100% - 24px - 20px) / 2.15); gap: 10px; }
  .rs-card .rs-badge { gap: 4px; padding: 0 5px 0 4px; font-size: 8px; letter-spacing: .06em; }
}

/* The player: a Short a screen. */
.rs-player { position: fixed; inset: 0; z-index: 1000; background: #000; color: #eeecd9;
  --rf-khaki: #a39c6c; --rf-khaki-ink: #15150e; --rf-ink: #eeecd9; --rf-muted: #a9a690; --rf-gold: #e8c35a;
  --rf-edge: rgba(200, 194, 152, .30); --rf-edge-strong: #b9b38a;
  font: 13px/1.4 'Trebuchet MS', 'Geist Variable', 'Segoe UI', system-ui, sans-serif; }
.rs-player[hidden] { display: none; }
.rs-player *, .rs-player *::before, .rs-player *::after { box-sizing: border-box; }
.rs-player svg { width: 18px; height: 18px; flex: none; }
.rs-track { position: absolute; inset: 0; overflow-y: auto; overflow-x: hidden; scroll-snap-type: y mandatory; overscroll-behavior: contain;
  scrollbar-width: none; outline: none; }
.rs-track::-webkit-scrollbar { display: none; }
.rs-slide { position: relative; height: 100%; display: grid; place-items: center; scroll-snap-align: start; scroll-snap-stop: always; }
.rs-screen { position: relative; height: 100%; aspect-ratio: 9 / 16; max-width: 100%; overflow: hidden; background: #000 center / contain no-repeat; }
.rs-screen video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; background: transparent; }
/* A roll's slide is the whole screen, its 16:9 picture letterboxed in it: the
   full width on a wide screen, the width and centred on a phone, where its
   words sit in the black under the picture rather than over it. */
.rs-slide.landscape .rs-screen { width: 100%; aspect-ratio: auto; }
.rs-slide.landscape .rs-screen::after { background: linear-gradient(to top, rgba(0, 0, 0, .78), rgba(0, 0, 0, .15) 22%, rgba(0, 0, 0, 0) 34%); }
.rs-slide.landscape .rs-info { max-width: 640px; transition: opacity .45s ease; }
.rs-slide.landscape .rs-screen::after { transition: opacity .45s ease; }
/* Where the words sit over the picture (a screen wider than tall), they go
   while a roll plays untouched, as a video player's controls do, and come
   back on a move, a key or a pause: the roll draws its own captions there. */
@media (min-aspect-ratio: 1/1) {
  .rs-player.rs-idle .rs-slide.landscape .rs-info,
  .rs-player.rs-idle .rs-slide.landscape .rs-screen::after { opacity: 0; pointer-events: none; }
  .rs-player.rs-idle { cursor: none; }
}
.rs-btn.rs-quality { display: inline-flex; align-items: center; width: auto; min-width: 42px; padding: 0 13px; border-radius: 21px; white-space: nowrap; font: 800 11px/1 'Trebuchet MS', 'Segoe UI', sans-serif;
  letter-spacing: .1em; }
.rs-quality[hidden] { display: none; }
.rs-quality b { color: var(--rf-gold); font-weight: 800; }
.rs-quality span { opacity: .55; margin-left: 6px; }
.rs-screen::after { content: ''; position: absolute; inset: 0; pointer-events: none;
  background: linear-gradient(to top, rgba(0, 0, 0, .82), rgba(0, 0, 0, .2) 30%, rgba(0, 0, 0, 0) 44%); }
.rs-paused { position: absolute; left: 50%; top: 50%; z-index: 2; display: grid; place-items: center; width: 64px; height: 64px;
  margin: -32px 0 0 -32px; border-radius: 50%; background: rgba(0, 0, 0, .55); color: #fff; pointer-events: none; opacity: 0;
  transition: opacity .15s ease; }
.rs-paused svg { width: 26px; height: 26px; margin-left: 4px; }
.rs-slide.paused .rs-paused { opacity: 1; }
.rs-info { position: absolute; left: 14px; right: 14px; bottom: max(16px, env(safe-area-inset-bottom)); z-index: 2; display: grid; gap: 7px; text-shadow: 0 1px 4px rgba(0, 0, 0, .9); }
.rs-info .rs-badge { position: static; justify-self: start; }
.rs-info h2 { margin: 0; font: 800 17px/1.25 'Trebuchet MS', 'Segoe UI', sans-serif; overflow-wrap: anywhere; }
.rs-kill { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 7px; font-size: 13px; color: #f4f1dc; }
.rs-kill b { font-weight: 800; overflow-wrap: anywhere; }
.rs-kill svg { width: 14px; height: 14px; color: var(--rf-khaki); }
.rs-kill .rs-with, .rs-sub { color: rgba(238, 236, 217, .74); }
.rs-sub { font-size: 12px; }
.rs-watch { justify-self: start; display: inline-flex; align-items: center; gap: 7px; height: 34px; margin-top: 3px; padding: 0 14px;
  border: 1px solid var(--rf-khaki); border-radius: 5px; background: var(--rf-khaki); color: var(--rf-khaki-ink); text-decoration: none;
  text-shadow: none; font: 800 11.5px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .1em; text-transform: uppercase; }
.rs-watch:hover { background: #b9b38a; border-color: #b9b38a; }
.rs-watch:focus-visible { outline: 1px solid var(--rf-gold); outline-offset: 2px; }
.rs-watch[aria-disabled="true"] { opacity: .6; pointer-events: none; }
.rs-watch svg { width: 13px; height: 13px; }
.rs-btn { appearance: none; display: grid; place-items: center; width: 42px; height: 42px; margin: 0; padding: 0;
  border: 1px solid rgba(200, 194, 152, .45); border-radius: 50%; background: rgba(20, 20, 17, .78); color: #eeecd9; cursor: pointer;
  transition: border-color .15s ease, background-color .15s ease, opacity .15s ease; }
.rs-btn:hover { border-color: var(--rf-edge-strong); background: rgba(48, 48, 40, .92); }
.rs-btn:focus-visible { outline: 1px solid var(--rf-gold); outline-offset: 2px; }
.rs-btn:disabled { opacity: .3; cursor: default; }
.rs-top { position: absolute; top: max(12px, env(safe-area-inset-top)); left: 12px; right: 12px; z-index: 3; display: flex;
  justify-content: space-between; pointer-events: none; }
.rs-top > * { pointer-events: auto; }
.rs-mute { width: auto; padding: 0 14px 0 11px; gap: 7px; display: inline-flex; align-items: center; border-radius: 21px;
  font: 800 11px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .1em; text-transform: uppercase; }
.rs-tools { display: flex; gap: 8px; }
.rs-share { width: auto; padding: 0 14px 0 11px; gap: 7px; display: inline-flex; align-items: center; border-radius: 21px;
  font: 800 11px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .1em; text-transform: uppercase; }
.rs-share.done { border-color: var(--rf-khaki); color: var(--rf-khaki); }
.rs-takedown[hidden] { display: none; }
.rs-takedown:hover, .rs-takedown:focus-visible { border-color: #e0665a; color: #ffb4ab; }
.rs-takedown:disabled { opacity: .55; cursor: progress; }
.rs-mute.on { padding: 0; width: 42px; justify-content: center; }
.rs-mute.on span { display: none; }
.rs-mute:not(.on) { border-color: var(--rf-khaki); box-shadow: 0 0 0 0 rgba(163, 156, 108, .6); animation: rs-call 2.2s ease-out infinite; }
@keyframes rs-call { 0% { box-shadow: 0 0 0 0 rgba(163, 156, 108, .55); } 70%, 100% { box-shadow: 0 0 0 10px rgba(163, 156, 108, 0); } }
.rs-nav { position: absolute; right: 18px; top: 50%; z-index: 3; display: none; flex-direction: column; gap: 10px; transform: translateY(-50%); }
.rs-count { position: absolute; left: 50%; top: max(20px, env(safe-area-inset-top)); z-index: 3; transform: translateX(-50%);
  color: rgba(238, 236, 217, .6); font: 700 11px/1 ui-monospace, monospace; pointer-events: none; }
.rs-empty { display: grid; place-items: center; height: 100%; color: var(--rf-muted); }
@media (hover: hover) and (pointer: fine) {
  .rs-nav { display: flex; }
}
@media (max-width: 600px) {
  .rs-count { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  .rs-card, .rs-card video, .rs-arrow, .rs-btn, .rs-paused { transition: none; }
  .rs-mute:not(.on), }
`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function iconButton(className, label, onClick, iconName) {
  const b = el('button', className);
  b.type = 'button';
  b.innerHTML = icon(iconName);
  b.setAttribute('aria-label', label);
  b.title = label;
  b.addEventListener('click', e => { e.preventDefault(); onClick(e); });
  return b;
}

function badge(kind) {
  const b = el('span', `rs-badge rs-kind-${kind || 'other'}`, shortKindLabel(kind));
  return b;
}

// Published Unreal edits, keyed by their share IDs.
const UNREAL_SHORTS = new Set([
  'gb67uhz6ux', '4s8u59nwtz',
  'znqvf6x4sz', 'u4em55n4v8',
]);

const canHover = () => globalThis.matchMedia?.('(hover: hover) and (pointer: fine)').matches ?? false;

/** Sound is on unless this visit muted it: the player opens on a click, so
 *  the browser allows it, and a muted Short was a tap to fix every time
 *  (2026-11-06). A deep link with no tap falls back to muted in `play`. */
function soundWanted() {
  try { return globalThis.sessionStorage?.getItem(MUTE_KEY) !== 'off'; } catch { return true; }
}
function rememberSound(on) {
  try { globalThis.sessionStorage?.setItem(MUTE_KEY, on ? 'on' : 'off'); } catch {}
}
/** The address's filters, else the ones this browser last used. */
function asked() {
  try { return shortsFilterOf(globalThis.location?.href); } catch { return {}; }
}
function filterWanted() {
  const fromUrl = asked().filter;
  if (fromUrl !== undefined) return shortFilter(fromUrl);
  try { return shortFilter(globalThis.localStorage?.getItem(FILTER_KEY)); } catch { return SHORT_FILTERS[0]; }
}
function rememberFilter(id) {
  try { globalThis.localStorage?.setItem(FILTER_KEY, id); } catch {}
}
function playerWanted() {
  const fromUrl = asked().player;
  if (fromUrl !== undefined) return fromUrl;
  try { return globalThis.localStorage?.getItem(PLAYER_KEY) || null; } catch { return null; }
}
/** The address says what the strip shows, so it can be shared; no history
 *  entry for each filter. */
function showInAddress(state) {
  try {
    const next = shortsFilterAddress(location.href, { filter: state.filter.id, player: state.player });
    if (next !== location.href) history.replaceState(history.state, '', next);
  } catch {}
}
function rememberPlayer(name) {
  try {
    if (name) globalThis.localStorage?.setItem(PLAYER_KEY, name);
    else globalThis.localStorage?.removeItem(PLAYER_KEY);
  } catch {}
}

/**
 * The strip and the player for one feed.
 * @param {object} options
 * @param {() => Promise<object|null>} options.api  the feed's recordings-api.js
 *        client, once found (null when the API was not reached)
 * @param {string} options.root  the viewer root, for Watch the round
 * @param {(mod: string, level: string) => Promise<string>} [options.levelTitle]
 *        a level's title as the feed says it, for a roll's card
 */
export function createShorts({ api: apiOf, root = '../', levelTitle = null, playerName = () => '', onRemove = () => {}, onBrowsePlayer = () => {}, onVisibility = () => {} }) {
  if (!document.getElementById('rs-shorts-style')) {
    const style = el('style');
    style.id = 'rs-shorts-style';
    style.textContent = STYLE;
    document.head.append(style);
  }

  const state = {
    api: null,
    items: [],
    total: 0,
    page: 0,
    loading: null,   // the page being fetched
    failed: false,
    filter: filterWanted(),
    player: playerWanted(),  // the raw name the strip shows the Shorts of, or null
    players: null,           // the week's players, fetched when the box is first used
    generation: 0,   // a filter change discards a page fetched for the last one
    any: false,      // any Short at all in the last seven days
    related: new Set(),
    browsing: Boolean(asked().filter || asked().player),
  };
  // A shared filter links to the strip, which can be several screens down.
  // Only jump on entry. Paging or closing a video must keep the reader's place.
  let scrollToStrip = state.browsing && !new URL(location.href).searchParams.has('short');
  const removed = new Set();
  const media = path => state.api?.fileUrl(path) ?? path;

  // --- the strip ------------------------------------------------------------------

  const strip = el('section', 'rs-strip');
  strip.hidden = true;
  strip.setAttribute('aria-label', 'Recent Shorts');
  const head = el('div', 'rs-head');
  const totalEl = el('span', 'rs-total');
  const browse = el('button', 'rf-btn rs-browse');
  browse.type = 'button';
  browse.addEventListener('click', () => {
    state.browsing = !state.browsing;
    syncStrip();
    strip.scrollIntoView({ block: 'nearest' });
  });
  head.append(el('h2', '', 'Recent Shorts'), totalEl, browse);
  const frame = el('div', 'rs-frame');
  const row = el('div', 'rs-row');
  row.setAttribute('role', 'list');
  const prev = iconButton('rs-arrow prev', 'Previous Shorts', () => page(-1), 'prev');
  const next = iconButton('rs-arrow next', 'More Shorts', () => page(1), 'next');
  frame.append(row, prev, next);
  const filters = el('div', 'rs-filters');
  filters.setAttribute('role', 'group');
  filters.setAttribute('aria-label', 'Show Shorts of');
  for (const f of SHORT_FILTERS) {
    const b = el('button', `rs-filter${f.plate ? '' : f.glyph ? ' glyph' : ' plain'}`);
    b.type = 'button';
    b.dataset.filter = f.id;
    b.setAttribute('aria-pressed', String(f === state.filter));
    if (f.plate) {
      const img = el('img');
      img.alt = '';
      img.decoding = 'async';
      img.src = `${root}maps/_shared/hud/${f.plate}.png`;
      // The plate is a nicety: without it the button is its words.
      img.addEventListener('error', () => img.remove(), { once: true });
      b.append(img);
    } else if (f.glyph) {
      b.insertAdjacentHTML('beforeend', icon(f.glyph));
    }
    b.append(document.createTextNode(f.label));
    b.addEventListener('click', () => choose(f));
    filters.append(b);
  }
  // A player's own Shorts (the owner, 2026-11-04: "it'll help players looking
  // for clips about themself"): the week's players to pick from, and the one
  // picked as a chip that clears it. Names are shown decoded and sent raw.
  const find = el('input', 'rs-find');
  find.type = 'search';
  find.placeholder = 'Find a player';
  find.setAttribute('aria-label', 'Show the Shorts of a player');
  find.setAttribute('list', 'rs-players');
  find.autocomplete = 'off';
  const names = el('datalist');
  names.id = 'rs-players';
  const whoChip = el('button', 'rs-filter rs-who-chip');
  whoChip.type = 'button';
  whoChip.setAttribute('aria-pressed', 'true');
  whoChip.addEventListener('click', () => pickPlayer(null));
  filters.append(find, names, whoChip);
  const shown = new Map();   // decoded name -> raw name
  find.addEventListener('focus', () => loadPlayers(), { once: true });
  find.addEventListener('change', () => {
    const typed = find.value.trim();
    if (!typed) return;
    pickPlayer(shown.get(typed) ?? typed);
  });
  syncPlayer();

  strip.append(head, filters, frame);

  async function loadPlayers() {
    if (state.players || !state.api?.shortPlayers) return;
    try {
      state.players = (await state.api.shortPlayers({ days: SHORTS_DAYS }))?.items ?? [];
    } catch (error) {
      console.warn('replay-shorts: the players', error);
      state.players = [];
    }
    names.replaceChildren(...state.players.map(p => {
      const decoded = decodePlayerName(p.name);
      if (!shown.has(decoded)) shown.set(decoded, p.name);
      const o = el('option');
      o.value = decoded;
      o.label = `${p.shorts} Short${p.shorts === 1 ? '' : 's'}`;
      return o;
    }));
  }

  /** The box, or the chip naming the player picked. */
  function syncPlayer() {
    find.hidden = Boolean(state.player);
    whoChip.hidden = !state.player;
    whoChip.replaceChildren(document.createTextNode(state.player ? decodePlayerName(state.player) : ''));
    whoChip.insertAdjacentHTML('beforeend', icon('close'));
    whoChip.setAttribute('aria-label', state.player ? `Showing the Shorts of ${decodePlayerName(state.player)}: show everyone's` : '');
    find.value = '';
  }

  /** Shows `name`'s Shorts (raw; null for everyone's), with the kind filter. */
  function pickPlayer(name) {
    if ((name || null) === state.player) return;
    state.player = name || null;
    rememberPlayer(state.player);
    showInAddress(state);
    syncPlayer();
    refetch();
    if (!state.player) find.focus({ preventScroll: true });
  }

  /** Shows `f`'s Shorts: the strip from its first page, the player's list
   *  with it. */
  function choose(f) {
    if (f === state.filter) return;
    state.filter = f;
    rememberFilter(f.id);
    showInAddress(state);
    for (const b of filters.querySelectorAll('[data-filter]')) b.setAttribute('aria-pressed', String(b.dataset.filter === f.id));
    refetch();
  }

  /** The strip from its first page, for the filters as they are now. */
  function refetch() {
    state.generation++;
    state.items = [];
    state.total = 0;
    state.page = 0;
    state.loading = null;
    state.failed = false;
    row.replaceChildren();
    row.scrollLeft = 0;
    rowScroll = 0;
    syncStrip();
    if (state.api) fetchPage();
  }

  let rowScroll = 0;
  let arrowsFrame = 0;
  row.addEventListener('scroll', () => {
    rowScroll = row.scrollLeft;
    cancelAnimationFrame(arrowsFrame);
    arrowsFrame = requestAnimationFrame(() => {
      arrows();
      if (row.scrollLeft + row.clientWidth >= row.scrollWidth - row.clientWidth * 0.6) more();
    });
  }, { passive: true });
  new ResizeObserver(() => arrows()).observe(row);

  function arrows() {
    prev.disabled = row.scrollLeft <= 2;
    next.disabled = row.scrollLeft + row.clientWidth >= row.scrollWidth - 2 && state.items.length >= state.total;
  }

  /** A row's worth sideways: the cards wholly in view go by, and the row
   *  snaps to the next card's edge (a roll's card is wider than a Short's). */
  function page(direction) {
    const card = row.querySelector('.rs-card:not(.landscape)') ?? row.querySelector('.rs-card');
    const step = card ? card.getBoundingClientRect().width + 10 : 166;
    const left = Math.max(step, row.clientWidth - 24 - step * 0.5);
    row.scrollBy({ left: direction * left, behavior: 'smooth' });
    if (direction > 0) more();
  }

  /** Recent clips stay below the recordings. Browsing reuses the same
   *  player and filters, with the inline links hidden while the strip is open. */
  function place(body, relatedSlugs) {
    state.related = new Set(relatedSlugs);
    body.append(strip);
    syncStrip();
    if (row.scrollLeft !== rowScroll) row.scrollLeft = rowScroll;
    arrows();
  }

  function syncStrip() {
    const browsing = state.browsing && state.related.size > 0;
    const full = browsing || !state.related.size;
    const items = full ? state.items : state.items.filter(short => !state.related.has(short.slug));
    const narrowed = Boolean(state.filter.kinds || state.player);
    strip.hidden = !state.items.length && !state.any && !narrowed;
    onVisibility(strip.isConnected && !strip.hidden);
    strip.parentElement?.classList.toggle('rs-browsing', browsing && !strip.hidden);
    browse.hidden = !state.related.size;
    browse.textContent = browsing ? 'Done browsing' : 'Browse all recent Shorts';
    browse.setAttribute('aria-expanded', String(browsing));
    filters.hidden = !full;
    frame.hidden = !full && !items.length;

    const old = [...row.children];
    const existing = new Map(old.map(node => [node.dataset.slug, node]));
    if (items.length) {
      const nodes = items.map(short => existing.get(short.slug) ?? card(short));
      if (nodes.length !== old.length || nodes.some((node, index) => node !== old[index])) row.replaceChildren(...nodes);
    } else if (full && narrowed && !state.loading) {
      const what = state.filter.kinds ? `${state.filter.label.toLowerCase()} ` : '';
      const of = state.player ? ` of ${decodePlayerName(state.player)}` : '';
      row.replaceChildren(el('p', 'rs-none', state.failed ? 'Recent Shorts could not be loaded.' : `No ${what}Shorts${of} in the last 7 days.`));
    } else {
      row.replaceChildren();
    }
    totalEl.textContent = full && state.items.length ? String(state.total) : '';
    arrows();
    if (scrollToStrip && strip.isConnected && !strip.hidden && (state.page || state.failed)) {
      scrollToStrip = false;
      requestAnimationFrame(() => strip.scrollIntoView({ block: 'start' }));
    }
  }

  function related(items, title) {
    const area = el('section', 'rs-related');
    area.setAttribute('aria-label', title);
    area.append(el('h3', '', count(items.length, 'Short')));
    const link = short => {
      const a = el('a', 'rs-related-clip');
      a.dataset.slug = short.slug;
      a.href = shortAddress(location.href, short.slug);
      a.title = short.title;
      const poster = el('span', 'rs-related-image');
      poster.innerHTML = icon('play');
      if (short.posterUrl) {
        const img = el('img');
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.src = media(short.posterUrl);
        img.addEventListener('error', () => img.remove(), { once: true });
        poster.prepend(img);
      }
      const text = el('span', 'rs-related-text');
      text.append(el('strong', 'rs-related-title', short.title), el('span', 'rs-related-kind', shortKindLabel(short.kind)));
      a.append(poster, text);
      a.addEventListener('click', event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        player.open(short.slug, { from: a, queue: items });
      });
      return a;
    };
    area.append(link(items[0]));
    if (items.length > 1) {
      const more = el('details', 'rs-related-more');
      const list = el('div', 'rs-related-list');
      list.setAttribute('role', 'group');
      list.setAttribute('aria-label', 'More clips');
      if (items.length > 4) list.tabIndex = 0;
      list.append(...items.slice(1).map(link));
      more.append(el('summary', '', count(items.length - 1, 'more clip')), list);
      area.append(more);
    }
    return area;
  }

  /** A word at the foot of the page that goes again by itself: a Short that is
   *  not up any more (the owner, 2026-11-04: not "an ugly black page"). */
  let toastTimer = 0;
  function toast(text) {
    let box = document.querySelector('.rs-toast');
    if (!box) {
      box = el('div', 'rs-toast');
      box.setAttribute('role', 'status');
      box.setAttribute('aria-live', 'polite');
      document.body.append(box);
    }
    box.innerHTML = icon('eye');
    box.append(el('span', '', text));
    const close = iconButton('', 'Dismiss', () => box.classList.remove('show'), 'close');
    box.append(close);
    requestAnimationFrame(() => box.classList.add('show'));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.remove('show'), 5200);
  }
  const GONE = "That Short isn't up any more. Here are this week's.";

  let loaded = null;
  /** The first page of the week's Shorts. A failure is a warning and no strip. */
  function load() {
    loaded ??= (async () => {
      // Sent here by the link to a Short taken down (the API's /replay/s/ page).
      const url = new URL(location.href);
      if (url.searchParams.get('gone')) {
        state.browsing = scrollToStrip = true;
        url.searchParams.delete('gone');
        history.replaceState(history.state, '', url);
        toast(GONE);
      }
      // A filter remembered from before shows in the address too.
      showInAddress(state);
      state.api = await apiOf();
      if (!state.api) return;
      await fetchPage();
    })();
    return loaded;
  }

  async function fetchPage() {
    if (state.loading) return state.loading;
    const generation = state.generation;
    const kind = state.filter.kinds?.join(',') ?? null;
    const who = state.player;
    const loading = (async () => {
      try {
        const page = await state.api.shorts({ days: SHORTS_DAYS, sort: 'new', page: state.page + 1, pageSize: PAGE_SIZE, kind, player: who });
        if (generation !== state.generation) return;
        state.failed = false;
        if (!kind && !who && page?.items?.length) state.any = true;
        const fresh = (page?.items ?? []).filter(s => s?.slug && !removed.has(s.slug) && !state.items.some(o => o.slug === s.slug));
        state.items.push(...fresh);
        state.total = Math.max(Number(page?.total) || 0, state.items.length);
        state.page = Number(page?.page) || state.page + 1;
        // A page that brought nothing new is the end, whatever the total says.
        if (!fresh.length) state.total = state.items.length;
        player.more(fresh);
      } catch (error) {
        if (generation !== state.generation) return;
        console.warn('replay-shorts: the Shorts', error);
        if (!state.page) state.failed = true;
        else {
          state.total = state.items.length;
        }
      } finally {
        if (state.loading === loading) state.loading = null;
      }
      if (generation !== state.generation) return;
      syncStrip();
    })();
    state.loading = loading;
    return loading;
  }

  function more() {
    if (state.items.length < state.total && !state.loading) return fetchPage();
    return state.loading;
  }

  /** A level's title for a roll's card: the feed's, else the level's words. */
  function titleOf(short, node) {
    node.textContent = levelWords(short.level);
    if (!levelTitle || !short.level) return;
    Promise.resolve(levelTitle(short.mod, short.level)).then(title => { if (title) node.textContent = title; }, () => {});
  }

  function card(short) {
    const wide = isLandscape(short);
    const item = el('div', `rs-card${wide ? ' landscape' : ''}`);
    item.setAttribute('role', 'listitem');
    const a = el('a', 'rs-card-link');
    item.append(a);
    a.href = shortAddress(location.href, short.slug);
    item.dataset.slug = short.slug;
    const length = wide ? shortLength(short.lengthSeconds) : '';
    a.setAttribute('aria-label', `Play the ${short.kind === 'recap' ? 'recap' : wide ? 'roll' : 'Short'}: ${short.title}${length ? `, ${length}` : ''}, ${count(short.views, 'view')}`);
    if (short.posterUrl) {
      const img = el('img');
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.src = media(short.posterUrl);
      img.addEventListener('error', () => img.remove());
      a.append(img);
    }
    const text = el('span', 'rs-text');
    const views = el('span', 'rs-views');
    views.innerHTML = icon('eye');
    views.append(count(short.views, 'view'));
    if (wide && short.level) {
      const level = el('span', 'rs-level');
      titleOf(short, level);
      text.append(level);
    }
    text.append(el('span', 'rs-title', short.title), views);
    a.append(badge(short.kind), text);
    if (length) a.append(el('span', 'rs-length', length));
    a.addEventListener('click', e => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      stopPreview(a);
      player.open(short.slug, { from: a });
    });
    // A muted preview under a mouse, its video fetched on the first hover.
    a.addEventListener('pointerenter', e => {
      if (e.pointerType !== 'mouse' || !canHover()) return;
      let video = a.querySelector('video');
      if (!video) {
        video = el('video');
        Object.assign(video, { muted: true, loop: true, playsInline: true, preload: 'none' });
        video.setAttribute('muted', '');
        video.setAttribute('playsinline', '');
        video.setAttribute('aria-hidden', 'true');
        // A roll previews its lighter source: the card is a few hundred pixels across.
        video.src = media(wide ? shortSource(short, 'hd') : short.videoUrl);
        video.addEventListener('playing', () => { if (a.matches(':hover')) a.classList.add('previewing'); });
        a.insertBefore(video, a.querySelector('.rs-badge'));
      }
      video.play().catch(() => {});
    });
    a.addEventListener('pointerleave', () => stopPreview(a));
    if (UNREAL_SHORTS.has(short.slug)) item.append(unrealBadge({ filmedShort: true }));
    return item;
  }

  function stopPreview(a) {
    const video = a.querySelector('video');
    a.classList.remove('previewing');
    if (!video) return;
    video.pause();
    try { video.currentTime = 0; } catch {}
  }

  // --- the player -----------------------------------------------------------------

  const player = createPlayer();

  function createPlayer() {
    const overlay = el('div', 'rs-player');
    overlay.hidden = true;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Shorts');
    const track = el('div', 'rs-track');
    track.tabIndex = -1;
    track.setAttribute('aria-label', 'Shorts: the arrow keys, the wheel or a swipe move between them');
    const top = el('div', 'rs-top');
    const close = iconButton('rs-btn rs-close', 'Close the Shorts', () => shut(), 'close');
    const mute = el('button', 'rs-btn rs-mute');
    mute.type = 'button';
    mute.addEventListener('click', () => setSound(!sound));
    const share = el('button', 'rs-btn rs-share');
    share.type = 'button';
    share.title = 'Copy a link to this Short: it plays in Discord';
    share.addEventListener('click', () => shareActive());
    renderShare();
    // Take it down: for an admin, and for a creator on their own share.
    const takeDown = el('button', 'rs-btn rs-share rs-takedown');
    takeDown.type = 'button';
    takeDown.hidden = true;
    takeDown.title = 'Take this Short down: nobody can watch it after that';
    takeDown.innerHTML = icon('bin');
    takeDown.append(el('span', '', 'Take down'));
    takeDown.addEventListener('click', () => takeDownActive());
    // A roll's quality, 4K or HD (features/replay-shorts, "Rolls in the strip").
    const quality = el('button', 'rs-btn rs-quality');
    quality.type = 'button';
    quality.hidden = true;
    quality.addEventListener('click', () => swapQuality());
    const tools = el('div', 'rs-tools');
    tools.append(takeDown, quality, share, mute);
    top.append(close, tools);
    const nav = el('div', 'rs-nav');
    const up = iconButton('rs-btn', 'Previous Short', () => go(active - 1), 'up');
    const down = iconButton('rs-btn', 'Next Short', () => go(active + 1), 'down');
    nav.append(up, down);
    const counter = el('div', 'rs-count');
    counter.setAttribute('aria-hidden', 'true');
    overlay.append(track, top, nav, counter);
    document.body.append(overlay);
    // Reactions and comments (features/replay-shorts, "Reactions and comments").
    const social = createShortSocial({ api: () => state.api, overlay, toast: text => toast(text), playing: playerName });

    let list = [];          // the Shorts the player moves through
    let slides = [];
    let active = -1;
    let scoped = false;
    let from = null;        // the card to give focus back to
    let pushed = false;     // the open player is a history entry of its own
    let sound = soundWanted();
    let counted = new Set();
    const recordings = new Map();   // recordingSlug -> Promise<recording>
    // The quality picked with the button this visit, for every roll after.
    let qualityPicked = null;
    try { qualityPicked = globalThis.sessionStorage?.getItem(QUALITY_KEY) || null; } catch {}
    /** The quality `s` (a roll's slide) plays in. */
    const qualityOf = s => {
      if (!isLandscape(s.short)) return null;
      if (!s.short.hdVideoUrl) return '4k';
      return s.quality ?? qualityPicked ?? rollQuality(s.short, screenNow());
    };

    // A roll's words go after a moment's play untouched (the CSS says where).
    let idleTimer = 0;
    function wake() {
      overlay.classList.remove('rs-idle');
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        const s = slides[active];
        if (!overlay.hidden && s && isLandscape(s.short) && s.video && !s.video.paused) overlay.classList.add('rs-idle');
      }, 2600);
    }
    overlay.addEventListener('pointermove', wake, { passive: true });
    overlay.addEventListener('pointerdown', wake, { passive: true });
    overlay.addEventListener('focusin', wake);

    function renderQuality(s) {
      const q = s && isLandscape(s.short) && s.short.hdVideoUrl ? qualityOf(s) : null;
      quality.hidden = !q;
      if (!q) return;
      const other = q === '4k' ? 'HD' : '4K';
      quality.replaceChildren(el('b', '', q === '4k' ? '4K' : 'HD'), el('span', '', other));
      quality.setAttribute('aria-label', `Playing in ${q === '4k' ? '4K' : 'HD'}: switch to ${other}`);
      quality.title = `Playing in ${q === '4k' ? '4K (2160p)' : 'HD (1080p)'}. Switch to ${other}`;
    }

    /** The open roll in its other quality, where it was and as it was. */
    function swapQuality() {
      const s = slides[active];
      if (!s || !isLandscape(s.short) || !s.short.hdVideoUrl) return;
      const next = qualityOf(s) === '4k' ? 'hd' : '4k';
      s.quality = next;
      qualityPicked = next;
      try { globalThis.sessionStorage?.setItem(QUALITY_KEY, next); } catch {}
      renderQuality(s);
      const video = s.video;
      if (!video) return;
      const at = video.currentTime;
      const playing = !video.paused;
      // A new src loads by itself; the time and play state wait for its metadata.
      video.src = media(shortSource(s.short, next));
      video.addEventListener('loadedmetadata', () => {
        try { video.currentTime = Math.min(at, Math.max(0, (video.duration || at) - 0.05)); } catch {}
        if (playing) play(s);
      }, { once: true });
      if (playing) showWait(s, 250);
    }

    // The loader over the active Short's poster until its video plays
    // (short-loader.js), and again if it stalls for more than a moment.
    let waiting = null;
    let waitShade = null;
    try {
      waiting = createShortLoader();
      waitShade = el('div', 'sl-over');
      waitShade.hidden = true;
      waitShade.append(waiting.element);
    } catch (error) {
      console.warn('replay-shorts: the loader', error);
    }
    let waitTimer = 0;

    function showWait(s, after = 0) {
      if (!waiting) return;
      clearTimeout(waitTimer);
      waitTimer = setTimeout(() => {
        if (slides[active] !== s || !s.video || isPlaying(s.video)) return;
        s.screen.append(waitShade);
        waitShade.hidden = false;
        waiting.start();
      }, after);
    }

    function hideWait() {
      clearTimeout(waitTimer);
      if (!waiting) return;
      waiting.stop();
      waitShade.hidden = true;
    }

    const isPlaying = video => !video.paused && video.readyState >= 3;

    function renderMute() {
      mute.classList.toggle('on', sound);
      mute.innerHTML = icon(sound ? 'sound' : 'muted');
      if (!sound) mute.append(el('span', '', 'Unmute'));
      mute.setAttribute('aria-label', sound ? 'Mute' : 'Unmute');
      mute.setAttribute('aria-pressed', String(sound));
      mute.title = sound ? 'Mute' : 'Unmute';
    }
    renderMute();

    let shared = 0;   // the timer that puts the Share button back
    function renderShare(said = 'Share') {
      share.innerHTML = icon('link');
      share.append(el('span', '', said));
      share.setAttribute('aria-label', said === 'Share' ? 'Copy a link to this Short' : said);
      share.classList.toggle('done', said !== 'Share');
    }

    /** Copies the open Short's share link; a phone offers its own share sheet
     *  (Discord's app among them). */
    async function shareActive() {
      const short = slides[active]?.short;
      if (!short) return;
      const href = shortShareHref(short.slug, { base: state.api?.base ?? '' }) ?? shortAddress(location.href, short.slug);
      if (navigator.share && matchMedia('(pointer: coarse)').matches) {
        try { await navigator.share({ title: short.title, url: href }); } catch {}
        return;
      }
      try {
        await navigator.clipboard.writeText(href);
        renderShare('Link copied');
        clearTimeout(shared);
        shared = setTimeout(() => renderShare(), 2200);
      } catch {
        window.prompt('The link to this Short:', href);
      }
    }

    // Who is watching, asked once a page (and again after a sign-in or out).
    let viewerAsked = null;
    const viewerOf = () => {
      if (!state.api?.viewer) return Promise.resolve(null);
      if (!viewerAsked) {
        viewerAsked = state.api.viewer().catch(() => null);
        state.api.onChange?.(() => { viewerAsked = null; });
      }
      return viewerAsked;
    };

    function syncTakeDown(s) {
      takeDown.hidden = true;
      takeDown.disabled = false;
      if (!s) return;
      viewerOf().then(viewer => {
        if (slides[active] === s) takeDown.hidden = !mayTakeDown(s.short, viewer);
      });
    }

    /** Takes the open Short down, after asking: off the strip, out of the
     *  player, on to the next. */
    async function takeDownActive() {
      const s = slides[active];
      if (!s || !state.api?.removeShort) return;
      if (!window.confirm(`Take down "${s.short.title}"? Nobody can watch it after this, and it cannot be undone.`)) return;
      takeDown.disabled = true;
      try {
        await state.api.removeShort(s.short.slug);
      } catch (error) {
        takeDown.disabled = false;
        console.warn('replay-shorts: taking a Short down', error);
        toast(error?.message || 'That Short could not be taken down.');
        return;
      }
      const slug = s.short.slug;
      removed.add(slug);
      state.related.delete(slug);
      if (state.items.some(short => short.slug === slug)) {
        state.items = state.items.filter(x => x.slug !== slug);
        state.total = Math.max(state.items.length, state.total - 1);
      }
      onRemove(slug);
      syncStrip();
      const index = slides.indexOf(s);
      disarm(s);
      s.node.remove();
      slides.splice(index, 1);
      list = list.filter(x => x.slug !== slug);
      toast('Short taken down.');
      if (!slides.length) {
        shut();
        return;
      }
      const next = Math.min(index, slides.length - 1);
      active = -1;
      track.scrollTop = next * track.clientHeight;
      activate(next);
    }

    function setSound(on) {
      sound = on;
      rememberSound(on);
      renderMute();
      const video = slides[active]?.video;
      if (video) {
        video.muted = !on;
        if (video.paused) play(slides[active]);
      }
    }

    function slide(short) {
      const wide = isLandscape(short);
      const node = el('div', `rs-slide${wide ? ' landscape' : ''}`);
      node.dataset.slug = short.slug;
      const screen = el('div', 'rs-screen');
      if (short.posterUrl) screen.style.backgroundImage = `url("${media(short.posterUrl)}")`;
      const paused = el('span', 'rs-paused');
      paused.innerHTML = icon('play');
      const info = el('div', 'rs-info');
      const line = shortLine(short);
      const kill = el('div', 'rs-kill');
      // A compilation or a reel has no one victim (its title names the
      // player and the count): it said "Player -> someone" (2026-11-04).
      // A name is a way to that player's Shorts.
      const who = (raw, text) => {
        if (!raw) return el('b', '', text);
        const b = el('button', 'rs-who', text);
        b.type = 'button';
        b.title = `Shorts of ${text}`;
        b.addEventListener('click', async e => {
          e.stopPropagation();
          shut({ fromHistory: true });
          history.replaceState(history.state, '', shortAddress(location.href, null));
          await onBrowsePlayer();
          pickPlayer(raw);
          state.browsing = true;
          syncStrip();
          strip.scrollIntoView({ block: 'nearest' });
        });
        const strong = el('b');
        strong.append(b);
        return strong;
      };
      if (line.victim) {
        kill.append(who(short.killer, line.killer || 'Someone'));
        kill.insertAdjacentHTML('beforeend', icon('arrow'));
        kill.append(who(short.victim, line.victim || 'someone'));
        const said = [line.weapon, line.distance].filter(Boolean).join(' · ');
        if (said) kill.append(el('span', 'rs-with', said));
      }
      const watch = el('a', 'rs-watch');
      watch.innerHTML = icon('round');
      watch.append('Watch the round');
      watch.setAttribute('aria-label', wide
        ? `Watch the round from ${Math.floor(shortWatchTime(short))} seconds in, where the roll starts`
        : `Watch the round from ${Math.floor(shortWatchTime(short))} seconds in, just before the kill`);
      watch.setAttribute('aria-disabled', 'true');
      const sub = el('div', 'rs-sub', shortMeta(short));
      // A compilation's player, by name: his other Shorts.
      if (!line.victim && short.killer) {
        const featuring = el('div', 'rs-featuring');
        featuring.append(who(short.killer, decodePlayerName(short.killer)));
        kill.append(featuring);
      }
      // A creator's Short says whose edit it is.
      const by = short.creatorName ? el('p', 'rs-by') : null;
      if (by) by.append('Shared by ', who(short.creatorName, decodePlayerName(short.creatorName)));
      // A roll says where and how long, in place of a kill.
      const where = wide ? el('div', 'rs-sub rs-where') : null;
      if (where) {
        const level = el('span');
        if (short.level) titleOf(short, level);
        where.append(level);
        const length = shortLength(short.lengthSeconds);
        if (length) where.append(`${short.level ? ' · ' : ''}${length}`);
      }
      const labels = el('div', 'rs-labels');
      labels.append(badge(short.kind));
      if (UNREAL_SHORTS.has(short.slug)) labels.append(unrealBadge({ filmedShort: true }));
      info.append(labels, el('h2', '', short.title), ...(by ? [by] : []), ...(where ? [where] : []), kill, sub,
        social.bar(short), watch);
      screen.append(paused, info);
      node.append(screen);
      // A click on the picture pauses and plays; the info's links are their own.
      screen.addEventListener('click', e => {
        if (e.target.closest('a, button')) return;
        const s = slides.find(x => x.node === node);
        if (!s?.video) return;
        if (s.video.paused) play(s);
        else s.video.pause();
      });
      return { node, short, screen, watch, sub, video: null, quality: null };
    }

    /** The slide's video, loaded with `preload`. */
    function arm(s, preload) {
      if (!s) return null;
      if (!s.video) {
        const video = el('video');
        Object.assign(video, { loop: true, playsInline: true, muted: true, preload });
        video.setAttribute('playsinline', '');
        video.disablePictureInPicture = true;
        video.src = media(shortSource(s.short, qualityOf(s)));
        video.addEventListener('play', () => s.node.classList.remove('paused'));
        video.addEventListener('playing', () => { if (slides[active] === s) hideWait(); });
        // A stall mid-clip: the loader, unless it clears up at once.
        video.addEventListener('waiting', () => { if (slides[active] === s) showWait(s, 400); });
        video.addEventListener('pause', () => { if (slides[active] === s) { s.node.classList.add('paused'); hideWait(); wake(); } });
        video.addEventListener('timeupdate', () => {
          if (slides[active] === s && video.currentTime >= VIEW_AFTER) countView(s);
        });
        s.screen.prepend(video);
        s.video = video;
      } else if (preload === 'auto' && s.video.preload !== 'auto') {
        s.video.preload = 'auto';
        s.video.load();
      }
      return s.video;
    }

    function disarm(s) {
      if (!s?.video) return;
      s.video.pause();
      s.video.removeAttribute('src');
      s.video.load();
      s.video.remove();
      s.video = null;
      s.node.classList.remove('paused');
    }

    function play(s) {
      const video = s.video;
      video.muted = !sound;
      video.play().catch(() => {
        // Sound without a tap this page: muted, and the button says so.
        if (!video.muted) {
          sound = false;
          renderMute();
          video.muted = true;
          video.play().catch(() => s.node.classList.add('paused'));
        } else {
          s.node.classList.add('paused');
        }
      });
    }

    function countView(s) {
      const slug = s.short.slug;
      if (counted.has(slug)) return;
      counted.add(slug);
      state.api?.viewShort(slug).then(answer => {
        if (!Number.isFinite(answer?.views)) return;
        s.short.views = answer.views;
        s.sub.textContent = shortMeta(s.short);
      }).catch(error => console.warn('replay-shorts: counting a view', error));
    }

    /** Watch the round: the recording's own Watch, at the kill, once the
     *  recording is read. */
    function linkWatch(s) {
      if (s.watch.getAttribute('aria-disabled') !== 'true' || !s.short.recordingSlug) return;
      const slug = s.short.recordingSlug;
      if (!recordings.has(slug)) recordings.set(slug, state.api.get(slug));
      recordings.get(slug).then(recording => {
        s.watch.href = shortWatchHref(s.short, recording, { root, fileUrl: media });
        s.watch.removeAttribute('aria-disabled');
      }, error => {
        recordings.delete(slug);
        console.warn('replay-shorts: the Short\'s recording', error);
      });
    }

    function activate(index) {
      if (index === active || !slides[index]) return;
      const was = slides[active];
      if (was?.video) was.video.pause();
      active = index;
      const s = slides[index];
      s.node.classList.remove('paused');
      arm(s, 'auto');
      hideWait();
      play(s);
      // Nothing to see but the poster until the clip plays: the loader.
      // A quarter of a second's grace: a clip that starts at once never flashes it.
      if (!isPlaying(s.video)) showWait(s, 250);
      linkWatch(s);
      syncTakeDown(s);
      social.follow(s.short);
      renderQuality(s);
      wake();
      // The next one loads while this one plays; the one before stays ready.
      arm(slides[index + 1], 'auto');
      if (slides[index + 1]) linkWatch(slides[index + 1]);
      arm(slides[index - 1], 'metadata');
      slides.forEach((other, i) => { if (Math.abs(i - index) > 2) disarm(other); });
      up.disabled = index <= 0;
      down.disabled = index >= slides.length - 1 && (scoped || state.items.length >= state.total);
      counter.textContent = `${index + 1} / ${scoped ? list.length : Math.max(list.length, state.total)}`;
      history.replaceState(history.state, '', shortAddress(location.href, s.short.slug));
      if (!scoped && index >= slides.length - 3) more();
    }

    // The wheel moves a Short a notch: a trackpad's flick, however long its
    // tail of events, is one Short, as it is on YouTube.
    let wheelLast = 0;
    let wheelFrom = 0;
    overlay.addEventListener('wheel', e => {
      if (overlay.hidden) return;
      // The comments scroll as a list does.
      if (e.target.closest?.('.rs-sheet')) return;
      e.preventDefault();
      const now = performance.now();
      const quiet = now - wheelLast > 180;
      wheelLast = now;
      if (Math.abs(e.deltaY) < 4 || (!quiet && now - wheelFrom < 900)) return;
      wheelFrom = now;
      go(active + Math.sign(e.deltaY));
    }, { passive: false });

    let settle = 0;
    track.addEventListener('scroll', () => {
      cancelAnimationFrame(settle);
      settle = requestAnimationFrame(() => {
        const h = track.clientHeight || 1;
        const index = Math.round(track.scrollTop / h);
        if (Math.abs(track.scrollTop - index * h) < h * 0.35) activate(Math.min(index, slides.length - 1));
      });
    }, { passive: true });

    function go(index, behavior = 'smooth') {
      if (index < 0) return;
      if (index >= slides.length) {
        if (!scoped) more();
        return;
      }
      track.scrollTo({ top: index * track.clientHeight, behavior });
      // A jump with no scroll to speak of (instant, or already there).
      if (behavior !== 'smooth') activate(index);
    }

    // Keys while the player is up are the player's: the feed's Escape and the
    // page's own keys wait.
    window.addEventListener('keydown', e => {
      if (overlay.hidden || e.target.closest?.('.rs-remaster-dialog')) return;
      wake();
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName ?? '');
      // Escape shuts the comments first, then the player.
      if (e.key === 'Escape') { if (!social.close()) shut(); }
      else if (typing || e.target.closest?.('.rs-sheet')) return;
      else if (e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === 'j') go(active + 1);
      else if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'k') go(active - 1);
      else if (e.key === 'm') setSound(!sound);
      else if (e.key === ' ' && !e.target?.closest?.('a, button')) {
        const video = slides[active]?.video;
        if (video) { if (video.paused) play(slides[active]); else video.pause(); }
      } else return;
      e.preventDefault();
      e.stopPropagation();
    }, true);

    // Resizing keeps the Short on screen.
    new ResizeObserver(() => {
      if (!overlay.hidden && active >= 0) track.scrollTop = active * track.clientHeight;
    }).observe(track);

    /** Tells the page the player opened or closed (`SHORT_PLAYER_EVENT`), so
     *  the front end can hold the menu loop while a Short plays. */
    function announce(open) {
      document.dispatchEvent(new CustomEvent(SHORT_PLAYER_EVENT, { detail: { open } }));
    }

    /** Opens the player on `slug`, from the strip's Shorts (fetching it when
     *  it is not among them). */
    async function open(slug, { from: card = null, push = true, queue = null } = {}) {
      try {
        await openOn(slug, card, push, queue);
      } finally {
        endBootShortLoader();
      }
    }

    async function openOn(slug, card, push, queue) {
      from = card ?? strip.querySelector(`.rs-card[data-slug="${CSS.escape(slug)}"] > a`) ?? document.activeElement;
      if (queue) {
        // The recordings page supplied the clips and their order, so don't
        // wait for the standalone strip or switch collections while swiping.
        state.api ??= await apiOf();
        list = queue.filter(short => !removed.has(short.slug));
        if (!state.api || !list.some(short => short.slug === slug)) return;
      } else {
        // Read the linked Short alongside the weekly strip when deep-linking.
        const listed = load();
        const own = Promise.resolve(apiOf()).then(api => api?.short(slug)).then(short => ({ short }), error => ({ error }));
        await listed;
        if (!state.api) return;
        list = [...state.items];
        if (!list.some(short => short.slug === slug)) {
          const answer = await own;
          if (!answer.short) {
            console.warn('replay-shorts: the Short', slug, answer.error);
            history.replaceState(history.state, '', shortAddress(location.href, null));
            toast(GONE);
            return;
          }
          list.unshift(answer.short);
        }
      }
      scoped = Boolean(queue);
      counted = new Set();
      slides.forEach(disarm);
      social.reset();
      slides = list.map(slide);
      track.replaceChildren(...slides.map(s => s.node));
      active = -1;
      if (push && !pushed && new URL(location.href).searchParams.get('short') !== slug) {
        history.pushState({ ...(history.state ?? {}), tab: 'replay', short: slug }, '', shortAddress(location.href, slug));
        pushed = true;
      }
      overlay.hidden = false;
      announce(true);
      const index = Math.max(0, list.findIndex(s => s.slug === slug));
      track.scrollTop = index * track.clientHeight;
      activate(index);
      close.focus({ preventScroll: true });
    }

    /** Appends the strip's newly loaded Shorts. */
    function moreSlides(fresh) {
      if (overlay.hidden || scoped || !fresh.length) return;
      const add = fresh.filter(s => !list.some(o => o.slug === s.slug));
      list.push(...add);
      const made = add.map(slide);
      slides.push(...made);
      track.append(...made.map(s => s.node));
      down.disabled = active >= slides.length - 1;
      counter.textContent = `${active + 1} / ${Math.max(list.length, state.total)}`;
      if (active >= slides.length - 1 - made.length) arm(slides[active + 1], 'auto');
    }

    /** Closes the player: by its button or Escape (`fromHistory` false) or by
     *  the browser's Back. */
    function shut({ fromHistory = false } = {}) {
      if (overlay.hidden) return;
      overlay.hidden = true;
      announce(false);
      hideWait();
      social.reset();
      slides.forEach(disarm);
      slides = [];
      renderQuality(null);
      track.replaceChildren();
      active = -1;
      if (!fromHistory) {
        if (pushed) history.back();
        else history.replaceState(history.state, '', shortAddress(location.href, null));
      }
      pushed = false;
      const card = from?.isConnected ? from : null;
      from = null;
      card?.focus({ preventScroll: false });
    }

    return { open, shut, more: moreSlides, get open_() { return !overlay.hidden; }, element: overlay };
  }

  /** What the address says of the player: `short` opens it, its absence
   *  closes it (the browser's Back). */
  function route(params) {
    const slug = params.get('short');
    if (slug) {
      if (!player.open_ || !player.element.querySelector(`.rs-slide[data-slug="${CSS.escape(slug)}"]`)) {
        player.open(slug, { push: false });
      }
    } else if (player.open_) {
      player.shut({ fromHistory: true });
    }
  }

  return {
    strip,
    place,
    related,
    jump() {
      if (strip.hidden || !strip.isConnected) return;
      if (frame.hidden) {
        state.browsing = true;
        syncStrip();
      }
      strip.scrollIntoView({ block: 'start' });
      (browse.hidden ? filters.querySelector('button') : browse)?.focus({ preventScroll: true });
    },
    load,
    route,
    open: (slug, options) => player.open(slug, options),
    /** Closes the player; `quiet` leaves the address to whoever is changing it. */
    close: ({ quiet = false } = {}) => player.shut({ fromHistory: quiet }),
    get isOpen() { return player.open_; },
    get state() { return state; },
  };
}
