// The hand weapon's report: the per-round one-shots and the Fire Loop, the
// burst's press and release, the magazine change's foley and the clip's
// eject, on one shared
// bus, from `models/sounds/weapons.json`. Owns the manifest promise, the bus
// and the loop voice. Lifted out of hand-weapon.js
// (features/vehicle-instance-refactor).

import { INSTANCES_PER_SAMPLE, WEAPON_HEADROOM } from './engine-audio.js';

/**
 * `name`'s entry in a `weapons.json`, matched without regard to case. The
 * kit data and the weapon manifest spell some names differently (`kits.json`
 * `MK23`, `BrowningHipo`, `grenadeallies` against `Mk23`, `Browninghipo`,
 * `GrenadeAllies`), and the engine looks templates up case-insensitively.
 */
export function weaponSpec(manifest, name) {
  const weapons = manifest?.weapons;
  if (!weapons || !name) return null;
  if (weapons[name]) return weapons[name];
  if (!manifest._byLowerName) {
    Object.defineProperty(manifest, '_byLowerName', {
      value: new Map(Object.entries(weapons).map(([key, spec]) => [key.toLowerCase(), spec])),
    });
  }
  return manifest._byLowerName.get(String(name).toLowerCase()) ?? null;
}

/**
 * Built once by `createHandWeapon`. `page` is the narrow bag of getters it
 * builds, naming what this module reads:
 * `AUDIO_OFF`, `audioListener`, `bust`, `masterVolume`, `MODELS_BASE`,
 * `modelSoundBuffer`, `weaponToken`.
 */
export function createHandFireSound(page) {
  const sound = {};

  // --- the shot it makes -------------------------------------------------------
  //
  // Per-round one-shots from `models/sounds/<Name>.mp3` — the fire sample
  // `extract_weapon_sounds.py` picked out of the weapon's own `.ssc`, with the
  // authored volume, pitch jitter and time gate riding alongside in
  // `weapons.json`. The vehicle guns hold a muted loop and gate it with gain
  // because their fire is authored as a loop patch on a vehicle that outlives
  // any burst; a hand weapon's round is an event, so each shot gets its own
  // BufferSource into one shared bus. Overlap comes free — a Thompson's 0.1 s
  // loop cycle at 700 rpm stacks instead of restarting, so rapid fire never
  // cuts its own tail off — and the bus follows the master volume from
  // updateAudio like every other voice on the page. Decodes go through the
  // shared cache, so the one-decode-per-wav rule holds here too.
  sound.weaponSoundsIndex = null;   // promise for models/sounds/weapons.json
  sound.handFireBus = null;         // every hand-shot voice sums here

  function weaponSoundsManifest() {
    if (!sound.weaponSoundsIndex) {
      sound.weaponSoundsIndex = fetch(`${page.MODELS_BASE}/sounds/weapons.json${page.bust()}`)
        .then(r => (r.ok ? r.json() : null))
        .catch(() => null)
        // A fetch that lost its race with the page's own load storm must not
        // memoise silence for the rest of the session: drop the cached promise
        // so the next weapon — or the next shot, through `refetchHandFireSound`
        // — asks again. Only a manifest that actually arrived is kept.
        .then(doc => { if (!doc) sound.weaponSoundsIndex = null; return doc; });
    }
    return sound.weaponSoundsIndex;
  }

  /** Resolve + decode `name`'s fire sample; inert until a shot actually plays
   *  it. Takes the bare template name rather than `hw` so `loadHandWeapon` can
   *  fire this off *before* `hw` exists — see the call site's comment on why
   *  that ordering is the whole fix for a shot going silent right after spawn. */
  async function fetchHandFireSound(name) {
    if (page.AUDIO_OFF) return null;
    const manifest = await weaponSoundsManifest();
    const spec = weaponSpec(manifest, name);
    if (!spec) return null;   // a quiet weapon (binoculars), or a mod without the tree
    const buffer = await page.modelSoundBuffer(`sounds/${spec.file}`);
    if (!buffer) return null;
    // A `randomPlay` fire patch: one load per round (ledger SND-15), `null`
    // for a load that is silent at the muzzle. Decoded up front, like the
    // pick itself, so a round never waits on one.
    let picks = null;
    if (Array.isArray(spec.randomPlay) && spec.randomPlay.length > 1) {
      picks = await Promise.all(spec.randomPlay.map(file => (
        !file ? null : file === spec.file ? buffer : page.modelSoundBuffer(`sounds/${file}`))));
    }
    // The burst's edges (`extract_weapon_sounds._burst_edges`): the Fire
    // Loop's one-shots once a press, and what a stop triggers. Decoded up
    // front with the report; a manifest from before them has neither.
    const decode = async pick => {
      const edge = await page.modelSoundBuffer(`sounds/${pick.file}`);
      return edge ? { ...pick, buffer: edge } : null;
    };
    const press = (await Promise.all((spec.press || []).map(decode))).filter(Boolean);
    // The Fire slot's other one-shots (`_fire_companions`): the Bazooka's
    // launch hiss, the K98's bolt. They sound with every report.
    const also = (await Promise.all((spec.also || []).map(decode))).filter(Boolean);
    const release = [];
    for (const group of spec.release || []) {
      const loaded = (await Promise.all((group.picks || []).map(decode))).filter(Boolean);
      if (loaded.length) release.push({ ...group, picks: loaded });
    }
    // The Reload slot, played as a magazine change starts (ledger SND-17):
    // each load on its own `Volume <- Time` gate, its `delay`.
    let reload = null;
    if (spec.reload?.picks?.length) {
      const loaded = (await Promise.all(spec.reload.picks.map(decode))).filter(Boolean);
      if (loaded.length) reload = { ...spec.reload, picks: loaded };
    }
    // The clip's eject, slot 6 (`FireArms::EjectClip`, ledger FA-7, SND-35):
    // the M1 Garand's ping, once the last round's fire cycle is over.
    let eject = null;
    if (spec.eject?.picks?.length) {
      const loaded = (await Promise.all(spec.eject.picks.map(decode))).filter(Boolean);
      if (loaded.length) eject = { ...spec.eject, picks: loaded };
    }
    const fire = { spec, buffer, picks, press, also, release, reload, eject };
    fire.playRelease = info => playHandRelease(fire, info);
    fire.playReload = () => playSlot(fire.reload);
    fire.playEject = () => playSlot(fire.eject);
    return fire;
  }

  /** One more try for a weapon whose report never landed, asked from the shot
   *  path. Once per weapon: a fetch is cheap, but a round is not the place to
   *  queue one every time the trigger falls. */
  function refetchHandFireSound(hw) {
    if (hw.fireRetry) return;
    hw.fireRetry = true;
    const token = page.weaponToken;
    fetchHandFireSound(hw.name).then(fire => {
      if (fire && page.weaponToken === token) hw.fire = fire;
    });
  }

  // The plays of each sample still sounding, oldest first: the game's buffer
  // instance pool (`INSTANCES_PER_SAMPLE`, ledger SND-14) holds eight, and a
  // ninth takes the oldest. A 13-round-a-second Skorpion over a 0.66 s
  // shot-and-tail is nine deep without it.
  const handFirePlays = new Map();

  function ensureHandFireBus(ctx) {
    if (!sound.handFireBus) {
      sound.handFireBus = ctx.createGain();
      sound.handFireBus.gain.value = page.masterVolume() * WEAPON_HEADROOM;
      sound.handFireBus.connect(page.audioListener.getInput());
    }
    return sound.handFireBus;
  }

  // The active Fire Loop voice, for weapons whose .ssc marks the fire patch
  // `loop` + `stop FinishSample`: the engine starts the loop when the trigger
  // closes and, on release, lets the playing cycle run out rather than cutting
  // it. Web Audio spells FinishSample as `source.loop = false` mid-play — the
  // buffer is one authored cycle, so it ends exactly at the boundary.
  sound.handFireLoop = null;

  function startHandFireLoop(fire) {
    if (sound.handFireLoop || !fire || !page.audioListener || page.masterVolume() <= 0) return;
    // A new loop is a new press of the latched Fire Loop: its one-shots (a
    // spin-up) sound once, with the loop (ledger SND-14).
    const ctx = page.audioListener.context;
    retrigger(fire.press, ctx);
    for (const pick of fire.press || []) playEdge(fire.press, pick);
    const source = ctx.createBufferSource();
    source.buffer = fire.buffer;
    source.loop = true;
    // The script's own per-play jitter (`randomStartPitch 0.02/0.01` on the
    // distance layer); the close stereo layer plays straight.
    const gain = ctx.createGain();
    gain.gain.value = Math.min(fire.spec.volume ?? 1, 1);
    source.connect(gain);
    gain.connect(ensureHandFireBus(ctx));
    source.onended = () => {
      try { source.disconnect(); gain.disconnect(); } catch (_) {}
      if (sound.handFireLoop && sound.handFireLoop.source === source) sound.handFireLoop = null;
    };
    try { source.start(); sound.handFireLoop = { source, gain }; } catch (_) {}
  }

  function releaseHandFireLoop() {
    // FinishSample: the cycle in flight completes, nothing is cut.
    if (sound.handFireLoop) sound.handFireLoop.source.loop = false;
    sound.handFireLoop = null;
  }

  // A replay's followed soldier's Fire Loop: the medic bag's tear, the
  // wrench's clank. Their `MedPack.ssc` and `RepairPack.ssc` are stereo loops
  // whose `Volume <- Distance` ramp is 1 to 1 m, so only the man using one
  // hears it; the replay plays it for him on this bus, as the player's own
  // plays, and never for anyone else. Its own voice, so a replay never
  // touches the player's `handFireLoop`. `fire` null (or one with no loop
  // patch) usually lets the cycle finish. The medic bag stops at the last
  // heal so the rest of its 1.48 s sample cannot play over full health.
  sound.replayFireLoop = null;

  function setReplayFireLoop(fire, cutOnRelease = false) {
    const live = sound.replayFireLoop;
    const want = fire?.spec?.loop && fire.buffer ? fire : null;
    if (live && live.fire === want) return;
    if (live) {
      if (live.cutOnRelease) live.source.stop();
      else live.source.loop = false;
      sound.replayFireLoop = null;
    }
    if (!want || !page.audioListener || page.masterVolume() <= 0) return;
    const ctx = page.audioListener.context;
    const source = ctx.createBufferSource();
    source.buffer = want.buffer;
    source.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = Math.min(want.spec.volume ?? 1, 1);
    source.connect(gain);
    gain.connect(ensureHandFireBus(ctx));
    const entry = { source, gain, fire: want, cutOnRelease };
    source.onended = () => {
      try { source.disconnect(); gain.disconnect(); } catch (_) {}
      if (sound.replayFireLoop === entry) sound.replayFireLoop = null;
    };
    try { source.start(); sound.replayFireLoop = entry; } catch (_) {}
  }

  // --- one clock a patch -------------------------------------------------------
  //
  // A sample behind a `Volume <- Time` gate does not start when its patch is
  // triggered. It starts on the first update that finds its volume above zero
  // (`SoundPatch__updateSample` 0x00802a40), and the patch has ONE clock,
  // which every trigger sets back to nothing (`SoundPatch__trigger`
  // 0x008030a0: `+0x84 = 0`, every sample's started and played flags
  // cleared; ledger SND-14, SND-23, SND-33). So a trigger that lands while a
  // gated sample is still waiting starts its wait over, and the sample is
  // heard once, its gate after the LAST trigger: the M1 Garand's five casings
  // ring 0.8 s after the clip's last round, not 0.8 s after each of the
  // eight. A sample already sounding is not touched; it plays out.
  //
  // `waiting` is that rule for the manifest's flattened `delay`s: the plays of
  // each patch that are scheduled and not yet begun, keyed by the object that
  // stands for the patch (the weapon's `fire` for slot 0, its `press` list
  // for the Fire Loop, a release group, the reload).
  const waiting = new WeakMap();

  /** A trigger of `patch`: every play of it still behind its gate is taken
   *  back, and the caller schedules the patch again from now. */
  function retrigger(patch, ctx) {
    const held = patch && waiting.get(patch);
    if (!held?.length) return;
    const now = ctx.currentTime;
    for (const play of held) {
      if (play.at <= now || play.ended) continue;
      play.ended = true;
      play.source.onended = null;
      try { play.source.stop(); } catch (_) {}
      try { play.source.disconnect(); play.gain.disconnect(); } catch (_) {}
      const plays = handFirePlays.get(play.buffer);
      const at = plays ? plays.indexOf(play) : -1;
      if (at >= 0) plays.splice(at, 1);
    }
    held.length = 0;
  }

  /**
   * One sample of `patch`, as a round's one-shot plays: its own gain, jitter
   * and time gate, on the shared bus, under the instance cap. `pick` carries
   * `volume`, `randomStartPitch` and `delay` as the manifest writes them.
   */
  function startSample(patch, buffer, pick) {
    const ctx = page.audioListener.context;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    // The script's own per-play jitter, rolled per play: a burst reads as
    // many rounds rather than one report stuttering.
    const [up = 0, down = 0] = pick.randomStartPitch || [];
    source.playbackRate.value = 1 + (Math.random() * (up + down) - down);
    const gain = ctx.createGain();
    // The M1's report says `volume 10`, and the engine plays it at 1: a
    // sample's volume is clamped to 0..1 (ledger SND-27). The manifest keeps
    // the number as written and the clamp is here.
    gain.gain.value = Math.min(pick.volume ?? 1, 1);
    source.connect(gain);
    gain.connect(ensureHandFireBus(ctx));
    // `delay` is the script's own `Volume <- Time` gate: the knife's swish
    // lands 0.4 s into the swing, and starting it early would un-author that.
    const play = { source, gain, buffer, at: ctx.currentTime + (pick.delay || 0), ended: false };
    capInstances(play);
    if (patch && play.at > ctx.currentTime) {
      let held = waiting.get(patch);
      if (!held) waiting.set(patch, held = []);
      held.push(play);
    }
    try { source.start(play.at); } catch (_) {}
    return play;
  }

  /** One edge sample of `patch`, if the page can sound it. */
  function playEdge(patch, pick) {
    if (!pick?.buffer || !page.audioListener || page.masterVolume() <= 0) return;
    startSample(patch, pick.buffer, pick);
  }

  /**
   * The burst is over (`gun-cycle.js` `releaseTick`, ledger SND-12, SND-16):
   * Release and Shell Bounce, and MG distance when `distance` says its gate
   * opened. A `randomPlay` patch rolls one of its `loads` (silence counted,
   * SND-15), and a roll onto a load the shooter does not hear plays nothing.
   */
  function playHandRelease(fire, { distance = false } = {}) {
    for (const group of fire?.release || []) {
      if (group.slot === 4 && !distance) continue;
      playSlot(group);
    }
  }

  /** One trigger of a slot's group: every pick, or one rolled `load` of a
   *  `randomPlay` patch (a roll onto a load the shooter does not hear plays
   *  nothing). The release slots and the Reload slot alike. */
  function playSlot(group) {
    if (!group?.picks?.length) return;
    // The slot's patch is triggered: what it still held behind a gate waits
    // again from now (`retrigger`).
    if (page.audioListener) retrigger(group, page.audioListener.context);
    if (group.randomPlay) {
      const load = Math.floor(Math.random() * (group.loads || group.picks.length));
      playEdge(group, group.picks.find(pick => pick.load === load));
    } else {
      for (const pick of group.picks) playEdge(group, pick);
    }
  }

  /** Hold `play`'s buffer to the game's eight instances (SND-14), oldest out
   *  first. */
  function capInstances(play) {
    const { buffer, source, gain } = play;
    let plays = handFirePlays.get(buffer);
    if (!plays) handFirePlays.set(buffer, plays = []);
    while (plays.length >= INSTANCES_PER_SAMPLE) {
      const stolen = plays.shift();
      stolen.ended = true;
      stolen.source.onended = null;
      try { stolen.source.stop(); } catch (_) {}
      try { stolen.source.disconnect(); stolen.gain.disconnect(); } catch (_) {}
    }
    plays.push(play);
    source.onended = () => {
      play.ended = true;
      const at = plays.indexOf(play);
      if (at >= 0) plays.splice(at, 1);
      try { source.disconnect(); gain.disconnect(); } catch (_) {}
    };
  }

  /**
   * The plays the hand weapon has out, for a test to count: one row a play,
   * `duration` its buffer's and `waiting` true while it is still behind its
   * gate. Not read by the page.
   */
  function handFireVoices() {
    const ctx = page.audioListener?.context;
    const rows = [];
    for (const [buffer, plays] of handFirePlays) {
      for (const play of plays) {
        rows.push({ duration: buffer.duration, at: play.at,
                    waiting: !!ctx && play.at > ctx.currentTime });
      }
    }
    return rows;
  }

  function playHandFire(fire) {
    if (!fire || !page.audioListener || page.masterVolume() <= 0) return;
    const ctx = page.audioListener.context;
    // A context built before the first gesture starts suspended and stays that
    // way until something resumes it. Pulling a trigger is a gesture, and when
    // the listener was created by a load rather than by a click this is the
    // difference between an audible session and a silent one.
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    // A looped fire patch is trigger-held, not per-round: `onShot` only has to
    // make sure the loop is running.
    if (fire.spec.loop) {
      startHandFireLoop(fire);
      return;
    }
    // The round triggers the Fire patch: its clock starts over, and with it
    // every sample of the last round still waiting on its gate (`retrigger`).
    retrigger(fire, ctx);
    // This round's load of a `randomPlay` patch; a roll onto a load that is
    // silent where the shooter stands plays nothing.
    let buffer = fire.buffer;
    if (fire.picks) {
      buffer = fire.picks[Math.floor(Math.random() * fire.picks.length)] ?? null;
      if (!buffer) return;
    }
    startSample(fire, buffer, fire.spec);
    for (const pick of fire.also || []) playEdge(fire, pick);
  }

  Object.assign(sound, {
    ensureHandFireBus,
    fetchHandFireSound,
    handFireVoices,
    playHandFire,
    playHandRelease,
    refetchHandFireSound,
    releaseHandFireLoop,
    setReplayFireLoop,
    weaponSoundsManifest,
  });
  return sound;
}
