// What a third-person soldier the page did not simulate should be playing:
// which baked clip family, from his stance and his measured ground speed.
//
// This is the 3P half of `stance-clips.js`. A remote player in a room arrives
// as a position stream plus two stance bits (`netcode.js` snapshot flags 4 and
// 8), and the renderer has to turn that into a clip. Three things were wrong
// with the way `netcode-render.js` did it, and all three were name-level, so
// nothing ever threw:
//
//  1. The gait halves are baked as `run.lower` / `run.upper` and bound as
//     `runLower` / `runUpper`, but selection asked for `actions.run` and
//     `actions.walk` — names that have never existed. Both lookups came back
//     undefined, the fallback took them to `stand`, and **a remote soldier
//     never played a walk or a run at all**: he slid across the ground in the
//     standing pose with the gait bundle loaded and unused.
//  2. The prone pose clip is baked as **`lie`** (the engine's own word:
//     `Lb_Lie`, `c_BfSoldierLying`), and selection asked for `prone`. So a
//     prone remote stood up.
//  3. `crouchwalk` and `crawl` are in the published bundles — `lower.gait.glb`
//     carries `run.lower`, `walk.lower`, `crouchwalk.lower`, `crawl.lower` and
//     every grip bundle the matching `.upper` — and nothing referenced them.
//
// The speed bands are the engine's own tables, not new numbers:
// `BFSoldierTemplate::directionalSpeed` (`physics.js` `DIRECTIONAL_SPEED`,
// `0x009581b4`) gives 6 m/s standing forward, 2 crouched, 1 prone, and
// `walkSpeedFactor` 1/3 puts a standing walk at 2. A band boundary sits at the
// midpoint of the two speeds it separates, which is `gait-select.js`'s own rule
// for a recording and is used here for the same reason: BF1942 infantry have no
// acceleration ramp worth speaking of at this timescale, so a clean sample sits
// on one of the table's speeds.
//
// Free of `three` and of the DOM, so `tests/remote_gait_harness.mjs` runs the
// real thing under node.

/** `DIRECTIONAL_SPEED[pose * 2]`, forward: stand 6, crouch 2, prone 1. */
export const TOP_SPEED = Object.freeze({ stand: 6, crouch: 2, prone: 1 });

/** `walkSpeedFactor`: the standing walk is a third of the standing run. */
export const WALK_FACTOR = 1 / 3;

/**
 * Standing: walk from 1 m/s (half of the 2 m/s walk), run from 4 m/s (the
 * midpoint of 2 and 6).
 *
 * Crouched and prone have one movement family each, so their only boundary
 * separates standing still from the **slowest** speed that family covers --
 * and that is the walk speed, not the run speed. The engine applies
 * `walkSpeedFactor` standing only (`rampedDirectionalSpeed`, `0x0827484c`),
 * so a crouched or crawling man holding `c_PIWalk` moves at his stance's full
 * 2 or 1 m/s; each boundary is half the stance's speed times the walk factor
 * all the same, which sits under every speed the stance can move at. A stationary replica's
 * smoothed estimate reads exactly 0, so there is no jitter to leave room for.
 */
export const BANDS = Object.freeze({
  walk: (TOP_SPEED.stand * WALK_FACTOR) / 2,                  // 1.0
  run: (TOP_SPEED.stand * WALK_FACTOR + TOP_SPEED.stand) / 2, // 4.0
  crouch: (TOP_SPEED.crouch * WALK_FACTOR) / 2,               // 0.333
  prone: (TOP_SPEED.prone * WALK_FACTOR) / 2,                 // 0.167
});

/**
 * The clip family for a stance and a ground speed.
 *
 * Returns one of `stand`, `walk`, `run`, `crouch`, `crouchwalk`, `prone`,
 * `crawl`. Prone wins over crouch when a snapshot somehow carries both, which
 * is `soldier.js`'s own order.
 */
export function remoteGait(speed, { crouch = false, prone = false } = {}) {
  const v = Number.isFinite(speed) ? Math.abs(speed) : 0;
  if (prone) return v > BANDS.prone ? 'crawl' : 'prone';
  if (crouch) return v > BANDS.crouch ? 'crouchwalk' : 'crouch';
  if (v > BANDS.run) return 'run';
  if (v > BANDS.walk) return 'walk';
  return 'stand';
}

/**
 * What each family is baked as: a static pose clip from the `.pose.glb`, or a
 * lower/upper pair from the gait bundles.
 *
 * The names are the files', read out of the published tree:
 * `USMarineSoldier__Colt.pose.glb` holds `stand`, `crouch`, `lie`;
 * `gaits/lower.gait.glb` holds `run.lower`, `walk.lower`, `crouchwalk.lower`,
 * `crawl.lower`, and each grip bundle the four `.upper`.
 */
export const FAMILY_CLIPS = Object.freeze({
  stand: Object.freeze({ pose: 'stand' }),
  crouch: Object.freeze({ pose: 'crouch' }),
  prone: Object.freeze({ pose: 'lie' }),
  walk: Object.freeze({ lower: 'walk.lower', upper: 'walk.upper' }),
  run: Object.freeze({ lower: 'run.lower', upper: 'run.upper' }),
  crouchwalk: Object.freeze({ lower: 'crouchwalk.lower', upper: 'crouchwalk.upper' }),
  crawl: Object.freeze({ lower: 'crawl.lower', upper: 'crawl.upper' }),
});

/**
 * What to play when the family a stance owes is not bound.
 *
 * Every chain falls back toward the stance before it falls back toward
 * standing: a crawling man for whom `crawl` did not resolve is better drawn
 * lying still than walking upright.
 */
export const FALLBACKS = Object.freeze({
  stand: Object.freeze(['stand']),
  walk: Object.freeze(['walk', 'stand']),
  run: Object.freeze(['run', 'walk', 'stand']),
  crouch: Object.freeze(['crouch', 'stand']),
  crouchwalk: Object.freeze(['crouchwalk', 'crouch', 'walk', 'stand']),
  prone: Object.freeze(['prone', 'stand']),
  crawl: Object.freeze(['crawl', 'prone', 'walk', 'stand']),
});

/**
 * The family to play, given what the rig actually bound.
 *
 * `bound` is `(family) => boolean`. Falls all the way back to `stand`, which
 * every pose pair carries; with no `bound` at all the family itself is
 * returned.
 */
export function resolveRemoteGait(want, bound) {
  const chain = FALLBACKS[want] || FALLBACKS.stand;
  if (typeof bound !== 'function') return chain[0];
  for (const name of chain) if (bound(name)) return name;
  return 'stand';
}

/**
 * The swim families, `swim.js` `SWIM_CLIPS`' keys, and what each falls back
 * to when it did not bind: the tread (`swimFloat`, the posture every swim
 * state returns to), and past that nothing -- the gait decides, so a tree
 * published before `swim.gait.glb` draws him as it always did.
 */
export const SWIM_FALLBACKS = Object.freeze({
  swimStart: Object.freeze(['swimStart', 'swimFloat']),
  swimFloat: Object.freeze(['swimFloat']),
  swimForward: Object.freeze(['swimForward', 'swimFloat']),
  swimBackward: Object.freeze(['swimBackward', 'swimFloat']),
  swimEnd: Object.freeze(['swimEnd', 'swimFloat']),
});

/** The swim family to draw for `swim`, or null when there is none to draw. */
export function resolveRemoteSwim(swim, bound) {
  const chain = swim ? SWIM_FALLBACKS[swim] : null;
  if (!chain) return null;
  if (typeof bound !== 'function') return chain[0];
  for (const name of chain) if (bound(name)) return name;
  return null;
}

/**
 * `remoteGait` then `resolveRemoteGait`, which is what a renderer wants.
 *
 * `swim` is the swim state the snapshot carried (`netcode.js` `SWIM_WIRE`),
 * and it outranks the gait for the engine's reason: `BFSoldier::updateSwimming`
 * sets the swim states on both machines by name (`0x082823f7`, `0x08282426`),
 * so a man in the water is not also walking, whatever his speed reads.
 */
export function remoteClipFamily(speed, state, bound, swim = null) {
  return resolveRemoteSwim(swim, bound)
    ?? resolveRemoteGait(remoteGait(speed, state), bound);
}

/**
 * The clip family a REPLAYED soldier should draw: the measured ground speed
 * plus the stance his recording carries.
 *
 * The replay used to read `gait-select.js` alone, which returns idle/walk/run
 * and says in its own header why: it was written when the recorder captured no
 * stance. A crouch-walk travels `2 x walkSpeedFactor` = 0.67 m/s and a crawl
 * `1 x walkSpeedFactor` = 0.33, both under the standing walk band of 1.0, so
 * every crouching and prone sample read as standing still while the body
 * translated -- the soldier slid. Measured on replay_20261018-233939 against
 * the engine's own recorded lower state: 73 of 73 crouching samples drew idle.
 *
 * It lives here, beside the bands, so the live netcode path and the replay
 * cannot drift apart. `body` is `replay-recording.js` `bodyAt`'s shape, or
 * null for a recording with no state table, which reads as it always did.
 * Returns `FAMILY_HALVES`'s own names, except that the standing-still family
 * is `idle` rather than `stand`, which is what the replay rig calls it.
 */
export function replayGait(speed, body) {
  const recorded = recordedGait(body?.lower);
  if (recorded) return recorded.family === 'stand' ? 'idle' : recorded.family;
  const gait = remoteGait(speed, {
    crouch: body?.stance === 'crouch',
    prone: body?.stance === 'prone',
  });
  return gait === 'stand' ? 'idle' : gait;
}

/**
 * The gait family a REPLAYED soldier's own recorded lower state plays, and
 * whether it plays it backwards: `{ family, reverse }`, or null for a state
 * this does not name (a mod's own, or none recorded), which leaves the speed
 * bands above to guess.
 *
 * The bands are a guess at a state the recording already holds. Since the
 * state table (`anim`, round-replay-capture), every `st` row names the engine's
 * lower state, and reading the speed instead got three things wrong on
 * 8t224pppqe (berlin, pid 1 "BF6", net id 899), all in the 3P follow camera:
 *
 *  * **the legs a beat behind the body.** The drawn speed is a one-pole over
 *    the drawn position (`bot-visuals.js`, rate 6 a second), so from a stand
 *    it crosses the walk band (1.0) and then the run band (4.0) a good 0.15 s
 *    after the man is already running, and each crossing starts its own
 *    morph. At 39.30 he stands (`Lb_Stand`), at 39.33 the recording has
 *    `Lb_StrafeLeft` and at 39.39 `Lb_RunForward`; the page drew `stand`,
 *    then `walk`, and only then `run`.
 *  * **a run that drops to a walk and back.** `Lb_RunBackward` moves at the
 *    backward table's speed, which sits on the run band: over his 185 s,
 *    727 frames of a recorded `Lb_RunBackward` drew the walk and 857 the run,
 *    and the family went run -> walk -> run 74 times.
 *  * **the legs running forward while he backs off.** No band says backward.
 *
 * The names are vanilla's (`animations/AnimationStates*.con`, read through
 * `bf42/animstates.py`), read through `lowerBase` for a mod that puts the
 * weapon's name on them: the strafes are the forward run
 * clip at 1.3 (`Lb_StrafeLeft 3PRunLower.baf 1.3`, so `run`, forward), every
 * `*Backward` lower state is its forward clip at a negative rate
 * (`Lb_WalkBackward 3PWalkLower.baf -1.0`, `Lb_CrouchBackward -0.8`,
 * `Lb_LieBackward -0.8`), save `Lb_RunBackward`, which has a clip of its own
 * (`3PRunBackLower.baf -1.6`). The jumps return to the gait they left
 * (`Lb_RunJump addTransitionWhenDone Lb_RunForward`, `Lb_StandJump ->
 * Lb_Stand`). The family is the gait those states stand on; where the rig
 * carries the state's own clip (`recordedClip`, bundles baked since
 * 2026-10-29) the half plays that by name over it, and on an older tree the
 * family draws them: the forward run reversed for the backward run, the run
 * or the stand for a jump. A transition's family is the stance it lands in: the
 * transition itself is entered by name (`SoldierActions.stanceChanged`, fed
 * the recorded entry by `recordedStanceEntry`), and the family is only the
 * base the chain ends on.
 */
export function recordedGait(lower) {
  if (typeof lower !== 'string' || !lower) return null;
  const key = (lowerBase(lower) ?? lower).toLowerCase();
  const reverse = /backward$/.test(key);
  for (const [pattern, family] of RECORDED_LOWER) {
    if (pattern.test(key)) return { family, reverse };
  }
  return null;
}

/**
 * The vanilla lower state a recorded lower state extends, or null for one
 * that extends none.
 *
 * Vanilla's lower states are weapon-free (`Lb_RunForward`, `Lb_Crouch`; 85 in
 * all), and only the torso's carry the item (`Ub_RunForwardThompson`). FHSW
 * registers a lower state per item as well: `Lb_RunForwardArisaka`,
 * `Lb_CrouchMosinNagant`, `Lb_RunJumpSVT40`, `Lb_StrafeLeftTT33`,
 * `Lb_WalkForwardLowerNormal_JPN`, 7,170 lower states of the 28,403 on
 * 3cqup373fj (manchuria-1945, 2026-11-08), and its soldiers run, strafe and
 * crouch in those, never in the vanilla names, which its table still holds.
 * Read by their exact names, none of them named a gait, so every FHSW soldier
 * on foot fell to the speed bands, which draw a run a beat late and cannot say
 * backward, and the audit (`audit_replay_states.mjs`) judged none of them.
 * The transitions (`Lb_LieToCrouch`), the swim, the ladder, the blast and the
 * parachute keep vanilla's names in every mod seen.
 *
 * The base is the longest vanilla gait or transition state the name begins
 * with, unless what follows is one of vanilla's own continuations
 * (`Lb_CrouchTurnLeft`, `Lb_StandInVehicle`) or a mod's seat or gun mount
 * (`Lb_StandATgunGunner`, `Lb_StandVehiclePushRun`), which are states of
 * their own, as they were. A vanilla name reads as itself.
 */
export function lowerBase(lower) {
  if (typeof lower !== 'string' || !lower) return null;
  const key = lower.toLowerCase();
  for (const [prefix, name] of VANILLA_LOWER) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    if (rest && OWN_CONTINUATION.test(rest)) return null;
    return name;
  }
  return null;
}

/** Vanilla's gait and transition lower states, longest name first, so
 *  `Lb_CrouchForward<W>` is the crouch-walk and not the crouch. */
const VANILLA_LOWER = Object.freeze([
  'Lb_Stand', 'Lb_StandRelax', 'Lb_StandJump',
  'Lb_WalkForward', 'Lb_WalkBackward',
  'Lb_RunForward', 'Lb_RunBackward', 'Lb_RunJump', 'Lb_RunJumpBackward',
  'Lb_StrafeLeft', 'Lb_StrafeRight',
  'Lb_Crouch', 'Lb_CrouchForward', 'Lb_CrouchBackward', 'Lb_CrouchStrafeLeft', 'Lb_CrouchStrafeRight',
  'Lb_Lie', 'Lb_LieForward', 'Lb_LieBackward', 'Lb_LieStrafeLeft', 'Lb_LieStrafeRight',
  'Lb_StandToCrouch', 'Lb_CrouchToStand', 'Lb_StandToLie', 'Lb_CrouchToLie',
  'Lb_LieToCrouch', 'Lb_LieToStand', 'Lb_RunStandToLie',
].sort((a, b) => b.length - a.length).map(name => [name.toLowerCase(), name]));

/** What may follow a vanilla state's name and still be another state, not an
 *  item: vanilla's turns and seat (`Lb_LieTurnLeft`, `Lb_StandInVehicle`),
 *  and FHSW's gun mounts and vehicle pushing. */
const OWN_CONTINUATION = /^(turn|invehicle|atgun|vehicle)/;

const RECORDED_LOWER = Object.freeze([
  [/^lb_lie(forward|backward)$/, 'crawl'],
  // `Lb_LieStrafeLeft` plays `3PLieTurnLeftLower.baf`, which no bundle
  // carries; the crawl is the prone gait that moves.
  [/^lb_lie(strafeleft|straferight)$/, 'crawl'],
  [/^lb_lie$/, 'prone'],
  [/^lb_crouch(forward|backward|strafeleft|straferight)$/, 'crouchwalk'],
  [/^lb_crouch$/, 'crouch'],
  [/^lb_walk(forward|backward)$/, 'walk'],
  [/^lb_(run(forward|backward)|strafe(left|right)|runjump(backward)?)$/, 'run'],
  [/^lb_stand(relax|jump)?$/, 'stand'],
  [/^lb_(standtocrouch|lietocrouch)$/, 'crouch'],
  [/^lb_(crouchtostand|lietostand)$/, 'stand'],
  [/^lb_(standtolie|crouchtolie|runstandtolie)$/, 'prone'],
]);

/**
 * The stance a recorded lower state takes when it leaves an unfinished
 * lie-down (`Lb_StandToLie`, `Lb_CrouchToLie`, `Lb_RunStandToLie`) for a
 * standing or crouching gait, or null. Retail does that about 270 times
 * across the 48 bfstats.io recordings (`Lb_RunStandToLie` to `Lb_Stand`
 * 129 times, to `Lb_RunForward` 90): he never lay, and no get-up follows.
 * Read from the flags, which went prone and back, it was one: Hellendoorn
 * znkznzate9 pid 6 dives at 305.84 s and runs on at 306.26 s, and was
 * drawn getting up (`Lb_LieToStand`, `Lb_CrouchToStand`) to 306.7 s.
 */
export function recordedDiveLeft(lower, previous) {
  if (typeof lower !== 'string' || typeof previous !== 'string') return null;
  const prev = (lowerBase(previous) ?? previous).toLowerCase();
  if (!/^lb_(standtolie|crouchtolie|runstandtolie)$/.test(prev)) return null;
  // A chain's own states and the get-ups are entries of their own.
  if (/to(lie|stand|crouch)$/.test((lowerBase(lower) ?? lower).toLowerCase())) return null;
  const family = recordedGait(lower)?.family;
  if (family === 'crouch' || family === 'crouchwalk') return 'crouch';
  if (family === 'stand' || family === 'walk' || family === 'run') return 'stand';
  return null;
}

/**
 * The stance change a recorded lower state STARTS, as
 * `SoldierActions.stanceChanged` takes it (`{ from, to, backward }`), or null
 * for a state that starts none.
 *
 * `handlePlayerInput` enters the first state of each chain by name
 * (`soldier-actions.js` `STANCE_ENTRY`), and the recording writes that state
 * on the tick it was entered, so the chain can start there instead of where
 * the stance FLAG changes -- which is later, and for one chain much later:
 * `Lb_LieToStand` still carries `c_AsmIsLying`, so the flags read prone until
 * `Lb_CrouchToStand`. On 8t224pppqe the recorded `Lb_LieToStand` is at 36.46
 * and the flag stands at 36.84: the page started the get-up 0.38 s late,
 * while the body was already running off at 6 m/s. And the flag cannot tell
 * the dive from lying down backwards (PHY-8); the state it records can:
 * `Lb_RunStandToLie` is the dive, `Lb_StandToLie` the other.
 *
 * `previous` is the lower state recorded before this one: a state that is the
 * one the previous hands to (`Lb_StandToLie -> Lb_CrouchToLie`, `Lb_LieToStand
 * -> Lb_CrouchToStand`) continues a chain rather than starting one. So does a
 * chain's first state written again during its second: across the 48 vanilla
 * and expansion recordings retail writes `Lb_CrouchToStand -> Lb_LieToStand`
 * 124 times and `Lb_CrouchToLie -> Lb_StandToLie` 130 times, the stance flags
 * unchanged through it (still lying through the get-up), and 117 of the second
 * go back to `Lb_CrouchToLie`. Taken as a new entry, the body was already up
 * (or down), so the page staged the chain's other end first: Midway
 * 6zndpju5tv pid 48 at 647.08 s dived and got up a second time.
 */
export function recordedStanceEntry(lower, previous = null) {
  if (typeof lower !== 'string') return null;
  const key = (lowerBase(lower) ?? lower).toLowerCase();
  const entry = RECORDED_ENTRY[key];
  if (!entry) return null;
  const prev = typeof previous === 'string' ? (lowerBase(previous) ?? previous).toLowerCase() : null;
  if (prev && (CHAIN_NEXT[prev] === key || CHAIN_NEXT[key] === prev)) return null;
  return entry;
}

const RECORDED_ENTRY = Object.freeze({
  lb_standtocrouch: Object.freeze({ from: 'stand', to: 'crouch', backward: false }),
  lb_crouchtostand: Object.freeze({ from: 'crouch', to: 'stand', backward: false }),
  lb_runstandtolie: Object.freeze({ from: 'stand', to: 'prone', backward: false }),
  lb_standtolie: Object.freeze({ from: 'stand', to: 'prone', backward: true }),
  lb_crouchtolie: Object.freeze({ from: 'crouch', to: 'prone', backward: false }),
  lb_lietocrouch: Object.freeze({ from: 'prone', to: 'crouch', backward: false }),
  lb_lietostand: Object.freeze({ from: 'prone', to: 'stand', backward: false }),
});

/** Each chain state's `addTransitionWhenDone`, where that is another chain
 *  state (`soldier-actions.js` `VANILLA_STATES`). */
const CHAIN_NEXT = Object.freeze({
  lb_standtolie: 'lb_crouchtolie',
  lb_lietostand: 'lb_crouchtostand',
});

/**
 * The clip a half plays for a REPLAYED soldier's recorded state, by the name
 * the gait bundles file it under, or null for a state no gait stands in for
 * badly enough to need one (everything the gaits, the stance chain, the fire
 * and the reload already draw).
 *
 * These are the states the bundles gained on 2026-10-29 (`extract_pose.py`
 * `LOWER_ACTIONS`, `UPPER_ACTIONS`): the jumps, the backward run's own clip
 * and the draw. Before them a jump drew the run it returns to, a backward run
 * drew the forward run reversed, and a weapon change morphed the torso from
 * the old grip's pose instead of cutting to `Ub_StandRaiseWeapon<W>`
 * (8t224pppqe, pid 1, 26.86-27.73 and the 28 s of `Lb_RunBackward`).
 *
 * The lower states are weapon-free in vanilla and keep their names; a mod's
 * `Lb_RunJumpSVT40` is read as `Lb_RunJump` (`lowerBase`). An upper state
 * carries the item it belongs to (`Ub_StandRaiseWeaponKnifeAxis`), and the
 * bundle files it without (`Ub_StandRaiseWeapon`): `weapon` is the item the
 * drawn body holds, and a state of another item -- the knife's draw, recorded
 * while the old body still holds the MP40 because the knife's has not loaded
 * -- is not this body's to play. The names are `soldier-actions.js`
 * `RECORDED_STATES`.
 *
 * The draw is three states, one a pose (`Ub_StandRaiseWeapon<W>`,
 * `Ub_CrouchRaiseWeapon<W>`, `Ub_LieRaiseWeapon<W>`; 8t224pppqe enters them
 * 152 times, 49 of them lying and 4 crouched). A thrown item's re-raise,
 * `Ub_<Pose>ResetRaiseWeapon<W>`, declares no clip and returns to the same
 * pose's `RaiseWeapon<W>` in every tree (`extract_pose.py` `UPPER_ACTIONS`),
 * so a recorded reset plays that draw.
 */
export function recordedClip(state, half, weapon = null) {
  if (typeof state !== 'string' || !state) return null;
  if (half === 'lower') return RECORDED_LOWER_CLIPS.get((lowerBase(state) ?? state).toLowerCase()) ?? null;
  if (half !== 'upper') return null;
  const m = RECORDED_UPPER_CLIP.exec(state);
  if (!m) return null;
  const item = m[3];
  if (weapon && item.toLowerCase() !== String(weapon).toLowerCase()) return null;
  return RECORDED_UPPER_CLIPS.get(m[1].replace(/Reset(?=RaiseWeapon$)/i, '').toLowerCase()) ?? null;
}

const RECORDED_LOWER_CLIPS = new Map(
  ['Lb_RunJump', 'Lb_StandJump', 'Lb_RunJumpBackward', 'Lb_RunBackward',
   // The turn on the spot and the relaxed stand, baked since 2026-11-13.
   'Lb_TurnLeft', 'Lb_TurnRight', 'Lb_StandRelax']
    .map(name => [name.toLowerCase(), name]));
const RECORDED_UPPER_CLIPS = new Map(
  ['Ub_RunJump', 'Ub_StandJump', 'Ub_RunBackward',
   'Ub_StandRaiseWeapon', 'Ub_CrouchRaiseWeapon', 'Ub_LieRaiseWeapon']
    .map(name => [name.toLowerCase(), name]));
const RECORDED_UPPER_CLIP =
  /^(Ub_(?:RunJump|StandJump|RunBackward|(Stand|Crouch|Lie)(?:Reset)?RaiseWeapon))(\S+)$/i;

/**
 * The torso action a REPLAYED soldier's recorded upper state is, by the name
 * the bundles file it under, or null: a fire (`Ub_Fire<W>`, `Ub_LieFire<W>`,
 * and a knife's random swing, `Ub_FireKnifeAllies5`, which the Axis knife's
 * hub draws under its source's unrenamed names), its end, an alternate fire,
 * a reload or bolt, or a hit flinch (`Ub_Hit{Chest,Back}{Stand,Crouch}`,
 * `Ub_HitLie`, weapon-free).
 *
 * A body enters those on events (a round, a stab, a reload, a drop in hit
 * points), not on the recorded state, and an event that fell while the old
 * body was still drawn -- the new item's pose not loaded yet, and the old
 * body not holding the item that fired -- is gone by the time the new body
 * arrives. `rig.adopt` uses this to put the new body into the action the
 * recording is still in, at the time it has been in it
 * (`SoldierActions.resumeRecorded`). Unlike `recordedClip` it does not ask
 * whose item the state is: the body it is asked for is the one built for the
 * item the recording says he holds.
 */
export function recordedAction(state) {
  if (typeof state !== 'string' || !state) return null;
  const hit = RECORDED_HITS.get(state.toLowerCase());
  if (hit) return hit;
  const m = RECORDED_ACTION.exec(state);
  return m ? RECORDED_ACTIONS.get(m[1].toLowerCase()) ?? null : null;
}

const RECORDED_HITS = new Map(
  ['Ub_HitChestStand', 'Ub_HitBackStand', 'Ub_HitChestCrouch', 'Ub_HitBackCrouch', 'Ub_HitLie']
    .map(name => [name.toLowerCase(), name]));
const RECORDED_ACTIONS = new Map(
  ['Ub_FireEnd', 'Ub_LieFireEnd', 'Ub_Fire', 'Ub_LieFire', 'Ub_AltFire', 'Ub_LieAltFire',
   'Ub_StandReload', 'Ub_LieReload', 'Ub_StandBoltOperate', 'Ub_LieBoltOperate']
    .map(name => [name.toLowerCase(), name]));
// Longest first: `Ub_FireEndMp40` is the fire's end, not `Ub_Fire` of `EndMp40`.
const RECORDED_ACTION =
  /^(Ub_(?:LieFireEnd|FireEnd|LieAltFire|AltFire|LieFire|Fire|StandReload|LieReload|StandBoltOperate|LieBoltOperate))\S+$/i;

// --- the drawn torso's pitch limits (ANIM-23) -------------------------------

/**
 * `ObjectTemplate.setLiePointUpDownAngle 0.0 -6.0` (`CommonSoldierData.inc`),
 * the `{ up, down }` pair `BFSoldier::updateAnimations` holds a LYING
 * soldier's drawn upper-body pitch between. Its console method
 * (`ConsoleClass172::executeObjectMethod`, lnxded `0x082bb420`) stores them at
 * `BFSoldierTemplate+0x194` / `+0x198`; the only `BFSoldier` reader is the
 * clamp at `0x0826f109` / `0x0826f122`. Vanilla's value: no extractor carries
 * the word yet (`extract_pose.py` `SOLDIER_TEMPLATE_VALUES` would, through a
 * `bf42/con.py` field), so a mod that writes its own pair draws vanilla's.
 */
export const LIE_POINT_UP_DOWN = Object.freeze({ up: 0.0, down: -6.0 });

/** Standing and crouched, the same clamp is hard-coded: [-20, 20]
 *  (`0x086c0314` = 20.0 and `0x086d26f0` = -20.0, at `0x082705e6`). */
export const POINT_BEND_LIMIT = Object.freeze({ up: 20.0, down: -20.0 });

/**
 * The aim pitch a third-person body is DRAWN bent by, in the register's own
 * units (positive up), before the 2.5 the three spine bones spread it over
 * (`Bip01 Spine`, `Spine1` whole, `Spine2` half: ANIM-21, so 2.5 in all).
 *
 * `updateAnimations` takes `-aim` (`+0x284` negated at `0x0826e677`), clamps
 * it into `[down, up]` -- the template's lie pair while the lower state has
 * `c_AsmIsLying` (`0x0826f0ed`), the hard-coded +-20 otherwise -- and hands
 * it to `setRotateXDeg` (`0x0826f174`). So standing a man bends with his aim
 * to +-20 register degrees (50 drawn) and no further; lying he bends only up,
 * by at most 6 (15 drawn), and never down into the ground. The aim register
 * itself, and the view and the rounds with it, keep `setPointUpDownAngle`'s
 * +-38 in every pose (`handlePlayerInput` `0x082744ff`).
 */
export function drawnAimPitch(aim, prone = false, lie = LIE_POINT_UP_DOWN) {
  if (!Number.isFinite(aim)) return 0;
  const { up, down } = prone ? lie : POINT_BEND_LIMIT;
  let a = -aim;
  if (a > up) a = up;
  else if (down > a) a = down;
  return a === 0 ? 0 : -a;
}

// --- a live body's lower state (2026-11-13) ----------------------------------
//
// Outside a replay nothing names a soldier's lower state, so a live body's
// jumps, backward run and turns were never drawn. Every walking body on the
// page and in the room already runs the engine's lower machine a tick at a
// time, for the jump gate (`soldier-locomotion.js` `SoldierJumpState`:
// `AnimationStatesLower.con`'s clauses in their own order, PHY-35), and its
// `state` is the engine's own word: `Lb_Stand` and the walks enter
// `Lb_StandJump` on `c_PIAction 0.5 1`, the run and the strafes `Lb_RunJump`,
// `Lb_RunBackward` its own `Lb_RunJumpBackward`; `c_PIThrottle -1 -0.5` is
// `Lb_RunBackward` (its own clip, `3PRunBackLower.baf` -1.6) or, with
// `c_PIWalk`, `Lb_WalkBackward` (the walk's clip at -0.7); and `c_PIMouseLookX`
// past 0.01 either way, standing, is `Lb_TurnLeft` / `Lb_TurnRight`
// (`3PTurnLower.baf` at 2.0 / -2.0). What follows turns that word into what a
// renderer plays; a room's snapshot carries it as `netcode.js` `LOWER_WIRE`.

/**
 * The lower state a walking body (`walking-body.js`) is in, or null where
 * its machine does not say: in the water, thrown by a blast, dead. Standing
 * it is `body.lowerBody.state`; crouched or lying only the backward sign is
 * known, the sign of the forward ramp (`applyMovementFactors`).
 */
export function bodyLowerState(body, stance = 'stand') {
  if (!body || body.swimming) return null;
  if (stance === 'stand') return body.lowerBody?.state ?? null;
  return body.forwardRamp < 0 ? 'backward' : null;
}

/**
 * What a lower state plays beside the gait: `lower` and `upper` are the
 * clips the half enters by name where the body carries them (the bundles'
 * `LOWER_ACTIONS` / `UPPER_ACTIONS`), `reverse` the gait played backwards
 * where there is no clip of its own, and `key` the family a whole-family rig
 * files the pair under (`LIVE_CLIPS`).
 */
const LIVE_STATES = Object.freeze({
  standJump: Object.freeze({ key: 'live.standJump', lower: 'Lb_StandJump', upper: 'Ub_StandJump' }),
  runJump: Object.freeze({ key: 'live.runJump', lower: 'Lb_RunJump', upper: 'Ub_RunJump' }),
  // `Lb_RunJumpBackward` plays the run jump's clip at -1.2 and hands to
  // `Lb_RunBackward`; no torso state of that name exists, and the torso
  // stays in the backward run's.
  runJumpBackward: Object.freeze({ key: 'live.runJumpBackward', lower: 'Lb_RunJumpBackward', upper: 'Ub_RunBackward' }),
  runBackward: Object.freeze({ key: 'live.runBackward', lower: 'Lb_RunBackward', upper: 'Ub_RunBackward', reverse: true }),
  walkBackward: Object.freeze({ reverse: true }),
  backward: Object.freeze({ reverse: true }),
  turnLeft: Object.freeze({ key: 'live.turnLeft', lower: 'Lb_TurnLeft' }),
  turnRight: Object.freeze({ key: 'live.turnRight', lower: 'Lb_TurnRight' }),
});

export function liveLower(state) {
  return (state && LIVE_STATES[state]) || null;
}

/**
 * What each half of a half-body rig (`SoldierActions`) enters by name for a
 * live lower state over the gait `family`, and whether the gait plays
 * backwards: `{ lower, upper, reverse }`. `has(name)` says what the body
 * carries. A jump is taken from any standing gait, the backward run's own
 * clip only at a run and a turn only standing still, whatever the speed
 * bands have settled on; a body without the backward run's clip (a tree
 * baked before 2026-10-29) plays the forward run reversed, as it always did
 * for a replay.
 */
export function liveHalves(state, family, has = () => true) {
  const live = liveLower(state);
  if (!live) return { lower: null, upper: null, reverse: false };
  const moving = family === 'walk' || family === 'run' || family === 'crouchwalk' || family === 'crawl';
  if (live.lower) {
    const jump = /Jump/.test(live.lower);
    const fits = jump ? (family === 'stand' || family === 'walk' || family === 'run')
      : live.reverse ? family === 'run' : family === 'stand';
    if (fits && has(live.lower)) {
      return { lower: live.lower, upper: live.upper && has(live.upper) ? live.upper : null, reverse: false };
    }
  }
  return { lower: null, upper: null, reverse: Boolean(live.reverse) && moving };
}

/**
 * The same pairs for a rig that switches whole families
 * (`foot-body.js`, `netcode-render.js`): family key -> the two clips and
 * which of them play once. A turn's torso and the relaxed stand's are the
 * standing aim, as the engine's are (no torso state is entered).
 */
export const LIVE_CLIPS = Object.freeze({
  'live.standJump': Object.freeze({ lower: 'Lb_StandJump', upper: 'Ub_StandJump', lowerOnce: true, upperOnce: true }),
  'live.runJump': Object.freeze({ lower: 'Lb_RunJump', upper: 'Ub_RunJump', lowerOnce: true, upperOnce: true }),
  'live.runJumpBackward': Object.freeze({ lower: 'Lb_RunJumpBackward', upper: 'Ub_RunBackward', lowerOnce: true }),
  'live.runBackward': Object.freeze({ lower: 'Lb_RunBackward', upper: 'Ub_RunBackward' }),
  'live.turnLeft': Object.freeze({ lower: 'Lb_TurnLeft', upper: 'stand.upper' }),
  'live.turnRight': Object.freeze({ lower: 'Lb_TurnRight', upper: 'stand.upper' }),
  'live.relax': Object.freeze({ lower: 'Lb_StandRelax', upper: 'stand.upper' }),
});

/**
 * The family a whole-family rig plays for a live lower state over the gait
 * `family` it would otherwise play: `{ family, reverse }`. A jump is taken
 * whatever the speed says; the backward run only at a run, a turn only
 * standing still, and `relaxed` (the idle timer ran out, `soldier-actions.js`
 * `IdleClock`) only
 * there too. A rig that bound none of them keeps the gait, reversed where
 * the state moves backward.
 */
export function liveFamily(state, family, bound, relaxed = false) {
  const live = liveLower(state);
  const has = key => !!key && (typeof bound !== 'function' || bound(key));
  const moving = family === 'walk' || family === 'run' || family === 'crouchwalk' || family === 'crawl';
  if (live?.key) {
    const jump = /Jump/.test(live.key);
    const fits = jump ? (family === 'stand' || family === 'walk' || family === 'run')
      : live.reverse ? family === 'run' : family === 'stand';
    if (fits && has(live.key)) return { family: live.key, reverse: false };
  }
  if (live?.reverse && moving) return { family, reverse: true };
  if (relaxed && family === 'stand' && !live && has('live.relax')) return { family: 'live.relax', reverse: false };
  return { family, reverse: false };
}
