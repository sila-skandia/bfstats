// `viewer/hud-sprites.js` under node: the sprite pack's loader with a
// stand-in image whose loads finish when the harness says. Prints one JSON
// object for test_hud_sprites.py.
import { HUD_SPRITE_LOADS, createSpriteLoader } from '../viewer/hud-sprites.js';

/** Images made, by address, each finished by `land(url)` or `fail(url)`. */
function imageStandIn() {
  const made = [];
  const byUrl = new Map();
  class FakeImage {
    constructor() {
      this.onload = null;
      this.onerror = null;
      this._src = '';
      made.push(this);
    }
    set src(url) {
      this._src = url;
      byUrl.set(url, this);
    }
    get src() { return this._src; }
  }
  const settle = (url, ok) => {
    const img = byUrl.get(url);
    if (!img) throw new Error(`no image for ${url}`);
    byUrl.delete(url);
    (ok ? img.onload : img.onerror)?.();
  };
  return {
    makeImage: () => new FakeImage(),
    made,
    open: () => [...byUrl.keys()],
    land: url => settle(url, true),
    fail: url => settle(url, false),
    landAll() {
      for (let guard = 0; byUrl.size && guard < 100000; guard++) settle(byUrl.keys().next().value, true);
    },
  };
}

function makePack() {
  return { sprites: new Map(), known: null, failed: new Set() };
}

const manifestOf = n => Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${i}`, { file: `s${i}.png` }]));
const url = entry => `/hud/${entry.file}`;
const out = { constants: { HUD_SPRITE_LOADS } };

// --- a desktop: the whole pack, eight at a time, what a screen waits on first
{
  const images = imageStandIn();
  const pack = makePack();
  const loaded = [];
  let most = 0;
  const loader = createSpriteLoader(pack, {
    url, makeImage: images.makeImage,
    onLoad: (name, wanted) => loaded.push([name, wanted]),
  });
  const beforeManifest = { known: pack.known, open: images.open().length };
  loader.want(['s30']);
  loader.setManifest(manifestOf(40));
  const firstWave = images.open();
  // Asked for while the first eight load: next in line.
  loader.want(['s25']);
  images.land(firstWave[0]);
  const afterOne = images.open();
  for (let guard = 0; images.open().length && guard < 1000; guard++) {
    most = Math.max(most, images.open().length);
    images.land(images.open()[0]);
  }
  out.desktop = {
    beforeManifest,
    firstWave,
    knownSize: pack.known.size,
    nextAfterOne: afterOne.filter(u => !firstWave.includes(u)),
    most,
    loaded: pack.sprites.size,
    made: images.made.length,
    wantedFlags: loaded.filter(([, w]) => w).map(([n]) => n),
    plainMap: pack.sprites.constructor === Map,
    missLoadsNothing: (() => { pack.sprites.get('nope'); return images.made.length; })(),
  };
}

// --- a phone: nothing until a surface asks, then only that
{
  const images = imageStandIn();
  const pack = makePack();
  const loaded = [];
  const loader = createSpriteLoader(pack, {
    url, makeImage: images.makeImage, lazy: true,
    transform: (name, img) => (name === 's3' ? { tinted: img.src } : img),
    onLoad: (name, wanted) => loaded.push([name, wanted]),
  });
  // A surface asks before the manifest is read.
  const early = loader.sprite('s1');
  loader.setManifest(manifestOf(4000));
  const afterManifest = images.open();
  images.landAll();
  const s1 = loader.sprite('s1');
  // Every way a surface reads the pack asks for what it has not got.
  const viaGet = pack.sprites.get('s2');
  const viaPending = loader.pending('s3');
  const viaSprite = loader.sprite('s4');
  const asked = images.open();
  // Asked again while on its way: one load.
  loader.sprite('s2');
  pack.sprites.get('s2');
  const askedTwice = images.open();
  // A name the manifest does not list is never fetched.
  loader.sprite('not-in-pack');
  const unknown = images.open().filter(u => u.includes('not-in-pack'));
  images.landAll();
  // Twenty asked at once: eight load, the rest wait.
  for (let i = 100; i < 120; i++) loader.sprite(`s${i}`);
  const burst = { open: images.open().length, loading: loader.loading() };
  images.landAll();
  // A failed one is not asked for again.
  loader.sprite('s200');
  images.fail(images.open()[0]);
  loader.sprite('s200');
  pack.sprites.get('s200');
  const failedAgain = images.open().length;
  out.phone = {
    early,
    afterManifest,
    s1Loaded: !!s1,
    viaGet: viaGet ?? null,
    viaPending,
    viaSprite,
    asked,
    askedTwice,
    unknown,
    burst,
    failed: pack.failed.has('s200'),
    failedAgain,
    transformed: pack.sprites.has('s3') ? Map.prototype.get.call(pack.sprites, 's3') : null,
    loaded: pack.sprites.size,
    made: images.made.length,
    allWanted: loaded.every(([, w]) => w),
    has: [pack.sprites.has('s1'), pack.sprites.has('s5')],
    knownSize: pack.known.size,
  };
}

// --- a pack that could not be read: nothing loads, every name is missing
{
  const images = imageStandIn();
  const pack = makePack();
  const loader = createSpriteLoader(pack, { url, makeImage: images.makeImage, lazy: true });
  loader.sprite('s1');
  loader.setManifest(null);
  out.noManifest = { known: [...pack.known], made: images.made.length, pending: loader.pending('s1') };
}

console.log(JSON.stringify(out));
