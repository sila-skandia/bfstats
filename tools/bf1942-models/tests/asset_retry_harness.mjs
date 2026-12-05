// Drives `viewer/asset-retry.js` outside a browser and prints one JSON blob.
// Node's own Response and ReadableStream stand in for the browser's; `fetch`
// is a scripted stub and the waits resolve at once (their lengths are logged).
import { createRetryingFetch, patchImageLoader, RETRY_DELAYS_MS, STALL_MS } from './asset-retry.mjs';

const out = { delays: RETRY_DELAYS_MS };
const enc = new TextEncoder();
const dec = new TextDecoder();

/** A body that hands out `chunks` and then, if `breakAfter` is set, errors
 *  the way a dropped connection does, or, if `stallAfter` is set, sends
 *  nothing more and never ends, the way a dead one can. `gapMs` spaces the
 *  chunks after the first. `call.cancelled` is set when the reader lets go. */
function body(chunks, { breakAfter = null, stallAfter = null, gapMs = 0 } = {}, call = {}) {
  let i = 0;
  let release = null;
  return new ReadableStream({
    async pull(c) {
      if (breakAfter !== null && i === breakAfter) { c.error(new TypeError('network error')); return; }
      if (stallAfter !== null && i === stallAfter) { await new Promise(r => { release = r; }); return; }
      if (gapMs && i > 0 && i < chunks.length) await new Promise(r => setTimeout(r, gapMs));
      if (i >= chunks.length) { c.close(); return; }
      c.enqueue(enc.encode(chunks[i++]));
    },
    cancel() { call.cancelled = true; release?.(); },
  });
}

/** A fetch that plays `script` in order, one step per call: 'throw', a status
 *  number, or { status, chunks, breakAfter, stallAfter, gapMs, etag }. */
function scripted(script) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const call = { url: String(input), method: init.method ?? 'GET' };
    calls.push(call);
    const step = script[Math.min(calls.length - 1, script.length - 1)];
    if (step === 'throw') throw new TypeError('Failed to fetch');
    const s = typeof step === 'number' ? { status: step } : step;
    const headers = {};
    if (s.etag) headers.etag = s.etag;
    if (s.contentType) headers['content-type'] = s.contentType;
    return new Response(body(s.chunks ?? ['ok'], s, call), { status: s.status ?? 200, headers });
  };
  return { fetch, calls };
}

/** The event loop held for `ms`: a long task on the page. */
function hold(ms) {
  const end = performance.now() + ms;
  while (performance.now() < end) { /* busy */ }
}

async function run(script, init, { read = true, stallMs, holdAt = null, holdMs = 0 } = {}) {
  const waits = [];
  const retries = [];
  const s = scripted(script);
  const f = createRetryingFetch(s.fetch, {
    wait: async ms => { waits.push(ms); },
    onRetry: info => retries.push(info.reason),
    stallMs,
  });
  const r = { calls: s.calls.length };
  const t0 = performance.now();
  try {
    const res = await f('https://x/a.webp', init);
    r.status = res.status;
    r.url = res.url;
    if (holdAt !== null) setTimeout(() => hold(holdMs), holdAt);
    if (read) r.text = dec.decode(await res.arrayBuffer());
  } catch (err) {
    r.error = String(err?.message ?? err);
  }
  r.ms = Math.round(performance.now() - t0);
  r.calls = s.calls.length;
  r.cancelled = s.calls.map(c => Boolean(c.cancelled));
  r.waits = waits;
  r.retries = retries;
  return r;
}

out.networkThenOk = await run(['throw', 'throw', { status: 200, chunks: ['hello'] }]);
out.transientThenOk = await run([503, 200]);
out.notFound = await run([404]);
out.alwaysDown = await run(['throw']);
out.post = await run(['throw'], { method: 'POST', body: 'x' });
const ac = new AbortController();
ac.abort();
out.aborted = await run(['throw'], { signal: ac.signal });

// A static file whose body breaks after two chunks, then comes back whole.
out.resumed = await run([
  { etag: '"v1"', chunks: ['aa', 'bb', 'cc', 'dd'], breakAfter: 2 },
  { etag: '"v1"', chunks: ['a', 'abbc', 'cdd'] },
]);
// The file changed between the two requests: the read fails, no retry.
out.changed = await run([
  { etag: '"v1"', chunks: ['aa', 'bb', 'cc'], breakAfter: 1 },
  { etag: '"v2"', chunks: ['xx', 'yy', 'zz'] },
]);
// No validator (a live stream): passed through, the break surfaces.
out.noValidator = await run([{ chunks: ['aa', 'bb'], breakAfter: 1 }, { chunks: ['aa', 'bb'] }]);
// An event stream is never resumed even with an ETag.
out.eventStream = await run([
  { etag: '"v1"', contentType: 'text/event-stream', chunks: ['aa', 'bb'], breakAfter: 1 },
  { etag: '"v1"', chunks: ['aa', 'bb'] },
]);
// A break that outlasts every retry fails the read.
out.bodyAlwaysBreaks = await run([{ etag: '"v1"', chunks: ['aa', 'bb'], breakAfter: 1 }]);

// --- a body that stops sending without breaking ----------------------------

out.stallMs = STALL_MS;
// Two bytes, then nothing: the request is let go once the window passes and
// the file asked for again, the two bytes skipped.
out.stalled = await run([
  { etag: '"v1"', chunks: ['aa', 'bb', 'cc'], stallAfter: 1 },
  { etag: '"v1"', chunks: ['aa', 'bb', 'cc'] },
], undefined, { stallMs: 40 });
// Slow, every chunk inside the window: never cut.
out.slowButAlive = await run([{ etag: '"v1"', chunks: ['aa', 'bb', 'cc', 'dd'], gapMs: 25 }],
  undefined, { stallMs: 80 });
// Silent on every try: fails once the retries are spent, each request let go.
out.alwaysStalls = await run([{ etag: '"v1"', chunks: ['aa', 'bb'], stallAfter: 1 }],
  undefined, { stallMs: 20 });
// Silent while a resume skips what was delivered: that request is let go too.
out.stalledResuming = await run([
  { etag: '"v1"', chunks: ['aa', 'bb', 'cc'], breakAfter: 2 },
  { etag: '"v1"', chunks: ['aa', 'bb', 'cc'], stallAfter: 1 },
  { etag: '"v1"', chunks: ['aa', 'bb', 'cc'] },
], undefined, { stallMs: 40 });
// The page held past the window (a long task from 5 to 100 ms) while the
// second chunk is on its way (at 120 ms): the timer fires 60 ms late, which is
// the page, not the network, and the wait starts over instead of cutting it.
out.pageHeld = await run([{ etag: '"v1"', chunks: ['aa', 'bb'], gapMs: 120 }],
  undefined, { stallMs: 40, holdAt: 5, holdMs: 95 });
// No validator: a live stream is never timed, however long it waits.
out.liveStreamWaits = await run([{ chunks: ['aa', 'bb'], gapMs: 60 }], undefined, { stallMs: 20 });

// --- the <img> route -------------------------------------------------------

class FakeImage {
  static outcomes = [];
  static made = 0;
  constructor() { this.listeners = {}; FakeImage.made += 1; }
  addEventListener(t, fn) { this.listeners[t] = fn; }
  removeEventListener(t) { delete this.listeners[t]; }
  set src(v) {
    this._src = v;
    const ok = FakeImage.outcomes.shift() ?? true;
    setTimeout(() => (ok ? this.listeners.load?.call(this) : this.listeners.error?.call(this, { type: 'error' })), 0);
  }
  get src() { return this._src; }
}

async function runImage(outcomes, probeStatus, url = 'https://x/t.png') {
  FakeImage.outcomes = [...outcomes];
  FakeImage.made = 0;
  const manager = { started: 0, ended: 0, errors: 0,
    resolveURL: u => u, itemStart() { this.started++; }, itemEnd() { this.ended++; }, itemError() { this.errors++; } };
  class ImageLoader { constructor() { this.manager = manager; this.crossOrigin = 'anonymous'; } }
  const cache = new Map();
  const Cache = { get: k => cache.get(k), add: (k, v) => cache.set(k, v) };
  const probes = [];
  patchImageLoader(ImageLoader, Cache, {
    createImage: () => new FakeImage(),
    probe: async u => { probes.push(u); return probeStatus; },
    wait: async () => {},
  });
  const result = await new Promise(resolve => {
    new ImageLoader().load(url, img => resolve({ loaded: img.src }), undefined, ev => resolve({ error: ev.type }));
  });
  return { ...result, images: FakeImage.made, probes: probes.length,
    started: manager.started, ended: manager.ended, errors: manager.errors };
}

out.imageRetried = await runImage([false, false, true], null);
out.image404 = await runImage([false], 404);
out.image503 = await runImage([false, true], 503);
out.imageAlwaysDown = await runImage([false, false, false, false, false], null);
out.imageData = await runImage([false], null, 'data:image/png;base64,AA==');

console.log(JSON.stringify(out));
