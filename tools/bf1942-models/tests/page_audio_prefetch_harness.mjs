// `viewer/page-audio.js`'s load-time prime on a phone or a tablet: a
// sample's MP3 bytes fetched and held (`prefetchSound`), decoded on its first
// use through `soundBuffer` like any other, and the page's own decode on
// any other device (`primeSound`). The module is imported from the viewer
// tree in place, as the headless runner loads it (`sim/env.mjs`'s hooks
// resolve `three` to the vendored build), with a stub Web Audio context and
// a stub `fetch`. Prints one JSON object for test_page_audio_prefetch.py.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installModuleHooks, viewerDir } from '../sim/env.mjs';

const viewer = viewerDir();
installModuleHooks(viewer);
const imp = name => import(pathToFileURL(path.join(viewer, name)).href);
const [{ createPageAudio }, THREE] = await Promise.all([imp('page-audio.js'), import('three')]);

const decodes = [];
const param = () => ({ value: 0, setValueAtTime() {}, setTargetAtTime() {}, linearRampToValueAtTime() {} });
const node = () => ({ connect() {}, disconnect() {}, gain: param() });
THREE.AudioContext.setContext({
  destination: {},
  currentTime: 0,
  state: 'running',
  listener: {},
  createGain: node,
  decodeAudioData: async bytes => {
    decodes.push(bytes.byteLength);
    return { length: 8, sampleRate: 48000, numberOfChannels: 1, duration: 8 / 48000,
      getChannelData: () => new Float32Array(8) };
  },
  createBuffer: (channels, length, sampleRate) => ({ length, sampleRate, numberOfChannels: channels,
    getChannelData: () => new Float32Array(length) }),
});

const fetched = [];
const missing = new Set();
globalThis.fetch = async url => {
  fetched.push(url);
  const bare = url.split('?')[0];
  if (missing.has(bare)) { missing.delete(bare); return { ok: false, status: 404 }; }
  return { ok: true, arrayBuffer: async () => new ArrayBuffer(100 + fetched.length) };
};
console.warn = () => {};

function pageFor(lazySounds) {
  return {
    AUDIO_OFF: false, bust: () => '', MAPS_BASE: '/maps', MODELS_BASE: '/models',
    camera: { add() {} }, lazySounds, currentDir: 'mods/m/lvl',
    extras: { sounds: { vehicles: [{ template: 'Tiger', layers: [{ file: 'eng.mp3' }, { file: 'idle.mp3' }] }] } },
  };
}

const out = {};
const counts = () => ({ fetched: fetched.length, decodes: decodes.length });

// --- a phone: the prime fetches, the first use decodes
{
  const audio = createPageAudio(pageFor(true));
  const ok = await audio.primeSound('_shared', 'sounds/a.mp3');
  const afterPrime = counts();
  const held = audio.soundBytes.has('_shared/sounds/a.mp3');
  await audio.prefetchSound('_shared', 'sounds/a.mp3');
  const afterSecond = counts();
  const buffer = await audio.soundBuffer('_shared', 'sounds/a.mp3');
  const afterUse = counts();
  const stillHeld = audio.soundBytes.has('_shared/sounds/a.mp3');
  await audio.soundBuffer('_shared', 'sounds/a.mp3');
  const afterAgain = counts();
  // Decoded already: a prefetch fetches nothing.
  await audio.prefetchSound('_shared', 'sounds/a.mp3');
  const afterLate = counts();
  out.phone = { ok, afterPrime, held, afterSecond, decoded: !!buffer, afterUse, stillHeld, afterAgain, afterLate,
    urls: fetched.slice() };

  // A prefetch the server refused: let go of, and the use fetches afresh.
  missing.add('/maps/_shared/sounds/b.mp3');
  const refused = await audio.prefetchSound('_shared', 'sounds/b.mp3');
  const before = counts();
  const late = await audio.soundBuffer('_shared', 'sounds/b.mp3');
  out.refused = { refused, held: audio.soundBytes.has('_shared/sounds/b.mp3'), decoded: !!late,
    fetchedAgain: fetched.length - before.fetched, decodes: decodes.length - before.decodes };

  // The hulls' prime: every sample's bytes, nothing decoded.
  const f0 = fetched.length, d0 = decodes.length;
  const primed = await audio.primeVehicleAudio(['Tiger']);
  out.hulls = { primed, fetched: fetched.slice(f0).sort(), decodes: decodes.length - d0,
    held: [...audio.soundBytes.keys()].sort() };
}

// --- any other device: the prime is the decode
{
  const audio = createPageAudio(pageFor(false));
  const f0 = fetched.length, d0 = decodes.length;
  const got = await audio.primeSound('_shared', 'sounds/c.mp3');
  out.desktop = { decoded: !!got, fetched: fetched.length - f0, decodes: decodes.length - d0,
    held: audio.soundBytes.size };
  const h0 = decodes.length;
  await audio.primeVehicleAudio(['Tiger']);
  out.desktopHulls = { decodes: decodes.length - h0, held: audio.soundBytes.size };
}

console.log(JSON.stringify(out));
