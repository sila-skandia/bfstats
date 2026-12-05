// A phone's colour textures (features/replay-performance, "A phone's memory"):
// which glTF images load a mip down, the size each is decoded to, the decode
// slots, the GLTFLoader plugin on a stand-in parser, and the bitmaps let go
// once uploaded and made again when an upload meets one. `texture-budget.js`
// imports nothing, so it loads as it is; `test_texture_budget.py` reads what
// this prints.

import {
  DECODE_SLOTS, KEEP_SIDE, LoadMipDrop, MAX_HOLD_MS, MAX_LOAD_MIP_DROP, RELEASE_IDLE_MS, ReleasedImage,
  UNDRAWN_MS, createReleaser, createSlots, decodeSmall, droppableSources, droppedSize,
  guardUploads, imageSizeOf, loadMipDrop, releaseStats, releasesDecoded, setLoadMipDrop, shrinkTexture,
  smallImageLoader,
} from '../viewer/texture-budget.js';

const out = {
  constants: { DECODE_SLOTS, KEEP_SIDE, MAX_HOLD_MS, MAX_LOAD_MIP_DROP, RELEASE_IDLE_MS, UNDRAWN_MS },
};
const flush = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

// --- image files ----------------------------------------------------------

/** The first 30 bytes of a WebP or PNG file `w` x `h`, padded. */
function header(kind, w, h) {
  const b = new Uint8Array(30);
  const put = (i, s) => [...s].forEach((c, k) => { b[i + k] = c.charCodeAt(0); });
  if (kind === 'png') {
    b[0] = 0x89; put(1, 'PNG'); put(12, 'IHDR');
    new DataView(b.buffer).setUint32(16, w); new DataView(b.buffer).setUint32(20, h);
    return b;
  }
  put(0, 'RIFF'); put(8, 'WEBP');
  if (kind === 'vp8x') {
    put(12, 'VP8X');
    b[24] = (w - 1) & 0xff; b[25] = ((w - 1) >> 8) & 0xff; b[26] = ((w - 1) >> 16) & 0xff;
    b[27] = (h - 1) & 0xff; b[28] = ((h - 1) >> 8) & 0xff; b[29] = ((h - 1) >> 16) & 0xff;
  } else if (kind === 'vp8l') {
    put(12, 'VP8L'); b[20] = 0x2f;
    const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
    b[21] = bits & 0xff; b[22] = (bits >> 8) & 0xff; b[23] = (bits >> 16) & 0xff; b[24] = (bits >>> 24) & 0xff;
  } else {
    put(12, 'VP8 '); b[23] = 0x9d; b[24] = 0x01; b[25] = 0x2a;
    b[26] = w & 0xff; b[27] = (w >> 8) & 0x3f; b[28] = h & 0xff; b[29] = (h >> 8) & 0x3f;
  }
  return b;
}
const fileBlob = (w, h, kind = 'vp8x') => new Blob([header(kind, w, h), new Uint8Array(64)]);

out.imageSizeOf = {
  vp8x: imageSizeOf(header('vp8x', 1024, 512)),
  vp8l: imageSizeOf(header('vp8l', 256, 128)),
  vp8: imageSizeOf(header('vp8', 512, 1024)),
  png: imageSizeOf(header('png', 2048, 64)),
  junk: imageSizeOf(new Uint8Array(30).fill(7)),
  short: imageSizeOf(header('vp8x', 64, 64).slice(0, 12)),
};

out.droppedSize = {
  one: droppedSize(1024, 1024, 1),
  two: droppedSize(2048, 1024, 2),
  keepSmall: droppedSize(64, 64, 1),
  stopsAtKeep: droppedSize(128, 32, 2),
  none: droppedSize(1024, 1024, 0),
  thin: droppedSize(1024, 2, 2),
};

// --- which images ---------------------------------------------------------

out.droppable = [...droppableSources({
  images: [{}, {}, {}, {}, {}, {}, {}],
  samplers: [{ minFilter: 9729 }, { minFilter: 9987 }],
  textures: [
    { source: 0 },                                       // 0 colour, mips by default
    { source: 1, sampler: 1 },                           // 1 colour, LINEAR_MIPMAP_LINEAR
    { source: 2, sampler: 0 },                           // 2 colour, LINEAR: no mips
    { source: 3 },                                       // 3 a normal map
    { source: 4 },                                       // 4 colour here, normal there
    { extensions: { EXT_texture_webp: { source: 5 } } }, // 5 colour, a WebP source
    { source: 6, extensions: { KHR_texture_basisu: { source: 6 } } }, // 6 compressed
  ],
  materials: [
    { pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, emissiveTexture: { index: 0 } },
    { pbrMetallicRoughness: { baseColorTexture: { index: 1 } }, normalTexture: { index: 3 } },
    { pbrMetallicRoughness: { baseColorTexture: { index: 2 } } },
    { pbrMetallicRoughness: { baseColorTexture: { index: 4 } } },
    { normalTexture: { index: 4 } },
    { pbrMetallicRoughness: { baseColorTexture: { index: 5 } } },
    { pbrMetallicRoughness: { baseColorTexture: { index: 6 } } },
  ],
})].sort();
out.droppableNone = droppableSources(null).size;

// --- bitmaps --------------------------------------------------------------

class Bitmap {
  constructor(width, height, from = null) { this.width = width; this.height = height; this.from = from; this.closed = false; }
  close() { this.closed = true; }
}
/** A `createImageBitmap` stub: the size asked for, else the file's own.
 *  `ignore` 'blob' hands back a file whole whatever size is asked (a browser
 *  that resizes only bitmaps), 'all' never resizes. */
function stubMake(log = [], { ignore = null } = {}) {
  return async (src, opts = {}) => {
    const blob = src instanceof Blob;
    let w = src.width; let h = src.height;
    if (blob) ({ width: w, height: h } = imageSizeOf(new Uint8Array(await src.slice(0, 30).arrayBuffer())) ?? { width: 300, height: 200 });
    log.push({ from: blob ? 'blob' : 'bitmap', resize: opts.resizeWidth ? [opts.resizeWidth, opts.resizeHeight] : null });
    const resizes = ignore === null || (ignore === 'blob' && !blob);
    if (opts.resizeWidth && resizes) return new Bitmap(opts.resizeWidth, opts.resizeHeight, src);
    return new Bitmap(w, h, src);
  };
}

{
  const oneStep = []; const twoStep = []; const never = []; const unknown = [];
  const a = await decodeSmall(fileBlob(1024, 1024), 1, stubMake(oneStep));
  const b = await decodeSmall(fileBlob(512, 256), 1, stubMake(twoStep, { ignore: 'blob' }));
  const c = await decodeSmall(fileBlob(512, 256), 1, stubMake(never, { ignore: 'all' }));
  const d = await decodeSmall(new Blob([new Uint8Array(40)]), 1, stubMake(unknown));
  const small = await decodeSmall(fileBlob(64, 64), 1, stubMake([]));
  // No drop (a tablet): the file decoded whole, its header not read.
  const wholeCalls = [];
  const whole = await decodeSmall(fileBlob(1024, 512), 0, stubMake(wholeCalls));
  out.decodeWhole = { size: [whole.width, whole.height], calls: wholeCalls };
  out.decodeSmall = {
    oneStep: { size: [a.width, a.height], calls: oneStep },
    twoStep: { size: [b.width, b.height], calls: twoStep, wholeClosed: b.from?.closed ?? null },
    neverResized: { size: [c.width, c.height], calls: never.length },
    unknown: { size: [d.width, d.height], calls: unknown },
    small: [small.width, small.height],
  };
}

{
  const texture = { image: new Bitmap(512, 512), userData: {}, needsUpdate: false };
  const full = texture.image;
  await shrinkTexture(texture, 1, stubMake([]));
  const data = { isDataTexture: true, image: { data: new Uint8Array(4), width: 1, height: 1 }, userData: {} };
  const before = data.image;
  await shrinkTexture(data, 1, stubMake([]));
  out.shrinkTexture = {
    size: [texture.image.width, texture.image.height], mipsDropped: texture.userData.mipsDropped,
    needsUpdate: texture.needsUpdate, fullClosed: full.closed, dataUntouched: data.image === before,
  };
}

{
  const slots = createSlots(2);
  let busy = 0; let most = 0;
  const task = () => new Promise(r => { busy++; most = Math.max(most, busy); setTimeout(() => { busy--; r(1); }, 5); });
  const done = await Promise.all([1, 2, 3, 4, 5].map(() => slots.run(task)));
  out.slots = { most, done: done.length, busyAfter: slots.busy, waitingAfter: slots.waiting };
}

// --- the loader and the GLTFLoader plugin ---------------------------------

const files = new Map([
  ['https://mesh/a.webp?r=2', [1024, 1024]], ['https://mesh/n.webp?r=2', [1024, 1024]], ['https://mesh/t.webp?r=2', [32, 32]],
  ['https://mesh/b.webp?r=2', [1024, 1024]], ['https://mesh/c.webp?r=2', [1024, 1024]],
]);
const fetched = [];
async function stubFetch(url, init) {
  fetched.push({ url, credentials: init?.credentials });
  const size = files.get(url);
  if (!size) return { ok: false, status: 404, blob: async () => new Blob([]) };
  return { ok: true, status: 200, blob: async () => fileBlob(...size) };
}
const manager = () => {
  const log = [];
  return {
    log,
    resolveURL: url => `https://mesh/${url}?r=2`,
    itemStart: u => log.push(['start', u]), itemEnd: u => log.push(['end', u]), itemError: u => log.push(['error', u]),
  };
};

{
  const m = manager();
  const loader = smallImageLoader(m, 1, { crossOrigin: 'use-credentials', fetcher: stubFetch, make: stubMake([]), shared: new Map() });
  const got = await new Promise((resolve, reject) => loader.load('a.webp', resolve, undefined, reject));
  const failed = await new Promise(resolve => loader.load('missing.webp', () => resolve('loaded'), undefined, e => resolve(String(e.message))));
  out.smallLoader = {
    size: [got.width, got.height], isImageBitmapLoader: loader.isImageBitmapLoader,
    credentials: fetched.at(-2).credentials, failed, manager: m.log,
  };
}

// The plugin, on a parser that does what three's does with an image source:
// one promise a source, a clone for every later use, the stock loader's
// full-size bitmap unless the plugin swaps the loader.
globalThis.fetch = stubFetch;
globalThis.createImageBitmap = stubMake([]);
const makeTexture = image => ({
  isTexture: true, source: { data: image }, userData: {}, version: 0,
  get image() { return this.source.data; }, set image(v) { this.source.data = v; },
  set needsUpdate(v) { if (v) this.version++; },
  clone() { const t = makeTexture(null); t.source = this.source; t.userData = { ...this.userData }; return t; },
});
function stubParser(json) {
  const m = manager();
  const stock = {
    isImageBitmapLoader: true, crossOrigin: 'anonymous', requestHeader: {},
    load(url, onLoad, _p, onError) {
      const resolved = m.resolveURL(url);
      const size = files.get(resolved);
      if (!size) { onError(new Error('404')); return; }
      onLoad(new Bitmap(size[0], size[1], 'stock'));
    },
  };
  const parser = {
    json, options: { manager: m }, textureLoader: stock, sourceCache: {},
    loadImageSource(sourceIndex, loader) {
      if (this.sourceCache[sourceIndex] !== undefined) return this.sourceCache[sourceIndex].then(t => t.clone());
      const uri = json.images[sourceIndex].uri;
      const p = new Promise((resolve, reject) => loader.load(uri, bitmap => resolve(makeTexture(bitmap)), undefined, reject));
      this.sourceCache[sourceIndex] = p;
      return p;
    },
  };
  return parser;
}
const json = {
  images: [{ uri: 'a.webp' }, { uri: 'n.webp' }, { uri: 't.webp' }],
  textures: [{ source: 0 }, { source: 1 }, { source: 2 }],
  materials: [
    { pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, normalTexture: { index: 1 } },
    { pbrMetallicRoughness: { baseColorTexture: { index: 2 } } },
  ],
};
{
  setLoadMipDrop(0);
  const off = stubParser(json);
  const offLoad = off.loadImageSource;
  new LoadMipDrop(off);
  const offTexture = await off.loadImageSource(0, off.textureLoader);
  out.pluginOff = { untouched: off.loadImageSource === offLoad, size: [offTexture.image.width, offTexture.image.height] };

  const before = releaseStats().tracked;
  out.setDrop = { three: setLoadMipDrop(3), junk: setLoadMipDrop('x'), one: setLoadMipDrop(1), now: loadMipDrop() };
  const on = stubParser(json);
  new LoadMipDrop(on);
  const colour = await on.loadImageSource(0, on.textureLoader);
  const again = await on.loadImageSource(0, on.textureLoader);
  const normal = await on.loadImageSource(1, on.textureLoader);
  const tiny = await on.loadImageSource(2, on.textureLoader);
  out.pluginOn = {
    colour: { size: [colour.image.width, colour.image.height], mipsDropped: colour.userData.mipsDropped, viaStock: colour.image.from === 'stock' },
    clone: { sharesSource: again.source === colour.source, mipsDropped: again.userData.mipsDropped },
    normal: { size: [normal.image.width, normal.image.height], viaStock: normal.image.from === 'stock', mipsDropped: normal.userData.mipsDropped ?? 0 },
    tiny: { size: [tiny.image.width, tiny.image.height], mipsDropped: tiny.userData.mipsDropped ?? 0 },
    tracked: releaseStats().tracked - before,
  };
  const sharedBefore = releaseStats().shared;
  const fetchesBefore = fetched.length;
  const second = stubParser(json);
  new LoadMipDrop(second);
  const secondColour = await second.loadImageSource(0, second.textureLoader);
  out.pluginOn.secondGlb = {
    sameBitmap: secondColour.image === colour.image,
    ownSource: secondColour.source !== colour.source,
    mipsDropped: secondColour.userData.mipsDropped,
    fetches: fetched.length - fetchesBefore,
    shared: releaseStats().shared - sharedBefore,
  };
}

{
  // A tablet: no drop, its bitmaps let go all the same. The colour map comes
  // through the page's own loader (so it is followed) decoded whole, and its
  // texture carries no drop; with neither, the plugin is off again.
  const before = releaseStats().tracked;
  const set = setLoadMipDrop(0, { release: true });
  const state = { drop: loadMipDrop(), releases: releasesDecoded() };
  const tablet = stubParser({ ...json, images: [{ uri: 'b.webp' }, { uri: 'n.webp' }, { uri: 't.webp' }] });
  const stockLoad = tablet.loadImageSource;
  new LoadMipDrop(tablet);
  const colour = await tablet.loadImageSource(0, tablet.textureLoader);
  out.releaseOnly = {
    set, ...state,
    swapped: tablet.loadImageSource !== stockLoad,
    colour: {
      size: [colour.image.width, colour.image.height], viaStock: colour.image.from === 'stock',
      mipsDropped: colour.userData.mipsDropped ?? 0,
    },
    tracked: releaseStats().tracked - before,
    neither: (setLoadMipDrop(0), releasesDecoded()),
    // A drop lets bitmaps go whatever `release` says.
    dropReleases: (setLoadMipDrop(1, { release: false }), releasesDecoded()),
  };
}


// --- letting go, and making again -----------------------------------------

/** A WebGL context's upload, binding and unpack calls, kept on a list. */
class FakeGl {
  constructor({ webgl2 = true } = {}) {
    this.TEXTURE_2D = 0x0de1; this.TEXTURE_BINDING_2D = 0x8069; this.TEXTURE_MIN_FILTER = 0x2801;
    if (webgl2) { this.UNPACK_ROW_LENGTH = 0x0cf2; this.UNPACK_SKIP_ROWS = 0x0cf3; this.UNPACK_SKIP_PIXELS = 0x0cf4; }
    this.calls = []; this.bound = null; this.params = { 0x0cf2: 0, 0x0cf3: 0, 0x0cf4: 0 };
    this.minFilters = new Map(); this.live = new Set(); this.lost = false; this.next = 1;
  }
  createTexture(minFilter = 9987) { const t = { id: this.next++ }; this.live.add(t); this.minFilters.set(t, minFilter); return t; }
  deleteTexture(t) { this.live.delete(t); }
  bindTexture(target, t) { this.bound = t; this.calls.push(['bind', t?.id ?? null]); }
  texImage2D(...a) { this.calls.push(['texImage2D', this.bound?.id ?? null, a.at(-1)?.tag ?? a.at(-1)?.constructor?.name]); }
  texSubImage2D(...a) { this.calls.push(['texSubImage2D', this.bound?.id ?? null, a.at(-1)?.tag ?? a.at(-1)?.constructor?.name]); }
  generateMipmap() { this.calls.push(['mips', this.bound?.id ?? null]); }
  pixelStorei(p, v) { this.params[p] = v; this.calls.push(['unpack', p, v]); }
  getParameter(p) { return p === this.TEXTURE_BINDING_2D ? this.bound : this.params[p]; }
  getTexParameter() { return this.minFilters.get(this.bound); }
  isTexture(t) { return this.live.has(t); }
  isContextLost() { return this.lost; }
}
class Tagged extends Bitmap {
  constructor(w, h, tag) { super(w, h); this.tag = tag; }
}
function manual() {
  let t = 0; const queue = [];
  return {
    now: () => t,
    timers: {
      setTimeout: (fn, ms) => { const job = { at: t + ms, fn }; queue.push(job); return job; },
      clearTimeout: job => { const i = queue.indexOf(job); if (i >= 0) queue.splice(i, 1); },
    },
    async advance(ms) {
      t += ms;
      for (;;) {
        queue.sort((a, b) => a.at - b.at);
        if (!queue.length || queue[0].at > t) break;
        queue.shift().fn();
        await flush();
      }
    },
  };
}
let made = 0;
const refetch = (size = [512, 512], { fail = 0 } = {}) => {
  let failures = fail;
  return {
    calls: [],
    async fetcher(url, init) {
      this.calls.push(url);
      if (failures > 0) { failures--; throw new Error('offline'); }
      return { ok: true, status: 200, blob: async () => fileBlob(size[0] * 2, size[1] * 2) };
    },
  };
};
const remake = async (src, opts = {}) => {
  made++;
  return new Tagged(opts.resizeWidth ?? 1, opts.resizeHeight ?? 1, `remade${made}`);
};
function setup(opts = {}) {
  const clock = manual();
  const net = refetch(opts.size, opts);
  const warnings = [];
  const r = createReleaser({
    idleMs: 1000, tries: 3, retryMs: 500, now: clock.now, timers: clock.timers,
    fetcher: (...a) => net.fetcher(...a), make: remake, log: { warn: w => warnings.push(w) },
  });
  const gl = new FakeGl(opts);
  r.guard(gl);
  const bitmap = new Tagged(512, 512, 'first');
  const source = { data: bitmap };
  r.track(source, bitmap, { url: 'https://mesh/a.webp?r=2', init: { credentials: 'same-origin' }, n: 1 });
  return { clock, net, r, gl, bitmap, source, warnings };
}
/** three's upload of `source` into a new GL texture: bind, put, mips. */
function upload(gl, source, tex, call = 'texSubImage2D') {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  if (call === 'texSubImage2D') gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0x1908, 0x1401, source.data);
  else gl.texImage2D(gl.TEXTURE_2D, 0, 0x8c43, 0x1908, 0x1401, source.data);
  gl.generateMipmap(gl.TEXTURE_2D);
}

{
  // Uploaded, read again inside the wait, then let go once the wait passes.
  const { clock, r, gl, bitmap, source } = setup();
  const tex = gl.createTexture();
  const untouched = { kept: source.data === bitmap };
  await clock.advance(5000);
  untouched.stillKept = source.data === bitmap;
  upload(gl, source, tex);
  await clock.advance(600);
  upload(gl, source, tex);
  await clock.advance(600);
  const inWait = { kept: source.data === bitmap, closed: bitmap.closed };
  await clock.advance(1600);
  out.release = {
    neverUploaded: untouched, inWait,
    after: { released: source.data instanceof ReleasedImage, closed: bitmap.closed, size: [source.data.width, source.data.height] },
    stats: { ...r.stats },
  };

  // An upload meets the released image: put off, nothing reaches GL, then
  // the file is fetched and decoded again and the GL texture filled.
  const tex2 = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.params[gl.UNPACK_ROW_LENGTH] = 64;
  const before = gl.calls.length;
  upload(gl, source, tex2);
  const metAtOnce = gl.calls.slice(before).filter(c => c[0] === 'texSubImage2D').length;
  gl.bindTexture(gl.TEXTURE_2D, tex);   // the page's binding when the fill lands
  const fillFrom = gl.calls.length;
  await flush(40);
  const fill = gl.calls.slice(fillFrom);
  out.refill = {
    metAtOnce,
    fill,
    boundAfter: gl.bound?.id ?? null,
    rowLengthAfter: gl.params[gl.UNPACK_ROW_LENGTH],
    sourceBack: source.data instanceof Tagged && !source.data.closed ? source.data.tag : null,
    stats: { ...r.stats },
  };
  // The new bitmap is let go in its turn.
  await clock.advance(2100);
  out.refill.releasedAgain = source.data instanceof ReleasedImage;
}

{
  // WebGL 1's texImage2D route, and two GL textures waiting on one fetch.
  const { clock, r, gl, source, net } = setup({ webgl2: false });
  const a = gl.createTexture(); const b = gl.createTexture(9729);
  upload(gl, source, a, 'texImage2D');
  await clock.advance(2100);
  upload(gl, source, a, 'texImage2D');
  upload(gl, source, b, 'texImage2D');
  const from = gl.calls.length;
  await flush(40);
  const fill = gl.calls.slice(from);
  out.webgl1 = {
    fetches: net.calls.length,
    puts: fill.filter(c => c[0] === 'texImage2D').map(c => c[1]),
    mips: fill.filter(c => c[0] === 'mips').map(c => c[1]),
    unpack: fill.filter(c => c[0] === 'unpack').length,
    stats: { ...r.stats },
  };
}

{
  // A fetch that fails twice, then works: three tries, the texture filled.
  const { clock, r, gl, source, net } = setup({ fail: 2 });
  const tex = gl.createTexture();
  upload(gl, source, tex);
  await clock.advance(2100);
  upload(gl, source, tex);
  await flush(10);
  await clock.advance(500); await flush(10);
  await clock.advance(500); await flush(40);
  const flaky = { fetches: net.calls.length, filled: r.stats.filled };
  // One that never works: given up after three, a warning, nothing filled.
  const dead = setup({ fail: 9 });
  const tex2 = dead.gl.createTexture();
  upload(dead.gl, dead.source, tex2);
  await dead.clock.advance(2100);
  upload(dead.gl, dead.source, tex2);
  await flush(10);
  for (let i = 0; i < 4; i++) { await dead.clock.advance(500); await flush(10); }
  out.retries = {
    flaky,
    dead: { fetches: dead.net.calls.length, filled: dead.r.stats.filled, failed: dead.r.stats.failed, warned: dead.warnings.length },
  };
}

{
  // The wrong size back, a lost context, a deleted texture: nothing filled.
  const wrong = setup({ size: [256, 256] });
  const t1 = wrong.gl.createTexture();
  upload(wrong.gl, wrong.source, t1);
  await wrong.clock.advance(2100);
  upload(wrong.gl, wrong.source, t1);
  await flush(40);
  const lost = setup();
  const t2 = lost.gl.createTexture();
  upload(lost.gl, lost.source, t2);
  await lost.clock.advance(2100);
  upload(lost.gl, lost.source, t2);
  lost.gl.lost = true;
  await flush(40);
  const gone = setup();
  const t3 = gone.gl.createTexture();
  upload(gone.gl, gone.source, t3);
  await gone.clock.advance(2100);
  upload(gone.gl, gone.source, t3);
  gone.gl.deleteTexture(t3);
  await flush(40);
  out.unfilled = {
    wrongSize: { filled: wrong.r.stats.filled, failed: wrong.r.stats.failed, stillReleased: wrong.source.data instanceof ReleasedImage },
    lostContext: { filled: lost.r.stats.filled, sourceBack: !(lost.source.data instanceof ReleasedImage) },
    deleted: { filled: gone.r.stats.filled, sourceBack: !(gone.source.data instanceof ReleasedImage) },
  };
}

{
  // A source the page gave another image is not ours to close; a blob: or
  // data: URL is not followed; a second guard is the first.
  const { clock, r, gl, source, bitmap } = setup();
  const tex = gl.createTexture();
  upload(gl, source, tex);
  const theirs = new Tagged(512, 512, 'theirs');
  source.data = theirs;
  await clock.advance(2100);
  const other = { data: new Tagged(8, 8, 'b') };
  out.notOurs = {
    swapped: { kept: source.data === theirs, oursClosed: bitmap.closed, theirsClosed: theirs.closed },
    blob: r.track(other, other.data, { url: 'blob:https://mesh/123', n: 1 }),
    data: r.track(other, other.data, { url: 'data:image/webp;base64,AAAA', n: 1 }),
    sameGuard: r.guard(gl) === r.guard(gl),
    notGl: r.guard({}),
  };
}

{
  // One decode a file: two glbs asking at once wait on the one decode, one
  // asking later gets the same bitmap, and once the releaser lets it go the
  // file is decoded again. Both glbs' sources are followed on one record:
  // both let go together, and both filled by one fetch.
  const shared = new Map();
  let fetches = 0;
  const counting = async (url, init) => { fetches++; return stubFetch(url, init); };
  const one = smallImageLoader(manager(), 1, { fetcher: counting, make: stubMake([]), shared });
  const two = smallImageLoader(manager(), 1, { fetcher: counting, make: stubMake([]), shared });
  const load = (loader, uri) => new Promise((resolve, reject) => loader.load(uri, resolve, undefined, reject));
  const [a, b] = await Promise.all([load(one, 'a.webp'), load(two, 'a.webp')]);
  const c = await load(two, 'a.webp');
  const decodes = fetches;
  const clock = manual();
  const net = refetch();
  const r = createReleaser({
    idleMs: 1000, now: clock.now, timers: clock.timers, fetcher: (...x) => net.fetcher(...x), make: remake,
    shared, log: { warn() {} },
  });
  const gl = new FakeGl();
  r.guard(gl);
  const s1 = { data: a };
  const s2 = { data: b };
  const request = { url: 'https://mesh/a.webp?r=2', init: { credentials: 'same-origin' }, n: 1 };
  const rec1 = r.track(s1, a, request);
  const rec2 = r.track(s2, b, request);
  upload(gl, s1, gl.createTexture());
  await clock.advance(2100);
  const released = {
    first: s1.data instanceof ReleasedImage, second: s2.data instanceof ReleasedImage,
    closed: a.closed, unshared: !shared.has('1|https://mesh/a.webp?r=2'),
  };
  const d = await load(one, 'a.webp');
  const decodedAgain = d !== a && fetches === decodes + 1;
  const t2 = gl.createTexture();
  const from = gl.calls.length;
  upload(gl, s2, t2);
  await flush(40);
  out.oneDecode = {
    same: a === b && b === c, decodes, oneRecord: rec1 === rec2, sharedStat: r.stats.shared, released, decodedAgain,
    refill: {
      fetches: net.calls.length,
      put: gl.calls.slice(from).filter(x => x[0] === 'texSubImage2D').map(x => x[2]),
      bothBack: s1.data === s2.data && s1.data instanceof Tagged ? s1.data.tag : null,
      // The live decode made meanwhile stays the one shared.
      sharedStill: shared.get('1|https://mesh/a.webp?r=2')?.bitmap === d,
    },
  };
}

{
  // A bitmap no upload reads is let go `undrawnMs` after it was followed,
  // and filled from its file the first time it is drawn.
  const clock = manual();
  const net = refetch();
  const r = createReleaser({
    idleMs: 1000, undrawnMs: 15000, maxHoldMs: 60000, now: clock.now, timers: clock.timers,
    fetcher: (...x) => net.fetcher(...x), make: remake, shared: new Map(), log: { warn() {} },
  });
  const gl = new FakeGl();
  r.guard(gl);
  const bitmap = new Tagged(512, 512, 'unread');
  const source = { data: bitmap };
  r.track(source, bitmap, { url: 'https://mesh/u.webp?r=2', init: {}, n: 1 });
  await clock.advance(14000);
  const at14 = source.data === bitmap && !bitmap.closed;
  await clock.advance(2000);
  const at16 = { released: source.data instanceof ReleasedImage, closed: bitmap.closed, undrawn: r.stats.undrawn };
  const from = gl.calls.length;
  upload(gl, source, gl.createTexture());
  await flush(40);
  const drawn = {
    put: gl.calls.slice(from).filter(x => x[0] === 'texSubImage2D').map(x => x[2]),
    filled: r.stats.filled,
  };
  // A level load holds them: none let go while one is on, and the wait
  // counts from its end.
  let finish;
  const loading = new Promise(resolve => { finish = resolve; });
  const held = new Tagged(256, 256, 'held');
  const heldSource = { data: held };
  r.hold(loading);
  r.track(heldSource, held, { url: 'https://mesh/h.webp?r=2', init: {}, n: 1 });
  await clock.advance(40000);
  const whileHeld = heldSource.data === held;
  finish();
  await flush();
  await clock.advance(14000);
  const soonAfter = heldSource.data === held;
  await clock.advance(2000);
  const later = heldSource.data instanceof ReleasedImage;
  // A load that never settles holds them `maxHoldMs` at most.
  const stuck = new Tagged(256, 256, 'stuck');
  const stuckSource = { data: stuck };
  r.hold(new Promise(() => {}));
  r.track(stuckSource, stuck, { url: 'https://mesh/s.webp?r=2', init: {}, n: 1 });
  // (The clock jumps: the hold's cap, due at 60 s, ends it at 70.)
  await clock.advance(70000);
  const stuckKept = stuckSource.data === stuck;
  await clock.advance(16000);
  out.undrawn = {
    at14, at16, drawn, whileHeld, soonAfter, later,
    neverSettles: { kept: stuckKept, released: stuckSource.data instanceof ReleasedImage },
  };
}

{
  // three's `<img>` route (an iPhone's Chrome or Firefox, which three reads
  // as an old Safari), through the page's own releaser: the loaded image is
  // made smaller, the small bitmap is followed by the image's own address,
  // let go a wait after its upload, and fetched from there again when an
  // upload meets it.
  const before = releaseStats();
  const imgJson = uri => ({ ...json, images: [{ uri }, { uri: 'n.webp' }, { uri: 't.webp' }] });
  const imgParser = uri => {
    const p = stubParser(imgJson(uri));
    p.textureLoader = {
      crossOrigin: 'anonymous',
      load(url, onLoad, _p, onError) {
        const src = p.options.manager.resolveURL(url);
        const size = files.get(src);
        if (!size) { onError(new Error('404')); return; }
        onLoad({ src, crossOrigin: 'anonymous', naturalWidth: size[0], naturalHeight: size[1], width: size[0], height: size[1] });
      },
    };
    new LoadMipDrop(p);
    return p;
  };
  const p = imgParser('b.webp');
  const colour = await p.loadImageSource(0, p.textureLoader);
  const tiny = await p.loadImageSource(2, p.textureLoader);
  const small = colour.image;
  const gl = new FakeGl();
  guardUploads(gl);
  const tex = gl.createTexture();
  upload(gl, colour.source, tex);
  await new Promise(resolve => setTimeout(resolve, RELEASE_IDLE_MS + 300));
  const released = colour.source.data instanceof ReleasedImage && small.closed;
  const fetchFrom = fetched.length;
  const callFrom = gl.calls.length;
  upload(gl, colour.source, tex);
  await flush(40);
  const after = releaseStats();
  const twinA = imgParser('c.webp');
  const twinB = imgParser('c.webp');
  const shareFrom = releaseStats().shared;
  const ta = await twinA.loadImageSource(0, twinA.textureLoader);
  const tb = await twinB.loadImageSource(0, twinB.textureLoader);
  out.imgRoute = {
    secondGlb: {
      sameBitmap: ta.image === tb.image, mipsDropped: tb.userData.mipsDropped,
      size: [tb.image.width, tb.image.height], shared: releaseStats().shared - shareFrom,
    },
    size: [small.width, small.height],
    mipsDropped: colour.userData.mipsDropped,
    tracked: after.tracked - before.tracked,
    tinyLeftAlone: typeof tiny.image.close !== 'function',
    released,
    refetched: fetched.slice(fetchFrom),
    filled: gl.calls.slice(callFrom).filter(c => c[0] === 'texSubImage2D').map(c => c[2]),
    deferred: after.deferred - before.deferred,
    filledCount: after.filled - before.filled,
  };
}

{
  // Every WebGL context the page makes is watched once a drop is set; a 2D
  // one is not.
  setLoadMipDrop(0);
  class Canvas { getContext(kind) { return kind === '2d' ? { two: true } : new FakeGl(); } }
  globalThis.HTMLCanvasElement = Canvas;
  const plain = new Canvas().getContext('webgl2');
  const unwatched = !Object.hasOwn(plain, 'texSubImage2D');
  setLoadMipDrop(0);
  const stillUnwatched = !Canvas.prototype.getContext.bfUploadGuard;
  setLoadMipDrop(1);
  const gl = new Canvas().getContext('webgl2');
  const gl1 = new Canvas().getContext('webgl');
  const two = new Canvas().getContext('2d');
  out.everyContext = {
    unwatched, stillUnwatched,
    webgl2: Object.hasOwn(gl, 'texSubImage2D') && Object.hasOwn(gl, 'texImage2D'),
    webgl: Object.hasOwn(gl1, 'texSubImage2D'),
    twoD: Object.keys(two),
    patchedOnce: (() => { const f = Canvas.prototype.getContext; setLoadMipDrop(1); return Canvas.prototype.getContext === f; })(),
  };
}

// --- texture-quality.js and replay-phone.js take the drop -----------------

const { installModuleHooks, viewerDir } = await import('../sim/env.mjs');
installModuleHooks(viewerDir());
const { textureMinLod } = await import('../viewer/texture-quality.js');
const { PHONE_MIP_DROP, phoneMipDrop } = await import('../viewer/replay-phone.js');
out.minLod = {
  untouched: textureMinLod(1, { userData: {} }),
  none: textureMinLod(1, null),
  dropped: textureMinLod(1, { userData: { mipsDropped: 1 } }),
  low: textureMinLod(3, { userData: { mipsDropped: 1 } }),
  full: textureMinLod(0, { userData: { mipsDropped: 1 } }),
};
const q = s => new URLSearchParams(s);
const phone = { coarse: true, screenW: 390, screenH: 844 };
const laptop = { coarse: false, screenW: 1512, screenH: 982 };
const tablet = { coarse: true, screenW: 820, screenH: 1180 };
out.phoneMipDrop = {
  PHONE_MIP_DROP,
  phoneReplay: phoneMipDrop(q('replay=x.ndjson'), phone),
  phonePlay: phoneMipDrop(q('map=wake'), phone),
  phoneOptOut: phoneMipDrop(q('replay=x.ndjson&phone=0'), phone),
  laptop: phoneMipDrop(q('replay=x.ndjson'), laptop),
  laptopOptIn: phoneMipDrop(q('phone=1'), laptop),
  tablet: phoneMipDrop(q('replay=x.ndjson'), tablet),
};

process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
