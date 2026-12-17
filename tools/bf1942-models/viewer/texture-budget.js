// A phone's colour textures: loaded a mip down, and their decoded copies let
// go once they are on the GPU (features/replay-performance, "A phone's
// memory").
//
// iOS holds a web page to a memory limit set by policy, not by the phone's
// RAM: 2048 MB for Safari's page process on an iPhone 17 Pro on iOS 26. A
// page over it is killed with no event first, and Safari reloads it, over
// and over, until "A problem repeatedly occurred" (WebKit bug 300782). The
// IOSurfaces and Metal resources Safari's GPU process makes for a page (its
// WebGL textures, and the bitmaps they were decoded into) are charged to the
// page's process (WebKit, 2024). A level's colour textures are most of what a
// replay holds. The 2026-12-05 report: on an iPhone 17 the Strasbourg Day Two
// replay "loads in a loop" and never plays. Its 64 terrain tiles are
// 1024 x 1024 where the original Strasbourg's are 512, and the page held
// 846 MiB of textures on the GPU for it, against 540 for Strasbourg and 239
// for Stalingrad.
//
// The mip. The phone profile already drew every colour map a mip down:
// TEXTURE QUALITY at 60 % keeps the sampler off the top mip
// (`texture-quality.js`, `replay-phone.js`). That mip is three quarters of a
// texture's bytes, so the phone paid for pixels it never drew. On a phone the
// top mip is now never made: a colour map's file is decoded straight to half
// its size, which is the mip the phone drew anyway, and `texture-quality.js`
// counts the dropped level among the mips it keeps the sampler off. The
// game's texture manager did the same at 60 %: it skipped the top mip of the
// textures it loaded (VID-5), to save video memory. The file is decoded to
// the smaller size in one step, so no full-size bitmap is ever made, and no
// more than `DECODE_SLOTS` decode at once: a level asks for hundreds of
// textures together, and each decode holds its pixels until it is done.
//
// The copy. three keeps a texture's decoded image after uploading it, to
// upload it again if it must (a lost context brought back, a second sampler
// on the same image, a texture marked for update), and Safari keeps an
// ImageBitmap's pixels in its GPU process beside the texture made from them:
// closing the 661 of Day Two's colour bitmaps that had been uploaded (127 MiB
// of pixels) took about 130 MB off WebKit's GPU process. So a small bitmap
// that has been uploaded, and that no upload has read for `RELEASE_IDLE_MS`,
// is closed, and its texture holds a `ReleasedImage` of the same size. Every
// WebGL context the page makes has its two image upload calls watched
// (`guardUploads`): an upload that meets a released image is put off, the
// file is fetched again (the browser keeps it a year) and decoded the same
// way, and the GL texture it was meant for is filled and its mips made.
// three's `<img>` route (an iPhone's Chrome or Firefox, which three takes for
// an old Safari) is made smaller after it loads, and its bitmap is let go and
// fetched again the same way, from the image's own address.
//
// The copies nothing draws. Every glb is parsed on its own, and each parse
// decodes every image it names, though the files are shared by address
// (`textures/<hash>.webp`): FHSW Europe's kits are 81 soldier glbs wearing
// the same uniforms, and Sector 318's replay held 2021 bitmaps (451 MiB) no
// upload had read, against 12 MiB on Day Two. So a file is decoded once
// while its bitmap lives, and every glb that names it holds that one. And a
// bitmap no upload has read for `UNDRAWN_MS` is let go as well: a uniform the
// level's skin paints over, a vehicle that has not come on yet, which is
// filled from the file when it does (a few frames untextured, the first time
// only). Not while a level loads (`holdUndrawn`): its warm-up uploads what it
// parsed long before, and would only fetch it all again.
//
// A tablet keeps the desktop's look (`replay-phone.js`: a tablet is not a
// phone), so its textures keep their size, but Safari on an iPad holds a page
// to a limit just as on an iPhone. Its decoded bitmaps are let go the same
// way, the files decoded whole (`setLoadMipDrop(0, { release: true })`).
//
// Only a map page sets a budget (`setLoadMipDrop`); with none set, every glb
// loads as it always did. Nothing here imports three, so the node harness
// drives it as it is.

/** The most mips a page may drop at load. */
export const MAX_LOAD_MIP_DROP = 2;

/** A texture whose longer side is this many pixels or fewer is left whole:
 *  it holds a few kilobytes, and halving it saves nothing worth its look. */
export const KEEP_SIDE = 64;

/** Decodes of droppable images in flight at once. */
export const DECODE_SLOTS = 4;

/** How long a small bitmap is kept after the last upload that read it. A
 *  level's warm-up uploads every sampler of an image in one go, and a model
 *  that arrives later uploads its own on the frame that first draws it, so
 *  this only has to outlast that; an upload after it is filled from the file
 *  again. Short, because a level's bitmaps all wait out this time together,
 *  just as the first frames compile their shaders: on Day Two the 5 s it once
 *  was put the page's peak right there. */
export const RELEASE_IDLE_MS = 1000;

/** How long a bitmap no upload has read is kept, counted from when it was
 *  made or, if later, from when the last level load ended: what the replay
 *  draws at its start is drawn by then, and what comes on later waits a few
 *  frames for its file. */
export const UNDRAWN_MS = 15000;

/** The longest a level load holds the unread bitmaps (`holdUndrawn`): one
 *  that never settles (a load given up on) does not keep them all for good. */
export const MAX_HOLD_MS = 600000;

/** Times a released image's file is fetched again before its texture is
 *  given up on, and the wait before each retry. */
export const REFILL_TRIES = 3;
export const REFILL_RETRY_MS = 2000;

let drop = 0;
let follow = false;

/** Set how many top mips this page's glTF colour maps load without, from
 *  the next glb parsed on, and whether their decoded bitmaps are let go once
 *  the GPU has them: always with a drop, and with none where `release` asks
 *  (a tablet). With either, every WebGL context the page makes from now on
 *  is watched (`guardEveryContext`). Returns the drop set (0 to
 *  MAX_LOAD_MIP_DROP). */
export function setLoadMipDrop(n, { release = false } = {}) {
  const k = Math.trunc(Number(n));
  drop = Number.isFinite(k) ? Math.max(0, Math.min(MAX_LOAD_MIP_DROP, k)) : 0;
  follow = drop > 0 || release === true;
  if (follow) guardEveryContext();
  return drop;
}

/** How many top mips this page's glTF colour maps load without. */
export function loadMipDrop() {
  return drop;
}

/** Whether this page lets go of its glTF colour maps' decoded bitmaps. */
export function releasesDecoded() {
  return follow;
}

/** glTF sampler min filters that read mips (NEAREST_MIPMAP_NEAREST ..
 *  LINEAR_MIPMAP_LINEAR); the GL enums are the same numbers. A sampler that
 *  names none mips: three's default. */
const MIPMAP_MIN_FILTERS = new Set([9984, 9985, 9986, 9987]);

/** The image a glTF texture draws: the WebP or AVIF one where it names one,
 *  else its plain source. */
const sourceOf = def => def?.extensions?.EXT_texture_webp?.source
  ?? def?.extensions?.EXT_texture_avif?.source
  ?? def?.source;

/** Every texture reference a material makes outside its colour map: a
 *  `{ index }` in any slot or extension. */
function otherSlots(material) {
  const out = [];
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    if (Number.isInteger(value.index)) { out.push(value.index); return; }
    for (const child of Object.values(value)) visit(child);
  };
  visit(material?.pbrMetallicRoughness?.metallicRoughnessTexture);
  for (const [key, value] of Object.entries(material ?? {})) {
    if (key === 'pbrMetallicRoughness' || key === 'extras') continue;
    visit(value);
  }
  return out;
}

/**
 * The image sources of a glTF `json` that may load a mip down: those whose
 * every texture is some material's colour map (`baseColorTexture`) and reads
 * mips. That is the texture `texture-quality.js` keeps the sampler off the
 * top mip of, and the sampler is the GL texture's, so a slot that shares the
 * colour map's texture (a tree's branches, lit by their own colour map as an
 * emissive one) rides along with it. A source any other texture draws (a
 * normal map, a texture no material names, one with a sampler that has no
 * mips, a compressed one) keeps its full size.
 */
export function droppableSources(json) {
  const textures = json?.textures ?? [];
  const samplers = json?.samplers ?? [];
  const colour = new Set();
  for (const material of json?.materials ?? []) {
    const index = material?.pbrMetallicRoughness?.baseColorTexture?.index;
    if (Number.isInteger(index)) colour.add(index);
  }
  const keep = new Set();
  const take = new Set();
  textures.forEach((def, index) => {
    const source = sourceOf(def);
    if (!Number.isInteger(source)) return;
    const minFilter = samplers[def?.sampler]?.minFilter;
    const mips = minFilter === undefined || MIPMAP_MIN_FILTERS.has(minFilter);
    const compressed = !!def?.extensions?.KHR_texture_basisu;
    if (colour.has(index) && mips && !compressed) take.add(source);
    else keep.add(source);
  });
  // A texture a material reaches outside its colour map, if it is no colour
  // map anywhere, is drawn at its full size: keep its image whole.
  for (const material of json?.materials ?? []) {
    for (const index of otherSlots(material)) {
      if (colour.has(index)) continue;
      const source = sourceOf(textures[index]);
      if (Number.isInteger(source)) keep.add(source);
    }
  }
  return new Set([...take].filter(source => !keep.has(source)));
}

/** `{ width, height, dropped }`: an image `n` mips down, each side halved
 *  while the longer one is above `KEEP_SIDE`. `dropped` is how many were. */
export function droppedSize(width, height, n, keepSide = KEEP_SIDE) {
  let w = Math.trunc(width) || 0;
  let h = Math.trunc(height) || 0;
  let dropped = 0;
  while (dropped < n && w > 0 && h > 0 && Math.max(w, h) > keepSide) {
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
    dropped++;
  }
  return { width: w, height: h, dropped };
}

const u24 = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32be = (b, i) => ((b[i] << 24) >>> 0) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);

/** An image file's pixel size from its first 30 bytes: WebP (lossy, lossless
 *  or extended) or PNG. Null for anything else, or too few bytes. */
export function imageSizeOf(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? []);
  const tag = (i, s) => s.split('').every((c, k) => b[i + k] === c.charCodeAt(0));
  if (b.length >= 30 && tag(0, 'RIFF') && tag(8, 'WEBP')) {
    if (tag(12, 'VP8X')) return { width: 1 + u24(b, 24), height: 1 + u24(b, 27) };
    if (tag(12, 'VP8L') && b[20] === 0x2f) {
      const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (tag(12, 'VP8 ') && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
      return { width: (b[26] | (b[27] << 8)) & 0x3fff, height: (b[28] | (b[29] << 8)) & 0x3fff };
    }
    return null;
  }
  if (b.length >= 24 && b[0] === 0x89 && tag(1, 'PNG') && tag(12, 'IHDR')) {
    return { width: u32be(b, 16), height: u32be(b, 20) };
  }
  return null;
}

/** `run(task)`: `task()` once one of `slots` is free; resolves with its
 *  answer. */
export function createSlots(slots) {
  let busy = 0;
  const waiting = [];
  const next = () => {
    while (busy < slots && waiting.length) {
      const { task, resolve, reject } = waiting.shift();
      busy++;
      Promise.resolve().then(task).then(resolve, reject).finally(() => { busy--; next(); });
    }
  };
  return {
    run: task => new Promise((resolve, reject) => { waiting.push({ task, resolve, reject }); next(); }),
    get busy() { return busy; },
    get waiting() { return waiting.length; },
  };
}

const decodes = createSlots(DECODE_SLOTS);

/** How many mips each bitmap the small loader made was dropped by. */
const droppedBy = new WeakMap();

/** Where each bitmap the small loader made came from: `{ url, init }`, the
 *  request that fetches its file again. */
const fetchedFrom = new WeakMap();

/** The page's live small bitmaps by file (`shareKey`): `{ decoding, bitmap }`,
 *  `bitmap` once decoded. A file asked for again while its bitmap lives is
 *  that bitmap; the releaser takes an entry out as it lets the bitmap go. */
const sharedBitmaps = new Map();

/** The key a file's small bitmap is shared under: its address and its drop. */
const shareKey = (url, n) => `${n}|${url}`;

/** The live bitmap `shared` holds for `key`, or null: one decoded and not let
 *  go (the releaser takes a released one out, so this is a check, not the
 *  rule). */
function liveShared(shared, key) {
  const entry = shared?.get(key);
  return entry?.bitmap && !entry.closed ? entry.bitmap : null;
}

/** What `createImageBitmap` is handed for a texture: the raw bytes, as
 *  three's own glTF route asks. */
const BITMAP_OPTIONS = Object.freeze({ premultiplyAlpha: 'none', colorSpaceConversion: 'none' });

/** An image's pixel size: a bitmap's, a canvas's, or a loaded `<img>`'s. */
function sizeOf(image) {
  const width = image?.naturalWidth || image?.videoWidth || image?.width || 0;
  const height = image?.naturalHeight || image?.videoHeight || image?.height || 0;
  return { width, height };
}

/**
 * A blob decoded `n` mips down in one step: the file's header gives its size,
 * and `createImageBitmap` is asked for the smaller one, so no full-size
 * bitmap is made. A file whose size the header does not tell, or a browser
 * that hands back another size than asked, is decoded whole and then made
 * smaller (`shrinkBitmap`). `make` is `createImageBitmap` (the harness's stub).
 */
export async function decodeSmall(blob, n, make = globalThis.createImageBitmap) {
  if (!n) return make(blob, BITMAP_OPTIONS);
  const head = imageSizeOf(new Uint8Array(await blob.slice(0, 30).arrayBuffer()));
  const size = head ? droppedSize(head.width, head.height, n) : null;
  if (size && !size.dropped) return make(blob, BITMAP_OPTIONS);
  if (size) {
    const small = await make(blob, {
      ...BITMAP_OPTIONS, resizeWidth: size.width, resizeHeight: size.height, resizeQuality: 'high',
    });
    if (small.width === size.width && small.height === size.height) {
      droppedBy.set(small, size.dropped);
      return small;
    }
    return shrinkBitmap(small, n, make);
  }
  return shrinkBitmap(await make(blob, BITMAP_OPTIONS), n, make);
}

/** `image` `n` mips down as a new bitmap, `image` closed when it was one; or
 *  `image` itself when it cannot be made smaller. */
async function shrinkBitmap(image, n, make) {
  const { width, height } = sizeOf(image);
  const size = droppedSize(width, height, n);
  if (!size.dropped || typeof make !== 'function') return image;
  let small = null;
  try {
    small = await make(image, {
      ...BITMAP_OPTIONS, resizeWidth: size.width, resizeHeight: size.height, resizeQuality: 'high',
    });
  } catch {
    return image;
  }
  if (!small || small.width !== size.width || small.height !== size.height) {
    small?.close?.();
    return image;
  }
  // The full-size bitmap is what the drop saves: free it now, not when the
  // collector gets to it. An `<img>` has nothing to close.
  if (typeof image.close === 'function') image.close();
  droppedBy.set(small, size.dropped);
  return small;
}

/**
 * `texture` with its image `n` mips down, the full one closed; `texture.
 * userData.mipsDropped` says how many. A texture whose image cannot be made
 * smaller here (no `createImageBitmap`, one that ignores the size asked for,
 * a compressed or data texture) is returned as it came, `mipsDropped` 0.
 * An image the small loader already made smaller is only marked.
 */
export async function shrinkTexture(texture, n, make = globalThis.createImageBitmap) {
  const image = texture?.image;
  if (!texture || texture.isCompressedTexture || texture.isDataTexture || !image || image.data) return texture;
  const already = droppedBy.get(image);
  if (already) {
    texture.userData.mipsDropped = already;
    return texture;
  }
  const small = await shrinkBitmap(image, n, make);
  if (small === image) return texture;
  texture.image = small;
  texture.userData.mipsDropped = droppedBy.get(small) ?? 0;
  texture.needsUpdate = true;
  return texture;
}

/** The request a texture's file is fetched with: three's ImageBitmapLoader's
 *  credentials for its `crossOrigin`, and its headers. */
const requestInit = (crossOrigin, requestHeader) => ({
  credentials: crossOrigin === 'anonymous' ? 'same-origin' : 'include',
  headers: requestHeader,
});

/** `url` fetched with `init` and decoded `n` mips down, in a decode slot: a
 *  slot bounds the full-size bitmaps a drop makes on its way down, and a file
 *  decoded whole makes none, so it waits for no slot. */
async function fetchSmall(url, init, n, { fetcher, make, slots = decodes } = {}) {
  const res = await (fetcher ?? globalThis.fetch)(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const blob = await res.blob();
  const decode = () => decodeSmall(blob, n, make ?? globalThis.createImageBitmap);
  return n ? slots.run(decode) : decode();
}

/**
 * The image loader a droppable source is fetched with in place of three's
 * ImageBitmapLoader: the same request (the manager's URL, its credentials
 * and headers, the page's retrying `fetch`), the same bookkeeping on the
 * manager, and the file decoded small (`decodeSmall`) in a decode slot. Each
 * bitmap remembers its request, so it can be let go and made again. A file
 * already decoding, or decoded and not let go, is not decoded again: every
 * glb that names it gets the one bitmap (`shared`, the page's own by
 * default).
 */
export function smallImageLoader(manager, n, {
  crossOrigin = 'anonymous', requestHeader = {}, make, fetcher, shared = sharedBitmaps,
} = {}) {
  return {
    isImageBitmapLoader: true,
    load(url, onLoad, onProgress, onError) {
      const resolved = manager.resolveURL(url ?? '');
      const init = requestInit(crossOrigin, requestHeader);
      const key = shareKey(resolved, n);
      manager.itemStart(resolved);
      let entry = shared.get(key);
      if (!entry || entry.closed) {
        entry = { decoding: null, bitmap: null, closed: false };
        entry.decoding = fetchSmall(resolved, init, n, { fetcher, make }).then(bitmap => {
          fetchedFrom.set(bitmap, { url: resolved, init });
          entry.bitmap = bitmap;
          return bitmap;
        });
        shared.set(key, entry);
        // A failed file is asked for afresh next time.
        entry.decoding.catch(() => { if (shared.get(key) === entry) shared.delete(key); });
      }
      entry.decoding
        .then(bitmap => {
          onLoad?.(bitmap);
          manager.itemEnd(resolved);
        })
        .catch(error => {
          onError?.(error);
          manager.itemError(resolved);
          manager.itemEnd(resolved);
        });
    },
  };
}

/** A released image in a texture: the size three allocates its GL texture
 *  by, and nothing to draw. An upload that meets one is put off until the
 *  file is decoded again (`guardUploads`). */
export class ReleasedImage {
  constructor(width, height) {
    this.width = width;
    this.height = height;
  }
}

/**
 * The bitmaps a page lets go of, and the watch on its WebGL contexts that
 * makes them again. `track(source, bitmap, request)` follows a three
 * `Source` holding a small bitmap (several sources may hold one: every glb
 * that names a file); `guard(gl)` watches a context's `texImage2D` and
 * `texSubImage2D`. An upload that reads a followed bitmap keeps it `idleMs`
 * more; when none has, it is closed and its sources hold a `ReleasedImage`.
 * One no upload has read is let go the same way `undrawnMs` after it was
 * followed, or after the last `hold` ended if that is later, and never while
 * one is on (for `maxHoldMs` at most). An upload that meets a released image
 * is put off: the file is fetched and decoded again, every GL texture it was
 * put off for is filled (and its mips made, where its sampler reads them) on
 * the context that asked, and the new bitmap goes back in the sources to be
 * let go in its turn. `now`, `timers`, `fetcher`, `make` and `shared` (the live bitmaps by
 * file, `smallImageLoader`'s) are injectable for the node harness.
 */
export function createReleaser({
  idleMs = RELEASE_IDLE_MS,
  undrawnMs = UNDRAWN_MS,
  maxHoldMs = MAX_HOLD_MS,
  tries = REFILL_TRIES,
  retryMs = REFILL_RETRY_MS,
  now = () => globalThis.performance?.now?.() ?? Date.now(),
  timers = globalThis,
  fetcher,
  make,
  slots = decodes,
  shared = sharedBitmaps,
  log = console,
} = {}) {
  const records = new WeakMap();   // bitmap or ReleasedImage -> its record
  const armed = new Set();         // records whose bitmap an upload has read
  const unread = new Set();        // records whose bitmap none has yet
  const guards = new WeakMap();    // context -> its original upload calls
  let timer = null;
  let due = Infinity;              // when `timer` wakes
  let holds = 0;                   // level loads on now
  let heldUntil = -Infinity;       // when the last one ended
  const stats = {
    tracked: 0, shared: 0, released: 0, releasedBytes: 0, undrawn: 0,
    deferred: 0, refills: 0, filled: 0, failed: 0,
  };

  function track(source, bitmap, { url, init, n } = {}) {
    if (!source || !bitmap || typeof bitmap.close !== 'function' || !url) return null;
    // A blob: or data: URL is gone once its glb is parsed.
    if (/^(blob|data):/i.test(url)) return null;
    const known = records.get(bitmap);
    if (known) {
      if (known.image === bitmap && !known.sources.has(source)) {
        known.sources.add(source);
        stats.shared++;
      }
      return known;
    }
    const record = {
      sources: new Set([source]), url, init, n,
      image: bitmap,
      stand: new ReleasedImage(bitmap.width, bitmap.height),
      born: now(),
      last: 0,
      pending: [],
      refill: null,
    };
    records.set(bitmap, record);
    records.set(record.stand, record);
    unread.add(record);
    stats.tracked++;
    if (!holds) wakeBy(Math.max(record.born, heldUntil) + undrawnMs);
    return record;
  }

  /** When the soonest release is due: a read bitmap `idleMs` after its last
   *  upload, an unread one `undrawnMs` after it was followed or the last
   *  hold ended (none while one is on). */
  function nextDue() {
    let next = Infinity;
    for (const record of armed) next = Math.min(next, record.last + idleMs);
    if (!holds) {
      for (const record of unread) next = Math.min(next, Math.max(record.born, heldUntil) + undrawnMs);
    }
    return next;
  }

  /** Wake at `at` to sweep, unless already waking sooner. */
  function wakeBy(at) {
    if (!(at < Infinity) || (timer !== null && due <= at)) return;
    if (timer !== null) timers.clearTimeout?.(timer);
    due = at;
    timer = timers.setTimeout(sweep, Math.max(0, at - now()));
    timer?.unref?.();
  }

  /** Let go of every bitmap no upload has read for `idleMs`, and of every
   *  one none has read at all for `undrawnMs`. */
  function sweep() {
    timer = null;
    due = Infinity;
    const t = now();
    for (const record of [...armed]) {
      if (t - record.last < idleMs) continue;
      armed.delete(record);
      release(record);
    }
    if (!holds) {
      for (const record of [...unread]) {
        if (t - Math.max(record.born, heldUntil) < undrawnMs) continue;
        unread.delete(record);
        if (release(record)) stats.undrawn++;
      }
    }
    wakeBy(nextDue());
  }

  /** Hold off letting go of unread bitmaps until `promise` settles, or
   *  `maxHoldMs` has passed: a level load, whose warm-up uploads what it
   *  parsed long before. */
  function hold(promise) {
    holds++;
    let over = false;
    const done = () => {
      if (over) return;
      over = true;
      holds--;
      if (holds) return;
      heldUntil = now();
      wakeBy(nextDue());
    };
    Promise.resolve(promise).then(done, done);
    // Node's timers would keep a harness alive for it; a browser's are ids.
    timers.setTimeout(done, maxHoldMs)?.unref?.();
  }

  /** Close `record`'s bitmap and put its stand in every source that still
   *  holds it. True if it was closed. */
  function release(record) {
    const { image } = record;
    if (!image) return false;
    record.image = null;
    records.delete(image);
    const key = shareKey(record.url, record.n);
    const entry = shared?.get(key);
    if (entry?.bitmap === image) {
      entry.closed = true;
      shared.delete(key);
    }
    let held = false;
    for (const source of record.sources) {
      if (source.data === image) {
        source.data = record.stand;
        held = true;
      } else {
        // The page gave this one another image: that one is not ours.
        record.sources.delete(source);
      }
    }
    if (!held) return false;
    stats.released++;
    stats.releasedBytes += image.width * image.height * 4;
    image.close();
    return true;
  }

  /** An upload read `image`: keep it `idleMs` more. */
  function touched(image) {
    const record = records.get(image);
    if (!record || record.image !== image) return;
    record.last = now();
    unread.delete(record);
    armed.add(record);
    wakeBy(record.last + idleMs);
  }

  /** `name(...args)` on `gl` met a released image: fill the GL texture it
   *  was for once the file is decoded again. A glTF image is a 2D one. */
  function defer(gl, name, args) {
    const record = records.get(args[args.length - 1]);
    if (!record) return;
    const tex = args[0] === gl.TEXTURE_2D ? gl.getParameter(gl.TEXTURE_BINDING_2D) : null;
    if (!tex) {
      stats.failed++;
      return;
    }
    record.pending.push({ gl, name, args: [...args], tex });
    stats.deferred++;
    // Static side views (such as a paused Range review) need one repaint
    // once this image's textures have actually reached their contexts.
    record.stand.whenReady = refill(record);
  }

  function refill(record) {
    if (record.refill) return record.refill;
    stats.refills++;
    const attempt = async () => {
      for (let i = 0; ; i++) {
        try {
          return await fetchSmall(record.url, record.init, record.n, { fetcher, make, slots });
        } catch (error) {
          if (i + 1 >= tries) throw error;
          await new Promise(resolve => timers.setTimeout(resolve, retryMs));
        }
      }
    };
    record.refill = attempt().then(bitmap => {
      record.stand.whenReady = record.refill = null;
      const pending = record.pending.splice(0);
      const { width, height } = record.stand;
      const waiting = [...record.sources].filter(source => source.data === record.stand);
      // Another size than the GL texture was allocated by (the file changed
      // under its URL), or every source given another image meanwhile:
      // nothing to fill.
      if (bitmap.width !== width || bitmap.height !== height || !waiting.length) {
        bitmap.close?.();
        if (waiting.length) stats.failed += pending.length;
        return;
      }
      for (const job of pending) {
        if (fill(job, bitmap)) stats.filled++;
      }
      for (const source of waiting) source.data = bitmap;
      record.sources = new Set(waiting);
      record.image = bitmap;
      records.set(bitmap, record);
      fetchedFrom.set(bitmap, { url: record.url, init: record.init });
      // A glb that names the file from now on shares this one.
      const key = shareKey(record.url, record.n);
      if (shared && !liveShared(shared, key)) {
        shared.set(key, { decoding: Promise.resolve(bitmap), bitmap, closed: false });
      }
      touched(bitmap);
    }, error => {
      record.stand.whenReady = record.refill = null;
      stats.failed += record.pending.splice(0).length;
      log?.warn?.(`[texture-budget] could not load ${record.url} again: ${error?.message ?? error}`);
    });
    return record.refill;
  }

  /** The put-off upload `job` made with `bitmap`, on the GL texture it was
   *  for, the context's binding and unpack state left as they were. */
  function fill({ gl, name, args, tex }, bitmap) {
    if (gl.isContextLost?.() || !gl.isTexture?.(tex)) return false;
    const upload = guards.get(gl)?.[name];
    if (!upload) return false;
    const prev = gl.getParameter(gl.TEXTURE_BINDING_2D);
    // WebGL 2 reads a TexImageSource through these: a row length or skip
    // left set would cut a different rectangle out of the bitmap.
    const unpack = typeof gl.UNPACK_ROW_LENGTH === 'number'
      ? [gl.UNPACK_ROW_LENGTH, gl.UNPACK_SKIP_PIXELS, gl.UNPACK_SKIP_ROWS] : [];
    const saved = unpack.map(p => gl.getParameter(p));
    unpack.forEach(p => gl.pixelStorei(p, 0));
    gl.bindTexture(gl.TEXTURE_2D, tex);
    let ok = true;
    try {
      upload.apply(gl, [...args.slice(0, -1), bitmap]);
      if (MIPMAP_MIN_FILTERS.has(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER))) {
        gl.generateMipmap(gl.TEXTURE_2D);
      }
    } catch {
      ok = false;
    }
    gl.bindTexture(gl.TEXTURE_2D, prev);
    unpack.forEach((p, i) => gl.pixelStorei(p, saved[i]));
    return ok;
  }

  function guard(gl) {
    if (!gl || typeof gl.texImage2D !== 'function' || typeof gl.texSubImage2D !== 'function') return null;
    if (guards.has(gl)) return guards.get(gl);
    const original = { texImage2D: gl.texImage2D, texSubImage2D: gl.texSubImage2D };
    guards.set(gl, original);
    for (const name of Object.keys(original)) {
      gl[name] = function (...args) {
        const image = args[args.length - 1];
        if (image instanceof ReleasedImage) {
          defer(gl, name, args);
          return undefined;
        }
        const out = original[name].apply(gl, args);
        if (image && typeof image === 'object' && records.has(image)) touched(image);
        return out;
      };
    }
    return original;
  }

  return { track, guard, hold, sweep, stats, records };
}

const releaser = createReleaser();

/** Watch `gl`'s image uploads for the page's released bitmaps (see
 *  `createReleaser`). Idempotent; null for anything but a WebGL context. */
export function guardUploads(gl) {
  return releaser.guard(gl);
}

/** What the page's releaser has done: bitmaps followed, sources that shared
 *  one, bitmaps released (and their bytes, and how many no upload had read),
 *  uploads put off, files fetched again, textures filled, failures. */
export function releaseStats() {
  return { ...releaser.stats };
}

/** Keep the page's unread bitmaps until `promise` settles (`createReleaser`
 *  `hold`): a level load, which uploads what it parsed only at its end. A
 *  page that lets go of none follows none, and nothing is held. */
export function holdUndrawn(promise) {
  if (follow) releaser.hold(promise);
}

/** Watch every WebGL context made from now on (`guardUploads`): three makes
 *  the page's, and a side view (the dogfight theatre) its own, and either may
 *  upload an image the page let go of. */
export function guardEveryContext() {
  const proto = globalThis.HTMLCanvasElement?.prototype;
  if (!proto || typeof proto.getContext !== 'function' || proto.getContext.bfUploadGuard) return;
  const getContext = proto.getContext;
  const watched = function (kind, ...rest) {
    const context = getContext.call(this, kind, ...rest);
    if (context && /^(webgl2?|experimental-webgl)$/.test(kind)) guardUploads(context);
    return context;
  };
  watched.bfUploadGuard = true;
  proto.getContext = watched;
}

/**
 * The GLTFLoader plugin (`glb-loader.js` registers it): with a drop set, a
 * droppable source (`droppableSources`) is fetched with `smallImageLoader`
 * where three would have used its own ImageBitmapLoader, or made smaller
 * after it loads where three took another route (an `<img>` on an old
 * Safari). The parser caches one promise an image and clones its texture for
 * every later use; that promise is the marked one, so every clone shares the
 * small image and carries `mipsDropped`. A bitmap the small loader made is
 * followed (`createReleaser`), to be let go once it is on the GPU.
 */
export class LoadMipDrop {
  constructor(parser) {
    this.parser = parser;
    this.name = 'BFSTATS_load_mip_drop';
    const n = drop;
    if (!follow || typeof globalThis.createImageBitmap !== 'function') return;
    const sources = droppableSources(parser?.json);
    if (!sources.size || typeof parser.loadImageSource !== 'function') return;
    const stock = parser.textureLoader;
    const small = stock?.isImageBitmapLoader
      ? smallImageLoader(parser.options.manager, n, {
        crossOrigin: stock.crossOrigin, requestHeader: stock.requestHeader,
      })
      : null;
    const load = parser.loadImageSource.bind(parser);
    parser.loadImageSource = (sourceIndex, loader) => {
      if (!sources.has(sourceIndex) || parser.sourceCache?.[sourceIndex] !== undefined) {
        return load(sourceIndex, loader);
      }
      // Only three's own loader is swapped: a handler the page registered
      // for some files (none today) keeps them.
      const smaller = load(sourceIndex, small && loader === stock ? small : loader)
        .then(async texture => {
          // three's `<img>` route (an iPhone's Chrome or Firefox, which three
          // reads as an old Safari): the file's address is the image's own.
          const img = texture.image;
          const own = !small && typeof img?.src === 'string'
            ? { url: img.src, init: requestInit(img.crossOrigin ?? 'anonymous', {}) } : null;
          // Another glb's live bitmap of the same file is this one's too,
          // where the image is one to make smaller.
          const { width, height } = sizeOf(img);
          const key = own && droppedSize(width, height, n).dropped ? shareKey(own.url, n) : null;
          const twin = key ? liveShared(sharedBitmaps, key) : null;
          if (twin) {
            texture.image = twin;
            texture.userData.mipsDropped = droppedBy.get(twin) ?? 0;
            texture.needsUpdate = true;
          } else {
            await shrinkTexture(texture, n);
            if (key && texture.image !== img && !liveShared(sharedBitmaps, key)) {
              sharedBitmaps.set(key, { decoding: Promise.resolve(texture.image), bitmap: texture.image, closed: false });
            }
          }
          const from = fetchedFrom.get(texture.image) ?? (texture.image !== img ? own : null);
          if (from) releaser.track(texture.source, texture.image, { ...from, n });
          return texture;
        });
      parser.sourceCache[sourceIndex] = smaller;
      return smaller;
    };
  }
}
