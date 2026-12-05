// The HUD's sprite pack, loaded a few files at a time: on a desktop all of
// it, in the order the manifest lists it with what a screen waits on first;
// on a phone or a tablet only what a surface asks for (features/replay-
// performance, "A phone's memory").
//
// A mod's pack is thousands of pictures: FHSW Europe's is 4,365 files,
// 80 MiB, and FHSW's 3,760. A replay draws a few dozen of them (the HUD's
// own, the kill feed's weapons, the map's marks), but every one loaded is
// an image the page holds, its file in the browser's memory and its pixels
// once drawn, all of it held against an iPhone's page by the same limit as
// the level; on a phone's data plan it is 80 MB besides. So a phone or a
// tablet asks for a sprite the first time a surface does: `sprite(name)`,
// the pack's `sprites.get(name)` and `pending(name)` all ask. A surface
// that finds no picture already draws without one and tries again on its
// next paint (the map's marks fall back to a dot, the HUD's leaf waits),
// and the HUD repaints as each lands, so a sprite is there a moment after
// it is first wanted.

/** HUD sprites loading at once; the rest wait their turn. */
export const HUD_SPRITE_LOADS = 8;

/** A Map whose `get` asks for what it has not got (a phone's pack). `has`,
 *  `size` and the rest are a Map's: what has loaded. */
class AskingMap extends Map {
  constructor(ask) {
    super();
    this.ask = ask;
  }

  get(name) {
    const value = super.get(name);
    if (value === undefined) this.ask(name);
    return value;
  }
}

/**
 * The loader for `pack` (`hud-feed.js` `hudPack`): it fills `pack.sprites`
 * (by name) and `pack.failed`, sets `pack.known` once the manifest is read
 * (`setManifest`), and gives the pack `want(names)`, which puts what a
 * screen waits on first. `url(entry)` is a sprite file's address, `makeImage`
 * makes the `<img>` (a stand-in under node), `transform(name, img)` what is
 * stored for it, `onLoad(name)` and `onError(name)` what follows. `lazy`
 * loads only what is asked for.
 * Returns `{ setManifest, want, sprite, pending, loading }`.
 */
export function createSpriteLoader(pack, {
  url,
  makeImage = () => new Image(),
  transform = (_name, img) => img,
  onLoad = () => {},
  onError = () => {},
  loads = HUD_SPRITE_LOADS,
  lazy = false,
} = {}) {
  // Sprites a screen is waiting on: moved to the head of the queue, and on
  // a phone the only ones loaded.
  const wanted = new Set();
  const queue = [];
  const queued = new Set();        // in the queue or loading
  let entries = null;              // name -> the manifest's entry
  let inFlight = 0;

  if (lazy) pack.sprites = new AskingMap(name => ask(name));

  function pump() {
    while (inFlight < loads && queue.length) {
      const [name, entry] = queue.shift();
      inFlight++;
      load(name, entry);
    }
  }

  function load(name, entry) {
    const img = makeImage();
    img.onload = () => {
      inFlight--;
      queued.delete(name);
      pack.sprites.set(name, transform(name, img));
      pump();
      onLoad(name, wanted.has(name));
    };
    img.onerror = () => {
      inFlight--;
      queued.delete(name);
      pack.failed.add(name);
      pump();
      onError(name, wanted.has(name));
    };
    img.src = url(entry);
  }

  /** On a phone: `name` into the queue, if the manifest lists it and it is
   *  neither loaded, failed nor on its way. */
  function enqueue(name) {
    const entry = entries?.[name];
    if (!entry || queued.has(name) || pack.sprites.has(name) || pack.failed.has(name)) return;
    queued.add(name);
    queue.push([name, entry]);
  }

  /** On a desktop: what a screen waits on to the head of the queue. */
  function promoteWanted() {
    if (!wanted.size) return;
    const first = [], rest = [];
    for (const item of queue) (wanted.has(item[0]) ? first : rest).push(item);
    if (first.length) queue.splice(0, queue.length, ...first, ...rest);
  }

  function want(names) {
    let fresh = false;
    for (const name of names) {
      if (name && !wanted.has(name)) {
        wanted.add(name);
        fresh = true;
      }
    }
    if (!fresh) return;
    if (lazy) {
      for (const name of names) if (name) enqueue(name);
      pump();
    } else {
      promoteWanted();
    }
  }

  /** A surface asked for `name` and has not got it: on a phone, load it. */
  function ask(name) {
    if (!lazy || !name || pack.failed.has(name)) return;
    if (entries && !entries[name]) return;
    want([name]);
  }

  /** The manifest's `sprites` (name -> entry), once read; null where it
   *  could not be: no sprite then, and every surface draws without. */
  function setManifest(sprites) {
    entries = sprites || {};
    pack.known = new Set(Object.keys(entries));
    if (lazy) {
      for (const name of wanted) enqueue(name);
    } else {
      for (const item of Object.entries(entries)) {
        queued.add(item[0]);
        queue.push(item);
      }
      promoteWanted();
    }
    pump();
  }

  pack.want = want;

  return {
    setManifest,
    want,
    /** The picture for `name`, or null; on a phone, asked for if missing. */
    sprite: name => pack.sprites.get(name) || null,
    /** Whether the manifest lists `name` and it has neither loaded nor
     *  failed: it is on its way, and is asked for at the head of the queue. */
    pending(name) {
      if (!pack.known?.has(name) || pack.sprites.has(name) || pack.failed.has(name)) return false;
      want([name]);
      return true;
    },
    /** Files loading now and waiting (`[loading, waiting]`). */
    loading: () => [inFlight, queue.length],
  };
}
