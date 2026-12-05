// A replay watched on a phone: the page's lean profile
// (features/replay-performance, "Phones").
//
// The owner's 2026-11-13 report: on a phone the live replay had become
// unwatchable, and on a phone all a replay has to do is scrub and play the
// round. The page drew it as a desktop draws it: a canvas at twice the
// screen's CSS pixels with 4x MSAA (780x1688 on a 390x844 phone, 1.3 M pixels
// four samples each), every static at the game's HIGH LOD and the level's
// whole view distance, sixty times a second, which a phone's GPU and its
// thermal budget cannot hold. On a phone, unless the visitor has chosen
// otherwise:
//
//   pixel ratio   at most 1.5 (DISPLAY MODE, once chosen, wins)
//   anti-alias    off (OPTIONS > VIDEO's choice, or `?aa`, wins)
//   video         the game's LOW LOD and effects, no reflections, 75 % view
//                 distance; lightmaps stay (the level is unreadable lit
//                 flat) and textures drop one mip, not three. A stored
//                 OPTIONS > VIDEO wins.
//   frame rate    30 a second: steady pacing, and a phone that is not
//                 throttling itself a minute in. `?fps=60` lifts it.
//
// `?phone=1` puts a desktop on the profile (the bench's), `?phone=0` takes a
// phone off it. Play is unchanged: a phone in a match keeps its own settings.
//
// One thing holds for a phone in play too, because it is the phone's memory
// and not a look: every colour texture loads a mip down, and its decoded
// bitmap is let go once the GPU has it (`phoneMipDrop`, `texture-budget.js`).
// iOS reloads a page over its memory limit in a loop, and a heavy level's
// textures alone went over it (Strasbourg Day Two on an iPhone 17,
// 2026-12-05). A tablet is held to a limit too: it keeps its textures' size,
// and lets go of their decoded bitmaps the same way (`touchDevice`).

import { normalizeVideo } from './video-settings.js';

/** The canvas's pixel ratio at most, with no DISPLAY MODE chosen. */
export const PHONE_RATIO_CAP = 1.5;

/** Frames a second the replay draws on a phone. */
export const PHONE_FPS = 30;

/** OPTIONS > VIDEO on a phone with nothing stored: VideoLow.con's LOD,
 *  effects and reflections, with the lightmaps kept and one mip dropped. */
export const PHONE_VIDEO = Object.freeze({
  graphicsQuality: 1,
  effectsQuality: 1,
  environmentMapping: false,
  lightmaps: true,
  shadows: false,
  textureQuality: 3,
  viewDistance: 75,
});

/** A phone: a coarse pointer on a screen whose short side is under 600 CSS
 *  pixels (replay-ui.js's own test for a phone; a tablet is not one). */
export function isPhone({
  coarse = globalThis.matchMedia?.('(pointer: coarse)').matches ?? false,
  screenW = globalThis.screen?.width ?? 0,
  screenH = globalThis.screen?.height ?? 0,
} = {}) {
  const short = Math.min(screenW, screenH);
  return !!coarse && short > 0 && short < 600;
}

/** A tablet: a coarse pointer on a screen whose short side is 600 CSS pixels
 *  or more, or Safari on an iPad, which calls itself a Mac (and may have a
 *  trackpad, a fine pointer) but counts its touch points. */
export function isTablet({
  coarse = globalThis.matchMedia?.('(pointer: coarse)').matches ?? false,
  screenW = globalThis.screen?.width ?? 0,
  screenH = globalThis.screen?.height ?? 0,
  touchPoints = globalThis.navigator?.maxTouchPoints ?? 0,
  userAgent = globalThis.navigator?.userAgent ?? '',
} = {}) {
  const short = Math.min(screenW, screenH);
  const iPad = touchPoints > 1 && /Macintosh/.test(userAgent);
  return (!!coarse || iPad) && short >= 600;
}

/** Whether the replay's viewer is on a phone, for its interface (a video
 *  to watch, features/round-replay-ux "A phone watches a video"): the same
 *  test, with `?phone=0/1` winning, whether or not the page was opened with
 *  `?replay` (Open a recording reaches a replay without it). */
export function phoneViewer(params, env) {
  const forced = params?.get?.('phone');
  if (forced === '0') return false;
  if (forced === '1') return true;
  return isPhone(env);
}

/** The top mips a phone loads every colour texture without
 *  (`texture-budget.js`): one, the mip the replay profile's TEXTURE QUALITY
 *  already kept the sampler off, and three quarters of the bytes. */
export const PHONE_MIP_DROP = 1;

/** How many top mips this page's colour textures load without: on a phone
 *  (`phoneViewer`, `?phone=0/1` winning), replay or play, `PHONE_MIP_DROP`;
 *  else none. */
export function phoneMipDrop(params, env) {
  return phoneViewer(params, env) ? PHONE_MIP_DROP : 0;
}

/** The device this page is held to a memory limit on, as its words name
 *  it: 'phone' (`phoneViewer`, `?phone=0/1` winning), 'tablet', or null for
 *  a desktop. A phone or a tablet lets go of its textures' decoded bitmaps
 *  (`texture-budget.js`) and is told when its browser closed the page
 *  (`reload-loop-guard.js`). */
export function touchDevice(params, env) {
  if (phoneViewer(params, env)) return 'phone';
  return isTablet(env) ? 'tablet' : null;
}

/** Whether this page is a replay on the phone profile. */
export function phoneReplay(params, env) {
  if (!params?.has?.('replay')) return false;
  const forced = params.get('phone');
  if (forced === '0') return false;
  if (forced === '1') return true;
  return isPhone(env);
}

/** The video settings a phone replay starts from: what is stored, else
 *  `PHONE_VIDEO`. */
export function phoneVideo(hasStored, stored) {
  return hasStored ? stored : normalizeVideo({ ...PHONE_VIDEO });
}

/**
 * The frame gate: `gate(now)` is true when a frame should be drawn at `now`
 * (rAF's timestamp, ms). With `fps` 0 every frame is. A frame is let through
 * once 1000/fps ms have passed, less a quarter of a 60 Hz frame so a display
 * at 60 lands on every second one and not every third.
 */
export function frameGate(fps) {
  if (!(fps > 0)) return () => true;
  const interval = 1000 / fps - 4;
  let last = -Infinity;
  return now => {
    if (now - last < interval) return false;
    last = now;
    return true;
  };
}

/** The phone's frame rate from the query: `?fps=<n>`, else `PHONE_FPS`. */
export function phoneFps(params) {
  const n = Number(params?.get?.('fps'));
  return n > 0 ? n : PHONE_FPS;
}

/** The audio context a phone replay asks for: the browser's `playback`
 *  latency, its largest output buffer. At the default (`interactive`, a few
 *  milliseconds) Firefox on Android let the buffer run dry whenever the
 *  phone's cores were busy drawing the round, and the sound cut in and out
 *  (features/replay-performance, "Sound on a phone"). A replay answers no
 *  key press, so a tenth of a second more between a shot and its report
 *  costs nothing. A recording taps the graph, not the speakers, so a Short's
 *  sound keeps its place against its picture. */
export const PHONE_AUDIO_LATENCY = 'playback';

/** The `latencyHint` this page's audio context is made with, or null for
 *  the browser's default: `?latency=interactive|balanced|playback|<seconds>`,
 *  else `PHONE_AUDIO_LATENCY` on the phone profile. */
export function audioLatencyHint(params, phone) {
  const asked = params?.get?.('latency');
  if (asked === 'interactive' || asked === 'balanced' || asked === 'playback') return asked;
  const secs = Number(asked);
  if (asked && secs > 0) return secs;
  return phone ? PHONE_AUDIO_LATENCY : null;
}
