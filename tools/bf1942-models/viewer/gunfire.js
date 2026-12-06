// Firing a Refractor FireArms: muzzle flash, tracers, projectiles, recoil.
//
// A FireArms template is the gun a seat fires. The extractor stamps its node
// with `fireArms` (roundOfFire in rounds/second, velocity, magSize, tracer
// interval, recoil, a typed `projectile` dict), hangs a mesh-less `muzzle` node
// per barrel (a plane's wing guns carry their authored convergence there), and
// bakes the additive emitters of the flash EffectBundle — plus the projectile's
// drawn body and trail sprite, when it has them — as hidden tagged nodes. This
// module strobes the emitters per shot, replays their authored sizeOverTime /
// colorRGBAOverTime ramps over each one's timeToLive, and flies what the gun
// actually launches: tracer streaks on tracer rounds for bullets, the baked
// mesh for shells and rockets.
//
// It was written inside `index.html` for the model browser, which fires a
// stationary model on a turntable, and lifted out here when the map flythrough
// grew a flyable Corsair. Two things had to change to make it work from
// something doing 55 m/s, and both are options rather than branches:
//
//   - `platformVelocity`. A round leaves the muzzle at the gun's velocity
//     *plus* the aircraft's. Without it a Corsair firing while diving flies
//     through its own tracer stream.
//   - `speedScale`. The browser slows fast rounds to 15% (`TRACER_SPEED_SCALE`)
//     because a 400 m/s round crosses a parked model between two frames and
//     reads as a strobe. From a cockpit the round's *relative* motion is the
//     picture, and it is already legible, so the flown path fires at the real
//     400 m/s and lets `timeToLive` end the round instead of a range cap.
//
// Everything the two pages share stayed shared, including the bug this port
// fixed: see `fireShot` on muzzle alternation.

import * as THREE from 'three';
import { idleFirePose } from './idle-vehicle.js';
import { salvo } from './bomb-release.js';
import { advanceGroups, FLASH_RAMP_MAX, RECOIL_KICK_SCALE } from './gun-cycle.js';
import { advanceImpacts, advancePuffs, sampleCurve, shellMaterial, tracerGeometry,
         tracerMaterial } from './round-visuals.js';
import { advanceProjectiles, advanceTracers, endRound,
         TRACER_MIN_SCREEN_PX } from './projectile-flight.js';
import { collectGroups } from './gun-groups.js';
import { fireingPush, pushSlot } from './gun-recoil.js';
import { fireBarrel, lightMuzzle, PROJECTILE_SCALE_CUTOFF, TRACER_MAX_AGE, TRACER_MAX_RANGE,
         TRACER_SPEED_SCALE } from './round-launch.js';

export { FLASH_RAMP_MAX, PROJECTILE_SCALE_CUTOFF, RECOIL_KICK_SCALE, sampleCurve,
         TRACER_MAX_AGE, TRACER_MAX_RANGE, TRACER_MIN_SCREEN_PX, TRACER_SPEED_SCALE,
         tracerMaterial };

/** A round's projectile template name: its weapon's `projectile` block's
 *  `template`, or the bare name an older export wrote. */
export function roundTemplateOf(shot) {
  const p = shot?.group?.stats?.projectile;
  return typeof p === 'string' ? p : (p?.template ?? null);
}

/** A round out of the world with nothing to show for it: its trail, wake,
 *  sound, depots and spawners stopped and its mesh back in its group's pool.
 *  `GunFire.releaseRounds` and `retireRound`. */
function retireShot(guns, shot, i) {
  shot.run?.stop();
  shot.wake?.stop();
  shot.sound?.stop();
  shot.depots?.end();
  shot.spawners?.end();
  guns.scene.remove(shot.mesh);
  shot.mesh.visible = false;
  shot.group?.projectilePool?.push(shot.mesh);
  guns.projectiles.splice(i, 1);
}

/**
 * Every gun in one scene, and the rounds they have in the air.
 *
 * `scene` is where flying things are parented — the world, never the vehicle,
 * or a round would ride along with the aircraft that fired it. `camera` is what
 * billboarded sprites face. `onMaterial` is called with every material this
 * module clones, which is how the model browser keeps its texture-toggle
 * bookkeeping (`originalMap`) outside the material where `Material.clone()`
 * cannot mangle it.
 */
export class GunFire {
  constructor({ scene, camera, onMaterial = null, onShot = null,
                viewportHeight = null } = {}) {
    this.scene = scene;
    this.camera = camera;
    this.onMaterial = onMaterial;
    this.onShot = onShot;
    // Drawing-buffer height in pixels, for the tracer width floor. A callback
    // rather than a number because both pages resize, and the default is right
    // for a canvas that fills the window.
    this.viewportHeight = viewportHeight || (() => window.innerHeight || 800);
    // Which flash the observer gets. Refractor bundles both and marks each
    // with the view it belongs to: from outside, `em_MuzzHeavy`'s 1.76 m mesh
    // (drawn at its authored size, ledger IMP-5) and a 0.43 m glow; from the
    // seat, `em_1P_MuzzHeavy`'s 0.4 m sprite. A model on a turntable is always watched from outside, so
    // that is the default; a page that puts the camera in a cockpit sets this.
    this.firstPerson = false;
    // `firstPerson` is the observer's, and only his own guns spend it. A page
    // with other shooters in it sets `viewOf(group)` to `'third'` for a
    // group it knows is someone else's, and null to leave it to
    // `firstPerson` (round-launch.js `flashView`).
    this.viewOf = null;
    this.groups = [];
    this.tracers = [];
    this.projectiles = [];
    this.puffs = [];
    this.tracerPool = [];
    // What a round runs into. A `WorldCollider` from `collision.js`, or null —
    // the model browser fires a model on a turntable with no world around it,
    // and a null collider is exactly the old behaviour: rounds end on their
    // `timeToLive` or the range cap and nothing else.
    this.collider = null;
    // The soldiers a round can meet. `collider` holds the level and the hulls;
    // a soldier is not in it, so without this a vehicle's round passed through
    // every man on the map and could only hurt one by splash — which is how an
    // AA gun, whose flak shell has no impact blast at all, never hurt anyone
    // on the ground. `(ox, oy, oz, dx, dy, dz, maxDist, group) => hit | null`,
    // `hit` shaped like a collider hit (`t`, point, normal, `material`,
    // `owner`) plus the page's own `target`. Only asked inside the collider's
    // own distance, so a wall still stops the round first.
    this.bodyCast = null;
    // The struck object's own `angleMod`, for the angle term of the direct-hit
    // law (`round-impact.js`): `(owner) => number | null`, null where the
    // object authors none and keeps the template's 0. Null (the model
    // browser) prices every object at 0.
    this.angleModOf = null;
    // What a proximity-fused round can burst on (`proximity-fuse.js`):
    // `(x, y, z, radius) => [{ x, y, z, mass, vx, vy, vz, owner }]`, every
    // vehicle hull whose origin might be within `radius`, whoever drives it.
    // Null (the model browser) leaves the fuse inert.
    this.nearObjects = null;
    // The SupplyDepots a round carries (`projectile.depots`: a truck's thrown
    // ammo box, FHSW's fire extinguisher): `(group, depots, shot) => handle`,
    // called once per round launched, where `shot.mesh.position` is the
    // round. The handle's `end()` is called when the round is gone. Null (the
    // model browser) models no depot.
    this.onRoundDepots = null;
    // The ObjectSpawners a round carries (`projectile.spawners`: FH's mobile
    // guns' deploy round, the artillery's `PenetrateExplosion*Spawner`):
    // `(group, spawners, shot) => handle`, called once per round launched; the
    // handle's `end()` is called when the round is gone (`round-spawners.js`).
    // Null (the model browser) stands nothing.
    this.onRoundSpawners = null;
    // A round that is itself a vehicle (`projectile.vehicle`, FA-29):
    // `(group, projectile, { position, quaternion, velocity }) => boolean`,
    // true when the page stood the vehicle and the round is spent
    // (`rocket-ride.js`). Null, or false, flies the round as its drawn body.
    this.onVehicleRound = null;
    // The ObjectSpawners an impact's EffectBundle carries (EMT-14: BF1918's
    // flamethrower fire): `(spawners, record) => void`, with `spawners` from
    // `effects.spawnersAt` (`{ frame, runs }`), called once per live hit
    // whose bundle carries any (`round-impact.js`). Null stands nothing.
    this.onEffectSpawners = null;
    // The `attacker -> defender -> EffectBundle` table out of
    // `_shared/damage.json`, and the `projectileTemplate -> attacker material`
    // table beside it. Both optional; without them a hit still stops the round,
    // it just cannot name the effect the game would have played.
    this.damageEffects = null;
    this.projectileMaterials = null;
    // `damage.json`'s materials table, for the base damage a round does
    // (`MaterialManager.materialDamage` on the attacker's material) before
    // the projectile's own distance falloff.
    this.materials = null;
    // `damage.json`'s `damageMod` matrix, attacker group -> defender group.
    // This is the term that makes a rifle round bounce off a Tiger and a
    // Panzerfaust open it: `bf42/damage.py`'s own docstring gives the engine's
    // formula as `materialDamage(att) * damageMod(att, def) * cos(angle) *
    // distanceMod`, and until this table was wired the record carried only the
    // first and last of those four.
    this.modifiers = null;
    // An `EffectPlayer` (effects.js) holding the baked impact library. With
    // one set, a hit plays the authored bundle the material table names —
    // the ricochet burst, the dust, the bullet-hole decal — and a projectile
    // that declares a trail bundle drags the real one. Null keeps the old
    // behaviour: the hit is recorded and the debug disc, if enabled, marks it.
    this.effects = null;
    // Draw the tinted impact stand-in discs. False everywhere by default:
    // hits are recorded and reported either way, but the disc is a debug
    // marker, not the authored effect, and until the EffectBundles are baked
    // an un-asked-for puff is an invention. The map page flips this on under
    // `?impacts=debug`.
    this.impactMarkers = false;
    this.onImpact = null;
    this.impacts = [];
    this.impactPool = [];
    /** The last few hits, newest first, for the debug readout and headless checks. */
    this.hits = [];
    // The dice for the spread cone and the flash roll, the module's own the
    // way `EffectPlayer.rand` is: a headless check seeds these two and
    // nothing else. Seeding `Math.random` itself would also seed three's
    // UUIDs, so a build that clones one material more or less per pool miss
    // would fire a different burst and fail a pixel diff for no reason.
    this.rand = Math.random;
    // A seat gun's deviation cone (ledger DEV-11, DEV-12): `(group, barrel)
    // => { total, dice } | null`, the FireArms' stored total in hundredths of
    // a radian and the dice its two draws come from (null: `rand` above; a
    // bot's fixed point, AI-145). Asked per barrel for a group with no
    // `spreadDeg` of its own, which is every gun but a hand weapon. The page
    // and the runner wire `seat-cone.js` here; null (the model browser)
    // launches every vehicle round down its line, as before.
    this.coneOf = null;
    // A human's draws on a real server (ledger DEV-14): `(group, barrel) =>
    // dice | null`, the point of the input index the server will fire the
    // round at (`bot-deviation.js inputDice`, the index from
    // `input-index.js`). Null, or a null answer, leaves `rand` above: a
    // level played alone, a room, a bot.
    this.inputDiceOf = null;
    // The hull's own recoil (`fireingForce`, ledger FA-1): `(group, push) =>
    // void`, where `push` is `gun-recoil.js`'s `{ px, py, pz, ax, ay, az }` —
    // the world point to push at and the acceleration, m/s^2, to push with.
    // Told once per trigger pull, as `FireArms::Fire` posts it: the page finds
    // the firing hull's body and hands the pair to `addAccelerationAt`. Null
    // (the model browser, a turntable with no body world) pushes nothing.
    this.hullRecoil = null;
    /** `fireingPush`'s scratch pair, reused: no per-shot allocation. */
    this._recoilPush = pushSlot();
    // The clock the rounds run on, against the page's: 1 in play. A round
    // replay sets its playback rate here (0 while it is paused), so a bomb
    // in the air holds still with everything else in a paused replay and
    // keeps pace at 4x rather than falling at a quarter of the round's speed.
    this.timeScale = 1;
    // `onBullet(group, origin, velocity, ttl)`: a bullet someone else fired
    // (a group marked `replay`) has left the barrel, so the page can fly its
    // passing crack (`round-launch.js` `spawnTracer`). Returns a handle with
    // `land()`, or nothing. Unset, a bullet is silent in flight.
    this.onBullet = null;
  }

  /** Attacker material for a projectile template, or null. */
  /**
   * What a level hands the guns: the collider rounds run into, and the
   * `_shared/damage.json` tables that name each hit's effect and price it
   * (`effects`, `projectiles`, `materials`, and the `modifiers` matrix -- the
   * whole reason small arms do not kill armour). Either may be null.
   */
  useLevel(collider, tables) {
    this.collider = collider;
    this.damageEffects = tables?.effects || null;
    this.projectileMaterials = tables?.projectiles || null;
    this.materials = tables?.materials || null;
    this.modifiers = tables?.modifiers || null;
  }

  attackerMaterial(spec) {
    if (!spec) return null;
    if (Number.isFinite(spec.material)) return spec.material;
    const entry = this.projectileEntry(spec);
    return Number.isFinite(entry?.material) ? entry.material : null;
  }

  /**
   * The round's row in `damage.json`'s projectile table, or null: its attacker
   * material, and the words the baked `fireArms.projectile` block does not
   * carry (the `timeToLive` CRD, the proximity fuse).
   */
  projectileEntry(spec) {
    const table = this.projectileMaterials;
    if (!table || !spec?.template) return null;
    return table[spec.template.toLowerCase()] ?? null;
  }

  /** Put every round in the air back in its pool. Call on a scene change. */
  clear() {
    for (const tracer of this.tracers) {
      tracer.passing?.land();
      // Remaster mode: the beam a round fired from the eye draws from the
      // muzzle (projectile-flight.js `bendFromMuzzle`).
      if (tracer.beam) { this.scene.remove(tracer.beam); (this.beamPool ??= []).push(tracer.beam); tracer.beam = null; }
      this.scene.remove(tracer.mesh);
      tracer.mesh.visible = false;
      // Cylinders go back to the shared pool; baked streaks go back to the
      // group they were cloned from, which `collect(replace: true)` then drops
      // along with the group itself.
      tracer.pool.push(tracer.mesh);
    }
    this.tracers.length = 0;
    // Projectile and puff meshes are clones of the outgoing model's baked
    // nodes; drop them rather than pooling across models. A round's attached
    // bundle (the rocket's `e_rocketFume`, a torpedo's wake) is a looping
    // emitter with no life of its own (ttl -1): stop it before the round
    // goes, or it keeps smoking wherever the round was. Every replay seek
    // clears the rounds, and each one in the air left a trail behind.
    for (const shot of this.projectiles) {
      shot.run?.stop();
      shot.wake?.stop();
      shot.sound?.stop();
      shot.depots?.end();
      shot.spawners?.end();
      this.scene.remove(shot.mesh);
    }
    this.projectiles.length = 0;
    for (const puff of this.puffs) this.scene.remove(puff.mesh);
    this.puffs.length = 0;
    for (const impact of this.impacts) {
      this.scene.remove(impact.mesh);
      impact.mesh.visible = false;
      this.impactPool.push(impact.mesh);
    }
    this.impacts.length = 0;
    this.hits.length = 0;
  }

  /**
   * A detached group holding one mesh per shared stand-in material — the
   * bright tracer and the dim shell streak — so the page can compile them
   * before the first round instead of on it (`renderer.compileAsync`). A
   * gun's own baked streak, projectile body and trail quad are nodes inside
   * the model it was collected from and compile with that model.
   */
  warm() {
    const group = new THREE.Group();
    group.add(new THREE.Mesh(tracerGeometry, tracerMaterial),
              new THREE.Mesh(tracerGeometry, shellMaterial));
    return group;
  }

  /**
   * Index every FireArms under `root` and return the groups found.
   *
   * `replace` (the default) is the model browser's contract: one model at a
   * time, so a new one clears the last. The map flythrough collects one flown
   * vehicle out of a scene of many and passes `replace: false` so a second
   * vehicle does not evict the first.
   */
  collect(root, options = {}) {
    return collectGroups(this, root, options);
  }

  /**
   * `onRelease(group, { distance })`: the burst `group` fired is over, and
   * its release patches are due (`gun-cycle.js` `releaseTick`, SND-12). Null
   * leaves them unplayed, which is what the model browser does.
   */
  onRelease = null;

  /** Hold or release the trigger. Idempotent, so it can be driven per frame.
   *
   * Engaging the trigger does NOT reset `cooldown`. It used to, on the
   * reading that "the first round leaves immediately" — true, but only once
   * the gun already owes you one. Because the timer only ran while the
   * trigger was held, releasing and re-pressing handed back a fresh round
   * every time: a Sherman's cannon is `roundOfFire 0.35`, one shell every
   * 2.86 s, and tapping Space fired its whole 30-round magazine in a single
   * second (reproduced headless: 28 shells in 60 frames). `advance` now runs
   * the timer whether or not the trigger is held and floors it at zero, so
   * an idle gun is still ready the instant you press — and a gun that fired
   * 0.2 s ago still owes 2.66 s no matter how many times you press. That is
   * also the engine's own order: GUN-5 lists the `roundOfFire` cooldown as
   * one of `isReadyToUseFire`'s gates in its own right, alongside the reload
   * and overheat timers, not as something the trigger edge clears. */
  setFiring(group, on, pulled = on) {
    if (!group) return false;
    // The trigger as held, whether or not the gun can fire it: a `fireOnce`
    // gun's latch reads it (`gun-cycle.js` `pressTaken`, GUN-22).
    group.triggerHeld = !!pulled;
    if (group.firing === !!on) return false;
    group.firing = !!on;
    return true;
  }

  /**
   * Retire one group: trigger off, out of the index, and the gun it was
   * driving left looking like a gun nobody is firing.
   *
   * The order matters and the last step is the one that was missing. Splicing
   * a group out of `this.groups` is what a seat exit has always done -- rounds
   * already in the air keep their own reference and finish their flight -- but
   * it also means `advance` never looks at that gun again. A muzzle flash lit
   * on the frame of the exit is therefore never advanced to its own
   * `timeToLive`, and a barrel caught mid-recoil is never walked back to
   * `home`: both are latches that outlive the object that drives them, and
   * they stay on the parked vehicle for the rest of the level. `idleFirePose`
   * is the reset, and it is here rather than in any caller because here is
   * where the group stops being stepped.
   */
  release(group) {
    if (!group) return false;
    group.firing = false;
    group.triggerHeld = false;
    // A shot still pending its `fireDelay` goes with the gun (FA-13).
    group.delayPending = false;
    const index = this.groups.indexOf(group);
    if (index >= 0) this.groups.splice(index, 1);
    // Hiding a flash is not all of it: `advance` also *moves* one. An emitter
    // declaring `offsetInDof` or `speedInDof` is re-placed every frame at
    // `basePos + drift`, and a billboarded one has its quaternion rewritten
    // to face the camera -- and both stop the moment the group leaves the
    // index, leaving the node wherever the exit caught it. `collect` then
    // re-reads `basePos`/`baseQuat` off that node on the next entry, so the
    // drift is re-baked as the authored placement and the emitter walks one
    // more drift away from its muzzle on every enter-fire-exit cycle.
    // Measured on Kasserine Pass' AA_Allies, whose `Em_MuzzAAgunB_WSmoke`
    // declares `speedInDof 10` over a 0.5 s life: authored local z -1.0, then
    // -1.667, -2.0, -2.333 after one, two and three cycles, and it never
    // comes back. `basePos`/`baseQuat` are the authored pose, kept aside by
    // `collect` for exactly this reason, so putting the node back on them is
    // the whole reset. `age = Infinity` is what `advance` itself uses to mean
    // "idle", so a group handed back to a later `advance` starts there.
    for (const emitter of group.emitters) {
      emitter.age = Infinity;
      emitter.node.position.copy(emitter.basePos);
      emitter.node.quaternion.copy(emitter.baseQuat);
    }
    idleFirePose(group.node);
    return index >= 0;
  }

  /**
   * One trigger pull.
   *
   * How many barrels that is, and what it costs in ammunition, is `salvo()` in
   * `bomb-release.js` — read out of `FireArms::Fire` (lnxded `0x0828a090`) and
   * `FireArms::fireFinished` (`0x08288470`), ledger BOMB-1 to BOMB-5. In short:
   * a multi-barrel weapon fires **all** its barrels in one pull and is charged
   * one round **per barrel**, unless it declares `setAsynchronyFire`, in which
   * case it fires one barrel round-robin and is charged one.
   *
   * This corrects the reading that used to live here — and the Katyusha is the
   * wrong example to correct it with. The old comment argued from the shipped
   * data that Refractor cycles `addFireArmsPosition` entries one per round, and
   * on `KatyushaFireArmsBundle` that **conclusion was right**, for a reason the
   * old comment did not give: it declares `setAsynchronyFire 1`, so it takes the
   * round-robin branch and really does fire one rail per pull off its six.
   * `Elco80_Torpedos` declares the flag too — one tube a pull, not a salvo of
   * two. What the binary overturns is the general rule, not those two weapons.
   *
   * The weapons the charge really does change are the non-async multi-barrel
   * guns. A Corsair's two-barrel `CorsairGuns` puts 24 rounds a second into the
   * air out of a 12 rps template, so its `magSize 900` lasts 37.5 s rather than
   * 75. The 600-round magazines that halve from 50 s to 25 are `SBDGuns`,
   * `SBD-TGuns` and `IlyushinGuns`.
   *
   * `group.shots` counts PROJECTILES, as it always did, and so still paces the
   * tracer interval; the round-robin counter is the same field, which is what
   * BOMB-3's `FireArms+0x296` is.
   */
  fireShot(group) {
    const pull = salvo(group.muzzles.length, {
      asynchronyFire: !!group.stats.asynchronyFire,
      // A salvo charged as one round (BOMB-13): shotgun pellets, canister.
      blastAmmoCount: !!group.stats.blastAmmoCount,
      // BOMB-5's partial salvo needs the magazine, and the magazine lives in
      // `seats.js`'s `FireState`, which `gunfire.js` knows nothing about. One
      // optional hook, wired by the page the same way `onShot` is; unset means
      // unlimited, which is what the model browser's turntable is.
      roundsLeft: this.roundsLeft?.(group) ?? Infinity,
      nextBarrel: group.shots,
    });
    // Charged once for the whole pull, with the projectile count — BOMB-1. A
    // handler written before this signature existed ignores the second
    // argument and spends one, which is what it did before.
    this.onShot?.(group, pull.rounds);
    // `Fire` opens the burst for `updateSound`: no round for 0 s, trigger
    // held, a release owed (`+0x230`, `+0x225`, `+0x226`; SND-13). Here and
    // not in the trigger's path, so a replayed or bot round counts too.
    group.sinceRound = 0;
    group.soundHeld = true;
    group.soundReleased = false;
    // What hangs off the FireArms rather than a barrel lights once a pull,
    // with the first barrel (`lightMuzzle`, ledger SND-34).
    //
    // A round the server flies itself (`serverFlies`, set by a page on a real
    // server: a networked projectile, which the server pools) is not
    // launched here. The retail client's `FireArms::Fire` skips the whole
    // barrel loop for one when its game is a client (`0x0053db29`..
    // `0x0053db61`, ledger NET-15) and draws only the server's ghost of it:
    // the pull is still spent, heated and sounded, and the FireArms' own
    // children still get their message after the loop, so the pull-level
    // flash lights and the barrel-bound ones do not.
    if (this.serverFlies?.(group)) {
      lightMuzzle(this, group, null, true);
    } else {
      pull.barrels.forEach((barrel, i) => {
        fireBarrel(this, group, group.muzzles[barrel], barrel, i === 0);
      });
    }
    // `fireingForce`, after the barrels and once for the pull, where
    // `FireArms::Fire` posts it (`0x0828a43f`, outside the barrel dispatch):
    // a four-barrel salvo shoves the hull once, not four times. Taken off the
    // gun node's own world transform, which is `getAbsoluteTransformation()`
    // and `getAbsolutePosition()` on the FireArms the engine reads.
    if (this.hullRecoil && group.stats.fireingForce > 0) {
      group.node.updateWorldMatrix(true, false);
      const push = fireingPush(group.node.matrixWorld.elements,
                               group.stats.fireingForce, this._recoilPush);
      if (push) this.hullRecoil(group, push);
    }
  }

  /**
   * The muzzle of one pull and nothing else: the flash, casing and smoke
   * emitters lit exactly as `fireShot` lights them, with no round, no
   * `onShot` and no recoil. For a shot something else has already resolved
   * -- a bot's rifle round is the referee's ray (`bot-referee.js`
   * `resolveShot`), and firing it a second time through here would bill it
   * twice. One barrel a pull, round-robin, which is every hand weapon.
   */
  flash(group) {
    if (!group?.muzzles?.length) return;
    const muzzle = group.muzzles[group.shots % group.muzzles.length];
    group.shots += 1;
    lightMuzzle(this, group, muzzle);
  }

  /**
   * Blow up every round `group` still has in the world, now.
   *
   * `FireArms::detonateProjectiles` (lnxded `0x08287f80`) walks the array of
   * live projectiles the weapon keeps at `+0x1d8` (count at `+0x1e4`) and
   * calls `Projectile::detonate()` on each — the SAME call the end of a fuse
   * makes, which is why a hand-detonated explosives pack does exactly the
   * damage a timed-out one does. The array is per WEAPON, so one engineer's
   * plunger cannot set off another's charges; here the group is the weapon,
   * and the rounds already carry it.
   *
   * Returns how many went off.
   */
  detonateProjectiles(group) {
    if (!group) return 0;
    let count = 0;
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const shot = this.projectiles[i];
      if (shot.group !== group) continue;
      endRound(this, shot, i, true);
      count++;
    }
    return count;
  }

  /** How many rounds `group` still has in the world — the size of the array
   *  `detonateProjectiles` would walk. The HUD has no use for it; the tests
   *  and the detonator's own "is there anything to set off" do. */
  liveProjectiles(group) {
    let count = 0;
    for (const shot of this.projectiles) if (shot.group === group) count++;
    return count;
  }

  /**
   * Take every round fired by a weapon of kit `kitLife` out of the world,
   * unexploded: the kit object has been destroyed, and its weapons with it.
   *
   * `FireArms::releaseProjectilePool` (lnxded `0x08287ee0`), run from every
   * `~FireArms` (`0x08287715`, `0x082877d5`, `0x08287897`), hands each round
   * of the weapon's pool (`+0x1d8`, count `+0x1e4`, FA-2) to the game's
   * `destroyObject` (vt+0x54 at `0x08287f65`) and never to
   * `Projectile::detonate`, which only `detonateProjectiles` (`0x0828800c`)
   * calls. A kit dies 30 s after a death on foot (KITDROP-5) and at once with
   * a death in a seat (KITDROP-1), so a dead engineer's mines and packs vanish
   * then rather than running out their 360 s / 240 s fuse. `kitLife` is the
   * token `hand-weapon.js` puts on every group a kit's weapon makes
   * (`group.kitLife`), which each round takes at launch (`round-launch.js`).
   * No end effect, no blast, no sound. Returns how many went.
   */
  releaseRounds(kitLife) {
    if (kitLife == null) return 0;
    let count = 0;
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const shot = this.projectiles[i];
      if (shot.kitLife !== kitLife) continue;
      retireShot(this, shot, i);
      count++;
    }
    return count;
  }

  /**
   * Take one live round out of the world, unexploded, as
   * `Projectile::resetProjectile` (lnxded `0x0831e720`) parks a pooled one:
   * no end effect, no blast, no sound. The crouched wrench's disarm
   * (`useRepairPack` `0x082765e4`, SUP-28) and the pool's wrap, which re-uses
   * the oldest object of a full pool (`FireArms::createProjectile`
   * `0x0828bfbe`..`0x0828bfe8`, FA-2), both end a round this way. False when
   * the round is no longer in the world.
   */
  retireRound(shot) {
    const i = shot ? this.projectiles.indexOf(shot) : -1;
    if (i < 0) return false;
    retireShot(this, shot, i);
    return true;
  }

  /**
   * Blow up every live round the weapon `weapon` of kit object `kitLife`
   * laid: `FireArms::detonateProjectiles` (`0x08287f80`) on the kit's item 4
   * (`BFSoldier::handleMessage`'s Fire branch, `getItemFromIndex(4)`). The
   * array it walks is the weapon's pool (FA-2), and the weapon is the kit's,
   * so whoever holds the kit holds its laid packs: a dead engineer's kit
   * picked up brings them onto the taker's plunger (KITDROP-7), and the
   * taker's own go with the kit they dropped. The page's weapon rig is rebuilt
   * on every raise, so the pool is named by the kit token and the weapon's
   * template (`round-launch.js` stamps both at launch). Returns how many went
   * off.
   */
  detonatePool(kitLife, weapon) {
    if (kitLife == null || !weapon) return 0;
    const want = String(weapon).toLowerCase();
    let count = 0;
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const shot = this.projectiles[i];
      if (shot.kitLife !== kitLife || String(shot.group?.weapon ?? '').toLowerCase() !== want) continue;
      endRound(this, shot, i, true);
      count++;
    }
    return count;
  }

  /**
   * The live rounds a crouched wrench may lift, as `healing-packs.js`
   * `disarmTarget` takes them, oldest launched first: each round's place,
   * its radius (`getBoundingRadius`, measured once a group off the drawn body
   * as the drag term takes it), its projectile template, the weapon that laid
   * it and the round itself (`shot`, for `retireRound`). Every round with a
   * template; `disarmTarget` keeps the two it lifts. A remote's drawn copy is
   * among them, which the room then takes off its owner's page.
   */
  disarmRounds() {
    const out = [];
    for (const shot of this.projectiles) {
      const template = roundTemplateOf(shot);
      if (!template) continue;
      const p = shot.mesh.position;
      out.push({ x: p.x, y: p.y, z: p.z, radius: shot.group?.boundingRadius ?? 0,
                 template, weapon: shot.group?.weapon ?? null, shot });
    }
    return out;
  }

  /** How many rounds of `kitLife`'s `weapon` are still in the world: what
   *  `detonatePool` would set off. */
  livePool(kitLife, weapon) {
    if (kitLife == null || !weapon) return 0;
    const want = String(weapon).toLowerCase();
    let count = 0;
    for (const shot of this.projectiles) {
      if (shot.kitLife === kitLife && String(shot.group?.weapon ?? '').toLowerCase() === want) count++;
    }
    return count;
  }

  /** Advance flashes, recoil, firing cadence and rounds. True while active. */
  advance(dt) {
    dt *= this.timeScale ?? 1;
    let active = false;
    // The per-frame collision budget, spent by `sweep` and reset here.
    this.casts = 0;
    if (advanceGroups(this, dt)) active = true;
    if (advanceTracers(this, dt)) active = true;
    if (advanceProjectiles(this, dt)) active = true;
    if (advancePuffs(this, dt)) active = true;
    if (advanceImpacts(this, dt)) active = true;
    return active;
  }
}
