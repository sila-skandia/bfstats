// The REPLAY tab's feed (features/replay-feed): the rounds players have
// shared, newest or most watched first, each one's page with its comments,
// and sharing one. It is the page's DOM, laid over the menu's own frame by
// `replay-screen.js`, which paints the game's background and tab strip round
// it: the game has no such screen, and what people write here is free text
// that the menu's bitmap faces could not draw. The look is the replay
// chrome's (replay-ui.js, replay-open.js): dark plates, a khaki heading
// strip, olive-edged buttons.
//
// A card's cover plays the recording; its title opens its page. A time in a
// comment (`0:21 get rekt`) is a link into the replay at that moment, as a
// time in a YouTube comment is. A comment can be liked and reacted to
// (comment-reactions.js), and the comments read Top first by those. Watching
// is `map.html`, where the same comments run alongside the round
// (replay-social.js).
//
// Several players' recordings of one round are found by the API and grouped
// (features/replay-feed, "Rounds"): the feed pages a round as one card, a deck
// whose cover plays them merged, played as one round from every recording
// player's view, with the round's recordings listed under it, each to watch
// alone. Each recording keeps its own page, uploader, title, cover and
// comments.
//
// Whoever shared a recording, and an admin, can rename or delete it: from its
// card's menu, or on its page. What the API says a viewer may do is for whoever
// the cards and the page were read as, so they are read again once the page's
// own sign-in lands, or after a sign-in or out.

import {
  ago, clock, commentRuns, count, createRecordingsApi, feedCount, playerHref, readableQuery, resolveApi, shortHref, size,
  watchHref, watchRoundHref,
} from '../recordings-api.js';
import {
  describeRecording, isRecording, levelTrees, needsUploadMod, sortRecordingFiles, uploadModField, uploadModId,
} from '../recording-inspect.js';
import { recordedAt, titled } from '../replay-open.js';
import { loadMods, packWithLevel, servable, VANILLA } from '../mods.js';
import { artCandidates, firstLoadable, isBlankFrame } from '../level-art.js';
import { loadHudPaths } from '../hud-pack.js';
import { createShorts, SHORTS_DAYS } from './replay-shorts.js';
import { unrealBadge, unrealLink } from '../unreal-badge.js';
import { reactionBar } from '../comment-reactions.js';
import { BATTLEVIEW, DISCORD, remindToUpdate } from '../recorder-update.js';
import { decodePlayerName } from '../vehicle-players.js';

const PAGE_SIZE = 48;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const WEEK_DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
const LAYOUT_COOKIE = 'bfstats_replay_layout';

/** Only the explicit individual preference opts out of grouping. */
export function replayLayout(cookies = '') {
  return cookies.split(';').some(part => part.trim() === `${LAYOUT_COOKIE}=individual`) ? 'individual' : 'grouped';
}

export function replayLayoutCookie(layout) {
  return `${LAYOUT_COOKIE}=${layout === 'individual' ? 'individual' : 'grouped'}; Path=/; Max-Age=31536000; SameSite=Lax`;
}

/** Fold cards from one uploader within each UTC week, in feed order. A stack takes the place of
 *  its first card (newest or most viewed), even when later pages add to it.
 *  A round shared by several people belongs to no single uploader: keep its
 *  existing merged card intact, as well as cards with no known uploader. */
export function uploaderStacks(items, grouped = true) {
  const stacks = [];
  if (grouped) for (const [week, uploads] of recordingWeeks(items)) {
    if (week === null) continue;
    const uploaders = new Map();
    for (const item of uploads) {
      const names = (item.round?.length ? item.round.map(r => r.uploaderName) : item.roundCard?.uploaders) ?? [item.uploaderName];
      if (!item.uploaderName || !names.length || names.some(name => name !== item.uploaderName)) continue;
      if (!uploaders.has(item.uploaderName)) uploaders.set(item.uploaderName, []);
      uploaders.get(item.uploaderName).push(item);
    }
    stacks.push(...uploaders.values());
  }
  const folded = new Map();
  const hidden = new Set();
  for (const members of stacks) {
    if (members.length < 2) continue;
    folded.set(members[0].slug, members);
    members.slice(1).forEach(item => hidden.add(item.slug));
  }
  return { items: items.filter(item => !hidden.has(item.slug)), folded };
}

/** The week a recording was shared. Grouped rounds use their newest share,
 *  which is also the date the feed orders them by. */
export function recordingWeeks(items) {
  const weeks = new Map();
  for (const item of items) {
    const time = Date.parse(item.roundCard?.createdAt ?? item.createdAt);
    const day = Math.floor(time / DAY_MS);
    // 1970-01-01 UTC was a Thursday. Week starts are Monday UTC.
    const start = Number.isFinite(day) ? (Math.floor((day + 3) / 7) * 7 - 3) * DAY_MS : null;
    if (!weeks.has(start)) weeks.set(start, []);
    weeks.get(start).push(item);
  }
  return weeks;
}

/** Index each Short under the displayed card for its exact source recording.
 *  A grouped card owns clips from its lead and every visible perspective. */
export function shortsByRecording(items, shorts) {
  const owner = new Map();
  for (const item of items) {
    owner.set(item.slug, item.slug);
    for (const member of item.round ?? []) {
      if (!owner.has(member.slug)) owner.set(member.slug, item.slug);
    }
  }
  const related = new Map();
  const seen = new Set();
  for (const short of shorts) {
    const slug = owner.get(short.recordingSlug);
    if (!slug || !short.slug || seen.has(short.slug)) continue;
    seen.add(short.slug);
    if (!related.has(slug)) related.set(slug, []);
    related.get(slug).push(short);
  }
  return related;
}

/** What a recording's page says of its recorder (features/recording-source). */
const SOURCE_NOTE = {
  server: 'The server\'s own recorder: the whole battlefield, every player.',
  client: 'bf42plus in one player\'s game: what that player saw.',
};
const COMMENT_PAGE = 20;

/** The heart beside the storage line (features/replay-feed, "Support"): what
 *  the site costs, in skandia's words, and where to chip in. */
const KOFI = 'https://ko-fi.com/skandiabfstats';
const SUPPORT_NOTE = 'I will always provide this site for free, but it does cost me about $360 a year in hosting costs. '
  + 'If you want to show your support, a one-time donation is much appreciated';
const SUPPORT_SIGN = '- skandia';

const ICONS = {
  play: '<path d="M5 3.2v9.6L13 8z" fill="currentColor"/>',
  upload: '<path d="M8 10.6V2.8M4.7 6 8 2.7 11.3 6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M2.6 9.8v3.6h10.8V9.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
  file: '<path d="M4 1.8h5.2L12.4 5v9.2H4z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M9 2v3.3h3.2" fill="none" stroke="currentColor" stroke-width="1.5"/>',
  back: '<path d="M9.8 3.2 5 8l4.8 4.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  close: '<path d="M3.5 3.5l9 9M12.5 3.5l-9 9" fill="none" stroke="currentColor" stroke-width="1.6"/>',
  link: '<path d="M6.6 9.4 9.4 6.6M7.2 4.6l1.2-1.2a2.6 2.6 0 0 1 3.7 3.7l-1.2 1.2M8.8 11.4l-1.2 1.2a2.6 2.6 0 0 1-3.7-3.7l1.2-1.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  pencil: '<path d="M10.6 2.6l2.8 2.8-7.6 7.6H3v-2.8z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>',
  trash: '<path d="M3 4.5h10M6.3 4.5V3h3.4v1.5M4.4 4.5l.7 8.7h5.8l.7-8.7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>',
  eye: '<path d="M1.5 8S4 3.8 8 3.8 14.5 8 14.5 8 12 12.2 8 12.2 1.5 8 1.5 8z" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="2" fill="currentColor"/>',
  chat: '<path d="M2.5 3.2h11v7.2H7.2L4.3 13v-2.6H2.5z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>',
  user: '<circle cx="8" cy="5.4" r="2.6" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M3 13.6c.6-2.6 2.6-3.8 5-3.8s4.4 1.2 5 3.8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  external: '<path d="M9.2 2.8h4v4M13.2 2.8 7.6 8.4M11.4 9.4v3.8H2.8V4.6h3.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  server: '<rect x="2.5" y="2.6" width="11" height="4.4" rx="1" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="2.5" y="9" width="11" height="4.4" rx="1" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="5.1" cy="4.8" r=".95" fill="currentColor"/><circle cx="5.1" cy="11.2" r=".95" fill="currentColor"/>',
  chevron: '<path d="M3.5 6 8 10.5 12.5 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  round: '<rect x="1.8" y="5.2" width="9" height="7" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M4.6 3.2h8.4a1 1 0 0 1 1 1v6.3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M5.2 7.3v2.9l2.6-1.45z" fill="currentColor"/>',
  unlink: '<path d="M6.6 9.4 9.4 6.6M7.2 4.6l1.2-1.2a2.6 2.6 0 0 1 3.7 3.7l-1.2 1.2M8.8 11.4l-1.2 1.2a2.6 2.6 0 0 1-3.7-3.7l1.2-1.2M2.5 2.5l11 11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  // Record: the button on a camera, lit.
  rec: '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.4"/><circle class="rf-rec-dot" cx="8" cy="8" r="3" fill="#d9574a"/>',
  // Thanks: a five-point star, the people who helped make the replays.
  star: '<path d="M8 1.9l1.85 3.85 4.2.55-3.07 2.9.78 4.17L8 11.3l-3.76 2.07.78-4.17-3.07-2.9 4.2-.55z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
  more: '<circle cx="8" cy="3.2" r="1.45" fill="currentColor"/><circle cx="8" cy="8" r="1.45" fill="currentColor"/><circle cx="8" cy="12.8" r="1.45" fill="currentColor"/>',
  // Support the site: a heart, beside what the recordings take up.
  heart: '<path class="rf-heart-shape" d="M8 14s-5.8-3.6-5.8-7.9A3.1 3.1 0 0 1 8 4.4a3.1 3.1 0 0 1 5.8 1.7C13.8 10.4 8 14 8 14z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>',
  // A server recording: the whole field, every player on it (radar sweep).
  field: '<circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="2.6" fill="none" stroke="currentColor" stroke-width="1.2" opacity=".7"/><path d="M8 8 12 4.1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="8" r="1.1" fill="currentColor"/>',
};
const icon = name => `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[name] ?? ''}</svg>`;
/** Discord's mark, in its own box: the head's link to the community. */
const DISCORD_MARK = '<svg class="rf-discord-mark" viewBox="0 0 127.14 96.36" aria-hidden="true"><path fill="currentColor" d="M107.7 8.07A105.15 105.15 0 0 0 81.47 0a72.06 72.06 0 0 0-3.36 6.83 97.68 97.68 0 0 0-29.11 0A72.37 72.37 0 0 0 45.64 0a105.89 105.89 0 0 0-26.25 8.09C2.79 32.65-1.71 56.6.54 80.21a105.73 105.73 0 0 0 32.17 16.15 77.7 77.7 0 0 0 6.89-11.11 68.42 68.42 0 0 1-10.85-5.18c.91-.66 1.8-1.34 2.66-2a75.57 75.57 0 0 0 64.32 0c.87.71 1.76 1.39 2.66 2a68.68 68.68 0 0 1-10.87 5.19 77 77 0 0 0 6.89 11.1 105.25 105.25 0 0 0 32.19-16.14c2.64-27.38-4.51-51.11-18.9-72.15zM42.45 65.69C36.18 65.69 31 60 31 53s5-12.74 11.43-12.74S54 46 53.89 53s-5.05 12.69-11.44 12.69zm42.24 0C78.41 65.69 73.25 60 73.25 53s5-12.74 11.44-12.74S96.23 46 96.12 53s-5.04 12.69-11.43 12.69z"/></svg>';

const STYLE = `
.rf-root { position: fixed; z-index: 20; display: flex; min-width: 0; min-height: 0;
  --rf-plate: rgba(26, 26, 22, .93); --rf-plate-deep: rgba(14, 14, 12, .72); --rf-card: rgba(38, 38, 33, .92);
  --rf-edge: rgba(200, 194, 152, .30); --rf-edge-strong: #b9b38a; --rf-khaki: #a39c6c; --rf-khaki-ink: #15150e;
  --rf-ink: #eeecd9; --rf-muted: #a9a690; --rf-faint: #7d7a66; --rf-gold: #e8c35a; --rf-alert: #f2c25a;
  font: 13px/1.4 'Trebuchet MS', 'Geist Variable', 'Segoe UI', system-ui, sans-serif; color: var(--rf-ink); }
.rf-root[hidden], .rf-root [hidden] { display: none !important; }
.rf-root *, .rf-root *::before, .rf-root *::after { box-sizing: border-box; }
.rf-root { scrollbar-width: thin; scrollbar-color: rgba(200, 194, 152, .38) transparent; }
.rf-root ::-webkit-scrollbar { width: 8px; height: 8px; }
.rf-root ::-webkit-scrollbar-thumb { background: rgba(200, 194, 152, .38); border-radius: 4px; }
.rf-root ::-webkit-scrollbar-track { background: transparent; }
.rf-root svg { width: 15px; height: 15px; flex: none; }
.rf-panel { position: relative; display: flex; flex-direction: column; flex: 1 1 auto; min-width: 0; min-height: 0;
  background: var(--rf-plate); border: 1px solid var(--rf-edge); border-radius: 8px; overflow: hidden;
  box-shadow: 0 18px 48px rgba(0, 0, 0, .55); }
.rf-head { display: flex; align-items: center; gap: 10px; min-height: 32px; padding: 0 6px 0 14px; flex: none;
  background: var(--rf-khaki); color: var(--rf-khaki-ink); font: 800 12px/1 'Trebuchet MS', 'Segoe UI', sans-serif;
  letter-spacing: .16em; text-transform: uppercase; }
.rf-head h1 { margin: 0; font: inherit; }
.rf-head .rf-jump-shorts { border-radius: 12px; }
.rf-head .rf-jump-shorts:focus-visible { outline-color: var(--rf-khaki-ink); }
.rf-head .rf-count { font-weight: 700; letter-spacing: .08em; opacity: .7; }
.rf-spacer { flex: 1 1 auto; }
.rf-account { display: flex; align-items: center; gap: 6px; min-width: 0; font: 700 11px/1 'Trebuchet MS', 'Segoe UI', sans-serif;
  letter-spacing: .06em; text-transform: none; }
.rf-account .rf-who { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 16ch; }
.rf-head .rf-btn { color: var(--rf-khaki-ink); border-color: rgba(21, 21, 14, .35); background: rgba(255, 255, 255, .12); height: 24px; }
.rf-head .rf-btn:hover { background: rgba(255, 255, 255, .26); border-color: rgba(21, 21, 14, .6); }
/* The community link: Discord's mark alone, and on hover or focus the word
   Feedback slides out of it while the pill takes Discord's blurple. */
.rf-discord { display: inline-flex; align-items: center; height: 24px; padding: 0 6px; flex: none;
  border: 1px solid rgba(21, 21, 14, .35); border-radius: 12px; background: rgba(255, 255, 255, .12); color: var(--rf-khaki-ink);
  text-decoration: none; overflow: hidden;
  transition: background-color .22s ease, border-color .22s ease, color .22s ease, padding .28s cubic-bezier(.2, .8, .2, 1); }
.rf-root .rf-discord .rf-discord-mark { width: 17px; height: 13px; transition: transform .28s cubic-bezier(.2, .8, .2, 1); }
.rf-discord-label { display: inline-block; max-width: 0; opacity: 0; transform: translateX(10px); white-space: nowrap;
  font: 800 11px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .12em; text-transform: uppercase;
  transition: max-width .32s cubic-bezier(.2, .8, .2, 1), opacity .2s ease .06s, transform .32s cubic-bezier(.2, .8, .2, 1),
    margin .32s cubic-bezier(.2, .8, .2, 1); }
.rf-discord:hover, .rf-discord:focus-visible { background: #5865f2; border-color: #5865f2; color: #fff; padding: 0 10px 0 8px; }
.rf-discord:hover .rf-discord-mark, .rf-discord:focus-visible .rf-discord-mark { transform: rotate(-8deg) scale(1.08); }
.rf-discord:hover .rf-discord-label, .rf-discord:focus-visible .rf-discord-label { max-width: 12ch; opacity: 1; transform: none; margin-right: 7px; }
.rf-discord:focus-visible { outline: 1px solid var(--rf-khaki-ink); outline-offset: 1px; }
/* Thanks: the people who helped make the replays, on bfstats.io. The head's
   pill, its star turning a little on hover. */
.rf-thanks { display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 9px 0 7px; flex: none;
  border: 1px solid rgba(21, 21, 14, .35); border-radius: 12px; background: rgba(255, 255, 255, .12); color: var(--rf-khaki-ink);
  font: 800 11px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .12em; text-transform: uppercase; text-decoration: none;
  transition: background-color .22s ease, border-color .22s ease; }
.rf-root .rf-thanks svg { width: 13px; height: 13px; transition: transform .32s cubic-bezier(.2, .8, .2, 1); }
.rf-thanks:hover, .rf-thanks:focus-visible { background: rgba(255, 255, 255, .26); border-color: rgba(21, 21, 14, .6); }
.rf-thanks:hover svg, .rf-thanks:focus-visible svg { transform: rotate(36deg) scale(1.1); }
.rf-thanks:focus-visible { outline: 1px solid var(--rf-khaki-ink); outline-offset: 1px; }
.rf-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; padding: 10px 14px; flex: none;
  border-bottom: 1px solid var(--rf-edge); background: var(--rf-plate-deep); }
.rf-seg { display: inline-flex; border: 1px solid var(--rf-edge); border-radius: 6px; overflow: hidden; }
.rf-seg button { appearance: none; height: 28px; padding: 0 12px; margin: 0; border: 0; background: transparent; color: var(--rf-muted);
  font: 700 11px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .1em; text-transform: uppercase; cursor: pointer; }
.rf-seg button + button { border-left: 1px solid var(--rf-edge); }
.rf-seg button:hover { color: var(--rf-ink); background: rgba(255, 255, 255, .06); }
.rf-seg button[aria-pressed="true"] { background: var(--rf-khaki); color: var(--rf-khaki-ink); }
.rf-btn { appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 7px; height: 30px; padding: 0 12px;
  margin: 0; border: 1px solid rgba(200, 194, 152, .45); border-radius: 5px; background: rgba(0, 0, 0, .25); color: var(--rf-ink);
  font: 700 11px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .08em; text-transform: uppercase; cursor: pointer;
  white-space: nowrap; text-decoration: none; }
.rf-btn:hover { background: rgba(255, 255, 255, .08); border-color: var(--rf-edge-strong); }
.rf-btn.primary { background: var(--rf-khaki); border-color: var(--rf-khaki); color: var(--rf-khaki-ink); }
.rf-btn.primary:hover { background: #b9b38a; border-color: #b9b38a; }
.rf-btn.quiet { border-color: transparent; background: transparent; color: var(--rf-muted); }
.rf-btn.quiet:hover { color: var(--rf-ink); border-color: var(--rf-edge); }
.rf-btn.danger:hover { border-color: #d9824a; color: #f0b58a; }
.rf-btn.destroy { background: #c46f3e; border-color: #c46f3e; color: #1c1008; }
.rf-btn.destroy:hover { background: #d9824a; border-color: #d9824a; }
.rf-btn:disabled, .rf-more .rf-btn[aria-disabled="true"] { opacity: .45; cursor: default; }
.rf-btn:focus-visible, .rf-seg button:focus-visible, .rf-card a:focus-visible, .rf-time:focus-visible, .rf-player:focus-visible,
.rf-input:focus-visible, .rf-select:focus-visible { outline: 1px solid var(--rf-gold); outline-offset: 1px; }
/* Record your games: the camera's red light, breathing, a ring of it going
   out round the button. */
.rf-rec-dot { transform-box: fill-box; transform-origin: center; animation: rf-rec-dot 1.6s ease-in-out infinite; }
.rf-record svg { overflow: visible; border-radius: 50%; animation: rf-rec-ring 1.6s ease-out infinite; }
.rf-record:hover .rf-rec-dot { animation-duration: .8s; }
@keyframes rf-rec-dot { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: .55; transform: scale(.78); } }
@keyframes rf-rec-ring { 0% { box-shadow: 0 0 0 0 rgba(217, 87, 74, .55); } 70%, 100% { box-shadow: 0 0 0 7px rgba(217, 87, 74, 0); } }
.rf-storage { color: var(--rf-faint); font-size: 11px; white-space: nowrap; }
/* Support: a heart beside the storage line. It beats when touched, and opens
   a note on what the site costs, with the way to Ko-fi. The bar sits over the
   cards so the note can hang down across them, under a dialog's shade. */
.rf-bar { position: relative; z-index: 4; }
.rf-quota { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
.rf-support { position: relative; display: inline-flex; }
.rf-heart { appearance: none; display: grid; place-items: center; width: 26px; height: 26px; margin: 0; padding: 0;
  border: 1px solid transparent; border-radius: 50%; background: transparent; color: #d9786e; cursor: pointer;
  transition: border-color .18s ease, background-color .18s ease, color .18s ease; }
.rf-root .rf-heart svg { width: 15px; height: 15px; overflow: visible; }
.rf-heart-shape { fill: rgba(217, 87, 74, .18); transform-box: fill-box; transform-origin: 50% 60%; transition: fill .18s ease; }
.rf-heart:hover, .rf-support.open .rf-heart { color: #ef8a7e; border-color: rgba(217, 120, 110, .45); background: rgba(217, 87, 74, .1); }
.rf-heart:hover .rf-heart-shape, .rf-support.open .rf-heart-shape { fill: #d9574a; }
.rf-heart:hover .rf-heart-shape, .rf-heart:focus-visible .rf-heart-shape { animation: rf-heartbeat 1.1s ease-in-out infinite; }
.rf-heart:focus-visible { outline: 1px solid var(--rf-gold); outline-offset: 1px; }
@keyframes rf-heartbeat { 0%, 46%, 100% { transform: scale(1); } 12% { transform: scale(1.22); } 24% { transform: scale(.96); }
  34% { transform: scale(1.14); } }
.rf-support-note { position: absolute; z-index: 1; top: calc(100% + 9px); left: 0; display: none; gap: 10px;
  width: min(300px, calc(100vw - 40px)); padding: 13px 14px 12px; background: rgba(28, 28, 24, .98);
  border: 1px solid var(--rf-edge); border-top: 2px solid #d9574a; border-radius: 6px; box-shadow: 0 12px 32px rgba(0, 0, 0, .6);
  white-space: normal; text-align: left; --rf-arrow: 13px; }
.rf-support.open .rf-support-note { display: grid; animation: rf-note-in .2s cubic-bezier(.2, .8, .2, 1); }
.rf-support-note::before { content: ''; position: absolute; top: -6px; left: calc(var(--rf-arrow) - 5px); width: 9px; height: 9px;
  background: #d9574a; transform: rotate(45deg); clip-path: polygon(0 0, 100% 0, 0 100%); }
@keyframes rf-note-in { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }
.rf-support-note p { margin: 0; color: var(--rf-ink); font: 12.5px/1.5 'Trebuchet MS', 'Segoe UI', sans-serif; }
.rf-support-note .rf-support-sign { margin-top: -4px; color: var(--rf-muted); font-style: italic; text-align: right; }
.rf-support-note .rf-btn { justify-self: stretch; }
.rf-kofi { background: #d9574a; border-color: #d9574a; color: #1c0d0a; }
.rf-kofi:hover { background: #e8695c; border-color: #e8695c; }
.rf-root .rf-kofi svg { width: 13px; height: 13px; }
/* The filters: quiet until touched, lit while they narrow the feed. What a
   filter says is drawn; the native select lies over it unseen, so the pill is
   as wide as its words in every browser and a phone opens its own picker. */
.rf-filters { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; min-width: 0; max-width: 100%; }
.rf-filter { display: inline-flex; align-items: stretch; min-width: 0; max-width: 100%; height: 28px;
  border: 1px solid transparent; border-radius: 6px; color: var(--rf-muted);
  transition: border-color .15s ease, background-color .15s ease, color .15s ease; }
.rf-filter:hover, .rf-filter:focus-within { border-color: var(--rf-edge); color: var(--rf-ink); }
.rf-filter:has(select:focus-visible) { outline: 1px solid var(--rf-gold); outline-offset: 1px; }
.rf-filter-face { position: relative; display: inline-flex; align-items: center; gap: 6px; min-width: 0; padding: 0 8px;
  font: 12px/1 'Trebuchet MS', 'Segoe UI', sans-serif; }
.rf-root .rf-filter-face svg { width: 13px; height: 13px; opacity: .8; }
.rf-root .rf-filter-face svg:last-of-type { width: 10px; height: 10px; }
.rf-filter-text { min-width: 0; max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rf-filter select { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; padding: 0; border: 0; opacity: 0;
  appearance: none; -webkit-appearance: none; font: 13px 'Trebuchet MS', 'Segoe UI', sans-serif; cursor: pointer; }
.rf-filter select option { background: #1c1c18; color: var(--rf-ink); }
/* Below 16px a phone zooms the page to the select it focuses. */
@media (pointer: coarse) { .rf-filter select { font-size: 16px; } }
.rf-filter.on { border-color: rgba(163, 156, 108, .55); background: rgba(163, 156, 108, .14); color: var(--rf-ink); }
.rf-root .rf-filter.on .rf-filter-face svg:first-of-type { color: var(--rf-khaki); opacity: 1; }
.rf-filter-clear { appearance: none; display: grid; place-items: center; align-self: stretch; width: 24px; margin: 0; padding: 0;
  border: 0; border-left: 1px solid rgba(163, 156, 108, .3); border-radius: 0 5px 5px 0; background: transparent;
  color: var(--rf-muted); cursor: pointer; }
.rf-filter-clear:hover { color: var(--rf-ink); background: rgba(255, 255, 255, .08); }
.rf-filter-clear:focus-visible { outline: 1px solid var(--rf-gold); outline-offset: -1px; }
.rf-root .rf-filter-clear svg { width: 10px; height: 10px; }
/* A server or uploader named in a card or on a page narrows the feed to it. */
.rf-pick { color: inherit; text-decoration: none; }
.rf-pick:hover { color: var(--rf-ink); text-decoration: underline; text-decoration-color: var(--rf-khaki); text-underline-offset: 3px; }
.rf-pick:focus-visible { outline: 1px solid var(--rf-gold); outline-offset: 1px; }
.rf-body, .rf-browse-content { position: relative; flex: 1 1 auto; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 14px; }
.rf-week + .rf-week { margin-top: 22px; }
.rf-week-title { margin: 0 0 6px; padding-bottom: 6px; border-bottom: 1px solid var(--rf-edge);
  font-size: 12px; font-weight: 700; color: var(--rf-muted); }
.rf-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(236px, 1fr)); gap: 16px 14px; }
.rf-card { display: flex; flex-direction: column; min-width: 0; }
.rf-uploader-link { display: block; width: 100%; min-width: 0; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; border-radius: 6px; }
/* Same footprint as a single cover. Only the two nearest covers peek out. */
.rf-fan { position: relative; aspect-ratio: 16 / 9; isolation: isolate; --step: 10%; --width: calc(100% - var(--step)); }
.rf-fan.three { --width: calc(100% - 2 * var(--step)); }
.rf-fan > .rf-cover { position: absolute; inset: 0 auto 0 calc(var(--i) * var(--step)); width: var(--width);
  aspect-ratio: auto; transform: scaleY(calc(1 - var(--i) * .1)); filter: brightness(.8); pointer-events: none;
  box-shadow: 0 0 0 2px #131310, 3px 0 6px #0007; }
.rf-fan.reverse.three > .rf-cover:nth-child(2) { z-index: 1; }
.rf-fan > .rf-cover.active { z-index: 2; transform: none; filter: none; }
.rf-uploader-link:is(:hover,:focus-visible) .rf-fan { --step: 14%; }
.rf-uploader-link:is(:hover,:focus-visible) .rf-cover.active { border-color: var(--rf-khaki); }
@media (prefers-reduced-motion: no-preference) {
  .rf-fan > .rf-cover { transition: left .18s ease-out, width .18s ease-out, transform .16s ease-out, filter .16s ease-out; }
}
.rf-uploader-link .rf-name { min-height: 2lh; }
.rf-uploader-link .rf-cover-title { display: none; }
.rf-uploader-count { position: absolute; bottom: 7px; left: 7px; z-index: 3; display: inline-flex; align-items: center; gap: 5px;
  border-radius: 4px; padding: 4px 7px; background: rgba(0, 0, 0, .80); color: var(--rf-ink); font-size: 12px; font-weight: 700; }
.rf-uploader-count svg, .rf-uploader-link .rf-line strong { color: var(--rf-khaki); }
@media (min-width: 561px) {
  @supports (grid-template-rows: subgrid) {
    .rf-grid:has(.rs-related) { row-gap: 0; }
    .rf-grid:has(.rs-related) > .rf-card {
      display: grid; grid-template-rows: subgrid; grid-row: span 3; row-gap: 0; padding-bottom: 16px;
    }
    .rf-grid:has(.rs-related) > .rf-card > * { align-self: start; }
    .rf-grid:has(.rs-related) > .rf-uploader-card > .rf-uploader-link { grid-row: span 2; }
  }
}
.rf-unreal { position: relative; }
.rf-unreal > .rs-origin { position: absolute; top: 31px; left: 8px; z-index: 2; }
.rf-take a.rs-origin-button, .rf-round-item a.rs-origin-button { flex: none; min-height: 20px; font-size: 9px; padding: 3px 5px; }
.rf-cover { position: relative; display: block; aspect-ratio: 16 / 9; border-radius: 6px; overflow: hidden;
  background: #0d0d0b center / cover no-repeat; border: 1px solid var(--rf-edge); isolation: isolate; }
.rf-cover::after { content: ''; position: absolute; inset: 0; z-index: 0;
  background: linear-gradient(to top, rgba(0, 0, 0, .7), rgba(0, 0, 0, 0) 55%); pointer-events: none; }
.rf-cover img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.rf-cover-title { position: absolute; left: 10px; right: 10px; bottom: 9px; z-index: 1; font: 800 15px/1.05 'Trebuchet MS', 'Segoe UI', sans-serif;
  letter-spacing: .08em; text-transform: uppercase; color: #f4f1dc; text-shadow: 0 2px 6px rgba(0, 0, 0, .8); }
.rf-cover.shot .rf-cover-title { display: none; }
.rf-mod, .rf-len { position: absolute; z-index: 1; padding: 3px 6px; border-radius: 4px; font: 700 10px/1 'Trebuchet MS', 'Segoe UI', sans-serif;
  letter-spacing: .08em; background: rgba(0, 0, 0, .72); color: #f4f1dc; }
.rf-mod { top: 7px; left: 7px; text-transform: uppercase; color: var(--rf-khaki); }
/* The cover's top-left tags: the mod, then which recorder wrote it
   (features/recording-source). */
.rf-tags { position: absolute; top: 7px; left: 7px; z-index: 1; display: flex; align-items: center; gap: 5px; max-width: calc(100% - 64px); }
.rf-tags .rf-mod { position: static; }
/* A server recording (the whole battlefield) is the feed's best: a lit gold
   badge, and a gold edge on its cover. A player's (one client's view) is a
   quiet one. */
.rf-root .rf-src { display: inline-flex; align-items: center; gap: 4px; flex: none; height: 18px; padding: 0 6px 0 5px; border-radius: 4px;
  font: 800 9.5px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .12em; text-transform: uppercase; white-space: nowrap; }
.rf-root .rf-src svg { width: 11px; height: 11px; }
.rf-root .rf-src-server { color: #1c1708; background: linear-gradient(180deg, #f0d27a, var(--rf-gold) 55%, #c9a443);
  box-shadow: 0 0 0 1px rgba(255, 236, 170, .55) inset, 0 0 10px rgba(232, 195, 90, .38); }
.rf-root .rf-src-client { color: var(--rf-ink); background: rgba(0, 0, 0, .72); box-shadow: 0 0 0 1px rgba(200, 194, 152, .32) inset; }
.rf-root .rf-src.small { height: 16px; padding: 0 5px 0 4px; font-size: 8.5px; letter-spacing: .1em; vertical-align: 1px; }
.rf-root .rf-src.small svg { width: 10px; height: 10px; }
.rf-root .rf-src-client.small { background: rgba(255, 255, 255, .05); color: var(--rf-muted); }
.rf-card.rf-server .rf-cover { border-color: rgba(232, 195, 90, .6); box-shadow: 0 0 0 1px rgba(232, 195, 90, .18); }
.rf-card.rf-server .rf-cover:hover { border-color: var(--rf-gold); }
.rf-root .rf-src-server svg path { transform-origin: 8px 8px; animation: rf-sweep 3.2s linear infinite; }
@keyframes rf-sweep { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .rf-root .rf-src-server svg path { animation: none; } }
.rf-len { right: 7px; bottom: 7px; font-family: ui-monospace, monospace; letter-spacing: 0; font-size: 11px; }
.rf-cover:not(.shot) .rf-len { bottom: auto; top: 7px; }
.rf-play { position: absolute; left: 50%; top: 50%; z-index: 1; display: grid; place-items: center; width: 46px; height: 46px;
  margin: -23px 0 0 -23px; border-radius: 50%; background: rgba(163, 156, 108, .92); color: var(--rf-khaki-ink);
  opacity: 0; transform: scale(.85); transition: opacity .15s ease, transform .15s ease; }
.rf-play svg { width: 20px; height: 20px; margin-left: 3px; }
.rf-cover:hover .rf-play, .rf-cover:focus-visible .rf-play { opacity: 1; transform: none; }
.rf-cover:hover { border-color: var(--rf-edge-strong); }
.rf-cover.unplayable { cursor: default; }
.rf-cover.unplayable .rf-play { display: none; }
.rf-soon { position: absolute; left: 50%; top: 50%; z-index: 1; transform: translate(-50%, -50%); padding: 5px 9px; border-radius: 4px;
  font: 700 10px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .08em; text-transform: uppercase; white-space: nowrap;
  background: rgba(0, 0, 0, .72); color: var(--rf-khaki); border: 1px solid var(--rf-edge-strong); }
.rf-soon-note { margin: 10px 0 0; color: var(--rf-muted); font-size: 12px; }
.rf-info { padding: 8px 2px 0; min-width: 0; }
.rf-name { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; color: var(--rf-ink);
  font: 700 14px/1.3 'Trebuchet MS', 'Segoe UI', sans-serif; text-decoration: none; overflow-wrap: anywhere; }
.rf-name:hover { color: #fff; text-decoration: underline; text-decoration-color: var(--rf-khaki); text-underline-offset: 3px; }
.rf-line { margin-top: 3px; color: var(--rf-muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rf-line b { color: var(--rf-ink); font-weight: 700; }
.rf-player { display: inline-flex; margin-left: 4px; vertical-align: -1px; color: var(--rf-faint); }
.rf-player:hover { color: var(--rf-khaki); }
.rf-root .rf-player svg { width: 11px; height: 11px; }
.rf-dot::before { content: '\\00b7'; margin: 0 5px; color: var(--rf-faint); }
/* A round several players recorded is one card: its cover the top of a deck,
   the other recordings the plates behind it peeking over its top edge (one
   for two, two for more), which lift a little under the pointer. The cover
   plays them merged. */
.rf-deck { position: relative; display: block; isolation: isolate; }
.rf-deck::before, .rf-deck::after { content: ''; position: absolute; inset: 0 8px; z-index: -1; border-radius: 6px 6px 4px 4px;
  pointer-events: none; border: 1px solid rgba(200, 194, 152, .6); background: linear-gradient(180deg, #57574a, #2a2a23 40%);
  box-shadow: 0 -2px 10px rgba(0, 0, 0, .35); transform: translateY(-7px);
  transition: transform .22s cubic-bezier(.2, .8, .2, 1), border-color .2s ease; }
.rf-deck::after { z-index: -2; display: none; inset: 0 16px; border-color: rgba(200, 194, 152, .36);
  background: linear-gradient(180deg, #414136, #1d1d18 40%); transform: translateY(-13px); }
.rf-deck.more::after { display: block; }
.rf-deck:hover::before, .rf-deck:focus-within::before { transform: translateY(-9px); border-color: rgba(185, 179, 138, .85); }
.rf-deck:hover::after, .rf-deck:focus-within::after { transform: translateY(-16px); }
/* Room above the first row for a deck's plates. */
.rf-grid { padding-top: 4px; }
.rf-stack { position: absolute; left: 7px; bottom: 7px; z-index: 1; display: inline-flex; align-items: center; gap: 5px; padding: 3px 7px 3px 6px;
  border-radius: 4px; background: rgba(0, 0, 0, .74); color: var(--rf-gold); font: 700 10px/1 'Trebuchet MS', 'Segoe UI', sans-serif;
  letter-spacing: .1em; text-transform: uppercase; box-shadow: 0 0 0 1px rgba(232, 195, 90, .38); }
.rf-cover:not(.shot) .rf-stack { bottom: auto; top: 30px; left: 7px; }
.rf-root .rf-stack svg { width: 12px; height: 12px; }
.rf-stack b { font: 700 11px/1 ui-monospace, monospace; letter-spacing: 0; }
/* The round's recordings on its card: each by whom, its length, and a way to
   watch it alone. */
.rf-takes { list-style: none; margin: 7px 0 0; padding: 0; border-top: 1px solid rgba(200, 194, 152, .13); }
.rf-take { display: flex; align-items: center; gap: 6px; min-height: 28px; padding: 2px 0; border-bottom: 1px solid rgba(200, 194, 152, .07);
  color: var(--rf-muted); font-size: 12px; }
.rf-take-name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--rf-ink);
  font-weight: 700; text-decoration: none; }
.rf-take-name:hover { text-decoration: underline; text-decoration-color: var(--rf-khaki); text-underline-offset: 3px; }
.rf-take-meta { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rf-take-len { flex: none; color: var(--rf-faint); font: 11px/1 ui-monospace, monospace; }
.rf-take-watch { flex: none; display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 7px 0 5px; border: 1px solid rgba(200, 194, 152, .3);
  border-radius: 4px; color: var(--rf-ink); font: 700 10px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .08em;
  text-transform: uppercase; text-decoration: none; white-space: nowrap; }
.rf-root .rf-take-watch svg { width: 11px; height: 11px; }
.rf-take-watch:hover { border-color: var(--rf-edge-strong); background: rgba(255, 255, 255, .06); }
.rf-take-watch:focus-visible, .rf-take-name:focus-visible { outline: 1px solid var(--rf-gold); outline-offset: 1px; }
.rf-take-more { min-height: 24px; padding-top: 4px; color: var(--rf-faint); font-size: 11.5px; }
.rf-take-more a { color: inherit; }
/* A card whose recording this viewer may change (the uploader's own, any
   for an admin): a menu beside its title for recording changes. A round's lists
   each of its recordings the viewer may change, by whose it is. */
.rf-info { position: relative; }
.rf-card.managed .rf-name { padding-right: 32px; }
.rf-manage { position: absolute; top: 4px; right: 0; }
.rf-manage-btn { appearance: none; display: grid; place-items: center; width: 28px; height: 28px; margin: 0; padding: 0;
  border: 1px solid transparent; border-radius: 5px; background: transparent; color: var(--rf-muted); cursor: pointer;
  transition: color .15s ease, border-color .15s ease, background-color .15s ease; }
.rf-manage-btn:hover, .rf-manage.open .rf-manage-btn { color: var(--rf-ink); border-color: var(--rf-edge); background: rgba(255, 255, 255, .07); }
.rf-manage-btn:focus-visible { outline: 1px solid var(--rf-gold); outline-offset: 1px; }
.rf-manage-menu { position: absolute; z-index: 4; top: calc(100% + 4px); right: 0; display: none; flex-direction: column; gap: 1px;
  width: max-content; min-width: 180px; max-width: min(280px, calc(100vw - 40px)); padding: 4px; background: rgba(28, 28, 24, .98);
  border: 1px solid var(--rf-edge); border-radius: 6px; box-shadow: 0 10px 28px rgba(0, 0, 0, .55); }
.rf-manage.open .rf-manage-menu { display: flex; }
.rf-card.menu-open { position: relative; z-index: 3; }
.rf-manage-head { padding: 6px 9px 3px; color: var(--rf-muted); font: 11.5px/1.3 'Trebuchet MS', 'Segoe UI', sans-serif;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rf-manage-head:not(:first-child) { margin-top: 3px; border-top: 1px solid rgba(200, 194, 152, .14); padding-top: 8px; }
.rf-mi { appearance: none; display: flex; align-items: center; gap: 9px; width: 100%; height: 32px; padding: 0 9px; margin: 0;
  border: 0; border-radius: 4px; background: none; color: var(--rf-ink); font: 700 11px/1 'Trebuchet MS', 'Segoe UI', sans-serif;
  letter-spacing: .08em; text-transform: uppercase; text-align: left; white-space: nowrap; cursor: pointer; }
.rf-mi:hover { background: rgba(255, 255, 255, .08); }
.rf-mi:focus-visible { outline: 1px solid var(--rf-gold); outline-offset: -1px; }
.rf-mi.danger { color: #f0b58a; }
.rf-mi.danger:hover { background: rgba(217, 130, 74, .14); }
@media (pointer: coarse) {
  .rf-mi { height: 40px; }
  .rf-manage { top: 0; }
  .rf-manage-btn { width: 36px; height: 36px; }
  .rf-card.managed .rf-name { padding-right: 40px; }
}
/* For an admin: a round held together only by an admin's link its
   recordings do not bear out. */
.rf-root .rf-weak { display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; border-radius: 3px; vertical-align: 1px;
  border: 1px solid rgba(242, 194, 90, .5); color: var(--rf-alert); background: rgba(242, 194, 90, .08);
  font: 700 9.5px/1.2 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .1em; text-transform: uppercase; white-space: nowrap; }
.rf-root .rf-weak::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; box-shadow: 0 0 6px currentColor;
  animation: rf-pulse 2.4s ease-in-out infinite; }
@keyframes rf-pulse { 50% { opacity: .35; } }
.rf-evidence { flex: 1 1 100%; display: grid; gap: 8px; padding: 10px 12px; border-radius: 6px; border: 1px solid rgba(242, 194, 90, .45);
  background: rgba(242, 194, 90, .07); }
.rf-evidence p { margin: 0; color: var(--rf-ink); }
.rf-evidence small { color: var(--rf-muted); font-size: 11.5px; }
.rf-evidence .rf-dialog-actions { justify-content: flex-start; }
.rf-more { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px; padding: 18px 0 4px; }
.rf-load-spinner { width: 13px; height: 13px; flex: none; border: 2px solid var(--rf-edge); border-top-color: var(--rf-ink);
  border-radius: 50%; animation: rf-load-spin .7s linear infinite; }
@keyframes rf-load-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .rf-load-spinner { animation: none; } }
.rf-note { padding: 34px 12px; text-align: center; color: var(--rf-muted); }
.rf-note p { margin: 0 auto 14px; max-width: 46ch; text-wrap: balance; }
.rf-note .rf-strong { color: var(--rf-ink); font: 700 15px/1.3 'Trebuchet MS', 'Segoe UI', sans-serif; }
.rf-error { color: var(--rf-alert); }
.rf-skeleton .rf-cover { background: linear-gradient(90deg, rgba(255,255,255,.03), rgba(255,255,255,.08), rgba(255,255,255,.03)) 0 0 / 200% 100%;
  animation: rf-shimmer 1.2s linear infinite; }
.rf-skeleton .rf-name, .rf-skeleton .rf-line { height: 12px; margin-top: 8px; border-radius: 3px; background: rgba(255, 255, 255, .06); }
.rf-skeleton .rf-line { width: 60%; }
@keyframes rf-shimmer { to { background-position: -200% 0; } }

/* One recording's page. */
.rf-detail { max-width: 1060px; margin: 0 auto; }
.rf-back { margin: -4px 0 12px -6px; }
.rf-hero { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); gap: 18px; align-items: start; }
.rf-hero .rf-cover { border-radius: 8px; }
.rf-hero .rf-cover-title { font-size: 22px; left: 14px; bottom: 12px; }
.rf-hero .rf-play { width: 64px; height: 64px; margin: -32px 0 0 -32px; opacity: .92; transform: none; }
.rf-hero .rf-play svg { width: 26px; height: 26px; }
.rf-title { display: flex; align-items: flex-start; gap: 8px; margin: 0; font: 800 20px/1.25 'Trebuchet MS', 'Segoe UI', sans-serif;
  overflow-wrap: anywhere; }
.rf-title span { flex: 1 1 auto; min-width: 0; }
.rf-by { margin-top: 6px; color: var(--rf-muted); }
.rf-facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 5px 14px; margin: 14px 0 0; font-size: 12.5px; }
.rf-facts dt { color: var(--rf-faint); font: 700 10.5px/1.6 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .12em; text-transform: uppercase; }
.rf-facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.rf-players { color: var(--rf-muted); }
.rf-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
.rf-rename { display: flex; gap: 6px; flex: 1 1 auto; }
.rf-input, .rf-select, .rf-text { width: 100%; min-width: 0; margin: 0; padding: 7px 10px; border: 1px solid rgba(200, 194, 152, .42);
  border-radius: 5px; background: rgba(0, 0, 0, .3); color: var(--rf-ink); font: 13px/1.35 'Trebuchet MS', 'Segoe UI', sans-serif; }
.rf-input:hover, .rf-select:hover, .rf-text:hover { border-color: var(--rf-edge-strong); }
.rf-select { width: auto; max-width: 100%; padding-right: 26px; appearance: none; -webkit-appearance: none; cursor: pointer;
  background: rgba(0, 0, 0, .3) no-repeat right 9px center / 10px 10px
    url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'%3E%3Cpath d='M1.5 3.5 5 7l3.5-3.5' fill='none' stroke='%23b9b38a' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E"); }
.rf-select option { background: #1c1c18; color: var(--rf-ink); }
.rf-text { min-height: 64px; resize: vertical; }
.rf-round { margin-top: 22px; border: 1px solid rgba(232, 195, 90, .28); border-radius: 8px; padding: 12px 14px;
  background: linear-gradient(180deg, rgba(232, 195, 90, .06), rgba(232, 195, 90, 0) 70%); }
.rf-round-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; margin-bottom: 8px; }
.rf-round-head h2 { margin: 0; font: 800 13px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .14em; text-transform: uppercase;
  color: var(--rf-gold); }
.rf-round-head span { color: var(--rf-muted); font-size: 12px; }
.rf-round-list { list-style: none; margin: 0; padding: 0; }
.rf-round-item { display: grid; grid-template-columns: 52px minmax(0, 1fr); gap: 2px 10px; padding: 7px 0; align-items: baseline;
  border-top: 1px solid rgba(200, 194, 152, .12); }
.rf-round-item:first-child { border-top: 0; }
.rf-round-at { color: var(--rf-faint); font: 700 11.5px/1.4 ui-monospace, monospace; text-align: right; }
.rf-round-item.self .rf-round-at { color: var(--rf-gold); }
.rf-round-item .rf-name { -webkit-line-clamp: 1; font-size: 13px; }
.rf-round-item.self .rf-name { color: var(--rf-gold); text-decoration: none; cursor: default; }
.rf-round-item .rf-line { white-space: normal; }
.rf-round-admin { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 10px; padding-top: 10px;
  border-top: 1px dashed rgba(200, 194, 152, .22); }
.rf-round-admin form { display: flex; flex: 1 1 280px; gap: 6px; min-width: 0; }
.rf-round-admin > div { flex: 1 1 100%; }
.rf-round-admin > div:empty { display: none; }
.rf-round-head .rf-weak { align-self: center; }
.rf-round-admin .rf-hint { color: var(--rf-faint); font-size: 11.5px; flex: 1 1 100%; }
.rf-several { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.rf-several li { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 10px; align-items: center; padding: 8px 10px;
  border: 1px solid rgba(200, 194, 152, .18); border-radius: 6px; }
.rf-several .rf-status, .rf-several .rf-field { grid-column: 1 / -1; }
.rf-several .rf-field { margin-top: 4px; }
.rf-several .rf-status:empty { display: none; }
.rf-len-inline { color: var(--rf-muted); font: 12px/1 ui-monospace, monospace; }
.rf-comments { margin-top: 26px; border-top: 1px solid var(--rf-edge); padding-top: 14px; }
.rf-comments-head { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; margin-bottom: 12px; }
.rf-comments-head h2 { margin: 0; font: 800 13px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .14em; text-transform: uppercase; }
.rf-compose { display: grid; gap: 8px; margin-bottom: 16px; }
.rf-compose-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.rf-compose-row .rf-hint { flex: 1 1 200px; color: var(--rf-faint); font-size: 11.5px; }
.rf-signin { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 12px; margin-bottom: 16px;
  border: 1px dashed var(--rf-edge); border-radius: 6px; color: var(--rf-muted); }
.rf-list { list-style: none; margin: 0; padding: 0; }
.rf-comment { display: grid; grid-template-columns: 30px minmax(0, 1fr) auto; gap: 2px 10px; padding: 10px 0;
  border-bottom: 1px solid rgba(200, 194, 152, .12); }
.rf-avatar { grid-row: span 2; display: grid; place-items: center; width: 30px; height: 30px; border-radius: 50%;
  background: rgba(163, 156, 108, .22); color: var(--rf-khaki); font: 800 12px/1 'Trebuchet MS', 'Segoe UI', sans-serif; text-transform: uppercase; }
.rf-comment-who { color: var(--rf-muted); font-size: 12px; }
.rf-comment-who b { color: var(--rf-ink); margin-right: 6px; }
.rf-comment-text { grid-column: 2; margin: 2px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; -webkit-user-select: text; user-select: text; }
.rf-comment .rf-btn { grid-row: 1; grid-column: 3; height: 24px; padding: 0 6px; }
.rf-comment-reactions { grid-column: 2 / -1; }
.rf-time { color: #9fc3ff; font-weight: 700; text-decoration: none; font-variant-numeric: tabular-nums; }
.rf-time:hover { text-decoration: underline; }
.rf-status { min-height: 16px; color: var(--rf-muted); font-size: 12px; }
.rf-status.error { color: var(--rf-alert); }

/* Sharing a recording. */
.rf-shade { position: absolute; inset: 0; z-index: 5; display: grid; place-items: center; padding: 14px; background: rgba(6, 6, 5, .62);
  -webkit-backdrop-filter: blur(3px); backdrop-filter: blur(3px); }
.rf-shade[hidden] { display: none; }
.rf-panel:has(> .rf-browse:not([hidden])) .rf-jump-shorts { display: none; }
.rf-browse { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.rf-browse-head { display: flex; align-items: center; gap: 12px; padding: 8px 14px; border-bottom: 1px solid var(--rf-edge); }
.rf-browse-head h2 { margin: 0; min-width: 0; overflow-wrap: anywhere; font-size: 15px; }
.rf-dialog { width: min(520px, 100%); max-height: 100%; overflow: auto; background: rgba(28, 28, 24, .98); border: 1px solid var(--rf-edge);
  border-radius: 8px; box-shadow: 0 18px 48px rgba(0, 0, 0, .6); }
.rf-dialog .rf-head { position: sticky; top: 0; z-index: 1; }
.rf-dialog-body { display: grid; gap: 12px; padding: 16px; }
.rf-dialog-form { display: grid; gap: 12px; }
.rf-drop { display: grid; justify-items: center; gap: 8px; padding: 20px 16px; border: 1.5px dashed rgba(200, 194, 152, .4); border-radius: 6px;
  text-align: center; color: var(--rf-muted); transition: border-color .15s ease, background-color .15s ease; }
.rf-drop svg { width: 28px; height: 28px; color: #b9b38a; }
.rf-drop.over { border-color: var(--rf-gold); background: rgba(232, 195, 90, .07); }
.rf-drop b { color: var(--rf-ink); font-size: 14px; }
.rf-drop.compact { grid-template-columns: minmax(0, 1fr) auto; justify-items: start; align-items: center; padding: 8px 8px 8px 12px; text-align: left; }
.rf-drop.compact svg, .rf-drop.compact .rf-drop-hint { display: none; }
.rf-drop.compact b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; font-size: 12.5px; }
.rf-chosen { display: grid; grid-template-columns: 132px minmax(0, 1fr); gap: 12px; align-items: center; }
.rf-chosen .rf-cover-title { font-size: 11px; }
.rf-field { display: grid; gap: 5px; }
.rf-field > span { color: var(--rf-faint); font: 700 10.5px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .12em; text-transform: uppercase; }
.rf-check { display: flex; align-items: center; gap: 8px; color: var(--rf-muted); cursor: pointer; }
.rf-check input { margin: 0; accent-color: var(--rf-khaki); }
.rf-progress { height: 4px; border-radius: 2px; background: rgba(255, 255, 255, .1); overflow: hidden; }
.rf-progress i { display: block; height: 100%; width: 0; background: var(--rf-khaki); transition: width .2s ease; }
.rf-dialog-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
/* Renaming or deleting a recording: which one it is, under the question. */
.rf-which { margin: 0; color: var(--rf-muted); font-size: 12px; overflow-wrap: anywhere; }
.rf-ask { margin: 0; font: 700 15px/1.35 'Trebuchet MS', 'Segoe UI', sans-serif; overflow-wrap: anywhere; }
.rf-dialog-actions .rf-status { flex: 1 1 auto; align-self: center; min-height: 0; }

@container rf (max-width: 620px) {
  .rf-hero { grid-template-columns: minmax(0, 1fr); }
  .rf-grid { grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); }
}
.rf-panel { container: rf / inline-size; }
@media (max-width: 560px) {
  .rf-head { flex-wrap: wrap; padding: 6px 6px 6px 12px; row-gap: 6px; }
  .rf-bar { padding: 8px 10px; }
  /* Both filters on one row: a server's long name gives way first. */
  .rf-filters { flex: 1 1 100%; flex-wrap: nowrap; }
  .rf-filter { flex-shrink: 0; }
  .rf-filter-server.on { flex-shrink: 1; }
  .rf-filter-uploader .rf-filter-text { max-width: 110px; }
  .rf-body, .rf-browse-content { padding: 10px; }
  .rf-grid { grid-template-columns: minmax(0, 1fr); }
  .rf-chosen { grid-template-columns: 96px minmax(0, 1fr); }
}
@media (prefers-reduced-motion: reduce) {
  .rf-discord, .rf-discord-label, .rf-root .rf-discord .rf-discord-mark, .rf-thanks, .rf-root .rf-thanks svg,
  .rf-play, .rf-drop, .rf-progress i, .rf-filter, .rf-deck::before, .rf-deck::after, .rf-manage-btn { transition: none; }
  .rf-skeleton .rf-cover, .rf-root .rf-weak::before { animation: none; }
  .rf-rec-dot, .rf-record svg { animation: none; }
  .rf-heart, .rf-heart-shape { transition: none; }
  .rf-heart:hover .rf-heart-shape, .rf-heart:focus-visible .rf-heart-shape, .rf-support.open .rf-support-note { animation: none; }
}
`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A shared recording whose mod or level the viewer has not extracted yet
 *  (features/replay-feed, "Levels not in the viewer yet"). */
const NOT_YET = 'Not in the viewer yet';
const SOON_NOTE = title => `${title} is not in the viewer yet. The recording is kept, and plays here once the level is extracted.`;

function button(className, label, onClick, iconName = null) {
  const b = el('button', `rf-btn ${className}`.trim());
  b.type = 'button';
  b.innerHTML = `${iconName ? icon(iconName) : ''}<span></span>`;
  b.querySelector('span').textContent = label;
  b.addEventListener('click', e => { e.preventDefault(); onClick(e); });
  return b;
}

// The replay page's addresses (recordings-api.js, which the replay's own
// switch between a round's recordings shares).
export { watchHref, watchRoundHref };

/** A recording's round, when it has other recordings in the feed: `round` of
 *  two or more, else null. */
export const roundOf = recording => (Array.isArray(recording?.round) && recording.round.length > 1 ? recording.round : null);

/** A feed card that is a round of several recordings (the API grouped them):
 *  `{ members, whole }`, the round's recordings in round order and what the
 *  card shows of it (`roundCard`); null for a recording on its own. */
export const roundCardOf = recording => (recording?.roundCard && roundOf(recording)
  ? { members: roundOf(recording), whole: recording.roundCard } : null);

/** The recordings on a card this viewer may manage, as the API says
 *  of each (`canManage`: its uploader, or an admin): a round's, in round order,
 *  else the card's own. */
export function managedOf(recording) {
  const round = roundCardOf(recording);
  if (round) return round.members.filter(member => member.canManage);
  return recording?.canManage ? [recording] : [];
}

/** The title a share offers until another is written: the level and the
 *  server, as the API titles one that comes without (`Bocage on MoonGamers`).
 *  None while the level is not known: the API titles it by the one chosen. */
export function defaultTitle(level, server) {
  return level ? [level, server && `on ${server}`].filter(Boolean).join(' ') : '';
}

/** The feed's sources (features/recording-source): `[id, label, hint]`, the
 *  id as the API's `source` takes it. */
export const SOURCES = [
  ['', 'All', 'Every recording'],
  ['server', 'Server', 'Server recordings: the whole battlefield, every player'],
  ['client', 'Player', "Player recordings: one player's view"],
];

/** A source in an address or a query: `server`, `client` (`player` says the
 *  same), or '' for all. */
export function sourceOf(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return v === 'server' ? 'server' : v === 'client' || v === 'player' ? 'client' : '';
}

/** What the feed is narrowed to in an address (`?server=`, `?uploader=`,
 *  `?source=`): `{ server, uploader, source }`, '' for all. */
export function feedFilterOf(params) {
  return {
    server: (params.get('server') ?? '').trim(), uploader: (params.get('uploader') ?? '').trim(),
    source: sourceOf(params.get('source')),
  };
}

/** The feed's address, narrowed to `filter`. */
export function feedHref(filter = {}) {
  return `?${readableQuery([['tab', 'replay'], ['server', filter.server], ['uploader', filter.uploader], ['source', filter.source]])}`;
}

const sameFilter = (a, b) => a.server === b.server && a.uploader === b.uploader && (a.source ?? '') === (b.source ?? '');

/** Whether a card is a server recording's, or a round one of whose recordings
 *  is the server's: the card the feed lights up. */
export function cardHasServer(recording) {
  return recording?.source === 'server' || Boolean(recording?.round?.some(m => m.source === 'server'));
}

// The viewer and API deploy separately. These two public headers were
// verified before the feed exposed engine. An explicit null still wins.
export function isUnrealRecording(recording) {
  if (recording.engine !== undefined) return recording.engine === 'unreal';
  return recording.source === 'client' && (recording.slug === 'cdyr73p5ku' || recording.slug === '7arrwz3xjp');
}

// --- the levels' art -----------------------------------------------------------

/**
 * A mod's levels as the feed shows them: `level -> { title, art, arts }`, the
 * menu's own title (`BATTLE OF MIDWAY`) and the loading screen's picture.
 * `art` is the best guess (the level's own picture, vanilla's for a level the
 * mod inherits, then the theatre default); `arts` is the whole chain, for
 * `firstLoadable`: a tree can name a picture it does not hold (a re-bake
 * replaced the level's directory), and a card must never be a black square
 * for it (`level-art.js`).
 */
export function createLevelArt(root, modList) {
  const catalogs = new Map();
  const base = new URL(root, location.href);

  /** A mod's tree: where its maps are, its parsed `maps.json`, its titles. */
  function catalog(modId) {
    if (!catalogs.has(modId)) {
      catalogs.set(modId, (async () => {
        const mods = servable(await modList(), 'maps');
        const mod = mods.find(m => m.id === modId);
        const levels = new Map();
        const tree = { base: new URL(`${(mod ?? VANILLA).paths.maps}/`, base).href, rows: null, levels, known: Boolean(mod) };
        if (!mod) return tree;
        const [maps, menu] = await Promise.all([
          fetch(new URL(`${mod.paths.maps}/maps.json`, base)).then(r => (r.ok ? r.json() : null)).catch(() => null),
          loadHudPaths(mod.id, { root })
            .then(hud => fetch(hud.menuUrl('menu-levels.json')).then(r => (r.ok ? r.json() : null)))
            .catch(() => null),
        ]);
        // null when the list could not be read: then every level counts as there.
        tree.rows = Array.isArray(maps) ? maps : null;
        for (const entry of tree.rows ?? []) {
          levels.set(String(entry.name).toLowerCase(), {
            title: entry.loading?.title ? titled(entry.loading.title) : '',
          });
        }
        for (const level of menu?.levels ?? []) {
          for (const key of [level.dir, level.level].filter(Boolean).map(k => String(k).toLowerCase())) {
            const known = levels.get(key);
            if (known && level.title) known.title = titled(level.title);
          }
        }
        return tree;
      })().catch(() => ({ base: new URL(`${VANILLA.paths.maps}/`, base).href, rows: null, levels: new Map(), known: true })));
    }
    return catalogs.get(modId);
  }

  return async function artFor(modId, level) {
    const key = String(level || '').toLowerCase();
    // The vanilla game and its packs share their levels (mods.js
    // `VANILLA_FAMILY`): a recording tagged bf1942 on a Secret Weapons level
    // is drawn, and plays, from xpack2's tree.
    const id = await packWithLevel(modId || VANILLA.id, key, other => catalog(other).then(tree => tree.rows));
    const own = await catalog(id);
    const vanilla = id === VANILLA.id ? own : await catalog(VANILLA.id);
    const trees = vanilla === own ? [own] : [own, vanilla];
    const arts = artCandidates(level, trees, (treeBase, rel) => new URL(rel, treeBase).href);
    return {
      // The tree it plays in, which may be a pack's for a recording tagged bf1942.
      mod: id,
      title: own.levels.get(key)?.title || vanilla.levels.get(key)?.title || titled(level || 'Unknown level'),
      art: arts[0],
      arts,
      // Whether the viewer has the level to play it on: the feed keeps
      // recordings of mods and levels not extracted yet (features/replay-feed,
      // "Levels not in the viewer yet").
      playable: own.known && (!key || !own.rows || own.rows.some(e => String(e.name).toLowerCase() === key)),
    };
  };
}

/** Paint a level's picture on `node` once the first of its chain loads. */
function paintArt(node, arts) {
  firstLoadable(arts).then(url => {
    if (url) node.style.backgroundImage = `url("${url}")`;
  });
}

// --- the feed --------------------------------------------------------------------

/**
 * @param {object} options
 * @param {string} [options.root]  the viewer root from the mounting page
 * @param {() => void} [options.onWatchFile]  Open recording's file picker: watch
 *                                one from disk without sharing it
 * @param {() => string} [options.playerName]  the front end's player name, the
 *                                name to post as when the account has linked it
 */
export function createReplayFeed({ root = '../', onWatchFile = null, playerName = () => '' } = {}) {
  if (!document.getElementById('rf-style')) {
    const style = el('style');
    style.id = 'rf-style';
    style.textContent = STYLE;
    document.head.append(style);
  }
  // The mod registry (`loadMods` reads it once per page).
  let mods = null;
  const modList = () => (mods ??= loadMods());
  const artFor = createLevelArt(root, modList);

  const state = {
    api: null,          // recordings-api.js client, once the API is found
    sort: 'recent',
    layout: replayLayout(document.cookie),
    filter: { server: '', uploader: '', source: '' },
    choices: null,      // `{ servers, uploaders }` the feed can be narrowed to
    items: [],
    total: 0,           // cards: a round of several recordings is one
    recordings: 0,      // the recordings on them
    page: 0,
    pages: 1,
    storage: null,
    listShorts: [],
    loading: false,
    error: null,
    detail: null,       // the recording whose page is up
    comments: [],
    commentTotal: 0,
    commentPage: 0,
    commentPages: 1,
    commentSort: 'newest',
    viewer: null,       // `{ userId, names, isAdmin }` while signed in
    listAs: null,       // who the cards were read as (`readAs`), null for a mix
    detailAs: null,     // who the recording's page was read as
  };

  const rootEl = el('div', 'rf-root');
  rootEl.hidden = true;
  const panel = el('section', 'rf-panel');
  panel.setAttribute('aria-label', 'Shared recordings');
  const head = el('div', 'rf-head');
  const heading = el('h1', '', 'Recordings');
  const countEl = el('span', 'rf-count');
  const jumpShorts = button('rf-jump-shorts', 'Shorts', () => shorts.jump(), 'play');
  jumpShorts.title = 'Browse recent Shorts';
  jumpShorts.hidden = true;
  const account = el('div', 'rf-account');
  const discord = el('a', 'rf-discord');
  discord.href = DISCORD;
  discord.target = '_blank';
  discord.rel = 'noopener noreferrer';
  discord.title = 'Feedback, bugs and ideas: the bfstats.io Discord';
  discord.setAttribute('aria-label', 'Feedback on Discord');
  discord.innerHTML = `<span class="rf-discord-label" aria-hidden="true">Feedback</span>${DISCORD_MARK}`;
  // The people who helped make the replays (features/battleview-install-page).
  const thanks = el('a', 'rf-thanks');
  thanks.href = `${BATTLEVIEW}/thanks`;
  thanks.target = '_blank';
  thanks.rel = 'noopener';
  thanks.title = 'The players who helped make the replays';
  thanks.innerHTML = `${icon('star')}<span>Thanks</span>`;
  head.append(heading, countEl, jumpShorts, el('span', 'rf-spacer'), thanks, discord, account);
  const bar = el('div', 'rf-bar');
  const sortSeg = el('div', 'rf-seg');
  sortSeg.setAttribute('role', 'group');
  sortSeg.setAttribute('aria-label', 'Order');
  const sorts = [['recent', 'Newest'], ['views', 'Most viewed']].map(([id, label]) => {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.sort = id;
    b.addEventListener('click', () => setSort(id));
    sortSeg.append(b);
    return b;
  });
  const layoutSeg = el('div', 'rf-seg rf-layout-seg');
  layoutSeg.setAttribute('role', 'group');
  layoutSeg.setAttribute('aria-label', 'Recording layout');
  const layouts = [['grouped', 'By uploader'], ['individual', 'Individual']].map(([id, label]) => {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.layout = id;
    b.title = id === 'grouped' ? 'Group recordings by uploader' : 'Show recordings individually';
    b.addEventListener('click', () => setLayout(id));
    layoutSeg.append(b);
    return b;
  });
  // Which recorder wrote it (features/recording-source): the server's covers
  // the whole battlefield, a player's what one client saw.
  const sourceSeg = el('div', 'rf-seg rf-source-seg');
  sourceSeg.setAttribute('role', 'group');
  sourceSeg.setAttribute('aria-label', 'Recorded by');
  const sourceButtons = SOURCES.map(([id, label, hint]) => {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.source = id;
    b.title = hint;
    b.addEventListener('click', () => applyFilter({ ...state.filter, source: id }));
    sourceSeg.append(b);
    return b;
  });
  const filtersEl = el('div', 'rf-filters');
  filtersEl.setAttribute('role', 'group');
  filtersEl.setAttribute('aria-label', 'Filters');
  filtersEl.hidden = true;
  const serverPick = filterPick('server', 'server', 'All servers', 'Server');
  const uploaderPick = filterPick('uploader', 'user', 'All uploaders', 'Shared by');
  filtersEl.append(serverPick.root, uploaderPick.root);
  const storageEl = el('span', 'rf-storage');
  const watchFile = button('quiet', 'Watch a file', () => onWatchFile?.(), 'file');
  watchFile.title = 'Watch a bf42plus recording from this computer without sharing it';
  watchFile.hidden = !onWatchFile;
  // How to make a recording at all: BattleView's install steps on bfstats.io.
  const recordLink = el('a', 'rf-btn quiet rf-record');
  recordLink.href = `${BATTLEVIEW}#bv-install`;
  recordLink.target = '_blank';
  recordLink.rel = 'noopener';
  recordLink.title = 'Install BattleView to record your own rounds, or your whole server';
  recordLink.innerHTML = `${icon('rec')}<span>Record your games</span>`;
  const shareBtn = button('primary', 'Share a recording', () => openShare(), 'upload');
  // Support: the heart beside the storage line, and its note.
  const support = el('div', 'rf-support');
  const heart = el('button', 'rf-heart');
  heart.type = 'button';
  heart.innerHTML = icon('heart');
  heart.title = 'Support the site';
  heart.setAttribute('aria-label', 'Support the site');
  heart.setAttribute('aria-haspopup', 'dialog');
  heart.setAttribute('aria-expanded', 'false');
  const supportNote = el('div', 'rf-support-note');
  supportNote.id = 'rf-support-note';
  supportNote.setAttribute('role', 'dialog');
  supportNote.setAttribute('aria-label', 'Support the site');
  heart.setAttribute('aria-controls', supportNote.id);
  const kofi = el('a', 'rf-btn rf-kofi');
  kofi.href = KOFI;
  kofi.target = '_blank';
  kofi.rel = 'noopener noreferrer';
  kofi.innerHTML = `${icon('heart')}<span>Support on Ko-fi</span>${icon('external')}`;
  supportNote.append(el('p', '', SUPPORT_NOTE), el('p', 'rf-support-sign', SUPPORT_SIGN), kofi);
  support.append(heart, supportNote);
  heart.addEventListener('click', e => {
    e.preventDefault();
    if (support.classList.contains('open')) closeSupport();
    else openSupport();
  });
  kofi.addEventListener('click', () => closeSupport());
  const quota = el('div', 'rf-quota');
  quota.append(storageEl, support);
  bar.append(sortSeg, layoutSeg, sourceSeg, filtersEl, quota, el('span', 'rf-spacer'), recordLink, watchFile, shareBtn);

  /** Opens the support note under its heart, kept inside the panel. */
  function openSupport() {
    support.classList.add('open');
    heart.setAttribute('aria-expanded', 'true');
    supportNote.style.left = '0px';
    const room = panel.getBoundingClientRect();
    const at = heart.getBoundingClientRect();
    const box = support.getBoundingClientRect();
    const width = supportNote.offsetWidth;
    const mid = at.left + at.width / 2;
    const left = Math.max(room.left + 10, Math.min(mid - 18, room.right - 10 - width));
    supportNote.style.left = `${Math.round(left - box.left)}px`;
    supportNote.style.setProperty('--rf-arrow', `${Math.round(mid - left)}px`);
    kofi.focus();
  }

  /** Shuts the support note; `focus` puts the keyboard back on the heart. */
  function closeSupport({ focus = false } = {}) {
    if (!support.classList.contains('open')) return;
    support.classList.remove('open');
    heart.setAttribute('aria-expanded', 'false');
    if (focus) heart.focus();
  }
  const body = el('div', 'rf-body');
  const moreObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    if (canAutoLoad() && entries.some(entry => entry.isIntersecting && entry.target.parentElement === body)) {
      loadList(false);
    }
  }, { root: body, rootMargin: '0px 0px 320px' }) : null;

  function canAutoLoad() {
    return !rootEl.hidden && !body.hidden && !state.loading && !state.error && state.page < state.pages;
  }

  function watchMore() {
    moreObserver?.disconnect();
    const footer = body.querySelector(':scope > .rf-more');
    if (footer && canAutoLoad()) moreObserver?.observe(footer);
  }
  const shade = el('div', 'rf-shade');
  shade.hidden = true;
  const browse = el('section', 'rf-browse');
  browse.hidden = true;
  browse.setAttribute('aria-labelledby', 'rf-browse-title');
  const browseHead = el('div', 'rf-browse-head');
  const browseBack = button('', 'Back', () => leaveBrowse(), 'back');
  const browseTitle = el('h2', '', 'Recordings');
  browseTitle.id = 'rf-browse-title';
  const browseContent = el('div', 'rf-browse-content');
  browseHead.append(browseBack, browseTitle);
  browse.append(browseHead, browseContent);
  panel.append(head, bar, body, browse, shade);
  let feedScroll = 0;
  let groupKey = null;
  let feedFocus = null;
  let groupFocus = null;
  let groupScroll = 0;

  function moveIn(node, x = 0, y = 0) {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    node.getAnimations().forEach(animation => animation.cancel());
    node.animate([{ opacity: .68, transform: `translate(${x}px, ${y}px)` }, { opacity: 1, transform: 'none' }],
      { duration: 150, easing: 'ease-out' });
  }

  function showBrowse(title, direction = 1) {
    if (browse.hidden) feedScroll = body.scrollTop;
    browseTitle.textContent = title;
    body.hidden = bar.hidden = true;
    moreObserver?.disconnect();
    browse.hidden = false;
    browseContent.scrollTop = 0;
    moveIn(browseContent, direction * 12);
  }

  function hideBrowse({ restoreFocus = true } = {}) {
    if (browse.hidden) return;
    browse.hidden = true;
    browseContent.replaceChildren();
    body.hidden = bar.hidden = false;
    body.scrollTop = feedScroll;
    watchMore();
    if (restoreFocus) moveIn(body, -12);
    if (restoreFocus) {
      const previous = feedFocus?.isConnected ? feedFocus : body.querySelector(`[data-feed-key="${CSS.escape(groupKey ?? '')}"] .rf-uploader-link`);
      previous?.focus({ preventScroll: true });
    }
    groupKey = groupFocus = feedFocus = null;
    groupScroll = 0;
  }

  function leaveBrowse() {
    if (history.state?.replayReturn) history.back();
    else if (state.detail) closeDetail({ push: true });
    else hideBrowse();
  }
  rootEl.append(panel);
  document.body.append(rootEl);

  // Recent Shorts and the shared player for the feed's clip links.
  const shorts = createShorts({
    root,
    api: async () => { await start(); return state.api; },
    // A roll's card names its level as the feed does.
    levelTitle: (mod, level) => artFor(mod, level).then(art => art.title),
    // Whom a comment on a Short goes up as, by default.
    playerName,
    onBrowsePlayer: () => applyFilter({}),
    onVisibility: visible => { jumpShorts.hidden = !visible; },
    onRemove: slug => {
      state.listShorts = state.listShorts.filter(short => short.slug !== slug);
      if (!state.detail && body.querySelector('.rf-uploader-card')) {
        renderList();
        return;
      }
      for (const link of panel.querySelectorAll(`.rs-related-clip[data-slug="${CSS.escape(slug)}"]`)) {
        const area = link.closest('.rs-related');
        const remaining = new Set([...area.querySelectorAll('.rs-related-clip')].map(clip => clip.dataset.slug));
        const items = state.listShorts.filter(short => remaining.has(short.slug));
        if (items.length) {
          const next = shorts.related(items, area.getAttribute('aria-label'));
          const more = next.querySelector('details');
          if (more) more.open = Boolean(area.querySelector('details[open]'));
          area.replaceWith(next);
        } else {
          area.remove();
        }
      }
    },
  });

  // --- the API and who is signed in --------------------------------------------

  let started = null;
  /** The API client. Who is signed in is asked alongside, not first: the
   *  list does not wait on it. */
  function start() {
    started ??= (async () => {
      state.api = createRecordingsApi(await resolveApi());
      state.api.onChange(() => renderAccount());
      renderAccount();
      state.api.ready().then(() => loadViewer()).catch(error => {
        console.warn('recordings-feed: who is signed in', error);
      });
    })().catch(error => {
      console.warn('recordings-feed: the API was not reached', error);
    });
    return started;
  }

  async function loadViewer() {
    try {
      state.viewer = state.api?.signedIn ? await state.api.viewer({ fresh: true }) : null;
    } catch (error) {
      console.warn('recordings-feed: who is signed in', error);
      state.viewer = null;
    }
    renderAccount();
    if (state.detail) renderComments();
    // An admin's cards mark a round held by a weak link.
    else if (state.viewer?.isAdmin && state.items.some(i => i.roundCard?.weak)) renderList();
    syncViewer();
  }

  /** Who the page reads the feed as. What the API says a viewer may do (a
   *  card's or a page's `canManage`, a comment's `canDelete` and which of its
   *  reactions are `mine`, `canEditRound`)
   *  is for that viewer. */
  const readAs = () => (state.api?.signedIn ? 'in' : 'out');

  /** The cards and the page, read again when they were read as someone else:
   *  the page asks for them alongside its sign-in, not after it, so a visitor
   *  signed in on bfstats.io gets them first as nobody. */
  function syncViewer() {
    const now = readAs();
    if (state.detail) {
      if (state.detail.slug && !state.detail.loading && !state.detail.error && state.detailAs !== now) rereadDetail();
    } else if (state.items.length && state.listAs !== now) {
      rereadList();
    }
  }

  async function rereadDetail() {
    const { slug } = state.detail;
    state.detailAs = readAs();
    try {
      const detail = await state.api.get(slug);
      if (state.detail?.slug !== slug) return;
      state.detail = detail;
    } catch (error) {
      console.warn('recordings-feed: the recording, read again', error);
      return;
    }
    renderDetail();
    loadComments(true);
  }

  /** The pages of cards shown so far, read again: quietly, the cards staying
   *  up until theirs come. */
  async function rereadList() {
    const pages = Math.max(1, state.page);
    listAbort?.abort();
    const abort = listAbort = new AbortController();
    state.listAs = readAs();
    state.loading = true;
    renderMore();
    try {
      const read = await Promise.all(Array.from({ length: pages }, (_, i) => state.api.list({
        sort: state.sort, ...state.filter, page: i + 1, pageSize: PAGE_SIZE, includeShorts: true, signal: abort.signal,
      })));
      if (abort !== listAbort) return;
      const items = [];
      for (const item of read.flatMap(page => page.items)) if (!items.some(o => o.slug === item.slug)) items.push(item);
      const last = read.at(-1);
      Object.assign(state, {
        items, listShorts: read.flatMap(page => page.shorts ?? []), total: last.totalCount, recordings: last.recordingCount ?? last.totalCount,
        page: last.page, pages: last.totalPages, storage: last.storage,
      });
    } catch (error) {
      if (error.name !== 'AbortError' && abort === listAbort) console.warn('recordings-feed: the list, read again', error);
      return;
    } finally {
      if (abort === listAbort) {
        state.loading = false;
        renderMore();
      }
    }
    renderList();
  }

  /** Signed out, nothing on the page is the viewer's to change: what it holds
   *  says so at once, with nothing to read again. */
  function forgetViewer() {
    const drop = recording => { if (recording) recording.canManage = false; };
    for (const item of state.items) {
      drop(item);
      item.round?.forEach(drop);
    }
    if (state.detail) {
      Object.assign(state.detail, { canManage: false, canEditRound: false });
      state.detail.round?.forEach(drop);
    }
    for (const comment of state.comments) {
      comment.canDelete = false;
      comment.reactions = comment.reactions?.map(r => ({ ...r, mine: false }));
    }
    state.listAs = state.detailAs = 'out';
  }

  function renderAccount() {
    account.replaceChildren();
    const api = state.api;
    if (!api) return;
    if (!api.canWrite) {
      const note = el('span', 'rf-who', 'Live feed, read-only here');
      note.title = 'This page reads the live feed from bfstats.io. Run the API here (dotnet run) to share and comment.';
      account.append(note);
      shareBtn.hidden = true;
      return;
    }
    shareBtn.hidden = false;
    if (api.signedIn) {
      const who = el('span', 'rf-who', state.viewer?.names?.[0] ?? 'Signed in');
      account.append(who, button('', 'Sign out', async () => {
        await api.signOut();
        state.viewer = null;
        forgetViewer();
        renderAccount();
        if (state.detail) renderDetail();
        else renderList();
      }));
    } else {
      account.append(button('', api.mode === 'local' ? 'Sign in (dev)' : 'Sign in', () => signIn(), 'user'));
    }
  }

  async function signIn() {
    try {
      if (await state.api.signIn()) await loadViewer();
    } catch (error) {
      flash(error.message, true);
    }
  }

  // --- the list ------------------------------------------------------------------

  function setSort(id) {
    if (state.sort === id && state.items.length) return;
    state.sort = id;
    loadList(true);
  }

  function setLayout(id) {
    if (state.layout === id) return;
    state.layout = id;
    try { document.cookie = replayLayoutCookie(id) + (location.protocol === 'https:' ? '; Secure' : ''); } catch { /* cookies disabled */ }
    renderList();
    moveIn(body, 0, 4);
  }

  /** Narrows the feed to `next` (`{ server, uploader }`, '' for all), at an
   *  address of its own, from the bar or from a name in a card or on a page. */
  function applyFilter(next) {
    const filter = { server: next.server ?? '', uploader: next.uploader ?? '', source: next.source ?? '' };
    const changed = !sameFilter(filter, state.filter);
    if (!changed && !state.detail) return;
    state.filter = filter;
    history.pushState({ tab: 'replay' }, '', feedHref(filter));
    state.detail = null;
    commentsEl = null;
    hideBrowse({ restoreFocus: false });
    body.scrollTop = 0;
    if (changed || !state.choices) loadChoices();
    if (changed || !state.items.length) return loadList(true);
    renderList();
  }

  let listAbort = null;
  async function loadList(reset = false) {
    if (!reset && (state.loading || state.page >= state.pages)) return;
    if (!state.api) {
      state.loading = true;
      renderList();
    }
    await start();
    if (!state.api) {
      state.error = 'The recordings feed is not reachable right now.';
      state.loading = false;
      renderList();
      return;
    }
    if (reset) {
      listAbort?.abort();
      state.items = [];
      state.listShorts = [];
      state.page = 0;
      state.pages = 1;
      body.scrollTop = 0;
    }
    if (!reset && (state.loading || state.page >= state.pages)) return;
    const previousSlugs = !reset ? new Set(state.items.map(item => item.slug)) : null;
    // A later load (another order or filter) takes over from this one.
    const abort = listAbort = new AbortController();
    state.loading = true;
    state.error = null;
    if (!reset && state.items.length) renderMore();
    else renderList();
    const asked = readAs();
    try {
      const page = await state.api.list({
        sort: state.sort, ...state.filter, page: state.page + 1, pageSize: PAGE_SIZE, includeShorts: true, signal: abort.signal,
      });
      if (abort !== listAbort) return;
      state.listAs = reset || !state.items.length || state.listAs === asked ? asked : null;
      state.items = reset ? page.items : [...state.items, ...page.items.filter(i => !state.items.some(o => o.slug === i.slug))];
      state.listShorts = reset ? page.shorts ?? [] : [...state.listShorts, ...(page.shorts ?? [])];
      state.total = page.totalCount;
      state.recordings = page.recordingCount ?? page.totalCount;
      state.page = page.page;
      state.pages = page.totalPages;
      state.storage = page.storage;
    } catch (error) {
      if (error.name === 'AbortError' || abort !== listAbort) return;
      console.warn('recordings-feed: the list', error);
      state.error = error.status === 404 || error.status === 0 || !error.status
        ? 'The recordings feed is not reachable right now.' : error.message;
    } finally {
      if (abort === listAbort) state.loading = false;
    }
    if (!reset && state.error && state.items.length) {
      // On failure the existing cards (and their open controls) need no redraw.
      renderMore();
      return;
    }
    const focused = document.activeElement;
    const restoreMore = !reset && body.querySelector('.rf-more > button') === focused;
    const focusedCard = !reset && focused?.matches('a[href]') && body.contains(focused)
      ? focused.closest('[data-feed-key]') : null;
    renderList({ preserveScroll: !reset });
    if (restoreMore || focusedCard) {
      const cards = [...body.querySelectorAll('[data-feed-key]')];
      const primaryLink = tile => tile?.querySelector('a.rf-name[href], .rf-uploader-link');
      if (restoreMore) {
        const firstNew = cards.find(tile => !previousSlugs.has(tile.dataset.feedKey));
        (primaryLink(firstNew) ?? body.querySelector('.rf-more > button') ?? primaryLink(cards.at(-1)))?.focus({ preventScroll: true });
      } else {
        const card = cards.find(tile => tile.dataset.feedKey === focusedCard.dataset.feedKey);
        const matchingLink = card && [...card.querySelectorAll('a[href]')].find(link => link.href === focused.href);
        (matchingLink ?? primaryLink(card))?.focus({ preventScroll: true });
      }
    }
    syncViewer();
  }

  // --- the filters ---------------------------------------------------------------

  /** The servers and uploaders there are to pick, each counted within the
   *  other filter. Filtering is a nicety: without them the feed is as it was. */
  let choicesAbort = null;
  async function loadChoices() {
    await start();
    if (!state.api) return;
    choicesAbort?.abort();
    const abort = choicesAbort = new AbortController();
    try {
      const choices = await state.api.filters({ ...state.filter, signal: abort.signal });
      if (abort !== choicesAbort) return;
      state.choices = choices;
    } catch (error) {
      if (error.name === 'AbortError' || abort !== choicesAbort) return;
      console.warn('recordings-feed: the filters', error);
      state.choices = null;
    }
    renderFilters();
  }

  function renderFilters() {
    const { servers = [], uploaders = [] } = state.choices ?? {};
    serverPick.set(servers, state.filter.server);
    uploaderPick.set(uploaders, state.filter.uploader);
    filtersEl.hidden = !state.filter.server && !state.filter.uploader && !servers.length && !uploaders.length;
  }

  /** One of the bar's filters: it says All until a name is picked, its list
   *  gives each name with how many recordings it shows, and it has a way back
   *  to all. */
  function filterPick(key, iconName, all, label) {
    const root = el('div', `rf-filter rf-filter-${key}`);
    const face = el('div', 'rf-filter-face');
    face.innerHTML = `${icon(iconName)}<span class="rf-filter-text" aria-hidden="true"></span>${icon('chevron')}`;
    const text = face.querySelector('.rf-filter-text');
    const select = el('select');
    select.setAttribute('aria-label', label);
    select.addEventListener('change', () => applyFilter({ ...state.filter, [key]: select.value }));
    face.append(select);
    const clear = el('button', 'rf-filter-clear');
    clear.type = 'button';
    clear.innerHTML = icon('close');
    clear.title = all;
    clear.setAttribute('aria-label', all);
    clear.addEventListener('click', () => applyFilter({ ...state.filter, [key]: '' }));
    root.append(face, clear);
    let shown = '';
    return {
      root,
      set(choices, value) {
        const known = choices.some(c => c.name === value);
        const options = [['', all], ...(value && !known ? [[value, value]] : []),
          ...choices.map(c => [c.name, `${c.name} (${c.count})`])];
        root.classList.toggle('on', Boolean(value));
        clear.hidden = !value;
        text.textContent = value || all;
        select.title = value ? `${label}: ${value}` : all;
        // Rebuilt only when it changes: a list replaced under an open select shuts it.
        const next = JSON.stringify([options, value]);
        if (next === shown) return;
        shown = next;
        select.replaceChildren(...options.map(([name, said]) => {
          const option = el('option', '', said);
          option.value = name;
          return option;
        }));
        select.value = value;
      },
    };
  }

  /** A server or uploader named in a card or on a page: a link to the feed
   *  narrowed to it, followed in place. */
  function pickLink(text, filter, title, { strong = false } = {}) {
    const a = el('a', 'rf-pick');
    a.append(strong ? el('b', '', text) : text);
    a.href = feedHref(filter);
    a.title = title;
    a.addEventListener('click', e => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      applyFilter(filter);
    });
    return a;
  }

  const onServer = (recording, filter = state.filter) => pickLink(recording.serverName,
    { ...filter, server: recording.serverName }, `Recordings on ${recording.serverName}`);
  const sharedBy = (recording, filter = state.filter, options = {}) => pickLink(recording.uploaderName,
    { ...filter, uploader: recording.uploaderName }, `Recordings shared by ${recording.uploaderName}`, options);

  /** Keep the visible card anchored across a page append, including when an
   *  older upload joins a stack above the viewport. Keep the old DOM while
   *  fetching, so neither scroll position nor open controls jump on click. */
  function renderList({ preserveScroll = true } = {}) {
    const scroll = body.scrollTop;
    const viewport = body.getBoundingClientRect();
    const anchor = preserveScroll && scroll > 0 ? [...body.querySelectorAll('[data-feed-key]')].find(node => {
      const rect = node.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom;
    }) : null;
    const anchorTop = anchor?.getBoundingClientRect().top;
    for (const b of sorts) b.setAttribute('aria-pressed', String(b.dataset.sort === state.sort));
    for (const b of layouts) b.setAttribute('aria-pressed', String(b.dataset.layout === state.layout));
    // An uploader's page is already narrowed to one uploader. It always
    // lists their replays, without changing the visitor's saved preference.
    layoutSeg.hidden = Boolean(state.filter.uploader);
    for (const b of sourceButtons) b.setAttribute('aria-pressed', String(b.dataset.source === state.filter.source));
    bar.hidden = !browse.hidden;
    renderFilters();
    countEl.textContent = feedCount(state.total, state.recordings);
    const { usedBytes, quotaBytes, targetBytes } = state.storage ?? {};
    const used = targetBytes && usedBytes >= 1024 ** 3 ? `${(usedBytes / 1024 ** 3).toFixed(1)} GB` : size(usedBytes);
    storageEl.textContent = state.storage ? `${used} of ${size(quotaBytes)} used` : '';
    storageEl.title = targetBytes
      ? `Nightly cleanup aims for ${size(targetBytes)}. The hard storage limit is ${size(quotaBytes)}.`
      : '';
    moreObserver?.disconnect();
    body.replaceChildren();
    body.classList.remove('rs-browsing');
    jumpShorts.hidden = true;
    const showRecentShorts = !state.filter.server && !state.filter.uploader && !state.filter.source;
    if (state.error && !state.items.length) {
      const note = el('div', 'rf-note');
      note.append(el('p', 'rf-error', state.error), button('', 'Try again', () => loadList(true)));
      body.append(note);
      return;
    }
    if (!state.items.length && state.loading) {
      const grid = el('div', 'rf-grid');
      for (let i = 0; i < 8; i++) grid.append(skeleton());
      body.append(grid);
      return;
    }
    if (!state.items.length && (state.filter.server || state.filter.uploader || state.filter.source)) {
      const note = el('div', 'rf-note');
      note.append(el('p', 'rf-strong', state.filter.source && !state.filter.server && !state.filter.uploader
        ? `No ${state.filter.source === 'server' ? 'server' : 'player'} recordings shared yet.` : 'No recordings match.'),
        button('', 'Show all recordings', () => applyFilter({ server: '', uploader: '', source: '' })));
      body.append(note);
      return;
    }
    if (!state.items.length) {
      const note = el('div', 'rf-note');
      note.append(el('p', 'rf-strong', 'No recordings shared yet.'),
        el('p', '', 'Record a round with bf42plus and share it: everyone can watch it in 3D.'));
      if (state.api?.canWrite) note.append(button('primary', 'Share a recording', () => openShare(), 'upload'));
      body.append(note);
      if (showRecentShorts) shorts.place(body, []);
      return;
    }

    const related = shortsByRecording(state.items, state.listShorts);
    const shown = [...related.values()].flat().map(short => short.slug);
    const listing = uploaderStacks(state.items, state.layout === 'grouped' && !state.filter.uploader);
    const recordingGrid = items => {
      const grid = el('div', 'rf-grid');
      for (const item of items) {
        const stack = listing.folded.get(item.slug);
        const tile = stack ? uploaderCard(stack, related) : card(item, related.get(item.slug));
        tile.dataset.feedKey = item.slug;
        grid.append(tile);
      }
      return grid;
    };
    if (state.sort === 'views') {
      body.append(recordingGrid(listing.items));
      if (showRecentShorts) shorts.place(body, shown);
    } else {
      const cutoff = Date.now() - SHORTS_DAYS * DAY_MS;
      let placed = false;
      let hasWeek = false;
      for (const [start, items] of recordingWeeks(listing.items)) {
        // Place the last seven days' Shorts after the visible recordings of
        // those weeks, above older weeks. Always lead with recordings.
        if (showRecentShorts && !placed && hasWeek && (start === null || start + WEEK_MS <= cutoff)) {
          shorts.place(body, shown);
          placed = true;
        }
        const week = el('section', 'rf-week');
        const title = start === null ? 'Date unavailable' : `Week of ${WEEK_DATE.format(start)}`;
        week.append(el('h2', 'rf-week-title', title), recordingGrid(items));
        body.append(week);
        hasWeek = true;
      }
      if (showRecentShorts && !placed) shorts.place(body, shown);
    }
    renderMore();
    if (preserveScroll) {
      body.scrollTop = scroll;
      if (anchor) {
        const next = [...body.querySelectorAll('[data-feed-key]')].find(node => node.dataset.feedKey === anchor.dataset.feedKey);
        if (next) body.scrollTop += next.getBoundingClientRect().top - anchorTop;
      }
    }
  }

  function renderMore() {
    let more = body.querySelector(':scope > .rf-more');
    if (state.page >= state.pages && !state.loading && !state.error) {
      more?.remove();
      watchMore();
      return;
    }
    if (!more) {
      more = el('div', 'rf-more');
      more.setAttribute('aria-live', 'polite');
      body.append(more);
    }
    more.querySelector('.rf-error')?.remove();
    let moreBtn = more.querySelector('button');
    if (!moreBtn) {
      moreBtn = button('', '', () => loadList(false));
      more.append(moreBtn);
    }
    if (state.error) more.prepend(el('span', 'rf-error', state.error));
    moreBtn.textContent = state.loading ? 'Loading recordings' : state.error ? 'Try again' : 'Show more';
    // Keep keyboard focus on the control during loading and retries.
    // loadList guards clicks while the button is aria-disabled.
    moreBtn.setAttribute('aria-disabled', String(state.loading));
    moreBtn.setAttribute('aria-busy', String(state.loading));
    if (state.loading) {
      const spinner = el('span', 'rf-load-spinner');
      spinner.setAttribute('aria-hidden', 'true');
      moreBtn.prepend(spinner);
    }
    watchMore();
  }

  function skeleton() {
    const node = el('div', 'rf-card rf-skeleton');
    node.append(el('div', 'rf-cover'), el('div', 'rf-name'), el('div', 'rf-line'));
    return node;
  }

  /** A recording's cover: its own frame if it has one, else the level's
   *  loading screen with the level's name on it. A round's (`round`, from
   *  `roundCardOf`) plays its recordings merged, with the round's cover and
   *  span, and says how many recordings it is. */
  function cover(recording, { big = false, round = null, preview = false } = {}) {
    const a = el(preview ? 'div' : 'a', 'rf-cover');
    const fileUrl = p => state.api.fileUrl(p);
    if (!preview) {
      a.href = round ? watchRoundHref(recording, round.members, { root, fileUrl }) : watchHref(recording, { root, fileUrl });
      a.setAttribute('aria-label', round ? `Watch ${recording.title}, its ${round.members.length} recordings merged` : `Watch ${recording.title}`);
      a.addEventListener('click', e => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        if (round) watchMerged(recording, round.members);
        else watch(recording);
      });
    }
    const shot = round ? round.whole.thumbnailUrl : recording.thumbnailUrl;
    const title = el('span', 'rf-cover-title');
    const mod = el('span', 'rf-mod', recording.mod);
    const len = el('span', 'rf-len', clock(round ? round.whole.durationSeconds : recording.durationSeconds));
    const play = el('span', 'rf-play');
    play.innerHTML = icon('play');
    // The level's picture stands in when the uploader's frame is missing or
    // black (a cover set on an undrawn canvas): a card is never a black square.
    let levelArts = null;
    let frameFailed = false;
    const standIn = () => {
      if (levelArts) paintArt(a, levelArts);
    };
    if (shot) {
      a.classList.add('shot');
      const img = el('img');
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      const dropFrame = () => {
        frameFailed = true;
        img.remove();
        a.classList.remove('shot');
        standIn();
      };
      img.addEventListener('error', dropFrame);
      img.addEventListener('load', () => {
        try {
          const probe = document.createElement('canvas');
          probe.width = 16;
          probe.height = 9;
          const ctx = probe.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, 16, 9);
          if (isBlankFrame(ctx.getImageData(0, 0, 16, 9).data)) dropFrame();
        } catch { /* a cross-origin frame cannot be read; it is taken as it is */ }
      });
      img.src = state.api.fileUrl(shot);
      a.append(img);
    }
    const tags = el('span', 'rf-tags');
    tags.append(mod);
    const server = round ? cardHasServer({ ...recording, round: round.members }) : recording.source === 'server';
    const tag = server ? sourceTag('server') : sourceTag(recording.source);
    if (tag) tags.append(tag);
    a.append(title);
    if (!preview) a.append(tags, len, play);
    if (round && !preview) {
      const stack = el('span', 'rf-stack');
      stack.innerHTML = `${icon('round')}<b></b> recordings`;
      stack.querySelector('b').textContent = String(round.members.length);
      stack.title = `One round, ${round.members.length} recordings of it: plays them merged`;
      a.append(stack);
    }
    artFor(recording.mod, recording.level).then(level => {
      title.textContent = level.title;
      levelArts = level.arts;
      if (!shot || frameFailed) paintArt(a, level.arts);
      if (!level.playable && !preview) {
        // Kept, with nothing to play it on yet: a cover, not a link.
        a.removeAttribute('href');
        a.classList.add('unplayable');
        a.setAttribute('aria-label', `${recording.title}: ${NOT_YET}`);
        a.title = SOON_NOTE(level.title);
        a.append(el('span', 'rf-soon', NOT_YET));
      }
    });
    modList().then(list => {
      const known = list.find(m => m.id === recording.mod);
      if (known?.short) mod.textContent = known.short;
    }).catch(() => {});
    if (big) a.classList.add('big');
    // In a merged round each recording gets its own badge in the list.
    // Keep the interactive badge outside the Watch link.
    if (!preview && !round && isUnrealRecording(recording)) {
      const wrap = el('div', 'rf-unreal');
      wrap.append(a, unrealBadge());
      return wrap;
    }
    return a;
  }

  /** A link in place: followed here unless opened in a new tab. */
  function inPlace(a, go) {
    a.addEventListener('click', e => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      go();
    });
    return a;
  }

  const pageHref = slug => `?tab=replay&rec=${encodeURIComponent(slug)}`;

  /** A collection, not a merged round. Open only this week's loaded uploads. */
  function uploaderCard(members, related) {
    const lead = members[0];
    const uploader = decodePlayerName(lead.uploaderName);
    const recordings = members.reduce((n, item) => n + (item.roundCard?.recordings ?? 1), 0);
    const clips = members.reduce((n, item) => n + (related.get(item.slug)?.length ?? 0), 0);
    const node = el('article', 'rf-card rf-uploader-card');
    const link = el('button', 'rf-uploader-link');
    link.type = 'button';
    link.setAttribute('aria-label', `${uploader}: ${count(recordings, 'recording')} this week`);
    link.addEventListener('click', () => {
      feedFocus = link;
      history.pushState({ tab: 'replay', replayGroup: lead.slug, replayReturn: true }, '', location.href);
      openGroup(members);
    });
    const deck = el('div', `rf-fan${members.length > 2 ? ' three' : ''}`);
    deck.setAttribute('aria-hidden', 'true');
    const previews = members.slice(0, 3).map((item, index) => {
      const frame = cover(item, { round: roundCardOf(item), preview: true });
      frame.dataset.preview = String(index);
      frame.style.setProperty('--i', index);
      deck.prepend(frame);
      return frame;
    });
    const badge = el('span', 'rf-uploader-count');
    badge.innerHTML = `${icon('round')}<span></span>`;
    badge.querySelector('span').textContent = count(recordings, 'recording');
    deck.append(badge);
    const info = el('div', 'rf-info');
    const name = el('div', 'rf-name', lead.title);
    const levels = [...new Set(members.map(item => titled(item.level)).filter(Boolean))];
    const where = el('div', 'rf-line', levels.join(' · '));
    where.title = where.textContent;
    const stats = el('div', 'rf-line');
    const age = el('span', '', ago(lead.createdAt));
    stats.append(el('strong', '', uploader), el('span', 'rf-dot'), age);
    // Use the fixed deck bounds, not the moving covers, to avoid hover flicker.
    let active = 0;
    previews[0].classList.add('active');
    function reveal(index) {
      if (active === index) return;
      previews[active].classList.remove('active');
      active = index;
      previews[active].classList.add('active');
      deck.classList.toggle('reverse', active === previews.length - 1);
      name.textContent = members[active].title;
      age.textContent = ago(members[active].createdAt);
    }
    deck.addEventListener('pointermove', event => {
      if (event.pointerType !== 'mouse') return;
      const { left, width } = deck.getBoundingClientRect();
      const index = Math.floor((event.clientX - left) / width * previews.length);
      if (previews[index]) reveal(index);
    });
    deck.addEventListener('pointerleave', () => reveal(0));
    if (clips) stats.append(el('span', 'rf-dot'), count(clips, 'Short'));
    info.append(name, where, stats);
    link.append(deck, info);
    node.append(link);
    return node;
  }

  function openGroup(members, { returning = false } = {}) {
    groupKey = members[0].slug;
    const name = decodePlayerName(members[0].uploaderName);
    const week = recordingWeeks(members).keys().next().value;
    const grid = el('div', 'rf-grid');
    const related = shortsByRecording(state.items, state.listShorts);
    let previous;
    for (const item of members) {
      const tile = card(item, related.get(item.slug));
      grid.append(tile);
      if (item.slug === groupFocus) previous = tile.querySelector('a.rf-name');
    }
    browseContent.replaceChildren(grid);
    showBrowse(`${name} · Week of ${WEEK_DATE.format(week)}`, returning ? -1 : 1);
    if (returning && previous) {
      browseContent.scrollTop = groupScroll;
      previous.focus({ preventScroll: true });
    } else browseBack.focus({ preventScroll: true });
  }

  /**
   * A card: a recording on its own, or a round of several (the API grouped
   * them, `roundCard`), carried by its lead. A round's card is a deck; its
   * cover plays the round merged, its title opens the lead's page, where the
   * round is listed, and its recordings are listed under it, each to watch
   * alone or to open.
   */
  function card(recording, related = []) {
    const round = roundCardOf(recording);
    const node = el('article', `rf-card${round ? ' rf-round-card' : ''}${cardHasServer(recording) ? ' rf-server' : ''}`);
    const info = el('div', 'rf-info');
    const name = inPlace(el('a', 'rf-name', recording.title), () => openDetail(recording.slug, { push: true, summary: recording }));
    name.href = pageHref(recording.slug);
    const where = el('div', 'rf-line');
    const showWhere = levelTitle => {
      const said = [levelTitle, titled(recording.gameMode)].filter(Boolean);
      where.replaceChildren(said.join(' · '));
      if (recording.serverName) where.append(said.length ? ' · ' : '', onServer(recording));
      where.title = where.textContent;
    };
    // The title from the catalogue can arrive after the newly appended page
    // restores its viewport. Reserve the same line from the start.
    showWhere(titled(recording.level || 'Unknown level'));
    artFor(recording.mod, recording.level).then(level => showWhere(level.title));
    const stats = el('div', 'rf-line');
    const views = round ? round.whole.viewCount : recording.viewCount;
    const comments = round ? round.whole.commentCount : recording.commentCount;
    if (round) {
      // Everyone who shared one, each narrowing the feed to theirs.
      round.whole.uploaders.forEach((uploader, i) => {
        if (i) stats.append(', ');
        stats.append(sharedBy({ uploaderName: uploader }, state.filter, { strong: true }));
      });
      stats.title = `Shared by ${round.whole.uploaders.join(', ')}`;
    } else if (recording.uploaderName) {
      stats.append(sharedBy(recording, state.filter, { strong: true }), playerLink(recording));
    }
    for (const part of [count(views, 'view'), comments ? count(comments, 'comment') : null,
      ago(round ? round.whole.createdAt : recording.createdAt)].filter(Boolean)) {
      stats.append(el('span', 'rf-dot'), document.createTextNode(part));
    }
    info.append(name, where, stats);
    const managed = managedOf(recording);
    if (managed.length) {
      node.classList.add('managed');
      info.append(manageMenu(recording, managed, node));
    }
    if (round) {
      if (round.whole.weak && state.viewer?.isAdmin) info.append(weakMark());
      info.append(takes(recording, round));
    }
    let top = cover(recording, { round });
    if (round) {
      const deck = el('div', `rf-deck${round.members.length > 2 ? ' more' : ''}`);
      deck.append(top);
      top = deck;
    }
    node.append(top, info);
    if (related.length) node.append(shorts.related(related, round ? 'Shorts from this round' : 'Shorts from this recording'));
    return node;
  }

  /** A card's management menu, organised by uploader on a round card. */
  function manageMenu(recording, managed, cardNode) {
    const wrap = el('div', 'rf-manage');
    const btn = el('button', 'rf-manage-btn');
    btn.type = 'button';
    btn.innerHTML = icon('more');
    btn.title = 'Manage recording';
    btn.setAttribute('aria-label', `Manage ${recording.title}`);
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    const menu = el('div', 'rf-manage-menu');
    menu.setAttribute('role', 'menu');
    const round = roundCardOf(recording);
    for (const member of managed) {
      if (round) menu.append(el('div', 'rf-manage-head', `${whose(member)} · ${clock(member.durationSeconds)}`));
      menu.append(menuItem('pencil', 'Rename', () => openRename(member)),
        menuItem('pencil', 'Change mod', () => openChangeMod(member)),
        menuItem('trash', 'Delete', () => openDelete(member), 'danger'));
    }
    btn.addEventListener('click', e => {
      e.preventDefault();
      const open = !wrap.classList.contains('open');
      closeMenus();
      if (!open) return;
      wrap.classList.add('open');
      cardNode.classList.add('menu-open');
      btn.setAttribute('aria-expanded', 'true');
      menu.querySelector('.rf-mi')?.focus();
    });
    menu.addEventListener('keydown', e => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const items = [...menu.querySelectorAll('.rf-mi')];
      const at = items.indexOf(document.activeElement);
      items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    });
    wrap.append(btn, menu);
    return wrap;
  }

  function menuItem(iconName, label, onClick, className = '') {
    const b = el('button', `rf-mi ${className}`.trim());
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.innerHTML = `${icon(iconName)}<span></span>`;
    b.querySelector('span').textContent = label;
    b.addEventListener('click', e => {
      e.preventDefault();
      closeMenus();
      onClick();
    });
    return b;
  }

  /** Shuts any card's menu; `focus` puts the keyboard back on its button. */
  function closeMenus({ focus = false } = {}) {
    for (const open of panel.querySelectorAll('.rf-manage.open')) {
      open.classList.remove('open');
      open.closest('.rf-card')?.classList.remove('menu-open');
      const btn = open.querySelector('.rf-manage-btn');
      btn?.setAttribute('aria-expanded', 'false');
      if (focus) btn?.focus();
    }
  }

  // A press anywhere else shuts a card's menu.
  document.addEventListener('pointerdown', e => {
    if (!e.target.closest?.('.rf-manage.open')) closeMenus();
    if (!e.target.closest?.('.rf-support')) closeSupport();
  }, true);

  /** Whose a recording is: who shared it, else who recorded it. */
  const whose = recording => `${recording.uploaderName || recording.recordedBy || 'This'}'s recording`;

  /** The most of a round's recordings its card lists; its page lists all. */
  const TAKES = 3;

  /** A round's recordings on its card: who shared each, who recorded it
   *  where that is someone else, its length, and Alone, which plays it on
   *  its own. The name opens its page. */
  function takes(recording, round) {
    const list = el('ol', 'rf-takes');
    list.setAttribute('aria-label', 'The recordings of this round');
    const fileUrl = p => state.api.fileUrl(p);
    for (const member of round.members.slice(0, TAKES)) {
      const item = el('li', 'rf-take');
      const own = { ...member, mod: recording.mod, level: recording.level };
      const name = inPlace(el('a', 'rf-take-name', member.uploaderName || member.recordedBy || member.title),
        () => openDetail(member.slug, { push: true }));
      name.href = pageHref(member.slug);
      name.title = `${member.title}: its page`;
      const by = member.recordedBy && member.recordedBy !== member.uploaderName ? `recorded by ${member.recordedBy}` : '';
      const meta = el('span', 'rf-take-meta', by);
      const memberTag = sourceTag(member.source, { small: true });
      if (memberTag) meta.prepend(memberTag, by ? ' ' : '');
      const watchAlone = inPlace(el('a', 'rf-take-watch'), () => watch(own));
      watchAlone.innerHTML = `${icon('play')}<span>Alone</span>`;
      watchAlone.href = watchHref(own, { root, fileUrl });
      watchAlone.title = `Watch ${member.uploaderName ? `${member.uploaderName}'s recording` : 'this recording'} on its own`;
      item.append(name, meta);
      if (isUnrealRecording(member)) item.append(unrealLink());
      item.append(el('span', 'rf-take-len', clock(member.durationSeconds)), watchAlone);
      playable(recording).then(can => { watchAlone.hidden = !can; });
      list.append(item);
    }
    if (round.members.length > TAKES) {
      const more = el('li', 'rf-take-more');
      const all = inPlace(el('a', '', `and ${round.members.length - TAKES} more`), () => openDetail(recording.slug, { push: true, summary: recording }));
      all.href = pageHref(recording.slug);
      more.append(all);
      list.append(more);
    }
    return list;
  }

  /** Which recorder wrote a recording (features/recording-source), as a
   *  badge: SERVER for the server's (the whole battlefield), PLAYER for a
   *  client's. Nothing while the API has not read it. */
  function sourceTag(source, { small = false } = {}) {
    if (source !== 'server' && source !== 'client') return null;
    const tag = el('span', `rf-src rf-src-${source}${small ? ' small' : ''}`);
    tag.innerHTML = `${icon(source === 'server' ? 'field' : 'user')}<span></span>`;
    tag.querySelector('span').textContent = source === 'server' ? 'Server' : 'Player';
    tag.title = source === 'server'
      ? 'Server recording: the whole battlefield, every player'
      : "Player recording: one player's view";
    return tag;
  }

  /** For an admin: the round holds together only through an admin's link its
   *  recordings do not bear out (features/replay-feed, "Rounds"). */
  function weakMark() {
    const mark = el('span', 'rf-weak', 'Weak link');
    mark.title = 'One round only by an admin\'s link: its recordings do not bear it out';
    const line = el('div', 'rf-line');
    line.append(mark);
    return line;
  }

  /** The uploader's player page on bfstats.io, beside their name (which
   *  narrows the feed to them): when the site has a player by the name
   *  (`uploaderPlayer`), in a new tab; else nothing. */
  function playerLink(recording) {
    if (!recording.uploaderPlayer) return '';
    const a = el('a', 'rf-player');
    a.innerHTML = icon('external');
    a.href = playerHref(recording.uploaderPlayer);
    a.target = '_blank';
    a.rel = 'noopener';
    a.title = `${recording.uploaderName} on bfstats.io`;
    a.setAttribute('aria-label', `${recording.uploaderName}'s player page on bfstats.io`);
    return a;
  }

  // --- watching ------------------------------------------------------------------

  /** Whether the viewer has `recording`'s level to play it on. */
  function playable(recording) {
    return artFor(recording.mod, recording.level).then(level => level.playable, () => true);
  }

  /** `recording` in the tree it plays in, or null when it cannot play here. */
  async function inItsTree(recording) {
    const level = await artFor(recording.mod, recording.level).catch(() => null);
    if (!level) return recording;
    return level.playable ? { ...recording, mod: level.mod || recording.mod } : null;
  }

  async function watch(recording, at = null) {
    const here = await inItsTree(recording);
    if (!here) return;
    location.assign(watchHref(here, { root, fileUrl: p => state.api.fileUrl(p), at }));
  }

  async function watchMerged(recording, round) {
    const here = await inItsTree(recording);
    if (!here) return;
    location.assign(watchRoundHref(here, round, { root, fileUrl: p => state.api.fileUrl(p) }));
  }

  // --- one recording's page ------------------------------------------------------

  async function openDetail(slug, { push = false, summary = null } = {}) {
    if (push) {
      if (browse.hidden && body.contains(document.activeElement)) feedFocus = document.activeElement;
      if (groupKey && !state.detail) {
        groupFocus = slug;
        groupScroll = browseContent.scrollTop;
      }
      history.pushState({ tab: 'replay', rec: slug, replayGroup: groupKey, replayReturn: true }, '', pageHref(slug));
    }
    const pending = state.detail = summary ? { ...summary, players: null, loading: true } : { slug, loading: true, title: '' };
    state.comments = [];
    state.commentPage = 0;
    state.commentPages = 1;
    state.commentTotal = summary?.commentCount ?? 0;
    renderDetail();
    showBrowse('Recording', 1);
    browseBack.focus({ preventScroll: true });
    await start();
    if (state.detail !== pending) return;
    const asked = readAs();
    try {
      const detail = await state.api.get(slug);
      // Another page (including a second visit to this slug) may be open now.
      if (state.detail !== pending) return;
      state.detail = detail;
      state.detailAs = asked;
    } catch (error) {
      if (state.detail !== pending) return;
      state.detail = { slug, error: error.status === 404 ? 'That recording is not shared any more.' : error.message };
      renderDetail();
      return;
    }
    renderDetail();
    loadComments(true);
    syncViewer();
  }

  function closeDetail({ push = false } = {}) {
    if (!state.detail) return;
    state.detail = null;
    commentsEl = null;
    if (push) {
      if (history.state?.replayReturn) { history.back(); return; }
      history.replaceState({ tab: 'replay' }, '', feedHref(state.filter));
    }
    hideBrowse();
    if (!state.choices) loadChoices();
    if (!state.items.length) loadList(true);
    else syncViewer();
  }

  function renderDetail() {
    const recording = state.detail;
    if (!recording) return;
    browseContent.replaceChildren();
    const page = el('article', 'rf-detail');
    if (recording.error) {
      const note = el('div', 'rf-note');
      note.append(el('p', 'rf-error', recording.error));
      page.append(note);
      browseContent.append(page);
      return;
    }
    const hero = el('div', 'rf-hero');
    const facts = el('div', 'rf-facts-col');
    const title = el('h2', 'rf-title');
    title.append(el('span', '', recording.title || ' '));
    facts.append(title);
    // A name on a recording's page leads to all of that server's or that
    // player's recordings, whatever the feed was narrowed to before.
    const all = { server: '', uploader: '' };
    if (!recording.loading || recording.uploaderName) {
      const by = el('div', 'rf-by');
      if (recording.uploaderName) by.append('Shared by ', sharedBy(recording, all), playerLink(recording));
      for (const part of [ago(recording.createdAt), count(recording.viewCount, 'view')].filter(Boolean)) {
        by.append(by.childNodes.length ? ` · ${part}` : part);
      }
      facts.append(by);
    }
    if (!recording.loading) {
      const dl = el('dl', 'rf-facts');
      const fact = (label, value) => {
        if (!value) return;
        const dd = el('dd');
        dd.append(value);
        dl.append(el('dt', '', label), dd);
      };
      const levelDd = { value: titled(recording.level) };
      fact('Level', levelDd.value);
      const levelNode = dl.lastChild;
      artFor(recording.mod, recording.level).then(level => { if (levelNode) levelNode.textContent = level.title; });
      fact('Game type', titled(recording.gameMode));
      fact('Server', recording.serverName && onServer(recording, all));
      fact('Recorded', [recordedAt(recording.recordedLocal), recording.recordedBy && `by ${recording.recordedBy}`].filter(Boolean).join(' '));
      fact('Length', clock(recording.durationSeconds));
      const recorder = sourceTag(recording.source);
      if (recorder) {
        const said = el('span');
        said.append(recorder, isUnrealRecording(recording)
          ? ' Recorded in Unreal Engine 5.' : ` ${SOURCE_NOTE[recording.source]}`);
        fact('Recorder', said);
      }
      if (recording.players?.length) {
        dl.append(el('dt', '', `Players (${recording.players.length})`));
        const dd = el('dd', 'rf-players', recording.players.join(', '));
        dl.append(dd);
      }
      const actions = el('div', 'rf-actions');
      const round = roundOf(recording);
      const watching = round
        ? [button('primary', 'Watch merged', () => watchMerged(recording, round), 'round'),
          button('', 'Watch this one', () => watch(recording), 'play')]
        : [button('primary', 'Watch', () => watch(recording), 'play')];
      actions.append(...watching);
      actions.append(button('', 'Copy link', e => copyLink(recording, e.currentTarget), 'link'));
      if (recording.canManage) {
        actions.append(button('', 'Rename', () => rename(recording, title), 'pencil'),
          button('', 'Change mod', () => openChangeMod(recording), 'pencil'),
          button('danger', 'Delete', () => openDelete(recording), 'trash'));
      }
      facts.append(actions, dl);
      artFor(recording.mod, recording.level).then(level => {
        if (level.playable) return;
        for (const b of watching) b.disabled = true;
        actions.after(el('p', 'rf-soon-note', SOON_NOTE(level.title)));
      });
    }
    if (recording.loading) {
      const status = el('p', 'rf-status', 'Loading recording');
      status.setAttribute('role', 'status');
      facts.append(status);
    }
    if (state.api && (!recording.loading || recording.recordingUrl)) hero.append(cover(recording, { big: true }));
    hero.append(facts);
    page.append(hero);
    if (!recording.loading && (roundOf(recording) || recording.canEditRound)) page.append(roundSection(recording));
    if (!recording.loading) page.append(commentsSection(recording));
    browseContent.append(page);
  }

  /**
   * The round a recording is one of (features/replay-feed, "Rounds"): each
   * recording of it, when it began in the round, whose it is and who recorded
   * it, and for an admin the tools that put it in a round detection missed or
   * take it out of one it should not be in.
   */
  function roundSection(recording) {
    const section = el('section', 'rf-round');
    section.setAttribute('aria-label', 'This round');
    const round = roundOf(recording);
    const head = el('div', 'rf-round-head');
    head.append(el('h2', '', 'This round'), el('span', '', round
      ? `${round.length} recordings. Watch merged plays them as one.`
      : 'Only this recording so far.'));
    // For an admin: held together only by an admin's link its files do not bear out.
    if (round && recording.roundWeak && recording.canEditRound) head.append(weakMark().firstChild);
    section.append(head);
    if (round) {
      const list = el('ol', 'rf-round-list');
      for (const member of round) {
        const self = member.slug === recording.slug;
        const item = el('li', `rf-round-item${self ? ' self' : ''}`);
        const at = el('span', 'rf-round-at', member.roundOffsetSeconds === null || member.roundOffsetSeconds === undefined
          ? '' : `+${clock(Math.round(member.roundOffsetSeconds))}`);
        at.title = 'When it began in the round';
        const facts = el('div');
        let name;
        if (self) {
          name = el('span', 'rf-name', `${member.title} (this one)`);
        } else {
          name = el('a', 'rf-name', member.title);
          name.href = `?tab=replay&rec=${encodeURIComponent(member.slug)}`;
          name.addEventListener('click', e => {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
            e.preventDefault();
            openDetail(member.slug, { push: true });
          });
        }
        const line = el('div', 'rf-line');
        line.append('Shared by ', sharedBy(member, { server: '', uploader: '' }), playerLink(member));
        const said = [
          member.recordedBy && member.recordedBy !== member.uploaderName ? `recorded by ${member.recordedBy}` : null,
          clock(member.durationSeconds),
          member.link === 'linked' ? 'put here by an admin' : null,
          // What the files say of an admin's link, for the admins.
          member.link === 'linked' && recording.canEditRound && member.matchedKeys !== null && member.matchedKeys !== undefined
            ? count(member.matchedKeys, 'shared event') : null,
        ].filter(Boolean);
        for (const part of said) line.append(el('span', 'rf-dot'), part);
        if (member.weakLink && recording.canEditRound) line.append(' ', weakMark().firstChild);
        const memberTag = sourceTag(member.source, { small: true });
        facts.append(name, line);
        if (isUnrealRecording(member)) line.prepend(unrealLink(), ' ');
        if (memberTag) line.prepend(memberTag, ' ');
        item.append(at, facts);
        list.append(item);
      }
      section.append(list);
    }
    if (recording.canEditRound) section.append(roundAdmin(recording, round));
    return section;
  }

  /** An admin's tools: put this recording in another's round, by that one's link
   *  or id; take it out of its own, for good (detection leaves it out). A link
   *  the two recordings' files do not bear out comes back with what they say
   *  (`evidence`), to link anyway or leave. */
  function roundAdmin(recording, round) {
    const tools = el('div', 'rf-round-admin');
    const form = el('form');
    const input = el('input', 'rf-input');
    input.placeholder = "Another recording's link or id";
    input.setAttribute('aria-label', 'The recording to put this one with');
    const link = button('', 'Put in its round', () => form.requestSubmit(), 'link');
    form.append(input, link);
    const asked = el('div');
    const put = async (other, confirm) => {
      link.disabled = true;
      try {
        state.detail = await state.api.linkRound(recording.slug, other, confirm);
        staleList();
        renderDetail();
        flash(confirm ? 'Put in the round, marked weak' : 'Put in the round');
      } catch (error) {
        link.disabled = false;
        if (error.status === 409 && error.body?.evidence) asked.replaceChildren(evidenceBox(error.body.evidence, other, put, asked));
        else flash(error.message, true);
      }
    };
    form.addEventListener('submit', e => {
      e.preventDefault();
      if (!input.value.trim()) { input.focus(); return; }
      asked.replaceChildren();
      put(input.value.trim(), false);
    });
    input.addEventListener('input', () => asked.replaceChildren());
    tools.append(form, asked);
    if (round) {
      const out = button('quiet danger', 'Take out of this round', async () => {
        out.disabled = true;
        try {
          state.detail = await state.api.separateRound(recording.slug);
          staleList();
          renderDetail();
          flash('Taken out of the round');
        } catch (error) {
          out.disabled = false;
          flash(error.message, true);
        }
      }, 'unlink');
      tools.append(out);
    }
    tools.append(el('span', 'rf-hint', 'Taken out, it is never put back with these by itself.'));
    return tools;
  }

  /** What two recordings' files say of their being one round, when it falls
   *  short of what detection needs: the admin's to overrule. */
  function evidenceBox(evidence, other, put, holder) {
    const box = el('div', 'rf-evidence');
    box.setAttribute('role', 'alert');
    // The numbers, where there are any to read: none in common says it all.
    const numbers = evidence.measured && evidence.sameLevel && evidence.matchedKeys > 0
      ? [count(evidence.matchedKeys, 'shared event'), `${evidence.matchedPlayerKeys} of them the players' own`,
        `${Math.round((evidence.playerShare ?? 0) * 100)}% of the players' events where both recorded`,
        `${clock(evidence.overlapSeconds)} recorded by both`].join(' · ')
      : '';
    const needs = `One round needs ${evidence.minMatches} shared events, ${evidence.minPlayerKeys} of them the players' own, `
      + `and ${Math.round(evidence.minPlayerShare * 100)}% of the players' events where both recorded.`;
    box.append(el('p', '', evidence.summary));
    if (numbers) box.append(el('small', '', numbers));
    box.append(el('small', '', needs));
    const actions = el('div', 'rf-dialog-actions');
    actions.append(
      button('danger', 'Link anyway', () => { holder.replaceChildren(); put(other, true); }, 'link'),
      button('quiet', 'Leave them apart', () => holder.replaceChildren()));
    box.append(actions);
    return box;
  }

  async function copyLink(recording, target) {
    const href = shortHref(recording.slug, { base: state.api.base })
      ?? watchHref(recording, { root, fileUrl: p => absolute(state.api.fileUrl(p)) });
    try {
      await navigator.clipboard.writeText(href);
      target.querySelector('span').textContent = 'Link copied';
    } catch {
      window.prompt('The link to this recording:', href);
    }
  }

  const absolute = path => new URL(path, location.origin).href;

  /** The page's title, as a box to write another in. */
  function rename(recording, title) {
    const form = el('form', 'rf-rename');
    const input = el('input', 'rf-input');
    input.value = recording.title;
    input.maxLength = 100;
    input.setAttribute('aria-label', 'Title');
    const save = button('primary', 'Save', () => form.requestSubmit());
    form.append(input, save, button('quiet', 'Cancel', () => renderDetail()));
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (input.value.trim() === recording.title) { renderDetail(); return; }
      save.disabled = true;
      try {
        renamed(await state.api.rename(recording.slug, input.value));
      } catch (error) {
        save.disabled = false;
        flash(error.message, true);
      }
    });
    input.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      renderDetail();
    });
    title.replaceChildren(form);
    input.focus();
    input.select();
  }

  // --- renaming and deleting from a card -------------------------------------------

  /** Whose a recording is and how long, under the question in its dialogs. */
  const which = recording => [recording.uploaderName && `Shared by ${recording.uploaderName}`,
    clock(recording.durationSeconds)].filter(Boolean).join(' · ');

  function openRename(recording) {
    const { box, inner } = dialogFrame('Rename recording');
    const form = el('form', 'rf-dialog-form');
    const field = el('label', 'rf-field');
    const input = el('input', 'rf-input');
    input.maxLength = 100;
    input.value = recording.title;
    field.append(el('span', '', 'Title'), input);
    const status = el('div', 'rf-status');
    status.setAttribute('aria-live', 'polite');
    const save = button('primary', 'Save', () => form.requestSubmit(), 'pencil');
    const actions = el('div', 'rf-dialog-actions');
    actions.append(status, button('quiet', 'Cancel', () => { if (!busy) closeDialog(); }), save);
    form.append(field, el('p', 'rf-which', which(recording)), actions);
    const changed = () => input.value.trim().length > 0 && input.value.trim() !== recording.title;
    input.addEventListener('input', () => { save.disabled = busy || !changed(); });
    save.disabled = true;
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (busy || !changed()) return;
      busy = true;
      save.disabled = true;
      status.classList.remove('error');
      status.textContent = 'Saving';
      try {
        const done = await state.api.rename(recording.slug, input.value);
        busy = false;
        closeDialog();
        renamed(done);
        flash('Renamed');
      } catch (error) {
        busy = false;
        save.disabled = !changed();
        status.classList.add('error');
        status.textContent = error.message;
      }
    });
    inner.append(form);
    showDialog(box);
    input.focus();
    input.select();
  }

  async function openChangeMod(recording) {
    const { box, inner } = dialogFrame('Change recording mod');
    const form = el('form', 'rf-dialog-form');
    const field = el('label', 'rf-field');
    const input = uploadModField(field, 'rf-edit-mods', 'rf-input');
    const status = el('div', 'rf-status');
    status.setAttribute('aria-live', 'polite');
    const save = button('primary', 'Save', () => form.requestSubmit(), 'pencil');
    const actions = el('div', 'rf-dialog-actions');
    actions.append(status, button('quiet', 'Cancel', () => { if (!busy) closeDialog(); }), save);
    form.append(field, el('p', 'rf-which', recording.title), actions);
    inner.append(form);
    save.disabled = true;
    input.disabled = true;
    showDialog(box);

    // A member of a grouped round carries no mod in the feed's summary.
    let original = recording.mod;
    if (original === undefined) {
      status.textContent = 'Loading recording';
      try {
        original = (await state.api.get(recording.slug)).mod;
      } catch (error) {
        status.classList.add('error');
        status.textContent = error.message;
        return;
      }
    }
    if (!box.isConnected) return;
    original = uploadModId(original);
    status.textContent = '';
    input.value = original;
    input.disabled = false;
    input.focus();
    input.select();
    const changed = () => {
      const mod = uploadModId(input.value);
      return mod !== '' && mod !== original;
    };
    input.addEventListener('input', () => {
      const invalid = Boolean(input.value.trim()) && !uploadModId(input.value);
      status.textContent = invalid ? 'Use the mod ID, such as infantry.' : '';
      status.classList.toggle('error', invalid);
      save.disabled = busy || !changed();
    });
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (busy || !changed()) return;
      busy = true;
      save.disabled = true;
      input.disabled = true;
      status.textContent = 'Saving';
      try {
        const mod = uploadModId(input.value);
        const updated = await state.api.setMod(recording.slug, mod);
        if (uploadModId(updated.mod) !== mod) throw new Error('The mod could not be saved. Try again.');
        busy = false;
        closeDialog();
        if (state.detail?.slug === updated.slug) {
          state.detail = updated;
          renderDetail();
        }
        // Refresh the cards and watch links that use the saved mod.
        if (state.detail) staleList();
        else {
          const openGroupKey = groupKey;
          await loadList(true);
          if (openGroupKey && openGroupKey === groupKey && !state.detail) route();
        }
        flash('Mod updated');
      } catch (error) {
        busy = false;
        save.disabled = false;
        input.disabled = false;
        status.classList.add('error');
        status.textContent = error.message;
      }
    });
  }

  function openDelete(recording) {
    const { box, inner } = dialogFrame('Delete recording');
    const status = el('div', 'rf-status');
    status.setAttribute('aria-live', 'polite');
    const keep = button('quiet', 'Keep it', () => { if (!busy) closeDialog(); });
    const go = button('destroy', 'Delete', async () => {
      if (busy) return;
      busy = true;
      go.disabled = true;
      status.classList.remove('error');
      status.textContent = 'Deleting';
      try {
        await state.api.remove(recording.slug);
        busy = false;
        closeDialog();
        deleted(recording.slug);
      } catch (error) {
        busy = false;
        go.disabled = false;
        status.classList.add('error');
        status.textContent = error.message;
      }
    }, 'trash');
    const actions = el('div', 'rf-dialog-actions');
    actions.append(status, keep, go);
    inner.append(el('p', 'rf-ask', `Delete "${recording.title}"?`), el('p', 'rf-which', which(recording)),
      el('p', 'rf-which', 'Its comments go with it. There is no undo.'), actions);
    showDialog(box);
    keep.focus();
  }

  /** A recording renamed: its card (a round's is its lead's title), its place
   *  in a round's list, and its page when that is up. */
  function renamed(recording) {
    const retitle = r => { if (r?.slug === recording.slug) r.title = recording.title; };
    for (const item of state.items) {
      retitle(item);
      item.round?.forEach(retitle);
    }
    if (state.detail?.slug === recording.slug) state.detail = recording;
    else state.detail?.round?.forEach(retitle);
    if (state.detail) renderDetail();
    else renderList();
  }

  /** A recording deleted: its card goes at once, and the cards are read again,
   *  since a round it was one of may have parted; its page gives way to them. */
  function deleted(slug) {
    flash('Deleted');
    loadChoices();
    state.items = state.items.filter(item => item.slug !== slug);
    state.listAs = null;
    renderList();
    if (state.detail) leaveBrowse();
    else if (!state.items.length) loadList(true);
    else {
      renderList();
      syncViewer();
    }
  }

  /** The cards as the page holds them no longer are: a share, a removal or an
   *  admin's link or take-out can join two cards into one round, or part one.
   *  The feed is asked again when it next shows. */
  function staleList() {
    listAbort?.abort();
    Object.assign(state, { items: [], total: 0, recordings: 0, page: 0, pages: 1 });
  }

  // --- comments ------------------------------------------------------------------

  let commentsEl = null;
  function commentsSection(recording) {
    const section = el('section', 'rf-comments');
    section.setAttribute('aria-label', 'Comments');
    commentsEl = section;
    renderComments();
    return section;
  }

  /** Counts the times the comments are read from the start: an earlier read
   *  that comes back after a later one has nothing to add. */
  let commentReads = 0;
  async function loadComments(reset = false) {
    const recording = state.detail;
    if (!recording?.slug || recording.error) return;
    if (reset) { state.comments = []; state.commentPage = 0; state.commentPages = 1; }
    const read = reset ? ++commentReads : commentReads;
    try {
      const page = await state.api.comments(recording.slug, {
        sort: state.commentSort, page: state.commentPage + 1, pageSize: COMMENT_PAGE,
      });
      if (state.detail?.slug !== recording.slug || read !== commentReads) return;
      state.comments = reset ? page.items : [...state.comments, ...page.items];
      state.commentTotal = page.totalCount;
      state.commentPage = page.page;
      state.commentPages = page.totalPages;
    } catch (error) {
      console.warn('recordings-feed: comments', error);
    }
    renderComments();
  }

  function renderComments() {
    const recording = state.detail;
    const section = commentsEl;
    if (!section || !recording || recording.loading) return;
    section.replaceChildren();
    const top = el('div', 'rf-comments-head');
    top.append(el('h2', '', state.commentTotal ? count(state.commentTotal, 'comment') : 'Comments'));
    const seg = el('div', 'rf-seg');
    for (const [id, label] of [['newest', 'Newest'], ['top', 'Top'], ['time', 'In round order']]) {
      const b = el('button', '', label);
      b.type = 'button';
      b.setAttribute('aria-pressed', String(state.commentSort === id));
      b.addEventListener('click', () => {
        if (state.commentSort === id) return;
        state.commentSort = id;
        loadComments(true);
      });
      seg.append(b);
    }
    top.append(seg);
    section.append(top, composer(recording));
    const list = el('ol', 'rf-list');
    for (const comment of state.comments) list.append(commentItem(recording, comment));
    section.append(list);
    if (!state.comments.length) section.append(el('div', 'rf-status', 'No comments yet.'));
    if (state.commentPage < state.commentPages) {
      const more = el('div', 'rf-more');
      more.append(button('', 'More comments', () => loadComments(false)));
      section.append(more);
    }
  }

  function commentItem(recording, comment) {
    const li = el('li', 'rf-comment');
    const avatar = el('span', 'rf-avatar', (comment.authorName || '?').trim().charAt(0));
    const who = el('div', 'rf-comment-who');
    who.append(el('b', '', comment.authorName), document.createTextNode(ago(comment.createdAt)));
    const text = el('p', 'rf-comment-text');
    for (const run of commentRuns(comment.content, recording.durationSeconds)) {
      if (run.at === undefined) {
        text.append(document.createTextNode(run.text));
        continue;
      }
      const link = el('a', 'rf-time', run.text);
      link.href = watchHref(recording, { root, fileUrl: p => state.api.fileUrl(p), at: run.at });
      link.title = `Watch from ${clock(run.at)}`;
      link.addEventListener('click', e => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        watch(recording, run.at);
      });
      text.append(link);
    }
    li.append(avatar, who);
    if (comment.canDelete) {
      li.append(button('quiet', 'Remove', async e => {
        e.currentTarget.disabled = true;
        try {
          await state.api.removeComment(recording.slug, comment.id);
          state.comments = state.comments.filter(c => c.id !== comment.id);
          state.commentTotal = Math.max(0, state.commentTotal - 1);
          renderComments();
        } catch (error) {
          flash(error.message, true);
        }
      }, 'trash'));
    }
    li.append(text);
    const api = state.api;
    const bar = reactionBar(comment, {
      react: api?.canWrite ? (kind, give) => api.react(recording.slug, comment.id, kind, give) : null,
      canReact: () => Boolean(api?.signedIn),
      signIn: () => {
        flash('Sign in to like and react to comments.');
        signIn();
      },
      failed: message => flash(message, true),
    });
    bar.classList.add('rf-comment-reactions');
    li.append(bar);
    return li;
  }

  /** Where a comment is written: the text, the name it goes up as, and POST;
   *  or what it takes to get there (sign in, link an in-game name). */
  function composer(recording) {
    const api = state.api;
    if (!api?.canWrite) return el('div');
    if (!api.signedIn) {
      const box = el('div', 'rf-signin');
      box.append(el('span', '', 'Sign in to comment.'),
        button('', api.mode === 'local' ? 'Sign in (dev)' : 'Sign in with Discord', () => signIn(), 'user'));
      return box;
    }
    const names = state.viewer?.names ?? [];
    if (!names.length) return linkNameForm();
    const form = el('form', 'rf-compose');
    const text = el('textarea', 'rf-text');
    text.maxLength = 1000;
    text.placeholder = 'Add a comment. A time like 0:21 links to that moment.';
    text.setAttribute('aria-label', 'Comment');
    const row = el('div', 'rf-compose-row');
    const as = postAs(names);
    const status = el('span', 'rf-hint', 'Posting as');
    const post = button('primary', 'Post', () => form.requestSubmit());
    row.append(status, as, post);
    form.append(text, row);
    text.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); }
    });
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (!text.value.trim()) return;
      post.disabled = true;
      try {
        const comment = await api.comment(recording.slug, text.value, as.value);
        rememberPostAs(as.value);
        text.value = '';
        state.commentTotal += 1;
        if (state.commentSort === 'newest') state.comments = [comment, ...state.comments];
        else await loadComments(true);
        renderComments();
      } catch (error) {
        flash(error.message, true);
      } finally {
        post.disabled = false;
      }
    });
    return form;
  }

  /** The account has no in-game name to comment as: link one, as the
   *  dashboard does, and carry on. */
  function linkNameForm() {
    const form = el('form', 'rf-signin');
    const input = el('input', 'rf-input');
    input.maxLength = 32;
    input.placeholder = 'Your in-game name';
    input.value = playerName() && playerName() !== 'Player' ? playerName() : '';
    input.style.maxWidth = '240px';
    const save = button('primary', 'Use this name', () => form.requestSubmit());
    form.append(el('span', '', 'Comments go up under your in-game name.'), input, save);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const name = input.value.trim();
      if (!name) return;
      save.disabled = true;
      try {
        state.viewer = await state.api.linkName(name);
        rememberPostAs(name);
        renderAccount();
        renderComments();
      } catch (error) {
        save.disabled = false;
        flash(error.message, true);
      }
    });
    return form;
  }

  const POST_AS_KEY = 'bf42-mesh-post-as';
  function rememberPostAs(name) {
    try { localStorage.setItem(POST_AS_KEY, name); } catch {}
  }

  /** Whom a recording is shared as: the player who recorded it, as the file
   *  names him, first; any name the account has linked after. A file that
   *  names nobody, from an account with nothing linked, asks for the name to
   *  link. `{ field, linking, value() }`. */
  function shareAs(recorder, names) {
    const options = [recorder, ...names].filter(Boolean)
      .filter((name, i, all) => all.findIndex(n => n.toLowerCase() === name.toLowerCase()) === i);
    if (!options.length) {
      const input = el('input', 'rf-input');
      input.maxLength = 32;
      input.placeholder = 'Your in-game name';
      input.value = playerName() && playerName() !== 'Player' ? playerName() : '';
      return { field: input, linking: true, value: () => input.value.trim() };
    }
    const select = el('select', 'rf-select');
    for (const name of options) select.append(new Option(name, name));
    select.disabled = options.length === 1;
    return { field: select, linking: false, value: () => select.value };
  }

  function postAs(names) {
    const select = el('select', 'rf-select');
    select.setAttribute('aria-label', 'Post as');
    let preferred = '';
    try { preferred = localStorage.getItem(POST_AS_KEY) || ''; } catch {}
    for (const name of names) {
      const option = el('option', '', name);
      option.value = name;
      select.append(option);
    }
    const wanted = [preferred, playerName()].map(n => n.toLowerCase());
    const match = names.find(n => wanted.includes(n.toLowerCase()));
    if (match) select.value = match;
    select.disabled = names.length === 1;
    return select;
  }

  // --- the dialogs ---------------------------------------------------------------

  /** A dialog doing its work (a share going up, a rename or a delete on its
   *  way): it stays up until that is done. */
  let busy = false;

  function showDialog(dialog) {
    closeMenus();
    shade.hidden = false;
    shade.replaceChildren(dialog);
  }

  function closeDialog() {
    shade.hidden = true;
    shade.replaceChildren();
  }

  shade.addEventListener('pointerdown', e => { if (e.target === shade && !busy) closeDialog(); });

  /** A dialog's plate: its heading strip with a close button, and its body. */
  function dialogFrame(heading) {
    const box = el('div', 'rf-dialog');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', heading);
    const top = el('div', 'rf-head');
    const close = button('', '', () => { if (!busy) closeDialog(); }, 'close');
    close.setAttribute('aria-label', 'Close');
    top.append(el('h1', '', heading), el('span', 'rf-spacer'), close);
    const inner = el('div', 'rf-dialog-body');
    box.append(top, inner);
    return { box, inner };
  }

  // --- sharing -------------------------------------------------------------------

  function openShare(files = null) {
    showDialog(shareDialog(files));
  }

  function shareDialog(initialFiles) {
    const api = state.api;
    const { box: dialog, inner } = dialogFrame('Share a recording');

    if (!api?.canWrite) {
      inner.append(el('p', 'rf-status', 'Sharing needs the site: this page reads the live feed read-only.'));
      return dialog;
    }
    if (!api.signedIn) {
      inner.append(el('p', '', 'Sign in with your Discord account to share a recording.'));
      const actions = el('div', 'rf-dialog-actions');
      actions.append(button('primary', api.mode === 'local' ? 'Sign in (dev)' : 'Sign in with Discord', async () => {
        await signIn();
        if (api.signedIn) openShare(initialFiles);
      }, 'user'));
      inner.append(actions);
      return dialog;
    }

    const input = el('input');
    input.type = 'file';
    input.accept = '.ndjson,.xml';
    input.multiple = true;
    input.hidden = true;
    const drop = el('div', 'rf-drop');
    drop.innerHTML = `${icon('upload')}<b>Choose a replay_*.ndjson</b><span class="rf-drop-hint">and its ev_*.xml server log, if you have it, or several recordings at once. Or drop them here.</span>`;
    const chooseBtn = button('', 'Choose a file', () => input.click());
    drop.append(chooseBtn);
    const chosen = el('div');
    const status = el('div', 'rf-status');
    status.setAttribute('aria-live', 'polite');
    inner.append(input, drop, chosen, status);
    if (state.storage) {
      const { usedBytes, targetBytes, quotaBytes } = state.storage;
      inner.append(el('div', 'rf-storage', targetBytes
        ? `${size(usedBytes)} shared. Nightly cleanup aims for ${size(targetBytes)}. Uploads stop at ${size(quotaBytes)}.`
        : `${size(usedBytes)} of ${size(quotaBytes)} shared so far.`));
    }

    let picked = null;   // { recording, log, described }
    const say = (text, error = false) => {
      status.textContent = text;
      status.classList.toggle('error', error);
    };

    async function take(files) {
      if (busy || !files.length) return;
      picked = null;
      chosen.replaceChildren();
      say('Reading the recording');
      try {
        const recordings = [];
        for (const file of files) if (!/\.xml$/i.test(file.name) && await isRecording(file)) recordings.push(file);
        if (recordings.length > 1) {
          await takeSeveral(recordings);
          return;
        }
        const { recording, log } = await sortRecordingFiles(files);
        const described = await describeRecording(await recording.text(), { onStage: say });
        picked = { recording, log, described };
        say('');
        // The zone steps aside for the recording it took: its name, and a way to another.
        drop.classList.add('compact');
        drop.querySelector('b').textContent = log ? `${recording.name} and ${log.name}` : recording.name;
        chooseBtn.querySelector('span').textContent = 'Choose another';
        renderChosen();
      } catch (error) {
        say(error.message || String(error), true);
      }
    }

    async function renderChosen() {
      const { recording, log, described } = picked;
      const { meta } = described;
      const missingMod = needsUploadMod(described.rec);
      chosen.replaceChildren();
      const row = el('div', 'rf-chosen');
      const preview = { mod: meta.mod, level: meta.level, durationSeconds: meta.durationSeconds, title: recording.name };
      const art = el('div', 'rf-cover');
      const artTitle = el('span', 'rf-cover-title');
      art.append(artTitle, el('span', 'rf-len', clock(meta.durationSeconds)));
      const facts = el('div');
      const levelLine = el('div', 'rf-name', meta.level ? titled(meta.level) : 'Level unknown');
      if (!missingMod) artFor(preview.mod, preview.level).then(level => {
        paintArt(art, level.arts);
        if (meta.level) artTitle.textContent = levelLine.textContent = level.title;
      });
      facts.append(levelLine,
        el('div', 'rf-line', [titled(meta.gameMode), meta.serverName].filter(Boolean).join(' · ') || recording.name),
        el('div', 'rf-line', [recordedAt(meta.start), meta.recordedBy && `by ${meta.recordedBy}`].filter(Boolean).join(' ')));
      row.append(art, facts);
      chosen.append(row);

      const fields = el('div', 'rf-dialog-body');
      fields.style.padding = '12px 0 0';
      // A recording that says no level, and whose flags match none: ask.
      let levelSelect = null;
      let modInput = null;
      if (!meta.level) {
        const field = el('label', 'rf-field');
        field.append(el('span', '', 'Level'));
        levelSelect = el('select', 'rf-select');
        const prompt = el('option', '', 'Choose the level it was recorded on');
        prompt.value = '';
        levelSelect.append(prompt);
        for (const { mod, levels } of await levelTrees(described.mod)) {
          const group = el('optgroup');
          group.label = mod.name;
          for (const entry of levels) {
            const option = el('option', '', titled(entry.loading?.title || entry.name));
            option.value = `${mod.id}/${entry.name}`;
            group.append(option);
          }
          levelSelect.append(group);
        }
        field.append(levelSelect);
        fields.append(field);
      } else if (missingMod) {
        const field = el('label', 'rf-field');
        modInput = uploadModField(field, 'rf-upload-mods', 'rf-input');
        fields.append(field);
      }
      const titleField = el('label', 'rf-field');
      const titleInput = el('input', 'rf-input');
      titleInput.maxLength = 100;
      titleInput.placeholder = 'What happens in it';
      const levelTitle = missingMod ? titled(meta.level)
        : meta.level ? (await artFor(meta.mod, meta.level)).title : '';
      titleInput.value = defaultTitle(levelTitle, meta.serverName);
      titleField.append(el('span', '', 'Title'), titleInput);
      fields.append(titleField);
      const names = state.viewer?.names ?? [];
      const asField = el('label', 'rf-field');
      const as = shareAs(meta.recordedBy, names);
      asField.append(el('span', '', as.linking ? 'Your in-game name' : 'Shared by'), as.field);
      fields.append(asField);
      let withLog = null;
      if (log) {
        withLog = el('input');
        withLog.type = 'checkbox';
        withLog.checked = true;
        const check = el('label', 'rf-check');
        check.append(withLog, document.createTextNode(`Include the server log (${log.name})`));
        fields.append(check);
      }
      const progress = el('div', 'rf-progress');
      const bar = el('i');
      progress.append(bar);
      progress.hidden = true;
      const actions = el('div', 'rf-dialog-actions');
      const go = button('primary', 'Share', () => share(), 'upload');
      actions.append(button('quiet', 'Cancel', () => { if (!busy) closeDialog(); }), go);
      fields.append(progress, actions);
      chosen.append(fields);
      titleInput.focus();

      async function share() {
        if (busy) return;
        let level = meta.level;
        let modId = meta.mod;
        if (levelSelect) {
          if (!levelSelect.value) { say('Choose the level it was recorded on.', true); levelSelect.focus(); return; }
          const at = levelSelect.value.indexOf('/');
          modId = levelSelect.value.slice(0, at);
          level = levelSelect.value.slice(at + 1).toLowerCase();
        } else if (modInput) {
          modId = uploadModId(modInput.value);
          if (!modId) { say('Choose the mod played or enter its ID.', true); modInput.focus(); return; }
        }
        const author = as.value();
        if (as.linking && !author) { say('Your in-game name first.', true); as.field.focus(); return; }
        busy = true;
        go.disabled = true;
        drop.hidden = true;
        progress.hidden = false;
        say('Compressing');
        try {
          if (as.linking) {
            state.viewer = await api.linkName(author);
            renderAccount();
          }
          const shared = await api.upload({
            recording,
            serverLog: withLog?.checked ? log : null,
            // The recording's own player goes up as the API reads him from the file;
            // only another name is sent.
            meta: { ...meta, level, mod: modId, title: titleInput.value, authorName: author === meta.recordedBy ? '' : author },
            onStage: stage => say(stage),
            onProgress: p => {
              bar.style.width = `${Math.round(p * 100)}%`;
              say(p >= 1 ? 'Checking the recording' : `Uploading ${Math.round(p * 100)}%`);
            },
          });
          if ((state.viewer?.names ?? []).includes(author)) rememberPostAs(author);
          busy = false;
          closeDialog();
          // It may have joined a round already in the feed: the cards are asked again.
          staleList();
          loadChoices();
          openDetail(shared.slug, { push: true, summary: shared });
          remindToUpdate(recording).catch(error => console.warn('feed: the BF42++ update note', error));
        } catch (error) {
          busy = false;
          go.disabled = false;
          drop.hidden = false;
          progress.hidden = true;
          if (error.status === 409 && error.body?.existingSlug) {
            say(error.message, true);
            const open = button('', 'Open it', () => { closeDialog(); openDetail(error.body.existingSlug, { push: true }); });
            status.append(document.createTextNode(' '), open);
            return;
          }
          say(error.message || String(error), true);
        }
      }
    }

    /**
     * Several recordings picked at once (the round a few players recorded, say):
     * each goes up as its own, shared by the player who recorded it, under the
     * title written for it (the level and the server until another is), and the
     * API groups those of one round. A server log is for one recording, so it
     * goes up only with a recording shared on its own.
     */
    async function takeSeveral(files) {
      const rows = [];
      for (const [i, file] of files.entries()) {
        say(`Reading ${i + 1} of ${files.length}`);
        try {
          rows.push({ file, described: await describeRecording(await file.text()) });
        } catch (error) {
          rows.push({ file, error: error.message || String(error) });
        }
      }
      say('');
      drop.classList.add('compact');
      drop.querySelector('b').textContent = `${files.length} recordings`;
      chooseBtn.querySelector('span').textContent = 'Choose others';
      const list = el('ol', 'rf-several');
      for (const row of rows) {
        const meta = row.described?.meta;
        const item = el('li');
        const facts = el('div');
        facts.append(el('div', 'rf-name', meta?.level ? titled(meta.level) : row.file.name),
          el('div', 'rf-line', meta
            ? [titled(meta.gameMode), meta.serverName, meta.recordedBy && `by ${meta.recordedBy}`].filter(Boolean).join(' · ')
            : row.file.name));
        row.status = el('div', 'rf-status');
        if (!row.error && !meta.level) row.error = 'Its level is not known: share it on its own to choose it.';
        if (!row.error && needsUploadMod(row.described.rec)) row.error = 'Its mod is not known. Share it on its own to choose it.';
        item.append(facts, el('span', 'rf-len-inline', meta ? clock(meta.durationSeconds) : ''));
        if (row.error) {
          row.status.textContent = row.error;
          row.status.classList.add('error');
        } else {
          const field = el('label', 'rf-field');
          row.title = el('input', 'rf-input');
          row.title.maxLength = 100;
          row.title.placeholder = 'What happens in it';
          field.append(el('span', '', 'Title'), row.title);
          item.append(field);
          artFor(meta.mod, meta.level).then(level => {
            if (!row.title.value) row.title.value = defaultTitle(level.title, meta.serverName);
          });
        }
        item.append(row.status);
        list.append(item);
      }
      const ready = rows.filter(row => !row.error);
      const progress = el('div', 'rf-progress');
      const bar = el('i');
      progress.append(bar);
      progress.hidden = true;
      const actions = el('div', 'rf-dialog-actions');
      const go = button('primary', `Share ${count(ready.length, 'recording')}`, () => shareAll(), 'upload');
      go.disabled = !ready.length;
      actions.append(button('quiet', 'Cancel', () => { if (!busy) closeDialog(); }), go);
      chosen.append(list, el('p', 'rf-status', 'Each goes up as its own recording, shared by the player who recorded it.'),
        progress, actions);

      async function shareAll() {
        if (busy || !ready.length) return;
        busy = true;
        go.disabled = true;
        drop.hidden = true;
        progress.hidden = false;
        for (const row of ready) row.title.disabled = true;
        const shared = [];
        const sharedFiles = [];
        for (const [i, row] of ready.entries()) {
          row.status.classList.remove('error');
          try {
            const { meta } = row.described;
            const recording = await api.upload({
              recording: row.file,
              meta: { ...meta, title: row.title.value, authorName: '' },
              onStage: stage => { row.status.textContent = stage; },
              onProgress: p => {
                bar.style.width = `${Math.round(((i + p) / ready.length) * 100)}%`;
                row.status.textContent = p >= 1 ? 'Checking the recording' : `Uploading ${Math.round(p * 100)}%`;
              },
            });
            row.status.textContent = 'Shared';
            shared.push(recording);
            sharedFiles.push(row.file);
          } catch (error) {
            row.status.textContent = error.status === 409 ? `${error.message} Left as it is.` : error.message || String(error);
            row.status.classList.add('error');
          }
        }
        busy = false;
        bar.style.width = '100%';
        remindToUpdate(sharedFiles).catch(error => console.warn('feed: the BF42++ update note', error));
        if (!shared.length) {
          drop.hidden = false;
          say('Nothing was shared.', true);
          return;
        }
        // Recordings of one round are one card: the feed is asked again.
        loadList(true);
        loadChoices();
        if (shared.length < ready.length) {
          say(`Shared ${shared.length} of ${ready.length}.`, true);
          const open = button('', 'Open the last', () => { closeDialog(); openDetail(shared.at(-1).slug, { push: true }); });
          status.append(document.createTextNode(' '), open);
          return;
        }
        closeDialog();
        // The last one's page: the round the others are found in says so there.
        openDetail(shared.at(-1).slug, { push: true, summary: shared.at(-1) });
      }
    }

    input.addEventListener('change', () => {
      const files = [...input.files];
      input.value = '';
      take(files);
    });
    // The zone's own drop: prevented first, so Open recording's page-wide one
    // (replay-open.js) leaves it alone.
    const carries = e => [...(e.dataTransfer?.types ?? [])].includes('Files');
    dialog.addEventListener('dragover', e => {
      if (!carries(e)) return;
      e.preventDefault();
      drop.classList.add('over');
    });
    dialog.addEventListener('dragleave', e => { if (e.target === drop) drop.classList.remove('over'); });
    dialog.addEventListener('drop', e => {
      if (!carries(e)) return;
      e.preventDefault();
      drop.classList.remove('over');
      take([...(e.dataTransfer?.files ?? [])]);
    });
    if (initialFiles?.length) take(initialFiles);
    return dialog;
  }

  // --- the page's own status line --------------------------------------------------

  let flashTimer = 0;
  function flash(text, error = false) {
    let note = panel.querySelector(':scope > .rf-flash');
    if (!note) {
      note = el('div', 'rf-status rf-flash');
      note.style.cssText = 'position:absolute;left:50%;bottom:12px;transform:translateX(-50%);z-index:6;padding:8px 14px;'
        + 'border-radius:6px;background:rgba(14,14,12,.95);border:1px solid var(--rf-edge);max-width:90%;text-align:center';
      panel.append(note);
    }
    note.textContent = text;
    note.classList.toggle('error', error);
    note.hidden = false;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { note.hidden = true; }, 5000);
  }

  // --- routing -------------------------------------------------------------------

  /** Shows what `?tab=replay[&rec=<slug>]` names, or the feed narrowed to
   *  `&server=` and `&uploader=`. A recording's page keeps the filter it was
   *  opened from, for its way back to the feed. */
  function route(params = new URLSearchParams(location.search)) {
    shorts.load();
    shorts.route(params);
    const slug = params.get('rec');
    if (slug) {
      groupKey = history.state?.replayGroup ?? null;
      if (groupKey) groupFocus = slug;
      if (state.detail?.slug !== slug) {
        const summary = state.items.find(item => item.slug === slug);
        openDetail(slug, { summary });
      }
      return;
    }
    const filter = feedFilterOf(params);
    const changed = !sameFilter(filter, state.filter);
    state.filter = filter;
    if (changed || !state.choices) loadChoices();
    if (changed) {
      state.items = [];
      body.scrollTop = 0;
    }
    const requestedGroup = !changed && history.state?.replayGroup;
    if (requestedGroup) {
      const members = uploaderStacks(state.items, state.layout === 'grouped' && !state.filter.uploader).folded.get(requestedGroup);
      if (members) {
        const returning = Boolean(state.detail) || groupFocus !== null;
        state.detail = null;
        commentsEl = null;
        openGroup(members, { returning });
        return;
      }
    }
    if (state.detail) closeDetail();
    else {
      hideBrowse();
      if (changed || (!state.items.length && !state.loading)) loadList(true);
    }
  }

  window.addEventListener('popstate', e => {
    if (rootEl.hidden) return;
    route(new URLSearchParams(location.search));
    if (e.state?.tab && e.state.tab !== 'replay') return;
  });

  window.addEventListener('keydown', e => {
    if (rootEl.hidden || e.defaultPrevented || shorts.isOpen) return;
    if (e.key !== 'Escape') return;
    if (panel.querySelector('.rf-manage.open')) { closeMenus({ focus: true }); e.preventDefault(); return; }
    if (support.classList.contains('open')) { closeSupport({ focus: true }); e.preventDefault(); return; }
    if (!shade.hidden) { if (!busy) closeDialog(); e.preventDefault(); return; }
    if (!browse.hidden && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName ?? '')) {
      leaveBrowse();
      e.preventDefault();
    }
  });

  return {
    element: rootEl,
    /** Puts the feed in `box` (CSS pixels, the viewport's). */
    place(box) {
      Object.assign(rootEl.style, {
        left: `${Math.round(box.left)}px`, top: `${Math.round(box.top)}px`,
        width: `${Math.round(box.width)}px`, height: `${Math.round(box.height)}px`,
      });
    },
    show(params) {
      rootEl.hidden = false;
      route(params);
      watchMore();
    },
    hide() {
      rootEl.hidden = true;
      moreObserver?.disconnect();
      if (shorts.isOpen) shorts.close({ quiet: true });
      if (!busy) closeDialog();
    },
    openShare,
    route,
    shorts,
    get state() { return state; },
  };
}
