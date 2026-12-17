// How a recorded pose is read between two samples, under node. Prints one JSON
// blob for `test_sample_tick.py`.
//
// The samples are the recorder's ticks, and a tick is never on time. The
// first block is the SBD of recording 7arrwz3xjp from 800.0 s (the Short
// njd65bxbry): the times the Unreal game's recorder wrote, 0.10-0.14 s apart,
// with the plane flown at a steady 62 m/s along x so the only unevenness on
// screen is the reader's own.

import * as recording from '../viewer/replay-recording.js';
import { blendAt } from '../viewer/replay-aim.js';
import { poseAt } from '../viewer/replay-merge-read.js';
import { rawSegments, THRESHOLDS } from '../viewer/gait-select.js';

const SPEED = 62;
const TIMES = [800.0, 800.115, 800.255, 800.385, 800.491, 800.627, 800.728, 800.83, 800.958, 801.093, 801.226,
  801.362, 801.483, 801.619, 801.727, 801.829, 801.934, 802.056, 802.194, 802.3];
const r3 = v => Math.round(v * 1000) / 1000;

function trackOf(rows) {
  const track = new recording.SampleTrack();
  for (const [t, x] of rows) track.add(t, x, 0, 0, 0, 0, 0, 1);
  return track;
}

const results = {};

// A plane sampled on the recorder's late ticks, read at 30 frames a second.
{
  const life = { keys: trackOf(TIMES.map(t => [t, (t - TIMES[0]) * SPEED])), pose: null };
  const steps = [];
  let last = null;
  for (let f = 0; TIMES[0] + f / 30 <= TIMES.at(-1); f++) {
    const x = recording.positionAt(life, TIMES[0] + f / 30)[0];
    if (last !== null) steps.push(x - last);
    last = x;
  }
  const even = SPEED / 30;
  results.flown = {
    frames: steps.length,
    even: r3(even),
    slowest: r3(Math.min(...steps)),
    fastest: r3(Math.max(...steps)),
    gaps: [r3(Math.min(...TIMES.slice(1).map((t, i) => t - TIMES[i]))), r3(Math.max(...TIMES.slice(1).map((t, i) => t - TIMES[i])))],
  };
}

// One tick and a longer gap, each reader of the law: the pose (a track and a
// plain array), a moving part's blend, a merged file's pose, a soldier's aim.
{
  const rows = [[0, 0], [0.14, 14], [0.44, 44]];
  const life = { keys: trackOf(rows), pose: null };
  const plain = { keys: rows.map(([t, x]) => ({ t, p: [x, 0, 0], q: [0, 0, 0, 1] })), pose: null };
  const merged = rows.map(([t, x]) => [t, x, 0, 0, 0, 0, 0, 1]);
  const stances = new Map([[7, rows.map(([t, x]) => ({ t, pitch: x, twist: -x }))]]);
  const at = t => ({
    track: r3(recording.positionAt(life, t)[0]),
    array: r3(recording.positionAt(plain, t)[0]),
    merged: r3(poseAt(merged, t)[1]),
    aim: r3(recording.aimAt({ stances }, 7, t).pitch),
  });
  results.law = {
    // Half way through a 0.14 s tick: half way there.
    tick: at(0.07),
    // A 0.3 s gap: still at the earlier sample 0.2 s in, half way 0.25 s in.
    held: at(0.34),
    easing: at(0.39),
    part: {
      tick: r3(blendAt({ t: 0 }, { t: 0.14 }, 0.07)),
      held: r3(blendAt({ t: 0.14 }, { t: 0.44 }, 0.34)),
      easing: r3(blendAt({ t: 0.14 }, { t: 0.44 }, 0.39)),
    },
    // The gap that divides a tick from a hold is gait selection's own: a
    // third of the way into a gap of exactly that, and of a millisecond more.
    limit: r3(recording.positionAt({ keys: trackOf([[0, 0], [THRESHOLDS.gapThreshold, 15]]), pose: null }, 0.05)[0]),
    past: r3(recording.positionAt({ keys: trackOf([[0, 0], [THRESHOLDS.gapThreshold + 0.001, 15]]), pose: null }, 0.05)[0]),
    // A soldier's speeds as gait selection reads them, the same rows a
    // hundredth the size (a walk, not a plane).
    gait: rawSegments({ keys: rows.map(([t, x]) => ({ t, p: [x / 100, 0, 0], q: [0, 0, 0, 1] })) })
      .map(s => [r3(s.start), r3(s.end), r3(s.speed)]).slice(1, -1),
  };
}

console.log(JSON.stringify(results));
