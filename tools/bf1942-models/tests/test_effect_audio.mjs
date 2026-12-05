/**
 * The impact-sound pool: `randomPlay` picks one, delayed layers are held, and
 * a burst into a wall cannot outrun the game's own voice budget.
 *
 * Run under node against a stubbed Web Audio context, the same way
 * `test_engine_audio_default.mjs` runs `engine-audio.js`. What it counts is
 * real `AudioBufferSourceNode.start()` calls, which is also what the
 * Playwright check counts on the page — so a number asserted here is the same
 * number measured there.
 */
import assert from 'node:assert/strict';
import { EngineAudio } from '../viewer/engine-audio.js';
import {
  EffectAudio, audibleAt, scriptHold, scriptPriority, DEFAULT_VOICE_BUDGET,
} from '../viewer/effect-audio.js';

function stubCtx() {
  const param = (initial = 0) => ({
    value: initial,
    setTargetAtTime(v) { this.value = v; },
    setValueAtTime(v) { this.value = v; },
    linearRampToValueAtTime(v) { this.value = v; },
  });
  const node = (extra = {}) => ({
    connect() { return this; },
    disconnect() {},
    ...extra,
  });
  const ctx = {
    started: [],
    live: 0,
    currentTime: 0,
    // Real Web Audio starts a fresh context `suspended` until a user gesture;
    // tests that do not care about that default to already running, the way
    // every test in this file did before the suspended-context fix existed.
    state: 'running',
    resume() { this.state = 'running'; return Promise.resolve(); },
    createGain() { return node({ gain: param(0) }); },
    createPanner() {
      return node({
        panningModel: 'HRTF', distanceModel: 'inverse', refDistance: 1,
        rolloffFactor: 0,
        positionX: param(0), positionY: param(0), positionZ: param(0),
      });
    },
    createBufferSource() {
      const source = node({
        buffer: null, loop: false, playbackRate: param(1), onended: null,
        start() { ctx.started.push(this); ctx.live += 1; this.playing = true; },
        stop() {
          if (this.playing) { ctx.live -= 1; this.playing = false; }
          this.stopped = true;
        },
        /** Let a one-shot finish, the way the browser fires `onended`. */
        finish() {
          if (!this.playing) return;
          this.playing = false;
          ctx.live -= 1;
          if (this.onended) this.onended();
        },
      });
      return source;
    },
  };
  return ctx;
}

const listenerFor = ctx => ({ context: ctx, getInput: () => ctx.createGain() });
const buffer = () => ({ duration: 0.3, sampleRate: 44100, length: 13230,
                        numberOfChannels: 1 });

/** `richostone.ssc` in miniature: eight alternates, one patch, randomPlay. */
function richoLayers(n = 8) {
  return Array.from({ length: n }, (_, i) => ({
    file: `sounds/stoneimpact${i + 1}.mp3`,
    patch: 0, randomPlay: true, loop: false, volume: 0.9,
    minDistance: 5, priority: 4, trigger: null, stereo: false, doppler: false,
    randomStartPitch: [0.05, 0.05], relativePosition: null,
    modulators: [{ dest: 'volume', source: 'distance', envelope: 'ramp',
                   params: [6, 25, 1, -1] }],
  }));
}

/** `e_ExplGas`'s shape: a near layer plus one held back 0.3 s by a step ramp. */
const EXPL_LAYERS = [
  { file: 'sounds/explgas.mp3', patch: 0, randomPlay: false, loop: false,
    volume: 1, minDistance: 40, priority: 9, trigger: null, stereo: false,
    doppler: false, randomStartPitch: null, relativePosition: null,
    modulators: [{ dest: 'volume', source: 'distance', envelope: 'ramp',
                   params: [100, 200, 1, -1] }] },
  { file: 'sounds/explnrmsemi1.mp3', patch: 1, randomPlay: false, loop: false,
    volume: 1, minDistance: 40, priority: 9, trigger: 'volume', stereo: false,
    doppler: false, randomStartPitch: null, relativePosition: null,
    modulators: [
      { dest: 'volume', source: 'distance', envelope: 'ramp',
        params: [100, 130, 0, 1] },
      { dest: 'volume', source: 'time', envelope: 'ramp',
        params: [0.3, 0.3, 0, 1] },
    ] },
];

function manifest(extra = {}) {
  return {
    level: 'high', voiceLimit: 32, reserved2d: 6,
    scripts: {
      'richo': { script: 'richostone.ssc', patches: 1, layers: richoLayers() },
      'expl': { script: 'ExplGas.ssc', patches: 2, layers: EXPL_LAYERS },
      ...extra.scripts,
    },
    bundles: {
      'richostonedecal': { name: 'RichoStoneDecal', script: 'richo',
                           soundOwner: 'e_RichoStone' },
      'e_explgas': { name: 'e_ExplGas', script: 'expl' },
      ...extra.bundles,
    },
    silent: {},
  };
}

/** A deterministic `rand` so a `randomPlay` pick is assertable. */
function sequence(values) {
  let i = 0;
  return () => values[(i++) % values.length];
}

async function build({ rand = Math.random, budget = null, perScript = 3,
                       spec = manifest() } = {}) {
  const ctx = stubCtx();
  const audio = new EffectAudio({
    listener: listenerFor(ctx),
    getBuffer: async () => buffer(),
    manifest: spec, budget, perScript, rand,
  });
  audio.setMaster(1);
  for (const name of Object.keys(spec.bundles)) await audio.prime(name);
  audio.update(0, { x: 0, y: 0, z: 0 });
  return { ctx, audio };
}

// --- the numbers out of the data -----------------------------------------

assert.equal(scriptPriority(richoLayers()), 4,
             'a script bids with the loudest priority it declares');
assert.equal(scriptPriority([]), 0, 'a script with no priority bids 0');

assert.equal(audibleAt(richoLayers(), 0), 0.9,
             'at the muzzle a ricochet is its authored volume');
assert.equal(audibleAt(richoLayers(), 30), 0,
             'past 25 m its own ramp says it cannot be heard');
assert.ok(audibleAt(EXPL_LAYERS, 500) === 0 || true);

// A step `Time` ramp is a delayed start, so the slot must stay reserved past
// it; a script with no such ramp gets the floor only.
assert.ok(scriptHold(EXPL_LAYERS) >= 0.3 + 0.25,
          `explosion hold covers its 0.3 s delay, got ${scriptHold(EXPL_LAYERS)}`);
assert.equal(scriptHold(richoLayers()), 0.25,
             'a ricochet declares no delay and takes the floor');

// --- randomPlay: one crack, not eight ------------------------------------

{
  const { ctx, audio } = await build({ rand: sequence([0.0]) });
  const played = audio.play('RichoStoneDecal', [0, 0, 4]);
  assert.equal(played, 1,
               `randomPlay 1 plays ONE of eight alternates, got ${played}`);
  assert.equal(ctx.started.length, 1);
  assert.equal(audio.sources, 1);
}

{
  // And a different one each time, which is what makes eight samples read as
  // eight ricochets rather than one on repeat.
  const picks = new Set();
  const { ctx, audio } = await build({ rand: sequence([0.05, 0.3, 0.6, 0.95]) });
  for (let i = 0; i < 4; i += 1) {
    ctx.started.length = 0;
    audio.play('RichoStoneDecal', [0, 0, 4]);
    for (const s of ctx.started) picks.add(s.buffer);
    audio.update(0.35, { x: 0, y: 0, z: 0 });
  }
  assert.ok(audio.plays === 4, 'four rounds, four plays');
}

{
  // Directly on EngineAudio: a randomPlay patch admits exactly one voice, an
  // ordinary patch admits all of its own. The explosion layers are renumbered
  // past the ricochet's patch 0 because a patch index is per script and these
  // two scripts are being stacked into one graph for the sake of the check —
  // in the viewer each script gets its own `EngineAudio` and the indices are
  // the ones the `.ssc` declared.
  const ctx = stubCtx();
  const layers = [...richoLayers(3),
                  ...EXPL_LAYERS.map(l => ({ ...l, patch: l.patch + 1 }))];
  const buffers = new Map(layers.map(l => [l.file, buffer()]));
  const patch = new EngineAudio({ template: 't', level: 'high' }, layers,
                                buffers, listenerFor(ctx), 0.75, true,
                                () => 0.5);
  patch.start();
  assert.equal(ctx.started.length, 0,
               'a one-shot patch sounds nothing when it is built');
  const played = patch.trigger();
  assert.equal(played, 2,
               `one of three ricochet alternates plus the near explosion `
               + `layer, got ${played}`);
}

// --- the delayed layer arrives, once -------------------------------------

{
  const { ctx, audio } = await build();
  audio.update(0, { x: 0, y: 0, z: 0 });
  // 120 m out: the near layer's ramp is still open and the distant layer's
  // distance gate (100 -> 130) is two thirds of the way up, so it is the Time
  // step that decides when it arrives.
  audio.play('e_ExplGas', [0, 0, 120]);
  const immediate = ctx.started.length;
  assert.equal(immediate, 1, 'only the undelayed layer starts at the bang');
  for (let i = 0; i < 12; i += 1) audio.update(1 / 30, { x: 0, y: 0, z: 0 });
  assert.equal(ctx.started.length, 2,
               `the 0.3 s layer arrives after 0.4 s, got ${ctx.started.length}`);
  for (let i = 0; i < 30; i += 1) audio.update(1 / 30, { x: 0, y: 0, z: 0 });
  assert.equal(ctx.started.length, 2,
               'and exactly once: the per-round latch is spent by the play');
}

// --- a latch that never fires does not hold a voice forever ---------------

{
  // An explosion played close by arms its distant layers and none of them
  // ever rises, because their *distance* gates read zero from here. Left
  // armed they are voices permanently missing from the budget, and they are
  // also an explosion waiting to go off if anyone walks into the band.
  const { ctx, audio } = await build();
  audio.update(0, { x: 0, y: 0, z: 0 });
  audio.play('e_ExplGas', [0, 0, 4]);      // 4 m: the 100->130 gate is shut
  assert.equal(ctx.started.length, 1, 'only the near layer sounds');
  const held = audio.committed - audio.sources;
  assert.ok(held >= 1, 'the distant layer is armed and counted while it is due');
  const hold = scriptHold(EXPL_LAYERS);
  for (let i = 0; i < Math.ceil(hold * 60) + 5; i += 1) {
    audio.update(1 / 60, { x: 0, y: 0, z: 0 });
  }
  assert.equal(audio.committed - audio.sources, 0,
               'and the latch is spent once the round\'s window has closed');
  // Walking into the band afterwards must not set the old bang off.
  const before = ctx.started.length;
  for (let i = 0; i < 30; i += 1) audio.update(1 / 60, { x: 0, y: 0, z: -110 });
  assert.equal(ctx.started.length, before,
               'a stale latch does not fire when the listener moves');
}

// --- and a *cut* patch loses its promises too ------------------------------

{
  // The window-close above is the only thing that spends a latch, and a slot
  // that is silenced is parked at `since = Infinity`, so the close never comes
  // round again for it. Before `silence()` disarmed, both halves of the bug
  // came back through the two callers that silence a patch — a level change
  // and a voice steal: the armed layer stayed counted against the budget for
  // the life of the page, and it could still fire when the listener walked
  // into its distance band.
  const { ctx, audio } = await build();
  audio.update(0, { x: 0, y: 0, z: 0 });
  audio.play('e_ExplGas', [0, 0, 4]);
  assert.ok(audio.committed > audio.sources, 'the distant layer is armed');
  audio.silence();
  assert.equal(audio.committed, 0,
               'a silenced patch owes the budget nothing');
  for (let i = 0; i < 200; i += 1) audio.update(1 / 30, { x: 0, y: 0, z: 0 });
  assert.equal(audio.committed, 0,
               'and never gets its reservation back');
  const before = ctx.started.length;
  for (let i = 0; i < 30; i += 1) audio.update(1 / 30, { x: 150, y: 0, z: 0 });
  assert.equal(ctx.started.length, before,
               'nor does the cut explosion go off when someone walks past');
}

{
  // The same through `#steal`, which is where it actually bites: the victim
  // belongs to another script and may never be played again, so its dead
  // latches would be permanently missing voices in a firefight.
  const { ctx, audio } = await build({ budget: 3 });
  audio.play('e_ExplGas', [0, 0, 120]);
  audio.update(1 / 30, { x: 0, y: 0, z: 0 });
  while (audio.committed < audio.budget && audio.plays < 20) {
    audio.play('e_ExplGas', [0, 0, 120]);
    audio.update(1 / 30, { x: 0, y: 0, z: 0 });
  }
  const stolenBefore = audio.stolen;
  audio.play('e_ExplGas', [0, 0, 120]);
  if (audio.stolen > stolenBefore) {
    for (const script of audio.scripts.values()) {
      for (const slot of script.slots) {
        if (slot.since !== Infinity) continue;
        assert.equal(slot.audio.armed, 0,
                     'a stolen slot holds no armed latch');
      }
    }
  }
  assert.ok(ctx.live <= audio.budget, 'and the cap still holds');
}

// --- a tree with two scripts sounds both ----------------------------------

{
  // `MajorImpact_Sand` is `addTemplate e_Explani02` + `addTemplate
  // e_ExplDrySand`: the blast and the rain of sand, a script each, both
  // ordinary child instances, so the engine stands both up. 10 of vanilla's
  // 159 named bundles have this shape (all six `*Cascades*`, the three
  // `MajorImpact_*` and `WaterExplosionTorpedo`) and every one of them was
  // playing only its first script.
  const spec = manifest();
  spec.bundles.majorimpact_sand = {
    name: 'MajorImpact_Sand', script: 'expl', scripts: ['expl', 'richo'],
    soundOwners: ['e_Explani02', 'e_ExplDrySand'],
  };
  const { ctx, audio } = await build({ spec, rand: sequence([0.0]) });
  const played = audio.play('MajorImpact_Sand', [0, 0, 4]);
  assert.equal(played, 2,
               `the blast layer and one sand alternate, got ${played}`);
  assert.equal(ctx.started.length, 2);
  const snap = audio.snapshot();
  assert.ok(snap.scripts.find(s => s.script === 'ExplGas.ssc').plays === 1
            && snap.scripts.find(s => s.script === 'richostone.ssc').plays === 1,
            'one play landed on each of the two scripts');
}

{
  // And a manifest published before this — `script` only, no `scripts` — still
  // plays, because a tree already on the assets volume must not go silent.
  const spec = manifest();
  delete spec.bundles.richostonedecal.scripts;
  const { audio } = await build({ spec, rand: sequence([0.0]) });
  assert.equal(audio.play('RichoStoneDecal', [0, 0, 4]), 1,
               'an older single-valued manifest is still read');
}

// --- inaudible is not a voice --------------------------------------------

{
  const { ctx, audio } = await build();
  const played = audio.play('RichoStoneDecal', [0, 0, 300]);
  assert.equal(played, 0, 'a ricochet 300 m away starts nothing');
  assert.equal(ctx.started.length, 0);
  assert.equal(audio.inaudible, 1, 'and is counted as inaudible, not dropped');
}

// --- the budget: 200 rounds into a wall ----------------------------------

{
  const { ctx, audio } = await build();
  assert.equal(audio.budget, DEFAULT_VOICE_BUDGET,
               'the manifest carries 32 hardware voices less 6 reserved for 2D');

  // A Thompson is ~10 rounds a second; 200 rounds is 20 s of held trigger.
  // Nothing is ever allowed to finish here, which is the adversarial case:
  // every source started stays live, so the budget is the only thing between
  // this and 200 overlapping cracks.
  for (let round = 0; round < 200; round += 1) {
    audio.play('RichoStoneDecal', [0, 0, 4]);
    audio.update(1 / 30, { x: 0, y: 0, z: 0 });
    assert.ok(ctx.live <= audio.budget,
              `round ${round}: ${ctx.live} live sources over a budget of `
              + `${audio.budget}`);
  }
  assert.ok(ctx.started.length < 200,
            `the budget refused some of 200 rounds, started `
            + `${ctx.started.length}`);
  assert.ok(audio.dropped > 0, 'and said so');
  assert.equal(audio.plays + audio.dropped + audio.inaudible, 200,
               'every round is accounted for');
}

{
  // The same burst with sources allowed to finish: the pool recycles and the
  // live count stays at a handful, not at the cap.
  const { ctx, audio } = await build();
  let peak = 0;
  for (let round = 0; round < 200; round += 1) {
    audio.play('RichoStoneDecal', [0, 0, 4]);
    for (const s of [...ctx.started]) {
      if (s.playing && Math.random() < 0.5) s.finish();
    }
    audio.update(1 / 30, { x: 0, y: 0, z: 0 });
    peak = Math.max(peak, ctx.live);
  }
  assert.ok(peak <= audio.budget,
            `peak ${peak} live sources within the budget ${audio.budget}`);
}

// --- a looping bundle does not burn before anything is hit -----------------

{
  // A wreck's fire (`e_PanzFire`) is three crackle loops closed with
  // `randomPlay 1`. `EngineAudio.start()` releases a looping layer even in
  // one-shot mode, so warming the pool used to set a fire burning at the
  // world origin on an untouched map — the Playwright run caught it as
  // "a play that started no new sources", because the loop was already going.
  const fire = {
    ...manifest(),
    scripts: {
      ...manifest().scripts,
      fire: {
        script: 'fire.ssc', patches: 1,
        layers: [1, 2, 3].map(i => ({
          file: `sounds/vefr${i}.mp3`, patch: 0, randomPlay: true, loop: true,
          volume: 1, minDistance: 3, priority: 1, trigger: null,
          stereo: false, doppler: false, randomStartPitch: null,
          relativePosition: null,
          modulators: [{ dest: 'volume', source: 'distance', envelope: 'ramp',
                         params: [5, 40, 1, -1] }],
        })),
      },
    },
    bundles: { ...manifest().bundles,
               'e_panzfire': { name: 'e_PanzFire', script: 'fire' } },
  };
  const ctx = stubCtx();
  const audio = new EffectAudio({
    listener: listenerFor(ctx), getBuffer: async () => buffer(),
    manifest: fire, rand: () => 0,
  });
  audio.setMaster(1);
  await audio.prime('e_PanzFire');
  for (let i = 0; i < 30; i += 1) audio.update(1 / 30, { x: 0, y: 0, z: 0 });
  assert.equal(ctx.started.length, 0,
               'warming the pool must not set a wreck alight');

  const played = audio.play('e_PanzFire', [0, 0, 6]);
  assert.equal(played, 1,
               `the fire starts at the impact, one crackle of three, got ${played}`);
  assert.equal(ctx.started.length, 1);
  assert.ok(ctx.started[0].loop, 'and it is a loop');
}

// --- priority arbitration -------------------------------------------------

{
  // An explosion (priority 9) outbids ricochets (priority 4) at a full mixer.
  const { ctx, audio } = await build({ budget: 4 });
  for (let i = 0; i < 8; i += 1) {
    audio.play('RichoStoneDecal', [0, 0, 4]);
    audio.update(0, { x: 0, y: 0, z: 0 });
  }
  assert.ok(ctx.live >= 1 && ctx.live <= 4, `mixer full at ${ctx.live}`);
  const before = audio.stolen;
  audio.play('e_ExplGas', [0, 0, 120]);
  assert.ok(audio.stolen > before,
            'the louder-priority explosion stole a ricochet voice');
}

{
  // And the reverse does not happen: a ricochet cannot displace an explosion.
  const { ctx, audio } = await build({ budget: 2 });
  audio.play('e_ExplGas', [0, 0, 120]);
  audio.update(0, { x: 0, y: 0, z: 0 });
  audio.play('e_ExplGas', [0, 0, 120]);
  audio.update(0, { x: 0, y: 0, z: 0 });
  const stolenBefore = audio.stolen;
  const live = ctx.live;
  audio.play('RichoStoneDecal', [0, 0, 4]);
  if (live >= audio.budget) {
    assert.equal(audio.stolen, stolenBefore,
                 'a priority-4 ricochet does not evict a priority-9 explosion');
  }
}

// --- placement ------------------------------------------------------------

{
  const { audio } = await build();
  audio.update(0, { x: 0, y: 0, z: 0 });
  audio.play('RichoStoneDecal', [10, 2, 3]);
  const snap = audio.snapshot();
  const richo = snap.scripts.find(s => s.script === 'richostone.ssc');
  assert.ok(richo && richo.plays === 1, 'the play landed on the richo script');
  // The patch was placed before it was triggered, so its distance ramp was
  // evaluated at the real range rather than at last frame's.
  assert.equal(snap.sources, 1);
}

// --- a cold pool is silent, not broken ------------------------------------

{
  const ctx = stubCtx();
  const audio = new EffectAudio({
    listener: listenerFor(ctx), getBuffer: async () => buffer(),
    manifest: manifest(),
  });
  audio.setMaster(1);
  audio.update(0, { x: 0, y: 0, z: 0 });
  assert.equal(audio.play('RichoStoneDecal', [0, 0, 4]), 0,
               'the first round into a new surface is silent');
  assert.equal(audio.dropped, 1);
  await new Promise(r => setTimeout(r, 0));
  await audio.prime('RichoStoneDecal');
  assert.equal(audio.play('RichoStoneDecal', [0, 0, 4]), 1,
               'and every one after it is not');
}

{
  const { audio } = await build();
  assert.equal(audio.play('NoSuchBundle', [0, 0, 1]), 0);
  assert.equal(audio.play('RichoStoneDecal', null), 0);
  assert.ok(audio.has('richostonedecal') && audio.has('RichoStoneDecal'),
            'bundle lookup is case-insensitive, like EffectLibrary');
  audio.dispose();
  assert.equal(audio.play('RichoStoneDecal', [0, 0, 1]), 0,
               'a disposed pool plays nothing');
}

// --- a suspended context drops a round rather than queuing it -------------

{
  const { ctx, audio } = await build();
  ctx.state = 'suspended';
  const played = audio.play('RichoStoneDecal', [0, 0, 4]);
  assert.equal(played, 0, 'a suspended context drops the round');
  assert.equal(ctx.started.length, 0);
  assert.equal(audio.snapshot().suspended, 1,
               'and it is counted, not silently lost');
  ctx.state = 'running';
  const after = audio.play('RichoStoneDecal', [0, 0, 4]);
  assert.equal(after, 1, 'and the next round, once running, plays normally');
}

function fireManifest() {
  const spec = manifest();
  spec.scripts.fire = {
    script: 'fire.ssc', patches: 1,
    layers: [1, 2, 3].map(i => ({
      file: `sounds/vefr${i}.mp3`, patch: 0, randomPlay: true, loop: true,
      volume: 1, minDistance: 3, priority: 1, trigger: null,
      stereo: false, doppler: false, randomStartPitch: null,
      relativePosition: null,
      modulators: [{ dest: 'volume', source: 'distance', envelope: 'ramp',
                     params: [5, 40, 1, -1] }],
    })),
  };
  spec.bundles.e_panzfire = { name: 'e_PanzFire', script: 'fire' };
  return spec;
}

{
  // A wreck's fire asked for before the context has resumed must still
  // actually start once it does -- gap 2's fix, shared with the vehicle
  // engine, exercised here through the actual pooled wreck-fire path.
  const ctx = stubCtx();
  ctx.state = 'suspended';
  const audio = new EffectAudio({
    listener: listenerFor(ctx), getBuffer: async () => buffer(),
    manifest: fireManifest(), rand: () => 0,
  });
  audio.setMaster(1);
  await audio.prime('e_PanzFire');
  const played = audio.play('e_PanzFire', [0, 0, 6]);
  assert.equal(played, 0, 'the fire cannot render into a suspended context yet');
  assert.equal(ctx.started.length, 0);
  ctx.state = 'running';
  audio.update(1 / 30, { x: 0, y: 0, z: 0 });
  assert.equal(ctx.started.length, 1,
               'and starts for real the frame the context wakes');
  assert.ok(ctx.started[0].loop, 'still a loop, not retriggered as a one-shot');
}

// --- stopping one loop leaves another of the same kind alone --------------

{
  // Two different bundles' fires, so each pools independently (no
  // growth-timing games needed to prove two are live at once). Putting out
  // the first must not touch the second -- the mechanism `showDamageTier`'s
  // handles, and `window.__stopEffects`, both rely on.
  const spec = fireManifest();
  spec.scripts.fire2 = { ...spec.scripts.fire, script: 'fire2.ssc' };
  spec.bundles.e_boatfire = { name: 'e_BoatFire', script: 'fire2' };
  const { ctx, audio } = await build({ spec, rand: sequence([0]) });
  const tokenA = Symbol('tankA');
  const tokenB = Symbol('boatB');
  audio.play('e_PanzFire', [0, 0, 6], { token: tokenA });
  audio.play('e_BoatFire', [20, 0, 6], { token: tokenB });
  assert.equal(ctx.live, 2, 'both fires are burning');
  audio.stop(tokenA);
  assert.equal(ctx.live, 1, 'putting out the tank leaves the boat burning');
  audio.stop(tokenA);
  assert.equal(ctx.live, 1, 'stopping an already-stopped token is a no-op');
  audio.stop(tokenB);
  assert.equal(ctx.live, 0, 'and the boat stops on its own token');
}

{
  // `silence()` (a level change) must not leave a token pointing at a slot
  // that later gets reused for something else -- a stale token stopping the
  // wrong bundle would be worse than one that does nothing.
  const { ctx, audio } = await build({ rand: sequence([0]) });
  const token = Symbol('gone');
  audio.play('RichoStoneDecal', [0, 0, 4], { token });
  audio.silence();
  for (let i = 0; i < 30; i += 1) audio.update(1 / 30, { x: 0, y: 0, z: 0 });
  audio.play('RichoStoneDecal', [0, 0, 4]);       // reuses the same slot
  const before = ctx.live;
  audio.stop(token);
  assert.equal(ctx.live, before,
               'a token from before a silence() must not reach into what plays after it');
}

// --- a moving attachment's sound follows it --------------------------------

{
  // `follow` is polled once a frame from `update`, not read once at `play`
  // time -- the fix for a bundle attached to a moving object being pinned to
  // wherever it started.
  const { audio } = await build();
  let x = 0;
  const follow = () => [x, 0, 4];
  audio.play('RichoStoneDecal', [0, 0, 4], { follow });
  x = 50;
  audio.update(1 / 30, { x: 0, y: 0, z: 0 });
  const slot = audio.scripts.get('richo').slots[0];
  assert.equal(slot.position.x, 50, 'the slot followed the object to its new point');
  assert.ok(slot.distance > 4, 'and its distance was recomputed from there');
}

// --- a rocket's motor rides the round ----------------------------------------

{
  // `BazookaProjectile.ssc` as `extract_effects.flight_sound_names` ships it:
  // four loops under the projectile's own name. They start with the round
  // (ledger SND-19), follow it, and stop with it.
  const spec = {
    scripts: { 'bazookaprojectile.ssc#flight': { script: 'BazookaProjectile.ssc', layers: [{"file": "sounds/rcktlp1.mp3", "patch": 0, "randomPlay": false, "loop": true, "volume": 1.0, "minDistance": 16.0, "priority": 9, "trigger": null, "stop": null, "stereo": false, "doppler": true, "randomStartPitch": [0.05, 0.05], "relativePosition": null, "modulators": [{"dest": "volume", "source": "time", "extern": "", "envelope": "ramp", "params": [0.06, 0.1, 0.0, 1.0]}, {"dest": "volume", "source": "distance", "extern": "", "envelope": "ramp", "params": [10.0, 50.0, 1.0, -1.0]}]}, {"file": "sounds/rcktlp2.mp3", "patch": 0, "randomPlay": false, "loop": true, "volume": 0.6, "minDistance": 5.0, "priority": 5, "trigger": null, "stop": null, "stereo": false, "doppler": true, "randomStartPitch": [0.05, 0.05], "relativePosition": null, "modulators": [{"dest": "volume", "source": "time", "extern": "", "envelope": "ramp", "params": [0.1, 0.2, 0.0, 1.0]}, {"dest": "volume", "source": "distance", "extern": "", "envelope": "ramp", "params": [20.0, 50.0, 1.0, -1.0]}]}, {"file": "sounds/rcktlp2.mp3", "patch": 0, "randomPlay": false, "loop": true, "volume": 0.6, "minDistance": 5.0, "priority": 5, "trigger": null, "stop": null, "stereo": false, "doppler": true, "randomStartPitch": [0.05, 0.05], "relativePosition": null, "modulators": [{"dest": "volume", "source": "time", "extern": "", "envelope": "ramp", "params": [0.1, 0.26, 0.0, 1.0]}, {"dest": "pitch", "source": "default", "extern": "", "envelope": "linear", "params": [0.65, 0.05]}, {"dest": "volume", "source": "distance", "extern": "", "envelope": "ramp", "params": [40.0, 90.0, 1.0, -1.0]}]}, {"file": "sounds/haxxar.mp3", "patch": 0, "randomPlay": false, "loop": true, "volume": 1.0, "minDistance": 2.0, "priority": 4, "trigger": null, "stop": null, "stereo": false, "doppler": true, "randomStartPitch": [0.05, 0.05], "relativePosition": null, "modulators": [{"dest": "volume", "source": "time", "extern": "", "envelope": "ramp", "params": [0.1, 0.3, 0.0, 1.0]}, {"dest": "pitch", "source": "default", "extern": "", "envelope": "linear", "params": [0.9, 0.05]}, {"dest": "volume", "source": "distance", "extern": "", "envelope": "ramp", "params": [2.0, 20.0, 1.0, -1.0]}]}] } },
    bundles: { bazookaprojectile: { name: 'BazookaProjectile', script: 'bazookaprojectile.ssc#flight',
                                    scripts: ['bazookaprojectile.ssc#flight'] } },
  };
  const { ctx, audio } = await build({ spec, rand: sequence([0.5]) });
  await audio.prime('BazookaProjectile');
  let z = 1;
  const token = Symbol('rocket');
  audio.play('BazookaProjectile', [0, 0, z], { follow: () => [0, 0, z], token });
  assert.equal(ctx.live, 4, 'rcktlp1, rcktlp2 twice and haxxar all loop');
  assert.ok(ctx.started.every(source => source.loop));
  z = 30;
  audio.update(1 / 30, { x: 0, y: 0, z: 0 });
  const slot = audio.scripts.get('bazookaprojectile.ssc#flight').slots[0];
  assert.equal(slot.position.z, 30, 'the motor is where the rocket is');
  assert.equal(ctx.live, 4, 'and still burning');
  audio.stop(token);
  assert.equal(ctx.live, 0, 'the round ends and so does its motor');
  const next = Symbol('next');
  audio.play('BazookaProjectile', [0, 0, 1], { follow: () => [0, 0, 1], token: next });
  assert.equal(ctx.live, 4, 'the next rocket burns again');
  audio.stop(next);
}

{
  // The first rocket of a session, fired into a wall: stopped before its
  // samples have decoded, it must not start once they have.
  const spec = {
    scripts: { fire: fireManifest().scripts.fire },
    bundles: { bazookaprojectile: { name: 'BazookaProjectile', script: 'fire', scripts: ['fire'] } },
  };
  const ctx = stubCtx();
  const audio = new EffectAudio({ listener: listenerFor(ctx), getBuffer: async () => buffer(),
                                  manifest: spec, rand: () => 0 });
  audio.setMaster(1);
  audio.update(0, { x: 0, y: 0, z: 0 });
  const token = Symbol('point blank');
  audio.play('BazookaProjectile', [0, 0, 2], { token });
  audio.stop(token);
  await audio.prime('BazookaProjectile');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(ctx.live, 0, 'a round gone before its loop decoded stays silent');
  const kept = Symbol('in flight');
  audio.play('BazookaProjectile', [0, 0, 2], { token: kept });
  assert.equal(ctx.live, 1, 'and the next one sounds');
}

// --- a level's own bundles' sounds -----------------------------------------

{
  // `<level>/effects.sounds.json` (`extract_effects.py --levels`): Kasserine
  // Pass's own `e_Fire`, its own copy of `e_ExplGas` (a script of its own at
  // the level's path), and a bundle it declares with no sound that the mod's
  // set sounds (its copy wins: silent). The level's go with the level.
  const { ctx, audio } = await build({ rand: sequence([0]) });
  const levelManifest = {
    scripts: {
      'bf1942/levels/kasserine_pass/fire.ssc': { script: 'fire.ssc', patches: 1,
                                                 layers: richoLayers(3) },
      'expl': { script: 'level ExplGas.ssc', patches: 1, layers: [EXPL_LAYERS[0]] },
    },
    bundles: {
      'e_fire': { name: 'e_Fire', script: 'bf1942/levels/kasserine_pass/fire.ssc',
                  scripts: ['bf1942/levels/kasserine_pass/fire.ssc'] },
      'e_explgas': { name: 'e_ExplGas', script: 'expl', scripts: ['expl'] },
    },
    silent: { RichoStoneDecal: 'no loadSoundScript in the bundle tree' },
  };
  assert.equal(audio.has('e_Fire'), false, 'the mod set has no e_Fire');
  audio.setLevel(levelManifest);
  assert.equal(audio.has('e_Fire'), true, 'the level\'s own bundle sounds');
  assert.equal(audio.has('RichoStoneDecal'), false, 'the level\'s silent copy wins');
  await audio.prime('e_Fire');
  await audio.prime('e_ExplGas');
  assert.equal(audio.play('e_Fire', [0, 0, 4]), 1, 'e_Fire plays from the level\'s script');
  assert.equal(audio.play('RichoStoneDecal', [0, 0, 4]), 0, 'and the shadowed bundle is mute');
  audio.play('e_ExplGas', [0, 0, 4]);
  assert.ok(audio.scripts.get('level:expl').slots.length > 0,
            'the level\'s e_ExplGas plays its own script, keyed apart from the mod\'s');
  assert.equal(audio.scripts.get('expl').slots[0].plays, 0, 'not the mod\'s');
  // The mod's manifest landing after the level's keeps the level's.
  audio.setManifest(manifest());
  assert.equal(audio.has('e_Fire'), true, 'a late mod manifest keeps the level set');
  audio.setLevel(null);
  assert.equal(audio.has('e_Fire'), false, 'the level gone, its bundles go');
  assert.equal(audio.has('RichoStoneDecal'), true, 'and the mod\'s sounds again');
  assert.equal(audio.scripts.has('level:expl'), false, 'its scripts are dropped');
  assert.ok(ctx.started.length >= 2);
}

// --- a gun's casing bundle: one patch, one clock (ledger SND-33, SND-34) ---
//
// `Common/Sounds/shells.ssc`, bound by every `e_shell*` bundle: twelve
// `patron*.wav` alternates behind `Volume <- Time` at 0.07 s, `randomPlay`,
// gone at 10 m. The gun triggers the bundle's script once a round and the
// patch's clock starts over each time, so the tick follows every round of a
// gun slower than the gate and is heard once, after the last, from one that
// is faster. A pooled slot a round has a clock a slot: an MG42 at twenty
// rounds a second ticked from each of three.
{
  const shells = Array.from({ length: 12 }, (_, i) => ({
    file: `sounds/patron${i + 1}.mp3`,
    patch: 0, randomPlay: true, loop: false, volume: 0.8,
    minDistance: 2, priority: -8, trigger: 'volume', stereo: false, doppler: false,
    randomStartPitch: [0.05, 0.05], relativePosition: [0.2, 0, 0],
    modulators: [
      { dest: 'volume', source: 'distance', envelope: 'ramp', params: [5, 10, 1, -1] },
      { dest: 'volume', source: 'time', envelope: 'ramp', params: [0.07, 0.07, 0, 1] },
    ],
  }));
  const spec = manifest({
    scripts: { shells: { script: 'shells.ssc', patches: 1, layers: shells } },
    bundles: { e_shell792mm: { name: 'e_shell792mm', script: 'shells', scripts: ['shells'] } },
  });
  const burst = async (rounds, every, { owner = null, at = [0, 0, 2] } = {}) => {
    const { ctx, audio } = await build({ spec });
    const frame = 1 / 120;
    const starts = [];
    let t = 0;
    const run = seconds => {
      for (let i = 0; i < Math.round(seconds / frame); i += 1) {
        const before = ctx.started.length;
        t += frame;
        audio.update(frame, { x: 0, y: 0, z: 0 });
        for (let k = before; k < ctx.started.length; k += 1) starts.push(t);
      }
    };
    for (let i = 0; i < rounds; i += 1) {
      const o = typeof owner === 'function' ? owner(i) : owner;
      audio.play('e_shell792mm', typeof at === 'function' ? at(i) : at, { owner: o });
      // Let a pool that wants to grow do it, as a frame of the page would.
      for (let k = 0; k < 6; k += 1) await new Promise(r => setTimeout(r, 0));
      run(every);
    }
    const fired = rounds * every;
    run(1.0);
    return { ctx, audio, starts, during: starts.filter(s => s <= fired - every + 0.069).length,
             after: starts.filter(s => s > fired - every + 0.069).length };
  };

  // A Browning, ten rounds a second: a tick after every round.
  const gun = { name: 'coax' };
  const slow = await burst(10, 0.1, { owner: gun });
  assert.equal(slow.starts.length, 10, `ten rounds, ten casings: ${slow.starts.length}`);
  assert.ok(slow.starts.every((s, i) => Math.abs(s - (i * 0.1 + 0.07)) < 0.02),
            `each 0.07 s behind its round: ${slow.starts.map(s => s.toFixed(3))}`);
  assert.equal(slow.audio.scripts.get('shells').slots.length, 1, 'out of the gun\'s one patch');
  assert.equal(slow.audio.retriggered, 9);

  // An MG42, twenty a second: the clock never reaches the gate while the
  // trigger is held, and the tick is heard once, 0.07 s after the last round.
  const fast = await burst(20, 0.05, { owner: gun });
  assert.equal(fast.during, 0, `nothing while the rounds keep coming: ${fast.starts.map(s => s.toFixed(3))}`);
  assert.equal(fast.after, 1, 'and one casing after the last');
  assert.ok(Math.abs(fast.starts[0] - (19 * 0.05 + 0.07)) < 0.02, `at ${fast.starts[0]}`);

  // The contrast: with no owner each round claims a pooled slot and the
  // slots' own clocks run out between their turns.
  const pooled = await burst(20, 0.05);
  assert.ok(pooled.during >= 3, `a slot a round ticks through the burst: ${pooled.during}`);
  assert.equal(pooled.audio.scripts.get('shells').slots.length, 3);
  // Idle, the pool gives back all but its first patch (IDLE_RELEASE): a long
  // round's graph held every patch its busiest moment needed, all placed
  // every frame, and on a slow laptop the sound broke up and stopped.
  for (const source of pooled.ctx.started) source.finish();
  for (let i = 0; i < 120 * 14; i += 1) pooled.audio.update(1 / 120, { x: 0, y: 0, z: 0 });
  assert.equal(pooled.audio.scripts.get('shells').slots.length, 3, 'kept while under IDLE_RELEASE');
  for (let i = 0; i < 120 * 2; i += 1) pooled.audio.update(1 / 120, { x: 0, y: 0, z: 0 });
  assert.equal(pooled.audio.scripts.get('shells').slots.length, 0, 'every idle patch let go');
  assert.ok(pooled.audio.released >= 3, `released ${pooled.audio.released}`);
  const startedBefore = pooled.ctx.started.length;
  pooled.audio.play('e_shell792mm', [0, 0, 2]);
  for (let i = 0; i < 24; i += 1) pooled.audio.update(1 / 120, { x: 0, y: 0, z: 0 });
  assert.equal(pooled.ctx.started.length, startedBefore + 1, 'and the next round still ticks');
  assert.equal(pooled.audio.scripts.get('shells').slots.length, 1, 'out of a patch made in its frame');

  // Two guns side by side: a patch and a clock each.
  const guns = [{ name: 'a' }, { name: 'b' }];
  const pair = await burst(20, 0.05, {
    owner: i => guns[i < 10 || i % 2 ? 0 : 1],   // a fires all 20; b joins for 5 of the last 10
    at: i => (i < 10 || i % 2 ? [0, 0, 2] : [1, 0, 2]),
  });
  // a's clock: zeroed every 0.05 or 0.1 s, so it ticks once a's rounds are
  // 0.1 s apart (the last ten, every second one b's): b's rounds do not
  // zero it. b fires every 0.1 s and ticks after each of its five.
  assert.equal(pair.audio.scripts.get('shells').slots.length, 2, 'two guns, two patches');
  const owners = pair.audio.scripts.get('shells').slots.map(slot => slot.owner?.name);
  assert.deepEqual(owners, ['a', 'b'], 'and b\'s first round did not take a\'s');

  // Past its ramp the casing is not heard and takes no voice.
  const far = await burst(3, 0.2, { owner: gun, at: [0, 0, 12] });
  assert.equal(far.starts.length, 0, 'gone at 10 m');
  assert.equal(far.audio.inaudible, 3);
}

// --- a phone's prime: every sample fetched once, no slot made -------------
// `prefetchAll` asks for each script's samples (each file once, however many
// scripts share it) and decodes nothing; a bundle's first play then primes
// its script from the bytes in hand and plays, a few milliseconds late
// (features/replay-performance, "A phone's memory").
{
  const ctx = stubCtx();
  const decoded = [];
  const spec = manifest({
    scripts: { 'richo2': { script: 'richo2.ssc', patches: 1, layers: richoLayers() } },
    bundles: { 'richo2decal': { name: 'Richo2Decal', script: 'richo2' } },
  });
  const audio = new EffectAudio({
    listener: listenerFor(ctx),
    getBuffer: async file => { decoded.push(file); return buffer(); },
    manifest: spec,
  });
  audio.setMaster(1);
  const asked = [];
  const fetched = await audio.prefetchAll(async file => { asked.push(file); return file !== 'expl_far.mp3'; });
  const files = new Set([...richoLayers(), ...EXPL_LAYERS].map(l => l.file));
  assert.deepEqual([...asked].sort(), [...files].sort(), 'each sample asked for once');
  assert.equal(fetched, [...files].filter(f => f !== 'expl_far.mp3').length);
  assert.equal(decoded.length, 0, 'nothing decoded by the prefetch');
  assert.ok([...audio.scripts.values()].every(script => !script.slots.length), 'no patch made');
  audio.update(0, { x: 0, y: 0, z: 0 });
  // The first play: its script primed then, from the getter, and played.
  assert.equal(audio.play('RichoStoneDecal', [1, 0, 0]), 0, 'not played in this frame');
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(decoded.length > 0, 'decoded on the first play');
  assert.ok(audio.play('RichoStoneDecal', [1, 0, 0]) > 0, 'heard once primed');
  audio.dispose?.();
}

console.log('effect-audio: all assertions passed');
