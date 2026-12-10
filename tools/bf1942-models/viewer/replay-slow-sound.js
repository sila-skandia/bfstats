// The replay's sound slows with its picture, as tape does (the owner, 10
// December 2026: "the sound does not slow mo with the vision").
//
// Below 1x -- the replay bar's 0.25x and 0.5x, the theatre's slow motion, a
// Short's slow motion as its script sets the rate -- every voice plays slower
// and lower by the same factor: at 0.5x half speed, an octave down. At 1x and
// above the sound keeps its pitch (a fast-forward is not sped up), and so it
// does paused, scrubbing or held still (a rate of 0). A rate within `SNAP` of
// 1 is 1, so a frame clock that lands a hair under 1x does not wobble the
// pitch. The same rule as the Unreal port's `Bf42ReplaySlowSound.h`.
//
// How: one constant source per audio context feeds every buffer source's
// `detune` (cents), which Web Audio multiplies into the source's own
// `playbackRate`. Whatever a voice does with its rate (an engine's Doppler and
// revs, a gun's pitch jitter) is left alone and scaled by the global factor.
// A context's `createBufferSource` is wrapped once (`installSlowSound`); the
// page's replay sets the rate every frame (`setReplayRate`). The Shorts runner's
// offline context renders the same way, so a Short's slow motion is slowed in
// the render itself and nothing stretches it afterwards.
//
// The clip's song is not a voice of the round (`exemptFromSlowSound`): it keeps
// its own rate (replay-music.js), and tape would not slow the score.
//
// Pure but for the audio context handed in, so the rate rule and the wiring run
// under node (`tests/replay_slow_sound_harness.mjs`).

/** The lowest pitch the slowing goes to. */
export const SLOWEST_PITCH = 0.1;
/** A play rate this close under 1 plays at 1. */
export const SNAP = 0.02;
/** Seconds a real-time context takes to glide to a new pitch: a step from 1x
 *  to the bar's 0.5x is not a click, a Short's frame-by-frame rate lands as
 *  it is set (an offline context takes it exactly). */
const GLIDE = 0.03;

/**
 * The pitch (and speed) every voice plays at for a play rate: the rate itself
 * below 1x, down to `SLOWEST_PITCH`; 1 at 1x or faster, paused or scrubbing
 * (`still`), held (a rate of 0), or at no rate at all.
 */
export function pitchFor(rate, still = false) {
  if (still || !(rate > 0) || rate >= 1 - SNAP) return 1;
  return Math.max(rate, SLOWEST_PITCH);
}

/** A pitch as the cents a source's `detune` takes. */
export function centsOf(pitch) {
  return 1200 * Math.log2(pitch > 0 ? pitch : 1);
}

/** Each audio context's constant source, by context. */
const installed = new Map();
let current = 1;

function isOffline(ctx) {
  return typeof ctx.startRendering === 'function';
}

function apply(record, pitch) {
  const { ctx, node } = record;
  const cents = centsOf(pitch);
  try {
    if (isOffline(ctx) || typeof node.offset.setTargetAtTime !== 'function') {
      node.offset.value = cents;
    } else {
      node.offset.cancelScheduledValues?.(ctx.currentTime);
      node.offset.setTargetAtTime(cents, ctx.currentTime, GLIDE);
    }
  } catch {
    // A context that is closed has no pitch to set.
  }
}

/**
 * Every buffer source `ctx` makes from now on follows the replay's rate.
 * Once per context; answers whether it is installed (a browser with no
 * `ConstantSourceNode`, or sources with no `detune`, plays at 1x as before).
 */
export function installSlowSound(ctx) {
  if (!ctx) return false;
  if (installed.has(ctx)) return true;
  if (typeof ctx.createConstantSource !== 'function' || typeof ctx.createBufferSource !== 'function') return false;
  let node;
  try {
    node = ctx.createConstantSource();
    node.offset.value = centsOf(current);
    node.start();
  } catch {
    return false;
  }
  const record = { ctx, node };
  installed.set(ctx, record);
  const make = ctx.createBufferSource.bind(ctx);
  ctx.createBufferSource = function createBufferSource(...args) {
    const source = make(...args);
    try {
      if (source.detune) {
        node.connect(source.detune);
        // A voice that has played out lets the edge go, so a long replay's
        // thousands of one-shots do not pile up on the one source.
        source.addEventListener?.('ended', () => {
          try { node.disconnect(source.detune); } catch { /* already apart */ }
        });
      }
    } catch {
      // A source with no detune plays at its own rate.
    }
    return source;
  };
  return true;
}

/**
 * The replay's play rate this frame (`ReplayPlayer.feedRate`: 0 when paused
 * or scrubbing). Answers the pitch every voice now plays at.
 */
export function setReplayRate(rate, still = false) {
  // A page whose runner stretches its own render like tape (action-roll.mjs)
  // sets `__bf42SlowSoundOff`: slowed here as well it would be slowed twice.
  const pitch = globalThis.__bf42SlowSoundOff ? 1 : pitchFor(rate, still);
  if (pitch === current) return pitch;
  current = pitch;
  for (const record of installed.values()) apply(record, pitch);
  return pitch;
}

/** The pitch the voices play at now. */
export function currentPitch() {
  return current;
}

/** A source that keeps its own rate whatever the replay's (the clip's song). */
export function exemptFromSlowSound(source) {
  if (!source?.detune) return;
  for (const { node } of installed.values()) {
    try { node.disconnect(source.detune); } catch { /* not this context's */ }
  }
}
