// Launching a round: which barrel, which way, how fast, and what leaves it —
// a tracer streak (or the hidden hit-test round between tracers) for a bullet,
// the baked body for a shell, rocket, bomb or thrown charge. Split out of
// `gunfire.js`; every function takes the `GunFire` instance (`guns`) whose
// scene, pools and dice it uses.

import * as THREE from 'three';
import { isFuseRound, restsOnContact, roundTimeToLive, sampleCrd } from './effects-core.js';
import { defaultTimeToLive } from './projectile-damage.js';
import { proximityFuseOf } from './proximity-fuse.js';
import { GRAVITY } from './physics.js';
// The contact a fuse round gets when it lands — elasticity, friction and
// resistance off the material pair, at the engine's own 30 Hz. See
// `contact-response.js` for why a grenade does not rebound and what it does
// instead. Imports nothing itself, so this costs the page no extra module.
import { FuseRoundBody, contactMaterialFor } from './contact-response.js';
import { releaseSpeed } from './bomb-release.js';
import { partsOnCentre, rocketMotorsOf, roundWingsOf } from './rocket-motor.js';
import { adopt, shellMaterial, tracerGeometry, tracerMaterial } from './round-visuals.js';
import { recoilSpan } from './gun-cycle.js';

// Real muzzle velocities (400-1000 m/s) cross a parked model between two
// frames; scaled down so a burst reads as a stream instead of a strobe.
// Slow rounds (a Katyusha rocket leaves at 45 m/s, a tank shell at 100) are
// already watchable and fly at their real speed.
export const TRACER_SPEED_SCALE = 0.15;
export const PROJECTILE_SCALE_CUTOFF = 150;  // m/s; below this, no scaling
export const TRACER_MAX_AGE = 1.5;      // seconds, the turntable's fixed streak life
export const TRACER_MAX_RANGE = 250;    // metres of travel before recycling

const _origin = new THREE.Vector3();
const _aim = new THREE.Quaternion();
const _minusZ = new THREE.Vector3(0, 0, -1);
const _spreadU = new THREE.Vector3();
const _spreadV = new THREE.Vector3();
const _aimBack = new THREE.Vector3();
// Scratch for the per-frame and per-shot paths below: a flash's roll, a
// gun's recoil offset and a round's unit direction were each a fresh
// allocation before, per emitter per frame and per shot, and a frame that
// allocates is a frame that will pay for it at the collector's convenience
// (features/mesh-viewer-performance, rule 5).
const _direction = new THREE.Vector3();
/** The last `muzzleVelocity` call's launch direction, unit, before the
 *  platform's velocity is added: the line the gun aimed down. */
const _launchDir = new THREE.Vector3();

/** One projectile, out of one barrel. `barrel` is `FireArms::Fire`'s barrel
 *  index, which seeds the engine's deviation draw (DEV-9): the salvo loop's
 *  counter, or the round-robin barrel of an asynchronous one. `pullFlash`
 *  says whether this barrel also lights what hangs off the FireArms itself
 *  rather than off a barrel: true for the first barrel of a pull only (see
 *  `lightMuzzle`). */
export function fireBarrel(guns, group, muzzle, barrel = Math.max(0, group.muzzles?.indexOf(muzzle) ?? 0),
                           pullFlash = true) {
  group.shots += 1;
  lightMuzzle(guns, group, muzzle, pullFlash);
  fireRound(guns, group, muzzle, barrel);
}

/**
 * Which flash `group` shows the observer: `'first'` or `'third'`.
 *
 * `guns.firstPerson` is the observer's own view, and it is set every frame by
 * whatever the local player is doing -- on foot it is always true. It is only
 * his to spend on his own guns: a bot's rifle or a bot-crewed Sherman firing
 * across the field is seen from outside whatever the local player's camera
 * is, and handing it the `em_1P_*` sprite (0.4 m, made for the seat's own
 * eye) instead of the 1.76 m outside mesh is what left every bot's gun with
 * no visible flash. `group.view` pins one; `guns.viewOf(group)` (set by the
 * page) answers for groups it can name the firer of; otherwise the
 * observer's.
 */
export function flashView(guns, group) {
  return group.view ?? guns.viewOf?.(group) ?? (guns.firstPerson ? 'first' : 'third');
}

/**
 * The flash, the casing and the smoke out of one barrel, with no round:
 * the muzzle half of `fireBarrel`, and all of `GunFire.flash`.
 *
 * A bundle or emitter bound to a barrel (baked under its `muzzle` node) lights
 * with that barrel. One hung off the FireArms itself (`addTemplate
 * e_MuzzSG44`) is the gun's, not a barrel's: `FireArms::Fire` sends its
 * children message 0 once, after the barrel loop (ledger SND-34), so it
 * plays once a pull however many barrels the pull fires. `pullFlash` false
 * leaves those alone, which is what every barrel of a salvo after the first
 * passes. Playing them per barrel stacked nine additive `e_MuzzSG44` flashes
 * on a nine-pellet shotgun into one white disc (FHSWEurope's Hagle,
 * 2026-10-21), and nine casing sounds on its one round.
 */
export function lightMuzzle(guns, group, muzzle, pullFlash = true) {
  // An emitter with no declared `view` is drawn in both, which is 341 of
  // vanilla's 364 — and it is also what a glb baked before the flag was
  // exported looks like, so a stale asset behaves exactly as it used to.
  const view = flashView(guns, group);
  playMuzzleBundles(guns, group, muzzle, view, pullFlash);
  for (const emitter of group.emitters) {
    if (emitter.bundle?.live) continue;
    if (emitter.spec.view && emitter.spec.view !== view) continue;
    if (emitter.muzzle ? emitter.muzzle !== muzzle : !pullFlash) continue;
    // R2 / V-R2: Em_Shell792D* delay 2.0 s — age starts negative so the
    // casing is not strobed with the muzzle flash (T2).
    const delay = emitter.spec.delay || 0;
    emitter.age = -delay;
    emitter.node.visible = delay <= 0;
    // The engine rolls each flash particle (`startRotation CRD_UNIFORM
    // 0/180`), which is what keeps a held burst from looking like one frame.
    emitter.spin = guns.rand() * Math.PI * 2;
    // Bundle wrappers between the FireArms node and the emitter are hidden
    // too; walk them visible up to the gun.
    for (let node = emitter.node.parent;
         node && node !== group.node; node = node.parent) {
      node.visible = true;
    }
  }
}

/**
 * The game's own muzzle and casing bundles, played through the particle
 * runtime (`effects.js`) at the node the bake hung each one on.
 *
 * Retail fires a gun's `addTemplate e_MuzzHeavy` / `e_shell1250mm` children
 * (or its `visibleBarrelTemplate`) as ordinary EffectBundles: an emitter per
 * layer, one particle per shot at `intensity 10` over `timeToLive 0.1`, each
 * particle living its own `timeToLive`, sized by the IMP-5 rule (a mesh
 * particle with no `sizeModifier` draws at its authored size, whatever its
 * `sizeOverTime` says), casings flung out along the rolled emitter frame
 * under half gravity. Strobing the parked emitters instead is what made the
 * halftrack's Browning flash a 5 m fireball: `em_MuzzHeavy`'s ramp to 9.4
 * replayed as node scale, and no casing ever left the gun
 * (features/muzzle-effects-parity).
 *
 * A bundle is played when the page's effect library holds it and its node
 * hangs in a scene. The first-person viewmodel draws in a scene of its own
 * (`arms-rig.js`), and the player gives that scene its own particles
 * (`EffectPlayer` `#worldOf`): the rifle in the player's hands throws its
 * casing like any other gun. Refusing it left the baked casing parked at the
 * eject port for its second of life, which is what a weapon with no library
 * (the model browser, a stale tree) still does.
 * The picture is played `silent` and the bundle's script is triggered beside
 * it (`triggerSound`): the gun sends each child bundle message 0 once a round
 * and the bundle triggers every patch of its own script on it (ledger
 * SND-34), on the bundle's one clock (SND-33). Every sounding bundle on a
 * gun in the five trees binds `Common/Sounds/shells.ssc`: one casing of
 * twelve, 0.07 s after the round, gone at 10 m. It sounds whether or not the
 * library holds the bundle's picture.
 */
function playMuzzleBundles(guns, group, muzzle, view, pullFlash = true) {
  const bundles = group.bundles;
  if (!bundles?.length) return;
  const player = guns.effects;
  const library = player?.library;
  for (const bundle of bundles) {
    bundle.live = !!library && library.has(bundle.name)
      && (player.hosts ? player.hosts(bundle.node) : inScene(bundle.node, player.scene));
    if (bundle.muzzle ? bundle.muzzle !== muzzle : !pullFlash) continue;
    player?.triggerSound?.(bundle.name, bundle.node, bundle);
    if (!bundle.live) continue;
    // One options record per bundle, built on its first shot and reused:
    // `pooled` hands the run back to the player's pool when it ends, so a
    // held trigger allocates nothing per round on this path.
    const options = bundle.play ??= {
      attach: { object: bundle.node, velocity: () => group.platformVelocity?.() ?? null },
      view,
      silent: true,
      pooled: true,
    };
    options.view = view;
    player.play(bundle.name, options);
  }
}

/** Whether `node` hangs under `scene`. */
function inScene(node, scene) {
  let n = node;
  while (n.parent) n = n.parent;
  return n === scene;
}

/** The round half of `fireBarrel`: the barrel's kick and what leaves it. */
function fireRound(guns, group, muzzle, barrel) {
  // The kick's countdown, `3.14 / recoilSpeed` (`FireArms::Fire` `0x0828a209`,
  // ledger GUN-12); `gun-cycle.js` `poseRecoil` walks it down.
  if (group.recoil != null) group.recoil = recoilSpan(group.stats.recoil);
  const tracer = group.stats.tracer;
  const tracerRound = tracer
    ? group.shots % Math.max(tracer.interval, 1) === 0
    : false;
  const projectile = group.stats.projectile;
  const spec = projectile && typeof projectile === 'object' ? projectile : null;
  // A round that is a vehicle (FA-29): `fireBarrel` 0x0828aba0 has the game
  // spawn the PlayerControlObject at the barrel and moves the firer into
  // it. The page's own answer (`rocket-ride.js`) takes it when it can stand
  // one for this firer; otherwise the round flies as the body it is drawn as.
  if (spec?.vehicle === true && guns.onVehicleRound) {
    const velocity = muzzleVelocity(guns, muzzle, group, releaseSpeed(group.stats),
                                    new THREE.Vector3(), barrel);
    if (guns.onVehicleRound(group, spec, {
      position: _origin.clone(), quaternion: _aim.clone(), velocity,
    })) return;
  }
  if (spec && (spec.kind === 'shell' || spec.kind === 'rocket')
      && group.projectileMesh) {
    spawnProjectile(guns, muzzle, group, spec, barrel);
  } else if (spec?.depots?.length || spec?.spawners?.length) {
    // A round that carries a SupplyDepot (FHSW's fire extinguisher: an
    // `invisible 1` body at `velocity 0`, `dieAfterColl 0`) is a body that
    // falls, comes to rest and lives its `timeToLive`, drawing nothing. It
    // flies as a shell does with an empty body, so its depot has somewhere
    // to stand for as long as it lives (`guns.onRoundDepots`). One that
    // carries an ObjectSpawner flies the same way, and its spawner rides it
    // (`guns.onRoundSpawners`): FH's mobile guns' deploy round lies where it
    // fell for five seconds and stands the static gun at four.
    spawnProjectile(guns, muzzle, group, spec, barrel);
  } else if (spec && spec.kind === 'bullet') {
    // GUN-12 (V-R2's GUN-10): rifle projectiles are `invisible 1` — retail draws no
    // body. Tracer rounds still get the bright TLight streak. Every other
    // round still needs a ballistic in `tracers` so `sweep` / `impact`
    // run: hand weapons declare no tracer interval, so dropping the dim
    // stand-in without a hidden hit-test round killed every surface FX.
    // Remaster mode draws every round as a line of light (`everyRound`):
    // the rounds between a gun's tracers and a hand weapon's rounds, which
    // retail leaves invisible. Only the look: the round flies, falls and
    // lives as its own projectile, not as the gun's tracer template.
    const lit = !tracerRound && !!globalThis.bfRemasterHooks?.tracer?.everyRound;
    spawnTracer(guns, muzzle, group, !!tracerRound, barrel, lit);
    if (!tracerRound && !lit) {
      const tracer = guns.tracers[guns.tracers.length - 1];
      if (tracer) tracer.mesh.visible = false;
    }
  } else if (group.stats.velocity > 0) {
    // Stale GLB (`projectile` is a bare template name, or the drawn body
    // failed to bake): the old streak per round.
    spawnTracer(guns, muzzle, group, tracerRound, barrel);
  }
}

/**
 * The velocity a round leaves `muzzle` with, in world space.
 *
 * A muzzle node's forward is the gun's forward: Refractor +Z, glTF -Z —
 * wing-gun convergence is already in the node's rotation. The platform's own
 * velocity rides on top, which is the whole difference between a gun bolted
 * to the ground and one bolted to a fighter: fired forward the rounds pull
 * away at the muzzle velocity but cross the ground faster, and fired while
 * yawing they visibly trail the nose.
 *
 * The platform's velocity is added unscaled even when `speedScale` is not 1,
 * because the world around it still runs at real time — but the two do not
 * really mix, and a caller supplying a platform velocity should be firing at
 * the real muzzle velocity too.
 *
 * A group with `aimRay` skips the muzzle transform entirely: the round
 * leaves the caller's origin along the caller's direction, which for a hand
 * weapon is the eye down the camera axis — `fireInCameraDof 1`, the reason
 * a BF1942 rifle hits what the crosshair covers regardless of where the
 * viewmodel's barrel points — and for a vehicle's coaxial or pintle MG the
 * seat camera's, which is handed the barrel so its own offset rides along
 * (`gun-groups.js` `cameraLaunch`). The deviation cone (`deviate`) then
 * pushes the round off that line, on either path: a hand weapon's own
 * (`spreadDeg`), else a seat gun's, which `guns.coneOf` answers per barrel
 * (`seat-cone.js`: the FireArms' stored total, DEV-11 and DEV-12, and a
 * bot's fixed point of it, AI-145). A human's two draws come off
 * `guns.inputDiceOf` where it answers (a page on a real server: the point of
 * the input index the server will run the round's tick at, DEV-14), else off
 * `guns.rand`. A ray that carries its `frame` (the
 * seat camera turned by the barrel) is drawn on that frame's own up and
 * right, so a hull's roll turns the square with it.
 */
function muzzleVelocity(guns, muzzle, group, speed, out, barrel = 0) {
  const ray = group.aimRay?.(muzzle);
  if (ray) {
    _origin.set(ray.origin.x, ray.origin.y, ray.origin.z);
    out.set(ray.dir.x, ray.dir.y, ray.dir.z).normalize();
  } else {
    barrelLaunch(muzzle, group.stats?.projectilePosition, _origin, _aim);
    out.set(0, 0, -1).applyQuaternion(_aim);
  }
  const frame = ray ? (ray.frame ?? null) : _aim;
  if (group.spreadDeg) {
    const spread = group.spreadDeg() || 0;
    if (spread > 0) deviate(guns.inputDiceOf?.(group, barrel) ?? guns, out, spread, frame);
  } else {
    const cone = guns.coneOf?.(group, barrel);
    if (cone?.total > 0) deviate(cone.dice ?? guns.inputDiceOf?.(group, barrel) ?? guns, out, cone.total, frame);
  }
  // On the ray path `_aim` still has to say which way the round points — a
  // bazooka's drawn rocket takes its first-frame orientation from it — and
  // it is taken after the deviation so the rocket points where it is going.
  if (ray) _aim.setFromUnitVectors(_minusZ, _direction.copy(out).normalize());
  _launchDir.copy(out).normalize();
  out.multiplyScalar(speed);
  // `addRootSpeed` (default 1): `fireBarrel` adds the root's velocity and
  // then takes `2 / g_simulationFps` of gravity back off its y (lnxded
  // 0x0828b386..0x0828b3c4, ledger FA-23), which is the resting contact's
  // `2 g dt` a body on the ground carries into it (PHY-34): a grenade
  // thrown standing leaves level, not 0.98 m/s down. Both only while the
  // template's byte is 1 (`cmpb $0x1,0x290` at 0x0828b30d): a weapon that
  // writes `addRootSpeed 0`, as every vanilla rifle, pistol and MG does,
  // fires its round at the muzzle velocity alone (`group.addRootSpeed`,
  // hand-weapon.js).
  const platform = group.addRootSpeed === false ? null : group.platformVelocity?.();
  if (platform) {
    out.add(platform);
    out.y += ROOT_SPEED_LIFT;
  }
  return out;
}

const _launchOffset = new THREE.Vector3();
const _muzzleAt = new THREE.Vector3();

/**
 * Where a gun that fires from its own transform puts the round, and which way
 * it points (ledger XHIT-16, lnxded `FireArms::fireBarrel` 0x0828aba0, the sum
 * at 0x0828b093): the
 * FireArms' position plus `projectilePosition + barrel.position` on the rows
 * of the barrel's own turn times the FireArms' frame, down that turned
 * frame's forward.
 *
 * A muzzle node is the barrel: a child of the FireArms node at the barrel's
 * offset, turned by its `addFireArmsPosition` rotation (`assemble.py`
 * `_fire_arms`). A gun that declares no barrels has one muzzle at its
 * `projectilePosition`, unturned, and `offset` is null. A gun that declares
 * both carries `projectilePosition` beside its barrels (`fireArms.
 * projectilePosition`, glTF axes), and the page dropped it until 2026-10-28:
 * FHSW's ship guns hang their round selector's FireArms 25 m under the drawn
 * barrel and lift the round back to it with `projectilePosition 0/26/1`, so
 * the Hamakaze's chosen round left 26 m under its gun and every round of
 * vanilla's Yamato main battery 14 m behind its muzzle.
 *
 * `outQuat` is the muzzle's world rotation (the turned frame), `outPos` the
 * launch point. A muzzle that is not a FireArms' child (a gun with no muzzle
 * nodes fires from the FireArms node itself) launches from where it is.
 */
export function barrelLaunch(muzzle, offset, outPos, outQuat) {
  muzzle.updateWorldMatrix(true, false);
  muzzle.getWorldQuaternion(outQuat);
  const gun = muzzle.parent;
  if (!gun?.userData?.fireArms) {
    return muzzle.getWorldPosition(outPos);
  }
  outPos.setFromMatrixPosition(gun.matrixWorld);
  _launchOffset.copy(muzzle.position);
  if (offset) {
    _launchOffset.x += offset[0];
    _launchOffset.y += offset[1];
    _launchOffset.z += offset[2];
  }
  _launchOffset.multiplyScalar(gun.matrixWorld.getMaxScaleOnAxis()).applyQuaternion(outQuat);
  return outPos.add(_launchOffset);
}

/** `-(2 / 30) x gravity`: what `fireBarrel` adds to a root-speed round's y. */
export const ROOT_SPEED_LIFT = -(2 / 30) * GRAVITY;

/** Below this total the engine draws no deviation at all (DEV-9). */
export const DEVIATION_FLOOR = 0.01;

/**
 * Push the unit direction `dir` off its line by a deviation cone of `total`,
 * the engine's way (ledger DEV-9, lnxded `FireArms::fireBarrel` `0x0828aba0`).
 *
 * The engine does not turn the round. It adds a lateral velocity of
 * `u * total * velocity / 100` along each of the launch frame's up and right
 * axes, `u` drawn uniform in (-1, +1] for each, on top of the forward
 * `velocity`. So `total` is in hundredths of a radian (0.573 degrees), not
 * degrees, and the pattern is a square, not a disc: a cone of 1 reaches
 * 0.573 degrees on each axis and 0.81 degrees in a corner, where the disc
 * this replaced reached a whole degree in every direction (1.75 times the
 * engine's reach on each axis). Below a total of 0.01 no draw is made.
 *
 * `dir` is left the length the engine leaves it, `sqrt(1 + u1^2 + u2^2)` in
 * units of the forward speed, so a deviated round is fractionally faster, as
 * it is in the game. `frame` is the launch frame (a muzzle's world
 * quaternion, glTF +X right and +Y up); a camera-launched round has none, and
 * its frame is built from the line and world up, which is the camera's for a
 * camera that does not roll. Both draws come from `guns.rand`, the same
 * authority the flash roll answers to; the engine seeds its own from the tick
 * and the barrel, which is why two barrels of one pull differ. Exported for
 * the bots' rounds (bot-deviation.js), whose draws are a fixed point.
 */
export function deviate(guns, dir, total, frame) {
  if (!(total > DEVIATION_FLOOR)) return dir;
  if (frame) {
    _spreadU.set(1, 0, 0).applyQuaternion(frame);
    _spreadV.set(0, 1, 0).applyQuaternion(frame);
  } else {
    // Right and up around the line of fire, as a camera that does not roll
    // has them: right = dir x up (+X looking down -Z), up = right x dir. The
    // up reference flips to +X when the shot is near-vertical, where up and
    // dir would be parallel and the cross product degenerate. Until
    // 2026-10-24 this took up x dir, the shooter's LEFT, which no random
    // draw could show; a fixed point (DEV-14, AI-145) lands on the mirror.
    _spreadU.set(0, 1, 0);
    if (Math.abs(dir.y) > 0.99) _spreadU.set(1, 0, 0);
    _spreadU.crossVectors(dir, _spreadU).normalize();
    _spreadV.crossVectors(_spreadU, dir);
  }
  const reach = total / 100;
  // The first draw goes on the frame's up row, the second on its right row.
  const up = (2 * guns.rand() - 1) * reach;
  const right = (2 * guns.rand() - 1) * reach;
  return dir.addScaledVector(_spreadV, up).addScaledVector(_spreadU, right);
}

function displaySpeed(guns, group, velocity) {
  return velocity > PROJECTILE_SCALE_CUTOFF ? velocity * group.speedScale : velocity;
}

/**
 * The `gravityModifier` of what a tracer-path round really is.
 *
 * A bright round is the tracer template in flight, so it falls by the
 * tracer's own word: the glb's `fireArms.tracer.gravity` (written resolved,
 * IMP-7's 1.0 when undeclared), else the tracer's row in the damage table,
 * whose `gravity` is the declared word and whose absence in a fresh row
 * (one that carries `hasOnTimeEffect`) is 1.0. Assets too old for either keep
 * the straight streak they always had, which is right for retail's
 * `Tracer_Projectile` (`gravityModifier 0.0`).
 *
 * Every other round is the gun's own projectile: a
 * bullet "kind" is only the exporter's word for an invisible round, and an
 * invisible round falls like any other — Desert Combat's 25 mm at 0.2, the
 * CBU-87's submunitions and Secret Weapons' thrown knives (neither declares a
 * modifier) at 1.0. Retail's rifle and machine-gun rounds all declare 0 and
 * stay flat. A stale glb whose projectile is a bare template name has no
 * data at all and flies flat as before.
 */
function tracerGravity(guns, group, bright) {
  if (bright) {
    const tracer = group.stats.tracer;
    if (typeof tracer?.gravity === 'number') return tracer.gravity;
    const row = tracer?.template ? guns.projectileEntry?.(tracer) : null;
    if (typeof row?.hasOnTimeEffect === 'boolean') return row.gravity ?? 1;
    return 0;
  }
  const spec = group.stats.projectile;
  return spec && typeof spec === 'object' ? (spec.gravity ?? 1) : 0;
}

/**
 * Remaster mode's streak for a gun that bakes none (every hand weapon): the
 * shape of vanilla's `TLight_m1`, a 0.0061 m spike with its head at the
 * origin and a 1 m tail down the glb's +Z, in the fallback streak's colour.
 * One template for every such gun; `tracerClone` gives each round its own
 * glowing copy.
 */
let litTemplate = null;
const LIT_WIDTH = 0.0061;
function litStreak() {
  if (litTemplate) return litTemplate;
  const geometry = new THREE.ConeGeometry(LIT_WIDTH / 2, 1, 6, 1, true);
  geometry.rotateX(Math.PI / 2);     // tip to +Z
  geometry.translate(0, 0, 0.5);     // head at the origin, tail 1 m behind
  litTemplate = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
    color: 0xffd9a0, transparent: true, opacity: 0.9,
    blending: THREE.AdditiveBlending, depthWrite: false,
  }));
  return litTemplate;
}

function spawnTracer(guns, muzzle, group, bright, barrel = 0, lit = false) {
  // The engine's own default when the gun declares no `velocity` (FA-3).
  const authored = releaseSpeed(group.stats);
  const speed = displaySpeed(guns, group, authored);
  // The velocity is the round's own for as long as it flies, so it is a
  // real allocation per shot; the unit direction is only needed to point
  // the streak and lives in scratch.
  const velocity = muzzleVelocity(guns, muzzle, group, speed, new THREE.Vector3(), barrel);
  const direction = _direction.copy(velocity).normalize();
  // What the engine draws for a tracer round is the authored mesh stretched
  // in place (ledger TRC-1..TRC-3, BF1942.exe `Projectile::handleUpdate`
  // 0x00542870): every update, scale = (10, 10, |v| / tracerScaler) about the
  // mesh's own origin along its own axes, no translation. `tracerScaler` is
  // a DIVISOR of the round's speed, not a multiplier of the mesh. Vanilla's
  // `TLight_m1` (head at the origin, 1 m tail) at 400 m/s over `tracerScaler
  // 50` is an 8 m tail 0.06 m across; EoD's `Tracer_Projectile20mm` draws
  // `tracklight_m1`, a mesh CENTRED on its origin (z -1.55..+1.55), at
  // 1000 m/s over 60: 51.7 m long, half of it ahead of the round and half
  // behind, 0.21 m wide. Reading the scaler as a uniform mesh multiplier
  // drew that one 186 m long and 1.3 m wide, starting 93 m behind the
  // muzzle, through the pilot's camera.
  //
  // A 50 m streak leaving a model on a turntable runs off the stage, so the
  // browser keeps its 1..4 m stand-in there (`tracerLength` 'fixed') and the
  // world path takes the data. An asset baked before the scaler was exported
  // keeps the vanilla 50.
  const scaler = group.stats.tracer?.scaler ?? 50;
  const data = group.tracerLength === 'data';
  // The engine's Z scale uses the round's own speed; the browser may slow the
  // round for legibility (`speedScale`), but the streak is sized by what the
  // engine would draw, so `authored` is the speed here.
  const engineLength = authored > 0 && scaler > 0 ? authored / scaler : 1;
  let mesh;
  let pool;
  let lengthScale = 0;   // non-zero only for the baked streak: its local-Z scale
  let acrossScale = 0;   // the baked streak's X/Y scale (TRC-1: 10)
  let width = group.tracerWidth;
  let tail = group.tracerTail ?? 0;
  if (lit) {
    // Remaster mode's every-round streak: the gun's own baked streak when it
    // has one, else the TLight-shaped stand-in, always at the engine's
    // length for the round's speed (a hand weapon's groups are collected
    // with the turntable's 'fixed' length).
    const template = group.tracerMesh ?? litStreak();
    pool = group.tracerMesh ? group.tracerMeshPool : (group.litStreakPool ??= []);
    mesh = pool.pop() || tracerClone(template);
    mesh.visible = true;
    if (!group.tracerMesh) { width = LIT_WIDTH; tail = 1; }
    lengthScale = Math.max(engineLength, 1e-3) * (globalThis.bfRemasterHooks?.tracer?.stretch ?? 1);
    acrossScale = 10;
    mesh.scale.set(acrossScale, acrossScale, tail > 0 ? 1e-3 : lengthScale);
    mesh.position.copy(_origin);
    mesh.lookAt(_aimBack.copy(mesh.position).sub(direction));
  } else if (group.tracerMesh && bright) {
    // The real streak, scaled the engine's way. Its origin is the round
    // (TRC-2), wherever the authored geometry sits around it: `TLight_m1`
    // trails, `tracklight_m1` straddles. The glb's forward is -Z (the
    // exporter's Z mirror: TLight_m1's tail, authored at Refractor -Z, sits
    // at +Z in the glb), so the node's -Z goes down the line of flight and
    // the tail lands behind the round. `Object3D.lookAt` points a plain
    // object's +Z at its target, so the target is a step BACK along the
    // flight: aimed at a step ahead, the tail led the round by its whole
    // length (a Spitfire's by 8 m, the old uniform x50 by 50 m).
    pool = group.tracerMeshPool;
    mesh = pool.pop() || tracerClone(group.tracerMesh);
    mesh.visible = true;
    if (data) {
      // Remaster mode draws the tail longer than the engine's (`stretch`).
      lengthScale = Math.max(engineLength, 1e-3) * (globalThis.bfRemasterHooks?.tracer?.stretch ?? 1);
      acrossScale = 10;
    } else {
      lengthScale = acrossScale = Math.max(scaler * 0.04, 1);
    }
    // `advance` then widens the cross-section if the streak would otherwise
    // fall under TRACER_MIN_SCREEN_PX.
    // Born with no tail: it grows out of the muzzle as the round flies
    // (`advanceTracers`, `drawnLength`).
    mesh.scale.set(acrossScale, acrossScale, group.tracerTail > 0 ? 1e-3 : lengthScale);
    mesh.position.copy(_origin);
    mesh.lookAt(_aimBack.copy(mesh.position).sub(direction));
  } else {
    const length = data
      ? Math.max(engineLength, 1)
      : Math.min(Math.max(scaler * 0.04, 1), 4);
    mesh = guns.tracerPool.pop() || new THREE.Mesh(tracerGeometry, tracerMaterial);
    mesh.visible = true;   // recycled meshes are parked hidden
    mesh.material = bright ? tracerMaterial : shellMaterial;
    mesh.scale.set(1, 1, length);
    // Drawn centred, so its head -- the round, where `lead` below says the
    // hit test is -- is half a length ahead of `mesh.position`. It goes BEHIND
    // the launch point, as the baked streak's tail does, so the round starts
    // where it leaves. Centred AHEAD of it, the round started a whole length
    // out: at a seat's data length every round between tracers was tested
    // from 50 m, and a coax burst could not meet a soldier nearer than that
    // with anything but its tracers.
    mesh.position.copy(_origin).addScaledVector(direction, -length / 2);
    mesh.lookAt(_aimBack.copy(mesh.position).add(direction));
    pool = guns.tracerPool;
  }
  adopt(guns, mesh);
  // Remaster mode: a round fired from the eye (`aimRay`: every hand weapon,
  // a seat's camera-fired MG) leaves along the line of sight, so its streak
  // pointed straight away from the shooter and the player saw none of their
  // own. Its head stays on the round; its tail is drawn on a line that
  // leaves the muzzle and closes onto the round's own over `fromMuzzle`
  // metres (`advanceTracers`), so the streak reads from the gun to the
  // crosshair. The round flies and strikes on the line it was fired on.
  let vis = null;
  const fromMuzzle = globalThis.bfRemasterHooks?.tracer?.fromMuzzle ?? 0;
  if (fromMuzzle > 0 && lengthScale > 0 && (lit || bright) && group.aimRay && muzzle?.getWorldPosition) {
    muzzle.getWorldPosition(_muzzleAt);
    // A first-person rig is drawn with its own field of view: the muzzle as
    // it appears on screen is the point at the same depth under the same
    // screen position through the world's camera.
    const view = group.viewCamera;
    const eye = guns.camera;
    if (view?.isPerspectiveCamera && eye?.isPerspectiveCamera && view.fov !== eye.fov) {
      _muzzleAt.applyMatrix4(view.matrixWorldInverse);
      const k = Math.tan(eye.fov * Math.PI / 360) / Math.tan(view.fov * Math.PI / 360);
      _muzzleAt.x *= k;
      _muzzleAt.y *= k;
      _muzzleAt.applyMatrix4(eye.matrixWorld);
    }
    _muzzleAt.sub(_origin);
    // The tail held on the muzzle for `hold` seconds, then onto the round's
    // line over `fade` (projectile-flight.js `bendFromMuzzle`). Closed over
    // `fromMuzzle` metres, a seat's Browning round (900 m/s, 30 m a frame)
    // had its line from the barrel for one frame, the one its muzzle flash
    // covers: the M3A1's gunner on Wake saw no rounds at all (2026-11-15).
    if (_muzzleAt.lengthSq() < 4) {
      const t = globalThis.bfRemasterHooks?.tracer ?? {};
      vis = { offset: _muzzleAt.clone(), at: _muzzleAt.clone().add(_origin), over: fromMuzzle,
              hold: t.hold ?? 0.08, fade: t.fade ?? 0.12 };
    }
  }
  const tracer = {
    vis,
    mesh,
    pool,
    group,
    // Who fired it and the template it names, fixed now (`guns.stampOf`).
    stamp: guns.stampOf?.(group) ?? null,
    lengthScale,
    acrossScale,
    width,
    tail,
    bright,
    lit,
    velocity,
    gravity: tracerGravity(guns, group, bright),
    // The square of the display scale, for the same reason a shell's g is
    // scaled (see `spawnProjectile`): a round slowed for legibility must bend
    // by the same shape. 1 on the map page.
    gravityScale: authored > 0 ? (speed / authored) ** 2 : 1,
    // Distance from the drawn mesh's origin to the round it stands for. The
    // baked streak's head *is* its origin; the stand-in cylinder is drawn
    // centred, so its round is half a length ahead of `mesh.position`.
    lead: lengthScale ? 0 : (mesh.scale.z || 0) / 2,
    // How long the streak lives. `fixed` is the turntable policy — a tracer
    // stays on screen about 1.5 s or 250 m, tuned against rounds already
    // slowed to 15% — and stays the model browser's default. `data` is the
    // round's own declared `timeToLive`: a `CorsairProjectile` lives 1.5 s
    // and the `Tracer_Projectile` that replaces every third round lives 3,
    // and the tracer is the object actually in flight, so it is the one
    // whose clock runs. A round that declares none lives the engine's
    // constructor draw, 0 to 3 s per round (`defaultTimeToLive`, PROX-10),
    // from the page's own dice.
    ttl: group.roundLifetime === 'data'
      ? ((bright ? group.stats.tracer?.timeToLive : null)
         ?? group.stats.projectile?.timeToLive
         ?? defaultTimeToLive(guns.rand ?? Math.random))
      : TRACER_MAX_AGE,
    maxRange: group.maxRange,
    age: 0,
    travelled: 0,
    // Where the round left: `FireArms::fireBarrel`'s `Projectile+0x134`,
    // the point a hit's damage arc looks at (ledger HFD-4).
    origin: [_origin.x, _origin.y, _origin.z],
  };
  guns.tracers.push(tracer);
  // The Range needs the launch even if the round is recycled this tick.
  // _launchDir is scratch: the observer must copy it before returning.
  guns.onLaunch?.(tracer, _launchDir);
  // The round's own script, its passing crack (ledger SND-19, SND-37), for a
  // round someone else fired: the page hands it to `passing-rounds.js`, which
  // flies a point down its line for as long as it lives. A drawn shell carries
  // its script on its body (`spawnProjectile`); a bullet is a tracer, so it
  // goes here. `land()` on the handle ends it where the tracer strikes.
  if (group.replay && guns.onBullet) {
    const ttl = tracer.ttl;
    tracer.passing = guns.onBullet(group, tracer.origin, velocity, ttl) || null;
  }
}

/**
 * A pooled copy of the baked streak with materials of its own, so
 * `advanceTracers` can dim one round without dimming the gun's others. Each
 * material's authored opacity is kept on `userData.tracerFade` as the ceiling
 * the fade scales.
 */
function tracerClone(template) {
  const mesh = template.clone();
  const fade = [];
  mesh.traverse(part => {
    if (!part.isMesh) return;
    part.material = Array.isArray(part.material)
      ? part.material.map(m => m.clone())
      : part.material.clone();
    for (const material of [part.material].flat()) {
      material.transparent = true;
      // Remaster mode: a round's own copy of the streak glows as the gun's
      // template does (a clone does not carry the template's glow).
      globalThis.bfRemasterHooks?.tracer?.glow(material);
      fade.push({ material, opacity: material.opacity });
    }
  });
  mesh.userData.tracerFade = fade;
  return mesh;
}

/**
 * This round's `timeToLive`, drawn the way the engine draws it.
 *
 * `Projectile::activate` (lnxded 0x0831e120) samples the template's CRD per
 * round (`Random::getContinuousRandom`) and posts the expiry message at that
 * delay; `handleMessage` (0x0831e8f0) then detonates a `hasOnTimeEffect`
 * round and quietly recycles any other. The baked block keeps only the CRD's
 * first number, so without the table's full CRD every AA shell burst at
 * exactly 0.8 s, 240 m out, the "same distance every time" of the report.
 * With it the AA gun's `CRD_UNIFORM/0.8/1.4/0` spreads them over 240-420 m.
 */
/**
 * What this round does when its `timeToLive` runs out: true to burst, false
 * to vanish, null when the assets are too old to say.
 *
 * `Projectile::handleMessage` (lnxded `0x0831e8f0`) answers the expiry message
 * with `detonate` (the end-of-life burst, HP-9d) only when the template sets
 * `hasOnTimeEffect` (`+0x1a5`, 0 from the constructor at `0x0831f9ec`), and
 * with a silent `resetProjectile` otherwise (ledger PROX-7). Retail sets it on
 * the grenades, the pack, the landmine and the flak shells; Desert Combat
 * writes 0 on the Shilka's shell, whose proximity fuse it took out. The tank
 * shells and every other round that hits things never set it.
 *
 * The damage table's row carries the word for every round
 * (`extract_map.py` `projectile_materials`), and a fresh glb's damage block
 * carries it when declared. With neither, the round keeps the old rule.
 */
function onTimeEffectOf(spec, entry) {
  const baked = spec?.damage?.hasOnTimeEffect;
  if (typeof baked === 'boolean') return baked;
  return typeof entry?.hasOnTimeEffect === 'boolean' ? entry.hasOnTimeEffect : null;
}

function launchTimeToLive(guns, spec, entry) {
  if (Array.isArray(entry?.timeToLive)) {
    const drawn = sampleCrd(entry.timeToLive, guns.rand);
    if (drawn > 0) return drawn;
  }
  return spec.timeToLive;
}

const _boxPart = new THREE.Box3();
const _boxAll = new THREE.Box3();
const _boxRest = new THREE.Matrix4();

/**
 * The drawn body's geometry box, `[DX, DY, DZ]` in the round's own frame (the
 * frame whose -Z is the nose), measured once per group and cached on it.
 *
 * The baked `<gun> projectile` node's own rotation is part of that frame — a
 * rotated body flies inside an identity container (`spawnProjectile`) — and its
 * translation is not, so the box is taken through the node's rotation alone.
 * Null when there is no body to measure.
 */
function bodyBox(group) {
  if (group.dragBox !== undefined) return group.dragBox;
  const root = group.projectileMesh;
  let box = null;
  if (root) {
    root.updateMatrixWorld(true);
    // World -> the node's own frame, then the node's own rotation back on.
    _boxRest.copy(root.matrixWorld).invert()
      .premultiply(new THREE.Matrix4().makeRotationFromQuaternion(root.quaternion));
    _boxAll.makeEmpty();
    root.traverse(part => {
      if (!part.isMesh || !part.geometry) return;
      if (!part.geometry.boundingBox) part.geometry.computeBoundingBox();
      _boxPart.copy(part.geometry.boundingBox)
        .applyMatrix4(part.matrixWorld).applyMatrix4(_boxRest);
      _boxAll.union(_boxPart);
    });
    if (!_boxAll.isEmpty()) {
      box = [_boxAll.max.x - _boxAll.min.x, _boxAll.max.y - _boxAll.min.y,
             _boxAll.max.z - _boxAll.min.z];
    }
  }
  group.dragBox = box;
  return box;
}

/** The flattened forward of a launch attitude, or world -Z when it points
 *  straight up or down. */
function launchHeading(quaternion) {
  const v = new THREE.Vector3(0, 0, -1).applyQuaternion(quaternion);
  v.y = 0;
  return v.lengthSq() > 1e-8 ? v.normalize() : v.set(0, 0, -1);
}

function spawnProjectile(guns, muzzle, group, spec, barrel = 0) {
  // `releaseSpeed` is `velocity ?? 200`, not `velocity || 100`. Every one of
  // the thirteen vanilla aircraft racks declares `velocity 0`, which is a real
  // authored value meaning "the round leaves at no speed of its own"; `||`
  // read it as absent and launched a released bomb forward at 100 m/s
  // (ledger BOMB-8). At zero the muzzle transform contributes nothing and
  // `muzzleVelocity` returns `group.platformVelocity` alone — the aircraft's
  // own motion, which is the whole of a bomb release.
  const authored = releaseSpeed(group.stats);
  const speed = displaySpeed(guns, group, authored);
  const velocity = muzzleVelocity(guns, muzzle, group, speed, new THREE.Vector3(), barrel);
  let mesh = group.projectilePool.pop();
  if (!mesh && !group.projectileMesh) {
    // A round that draws nothing (`invisible 1`) but carries a depot.
    mesh = new THREE.Group();
  } else if (!mesh) {
    if (group.projectileMesh.quaternion &&
        (Math.abs(group.projectileMesh.quaternion.x) > 1e-4 ||
         Math.abs(group.projectileMesh.quaternion.y) > 1e-4 ||
         Math.abs(group.projectileMesh.quaternion.z) > 1e-4 ||
         Math.abs(group.projectileMesh.quaternion.w - 1) > 1e-4)) {
      const container = new THREE.Group();
      const inner = group.projectileMesh.clone();
      inner.position.set(0, 0, 0);
      inner.visible = true;
      container.add(inner);
      mesh = container;
    } else {
      mesh = group.projectileMesh.clone();
    }
  }
  // Remaster mode: a round cloned out of the hand rig leaves the hand with
  // the rig's first-person materials; in the world it takes the world's.
  globalThis.bfRemasterHooks?.materials?.worldMaterials?.(mesh);
  mesh.visible = true;
  mesh.traverse(o => { o.visible = true; });
  mesh.scale.setScalar(1);
  mesh.position.copy(_origin);
  // The baked body was Z-mirrored like every vehicle mesh, so its nose
  // points down -Z — the muzzle's own forward.
  mesh.quaternion.copy(_aim);
  adopt(guns, mesh);
  // A **fuse** round (HP-9d, HP-9e): end-of-life explosion, no impact
  // explosion, and — the condition that is easy to drop — it survives
  // contact. Vanilla's are exactly the two grenades, the explosives pack and
  // the landmine; the three flak shells pass the first two and fail the
  // third. Contact must neither detonate a fuse round nor end it, or its
  // only blast is deleted and a grenade thrown into the open does nothing at
  // all, which is what this viewer did until now. `isFuseRound` in
  // `effects-core.js` carries the rule and the addresses.
  const fuse = isFuseRound(spec?.damage);
  // Whether it comes to REST where it lands is the wider question, and the
  // engine's answer is HP-9e alone: neither `dieAfterColl` nor
  // `hasCollisionEffect`. A smoke grenade (Desert Combat's, Eve of
  // Destruction's four) is such a round with no blast at all — `radius 0` —
  // and its smoke is the `startEffectTemplate` riding it, so ending it at
  // the first touch, as the fuse rule did, stopped the smoke with it.
  // `restsOnContact` carries the rule, and why a point body is left out.
  const rests = restsOnContact(spec?.damage, spec?.hasPointPhysics);
  const entry = guns.projectileEntry(spec);
  const shot = {
    mesh,
    group,
    // Who fired it and the template its kill names, fixed at the barrel as
    // `FireArms::fireBarrel` writes `Projectile+0x140` (ledger KILLSTAMP-1):
    // `guns.stampOf`, `{ firer, weapon }`, or null.
    stamp: guns.stampOf?.(group) ?? null,
    velocity,
    // The line the gun aimed down, unit, before the firer's own velocity was
    // added (`addRootSpeed`): what a recorded shot's `d` is. The replay's
    // round cam matches a round to its shot by it (replay-roundcam.js
    // `claim`): a slow round's velocity is far off its aim when the firer
    // moves, the Flettner's 60 m/s rocket from a 25 m/s helicopter by 8
    // degrees (T-0014.3).
    aimDir: _launchDir.clone(),
    kind: spec.kind,
    // Every round falls by its own `gravityModifier`, and a round that
    // declares none falls at 1.0: the `ProjectileTemplate` constructor writes
    // 1.0 and the physics body, not the round, integrates it (ledger IMP-7).
    // The kind is the exporter's guess at what to draw and says nothing about
    // physics. Reading "rocket" as "flies flat" left the four artillery rockets
    // that declare no modifier (vanilla's Katyusha, Desert Combat's MLRS,
    // BM-21 and SCUD-B) climbing for their whole `timeToLive`; the rockets
    // that do fly flat (Hydra, Hellfire, the AIM-9 and the rest) say so with
    // `gravityModifier 0`, and still do.
    gravity: spec.gravity ?? 1,
    // `speedScale` slows a fast round for legibility, and a round slowed in
    // speed alone is not slowed in *time*: it spends 1/scale as long over
    // every metre, so a full-strength g bends its path by 1/scale^2 more than
    // the engine bends it. Scaling g by the square is what makes the slowed
    // round draw the same shape as the real one, just later. 1 wherever the
    // round flies at its authored speed, which is every round on the map page
    // (`speedScale: 1`) and every round under the browser's 150 m/s cutoff —
    // so this is inert for tank guns and live only for the five naval guns
    // fast enough to be scaled and heavy enough to fall.
    // 1 at a zero release: there is no speed scaling to compensate for when
    // the round leaves at no speed of its own, and `0 / 0` is NaN — which
    // would have silently deleted gravity from every bomb in the game.
    gravityScale: authored > 0 ? (speed / authored) ** 2 : 1,
    // The same scale unsquared: the motor reads the round's real speed.
    timeScale: authored > 0 ? speed / authored : 1,
    // The engine's own drag law needs the body's frontal area over its mass,
    // and the radius is `getBoundingRadius` — nothing exports it, so it is
    // measured off the drawn body's geometry once per group (`collect`).
    boundingRadius: group.boundingRadius,
    // A round that declares `setHasPointPhysics 0` is a full `PhysicsNode`
    // (`SimpleObjectTemplate::setPhysicsNodeComponent` `0x081dd490`), and
    // every live `PhysicsNode` drags by the box law (PHY-4), not the point
    // body's sphere: its geometry box. That is the round's own `.sm` header
    // box, which the exporter writes as `spec.box` (`assemble.py`
    // `_geometry_box`, ledger COL-14), not the drawn body's extent; a glb baked
    // before it carried the word falls back to the drawn body, measured here
    // once per group. A round that declares nothing is a point body (the
    // `ProjectileTemplate` constructor sets the flag, collision-response.md
    // section 10).
    dragBox: spec.hasPointPhysics === false
      ? (Array.isArray(spec.box) && spec.box.length === 3 ? spec.box : bodyBox(group))
      : null,
    // The round's own motor, when it carries a `c_ETRocket` Engine
    // (`rocket-motor.js`): the rockets, and nothing else in the game.
    motors: rocketMotorsOf(spec),
    // A point body never turns, so its motor pushes along the muzzle's
    // forward for good; a full body's follows its flight path
    // (`projectile-flight.js` `pushMotors`).
    thrustAxis: null,
    // A full body whose motor and fins all sit on its centre of mass is never
    // turned (`partsOnCentre`): it keeps its launch attitude, and its fins
    // push it by the wing law from there (`projectile-flight.js`
    // `pushWings`). Null for every other round.
    attitude: null,
    wings: null,
    // Set on the first water contact a `detonateOnWaterCollision 0` round is
    // allowed to survive; from then on `TorpedoRun` replaces the ballistic
    // step. Null for everything else, which in vanilla is everything but the
    // aircraft torpedo.
    torpedo: null,
    wake: null,
    // A resting round runs its authored fuse; everything else is held to the
    // viewer's own flight ceiling. `roundTimeToLive` carries why — in short,
    // the ceiling was written when `timeToLive` only recycled a mesh, and
    // clamping an explosives pack's 240 s to 20 s now drops 12 m of real
    // splash on the player twenty seconds after he puts the charge down.
    ttl: roundTimeToLive(launchTimeToLive(guns, spec, entry), spec?.damage,
                         spec?.hasPointPhysics, guns.rand ?? Math.random),
    // Burst or vanish when that runs out (`onTimeEffectOf`, PROX-7).
    onTimeEffect: onTimeEffectOf(spec, entry),
    trail: group.trailQuad ? spec.trail : null,
    // The proximity fuse (`proximity-fuse.js`), or null: the flak shells'
    // `explodeNearEnemyDistance 10` is what bursts them on the aircraft they
    // pass rather than in the sky behind it.
    proximity: proximityFuseOf(spec, entry),
    run: null,
    age: 0,
    travelled: 0,
    // `Projectile+0x134`, as on a tracer (ledger HFD-4).
    origin: [_origin.x, _origin.y, _origin.z],
    sincePuff: 0,
    fuse,
    // Set when a fuse round has come to rest on a surface; see `advance`.
    resting: false,
    // `{ node, local }` once a sticky round has struck an object
    // (`projectile-flight.js` `followStuck`).
    stuck: null,
    // The round's authored spin, radians per second about its own X, from the
    // throwing weapon's `rotationalSpeed` — `8/0/0` on both grenades and on
    // nothing else in vanilla, which is why a thrown grenade tumbles and a
    // landmine does not. `fireBarrel` turns the template's vector into the
    // launch frame (lnxded 0x0828aff3..0x0828b05c) and hands it to the
    // round's physics node. Only a full `PhysicsNode` keeps it: its
    // `updateRotationalPhysics` turns the body by `dt * |w| * 57.2958`
    // degrees (0x08253e42..0x08253e63), so the unit is radians per second,
    // 1.3 turns a second on a grenade. `PointPhysicsNode::setRotationalSpeed`
    // (0x082568b0) is an empty function, so a point-body round never spins
    // (ledger COL-8). Both grenades declare `setHasPointPhysics 0`. The
    // vanilla vector is `8/0/0`, about the round's own X, which is all this
    // keeps.
    spin: spec?.hasPointPhysics === false
      ? (group.stats.throw?.rotationalSpeed?.[0] || 0) : 0,
    spun: 0,
    // The flattened direction of travel, kept for `layOnSurface`: a round
    // that has stopped has no velocity left to face along, and the last
    // heading it had is the one the game leaves it lying on.
    // Until it moves sideways it faces the way it left: a round dropped at
    // `velocity 0` keeps its launch heading (a `PhysicsNode` that falls
    // straight is not turned), and its children with it (FH's deploy round
    // stands the static gun the way the barrel that threw it pointed).
    heading: rests ? launchHeading(_aim) : null,
    // Whether the heading follows the flight: only for a round launched with
    // a speed of its own (`projectile-flight.js` `stepFuseRound`).
    facesTravel: authored > 0,
    // The rigid-body contact a resting round gets. The engine's four fuse
    // rounds all declare `setHasPointPhysics 0` and so take the real
    // `ResponsePhysics` path, where the restitution comes off the material
    // pair rather than out of thin air. `spec.material` is the round's own
    // `ObjectTemplate.material` — 70 for both grenades, which is the only
    // material in vanilla with an elasticity, and the whole reason a grenade
    // stops its into-surface velocity dead where a landmine keeps half.
    // A smoke grenade declares the same words and lands the same way; its
    // attached bundle keeps playing from where it lies (`shot.run`, below).
    body: rests
      ? new FuseRoundBody({
          material: contactMaterialFor(spec?.template,
                                       guns.attackerMaterial(spec)),
          materials: guns.materials,
          gravity: GRAVITY * (spec.gravity ?? 1),
          // `isSticky 1` (FHSW's Haft-Hohlladung, sticky bomb, magnetic
          // mines, sticky socks): the first object it strikes keeps it.
          sticky: !!spec?.damage?.isSticky,
        })
      : null,
  };
  // The authored trail — `e_rocketFume` riding the bazooka round as an
  // `addTemplate` child: a looping smoke emitter at 100/s whose puffs
  // inherit the rocket's 50 m/s and `drag 20` to a stop, and a motor flame
  // that burns out after a second. Attached, so the bundle's frame is the
  // round's own each frame. The single-sprite stand-in stays for GLBs and
  // pages without the library.
  if (guns.effects && spec.trailBundle && guns.effects.has(spec.trailBundle)) {
    shot.run = guns.effects.play(spec.trailBundle, {
      attach: { object: mesh, velocity: () => shot.velocity },
    });
    if (shot.run) shot.trail = null;
  }
  // The round's own script, for as long as it flies: the bazooka rocket's
  // motor (`BazookaProjectile.ssc`), which is most of what a launch sounds
  // like. The weapon's own report is a 0.37 s crack.
  shot.sound = guns.effects?.playSound?.(spec.template, mesh) ?? null;
  if (spec.depots?.length) shot.depots = guns.onRoundDepots?.(group, spec.depots, shot) ?? null;
  if (spec.spawners?.length) shot.spawners = guns.onRoundSpawners?.(group, spec.spawners, shot) ?? null;
  if (shot.motors && !shot.dragBox) {
    shot.thrustAxis = new THREE.Vector3(0, 0, -1).applyQuaternion(_aim);
  }
  if (shot.dragBox && partsOnCentre(spec)) {
    shot.attitude = _aim.clone();
    shot.wings = roundWingsOf(spec, Math.abs(GRAVITY));
    mesh.quaternion.copy(_aim);
  }
  // The kit object whose weapon made it (`hand-weapon.js` `kitLife`): the
  // round is that weapon's pool's and goes when the kit does (FA-2,
  // `gunfire.js` `releaseRounds`). Stamped now, because a weapon kept across
  // a respawn keeps its group, and the last life's rounds are the last kit's.
  if (group.kitLife) shot.kitLife = group.kitLife;
  // The weapon's pool (FA-2): a mine or a pack past `2 x magSize + 1` live
  // re-uses the oldest object, which vanishes unexploded.
  const poolSize = roundPoolSize(group.weapon, group.magSize ?? group.stats?.magazine?.size ?? group.stats?.magSize);
  if (poolSize) {
    const recycled = takePoolSlot(group.kitLife ?? group, group.weapon, poolSize, shot);
    if (recycled) guns.retireRound?.(recycled);
  }
  guns.projectiles.push(shot);
  guns.onLaunch?.(shot, shot.aimDir);
}

/**
 * How many objects a hand weapon's projectile pool holds, for the two weapons
 * whose pool is a rule of its own: `FireArms::initProjectilePool` (lnxded
 * `0x08287a80`, FA-2) compares the weapon template's name with `ExpPack`
 * (`0x86d224c`, at `0x08287b2e`) and `Landmine` (`0x86d2f8f`, at
 * `0x08287d2d`) and sizes their pool `2 x magSize + 1` (`+0x228` doubled and
 * incremented, `0x08287b44`..`0x08287b58`): vanilla's 4 a pouch is 9. Every
 * other weapon's pool is sized from fields FA-2 does not name and is not
 * built (a grenade's 3 is spent long before its fuse ends). 0 for a weapon
 * with no such pool, or no positive `magSize`. The compare is
 * `std::string::compare` and so has case; the page's names keep the data's
 * own spelling and are compared without it (INFERRED: the template's stored
 * name is the spelling the data declares).
 */
export function roundPoolSize(weapon, magSize) {
  const key = String(weapon ?? '').toLowerCase();
  if (key !== 'exppack' && key !== 'landmine') return 0;
  const size = Math.trunc(Number(magSize));
  return size > 0 ? 2 * size + 1 : 0;
}

/**
 * The next object of a weapon's pool, for `shot`: `FireArms::createProjectile`
 * (`0x0828bdb0`) takes `pool[+0x1e8]`, steps the index and wraps it at the
 * count `+0x1e4` (`0x0828bfbe`..`0x0828bfe8`), whatever that object is doing.
 * So the round laid `size` launches ago, if it is still in the world, is reset
 * and thrown again: the oldest mine vanishes, and a slot a disarm or a blast
 * freed is not looked for. Returns the round the slot held (the caller retires
 * it; one already gone is harmless), or null. `owner` keeps the pools: the
 * kit's token (`group.kitLife`), whose weapons they are, so a kit picked up
 * brings its weapons' places in the wrap; a group with no kit (a bot's) keeps
 * its own.
 */
export function takePoolSlot(owner, weapon, size, shot) {
  if (!owner || !(size > 0)) return null;
  const pools = owner.roundPools ??= new Map();
  const key = String(weapon ?? '').toLowerCase();
  let pool = pools.get(key);
  if (!pool || pool.slots.length !== size) {
    pool = { next: 0, slots: new Array(size).fill(null) };
    pools.set(key, pool);
  }
  const slot = pool.next;
  pool.next = slot + 1 >= size ? 0 : slot + 1;
  const held = pool.slots[slot];
  pool.slots[slot] = shot;
  return held && held !== shot ? held : null;
}
