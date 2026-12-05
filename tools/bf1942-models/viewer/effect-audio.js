// The noise an impact makes.
//
// An effect bundle in this engine is a picture and a sound, and until now the
// viewer played only the picture. `_shared/effects.sounds.json` carries the
// other half — every bundle's `loadSoundScript`, parsed, with its samples
// beside `effects.glb` in `_shared/sounds` — and this module plays it at the
// place the effect plays.
//
// Three decisions, each of which had a cheaper wrong answer:
//
// **An explosion is a one-shot patch, so it is `EngineAudio` in one-shot
// mode, not a second player beside it.** A gun `.ssc` and an explosion `.ssc`
// are the same document: layers sequenced off `Time`, distant ones held back
// by `trigger Volume` against a step ramp so they arrive a speed-of-sound
// delay late, distance ramps owning the volume, `stereo` layers unpanned,
// `randomStartPitch` breaking the phase lock. `EngineAudio` already evaluates
// every one of those, and the `oneShotsOnTrigger` mode added for the Sherman's
// cannon is exactly the semantics an explosion wants: hold the one-shots back
// from `start()`, play them from `trigger()`, restart the patch clock so the
// `Time` ramps measure from the bang, re-arm the `trigger Volume` latch for
// one play. Writing a second player would have meant re-deriving all of it and
// then keeping the two in step.
//
// **A patch is pooled per script, not per impact.** 70 sounding impact
// bundles share 38 `.ssc` between them, because every ricochet-with-decal
// defers to the bare ricochet bundle it wraps. Building a graph per hit would
// allocate a panner and eight gains for a sound lasting 200 ms, forty times a
// second under a Thompson. A pool of instances per script, each repositioned
// and re-triggered, allocates once.
//
// **The voice budget is built on the game's own numbers, but the arithmetic
// is ours.** `.ssc` has no instance-limit word at all — a census of every
// directive in vanilla's 985 scripts finds `priority` (4,180 uses, range
// -12..11) and nothing else that arbitrates. The cap lives in the settings:
// `Sound.setHardwareVoiceLimit 32` in `Mods/bf1942/Settings/Default.con`,
// which is also the `SoundSetup` constructor's own default before any `.con`
// is read (lnxded `dice::bf::SoundSetup::SoundSetup` 0x080d51c0, `mov DWORD
// PTR [ebx+0x50],0x20` at 0x080d520a). That 32 is proven.
//
// The 26 is not. `reserve2dMonoChans 4/4/4` and `reserve2dStereoChans 2/2/2`
// read as six voices held back for non-spatialised playback, but nothing in
// lnxded computes a budget from them — a dedicated server has no mixer, and
// all four accessors have zero call sites in the binary. A stereo reservation
// may also cost two voices rather than one, and `game.setChannels` is a
// separate, larger knob (16 / 32 / 64 across the shipped tiers and profiles)
// whose relationship to the hardware limit is unread. So 26 spatialised
// voices is this viewer's reading, carried in the manifest as 32 minus 6 so
// the arithmetic stays visible. Dropping a request that outbids nothing,
// rather than stealing the quietest voice, is likewise a choice: `.ssc` says
// what a sound's priority is and not what a full mixer does with it.

import { EngineAudio, WEAPON_HEADROOM, INSTANCES_PER_SAMPLE, loadLayerBuffers } from './engine-audio.js';

/** Speed of sound, m/s — what the scripts' own step ramps are measured in. */
export const SPEED_OF_SOUND = 340;

/**
 * Concurrent sources an effect may sum to.
 *
 * 32 hardware voices less the 6 that `reserve2dMonoChans` and
 * `reserve2dStereoChans` name. The 32 is the game's; the subtraction is this
 * viewer's reading of the two settings' names and is not proven against the
 * engine — see the header. The manifest carries both numbers so the
 * arithmetic can be changed there rather than here; this is the fallback for
 * a tree published before it did.
 */
export const DEFAULT_VOICE_BUDGET = 26;

/**
 * Seconds with nothing owed after which a pooled patch is let go
 * (`update`). A patch is its voices' gains and its panners, all in the graph
 * and all placed every frame; the pool grew to eight a script and never
 * shrank, so a long round's graph held every patch its busiest moment had
 * needed, and every bundle the level primed kept one: 892 live gain nodes at
 * 52:50 of the owlserver recording (668 of them idle effect patches), 1,091
 * seven minutes on and still climbing, and on a slow laptop the sound broke
 * up and then stopped. The samples stay decoded, so a script let go makes a
 * patch again in the frame it is next asked for one (`#addSlot`), at the
 * master's level.
 */
export const IDLE_RELEASE = 15;

/**
 * How long after a trigger an instance stays reserved for its own patch.
 *
 * Not a taste setting: a `trigger Volume` layer has not started yet at the
 * moment of the trigger — that is the whole point of it — so an instance whose
 * live-source count is 0 half a second in may still have a 400 m explosion
 * tail due at 1.2 s. The window is read from the script's own step ramps, and
 * this is only the floor under a script that declares none.
 */
const MIN_HOLD = 0.25;

/** `Ramp p1 p2 p3 p4` at `x` — `engine-audio.js`'s own shape, duplicated here
 *  so this module imports nothing but `EngineAudio`. */
function rampAt(params, x) {
  const [a = 0, b = 0, base = 0, delta = 0] = params;
  if (x <= a) return base;
  if (x >= b) return base + delta;
  const span = b - a;
  return span <= 0 ? base + delta : base + delta * ((x - a) / span);
}

/**
 * The last moment any layer of this script can still start, in seconds after
 * the trigger.
 *
 * A `Volume <- Time` ramp that reads zero at t=0 is a delayed start, and its
 * `p2` is when it has finished opening. `e_ExplGas` stacks four of them —
 * 0.3 s at 100 m, 0.55 s at 200 m, 0.75 s at 400 m — which is the engine
 * spending 340 m/s on the layers it wants to arrive late.
 */
export function scriptHold(layers) {
  let hold = MIN_HOLD;
  for (const layer of layers || []) {
    for (const mod of layer.modulators || []) {
      if (mod.dest !== 'volume' || mod.source !== 'time') continue;
      if (mod.envelope !== 'ramp') continue;
      if (rampAt(mod.params, 0) > 0) continue;
      hold = Math.max(hold, (mod.params[1] ?? mod.params[0] ?? 0) + MIN_HOLD);
    }
  }
  return hold;
}

/**
 * How loud this script can be at the listener's distance, before it is built.
 *
 * Used to drop a play that could not be heard anyway rather than spend a voice
 * on it — the `Volume <- Distance` ramp is the script's own answer to "is this
 * audible from there", and a ricochet whose ramp reaches zero at 25 m says so
 * plainly. Returns the loudest layer's gain, because one audible layer is
 * enough to make the patch worth playing.
 */
export function audibleAt(layers, distance) {
  let best = 0;
  for (const layer of layers || []) {
    let gain = layer.volume ?? 1;
    for (const mod of layer.modulators || []) {
      if (mod.dest !== 'volume') continue;
      if (mod.source === 'distance') {
        gain *= mod.envelope === 'linear'
          ? (mod.params[0] ?? 0) + (mod.params[1] ?? 0) * distance
          : rampAt(mod.params, distance);
      }
      // A `Time` gate is a delay, not a verdict on audibility: evaluating it
      // at t=0 would read every delayed distant layer as silent and drop the
      // very explosions this exists to keep.
    }
    if (gain > best) best = gain;
  }
  return best;
}

/**
 * How far from its object a script can be heard at all: the largest distance
 * at which any layer's `Volume <- Distance` leaves it above zero, probed out
 * to 2 km, plus a metre. Infinity for a script with no distance ramp.
 */
export function scriptReach(layers) {
  const ramped = (layers || []).some(layer => (layer.modulators || [])
    .some(m => m.dest === 'volume' && m.source === 'distance'));
  if (!ramped) return Infinity;
  let reach = 0;
  for (let d = 0; d <= 2000; d += d < 50 ? 0.5 : 5) {
    if (audibleAt(layers, d) > 0) reach = d;
  }
  return reach + 1;
}

/**
 * Whether a script's sound depends on how far its object is: a `trigger
 * Volume` one-shot behind a `Volume <- Distance` ramp, which is a passing
 * crack. It starts the first time the ramp lets it sound, so a round that
 * is silent where it is made can still crack as it flies past.
 */
export function approachesListener(layers) {
  return (layers || []).some(layer => layer.trigger === 'volume'
    && (layer.modulators || []).some(mod => mod.dest === 'volume' && mod.source === 'distance'));
}

/**
 * The first moment after its trigger that any layer of a script can sound:
 * the earliest a `Volume <- Time` ramp opens, 0 for a layer with none. A
 * passing crack opens at 75 ms (`Projectile_High.ssc`, FHSW's `bulletair`),
 * by which a rifle round is 50 m out: it never cracks at the gun that fired
 * it, and `passing-rounds.js` measures a round's line from there.
 */
export function scriptOpens(layers) {
  let first = Infinity;
  for (const layer of layers || []) {
    let opens = 0;
    for (const mod of layer.modulators || []) {
      if (mod.dest !== 'volume' || mod.source !== 'time' || mod.envelope !== 'ramp') continue;
      if (rampAt(mod.params, 0) > 0) continue;
      opens = Math.max(opens, mod.params[0] ?? 0);
    }
    first = Math.min(first, opens);
  }
  return Number.isFinite(first) ? first : 0;
}

/** The loudest `priority` in a script — what it bids with for a voice. */
export function scriptPriority(layers) {
  let best = -Infinity;
  for (const layer of layers || []) {
    const p = layer.priority;
    if (typeof p === 'number' && p > best) best = p;
  }
  return best === -Infinity ? 0 : best;
}

/** One pooled patch: an `EngineAudio` and where it currently stands. */
class Slot {
  constructor(audio, script) {
    this.audio = audio;
    this.script = script;
    this.position = { x: 0, y: 0, z: 0 };
    this.quaternion = { x: 0, y: 0, z: 0, w: 1 };
    this.since = Infinity;
    this.priority = 0;
    this.distance = 0;
    this.plays = 0;
    // Set only for a play that named them: a callback returning this slot's
    // owner's current world point (a wreck's fire tracking the hull it burns
    // on), and the token that play's own handle silences this slot with,
    // provided nothing has claimed the slot since. See `EffectAudio.play`.
    this.follow = null;
    this.token = null;
    // Silenced since its last play: its loops are gone and want `restart()`.
    this.cut = false;
    // The object whose own patch this is, for a play that named one (a gun's
    // casing bundle): its next trigger takes this slot again. See `play`.
    this.owner = null;
    // Seconds since it last had sound owed or an object to follow
    // (`EffectAudio.update`, `IDLE_RELEASE`).
    this.idle = 0;
  }

  /** Still owed sound? Either something is running, or a delayed layer is due,
   *  or a passing round has not yet cracked: its `trigger Volume` latch is
   *  armed and its round is still in flight (`token` until `stop`). */
  get busy() {
    return this.audio.sources > 0 || this.since < this.script.hold || this.owed;
  }

  /** A passing round's patch that still waits for its crack. */
  get owed() {
    return this.script.approaches && this.token != null && this.audio.armed > 0;
  }
}

/**
 * Every effect sound on the level, pooled and budgeted.
 *
 * `getBuffer(relPath)` is the page's own cache-keyed decoder, shared with the
 * ambient and engine paths so the one-decode-per-wav rule holds across all of
 * them. `listener` is the three.js `AudioListener`; nothing else here knows
 * that three.js exists, which is what lets the module run under node.
 */
export class EffectAudio {
  constructor({ listener, getBuffer, manifest = null,
                headroom = WEAPON_HEADROOM, budget = null,
                perScript = INSTANCES_PER_SAMPLE,
                rand = Math.random } = {}) {
    this.listener = listener;
    this.getBuffer = getBuffer;
    this.headroom = headroom;
    this.rand = rand;
    this.perScript = perScript;
    this.manifest = null;
    // An explicitly passed budget outranks the manifest's: the manifest
    // carries the game's own figure, and a caller that overrides it (a test,
    // or a page deliberately running a smaller mixer) means it.
    this.fixedBudget = typeof budget === 'number' && budget > 0;
    this.budget = this.fixedBudget ? budget : DEFAULT_VOICE_BUDGET;
    this.scripts = new Map();      // script key -> { layers, hold, priority, slots }
    this.bundles = new Map();      // lowercased bundle name -> script key
    this.master = 0;
    this.disposed = false;
    this.listenerPosition = { x: 0, y: 0, z: 0 };
    // Headless checks read these; they are also the only way to tell "the
    // budget held" from "nothing ever asked for a voice".
    this.plays = 0;
    this.dropped = 0;
    this.stolen = 0;
    this.inaudible = 0;
    // Plays that triggered their owner's own slot again.
    this.retriggered = 0;
    // Idle patches let go (`IDLE_RELEASE`).
    this.released = 0;
    this.pending = new Map();
    // Scripts whose pool is growing for an owner (`#playScript`).
    this.growing = new Set();
    // Tokens of plays waiting on a first decode (`#playScript`).
    this.waiting = new Set();
    // A level's own bundles and their scripts (`setLevel`).
    this.levelBundles = new Map();
    this.levelScripts = [];
    if (manifest) this.setManifest(manifest);
  }

  /** Adopt `_shared/effects.sounds.json`. Decodes nothing; see `prime`. */
  setManifest(manifest) {
    this.manifest = manifest;
    const limit = manifest?.voiceLimit;
    const reserved = manifest?.reserved2d ?? 0;
    if (!this.fixedBudget && typeof limit === 'number' && limit > 0) {
      this.budget = Math.max(1, limit - reserved);
    }
    this.bundles.clear();
    for (const [key, entry] of Object.entries(manifest?.bundles || {})) {
      // A bundle names a list of scripts, because 10 vanilla trees carry two:
      // `MajorImpact_Sand` is `addTemplate e_Explani02` + `addTemplate
      // e_ExplDrySand`, the blast and the sand rain, and the engine stands
      // both children up. `script` is the pre-2026-09-20 single-valued field
      // and is still read when a tree published before this has no `scripts`.
      const keys = Array.isArray(entry?.scripts) && entry.scripts.length
        ? entry.scripts
        : (entry?.script ? [entry.script] : []);
      if (keys.length) this.bundles.set(key.toLowerCase(), keys);
    }
    // The level's own scripts (`setLevel`) survive the mod's manifest landing
    // after them.
    for (const key of [...this.scripts.keys()]) {
      if (!this.levelScripts.includes(key)) this.scripts.delete(key);
    }
    for (const [key, script] of Object.entries(manifest?.scripts || {})) {
      this.scripts.set(key, {
        key,
        script: script.script,
        layers: script.layers || [],
        approaches: key.endsWith('#flight') && approachesListener(script.layers),
        hold: scriptHold(script.layers),
        priority: scriptPriority(script.layers),
        slots: [],
      });
    }
  }

  /**
   * Put a level's own bundles' sounds in front of these, or take the last
   * level's away (null): `<level>/effects.sounds.json`, which
   * `extract_effects.py --levels` writes beside the level's `effects.glb`. A
   * level's scripts run before the mod's and its `create` of a name wins
   * (`extract_map.LevelFirst`), so a bundle the level declares sounds as the
   * level wrote it, silence included: one listed under `silent` blocks the
   * mod's sound of the same name. Its scripts are keyed apart (`level:`), since
   * a level may ship its own file at the mod's path.
   */
  setLevel(manifest) {
    for (const key of this.levelScripts) {
      const script = this.scripts.get(key);
      for (const slot of script?.slots ?? []) slot.audio.dispose();
      this.scripts.delete(key);
    }
    this.levelScripts = [];
    this.levelBundles = new Map();
    if (!manifest || this.disposed) return;
    for (const [key, script] of Object.entries(manifest.scripts || {})) {
      const id = `level:${key}`;
      this.scripts.set(id, {
        key: id,
        script: script.script,
        layers: script.layers || [],
        approaches: key.endsWith('#flight') && approachesListener(script.layers),
        hold: scriptHold(script.layers),
        priority: scriptPriority(script.layers),
        slots: [],
      });
      this.levelScripts.push(id);
    }
    for (const [key, entry] of Object.entries(manifest.bundles || {})) {
      const keys = Array.isArray(entry?.scripts) && entry.scripts.length
        ? entry.scripts : (entry?.script ? [entry.script] : []);
      this.levelBundles.set(key.toLowerCase(), keys.map(k => `level:${k}`));
    }
    for (const name of Object.keys(manifest.silent || {})) {
      this.levelBundles.set(name.toLowerCase(), []);
    }
  }

  /** Whether `name` is a round whose script sounds for as long as it flies
   *  (the thrown knife's air loop, a rocket's motor), and not a bullet's
   *  crack as it passes the listener, which a replay does not play from a
   *  server flight. */
  hasFlightLoop(name) {
    return this.#scriptsFor(name).some(script => !script.approaches);
  }

  has(name) {
    const key = String(name || '').toLowerCase();
    if (!key) return false;
    const own = this.levelBundles.get(key);
    return own ? own.length > 0 : this.bundles.has(key);
  }

  /** How far from it a bundle's sound can be heard (`scriptReach`), the
   *  farthest of its scripts; 0 for a name with none. */
  reachOf(name) {
    let reach = 0;
    for (const script of this.#scriptsFor(name)) {
      script.reach ??= scriptReach(script.layers);
      reach = Math.max(reach, script.reach);
    }
    return reach;
  }

  /** The first moment a bundle's sound can be heard after it starts
   *  (`scriptOpens`), the earliest of its scripts; 0 for a name with none. */
  opensAt(name) {
    let first = Infinity;
    for (const script of this.#scriptsFor(name)) {
      script.opens ??= scriptOpens(script.layers);
      first = Math.min(first, script.opens);
    }
    return Number.isFinite(first) ? first : 0;
  }

  /** Every script this bundle sounds — usually one, two for 10 of vanilla's. */
  #scriptsFor(name) {
    const key = String(name || '').toLowerCase();
    const keys = this.levelBundles.get(key) ?? this.bundles.get(key);
    if (!keys) return [];
    const out = [];
    for (const key of keys) {
      const script = this.scripts.get(key);
      if (script) out.push(script);
    }
    return out;
  }

  /**
   * Decode a bundle's samples and build its first pool slot, if it has none.
   *
   * Asynchronous and fire-and-forget: a hit cannot wait for a fetch, so the
   * first round into a new surface is silent and every one after it is not.
   * Callers that know what is coming (the weapon the player just picked up)
   * can prime ahead of the shot.
   */
  async prime(name) {
    const scripts = this.#scriptsFor(name);
    if (!scripts.length || this.disposed) return null;
    return Promise.all(scripts.map(script => this.#primeScript(script)));
  }

  /**
   * Every script's samples and first slot, `concurrency` scripts at a time
   * (each script's own samples together): a replay plays whatever the round
   * fired, and a bundle primed on its first play was silent for that play
   * and fetched a minute or two into the round. Resolves with how many have
   * a slot; never throws.
   */
  async primeAll({ concurrency = 6 } = {}) {
    const queue = [...this.scripts.values()];
    let primed = 0;
    const worker = async () => {
      while (queue.length && !this.disposed) {
        const got = await this.#primeScript(queue.shift()).catch(() => null);
        if (got?.slots?.length) primed++;
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    return primed;
  }

  /**
   * Every script's samples asked for with `fetchOne(relPath)`, once each,
   * `concurrency` at a time, and no slot made: a phone's prime, which fetches
   * the bytes and leaves the decode to a bundle's first play (`play` primes a
   * script it has no slot for and plays it once it has, milliseconds late).
   * Resolves with how many `fetchOne` answered truthy; never throws.
   */
  async prefetchAll(fetchOne, { concurrency = 6 } = {}) {
    const files = new Set();
    for (const script of this.scripts.values()) {
      if (script.buffers) continue;
      for (const layer of script.layers ?? []) if (layer.file) files.add(layer.file);
    }
    const queue = [...files];
    let fetched = 0;
    const worker = async () => {
      while (queue.length && !this.disposed) {
        // Taken now, not in the microtask: every worker passes the length
        // check before any of them would otherwise have taken one.
        const file = queue.shift();
        if (await Promise.resolve().then(() => fetchOne(file)).catch(() => false)) fetched++;
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    return fetched;
  }

  #primeScript(script) {
    if (script.slots.length) return Promise.resolve(script);
    if (this.pending.has(script.key)) return this.pending.get(script.key);
    const task = this.#grow(script).then(() => script, () => null)
      .finally(() => this.pending.delete(script.key));
    this.pending.set(script.key, task);
    return task;
  }

  async #grow(script) {
    if (this.disposed || script.slots.length >= this.#cap(script)) return null;
    if (!script.buffers) {
      const buffers = await loadLayerBuffers(script.layers, file => this.getBuffer(file));
      if (this.disposed) return null;
      script.buffers = buffers;
    }
    return this.#addSlot(script);
  }

  /**
   * One more patch for a script whose buffers are in hand. Synchronous, so a
   * burst that claims a slot in one frame gets it in that frame, rather than
   * reusing the patch of the round before while the decode of the next one
   * is still in its microtask.
   */
  #addSlot(script) {
    const buffers = script.buffers;
    const layers = script.layers.filter(l => buffers.get(l.file));
    if (!layers.length) return null;
    const audio = new EngineAudio(
      { template: script.script, level: 'high' }, layers, buffers,
      this.listener, this.headroom, true, this.rand);
    audio.setMaster(this.master);
    // At the master's level now, not eased up to it: the bus is silent until
    // the patch plays, and a patch made for the round that asked for it
    // (`#claim`, or one let go and made again, `IDLE_RELEASE`) came in under
    // a 50 ms ramp from nothing.
    if (Number.isFinite(this.master) && audio.bus?.gain) audio.bus.gain.value = this.master * this.headroom;
    // Deliberately NOT started here. `EngineAudio.start()` holds a one-shot
    // back but plays every *looping* layer immediately, and a handful of
    // these scripts are loops: a wreck's fire (`e_PanzFire`, three `vefr*.wav`
    // crackles) and the sinking-boat siren. Starting them when the pool warms
    // put a fire burning at the world origin from the moment anything primed
    // the bundle, audible on an untouched map — caught by the Playwright run,
    // which saw `e_PanzFire` report a play with zero new sources because its
    // loop had already begun during `prime`. The patch starts at its first
    // impact instead, which is where the engine starts it.
    const slot = new Slot(audio, script);
    script.slots.push(slot);
    return slot;
  }

  /** Live sources across every pooled patch — what the mixer is summing. */
  get sources() {
    let total = 0;
    for (const script of this.scripts.values()) {
      for (const slot of script.slots) total += slot.audio.sources;
    }
    return total;
  }

  /**
   * What the budget is actually spent against: live sources plus the delayed
   * layers already promised. See `EngineAudio.committed` — spending only
   * against what is sounding lets a burst overshoot the cap by however many
   * speed-of-sound-delayed layers happen to be in flight.
   */
  get committed() {
    let total = 0;
    for (const script of this.scripts.values()) {
      for (const slot of script.slots) total += slot.audio.committed;
    }
    return total;
  }

  /**
   * Play a bundle's sound at a point in the world.
   *
   * Synchronous by design — it is called from the same place the picture
   * starts, and the picture does not wait either. Returns the number of layers
   * that actually started (0 when the pool is cold, the patch is inaudible
   * from here, or the budget refused it).
   *
   * `follow`, if given, is called once a frame (from `update`) and must
   * return this play's current world point as `[x, y, z]` — what an
   * `attach`ed bundle needs so its loop tracks the object it rides on rather
   * than freezing at the point it started. `token` identifies this specific
   * play to `stop()`, so a caller holding the handle `EffectPlayer.play`
   * returned can silence exactly the voice its own call claimed, never
   * another bundle's turn on the same pooled script.
   *
   * `owner` is the object whose script this is, for one that is triggered
   * over and over: the casing bundle on a gun, which the gun triggers once a
   * round (ledger SND-34). The game has one runtime patch an object, with one
   * clock that every trigger zeroes (SND-33), so `shells.ssc`'s tick behind
   * `Volume <- Time` at 0.07 s is heard after each round of a gun slower than
   * fourteen rounds a second and once, after the last, from one that is
   * faster. An owner's play triggers the slot its last one took, busy or
   * not: the pool then answers for that clock, where a fresh slot a round
   * would tick twenty times a second on an MG42.
   */
  play(name, position, { follow = null, token = null, owner = null } = {}) {
    if (this.disposed || !position) return 0;
    const scripts = this.#scriptsFor(name);
    if (!scripts.length) return 0;
    const [x, y, z] = position;
    const dx = x - this.listenerPosition.x;
    const dy = y - this.listenerPosition.y;
    const dz = z - this.listenerPosition.z;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    let played = 0;
    // One patch per script the tree carries. `MajorImpact_Sand` is a blast
    // and a rain of sand, authored as two child bundles with a script each,
    // and the engine plays both because it instantiates both.
    for (const script of scripts) {
      played += this.#playScript(script, x, y, z, distance, follow, token, owner);
    }
    return played;
  }

  #playScript(script, x, y, z, distance, follow = null, token = null, owner = null) {
    // The script's own answer to "can this be heard from there". A ricochet
    // whose distance ramp is spent at 25 m is not worth a voice at 300 m, and
    // the engine's own mixer would have lost it to a nearer sound anyway. A
    // followed object is going somewhere: a passing round is silent at 300 m
    // and cracks as it comes within 15 m, so its patch is worth making now.
    if (audibleAt(script.layers, distance) <= 0
        && !(follow && script.approaches)) {
      this.inaudible += 1;
      return 0;
    }

    // A script whose idle patches were all let go, its samples still in hand:
    // a patch now, in this frame.
    if (!script.slots.length && script.buffers) this.#addSlot(script);
    if (!script.slots.length) {
      // A play stopped while its samples were still decoding must not start
      // afterwards: a rocket fired into the wall at the shooter's feet is
      // gone before its motor loop has loaded, and nothing would stop it.
      if (token != null) this.waiting.add(token);
      this.#primeScript(script).then(() => {
        if (token != null && !this.waiting.delete(token)) return;
        if (!this.disposed && script.slots.length) {
          this.#playScript(script, x, y, z, distance, follow, token, owner);
        }
      });
      this.dropped += 1;
      return 0;
    }

    // The owner's own patch, whatever it is doing; anyone else's play claims.
    const own = owner != null ? script.slots.find(s => s.owner === owner) : null;
    // An owner with no patch yet, and every slot another's: the pool grows
    // and this round goes unheard, rather than set a neighbour's clock back.
    if (owner != null && !own && script.slots.length < this.#cap(script)
        && script.slots.every(s => s.busy) && this.committed < this.budget) {
      if (!this.growing.has(script.key)) {
        this.growing.add(script.key);
        this.#grow(script).catch(() => {}).finally(() => this.growing.delete(script.key));
      }
      this.dropped += 1;
      return 0;
    }
    const slot = own ?? this.#claim(script, distance);
    if (!slot) {
      this.dropped += 1;
      return 0;
    }
    if (own) this.retriggered += 1;
    slot.owner = owner;
    slot.position = { x, y, z };
    slot.follow = follow;
    slot.token = token;
    slot.distance = distance;
    slot.priority = script.priority;
    slot.since = 0;
    slot.plays += 1;
    // Place the patch before triggering it: `EngineAudio` reads a voice's
    // distance out of its panner group, which `update` fills, and a layer
    // triggered at last frame's distance would take the wrong point on its
    // own `Volume <- Distance` ramp — audibly wrong for the first frame of a
    // ricochet that lasts three.
    this.#place(slot, 0);
    // First impact on this slot: `start()` is what releases a looping layer,
    // and `trigger()` will not run on a patch that has never started.
    let played = 0;
    if (!slot.audio.started || slot.cut) {
      const before = slot.audio.sources;
      // A slot that was silenced lost its loops (`cut`): start them again.
      if (slot.cut) slot.audio.restart();
      else slot.audio.start();
      slot.cut = false;
      played = slot.audio.sources - before;
    }
    played += slot.audio.trigger();
    this.plays += 1;
    return played;
  }

  /**
   * How many patches of one script may sound at once. In the game every
   * effect, round and casing bundle is an object with its own patch, and
   * what bounds how many sound is each sample's buffer: eight instances
   * across every object, the oldest one-shot stolen for a ninth (ledger
   * SND-14, SND-38, `sample-instances.js`). So `perScript` defaults to that
   * eight: three of `shells.ssc` dropped or cut the fourth gun firing within
   * its 10 m (FHX-16). A passing round's script takes the eight whatever
   * `perScript` says: every round is its own patch until its crack.
   */
  #cap(script) {
    return script.approaches ? INSTANCES_PER_SAMPLE : this.perScript;
  }

  /**
   * A slot for this play, growing the pool or stealing a voice as needed.
   *
   * Order: an idle slot of this script; then a new one if the pool is small
   * and the budget allows; then the cheapest slot to steal. "Cheapest" is the
   * engine's own arbitration — lower `priority` first, and between equals the
   * one furthest from the listener, because that is the one whose loss is
   * least audible. A request that outbids nothing is dropped, which is also
   * what a full mixer does.
   */
  #claim(script, distance) {
    // The budget first, and before any slot is looked at. Checking it only
    // when this script's own slots were busy was the first shape of this
    // function and it was wrong in the case that matters: a script with three
    // idle pooled slots would hand one out however full the mixer already
    // was, so the cap bound one bundle at a time instead of the level.
    if (this.committed >= this.budget && !this.#steal(script, distance)) {
      return null;
    }
    for (const slot of script.slots) {
      if (!slot.busy) return slot;
    }
    if (script.slots.length < this.#cap(script) && this.committed < this.budget) {
      // Buffers already in hand: a slot now. Otherwise grow in the background,
      // and this play still has to find a slot now.
      if (script.buffers) {
        const grown = this.#addSlot(script);
        if (grown) return grown;
      } else {
        this.#grow(script).catch(() => {});
      }
    }
    // A passing round keeps its patch until its crack: a crack already heard
    // may have its tail orphaned like any other, but a round still on its way
    // is the one nearest the listener and keeps its patch, so a newer round
    // goes unheard when every patch is owed.
    if (script.approaches) {
      const unowed = script.slots.filter(slot => !slot.owed);
      return unowed.length ? unowed.reduce((a, b) => (a.since >= b.since ? a : b)) : null;
    }
    // Every slot of this script is still sounding. Reuse the oldest and orphan
    // its tail, which is what a held burst on one gun does and what makes a
    // stream of ricochets overlap rather than cut each other off.
    return script.slots.reduce((a, b) => (a.since >= b.since ? a : b));
  }

  /**
   * Free a voice for a play that outbids something already running.
   *
   * The engine's own arbitration: `priority` decides, and between equals the
   * furthest from the listener loses, because that is the one whose loss is
   * least audible. A request that outbids nothing gets nothing — which is
   * also what a full hardware mixer does.
   */
  #steal(script, distance) {
    let victim = null;
    for (const other of this.scripts.values()) {
      for (const slot of other.slots) {
        if (!slot.audio.sources) continue;
        if (slot.priority > script.priority) continue;
        if (slot.priority === script.priority && slot.distance <= distance) continue;
        if (!victim || slot.priority < victim.priority
            || (slot.priority === victim.priority
                && slot.distance > victim.distance)) {
          victim = slot;
        }
      }
    }
    if (!victim) return false;
    victim.audio.silence();
    victim.cut = true;
    victim.since = Infinity;
    victim.follow = null;
    victim.token = null;
    victim.owner = null;
    this.stolen += 1;
    return true;
  }

  /**
   * Silence whichever slot this token's own play claimed — and only that
   * slot. The pool may since have reused or stolen the voice for something
   * else entirely, in which case this does nothing, which is correct: that
   * play's sound is already gone.
   *
   * This is what ties a looping effect sound to the visual handle that
   * started it. `EffectPlayer.play()` mints a token per call and its
   * returned handle's `stop()` calls this with it — a wreck's fire stops
   * when the tier that owns it is stopped, and `window.__stopEffects()`
   * reaches it the same way, through the same handle.
   */
  stop(token) {
    if (token == null) return;
    this.waiting.delete(token);
    for (const script of this.scripts.values()) {
      for (const slot of script.slots) {
        if (slot.token !== token) continue;
        slot.audio.silence();
        slot.cut = true;
        slot.since = Infinity;
        slot.follow = null;
        slot.token = null;
        slot.owner = null;
      }
    }
  }

  /**
   * The object this token's play followed is gone, but what it already
   * started rings out: a crack begun as its round went past is not cut when
   * the round lands behind the listener. What it still promised (an armed
   * `trigger Volume` latch) is spent, and its loops stop with it. The slot is
   * then idle once its last source ends.
   */
  finish(token) {
    if (token == null) return;
    this.waiting.delete(token);
    for (const script of this.scripts.values()) {
      for (const slot of script.slots) {
        if (slot.token !== token) continue;
        slot.audio.disarmPending();
        if (slot.audio.hasLoops) {
          slot.audio.silence();
          slot.cut = true;
          slot.since = Infinity;
        }
        slot.follow = null;
        slot.token = null;
        slot.owner = null;
      }
    }
  }

  #place(slot, dt) {
    slot.audio.update({
      dt,
      position: slot.position,
      quaternion: slot.quaternion,
      listenerPosition: this.listenerPosition,
      // An impact does not rev, dive or accelerate; the only control channel
      // an effect script reads is Distance, and Time off the patch clock.
      rpm: 0, speed: 0, acceleration: 0, diveAngle: 0,
    });
  }

  /** One frame. `listenerPosition` is where the camera's ear is. */
  update(dt, listenerPosition) {
    if (this.disposed) return;
    if (listenerPosition) {
      this.listenerPosition = {
        x: listenerPosition.x, y: listenerPosition.y, z: listenerPosition.z,
      };
    }
    const step = Math.max(dt || 0, 0);
    for (const script of this.scripts.values()) {
      for (const slot of script.slots) {
        const was = slot.since;
        slot.since += step;
        // Its own clock, from when it was made: a patch the pool grew ahead
        // of its first play has since Infinity and is not idle yet.
        slot.idle = slot.busy || slot.follow ? 0 : slot.idle + step;
        // A moving attachment's slot tracks it every frame rather than
        // freezing at the point the play started — bounded by the slot
        // count already being walked here, not by anything proportional to
        // particles or samples.
        if (slot.follow) {
          const p = slot.follow();
          if (p) {
            slot.position = { x: p[0], y: p[1], z: p[2] };
            const dx = p[0] - this.listenerPosition.x;
            const dy = p[1] - this.listenerPosition.y;
            const dz = p[2] - this.listenerPosition.z;
            slot.distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
          }
        }
        // An idle slot still gets a frame: its bus gain has to reach the
        // master it will play at, or the first round out of a cold slot comes
        // in under a ramp that has not finished.
        this.#place(slot, step);
        // The round's window has closed: spend whatever latches did not fire.
        // See `EngineAudio.disarmPending` — a latch left armed is both a voice
        // permanently missing from the budget and an explosion that can go
        // off later when someone walks into its distance band. A passing
        // round's crack is timed by its distance, not by the window: its latch
        // stays armed until the round ends (`stop`, which silences the patch).
        if (!script.approaches && was < script.hold && slot.since >= script.hold) {
          slot.audio.disarmPending();
        }
      }
      // Idle patches are let go (`IDLE_RELEASE`).
      for (let i = script.slots.length - 1; i >= 0; i--) {
        const slot = script.slots[i];
        if (!(slot.idle >= IDLE_RELEASE)) continue;
        slot.audio.dispose();
        script.slots.splice(i, 1);
        this.released += 1;
      }
    }
  }

  /** Master gain, 0..1, from the page's sound checkbox and volume slider. */
  setMaster(value) {
    this.master = value;
    for (const script of this.scripts.values()) {
      for (const slot of script.slots) slot.audio.setMaster(value);
    }
  }

  /** Cut everything running without tearing the pool down (a level change). */
  silence() {
    for (const script of this.scripts.values()) {
      for (const slot of script.slots) {
        slot.audio.silence();
        slot.cut = true;
        slot.since = Infinity;
        slot.follow = null;
        slot.token = null;
        slot.owner = null;
      }
    }
  }

  /** One-shots lost to a suspended context, summed across every pooled patch. */
  get suspended() {
    let total = 0;
    for (const script of this.scripts.values()) {
      for (const slot of script.slots) total += slot.audio.suspended;
    }
    return total;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const script of this.scripts.values()) {
      for (const slot of script.slots) slot.audio.dispose();
      script.slots.length = 0;
    }
    this.scripts.clear();
    this.bundles.clear();
  }

  /** What the pool is doing, for headless checks. */
  snapshot(detail = false) {
    const scripts = [];
    for (const script of this.scripts.values()) {
      if (!script.slots.length) continue;
      scripts.push({
        // `detail`: each pooled voice's own layer table (distance, the gain
        // the curves ask for, what the node holds), for headless audibility
        // checks of a looping motor.
        ...(detail ? { voices: script.slots.map(slot => slot.audio.snapshot()) } : {}),
        script: script.script,
        hold: script.hold,
        priority: script.priority,
        slots: script.slots.length,
        plays: script.slots.reduce((n, s) => n + s.plays, 0),
        sources: script.slots.reduce((n, s) => n + s.audio.sources, 0),
      });
    }
    return {
      budget: this.budget,
      sources: this.sources,
      committed: this.committed,
      bundles: this.bundles.size,
      listenerPosition: { ...this.listenerPosition },
      plays: this.plays,
      dropped: this.dropped,
      stolen: this.stolen,
      inaudible: this.inaudible,
      retriggered: this.retriggered,
      released: this.released,
      suspended: this.suspended,
      scripts,
    };
  }
}
