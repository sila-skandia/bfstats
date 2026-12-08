// Verdicts of the behaviour audit (`audit_behaviour.mjs`), kept apart from the
// harness so a node test can pin them without a browser.
//
// Steering (`testGround`). Every turn here is measured to the right: `rightTurn(a, b)` is the angle the
// nose went from frame `a` to frame `b`, positive when it swung towards `a`'s
// right vector. The hull's own yaw rate before D is pressed is measured the same
// way and taken off what follows, so a hull still swinging from a knock (a horse
// that struck something 3.5 s off its pad, fell from 11.3 to 0.4 m/s and slewed
// left with no key down) does not read as one whose D steers left.

const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const clamp1 = x => Math.max(-1, Math.min(1, x));

/** Signed angle in radians the nose turned to the right from axes `a` to `b`. */
export function rightTurn(a, b) {
  return Math.asin(clamp1(dot3(b.forward, a.right)));
}

/** Yaw rate (rad/s, positive right) at or above which a hull is still slewing
 *  and the press of D waits for it to settle. */
export const SETTLE_RATE = 0.2;

/**
 * The verdict on a D press.
 *
 *  preRate   yaw rate to the right before D (rad/s), from two frames 0.5 s apart
 *  turnA     right turn over the first `dtA` seconds of D (rad)
 *  dtA       seconds between the press and `turnA`'s frame
 *  turned    absolute heading change over the whole hold (rad)
 *  speed     ground speed at the end of the hold (m/s)
 *
 * Returns { verdict: 'ok'|'reversed'|'no-steer'|'unsettled'|'slow', induced }.
 * `induced` is the right turn D added to what the hull was already doing.
 */
export function steerVerdict({ preRate = 0, turnA, dtA = 1, turned, speed, loadedShare = 1,
  net = null, dtNet = 2.5 }) {
  const induced = turnA - preRate * dtA;
  if (!(speed > 1.5 || turned > 0.05)) return { verdict: 'slow', induced };
  // `net`: the whole press's signed turn, summed a quarter second at a time
  // (so a spin past 180 degrees still counts). A hull that D brings round to
  // the right over the press steers right, whatever its first half second
  // did: BF1918's towed 18pdr steers its trail wheel 2 m aft of the axle on
  // c_PIYaw (the data's sign, as a car's front wheel), which swings the nose
  // left at first, while its c_ETTank differential on the same input turns
  // it right; 0.5 s in it had turned -0.17 rad, after 2.5 s +58 degrees.
  if (net != null && net - preRate * dtNet > 0.3) return { verdict: 'ok', induced, lead: induced < -0.15 ? 'left' : null };
  if (speed > 3 && Math.abs(turnA) > 0.1 && induced < -0.15) {
    // A hull with wheels off the ground when D went down steers on nothing:
    // BF1918's Daimler truck pulling away up amiens's 13-degree pad had both
    // front springs at load 0 and slid left on its rear wheels, which read as
    // a reversed D (it turns right on D once the front touches down).
    if (loadedShare < 0.75) return { verdict: 'unsettled', induced, airborne: true };
    // A hull still slewing hard left when D went down: the left swing can
    // outlast the press however the steering works, so the press proves
    // nothing either way. Reported for a rerun, not as a reversed steer.
    if (preRate <= -SETTLE_RATE) return { verdict: 'unsettled', induced };
    return { verdict: 'reversed', induced };
  }
  if (speed > 3 && turned < 0.02) return { verdict: 'no-steer', induced };
  return { verdict: 'ok', induced };
}

/**
 * Why an aim axis cannot move by its own data, or null (`testSeatsAndGuns`;
 * a row of `__aimSeat`). The servo is GUN-2b's (`turret-rig.js` `step`): with
 * no `maxSpeed` and no continuous rotation the input buys no rate, an
 * `automaticReset` axis ramps to `input * max` and so stays home when `max` is
 * 0, and a range that does not wrap (`free` is both bounds 0) clamps to its
 * bounds. A carrier's elevator seat declares `setInputToPitch` on a camera
 * rotator whose pitch `setMaxSpeed` is 0.
 */
/**
 * The axis of `list` (`__aimSeat` rows) the look probe drives for `axis`: a
 * mouse axis, never a key lever (`lever: true`). A carrier's elevator seat
 * lists only its plane selector (`AkagiPlaneSelector`, `setInputToPitch
 * c_PIPitch`, on the arrows), which a look delta never moves in retail
 * either; the levers are `checkHeldAxes`'s.
 */
export function lookAxis(list, axis) {
  return (list ?? []).find(x => x.axis === axis && !x.lever);
}

/**
 * Whether a seat's guns (`__occupancy.fireArms` rows) are all horns: a
 * FireArms naming no projectile template launches nothing, and the press
 * plays its sound script (FH's `CivTrckHorn`: `velocity 0`, `fireOnce 1`).
 * An empty seat is not.
 */
export function allHorns(fireArms) {
  return Array.isArray(fireArms) && fireArms.length > 0 && fireArms.every(f => !f?.projectile);
}

export function heldByData(a) {
  if (!a || a.maxSpeed === undefined) return null;
  if (a.automaticReset) return a.max ? null : 'automaticReset towards a max of 0';
  if (!a.maxSpeed && !a.continuous) return 'maxSpeed 0 and no continuous rotation';
  if (!a.free && a.min === a.max) return `range ${a.min}..${a.max}`;
  return null;
}

/**
 * The deploy seat's sequence as its own check (FHX-24; `testSeatsAndGuns`):
 * `deploy` is `{ stoodAt, hullDiedAt, testerDiedAt, seatedAtDeath }`, the
 * seconds after the trigger each happened, or null. The round's spawner
 * stands its object (the static gun, `spawnObject` 0x083140a0); the killer
 * charge destroys the hull it was thrown from (`startEndEffect` 0x0831f590);
 * a tester seated when it bursts dies with it (`GameServer::_giveDamage`
 * 0x0814b870 walks the hull's seats on the lethal call, AI-76). Returns the
 * findings, each `{ cause_key, severity, evidence }`: the major faults, or
 * the one info row saying the sequence ran.
 *
 * `deploy.owedDeath` (absent: true, the FHX-24 family) says whether a killer
 * dropped from the seat is lethal to the hull by the material table
 * (`round-spawners.js` `deployRole`, FHX-30). A towing tractor's is not: its
 * Fire unhitches the gun (the deploy round stands it, a depot round kills the
 * towed dummy) and its re-hook killer only takes a towed gun within 8 m, so
 * the tractor lives and drives on. A hull owed no death that dies anyway is
 * the major then.
 */
export function deployVerdict(deploy, untestedSeats = []) {
  const d = deploy ?? {};
  const owed = d.owedDeath !== false;
  const said = `stood at ${d.stoodAt ?? '-'} s, hull destroyed at ${d.hullDiedAt ?? '-'} s, `
    + `tester died at ${d.testerDiedAt ?? '-'} s`
    + (d.killerHp != null ? `; killer ${d.killerHp} hp on a ${d.hp ?? '-'} hp hull` : '');
  const out = [];
  if (d.stoodAt == null) {
    out.push({ cause_key: 'veh.deploy-nothing-stood', severity: 'major',
      evidence: `the deploy round's spawner stood nothing (${said})${d.warnings?.length ? `; page: ${d.warnings.join(' | ')}` : ''}` });
  }
  if (!owed) {
    if (d.hullDiedAt != null) {
      out.push({ cause_key: 'veh.deploy-hull-destroyed', severity: 'major',
        evidence: `no killer the seat drops is lethal to the hull, and it died (${said})` });
    }
  } else if (d.hullDiedAt == null) {
    out.push({ cause_key: 'veh.deploy-hull-survived', severity: 'major',
      evidence: `the killer charge never destroyed the hull it was thrown from (${said})` });
  } else if (d.seatedAtDeath && d.testerDiedAt == null) {
    out.push({ cause_key: 'veh.deploy-crew-survived', severity: 'major',
      evidence: `the hull was destroyed with the tester seated and he lived (AI-76; ${said})` });
  }
  if (!out.length) {
    out.push({ cause_key: 'veh.deploy-sequence', severity: 'info', retail_faithful: true,
      evidence: `${said}${untestedSeats.length ? `; seats ${untestedSeats.join(', ')} not tested: the hull is gone` : ''}` });
  }
  return out;
}

// Kits (`testWeapon`). The weld check measures where the weapon sits in each
// hand bone's frame while the trigger is held, against where it sat at rest.

/**
 * What the arms rig says about its own families, from the extras the page
 * mounted (`hw.clips`, `hw.data`): the same document the extractor wrote, read
 * through the page so a rig the mod inherits from its parent's tree is read
 * too (a lookup by the tree's own path missed every one of those, and their
 * thrown weapons were then fired, zoomed and reloaded like rifles).
 *
 *  thrower       the weapon has a `throw` block (`FireArms` `fireDelay` /
 *                `hideDuringFireTime`), or its fire state returns to a raise:
 *                the item leaves the hand by design
 *  fireLoop      the fire clip loops
 *  fireAbsent    fire states exist and none names a 1p clip the install has
 *  reloadAbsent  the reload family names no 1p clip: the state machine has no
 *                reload state with one, or the clip is in no archive
 */
export function rigFamilies(clips, weaponStats) {
  if (!clips && !weaponStats) return null;
  const all = clips ?? {};
  const fires = Object.entries(all).filter(([k]) => /^fire\d*$/.test(k));
  const live = fires.filter(([, v]) => v && v.upperClip);
  const fire = all.fire && all.fire.upperClip ? all.fire : (live[0]?.[1] ?? null);
  const reloads = Object.entries(all).filter(([k]) => /^reload\d*$/.test(k));
  return {
    fireLoop: !!fire?.loop,
    thrower: !!weaponStats?.throw || /raiseweapon/i.test(fire?.returnTo ?? ''),
    fireAbsent: fires.length > 0 && live.length === 0,
    reloadAbsent: !reloads.some(([, v]) => v && v.upperClip),
    hasFire: !!fire,
  };
}

const angleBetween = (a, b) => {
  const d = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  return 2 * Math.acos(Math.min(1, d));
};

/**
 * Largest departure from `rest` over the samples, as the better of the hands:
 * `{ pos_m, rot_rad, hand, samples }`, or null when the rig has no hand bones.
 * A sample of another weapon (`id`: the welded node; a one-shot launcher's
 * `changeWeaponWhenNoAmmo` raises the next item mid-burst) is not this
 * weapon's weld and is left out; `samples` counts the ones read.
 */
export function weldDeviation(rest, samples) {
  if (!rest) return null;
  const own = samples.filter(smp => smp && (rest.id == null || smp.id === rest.id));
  let best = null;
  for (const hand of ['L', 'R']) {
    if (!rest[hand]) continue;
    let pos = 0, rot = 0;
    for (const smp of own) {
      if (!smp[hand]) continue;
      const a = rest[hand].p, b = smp[hand].p;
      pos = Math.max(pos, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
      rot = Math.max(rot, angleBetween(rest[hand].q, smp[hand].q));
    }
    if (!best || pos < best.pos_m) best = { pos_m: pos, rot_rad: rot, hand };
  }
  return best && { pos_m: +best.pos_m.toFixed(3), rot_rad: +best.rot_rad.toFixed(2), hand: best.hand,
    samples: own.length };
}

/**
 * The weld verdict: null when the weapon stayed in the hands, else the
 * finding's evidence fields. `authored` is how far the rig's own fire clips
 * move the weapon's grip wrapper off its rest weld, `{ pos_m, rot_rad }`
 * (`extract_viewmodel.py` writes the weapon clip's main-bone motion there,
 * `gripAnimated`): a slide the retail clip authors (the PTRS's
 * `PTRSFire.baf` runs the rifle 10 cm back through the hand) is the game's,
 * and only motion past it is the page's. `tol` is the `{ pos_m, rot_rad }`
 * slack on top.
 */
export function weldVerdict(dev, authored, tol) {
  if (!dev) return null;
  const pos = (authored?.pos_m ?? 0) + tol.pos_m;
  const rot = (authored?.rot_rad ?? 0) + tol.rot_rad;
  if (dev.pos_m <= pos && dev.rot_rad <= rot) return null;
  return { pos_m: dev.pos_m, rot_rad: dev.rot_rad, hand: dev.hand,
    authored: authored && (authored.pos_m > 0 || authored.rot_rad > 0) ? authored : null };
}

/**
 * Why a hull stands off its pad when the level data, not the page, put it
 * there. `spawnObject` (0x083140a0) stands the object at the spawner's pose
 * with no ground query (ledger SPAWN-28): a spawner the level buried has its
 * hull lifted out by its mobile parts' terrain contacts, a hop that lands
 * beside the pad (recorded in the server lab); one the level stood in the air
 * with nothing under it drops its hull straight down onto the ground.
 * `padY`/`padGround` are the spawner's height and the ground under it,
 * `hullY`/`hullGround` the hull's and the ground under the hull, `dh`/`dy`
 * the hull's offset from the pad. Returns 'under-ground', 'over-ground' or
 * null (the page moved it: a fault).
 *
 * `padFloor`/`hullFloor` are the top of a level static under each (the
 * page's `__staticTopAt`: a hangar floor, a bridge deck, a runway slab), or
 * null. A hull falls onto what is under its pad, static or terrain, so the
 * ground a pad stands over is the higher of the two, and a hull that fell
 * past a floor to the terrain under it stands on neither: until 2026-10-28
 * the check read the terrain alone, and Ural Mountains' IS4, 1 m over its
 * hangar floor and 40 m down on the terrain under it, passed as a pad in
 * the air (features/fhsweurope-extraction, "Four hulls that moved on their
 * pads").
 */
export function padGroundVerdict({ padY, padGround, hullY, hullGround, dh, dy,
  padFloor = null, hullFloor = null, hullBottom = null }) {
  if (![padY, padGround, hullY, hullGround, dh, dy].every(Number.isFinite)) return null;
  const under = (floor, y, ground) => Number.isFinite(floor) && floor > ground && floor <= y + 0.5;
  const hullSurface = under(hullFloor, hullY, hullGround) ? hullFloor : hullGround;
  // On the ground: its origin within 4 m over what is under it, or (given
  // `hullBottom`, the lowest point of its meshes) its feet on it. A walker's
  // origin is at its hips: GCMOD's AT-ST on Hoth rests on its feet 5 to 6 m
  // under a pad in the air, its origin far over the 4 m (2026-11-12).
  const feet = Number.isFinite(hullBottom) && Math.abs(hullBottom - hullSurface) <= 1;
  const onGround = feet || (hullY - hullSurface <= 4 && hullY - hullSurface >= -1);
  if (!onGround || dh > 15) return null;
  if (padY < padGround - 0.3) return 'under-ground';
  const padSurface = under(padFloor, padY, padGround) ? padFloor : padGround;
  // It came down on what is under the pad, not through it.
  if (dh <= 1.5 && dy < 0 && padY > padSurface + 1 && Math.abs(hullSurface - padSurface) <= 1) return 'over-ground';
  return null;
}

/**
 * Whether a parked hull's wheels let it roll away: every wheel `c_PGFRollGrip`
 * (flag 2) with no `RollGripWhenOccupied` bit (8), no engine (4), contact (1)
 * or static-friction (0x80) grip among them. `PhysicsSpring::updatePhysics`
 * turns only a flag-8 wheel into ContactGrip while the seat is empty, and
 * RollGrip asks back only the speed along the wheel's axle (AIRGND-2), so such
 * a hull rolls down a slope from its pad in retail as on the page (FHSW's NKL26
 * aerosan on its four ski Springs). `grips` is the hull's own wheels' flags.
 */
export function rollsFreely(grips) {
  if (!Array.isArray(grips) || !grips.length) return false;
  return grips.every(g => (g & 2) && !(g & (1 | 4 | 8 | 0x80)));
}

/** The plans that stand still in the engine (Scout: "the plan does not
 *  move", bot-behaviours.md section 4). */
const STILL_PLANS = new Set(['Idle', 'Scout', 'TakeCover', 'Fire']);

/**
 * Whether a bot that covered under 8 m is holding rather than stalled. One
 * whose goal is reached (`goalReached`) and idles, scouts, takes cover or
 * fires, or one that mans a seat and does so, is where its order sends it.
 * One on foot on a ship's deck (`deck`: the sea hull under his feet in every
 * sample) is held there in retail as well: on the lab server with every bot
 * at AI LOD 0, so that the physics moves them as the page does, FHSWEurope
 * Rheinuebung-1941's bots spawned on the Hood's and the Bismarck's decks
 * walked 13 to 30 m and stood on the deck for the rest of a 400 s round
 * (2026-10-28, `lab/scenarios/fhsweurope-rheinuebung-coop-lod0-rec.json`).
 * At AI LOD 2 (no human near, physics off, AI-136) the AI mover drops them
 * through the deck to the sea, which the page, simulating every bot in full,
 * never does. `d`: `{ behaviour, goalReached, vehicle, deck }`.
 */
export function botHolding(d) {
  if (d?.deck) return true;
  // A soldier in the Fire plan stands where it is to shoot, wherever its
  // order points: `createFirePlan` takes a pose (prone, crouch, stand), turns
  // and fires, walks only to close past 0.9 of its weapon's range, and has
  // no strafing (bot-behaviours.md section 3). Three of champagne's bots
  // fired 20 s from the spot they met the enemy on, Fire's urgency 5.2..6.6
  // over MoveTo's 3, and read as stalled (pipeline pass 2, 2026-11-10).
  if (d?.behaviour === 'Fire') return true;
  return STILL_PLANS.has(d?.behaviour) && (d.goalReached === true || !!d.vehicle);
}

/**
 * Whether the round ended under a test, from `__round()` now against a mark
 * taken when the test began (`{ restarts }`). The end game empties the field
 * (ROUND-10): the soldier is gone and `__soldier()` is null, which a kit's
 * select read as "nothing in hand". A round still in EndGame (`over`, status
 * `endGame`) has ended; so has one that ended and restarted since the mark
 * (its `restarts` grew), since the restart also takes the soldier off the
 * field. Returns the round's own words for the finding, or null.
 */
export function roundEnded(round, mark = null) {
  if (!round) return null;
  const over = !!round.over || round.status === 'endGame' || round.status === 'ended';
  const restarted = Number.isFinite(mark?.restarts) && (round.restarts ?? 0) > mark.restarts;
  if (!over && !restarted) return null;
  return `${round.endReason ?? round.status}, winner ${round.winner ?? 'none'}, tickets `
    + `${JSON.stringify(round.tickets ?? null)}${over ? '' : `, restarted since (${round.restarts})`}`;
}

/**
 * The speed a level-flight check releases an airframe at: 1.3 times the speed
 * it lifted off at on its own full-throttle roll, inside [MIN, MAX]; MAX when
 * no lift-off was seen (a hull that never left the ground, or a roll the
 * level cut short).
 *
 * It was 70 m/s for everything, which is twice a WWI two-seater's trim: the
 * Caudron G.4 lifts off at 32 m/s and climbs out at 28-35, and released level
 * at 70 its wings make four times its weight and it zooms vertical; the audit
 * called that `air.diverges` (t2 Q1). A fighter lifts off at 45-55 and keeps
 * a release at or near 70. 1.3 is the takeoff-safety margin of airmanship
 * (V2 >= 1.2 Vs), not an engine number.   [HOUSE RULE]
 */
export const RELEASE_MIN = 30;
export const RELEASE_MAX = 70;
export function releaseSpeed(liftOff, { vectored = false } = {}) {
  // A craft with lift engines (`Aircraft.vectored`: an Engine off the nose,
  // which hovers) leaves the ground on its engines, so its lift-off speed is
  // no measure of its wings. GCMOD's A-Wing clones and TIE fighter lifted off
  // at 1 to 20 m/s, were released at the floor, and fell 258 to 296 m in
  // 7 s at a speed no wing of theirs flies: read as `air.diverges` (2026-11-12).
  if (vectored || !(liftOff > 0)) return RELEASE_MAX;
  return Math.min(RELEASE_MAX, Math.max(RELEASE_MIN, 1.3 * liftOff));
}

/**
 * Whether a hands-off flight diverged, from its nose samples (`noseY`, the
 * forward axis's y, one per sample, oldest first) and the height it lost over
 * the first seven seconds (`dy7`).
 *
 * Released off its trim a stable airframe answers with a phugoid: the nose
 * swings up (or down) past 0.6, peaks and comes back. A 7 s snapshot read the
 * first peak as a divergence. Diverged is a nose still past 0.6 through the
 * whole last third of the window, or a hull falling 250 m in seven seconds
 * that does not come out of it: its nose never back above level after the
 * dive, or still past 0.6 at the end. A light biplane released at 1.3 lift-off
 * speeds dives through its first phugoid trough and pulls out of it (FinnWars'
 * I-153 from 36 m/s: 263 m down in 7 s, nose 0.31 up and climbing at 15 s,
 * 2026-11-29); a sinking or diving hull never does.
 */
export function airDiverges({ noseY = [], dy7 = 0 } = {}) {
  if (dy7 < -250) {
    if (noseY.length < 3) return true;
    const low = noseY.indexOf(Math.min(...noseY));
    const pulledOut = noseY.slice(low).some(y => y > 0.05) && Math.abs(noseY.at(-1)) <= 0.6;
    if (!pulledOut) return true;
  }
  if (noseY.length < 3) return false;
  const tail = noseY.slice(Math.floor((noseY.length * 2) / 3));
  return tail.every(y => Math.abs(y) > 0.6);
}

/**
 * What a flight stick's input does on this hull, from what its own parts bind
 * (`__inputBindings()[input]`, rows `{ kind, engine }`):
 *
 *  'unbound'   nothing binds it: the key does nothing in retail either. The
 *              Lebaudy and the Zeppelin are `VCLand` hulls on the LandSea map,
 *              and nothing of theirs binds c_PIRoll.
 *  'surface'   a Wing binds it: a control surface, judged on the turn.
 *  'thrust'    only Engines bind it, on their throttle axis: the key runs an
 *              engine, the Lebaudy's `LebaudyEngineupdown` on c_PIPitch, and
 *              is judged on the push (the hull moved), not on the nose.
 *  'vectored'  a bundle that carries an Engine: the key tilts a thrust line
 *              (the balloon's `Balloon_HoveringEngineBundle` on c_PIPitch and
 *              c_PIRoll), which may turn the hull or push it, and either
 *              answers it.
 *  'cosmetic'  only bundles that carry neither an Engine nor a Wing: the key
 *              turns geometry and nothing that pushes. GCMOD's podracers bind
 *              c_PIPitch and c_PIRoll to their cockpit, cable and turbine
 *              tilts and nothing else; the hull does not answer in retail
 *              either. A row without the `wing` field (an older page) is a
 *              surface, as before.
 */
export function airAxisRole(bindings) {
  const rows = Array.isArray(bindings) ? bindings : [];
  if (!rows.length) return 'unbound';
  if (rows.some(r => r.kind === 'Wing')) return 'surface';
  if (rows.every(r => r.kind === 'Engine')) return 'thrust';
  if (rows.some(r => r.engine)) return 'vectored';
  if (rows.every(r => r.wing === false)) return 'cosmetic';
  return 'surface';
}

/**
 * The static sound audit's rows (`static/sound.json`) as a table from the
 * lower-case subject to every row it has. A hull can be silent twice over:
 * BF1918's M1uboot has an engine script and a torpedo script that are both in
 * no archive. Keyed one row a subject, the torpedo's row replaced the engine's
 * and its silent engine read as unexplained (2026-11-10).
 */
export function staticSoundTable(rows) {
  const table = new Map();
  for (const r of Array.isArray(rows) ? rows : (rows?.findings ?? [])) {
    if (r?.audit !== 'sound' || !r.subject) continue;
    const key = String(r.subject).toLowerCase();
    if (!table.has(key)) table.set(key, []);
    table.get(key).push({ cause: r.cause_key ?? r.cause, detail: r.detail ?? '' });
  }
  return table;
}

/**
 * The static row that explains a silent-hull finding, or null. An engine
 * finding (`veh.engine-sound`) takes an `engine-*` cause of its own template;
 * a gun finding (`veh.fire-sound`) a `weapon-*` cause of its template or of a
 * subject its evidence names (the FireArms).
 */
export function staticSoundExplains(table, f) {
  if (f.check !== 'veh.engine-sound' && f.check !== 'veh.fire-sound') return null;
  const want = f.check === 'veh.engine-sound' ? /^engine-/ : /^weapon-/;
  const hay = `${f.template_or_kit} ${f.evidence}`.toLowerCase();
  const base = String(f.template_or_kit).toLowerCase().replace(/#.*$/, '');
  for (const [subject, rows] of table) {
    if (base !== subject && !(f.check === 'veh.fire-sound' && hay.includes(subject))) continue;
    const row = rows.find(r => want.test(r.cause ?? ''));
    if (row) return { subject, ...row };
  }
  return null;
}
