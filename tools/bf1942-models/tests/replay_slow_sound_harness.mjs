// The replay's sound slows with its picture (`viewer/replay-slow-sound.js`):
// the rate-to-pitch rule, and the wiring that gives every buffer source of a
// context its `detune`. One node run, one JSON report; `test_replay_slow_sound.py`
// reads it. The rule is the Unreal port's (`Bf42ReplaySlowSound.h`, `Bf42.Replay.SlowSound`).

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installModuleHooks, viewerDir } from '../sim/env.mjs';

const viewer = viewerDir();
installModuleHooks(viewer);
const S = await import(pathToFileURL(path.join(viewer, 'replay-slow-sound.js')).href);

/** A stand-in for an audio context: constant sources that record their edges,
 *  buffer sources that carry a `detune` and the 'ended' listeners they were given. */
function fakeContext({ offline = false, withConstant = true } = {}) {
  let n = 0;
  const ctx = { currentTime: 1.5, constants: [] };
  if (offline) ctx.startRendering = () => {};
  if (withConstant) {
    ctx.createConstantSource = () => {
      const node = {
        started: false,
        edges: new Set(),
        offset: {
          value: 0,
          target: null,
          cancelled: 0,
          cancelScheduledValues() { this.cancelled++; },
          setTargetAtTime(v, t, tc) { this.target = { v, t, tc }; },
        },
        start() { this.started = true; },
        connect(p) { this.edges.add(p); },
        disconnect(p) { if (!this.edges.delete(p)) throw new Error('not connected'); },
      };
      ctx.constants.push(node);
      return node;
    };
  }
  ctx.createBufferSource = () => {
    const listeners = {};
    return {
      detune: { id: ++n },
      addEventListener(type, fn) { listeners[type] = fn; },
      fire(type) { listeners[type]?.(); },
    };
  };
  return ctx;
}

const out = {};

// The rule, as the Unreal test has it.
const rates = [0.5, 0.25, 0.35, 0.57, 1, 0.995, 0.98, 0.9799, 2, 4, 0, -1, 0.02, 0.05, 0.1, 0.11, Infinity];
out.pitch = Object.fromEntries(rates.map(r => [String(r), S.pitchFor(r)]));
out.pitchNaN = S.pitchFor(NaN);
out.pitchUndefined = S.pitchFor(undefined);
out.pitchStill = [S.pitchFor(0.5, true), S.pitchFor(0.25, true)];
out.constants = { slowest: S.SLOWEST_PITCH, snap: S.SNAP };
out.cents = { half: S.centsOf(0.5), one: S.centsOf(1), quarter: S.centsOf(0.25), bad: S.centsOf(0) };

// A context with no constant source is left alone.
{
  const bare = fakeContext({ withConstant: false });
  const make = bare.createBufferSource;
  out.noConstant = { installed: S.installSlowSound(bare), untouched: bare.createBufferSource === make };
  out.noContext = S.installSlowSound(null);
}

// A real-time context: every source made after the install is on the constant
// source's edges, the pitch glides to a new rate, a played-out voice lets go.
{
  const ctx = fakeContext();
  out.install = { first: S.installSlowSound(ctx), again: S.installSlowSound(ctx), constants: ctx.constants.length };
  const node = ctx.constants[0];
  out.install.started = node.started;
  out.install.offsetAtOne = node.offset.value;
  const a = ctx.createBufferSource();
  const b = ctx.createBufferSource();
  out.edges = { afterTwo: node.edges.size, aOnIt: node.edges.has(a.detune), bOnIt: node.edges.has(b.detune) };
  out.half = S.setReplayRate(0.5);
  out.realtime = { target: node.offset.target, cancelled: node.offset.cancelled, valueUntouched: node.offset.value };
  out.quarterVoice = S.currentPitch();
  S.setReplayRate(2);
  out.fast = { pitch: S.currentPitch(), target: node.offset.target.v };
  a.fire('ended');
  out.edges.afterEnded = node.edges.size;
  out.edges.aGone = !node.edges.has(a.detune);
  // The song keeps its own rate.
  S.exemptFromSlowSound(b);
  out.edges.afterExempt = node.edges.size;
  // Exempting a source twice, or one that was never on the edges, is not an error.
  S.exemptFromSlowSound(b);
  S.exemptFromSlowSound({});
  S.exemptFromSlowSound(null);
  out.edges.exemptTwiceOk = true;
}

// An offline context (the Shorts runner's) takes the pitch exactly, with no glide.
{
  S.setReplayRate(1);
  const ctx = fakeContext({ offline: true });
  S.installSlowSound(ctx);
  const node = ctx.constants[0];
  out.offline = { atOne: node.offset.value };
  S.setReplayRate(0.57);
  out.offline.at057 = node.offset.value;
  out.offline.expected057 = 1200 * Math.log2(0.57);
  out.offline.glided = node.offset.target !== null;
  S.setReplayRate(0.5);
  out.offline.octave = node.offset.value;
  S.setReplayRate(0);
  out.offline.held = node.offset.value;
  S.setReplayRate(0.5);
  S.setReplayRate(0.5, true);
  out.offline.paused = node.offset.value;
  S.setReplayRate(0.5);
  S.setReplayRate(0.995);
  out.offline.snapped = node.offset.value;
  S.setReplayRate(0.02);
  out.offline.floor = node.offset.value;
  out.offline.floorExpected = 1200 * Math.log2(S.SLOWEST_PITCH);
}

// A context made while the replay is slow starts at that pitch.
{
  S.setReplayRate(0.25);
  const ctx = fakeContext({ offline: true });
  S.installSlowSound(ctx);
  out.late = { offset: ctx.constants[0].offset.value, expected: -2400 };
}

// A page that opts out (the action roll stretches its own render) plays at 1.
{
  globalThis.__bf42SlowSoundOff = true;
  out.optOut = { pitch: S.setReplayRate(0.5), current: S.currentPitch() };
  delete globalThis.__bf42SlowSoundOff;
  out.optOut.back = S.setReplayRate(0.5);
}

console.log(JSON.stringify(out));
