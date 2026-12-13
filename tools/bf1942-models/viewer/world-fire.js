// Gunfire from anyone who is not the local player's own first-person ear.
//
// `playHandFire` is the shooter's path: one muzzle-audible sample, 2D, at the
// shoulder. That is right for the player and wrong for a bot across the field
// — the sample is the *near* pick of a patch whose far layers hand over on
// `Volume <- Distance`, and without them a distant BAR is either a full-volume
// crack in the ear or, once attenuated by a naive distance law, silence where
// the game still has a crackle.
//
// So this module plays the patch the way `vehicle-audio.js` plays a tank's
// coax: `loadEngineAudio` over the `layers` `extract_weapon_sounds` now ships
// beside the first-person pick, one pooled slot per weapon, spatialised at the
// shooter. The one twist is `loop: false` on every layer. A Fire Loop patch is
// authored as a held trigger's continuous rattle; `EngineAudio.trigger` skips
// loops on purpose (a gun's one-shots belong to a round). A bystander hears
// rounds, so each layer is forced to one cycle and every `play` is one
// `trigger` — the near and far samples still hand over on their Distance
// ramps, which is the whole point of shipping them.
//
// A manifest from before `layers` existed gets a single-layer patch built from
// its first-person pick plus a stand-in Distance ramp (see `FALLBACK_RAMP`).
// Attenuation is then the viewer's approximation rather than the script's own
// curve; the entry is marked `fallback: true` in the snapshot so a test can
// tell the two apart. Re-extract the armoury to get the real ramps.
//
// A pooled slot is held for as long as its round sounds: one cycle of a Fire
// Loop patch (every layer authored `loop`, the automatic weapons, whose cycle
// is one round of the rattle: `mp40mlp` 0.089 s against the Mp40's 0.111 s
// between rounds), a second for anything else (a report and its tail). The
// hold used to be a second for every patch, and `prime` never built a slot
// past the first, so a weapon was heard once a second however fast it fired:
// a bot's Mp40 fired 86 rounds in 9.8 s and 76 were dropped, which is the
// "bots fire one bullet at a time" of features/bot-weapons. Held for a cycle,
// one bot's burst plays every round out of one slot, and the pool grows to
// `PER_WEAPON` for that many shooters of the weapon at once.
//
// One clock a shooter (ledger SND-33). A slot is one runtime patch, and a
// patch has one clock that every trigger sets back to nothing, so the samples
// a script holds behind `Volume <- Time` (the M1 Garand's casings at 0.8 s,
// the K98's bolt at 1.18 s, the echo a 150 m listener hears 0.33 s late) are
// heard once, their gate after the shooter's LAST round. `play` is handed the
// shooter (`owner`: the bot, the replayed soldier) and gives his next round
// the slot his last one took, whatever its hold: the report stacks on its own
// tail as it does in the game (SND-14) and what still waits behind a gate
// waits again. Rounds used to go to whichever slot was free, so a rifle fired
// faster than its hold lost every round the pool could not take (a second a
// slot: three rounds a second a weapon, however many were fired) and rang its
// casings once a pooled slot instead of once a string. Another shooter never
// takes a slot inside its hold, which now runs to the patch's last gate. A
// round with no owner (a caller that names none) takes any free slot, as
// before.
//
// A magazine change is the script's Reload slot, triggered once as it starts
// (ledger SND-17): `playReload`, pooled beside the weapon's rounds and held
// until its last `Time`-gated load has played. Its `Volume <- Distance` ramps
// are the game's own reason nobody hears another soldier reload: every one of
// vanilla's 239 reload loads stops at a metre, and 563 of Desert Combat's 573.

import { loadEngineAudio, loadLayerBuffers, WEAPON_HEADROOM, INSTANCES_PER_SAMPLE } from './engine-audio.js';
import { currentPitch } from './replay-slow-sound.js';

/** A burst's rounds are this close at most (seconds): a Fire Loop carried
 *  across them. A longer pause ends the burst. */
const BURST_GAP = 0.5;
/** How far ahead of a loop's end the next cycle is handed to the audio clock:
 *  two 60 Hz frames, so the round that arrives while the cycle plays has been
 *  handled by then and the decision is taken as late as it can be. */
const CHAIN_LOOKAHEAD = 0.03;
/** The trigger counts as held at a cycle's end when the next round is due no
 *  more than this long before it: a round a frame late has not arrived yet. */
const CHAIN_SLACK = 0.05;

/**
 * A stand-in `Volume <- Distance` for a manifest with no `layers`.
 *
 * Full at the muzzle, gone at 80 m. Not the script's own curve — that is the
 * point of `layers` — but the shape a vanilla hand weapon's near layer
 * actually has (the BAR's near loop dies at 3 m and its far loop at 80), so a
 * tree that has not been re-extracted still behaves like a battlefield rather
 * than like a 2D overlay.
 */
export const FALLBACK_RAMP = { dest: 'volume', source: 'distance',
                               envelope: 'ramp', params: [0, 80, 1, -1] };

/** How many pooled patches per weapon: that many shooters of one weapon
 *  heard at once (a slot plays one shooter's rounds back to back). In the
 *  game every soldier's gun is an object with its own patch, and what bounds
 *  how many sound is the sample's buffer: eight instances across every
 *  object (ledger SND-38). Three dropped a fourth shooter of one rifle, or
 *  set an earlier one's clock back (FHX-16). */
const PER_WEAPON = INSTANCES_PER_SAMPLE;

/** How long a slot is held after a round of a patch with any one-shot layer:
 *  a report's tail. A Fire Loop patch is held for its own cycle instead. */
const ONE_SHOT_HOLD = 1.0;

/** How long past a patch's last `Time` gate its slot stays its shooter's: a
 *  frame or two for the update that starts the gated sample. */
const GATE_MARGIN = 0.1;

/** Past this, `play` drops the shot rather than steal. A firefight of ten
 *  bots must not stack thirty patches through the page's limiter. */
const MAX_LIVE_SHOTS = 12;

/** A weapon's Reload slot is pooled under its name plus this. */
const RELOAD_KEY = '#reload';

/** And its clip's eject (slot 6) under its name plus this. */
const EJECT_KEY = '#eject';

/** Seconds after the trigger a layer's step `Volume <- Time` gate opens: the
 *  ramp's first parameter when it starts from nothing, else 0. */
function timeGate(layer) {
  let at = 0;
  for (const m of layer.modulators || []) {
    if (m.dest === 'volume' && m.source === 'time' && m.envelope === 'ramp'
        && (m.params?.[2] ?? 0) <= 0) {
      at = Math.max(at, m.params?.[0] ?? 0);
    }
  }
  return at;
}

class Slot {
  constructor(audio) {
    this.audio = audio;
    this.busyUntil = 0;
    // Seconds of the patch's own clock since its last trigger, and the
    // length its hold is on that clock (`update`).
    this.age = 0;
    this.holdFor = 0;
    // Whose rounds this patch is playing: the clock is his (the header).
    this.owner = null;
    // When its last round went off, for the buffer's steal (`#steal`).
    this.lastAt = -Infinity;
    this._pos = { x: 0, y: 0, z: 0 };
    this._quat = { x: 0, y: 0, z: 0, w: 1 };
  }
}

export class WorldFire {
  /**
   * @param {object} opts
   * @param {() => object} opts.listener  `ensureListener()`
   * @param {(relPath: string) => Promise<AudioBuffer|null>} opts.getBuffer
   *   resolves a layer `file` against the sounds tree (`modelSoundBuffer`)
   * @param {object} opts.manifest  `weapons.json`
   * @param {() => number} opts.master  0..1
   * @param {() => number} [opts.rand]
   */
  constructor({ listener, getBuffer, manifest = null, master = () => 1,
                rand = Math.random, now = null }) {
    this.getListener = listener;
    this.getBuffer = getBuffer;
    this.getMaster = master;
    this.rand = rand;
    // Seconds, for the slots' holds; a test hands in its own clock.
    this.now = now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()) * 0.001);
    this.manifest = null;
    // The camera's world point and facing, handed in by `update()`.
    this.listenerPosition = null;
    this.listenerForward = null;
    this.weapons = new Map();     // name -> { layers, fallback, slots, pending }
    this.shots = 0;
    this.dropped = 0;
    // Rounds that triggered their shooter's own patch again.
    this.retriggered = 0;
    // Rounds that took another shooter's patch with every one busy.
    this.stolen = 0;
    this.disposed = false;
    if (manifest) this.setManifest(manifest);
  }

  /** Adopt `weapons.json`. Decodes nothing until `prime` or the first shot. */
  setManifest(manifest) {
    this.manifest = manifest;
    this.weapons.clear();
    for (const [name, spec] of Object.entries(manifest?.weapons || {})) {
      const raw = spec?.layers?.length ? spec.layers : (spec?.file ? [{
        // A pre-`layers` manifest: the first-person pick as a single layer,
        // played once per round. `loop` is forced off below either way.
        file: spec.file,
        loop: !!spec.loop,
        volume: spec.volume ?? 1,
        minDistance: 2,
        priority: 0,
        trigger: null,
        stop: null,
        stereo: false,
        doppler: true,
        randomStartPitch: spec.randomStartPitch ?? null,
        relativePosition: null,
        modulators: [FALLBACK_RAMP],
      }] : null);
      if (!raw?.length) continue;
      // One cycle per round: see the module comment. Copied so the manifest
      // on disk keeps the script's own `loop` flag for anything else reading
      // it (the player's `playHandFire` still wants to know).
      const layers = raw.map(layer => ({ ...layer, loop: false }));
      // Keyed without case: `kits.json` says `MK23` where this says `Mk23`,
      // and the engine matches template names case-insensitively.
      this.weapons.set(name.toLowerCase(), {
        name,
        layers,
        fallback: !spec?.layers?.length,
        delay: spec?.delay ?? 0,
        // A Fire Loop patch: its slot is held one cycle, not a second.
        loopPatch: raw.every(layer => !!layer.loop),
        hold: null,
        slots: [],
        pending: null,
      });
      // The Reload slot (ledger SND-17), its own pooled entry: one trigger
      // as the change starts, every load waiting on its own `Time` gate, so
      // a slot is held until the last of them has played out. Its
      // `Volume <- Distance` ramps stop nearly every load at a metre.
      // The clip's eject (slot 6, ledger FA-7, SND-35) is pooled the same
      // way: one trigger when the last round's fire cycle is over. The
      // Garand's ping reaches 20 m, so a neighbour hears this one.
      for (const [edge, key] of [[spec?.reload, RELOAD_KEY], [spec?.eject, EJECT_KEY]]) {
        if (!edge?.layers?.length) continue;
        this.weapons.set(`${name.toLowerCase()}${key}`, {
          name: `${name}${key}`,
          layers: edge.layers.map(layer => ({ ...layer, loop: false })),
          fallback: false,
          delay: 0,
          loopPatch: false,
          sequence: true,
          hold: null,
          slots: [],
          pending: null,
        });
      }
    }
  }

  /** `name`'s clip leaves the gun at `position`: its eject slot, once. */
  playEject(name, position, owner = null) {
    return !!name && this.play(`${name}${EJECT_KEY}`, position, owner);
  }

  /** A magazine change by `name` at `position`: its Reload slot, once. */
  playReload(name, position, owner = null) {
    return !!name && this.play(`${name}${RELOAD_KEY}`, position, owner);
  }

  has(name) {
    return !!name && this.weapons.has(String(name).toLowerCase());
  }

  /** Decode a weapon's samples and build its first pool slot. Fire-and-forget. */
  prime(name) {
    const entry = name ? this.weapons.get(String(name).toLowerCase()) : null;
    if (!entry || entry.slots.length || entry.pending || this.disposed) {
      return entry?.pending ?? Promise.resolve(entry ?? null);
    }
    return this.#extend(entry);
  }

  /** Decode a weapon's samples and its edges': the report, the Reload slot
   *  and the clip's eject, each its own pooled entry. `play` drops a trigger
   *  whose entry has no slot yet, and an edge is one trigger a magazine, so an
   *  edge left to grow on its first use was silent once a magazine size of
   *  rounds later: a bot's first reload and his Garand's first clip ping
   *  (FA-7, SND-35). Primed with the report, each is heard the first time. */
  primeWeapon(name) {
    if (!name) return Promise.resolve([]);
    return Promise.all([name, `${name}${RELOAD_KEY}`, `${name}${EJECT_KEY}`].map(key => this.prime(key)));
  }

  /** One more pool slot for `entry`, up to `PER_WEAPON`. */
  #extend(entry) {
    entry.pending = this.#grow(entry)
      .then(() => entry, () => null)
      .finally(() => { entry.pending = null; });
    return entry.pending;
  }

  async #grow(entry) {
    if (this.disposed || entry.slots.length >= PER_WEAPON) return null;
    const listener = this.getListener?.();
    if (!listener) return null;
    const buffers = await loadLayerBuffers(entry.layers, file => this.getBuffer(file));
    if (this.disposed) return null;
    const layers = entry.layers.filter(l => buffers.get(l.file));
    if (!layers.length) return null;
    const audio = await loadEngineAudio(
      { template: entry.name, level: 'high', layers },
      {
        listener,
        getBuffer: async (relPath) => buffers.get(relPath) ?? this.getBuffer(relPath),
        headroom: WEAPON_HEADROOM,
        oneShotsOnTrigger: true,
        rand: this.rand,
      });
    if (!audio) return null;
    if (this.disposed) {
      audio.dispose();
      return null;
    }
    // The hold: a Fire Loop patch's longest cycle at its slowest start pitch
    // (`randomStartPitch` down), plus the patch's delay.
    if (entry.hold === null) {
      let cycle = 0;
      let tail = 0;
      let gate = 0;
      // The shortest a cycle ever plays, for the loop that is carried across
      // a burst: the shortest layer at its highest start pitch.
      let period = Infinity;
      for (const layer of layers) {
        const down = layer.randomStartPitch?.[1] ?? 0;
        const up = layer.randomStartPitch?.[0] ?? 0;
        const duration = buffers.get(layer.file)?.duration ?? 0;
        if (duration > 0) period = Math.min(period, duration / (1 + up));
        cycle = Math.max(cycle, duration / Math.max(0.5, 1 - down));
        tail = Math.max(tail, timeGate(layer) + duration / Math.max(0.5, 1 - down));
        gate = Math.max(gate, timeGate(layer));
      }
      // A report is held past its last gate, so another shooter's round does
      // not set this one's clock back while a sample still waits on it.
      entry.period = Number.isFinite(period) && period > 0.02 ? period : 0;
      entry.hold = entry.sequence ? Math.max(tail, ONE_SHOT_HOLD)
        : (entry.loopPatch && cycle > 0 ? cycle
          : Math.max(ONE_SHOT_HOLD, gate > 0 ? gate + GATE_MARGIN : 0)) + (entry.delay || 0);
    }
    audio.setMaster(0);   // silent until a round asks for it
    // `start` is what primes the one-shot pool without playing anything: with
    // `oneShotsOnTrigger` every layer is non-loop after the force-off above,
    // so `start`'s "play the loops now" pass is empty and `trigger` is the
    // only thing that ever makes a noise.
    audio.start();
    const slot = new Slot(audio);
    entry.slots.push(slot);
    return slot;
  }

  /**
   * One round from `name` at `position` (world space, `{x,y,z}`), fired by
   * `owner` (any value that stands for the shooter; null when the caller
   * names none). A shooter's rounds all trigger one patch (the header).
   *
   * Fire-and-forget: a shot cannot wait on a decode, so the first round of a
   * weapon is silent and every one after it is not. `prime` ahead of the
   * fight when the shooter's weapon is already known.
   */
  play(name, position, owner = null, { next = null } = {}) {
    if (this.disposed || !name) return false;
    const entry = this.weapons.get(String(name).toLowerCase());
    if (!entry) return false;
    this.shots += 1;
    const now = this.now();
    // Only the replay knows the seconds to this shooter's next round
    // (Infinity for none). In slow motion the audio clock and recording run
    // at different rates, so let the events themselves start each cycle.
    const replayLoop = entry.loopPatch && entry.period > 0 && next !== null && owner != null;
    const pitch = replayLoop ? currentPitch() : 1;
    // Join adjacent cycles only when the next recorded round falls within
    // the audio scheduler's lookahead of this cycle ending. Carrying every
    // gap under half a second played 27 reports for 17 rounds on Berlin:
    // the 83 ms loop lapped the recording's 133 ms spacing, and separate
    // taps sounded like a continuous burst. Let short samples play out and
    // wait for the next event. A close fit (Sten) still plays gaplessly.
    const hold = replayLoop && pitch === 1 && next <= BURST_GAP && next <= entry.period + CHAIN_LOOKAHEAD;
    if (replayLoop && pitch === 1) {
      const going = entry.slots.find(s => s.owner === owner && s.chainEnd !== undefined);
      if (going && now < going.chainEnd - 1e-3) {
        if (position) { going._pos.x = position.x; going._pos.y = position.y; going._pos.z = position.z; }
        if (hold) going.heldUntil = now + next;
        else going.chainEnd = undefined;
        return true;
      }
    }
    // The shooter's own patch first, busy or not: his round is a trigger of
    // the patch his last one triggered.
    let slot = owner != null ? entry.slots.find(s => s.owner === owner) : null;
    if (slot) {
      this.retriggered += 1;
    } else {
      slot = entry.slots.find(s => s.busyUntil <= now);
      if (!slot && entry.slots.length < PER_WEAPON) {
        if (!entry.pending) this.#extend(entry);
        this.dropped += 1;
        return false;
      }
      if (slot && this.liveShots() >= MAX_LIVE_SHOTS) {
        this.dropped += 1;
        return false;
      }
      if (!slot) {
        // Every patch is another shooter's, and the pool is as large as the
        // sample's buffer: the buffer's own steal decides (`#steal`).
        slot = this.#steal(entry, position);
        if (!slot) {
          this.dropped += 1;
          return false;
        }
        this.stolen += 1;
      }
    }
    if (slot.owner !== owner) slot.chainEnd = undefined;
    slot.owner = owner;
    const listener = this.getListener?.();
    if (!listener) return false;
    if (position) {
      slot._pos.x = position.x; slot._pos.y = position.y; slot._pos.z = position.z;
    }
    slot.audio.setMaster(this.getMaster());
    // Snapped: this round's panners and gains, now, not eased over from
    // wherever this slot's last shooter stood.
    slot.audio.update({
      dt: 0,
      position: slot._pos,
      quaternion: slot._quat,
      listenerPosition: this.#ear(listener),
      listenerForward: this.listenerForward,
      snap: true,
    });
    const started = slot.audio.trigger();
    slot.armed = true;
    slot.lastAt = now;
    // Held while the round sounds (the header): a Fire Loop patch for one
    // cycle, so the shooter's next round takes the same slot; anything else
    // for a second, enough to keep a report's tail from being stolen.
    slot.holdFor = (entry.hold ?? ONE_SHOT_HOLD + (entry.delay || 0)) / pitch;
    slot.busyUntil = now + slot.holdFor;
    slot.age = 0;
    // The loop goes on from where this cycle ends while the trigger is held,
    // which the next round's arrival (or the caller's word that none comes)
    // says: `update` hands each next cycle to the audio clock.
    if (hold) {
      slot.chainEnd = now + entry.period;
      slot.heldUntil = now + next;
    } else {
      slot.chainEnd = undefined;
    }
    // Keep one spare for overlapping replay bursts. Waiting for another
    // shooter to need the slot loses that round while the slot is built
    // (Berlin, both players at 3541.695). Live fire still grows on demand.
    if (replayLoop && !entry.pending && entry.slots.length < PER_WEAPON
        && entry.slots.every(s => s.busyUntil > now)) this.#extend(entry);
    // A reload's loads all wait on their own gates, so none starts here.
    return started > 0 || !!entry.sequence;
  }

  /**
   * A Fire Loop is one sample played over and over for as long as the trigger
   * is held (`stop finishsample`: the cycle in flight plays out on release),
   * whatever the weapon's own rate of fire. A round per cycle, as this played
   * it, left a gap whenever the rounds were further apart than the sample
   * (the Sten's 0.111 s loop against rounds 0.133 s apart: 22 ms of silence a
   * round) and set each cycle's start by the frame the round was handled on.
   * For rounds close enough to carry (see `play`), the next cycle is handed
   * to the audio clock to begin exactly as the last ends.
   */
  #carry(entry, slot, now) {
    if (slot.chainEnd === undefined) return;
    if (now < slot.chainEnd - CHAIN_LOOKAHEAD) return;
    if (!(slot.heldUntil >= slot.chainEnd - CHAIN_SLACK)) {
      slot.chainEnd = undefined;
      return;
    }
    // A stalled page begins again from now rather than catching up.
    if (now - slot.chainEnd > entry.period) slot.chainEnd = now;
    slot.audio.trigger(Math.max(0, slot.chainEnd - now), { carry: true });
    slot.busyUntil = slot.chainEnd + (entry.hold ?? ONE_SHOT_HOLD);
    slot.age = 0;
    slot.holdFor = entry.hold ?? ONE_SHOT_HOLD;
    slot.lastAt = now;
    slot.armed = true;
    slot.chainEnd += entry.period;
  }

  /**
   * The patch a round takes when all of its weapon's are busy, by the rule
   * the game's sample buffer steals an instance with (ledger SND-38,
   * `0x00800aa0`): a Fire Loop patch, whose samples are the buffer's loops,
   * gives up the one farthest from the listener, and only to a nearer
   * shooter (otherwise the round goes unheard); anything else gives up the
   * one whose round went off longest ago.
   */
  #steal(entry, position) {
    if (!entry.slots.length) return null;
    if (entry.loopPatch) {
      const ear = this.#ear(this.getListener?.());
      const away = p => Math.hypot(p.x - ear.x, p.y - ear.y, p.z - ear.z);
      let far = null;
      let farAt = -Infinity;
      for (const slot of entry.slots) {
        const d = away(slot._pos);
        if (d > farAt) { far = slot; farAt = d; }
      }
      return position && away(position) < farAt ? far : null;
    }
    return entry.slots.reduce((a, b) => (b.lastAt < a.lastAt ? b : a));
  }

  liveShots() {
    const now = this.now();
    let n = 0;
    for (const entry of this.weapons.values()) {
      for (const slot of entry.slots) if (slot.busyUntil > now) n += 1;
    }
    return n;
  }

  /**
   * One frame: track the listener, and run every pooled patch's clock against
   * it. The page calls this once a frame with the camera's world point and
   * facing; without it a round's `Time`-gated layers never come due -- the
   * K98's bolt at 1.18 s, its casings, and the echo shells a 150 m listener
   * hears 0.33 s late -- because a patch only advances when it is updated.
   */
  update(dt, listenerPosition, listenerForward = null) {
    if (this.disposed) return;
    if (listenerPosition) {
      this.listenerPosition = {
        x: listenerPosition.x, y: listenerPosition.y, z: listenerPosition.z,
      };
    }
    if (listenerForward) {
      this.listenerForward = {
        x: listenerForward.x, y: listenerForward.y, z: listenerForward.z,
      };
    }
    const ear = this.#ear(this.getListener?.());
    const master = this.getMaster();
    const now = this.now();
    for (const entry of this.weapons.values()) {
      for (const slot of entry.slots) {
        this.#carry(entry, slot, now);
        slot.age += dt > 0 ? dt : 0;
        // A hold covers its patch's last gate, so a load still armed past it
        // was never heard (the listener stood outside its band: a reload's
        // metre, an echo's hundred) and must not go off when he later walks
        // into it. The slot is nobody's from then on.
        //
        // The hold is the wall clock's and the patch's gates are the frames':
        // a page frame is at most 0.1 s of patch time however long it took,
        // so a page under 10 frames a second runs its patches slower than the
        // clock, and a magazine change's loads (up to 3.6 s of gates) were let
        // go before their gates came due: a heavy replay played none of a
        // nearby soldier's reload. The slot is held until the patch itself
        // has run the hold's length.
        if (slot.busyUntil > 0 && slot.busyUntil <= now && slot.armed !== false
            && slot.age < slot.holdFor) {
          slot.busyUntil = now + (slot.holdFor - slot.age);
        }
        if (slot.busyUntil > 0 && slot.busyUntil <= now) {
          if (slot.armed !== false) slot.audio.disarmPending();
          slot.armed = false;
          slot.owner = null;
        }
        slot.audio.setMaster(slot.busyUntil > 0 ? master : 0);
        slot.audio.update({
          dt,
          position: slot._pos,
          quaternion: slot._quat,
          listenerPosition: ear,
          listenerForward: this.listenerForward,
        });
      }
    }
  }

  /**
   * Where the listener is: the camera point `update()` is handed every frame,
   * or, before the first frame, the listener's own world matrix.
   *
   * Never the shooter. `play` used to fall back to the round's own position,
   * and the page never called `update()`, so every bot's round was measured
   * from zero metres: the patch's near layers -- the K98's `stereo` report,
   * its bolt and casings, all unpanned -- at full gain in both ears and its
   * far layers silent. A rifle across the map played as if it were fired
   * from the listener's own shoulder.
   */
  #ear(listener) {
    if (this.listenerPosition) return this.listenerPosition;
    const e = listener?.matrixWorld?.elements;
    if (e) return { x: e[12], y: e[13], z: e[14] };
    const p = listener?.position;
    return p ? { x: p.x, y: p.y, z: p.z } : { x: 0, y: 0, z: 0 };
  }

  dispose() {
    this.disposed = true;
    for (const entry of this.weapons.values()) {
      for (const slot of entry.slots) slot.audio.dispose();
      entry.slots = [];
    }
    this.weapons.clear();
  }

  /** What the pool is doing, for headless checks. */
  snapshot() {
    const weapons = [];
    for (const entry of this.weapons.values()) {
      weapons.push({
        name: entry.name,
        fallback: entry.fallback,
        layers: entry.layers.length,
        hold: entry.hold,
        slots: entry.slots.length,
        voices: entry.slots.reduce((n, s) => n + s.audio.voices.length, 0),
      });
    }
    return {
      weapons,
      shots: this.shots,
      dropped: this.dropped,
      retriggered: this.retriggered,
      stolen: this.stolen,
      live: this.liveShots(),
    };
  }
}
