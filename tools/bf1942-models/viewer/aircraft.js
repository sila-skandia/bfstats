// The aircraft flight model: the per-surface lift, thrust and rigid-body
// arithmetic the retail client runs, on top of the generic `Vehicle`. Split
// out of `flight.js`, which still re-exports it.

import * as THREE from 'three';
import { Vehicle, keyOf, axisAngle, isGearInput, multiplyAxisRotation } from './vehicle-base.js';
import { atRestPose, restQuaternion } from './rest-pose.js';
import {
  hullGeometry, inertiaGeometryBox, DEFAULT_DIFFERENTIAL, DEFAULT_TORQUE, DEFAULT_NO_PROPELLER_EFFECT_AT_SPEED,
} from './ship-spec.js';
import { floatNodesOf, floatAcceleration, GRAVITY as SIGNED_GRAVITY } from './body-float.js';

import { LIFT_ENGINE_ANGLE, VectoredEngine, clipAngleStep, engineGeometry } from './vectored-engines.js';
import {
  TICK as LAW_TICK, wheelsCarryLaw, createGroundLaw, stepSteering, applySprings, wakeOnRevs, stepRoot,
  clearAccumulators, collideWheels, settleLegs, rebase as rebaseGroundLaw,
} from './aircraft-ground-law.js';
import { spawnHoldOf } from './spawned-craft.js';
import { addFriction } from './body-friction.js';
import { HISTORY_TICKS, snapshotOf, restoreInto } from './drive-history.js';
import {
  COULOMB_GRAVITY, COULOMB_KINETIC_COEFFICIENT, COULOMB_STATIC_MULTIPLIER,
  GRIP_CONTACT, GRIP_ROLL, GRIP_ENGINE_DUMMY, GRIP_ROLL_WHEN_OCCUPIED,
} from './body-friction.js';

/** Keys `drive-history.js` leaves alone: the airframe's fixed tables. */
const HISTORY_SKIP = new Set(['spec', 'axis', 'steerAxis', 'chain', 'local', 'clock']);
/** The wire carries the Engine's registers at 0.8 of their value (NET-11). */
const ENGINE_WIRE = 1.25;
/** The root's sleep countdown (TANK-21). */
const AIR_SLEEP_TICKS = 100;

/** `addFriction`'s body for a hull contact of an airframe on the ground
 *  law: the law's accumulators and the friction mean `collideWheels` began. */
const _hullFrictionBody = {
  law: null,
  pos: null,
  get sleepiness() { return this.law.sleepiness; },
  addAcceleration(a) { this.law.acc.x += a[0]; this.law.acc.y += a[1]; this.law.acc.z += a[2]; },
  addFrictionAt(p, f) {
    const law = this.law, n = law.frictionSamples ?? 0, k = 1 / (n + 1);
    const rx = p[0] - this.pos.x, ry = p[1] - this.pos.y, rz = p[2] - this.pos.z;
    law.fr.set((law.fr.x * n + f[0]) * k, (law.fr.y * n + f[1]) * k, (law.fr.z * n + f[2]) * k);
    law.rfr.set((law.rfr.x * n + (ry * f[2] - rz * f[1])) * k,
      (law.rfr.y * n + (rz * f[0] - rx * f[2])) * k,
      (law.rfr.z * n + (rx * f[1] - ry * f[0])) * k);
    law.frictionSamples = n + 1;
  },
  wake() { if (this.law.sleepiness >= 0) this.law.sleepiness = AIR_SLEEP_TICKS; },
};

// Scratch for a seaplane's float forces (`Aircraft.bodyForces`).
const _floatArm = new THREE.Vector3(), _floatRel = new THREE.Vector3(), _floatSpin = new THREE.Vector3();
const _floatForce = new THREE.Vector3(), _floatTorque = new THREE.Vector3();

// --- flight model ----------------------------------------------------------
//
// NOT PROVISIONAL ANY MORE. Everything below is the arithmetic the retail
// client runs, read out of it function by function, driving the `.con` files'
// own per-surface numbers. There is no whole-aircraft lift slope, no commanded
// body rate, no weathervane gain and no side-drag rate: roll authority, pitch
// trim, yaw stability, aerodynamic damping and the stall all emerge from the
// surface table, which is how DICE tuned these aircraft and why the `.con`
// files contain no "roll rate" number anywhere.
//
// Addresses are the retail client catalogued in
// `features/bf1942-engine-reference` (sha256 60c9452d..., subsystem `physics`);
// `features/flyable-vehicles/flight-model.md` section 2d carries the
// reconstructions in full, with the Linux dedicated server's twins.
//
// Frame, measured off the extracted Wake scene rather than assumed: the
// Corsair's propeller sits at local z = -4.15 and its rudder at z = +2.65, and
// its left wing at x = -4.13 against the right at x = +4.16. So the vehicle's
// own frame is -Z forward, +Y up, +X starboard — the ordinary glTF convention,
// because the exporter's Z mirror has already resolved Refractor's handedness.
// Every table below is authored in *Refractor's* frame (+Z nose) so it can be
// diffed against the `.con` line by line, and mirrored on the way in.
const FORWARD = new THREE.Vector3(0, 0, -1);
const UP = new THREE.Vector3(0, 1, 0);
/** The hinge. Every aircraft surface in vanilla swings on its local pitch axis. */
const HINGE = new THREE.Vector3(1, 0, 0);

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

/**
 * Gravity. NOT 9.81.
 *
 * `BasicPhysicsSystem::BasicPhysicsSystem` (client `0x00578f00`) seeds its
 * gravity field with the literal 0xC16BAE14 = -14.73f, and nothing in a map
 * load path ever writes it again: all 31 xrefs to the singleton are accounted
 * for and the only `setGravity` callers are the chat cheats (EarthWalk -10,
 * MoonWalk -1.67, SpaceWalk -0.1) and the console property. `physics.gravity`
 * appears in no vanilla file, so the default is the value.
 *
 * The server seeds the same literal (lnxded `0x08251e3b`).
 *
 * That is 0xC16BAE14 = -14.73f (client `0x00578f11`); -14.7295379, which
 * this file carried until 2026-11-12, was a mis-decode of the word (commit
 * `7daf0ae33`). The signed value is `rigid-body.js`'s, by way of
 * `body-float.js`, so the flight law, its ground law, the bodies, the floats
 * and the ships run on one g. This is its magnitude.
 */
export const GRAVITY = -SIGNED_GRAVITY;

/**
 * Where the air runs out. `airDensityZeroAtHeight`, +0x30 of the same
 * constructor, 1000.0 and authored by no vanilla file.
 *
 * `PhysicsWing::updatePhysics` multiplies every surface's lift by
 * `1 - clamp(y/this, 0, 1)`, so a wing makes nothing at all at 1000 m: a hard
 * service ceiling, and the only altitude effect in the model that reduces
 * anything. `PhysicsEngine::updatePhysics` reads the same number but puts it
 * somewhere else entirely — see `Aircraft.step`.
 */
const AIR_DENSITY_ZERO_AT_HEIGHT = 1000;

/** The tail constant of `calculateLift` (client `0x008feb30`). */
const LIFT_SCALE = 0.0025;

/**
 * `WingTemplate`'s constructor defaults (lnxded `0x08251430`/`0x082514c0`):
 * `+0x1b0` `setWingLift` 1.0 and `+0x1b4` `setFlapLift` 0.1 (`makeScript`
 * `0x08251640` names them; `Wing::Wing` `0x08250640` copies them to the
 * instance's `+0x148`/`+0x14c`). A Wing that authors neither keeps them, and
 * every vanilla lift regulator omits `setWingLift`: the SBD's flaps are a
 * (1 + 2) surface two thirds of which moves, not a (0 + 2) one that moves
 * whole. Read as 0 the page's regulators settled 1.6 m/s^2 too much lift in
 * level flight and pinned 1.1-1.8 too little on the takeoff roll (AIRGND-6).
 */
const WING_LIFT_DEFAULT = 1.0;
const FLAP_LIFT_DEFAULT = 0.1;

/**
 * 1/9.82, the constant `PhysicsWing` and `PhysicsSpring` both normalise by.
 *
 * The engine multiplies authored coefficients by `getGravity() * -0.101833`,
 * which at the shipped g is a flat x1.5 (14.73 x 0.101833 = 1.5000001). Whoever wrote it was expressing
 * "in units of gravity" against a g of 9.82 that the engine no longer runs at.
 */
const GRAVITY_NORMALISER = 0.101833;

/** Per-surface saturation, m/s^2. `PhysicsWing::updatePhysics`. */
const SURFACE_LIFT_CLAMP = 200;

/** A submerged surface makes ten times the lift. Same function. */
const SUBMERGED_MEDIUM = 10;

/** `3.14 * 0.25`: the box drag law's faces are ellipses inscribed in them,
 *  with the engine's own 3.14, not pi (lnxded `PhysicsNode::updatePhysics`
 *  `0x082545b8`/`0x082545c8`; the client's 0.785f at `0x8f733c`; SHIPLAW-3). */
const BOX_AREA = 3.14 * 0.25;

/** `0.1 * |throttle|`: the part of thrust that does not fade with speed. */
const ENGINE_IDLE = 0.1;

/** `PhysicsEngine::getCurrentRatio`, `0x0057bd90`: `3.5 * setDifferential / curve`. */
const ENGINE_RATIO_SCALE = 3.5;

/**
 * The gear-ratio curve entry every aircraft samples.
 *
 * `getCurrentRatio` divides by `lerp(gearRatioCurve, (gear/numberOfGears)*100)`.
 * `Engine`'s constructor (`0x0057bc50`) writes `gear = 1` and nothing in the
 * whole binary ever writes it again — there is no gear-shifting code in the
 * retail client, only a `Gear: %d` debug readout — and no aircraft authors
 * `setNumberOfGears`, whose default is 1. So the index is 100 every time.
 *
 * `EngineTemplate`'s constructor (`0x005715d0`) hard-codes the curve as six
 * control points, (0, 1.00) (20, 3.50) (40, 2.20) (60, 1.50) (80, 1.10)
 * (100, 0.94), piecewise-linearly filled. There is no `.con` binding for it and
 * no "curve" string anywhere in the binary, so this is not overridable data.
 */
const GEAR_RATIO = 0.94;

/**
 * Sub-steps per frame, and the floor on their rate, for a table on the pedal
 * (a ship's): four sub-steps of dt/4 at no less than 240 Hz.
 *
 * Four came from `PointPhysicsNode`'s integrator (`0x00578aa0`), which is a
 * point body's, not a vehicle's: a `PhysicsNode` root takes ONE
 * semi-implicit Euler step per tick (collision-response.md §4, ledger COL-8).
 * An aircraft on the engine law takes exactly that, one step per 30 Hz
 * engine tick (`ENGINE_TICK`), with its servos, its lift and its regulators'
 * next command evaluated once in it as `Wing::handleUpdate` and
 * `PhysicsWing::updatePhysics` do. Measured against the old 240 Hz sub-steps
 * on the Spitfire, Corsair and B17: the same level top speed to 0.1 m/s and
 * full-stick roll rates within 2%.
 */
const SUBSTEPS = 4;
const SUBSTEP_RATE = 240;

/** The engine's simulation rate, `SIMULATION_FPS` (LOOP-1). */
const ENGINE_TICK = 30;

/** How fast the undercarriage takes roll out of a vehicle on its wheels. */
const GROUND_LEVEL_TAU = 0.15;

/**
 * THE lift equation, whole. `dice::ref2::world::calculateLift`, client
 * `0x0057fa90`, matched instruction-for-instruction against the Linux
 * dedicated server's `0x0824eb20`.
 *
 * ```c
 * float calculateLift(const Vec3& vel, const Vec3& surfaceUp, float coeff) {
 *     float len = |vel|;  if (len == 0) return 0;
 *     float s = clamp(dot(vel/len, surfaceUp), -1, 1);
 *     float a = asin(s) * 57.29578;                      // DEGREES
 *     float c = (fabs(a) >= 45) ? 0
 *             : (a >= 0) ? a*(45 - a)/506.25 : a*(45 + a)/506.25;
 *     return (0.75*c + 0.25*s) * len*len * coeff * 0.0025;
 * }
 * ```
 *
 * Three things in it are the whole flight model. The speed exponent is **2**,
 * not 1 — flight-model.md section 9c item 1, settled. The coefficient curve
 * peaks at exactly 1.0 at 22.5 degrees and is hard zero past +-45, which is the
 * engine's entire stall model and the reason nothing in the data declares one.
 * And the returned number is an **acceleration**: the caller hands it to
 * `addAccelerationAtAbsolutePosition`, which is why `setRegulateToLift 4.91`
 * can be compared against it directly and why it reads as g/3.
 *
 * Sign: the caller applies `-lift * surfaceUp`, so a positive return is a
 * push along -surfaceUp. Flow arriving from below a wing gives `s < 0` and
 * therefore lift upward.
 *
 * Small-angle slope, worth having for arithmetic done against this file:
 * 0.75*45/506.25 + 0.25*pi/180 = 0.07103 per degree = 4.0699 per radian.
 *
 * @param {THREE.Vector3} velocity flow at the surface, world frame
 * @param {THREE.Vector3} surfaceUp unit normal of the surface, world frame
 * @param {number} coeff (setWingLift + setFlapLift) * g/9.82
 * @returns {number} m/s^2, to be applied along -surfaceUp
 */
export function calculateLift(velocity, surfaceUp, coeff) {
  const len = velocity.length();
  if (len === 0) return 0;
  const s = clamp(velocity.dot(surfaceUp) / len, -1, 1);
  const a = Math.asin(s) * DEG;
  const c = Math.abs(a) >= 45 ? 0
    : a >= 0 ? a * (45 - a) / 506.25 : a * (45 + a) / 506.25;
  return (0.75 * c + 0.25 * s) * len * len * coeff * LIFT_SCALE;
}

/**
 * Principal inertia from the mesh bounding box and `inertiaModifier`.
 *
 * The modifier triple is [data]. Two readings of it, by `pairing`:
 *
 *  - `'xyz'` is the engine's, and every aircraft takes it: the `.con` triple
 *    is a plain Vec3, copied straight from the template's `+0x64` to
 *    `PhysicsNode+0x7c..+0x84` (`setPhysicsNodeComponent` `0x081dd490`,
 *    `setInertiaModifier` `0x0824d320`; `makeScript` `0x081dc190` prints it
 *    back the same way), and `updateRotationalPhysics` divides the body-X
 *    (right, pitch) share by `+0x7c`, body-Y (yaw) by `+0x80` and body-Z
 *    (roll) by `+0x84` (ledger COL-8, COL-13). A DC UH-60's `.2/.6/.6` is a
 *    light pitch axis, not a light yaw one; a Corsair's `1.05/0.85/0.94` is a
 *    slightly heavy pitch axis.
 *  - `'ypr'` (the default) takes it as yaw/pitch/roll, flight-model.md §2c's
 *    inference. Only a ship's table (`shipSpec`) still reads it this way.
 *
 * Two laws, chosen by `spec.inertiaLaw`:
 *
 *  - `'box'` (the default) divides by **12**: the textbook solid box. No
 *    table in the viewer uses it any more.
 *  - `'geometry'` divides by **3**, which is the engine's own
 *    `getGeometryInertia` (lnxded `0x08253930`, client `0x0053fc30`,
 *    collision-response.md §4.2): `Ix = (DY²+DZ²)/3`, `Iy = (DZ²+DX²)/3`,
 *    `Iz = (DX²+DY²)/3` off the object's geometry bounding box, **four times** a
 *    solid box's inertia per unit mass, and the only inertia the engine has.
 *    `rigid-body.js`'s `boxInertia` and `ground-specs.js`'s vehicle tables already use
 *    it; a ship uses it because a 115 m hull turning on a quarter of its real
 *    inertia pirouettes.
 *
 * Mass cancels out of the rotation either way — the engine's `Δω` divides a
 * per-mass torque by a per-mass inertia and `mass never enters rotation` —
 * so it is carried here only to keep `_torque = _moment * mass` unchanged.
 *
 * @param {number} mass kg
 * @param {[number, number, number]} size span (x), height (y), length (z), metres
 * @param {[number, number, number]} modifier `inertiaModifier`, as the `.con` writes it
 * @param {'box'|'geometry'} law which divisor
 * @param {'ypr'|'xyz'} pairing which axis each modifier scales
 */
function boxInertia(mass, size, modifier, law = 'box', pairing = 'ypr') {
  const [w, h, l] = size;
  const [yaw, pitch, roll] = pairing === 'xyz' ? [modifier[1], modifier[0], modifier[2]] : modifier;
  const divisor = law === 'geometry' ? 3 : 12;
  return {
    x: mass * (l * l + h * h) / divisor * pitch,
    y: mass * (w * w + l * l) / divisor * yaw,
    z: mass * (w * w + h * h) / divisor * roll,
  };
}

/**
 * One `Wing` template, as the arithmetic the engine does with it.
 *
 * Authored in Refractor's own frame (x right, y up, **z nose**) so the tables
 * below can be read against `Physics.con` and `Objects.con` line by line; the
 * constructor mirrors Z into the glb frame the extracted scenes are in, which
 * negates the rotations about X and Y and leaves the one about Z alone — the
 * same conjugation `bf42/gltf.py`'s `quat_from_ypr` applies to the meshes.
 *
 * Exported for `amphibious.js`: an amphibian's two rudders are `Wing`s too.
 */
export class Surface {
  constructor(spec) {
    this.id = spec.id;
    const lift = (spec.wingLift || 0) + (spec.flapLift || 0);

    /**
     * `PhysicsWing::updatePhysics`, `0x0057fbf0`:
     * `coeff = (setWingLift + setFlapLift) * getGravity() * -0.101833`.
     *
     * The two authored values are **summed into one coefficient**. There is no
     * `flapLift x deflection` term anywhere in the update path — this corrects
     * flight-model.md section 4a, and it is why a rudder (`wingLift 0 /
     * flapLift 2`) and a body fin (`2 / 0`) behave identically to the force
     * term.
     */
    this.coeff = lift * GRAVITY * GRAVITY_NORMALISER;
    /** The template's own pair, which `coeff` is scaled from while the hull
     *  is critically damaged (`Aircraft.criticalLift`). */
    this.coeffFull = this.coeff;

    /**
     * ...and this is where the two values *are* told apart.
     * `Wing::handleUpdate` (Linux `0x08250950`, disassembled) poses the surface
     * at `rotateXDeg(deflection * flapLift/(wingLift + flapLift) - pitchOffset)`
     * composed with its bundle transform. So `setFlapLift` is the moving share
     * of one surface's area: a ship rudder (0/2) swings all of it, a body fin
     * (2/0) none, a Corsair elevator (0.5/0.5) half — 20 degrees of hinge is
     * ten degrees of aerodynamic angle.
     */
    this.flapShare = lift > 0 ? (spec.flapLift || 0) / lift : 0;

    /**
     * `setPitchOffset`, degrees — and it is a real rest incidence, not only the
     * regulator's reference. Same instruction: the angle handed to
     * `rotateXDeg` is the deflection term **minus** pitchOffset, at every
     * update, for every Wing. That closes flight-model.md's open question, and
     * it is what the 53-of-54 uniformity and the one deliberate 0 on the
     * Katyusha rocket's fin were always saying.
     */
    this.pitchOffset = spec.pitchOffset || 0;

    // `applyPoint = addTemplate position + setPositionOffset`, both parent
    // frame. The regulators' offsets negate their attach positions exactly, so
    // sustaining lift lands on the CoM and pitches nothing.
    const [ax, ay, az] = spec.attach || [0, 0, 0];
    const [ox, oy, oz] = spec.offset || [0, 0, 0];
    this.apply = new THREE.Vector3(ax + ox, ay + oy, -(az + oz));
    /** The Wing's own origin in the hull's frame (`addTemplate`'s position
     *  alone): what `getAbsolutePosition` answers for it. */
    this.attach = new THREE.Vector3(ax, ay, -az);

    // `mountQuaternion` is the same rotation already conjugated: a spec built
    // from an extracted scene reads the node's own glb quaternion, which IS
    // `Ry(-yaw)Rx(-pitch)Rz(roll)` because `bf42/gltf.py` applied the mirror at
    // export. Spelling the Euler triple out is for the hand-written tables
    // below, which are read against `Physics.con`.
    const [yaw, pitch, roll] = spec.mount || [0, 0, 0];
    this.mount = spec.mountQuaternion
      ? new THREE.Quaternion(...spec.mountQuaternion).normalize()
      : new THREE.Quaternion().setFromEuler(
        new THREE.Euler(-pitch * RAD, -yaw * RAD, roll * RAD, 'YXZ'));
    // The -90 roll on every rudder and vertical fin turns its lift sideways
    // through the same formula. Nothing here special-cases them.
    this.rest = this.mount.clone().multiply(
      new THREE.Quaternion().setFromAxisAngle(HINGE, this.pitchOffset * RAD));

    this.regulateToLift = spec.regulateToLift || 0;
    this.wingToRegulatorRatio = spec.wingToRegulatorRatio ?? 1;

    // Shaped exactly as a rig axis, so `advanceSurfaces` servos it and
    // `axisAngle` reads it: the physics surface and the visible node are then
    // the same state and cannot drift. A regulator takes no player input, so it
    // gets a synthetic one the `c_PI*` namespace can never collide with.
    this.axis = {
      input: spec.input || `c_Regulator:${spec.id}`,
      min: spec.min ?? 0,
      max: spec.max ?? 0,
      free: false,
      maxSpeed: spec.maxSpeed ?? 0,
      direction: spec.direction ?? 1,
      driver: 'position',
      acceleration: spec.acceleration ?? 0,
      automaticReset: !!spec.automaticReset,
    };
    /**
     * A lift regulator's own servo, run on `calculateAndClipAngle`'s law
     * (GUN-2, `clipAngleStep`) rather than the rig's position servo:
     * `Wing::handleUpdate` steps the Wing's RotationalBundle on the command
     * `PhysicsWing::updatePhysics` wrote into its input slot, and with no
     * `setAutomaticReset` that law is a velocity servo, so the regulator
     * INTEGRATES its command (speed toward `command * setMaxSpeed` at
     * `setAcceleration`, angle clipped into its +-2 degrees) until the lift
     * it was asked for is made. `reg` is that angle and speed.
     */
    this.servoLaw = !!spec.servoLaw;
    this.reg = { angle: 0, speed: 0 };
    /** Filled in by the `Aircraft`, which is what knows the control name. */
    this.key = '';
  }

  /** A new mount (a Wing under a turning part, `Aircraft.poseSurfaces`),
   *  and the rest the regulators read with it. */
  setMount(q) {
    this.mount.copy(q);
    this.rest.copy(q).multiply(_hinge.setFromAxisAngle(HINGE, this.pitchOffset * RAD));
  }

  /** The surface's normal in the body frame, at a hinge angle in degrees. */
  orient(deflectionDeg, out) {
    // glb rotations about the hinge are the negation of Refractor's, so the
    // engine's `deflection*flapShare - pitchOffset` comes over with its sign
    // flipped. A positive `setPitchOffset` therefore tilts the surface's normal
    // forward, which is the sign that makes incidence lift.
    return out.copy(this.mount).multiply(_hinge.setFromAxisAngle(
      HINGE, (this.pitchOffset - deflectionDeg * this.flapShare) * RAD));
  }
}

/** The least a critically damaged hull's Wing keeps of its lift: the float
 *  at lnxded `0x086b1ca0`, `Wing::handleMessage`'s lower clamp. */
export const CRITICAL_LIFT_FLOOR = 0.1;

/** `BCompositeObject::getBoundingRadius` (lnxded `0x08165630`) over a scene
 *  node, as `entry-points.js` `boundingRadius` reads it: a mesh's bounding
 *  sphere about the node's origin, or a child's distance plus its radius. */
function compositeRadius(node) {
  if (!node) return 0;
  let own = 0;
  const geometry = node.geometry;
  if (geometry) {
    if (!geometry.boundingSphere && geometry.computeBoundingSphere) geometry.computeBoundingSphere();
    const sphere = geometry.boundingSphere;
    if (sphere && sphere.radius >= 0) own = sphere.center.length() + sphere.radius;
  }
  for (const child of node.children ?? []) {
    const s = child.scale;
    const scale = s ? Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z)) : 1;
    own = Math.max(own, child.position.length() + scale * compositeRadius(child));
  }
  return own;
}

// Scratch. A per-surface model runs eight lift evaluations per sub-step and up
// to 24 sub-steps a frame, so none of this may allocate.
const _hinge = new THREE.Quaternion();
const _posedMount = new THREE.Quaternion();
const _qs = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _spin = new THREE.Quaternion();
const _up = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _r = new THREE.Vector3();
const _flow = new THREE.Vector3();
const _force = new THREE.Vector3();
const _arm = new THREE.Vector3();
const _accel = new THREE.Vector3();
const _moment = new THREE.Vector3();
const _torque = new THREE.Vector3();
const _omega = new THREE.Vector3();
const _iw = new THREE.Vector3();
const _gyro = new THREE.Vector3();
const _axis = new THREE.Vector3();
const _refFlow = new THREE.Vector3();
const _g1 = new THREE.Vector3();
const _g2 = new THREE.Vector3();
const _g3 = new THREE.Vector3();
const _g4 = new THREE.Vector3();
const _basis = new THREE.Matrix4();
const _identityQuat = new THREE.Quaternion();
const _authority = new THREE.Vector3();
const _gfDv = new THREE.Vector3();
const _gfMoment = new THREE.Vector3();
const _gfWant = new THREE.Vector3();
const _gfAxle = new THREE.Vector3();

/**
 * `materialFriction` of a vehicle's own parts: every vehicle material takes
 * the `Material` default, 1.0 (collision-response.md §8). The ground's when
 * the page has said nothing: material 0's, also 1.0.
 */
const WHEEL_MATERIAL_FRICTION = 1.0;
const DEFAULT_SURFACE_FRICTION = 1.0;

/** The input a plane's tail wheel is steered on (`setInputToYaw c_PIYaw`). */
const STEER_INPUT = 'c_PIYaw';

/** The exporter's retraction channel on every LandingGear axis
 *  (`con.py` `_landing_gear_axes`); the first gear keeps it. */
const GEAR_INPUT = 'c_PILandingGear';

/** A table's gears, the first one the plain `c_PILandingGear`: a hand-built
 *  table (`CORSAIR`) carries one `gear` and no `gears`. */
function gearsOf(spec) {
  const list = spec.gears ?? (spec.gear ? [spec.gear] : []);
  return list.map(gear => ({ ...gear, input: gear.input ?? GEAR_INPUT }));
}

/** A vectored airframe with no `Spring` in its tree stands on its origin's
 *  column, by plain contact. */
const BELLY_CONTACT = { grip: 'c_PGFContactGrip', contact: [0, 0, 0], axle: [1, 0, 0] };

/** `ObjectTemplate.Grip`'s names to their bits (physics.md §6). */
const GRIP_BITS = {
  c_pgfnogrip: 0, c_pgfcontactgrip: 1, c_pgfrollgrip: 2, c_pgfenginegrip: 4,
  c_pgfrollgripwhenoccupied: 8, c_pgfdummygrip: 0x20, c_pgfenginedummygrip: 0x24,
};

/**
 * A wheel's live grip byte, the way `PhysicsSpring::updatePhysics` leaves it:
 * `c_PGFRollGripWhenOccupied` rewritten to RollGrip while occupied and to
 * ContactGrip while empty. A name the table does not know (or none) is plain
 * contact.
 */
function liveGrip(name, occupied) {
  let grip = GRIP_BITS[String(name ?? '').toLowerCase()] ?? GRIP_CONTACT;
  if (grip & GRIP_ROLL_WHEN_OCCUPIED) {
    grip = GRIP_ROLL_WHEN_OCCUPIED | (occupied ? GRIP_ROLL : GRIP_CONTACT);
  }
  return grip;
}

/**
 * The Corsair, entirely from data.
 *
 * Body from `Objects/Vehicles/Air/Corsair/Objects.con`, surfaces, engine and
 * gear from its `Physics.con` and `Objects.con`, attach positions and mount
 * rotations from the `CorsairComplex` bundle, and the box from the `.sm`
 * header of `Corsair_Hull_M1`. It is what `aircraftSpec` reads off the Wake
 * Corsair's own tree, written out by hand so a test can fly the aircraft
 * without the extracted models, and the fallback for a tree that carries no
 * body physics.
 */
export const CORSAIR = {
  mass: 2500,               // [data]
  drag: 0.0652,             // the box law's coefficient (physics.md §3) [data]
  dragLaw: 'box',
  gravity: GRAVITY,
  inertiaModifier: [1.05, 0.850, 0.94],   // x/y/z: pitch/yaw/roll (COL-13) [data]
  // The engine's own laws throughout: thrust from each Engine's throttle axis
  // and gearbox, rotation with no gyroscopic term, the `/3` geometry inertia
  // read x/y/z (COL-8, COL-13, `Aircraft.integrate`).
  engineLaw: true,
  inertiaLaw: 'geometry',
  inertiaPairing: 'xyz',
  // The box `getGeometryInertia` and the box drag read (COL-14): the cockpit
  // LOD's exterior, `CorsairCockpitExternal`'s `Corsair_Hull_M1`, by its `.sm`
  // header (`_shared/collision-meshes.json`): span 11.04 m, height 2.85 m,
  // length 8.05 m. [data]
  size: [11.04346, 2.84913, 8.05386],
  // Wheels-down ride height, for the heightfield clamp.
  groundClearance: 1.2,
  // `setMaxSpeed 500` over the engine's 5000-degree accumulator. Read only by
  // a replay (`presentKinematic`), which presents recorded revs. [data]
  throttleRate: 0.1,
  // `CorsairLandingGearLeft`, the gear `LandingGear::handleUpdate` runs
  // (`autoGear`): down under 25 m with the revs at or under 0.4, up over 23 m
  // with them at or over 0.7. Its position under `CorsairEngine`, glb frame.
  // [data]
  gear: { downHeight: 25, upHeight: 23, downEngineInput: 0.4, upEngineInput: 0.7,
          offset: [-1.4, -0.219, -2.447], engine: 'engine' },
  engines: [
    // `CorsairEngine`, attached to `CorsairComplex` at the propeller hub — and
    // that is where its thrust is applied, not at the CoM. Its roll axis is
    // the throttle: `setInputToRoll c_PIThrottle` under `setAutomaticReset 1`,
    // `setMinRotation .../-3000`, `setMaxRotation .../5000`, `setAcceleration
    // .../1000` (GUN-2, PHY-13).
    { id: 'engine', engineType: 'c_ETPlane', position: [0.02, 0.446, 4.149],
      differential: 5, torque: 15, noPropellerEffectAtSpeed: 70,
      chain: [], local: { offset: [0.02, 0.446, -4.149], quaternion: [0, 0, 0, 1] },
      throttle: { input: 'c_PIThrottle', min: -3000, max: 5000, free: false, maxSpeed: 500,
                  direction: 1, acceleration: 1000, continuousRotation: 0, automaticReset: true },
      maxRotationZ: 5000, offNose: 0 },
  ],
  // id | attach | setPositionOffset | setRotation | range | maxSpeed |
  // sign(setAcceleration) | input | setWingLift | setFlapLift | setPitchOffset
  surfaces: [
    { id: 'ailL', node: 'CorsairFlapLeftOuter',
      attach: [-4.129, 0.064, 1.114], offset: [0.5, 0, -0.90], mount: [8, 0, -8.999],
      min: -30, max: 30, maxSpeed: 120, direction: -1, input: 'c_PIRoll',
      wingLift: 1.85, flapLift: 1.7, pitchOffset: 0.5 },
    { id: 'ailR', node: 'CorsairFlapRightOuter',
      attach: [4.156, 0.082, 1.124], offset: [-0.5, 0, -0.90], mount: [-8.999, 0, 8],
      min: -30, max: 30, maxSpeed: 120, direction: 1, input: 'c_PIRoll',
      wingLift: 1.85, flapLift: 1.7, pitchOffset: 0.5 },
    { id: 'elevL', node: 'CorsairFlapTailLeft',
      attach: [-1.124, 0.812, -3.539], offset: [0.5, 0, 0],
      min: -10, max: 20, maxSpeed: 60, direction: -1, input: 'c_PIPitch',
      wingLift: 0.5, flapLift: 0.5 },
    { id: 'elevR', node: 'CorsairFlapTailRight',
      attach: [1.146, 0.812, -3.539], offset: [-0.5, 0, 0],
      min: -10, max: 20, maxSpeed: 60, direction: -1, input: 'c_PIPitch',
      wingLift: 0.5, flapLift: 0.5 },
    { id: 'rud', node: 'CorsairRudder',
      attach: [0.03, 1.88, -2.649], offset: [0, -0.5, 0], mount: [0, 0, -89.999],
      min: -15, max: 15, maxSpeed: 60, direction: 1, input: 'c_PIYaw',
      wingLift: 1.0, flapLift: 1.0 },
    // The lift regulators: input-less, at the CoM, servoed against
    // `setRegulateToLift` — which is 4.91 in all 27 vanilla uses and is also
    // `WingTemplate`'s own constructor default (Linux `0x082514c0`, +0x1cc =
    // 0x409d1eb8). g/3, and a fighter carries two of the three.
    // `setMinRotation 0/-2/0`, `setMaxRotation 0/2/0`, `setMaxSpeed 0/30/0`,
    // `setAcceleration 0/120/0`, no input and no `setAutomaticReset`: the
    // regulator's own velocity servo (`Surface.servoLaw`).
    { id: 'regL', node: 'CorsairFlapLeftMiddle',
      attach: [-2.563, -0.134, 0.895], offset: [2.564, 0.135, -0.895], mount: [9, 0, -5.999],
      min: -2, max: 2, maxSpeed: 30, direction: 1, acceleration: 120, servoLaw: true,
      wingLift: 0, flapLift: 4, pitchOffset: 0.5,
      regulateToLift: 4.91, wingToRegulatorRatio: 1 },
    { id: 'regR', node: 'CorsairFlapRightMiddle',
      attach: [2.52, -0.144, 0.895], offset: [-2.52, 0.145, -0.895], mount: [-8.999, 0, 6],
      min: -2, max: 2, maxSpeed: 30, direction: 1, acceleration: 120, servoLaw: true,
      wingLift: 0, flapLift: 4, pitchOffset: 0.5,
      regulateToLift: 4.91, wingToRegulatorRatio: 1 },
    // Meshless, input-less, 0.1 m behind the CoM, mounted on its side: the
    // weathervane. A lumped model has to name a gain for this; a per-surface
    // one gets it out of `r x F` for nothing.
    { id: 'fin', node: 'CorsairBodyWingVertical',
      attach: [0, 0, 0], offset: [0, 0, -0.1], mount: [0, 0, -89.999],
      wingLift: 2, flapLift: 0 },
  ],
};

const _rel = new THREE.Matrix4();
const _relInv = new THREE.Matrix4();
const _relPos = new THREE.Vector3();
const _relQuat = new THREE.Quaternion();
const _relScale = new THREE.Vector3();
const _wheelBox = new THREE.Box3();
const _springBox = new THREE.Box3();
const _springQuat = new THREE.Quaternion();
const _springPos = new THREE.Vector3();
const _wheelV = new THREE.Vector3();

/**
 * An aircraft's own physics table, read off its extracted node tree: the
 * `CORSAIR`-shaped table built from the plane's OWN `.con` numbers.
 *
 * Until 2026-09-24 every aircraft in a level flew on `CORSAIR`: `SPECS` has
 * one entry and nothing passed a spec, so a Spitfire (tail 5.31 m aft, not
 * 3.54; elevators `0.5/0.7`, not `0.5/0.5`; ailerons `2.4/2.3`, not
 * `1.85/1.7`; regulators `flapLift 2`, not 4; `drag 0.09`, not `0.0652`;
 * `inertiaModifier 0.85/0.833/0.84`) flew as a Corsair. Ledger AI-75 has the
 * measured difference. Everything here comes from the glb, the same reading
 * `shipSpec` (ship-spec.js) makes for a hull: the root's `mass` / `drag` /
 * `inertiaModifier`, each `c_ETPlane` `Engine`'s `setDifferential` /
 * `setNoPropellerEffectAtSpeed` / rev span, each `Wing`'s lift pair, offset,
 * incidence, regulator and its own rig axis, all in the root's frame.
 *
 * Every airframe read here flies on the engine's own laws (`engineLaw`):
 *
 *  - **Thrust.** Each engine carries `engineGeometry`'s bundle chain, rest
 *    pose and throttle axis, and `Aircraft` flies it as `vectored-engines.js`
 *    does (ledger PHY-12..PHY-14): its own axis, its own roll axis as the
 *    throttle (every DC jet engine and vanilla's propellers declare
 *    `setAutomaticReset 1` with a negative minimum, so a released W springs
 *    back and S is reverse thrust), its own gearbox (TANK-12/TANK-13).
 *  - **Rotation** (collision-response.md §4.2): the `/3` geometry inertia,
 *    `inertiaModifier` read as x/y/z (COL-13), and no gyroscopic term (COL-8).
 *  - **The box** both the inertia and the box drag read is the one the engine
 *    finds (COL-14): `inertiaGeometryBox`, the cockpit LOD's exterior for the
 *    aircraft surveyed, by its `.sm` header box when the page hands over the
 *    level's collision companion file (`options.collisionMeshes`), else that mesh's
 *    own vertex box. The whole-tree box (`hullGeometry`) is the fallback for a
 *    tree the search finds nothing in.
 *  - **The gear** (`gear`): the first `LandingGear`'s heights and engine
 *    inputs, where it sits and which Engine it hangs under (`autoGear`).
 *
 * The ride height is the lowest wheel's bottom: the `Spring`s' own meshes, in
 * the root's frame (1.39 m for the Spitfire, whose level spawn stands exactly
 * that high over the strip), else the Corsair's 1.2.
 *
 * Returns null for a root that carries no body physics or no plane engine,
 * which keeps every hand-built test aircraft on `CORSAIR`.
 *
 * An airframe with an engine pointing more than `LIFT_ENGINE_ANGLE` off its
 * nose — Desert Combat's helicopters, the Harrier's lift jets — also comes
 * back `vectored`: it hovers on its collective (`hovers`), its wheels hold it
 * (`groundFriction`), and its bots fly the helicopter law.
 *
 * @param {THREE.Object3D} root
 * @param {{collisionMeshes?: object|null}} [options]
 */
/** True when `node` sits under a `PlayerControlObject` that is not `root`:
 *  a crew station or a slung parasite craft, which is its own object and
 *  whose engines, wings and gear belong to it and not to `root` (AI-121). */
function insideNestedControlObject(node, root) {
  for (let n = node.parent; n && n !== root; n = n.parent) {
    if (n.userData?.templateKind === 'PlayerControlObject') return true;
  }
  return false;
}

/**
 * Whether this tree's nested control objects are other objects whose parts to
 * leave alone, which is true only when the airframe has an engine of its own.
 *
 * Two shapes look alike in the glb and mean opposite things. FHSW's E16A1
 * hangs a crew station inside the aircraft: the root's own engines sit under
 * the Complex and the nested `E16A1_PCO1` carries a `torque 0.01` dummy, so
 * the nested one is another object (AI-121). Desert Combat's F14A is the
 * other way about: the exported root `F14A` is a wrapper and the real control
 * object is the nested `F-14A`, which carries BOTH engines, so excluding it
 * would leave the aeroplane with no thrust at all. 38 of the 1,875 exported
 * `air` models are that wrapper shape, nine Ki-67 variants and the two F14As
 * among them.
 *
 * The airframe owning an engine outside every nested PCO is what tells them
 * apart, and it needs no name matching.
 */
/** The Engine types an airframe flies on its engine law: the plane's, and the
 *  self-started rocket and torpedo motors of a round a player rides (DC's
 *  Guided_Tomahawk carries one of each, ledger FA-29, PHY-20). */
const FLOWN_ENGINE_TYPES = new Set(['c_ETPlane', 'c_ETRocket', 'c_ETTorpedo']);
/** The ones that push through the air, which is what makes a root fly. */
const AIR_ENGINE_TYPES = new Set(['c_ETPlane', 'c_ETRocket']);

function ownsAnEngine(root) {
  let own = false;
  root.traverse(node => {
    if (own || node === root) return;
    const data = node.userData || {};
    if (data.templateKind !== 'Engine') return;
    if (!AIR_ENGINE_TYPES.has(data.physics?.engineType)) return;
    if (!insideNestedControlObject(node, root)) own = true;
  });
  return own;
}

/**
 * The mount of a Wing that hangs under a part the rig turns (a LandingGear or
 * a RotationalBundle between it and the root), or null for one that does not.
 *
 * `Wing::handleUpdate` (lnxded `0x08250950`) poses the Wing and copies the
 * Wing object's ABSOLUTE transformation (vt `+0x40`) into its PhysicsWing
 * (`+0xa4`), whose rows `PhysicsWing::updatePhysics` (`0x0824ed10`) takes as
 * the surface's up (`+0xb4`, the force's direction) and forward (`+0xc4`, the
 * lift's reference) every tick: the lift turns with every parent's pose.
 * FHSW's folding-wing Avengers hang both ailerons (`setWingLift 2.1`, the
 * main lifting pair) under `AvengerWingFoldingLeft` / `Right`, a LandingGear
 * placed at the folded pose (`setRotation -90/70/5`) that unfolds by
 * `90/5/-70`; the page read the mount once at the folded rest, and the
 * aircraft fell 356 m in seven seconds at full throttle.
 *
 * `mount.segments` is the path's rest rotations up to and including each
 * turning part, with that part's name and gear channel; `mount.tail` the rest
 * from the last of them to the Wing. All rest rotations (`restQuaternion`), in
 * the glb frame `mountQuaternion` is in. `attach` is PHY-28's lift point, the
 * parent's position plus the Wing's own translation, in the Refractor frame.
 */
function posedMountOf(node, root, gearOf) {
  const path = [];
  for (let n = node; n && n !== root; n = n.parent) path.unshift(n);
  const turns = n => {
    const kind = n.userData?.templateKind;
    if (n === node || (kind !== 'LandingGear' && kind !== 'RotationalBundle')) return false;
    return Object.values(n.userData?.rig?.axes ?? {}).some(axis => axis.driver === 'position');
  };
  if (!path.some(turns)) return null;
  const segments = [];
  let pre = new THREE.Quaternion();
  for (const n of path) {
    pre.multiply(restQuaternion(n));
    if (!turns(n)) continue;
    segments.push({ pre: pre.toArray(), node: n.name, gearInput: gearOf.get(n)?.input ?? null });
    pre = new THREE.Quaternion();
  }
  _rel.multiplyMatrices(_relInv, node.parent.matrixWorld).decompose(_relPos, _relQuat, _relScale);
  const x = _relPos.x + node.position.x, y = _relPos.y + node.position.y, z = _relPos.z + node.position.z;
  return { mount: { segments, tail: pre.toArray() }, attach: [x, y, -z] };
}

export function aircraftSpec(root, options = {}) {
  const physics = root?.userData?.physics;
  if (!physics || !(physics.mass > 0)) return null;
  // The airframe as built, whatever its parts are posed at now. A plane
  // parked or respawned with its gear up (shot down in flight, feedback #9)
  // otherwise gave its retracted wheels as the undercarriage: 0.46 m of ground
  // clearance for the P-51 against 1.80 m gear down, and the gear the
  // constructor lowers next stood the hull in the ground.
  return atRestPose(root, () => surveyAircraft(root, physics, options));
}

function surveyAircraft(root, physics, options) {
  root.updateWorldMatrix(true, true);
  _relInv.copy(root.matrixWorld).invert();
  const frame = node => {
    _rel.multiplyMatrices(_relInv, node.matrixWorld).decompose(_relPos, _relQuat, _relScale);
    return { position: [_relPos.x, _relPos.y, -_relPos.z], quaternion: [_relQuat.x, _relQuat.y, _relQuat.z, _relQuat.w] };
  };
  const engines = [];
  const surfaces = [];
  const wheels = [];
  const gears = [];
  const gearOf = new Map();
  let throttleRate = CORSAIR.throttleRate;
  let wheelBottom = Infinity;
  const skipNested = ownsAnEngine(root);
  root.traverse(node => {
    const data = node.userData || {};
    const part = data.physics;
    // A nested `PlayerControlObject` is its own object in the engine, with its
    // own engines, wings and gear: `getEngineFromChildsAndSiblings` (AI-121)
    // searches an object's children and siblings, never into another control
    // object. Its parts are not this airframe's, and taking them flew the
    // wrong aeroplane. FHSW's E16A1 hangs an observer station
    // (`E16A1_PCO1`, with a `torque 0.01` dummy engine and a self-repairer)
    // inside the aircraft, and the dummy's thrust is what the page used: off
    // the Oyodo's catapult it released and then sat still at full throttle
    // (FHX-28). FHSWEurope's TB3 parasite carriers are the same shape the
    // other way, the I-153 and I-195 slung under the wings adding their 19
    // and 27 torque to the mothership's four of 2.6. 114 exported aircraft
    // across the trees carry a plane Engine under a nested PCO.
    //
    // Only where the airframe has an engine of its own, though: see
    // `ownsAnEngine` for the wrapper shape this must not touch.
    if (skipNested && node !== root && insideNestedControlObject(node, root)) return;
    if (data.templateKind === 'LandingGear') {
      // `LandingGear::handleUpdate` (lnxded `0x08241470`) asks the height of
      // the gear's OWN absolute position, and the revs of the nearest
      // PhysicsEngine up its parents (the Engine every surveyed gear hangs
      // under). The `LandingGearTemplate` defaults (`0x08241a50`) stand in
      // for a word the `.con` leaves out: 30 / 20 m, 0.65 / 0.85 (the
      // Spitfire authors no `setGearUpHeight`, DC's F-16 neither that nor
      // `setGearUpEngineInput`).
      //
      // Every LandingGear keeps its OWN state byte (`+0x142`), so gears that
      // author different heights or revs are separate channels (`gears`):
      // FH's folding-wing Avenger hangs its outer wings, ailerons and all, on
      // a `LandingGear` that unfolds at 0 m and revs 0.01 while its legs
      // retract at 26 m and 0.95. One shared lever kept the wings folded on
      // the deck until the legs came up, which they never did.
      _rel.multiplyMatrices(_relInv, node.matrixWorld).decompose(_relPos, _relQuat, _relScale);
      let engine = null;
      for (let n = node.parent; n && n !== root; n = n.parent) {
        if (n.userData?.templateKind === 'Engine') { engine = n.name; break; }
      }
      const law = {
        downHeight: part?.gearDownHeight ?? 30, upHeight: part?.gearUpHeight ?? 20,
        downEngineInput: part?.gearDownEngineInput ?? 0.65, upEngineInput: part?.gearUpEngineInput ?? 0.85,
      };
      let group = gears.find(g => g.engine === engine && g.downHeight === law.downHeight
        && g.upHeight === law.upHeight && g.downEngineInput === law.downEngineInput
        && g.upEngineInput === law.upEngineInput);
      if (!group) {
        group = { ...law, offset: [_relPos.x, _relPos.y, _relPos.z], engine,
                  input: gears.length ? `${GEAR_INPUT}:${gears.length}` : GEAR_INPUT, nodes: [] };
        gears.push(group);
      }
      group.nodes.push(node.name);
      gearOf.set(node, group);
    }
    if (data.templateKind === 'Engine' && FLOWN_ENGINE_TYPES.has(part?.engineType)) {
      engines.push({
        id: node.name,
        engineType: part.engineType,
        // Whether this Engine turns a rotor or a propeller (`spinsChildren`,
        // `RiggedPart`): a vectored airframe's rotor visual follows its revs.
        spins: Array.isArray(data.spinsChildren) && data.spinsChildren.length > 0,
        position: frame(node).position,
        // `EngineTemplate`'s ctor defaults for an omitted word (ship-spec.js).
        differential: part.differential ?? DEFAULT_DIFFERENTIAL,
        torque: part.torque ?? DEFAULT_TORQUE,
        noPropellerEffectAtSpeed: part.noPropellerEffectAtSpeed ?? DEFAULT_NO_PROPELLER_EFFECT_AT_SPEED,
        // The rocket motors' burn (PHY-45, `rocket-burn.js` reads these off
        // the engine entry); absent on an engine without heat.
        heatIncrement: part.heatIncrement,
        coolingFactor: part.coolingFactor,
        heatBarType: part.heatBarType,
        inverseHeatBar: part.inverseHeatBar,
        ...engineGeometry(root, node),
      });
      // `setMaxSpeed` over the rev span, as `CORSAIR.throttleRate` reads it.
      const span = Math.abs(part.maxRotation?.[2] ?? 0);
      const speed = Math.abs(part.maxSpeed?.[2] ?? 0);
      if (span > 0 && speed > 0) throttleRate = speed / span;
    } else if (data.templateKind === 'Wing') {
      let axis = data.rig?.axes?.pitch;
      // A lift regulator binds no input, so its servo numbers ride in its
      // `physics` (`con.py`), the pitch component, with the
      // `RotationalBundleTemplate` defaults (`0x081d90c0`: maxSpeed 1.0,
      // acceleration 0.1) for an undeclared word. A tree exported before
      // they did keeps the regulator at its rest incidence.
      const servoLaw = !axis && part?.regulateToLift && Array.isArray(part.maxRotation ?? part.minRotation);
      if (servoLaw) {
        const accel = part.acceleration?.[1] ?? 0.1;
        axis = { input: undefined, min: part.minRotation?.[1] ?? 0, max: part.maxRotation?.[1] ?? 0,
                 maxSpeed: part.maxSpeed?.[1] ?? 1, direction: accel < 0 ? -1 : 1,
                 acceleration: Math.abs(accel), automaticReset: !!part.automaticReset };
      }
      const f = frame(node);
      const posed = posedMountOf(node, root, gearOf);
      surfaces.push({
        id: node.name,
        node: node.name,
        // PHY-28: the lift point is the PARENT's absolute position plus the
        // Wing's own translation turned by the ROOT's rotation alone, so a
        // Wing whose parent turns (a folding wing's LandingGear) lifts at the
        // same point folded or spread. For a parent that sits square to the
        // root, which is every other surveyed Wing's but a few degrees', that
        // is the Wing's own position.
        attach: posed ? posed.attach : f.position,
        offset: part?.positionOffset ? [...part.positionOffset] : [0, 0, 0],
        mountQuaternion: f.quaternion,
        ...(posed ? { posedMount: posed.mount } : {}),
        min: axis?.min ?? 0,
        max: axis?.max ?? 0,
        maxSpeed: axis?.maxSpeed ?? 0,
        direction: axis?.direction ?? 1,
        acceleration: axis?.acceleration ?? 0,
        automaticReset: !!axis?.automaticReset,
        servoLaw: !!servoLaw,
        input: axis?.input,
        // A Wing the export carries no physics block for at all (DC's
        // `AV8Aileron_R`, with no twin on the left) stays inert, as it always
        // was here: whether the engine flies it is not read.
        wingLift: part ? (part.wingLift ?? WING_LIFT_DEFAULT) : 0,
        flapLift: part ? (part.flapLift ?? FLAP_LIFT_DEFAULT) : 0,
        pitchOffset: part?.pitchOffset ?? 0,
        regulateToLift: part?.regulateToLift ?? 0,
        wingToRegulatorRatio: part?.wingToRegulatorRatio ?? 1,
      });
    } else if (data.templateKind === 'Spring') {
      // The wheel's own mesh: the node's, or its untagged per-material
      // children. Not the dust and splash emitters hung beneath it.
      _springBox.makeEmpty();
      for (const mesh of [node, ...node.children.filter(c => !c.userData?.templateKind)]) {
        if (!mesh.isMesh || !mesh.geometry || mesh.userData?.collision || /collision/i.test(mesh.name || '')) continue;
        mesh.geometry.computeBoundingBox();
        _wheelBox.copy(mesh.geometry.boundingBox).applyMatrix4(_rel.multiplyMatrices(_relInv, mesh.matrixWorld));
        wheelBottom = Math.min(wheelBottom, _wheelBox.min.y);
        _springBox.union(_wheelBox);
      }
      // Where the wheel meets the ground, in the root's frame (the glb's, z
      // not mirrored), its grip and its axle: `groundFriction`'s contacts.
      _rel.multiplyMatrices(_relInv, node.matrixWorld).decompose(_springPos, _springQuat, _relScale);
      const axle = new THREE.Vector3(1, 0, 0).applyQuaternion(_springQuat);
      // The bundle that steers it: every vanilla plane hangs its tail wheel
      // under a `RotationalBundle` with `setInputToYaw c_PIYaw` (+-20 or 25
      // degrees, `CorsairWheelBack`, `SpitfireWheel1Dummy`). Its servo is the
      // rig's own, so the wheel drawn and the wheel that grips are one angle.
      let steer = null;
      for (let n = node.parent; n && n !== root && !steer; n = n.parent) {
        const yaw = n.userData?.rig?.axes?.yaw;
        if (yaw?.input !== STEER_INPUT || yaw.driver !== 'position') continue;
        _rel.multiplyMatrices(_relInv, n.matrixWorld).decompose(_relPos, _relQuat, _relScale);
        const pivot = new THREE.Vector3(0, 1, 0).applyQuaternion(_relQuat);
        steer = { control: n.userData.rig.control || 'vehicle', axis: { ...yaw }, pivot: [pivot.x, pivot.y, pivot.z],
                  // Where the bundle turns the wheel about, and its servo law
                  // (`aircraft-ground-law.js`).
                  origin: [_relPos.x, _relPos.y, _relPos.z], automaticReset: n.userData.rig.automaticReset !== false };
      }
      // The spring's law (`aircraft-ground-law.js`): its anchor (the node, the
      // root's frame), the col0 vertex 0 `checkVsTerrain` drops on the ground
      // (the collision child's first vertex; the node itself for a spring
      // with none), `setStrength` and `setDamping`.
      const col0 = node.children.find(c => c.isMesh && c.geometry?.attributes?.position
        && (c.userData?.collision || c.geometry.userData?.collision) && /collision_0(_\d+)?$/i.test(c.name || ''));
      _rel.multiplyMatrices(_relInv, node.matrixWorld).decompose(_relPos, _relQuat, _relScale);
      const anchor = [_relPos.x, _relPos.y, _relPos.z];
      let vertex = anchor;
      // Every col0 vertex where the layer has more than three: `checkVsTerrain`
      // tests them all and the law drops the lowest (`aircraft-ground-law.js`
      // `legProbe`). BF1918's wheels are 24-vertex rings.
      let vertices = null;
      if (col0) {
        _rel.multiplyMatrices(_relInv, col0.matrixWorld);
        const attr = col0.geometry.attributes.position;
        _wheelV.fromBufferAttribute(attr, 0).applyMatrix4(_rel);
        vertex = [_wheelV.x, _wheelV.y, _wheelV.z];
        // Counted as the layer's own vertices: a buffer may repeat one per face.
        const seen = new Map();
        for (let i = 0; i < attr.count; i++) {
          _wheelV.fromBufferAttribute(attr, i);
          const key = `${_wheelV.x.toFixed(5)},${_wheelV.y.toFixed(5)},${_wheelV.z.toFixed(5)}`;
          if (!seen.has(key)) seen.set(key, _wheelV.clone().applyMatrix4(_rel));
        }
        if (seen.size > 3) vertices = [...seen.values()].map(p => [p.x, p.y, p.z]);
      }
      wheels.push({
        anchor,
        vertex,
        ...(vertices ? { vertices } : {}),
        strength: part?.strength ?? 0,
        damping: part?.damping ?? 0,
        id: node.name,
        grip: part?.grip ?? null,
        contact: _springBox.isEmpty()
          ? [_springPos.x, _springPos.y, _springPos.z]
          : [(_springBox.min.x + _springBox.max.x) / 2, _springBox.min.y, (_springBox.min.z + _springBox.max.z) / 2],
        axle: [axle.x, axle.y, axle.z],
        ...(steer ? { steer } : {}),
      });
    }
  });
  if (!engines.length) return null;
  const vectored = engines.some(engine => engine.offNose > LIFT_ENGINE_ANGLE);
  // The engine's box (COL-14). The search without the selector classes finds
  // the cockpit LOD of every fixed-wing aircraft in vanilla, XPack1, XPack2,
  // DC and DC Final, and the control stick of DC's AH-6 family, so a
  // helicopter takes it only from a tree the exporter has stamped with each
  // LodObject's `selectorKind`; an older tree keeps the whole-tree box.
  let stamped = false;
  root.traverse(node => { if (node.userData?.selectorKind !== undefined) stamped = true; });
  const box = !vectored || stamped ? inertiaGeometryBox(root, options.collisionMeshes ?? null) : null;
  return {
    mass: physics.mass,
    drag: physics.drag ?? CORSAIR.drag,
    dragLaw: 'box',
    engineLaw: true,
    inertiaLaw: 'geometry',
    inertiaPairing: 'xyz',
    ...(vectored ? { vectored: true } : {}),
    gravity: GRAVITY,
    inertiaModifier: physics.inertiaModifier || [1, 1, 1],
    size: box ?? hullGeometry(root).size,
    groundClearance: Number.isFinite(wheelBottom) && wheelBottom < 0 ? -wheelBottom : CORSAIR.groundClearance,
    throttleRate,
    // The first gear is the undercarriage the sound and a replay's lever read.
    gear: gears[0] ?? null,
    gears,
    engines,
    surfaces,
    wheels,
  };
}

/** An aircraft: a `Vehicle` plus the model that turns inputs into state. */
export class Aircraft extends Vehicle {
  /**
   * @param {{spec?: object, modelsBase?: string, cockpit?: boolean}} [options]
   */
  constructor(node, parent, options = {}) {
    super(node, parent, options);
    // An aircraft's key channels feed its flight laws (a latched throttle, the
    // stick), so its RotationalBundles keep the surface servo
    // (`vehicle-base.js` `holdsAngle`); a ship takes them back.
    this.holdsKeyAxes = false;
    // A table handed over (a ship's, a test's), else the aircraft's own data,
    // else the Corsair for a tree that carries none.
    this.spec = options.spec || aircraftSpec(node, options) || CORSAIR;
    /** Each LandingGear channel (`aircraftSpec`'s `gears`): its heights, revs,
     *  where it sits, and the lever its parts read. */
    this.gears = gearsOf(this.spec);
    this.#splitGearChannels();
    this.surfaces = this.spec.surfaces.map(spec => new Surface(spec));
    for (const surface of this.surfaces) {
      surface.key = `${keyOf(this.control, surface.axis.input)}/pitch`;
    }
    this.extraServos = this.surfaces.filter(surface => !surface.servoLaw)
      .map(surface => [surface.key, surface.axis]);
    // A steered wheel's bundle, on the key its rig part has (`servoAxes`): a
    // table flown without its node tree still turns the wheel.
    for (const wheel of this.spec.wheels ?? []) {
      if (!wheel.steer) continue;
      this.extraServos.push([`${keyOf(wheel.steer.control, wheel.steer.axis.input)}/yaw`, wheel.steer.axis]);
    }
    this._servos = null;
    this.engines = this.spec.engines.map(engine => ({
      id: engine.id,
      // `ObjectTemplate.engineType`, carried because `waterGate` splits on its
      // bit 3 and the two rules are opposites: without it a ship's screw, which
      // is authored BELOW the waterline, would take the aircraft rule and have
      // its throttle zeroed every step.
      engineType: engine.engineType ?? null,
      position: new THREE.Vector3(
        engine.position[0], engine.position[1], -engine.position[2]),
      // `getCurrentRatio` = 3.5 * setDifferential / gearRatioCurve[100].
      // `setTorque` is NOT in it: it only scales `getCurrentTorque`, whose one
      // caller in the whole binary is `feedbackLoop`, which spends it on the
      // RPM accumulator behind the engine sound.
      ratio: ENGINE_RATIO_SCALE * engine.differential / GEAR_RATIO,
      // `setTorque`, carried for the ONE thing it does to the simulation:
      // `getCurrentTorque()` divides the gearbox's load by it (TANK-13), so on
      // a vehicle whose rev state is modelled it sets the top speed. Unused by
      // an aircraft here, which has no rev state.
      torque: engine.torque,
      differential: engine.differential,
      fadeSpeed: engine.noPropellerEffectAtSpeed,
    }));
    /**
     * Every airframe built from its data (`aircraftSpec`'s `engineLaw`, and
     * `CORSAIR`) flies every engine on the engine's own law: its own axis
     * through the bundles above it, its own throttle axis (an idle floor on a
     * helicopter's collective, a negative minimum on a plane's), its own
     * gearbox. `this.engines` stays built for the code that only reads
     * positions (audio, bots); the thrust comes from these. A table without
     * it (a ship's, `shipSpec`) keeps the pedal spool and the nose thrust,
     * which `ship.js` runs its own gearbox behind.
     *
     * `vectored` is narrower: an engine off the nose, which is what hovers.
     */
    this.vectored = !!this.spec.vectored;
    this.engineLaw = this.vectored || !!this.spec.engineLaw;
    this.lawEngines = this.engineLaw
      ? this.spec.engines.map(engine => new VectoredEngine(engine)) : [];
    /**
     * `Engine+0x142`, the running flag, for the engines on the engine law:
     * while it is clear they take no input and their revs are held at zero.
     * The engine sets it on TemplateMessage 4 and clears it on 5 and on
     * critical damage (0x14/0x15, `Engine::handleMessage` `0x0823e730`); a
     * page that knows when the seat empties or the hull goes critical says so
     * here (`vehicle-instance.js`, `world-vehicle-tick.js`).
     */
    this.engineRunning = true;
    this._inputOf = name => this.input(name);
    /**
     * The engine whose revs the propeller or rotor turns at and the
     * `state.throttle` the rest of the page reads: the first Engine that spins
     * something (`spinsChildren`), else the first. `engineRpm` answers by name
     * for the one the `.ssc` is loaded on.
     */
    this.rotorEngine = this.engineLaw
      ? (this.lawEngines[this.spec.engines.findIndex(engine => engine.spins)] ?? this.lawEngines[0])
      : null;
    /**
     * The engine a holding spawner reads (`hull-bodies.js`
     * `holdSpawnedCraft`, AI-121's `getEngineFromChildsAndSiblings`): the
     * airframe's Engine nearest its root, the first in order among equals.
     * That the walk takes the shallowest is INFERRED from its name (children
     * and siblings, then down), not read. It is not `rotorEngine`: GCMOD's
     * A-Wing family nests a lift engine (`AWingVTOLEngine`, throttle wound
     * backwards, `setAcceleration 500/0/-10000` clipped to 0..100) in a rack
     * ahead of the main one, so W left the first engine at 0 revs and every
     * escape pod and fighter in a capital ship's hangar sat on its hold for
     * good on GC_Taskforce, GC_Vanguard and GC_Tanaab (2026-11-12).
     */
    this.holdEngine = this.engineLaw ? this.#shallowestEngine() : null;
    /** The engine each gear asks its revs of: the one it hangs under. */
    this.gearEngines = this.gears.map(gear => (this.engineLaw
      ? (this.lawEngines.find(engine => engine.id === gear.engine) ?? null) : null));
    this.gearEngine = this.gearEngines[0] ?? null;
    /** The Wings hung under a part the rig turns, and how to pose them. */
    this.#bindPosedMounts();
    /** The ground's `materialFriction` under a world (x, z), injected like
     *  `groundHeight` (`level-terrain.js`); a vectored airframe's wheels spend
     *  it (`groundFriction`). */
    this.surfaceFriction = typeof options.surfaceFriction === 'function' ? options.surfaceFriction : null;
    /** Each wheel's static latch (`addFriction`'s bit 0x80), by index. */
    this._wheelLatch = [];
    this.inertia = boxInertia(this.spec.mass, this.spec.size,
                              this.spec.inertiaModifier, this.spec.inertiaLaw,
                              this.spec.inertiaPairing);
    /**
     * The undercarriage on the dedicated server's own per-tick law
     * (`aircraft-ground-law.js`, ledger AIRGND-1..AIRGND-5): a fixed-wing
     * airframe whose wheels are springs stands on them, and its root takes the
     * engine's one Euler step a 30 Hz tick, in the air as on the ground. Null
     * keeps the ride-height clamp, `settle` and `groundFriction`: a helicopter
     * (`vectored`), a table without spring data, `options.groundLaw: false`.
     */
    this.groundLaw = this.engineLaw && !this.vectored && options.groundLaw !== false
      && wheelsCarryLaw(this.spec.wheels) ? createGroundLaw(this.spec.wheels) : null;
    this.groundHeight = () => -Infinity;
    // Below this a surface is in the water and makes ten times the lift.
    // Off by default: the page that knows where the sea is should say so.
    this.waterHeight = Number.isFinite(options.waterLevel) ? options.waterLevel : -Infinity;
    // A seaplane's `FloatingBundle`s, in the body frame (`bodyForces`): FHSW's
    // Catfish carries four. A ship replaces these with her own.
    const inverse = new THREE.Quaternion().copy(this.state.orientation).invert();
    this.floats = node ? floatNodesOf(node).map(float => ({
      ...float,
      local: new THREE.Vector3(float.offsetX, float.offsetY, float.offsetZ).applyQuaternion(inverse),
    })) : [];
    this.footprint = this.spec.size ? this.spec.size[0] * this.spec.size[2] : 0;
    // Airborne-from-rest would just belly-flop; a plane parked on the strip has
    // its gear down and no airspeed, which is the honest starting state.
    this.#lowerGears();
  }

  /** An aircraft's spin (`state.angularVelocity`) is kept in the world
   *  frame, not in body rates: what `DrivenBody` reads and writes. */
  get spinIsWorld() { return true; }

  /**
   * Whether the body world pushes this hull out of the terrain
   * (`BodyWorld.#drivenTerrain`): an airframe on the server's ground law,
   * awake and not pinned by its spawner. Retail's collision pass drops every
   * mobile part's col0 vertices on the ground and moves the root by each
   * part's push-out (SPAWN-28, COL-9); a sleeping root's parts are not tested
   * (TANK-20).
   */
  get hullPushOut() {
    const law = this.groundLaw;
    if (!law || !(law.sleepiness > 0)) return false;
    // A plane shot down in the air glides down on this same law with its
    // engine stopped (`world-vehicle-tick.js` `stepFallingWrecks`) and
    // crashes where its origin reaches its ride height
    // (`vehicle-wrecks.js` `hasLanded`); held out of the ground by its
    // wings it would tumble on them for seconds before that.
    if (this.fallingWreck) return false;
    return !(this.held ?? spawnHoldOf(this.node)?.released === false);
  }

  /**
   * The radius `Wing::handleMessage` divides by: the root's
   * `BCompositeObject::getBoundingRadius` (lnxded `0x08165630`, COL-22), the
   * larger of a node's own geometry radius and, over its children, the
   * child's distance plus the child's radius. Read off the hull's node once.
   */
  criticalLiftRadius() {
    if (this._criticalRadius == null) this._criticalRadius = compositeRadius(this.node);
    return this._criticalRadius;
  }

  /**
   * The hull went critical (TemplateMessage 0x14, sent by its Armor on the
   * crossing, HP-13/HP-17): every Wing's lift pair is scaled by where the
   * Wing sits across the hull. `Wing::handleMessage` (lnxded `0x08250bf0`,
   * the 0x14 branch `0x08250d70`..`0x08250ee0`):
   *
   *     f = (wing.absolutePosition.x - root.absolutePosition.x + R) / (2 R)
   *     f = clamp(f, 0.1, 1)             (0.1 at `0x086b1ca0`)
   *     if (armor.getLastHitPlace().x < 0) f = 1 - f     (1.0 at `0x086ba8d4`)
   *     wing.wingLift = f * template.wingLift            (`+0x148`)
   *     wing.flapLift = f * template.flapLift            (`+0x14c`)
   *
   * with `R` the root's bounding radius and the last hit place the hit
   * point less the root's position (`GameServer::_giveDamage` `0x0814b996`).
   * Both are WORLD x, not the hull's own lateral axis: a plane flying along
   * the world's x has every wing at the same x and keeps half its lift on
   * each, one flying along z loses one side and rolls. `PhysicsWing::
   * updatePhysics` (`0x0824ed30`) reads the instance's pair each tick, so
   * the scale is taken once, here, and holds until the recovery (0x13 puts
   * the template's pair back, `0x08250cac`). Destruction (0x15) writes the
   * destroyed byte alone (`0x08250d5a`), so a wreck keeps whatever it had.
   *
   * @param {number} hitX the last hit place's world x (0 where unknown: the
   *   engine's test is `< 0`, so 0 does not mirror)
   */
  criticalLift(hitX = 0) {
    const radius = this.criticalLiftRadius();
    if (!(radius > 0)) return;
    for (const surface of this.surfaces) {
      const x = _r.copy(surface.attach).applyQuaternion(this.state.orientation).x;
      let f = clamp((x + radius) / (2 * radius), CRITICAL_LIFT_FLOOR, 1);
      if (hitX < 0) f = 1 - f;
      surface.coeff = surface.coeffFull * f;
    }
    this.liftIsCritical = true;
  }

  /** The recovery out of critical (0x13), or a fresh hull on its pad. */
  fullLift() {
    for (const surface of this.surfaces) surface.coeff = surface.coeffFull;
    this.liftIsCritical = false;
  }

  /** The body world moved the hull out of the ground: the law's last
   *  collision pass moves with it, so `rebase` does not read the push-out
   *  as a correction (the wheels ride along, their compression unchanged). */
  onHullPushed(dp) {
    const law = this.groundLaw;
    if (!law) return;
    for (const pose of [law.last, law.prev]) {
      pose.pos.x += dp[0]; pose.pos.y += dp[1]; pose.pos.z += dp[2];
    }
    // `solveImpulse`'s Spring branch moves a wheel by its own push-out less
    // the root's along the contact normal, clamped to 0..1 m (COL-21): a
    // wheel the hull's push already lifted clear is compressed only by what
    // is left. The wheels' pass ran first here (`collideWheels`), so the
    // hull's push comes off afterwards. Every hull part's push counts, where
    // the engine takes the root part's alone; an airframe's hull is its root.
    for (const leg of law.legs) {
      const p = leg.push;
      const len = Math.hypot(p.x, p.y, p.z);
      if (!(len > 0)) continue;
      // From the unclamped depth the pass found, as the engine clamps once.
      const along = (dp[0] * p.x + dp[1] * p.y + dp[2] * p.z) / len;
      const raw = leg.contact && leg.depth < 0 ? -leg.depth : len;
      const left = Math.min(1, Math.max(0, raw - along));
      leg.depth += along;
      p.multiplyScalar(left / len);
    }
  }

  /** The closing speed a hull contact took off, as `solveImpulse` posts it:
   *  an acceleration (and its moment, world frame, about the origin) into the
   *  accumulators the next root step spends (COL-9). Returns false off the
   *  law, where `DrivenBody` lands it at once, as for the land drives. */
  takeContactAcceleration(acc, racc) {
    const law = this.groundLaw;
    if (!law) return false;
    law.acc.x += acc[0]; law.acc.y += acc[1]; law.acc.z += acc[2];
    law.racc.x += racc[0]; law.racc.y += racc[1]; law.racc.z += racc[2];
    return true;
  }

  /**
   * A hull part's terrain contact through `addFriction` (`0x0825b6e0`), as the
   * engine runs it on every part the collision pass touched: ContactGrip, the
   * part's static latch, its rolling resistance into the accumulators and its
   * friction one more sample in the mean the wheels began this tick
   * (`collideWheels`), which the next root step spends.
   */
  hullFriction(response, partPos) {
    const law = this.groundLaw;
    if (!law || !response.count) return;
    _hullFrictionBody.law = law;
    _hullFrictionBody.pos = this.state.position;
    addFriction(response, _hullFrictionBody, partPos);
    response.clearContacts();
  }

  /** The rig parts again (a cockpit graft re-indexes them), each gear's on
   *  its own channel. Called by `Vehicle`'s constructor before `gears`. */
  collect() {
    super.collect();
    if (this.gears) this.#splitGearChannels();
  }

  /** Every gear channel down: the state byte the constructor writes (PHY-25). */
  #lowerGears() {
    this.state.inputs.set(GEAR_INPUT, 0);
    for (const gear of this.gears) this.state.inputs.set(gear.input, 0);
  }

  /**
   * The rig parts of a gear past the first read its own lever: their axes'
   * `c_PILandingGear` becomes the channel `aircraftSpec` gave the gear
   * (`c_PILandingGear:1`, ...), which `isGearInput` still reads as a gear.
   */
  #splitGearChannels() {
    const channel = new Map();
    for (const gear of this.gears) {
      if (gear.input === GEAR_INPUT) continue;
      for (const name of gear.nodes ?? []) channel.set(name, gear.input);
    }
    if (!channel.size) return;
    for (const part of this.parts ?? []) {
      if (part.node?.userData?.templateKind !== 'LandingGear') continue;
      const input = channel.get(part.node.name);
      if (!input) continue;
      part.axes = Object.fromEntries(Object.entries(part.axes).map(([axis, spec]) =>
        [axis, isGearInput(spec.input) ? { ...spec, input } : spec]));
    }
    this._servos = null;
  }

  /**
   * Each surface whose Wing hangs under a turning part (`posedMountOf`): the
   * rest rotations, and for each turning part the servo entries its rig axes
   * read, in the order `applyRig` multiplies them. A part the page has no rig
   * for (a table flown without its tree) stays at rest.
   */
  /** `holdEngine`: the law engine whose node has the fewest ancestors under
   *  the airframe's root, the first in spec order among equals. */
  #shallowestEngine() {
    let best = null;
    let bestDepth = Infinity;
    this.spec.engines.forEach((engine, i) => {
      let depth = 0;
      let node = this.node?.getObjectByName?.(engine.id) ?? null;
      if (!node) depth = Infinity - 1;
      while (node && node !== this.node) { depth++; node = node.parent; }
      if (depth < bestDepth) { bestDepth = depth; best = this.lawEngines[i] ?? null; }
    });
    return best ?? this.lawEngines[0] ?? null;
  }

  /** `|revs|` a holding spawner tests against 0.1 (`holdEngine`'s), or
   *  undefined off the engine law, where `state.throttle` stands in. */
  get holdRevs() {
    return this.holdEngine ? Math.abs(this.holdEngine.revs) : undefined;
  }

  #bindPosedMounts() {
    for (const [i, surface] of this.surfaces.entries()) {
      const mount = this.spec.surfaces[i].posedMount;
      if (!mount) continue;
      surface.posed = {
        segments: mount.segments.map(seg => {
          const part = (this.parts ?? []).find(p => p.node?.name === seg.node);
          const axes = part ? Object.entries(part.axes)
            .filter(([, spec]) => spec.driver !== 'rate')
            .map(([axis, spec]) => ({ axis, spec, key: this.servoKey(part, axis, spec) })) : [];
          return { pre: new THREE.Quaternion().fromArray(seg.pre), axes };
        }),
        tail: new THREE.Quaternion().fromArray(mount.tail),
      };
    }
  }

  /**
   * `Wing::handleUpdate` (lnxded `0x08250950`) hands each PhysicsWing its
   * Wing's absolute transformation every tick, so a Wing under a turning part
   * lifts along the part's present pose: a folded wing's aileron lifts
   * sideways until the fold's LandingGear spreads it.
   */
  poseSurfaces() {
    const { surfaces } = this.state;
    for (const surface of this.surfaces) {
      const posed = surface.posed;
      if (!posed) continue;
      _posedMount.identity();
      for (const seg of posed.segments) {
        _posedMount.multiply(seg.pre);
        for (const { axis, spec, key } of seg.axes) {
          multiplyAxisRotation(_posedMount, axis, axisAngle(spec, surfaces.get(key) ?? 0));
        }
      }
      surface.setMount(_posedMount.multiply(posed.tail));
    }
  }

  /** Where a surface's hinge has actually got to, degrees. */
  deflection(surface) {
    if (surface.servoLaw) return surface.reg.angle;
    return axisAngle(surface.axis, this.state.surfaces.get(surface.key) ?? 0);
  }

  /**
   * The throttle one engine may use this step, or `null` for "no thrust".
   *
   * `PhysicsEngine::updatePhysics` tests the engine node's own world height
   * against the water level and then splits on `engineType & 8`
   * (`0x0824cc89`/`0x0824d047`). An aircraft has that bit clear, and its rule is
   * the one implemented here: **below the waterline the throttle is zeroed** —
   * a ditched plane's propeller stops pulling. A ship has it set and gets the
   * mirror, which `ship.js` overrides in.
   *
   * `waterHeight` is -Infinity until the page says where the sea is, so on a
   * land map this is never taken.
   */
  waterGate(_engine, worldY) {
    return worldY < this.waterHeight ? 0 : this.state.throttle;
  }

  /**
   * Accelerations and moments that are neither a surface's nor an engine's.
   *
   * Nothing for an aircraft: `PhysicsSpring` is stood in for by `settle` and
   * there is no third node type on a plane. A `FloatingBundle` is one
   * (`ship.js`), and so would a `LandingGear` be if it made force.
   */
  bodyForces(accel, moment, _h) {
    // A seaplane's floats, the ship's float law (`body-float.js`
    // `floatAcceleration`, PHY-3), so it rides the sea and taxies off it:
    // FHSWEurope Biak's Catfish sank under its pilot and drowned. Nothing for
    // an aircraft with no `FloatingBundle`.
    if (!this.floats?.length || !Number.isFinite(this.waterHeight)) return;
    const s = this.state;
    for (const float of this.floats) {
      _floatArm.copy(float.local).applyQuaternion(s.orientation);
      _floatRel.copy(s.velocity).add(_floatSpin.crossVectors(s.angularVelocity, _floatArm));
      const a = floatAcceleration(float, {
        nodeY: s.position.y + _floatArm.y,
        waterLevel: this.waterHeight,
        verticalSpeed: _floatRel.y,
        angle: float.angle || 0,
        sinkOffset: float.sinkOffset || 0,
        drag: this.spec.drag,
        mass: this.spec.mass,
        areaXZ: this.footprint,
      });
      if (a === 0) continue;
      _floatForce.set(0, a, 0);
      accel.add(_floatForce);
      moment.add(_floatTorque.crossVectors(_floatArm, _floatForce));
    }
  }

  /**
   * `Engine::handleUpdate` (`0x0823e120`), once per engine tick, for a table
   * flown on the pedal (`engineLaw` false).
   *
   * Nothing here: an aircraft's gearboxes are its `lawEngines`', advanced in
   * `integrate`. `ship.js` implements it for a ship's single rev state.
   */
  advanceEngines(_dt) {}

  /**
   * `PhysicsEngine::feedbackLoop` (`0x0824c850`), once per engine per thrust
   * evaluation of `noseThrust`, with `K` before the ratio. A ship's
   * (`ship.js`); an aircraft's engines keep their own load
   * (`VectoredEngine.thrust`).
   */
  noteThrust(_engine, _k, _throttle) {}

  /**
   * Body drag, added to the accumulator.
   *
   * `-drag * v`, which is what this file has always done and is **not** the
   * engine's law: `PhysicsNode` takes the box form
   * (`accel += -drag*|relV|/mass * (Ax*proj0 + Ay*proj1 + Az*proj2)`,
   * physics.md §3), quadratic in speed and area-scaled. The linear form is a
   * fitted stand-in whose coefficient came out of the Corsair's measured
   * terminal speeds, and replacing it is a flight-model job, not this stream's.
   * `ship.js` runs the box law, because a ship's terminal speed is nothing at
   * all without the submerged drag multiplier.
   */
  applyDrag(_accel, _h, _moment) {
    if (this.spec.dragLaw === 'box') { this.applyBoxDrag(_accel, _moment); return; }
    _accel.addScaledVector(this.state.velocity, -this.spec.drag);
  }

  /**
   * `PhysicsNode`'s box drag, the law every live vehicle root runs (physics.md
   * §3, ledger PHY-4; lnxded `0x08252f50` / `0x08253280`):
   *
   *   accel  += -drag |v| / mass * (Ax proj0(v) + Ay proj1(v) + Az proj2(v))
   *   angAcc += -drag |w| / mass * ((Ay+Az) proj0(w) + (Ax+Az) proj1(w) + (Ax+Ay) proj2(w))
   *
   * with `Ax = (pi/4) DY DZ` and the rest, the ellipses in the geometry box's
   * faces. The same arithmetic `ship.js` runs for a hull (there with the
   * submersion scale). An aircraft built from its own data (`aircraftSpec`)
   * takes it; `CORSAIR` keeps the fitted `-drag v`, because every flight test is
   * calibrated on it. Under the box law the four vanilla fighters whose AI
   * `maxSpeed` is 60 (Spitfire, Yak9, Zero, Mustang) top out at 57.4..59.5 m/s
   * on the deck; under `-drag v` they reached 45.5..51.3 (ledger AI-75).
   */
  applyBoxDrag(accel, moment) {
    const k = this.spec;
    const [dx, dy, dz] = k.size;
    if (!(k.drag > 0) || !(k.mass > 0)) return;
    const ax = BOX_AREA * dy * dz, ay = BOX_AREA * dx * dz, az = BOX_AREA * dx * dy;
    _qi.copy(this.state.orientation).invert();
    const v = this.state.velocity;
    const speed = v.length();
    if (speed > 1e-9) {
      _flow.copy(v).applyQuaternion(_qi);
      _force.set(_flow.x * ax, _flow.y * ay, _flow.z * az).applyQuaternion(this.state.orientation);
      accel.addScaledVector(_force, -k.drag * speed / k.mass);
    }
    if (!moment) return;
    const w = this.state.angularVelocity;
    const rate = w.length();
    if (rate < 1e-9) return;
    _flow.copy(w).applyQuaternion(_qi);
    _force.set(_flow.x * (ay + az), _flow.y * (ax + az), _flow.z * (ax + ay))
      .applyQuaternion(this.state.orientation);
    moment.addScaledVector(_force, -k.drag * rate / k.mass);
  }

  /**
   * `medium`: the one multiplier on a surface's lift.
   *
   * `1 - clamp(y/1000, 0, 1)` in air, flat 10 below the water surface. Both
   * from `PhysicsWing::updatePhysics`. The first is a hard service ceiling —
   * at 1000 m a Refractor wing makes nothing whatever — and the second is why
   * a ship's `HullWing` steers at all.
   */
  medium(y) {
    if (y < this.waterHeight) return SUBMERGED_MEDIUM;
    return 1 - clamp(y / AIR_DENSITY_ZERO_AT_HEIGHT, 0, 1);
  }

  /**
   * The lift regulator's servo command, once per frame.
   *
   * `PhysicsWing::updatePhysics`, the branch gated on the template's
   * regulate-enabled flag:
   *
   * ```
   * refFlow = parentForward * |v|
   * command = clamp((calculateLift(refFlow, surfaceUp, coeff)
   *                  + calculateNeutralLift(refFlow, -setPitchOffset, coeff)
   *                    * setWingToRegulatorRatio
   *                  + setRegulateToLift) * getGravity() * 0.101833, -1, +1)
   * ```
   *
   * Two things follow, and both are load-bearing. The reference flow is the
   * *body's forward axis*, not the real one — so the regulator is a
   * speed-scheduled trim device and knows nothing about angle of attack; it
   * cannot save a stalled aircraft, and it goes on making lift when the nose is
   * nowhere near the flight path. And `calculateNeutralLift` (client
   * `0x00580280`) is the surface's own undeflected lift at its authored
   * incidence, so `setWingToRegulatorRatio` is a feed-forward that discounts
   * it. Equilibrium is exactly "this surface holds `setRegulateToLift`".
   *
   * The command is an *input* in -1..1, not an angle: it lands in the same slot
   * a player input would and the ordinary +-2 degree servo chases it at
   * `setMaxSpeed 30`. So the loop is proportional, and it saturates.
   */
  regulate() {
    const s = this.state;
    const speed = s.velocity.length();
    _fwd.copy(FORWARD).applyQuaternion(s.orientation);
    _refFlow.copy(_fwd).multiplyScalar(speed);
    for (const surface of this.surfaces) {
      if (!surface.regulateToLift) continue;
      surface.orient(this.deflection(surface), _qs);
      _up.copy(UP).applyQuaternion(_qs.premultiply(s.orientation));
      const lift = calculateLift(_refFlow, _up, surface.coeff);
      _up.copy(UP).applyQuaternion(_qs.copy(surface.rest).premultiply(s.orientation));
      const neutral = calculateLift(_refFlow, _up, surface.coeff);
      this.setInput(surface.axis.input, clamp(
        (lift + neutral * surface.wingToRegulatorRatio + surface.regulateToLift)
        * -this.spec.gravity * GRAVITY_NORMALISER, -1, 1));
    }
  }

  /**
   * One tick, or as many as `dt` holds.
   *
   * An aircraft (`engineLaw`) runs the engine's tick whole, once per
   * `1/ENGINE_TICK` of `dt`, so `integrate(0.1)` is exactly three
   * `integrate(1/30)`: each Engine's `handleUpdate` first (its throttle axis
   * and gearbox, on the load the previous tick's thrust left), then the root's
   * one integration step (`step`), then the gear (`LandingGear::handleUpdate`).
   * A table flown on the pedal (a ship's) keeps its spool, its own gearbox
   * (`advanceEngines`) and its sub-steps.
   */
  integrate(dt) {
    const s = this.state;
    const k = this.spec;
    if (this.autoFirstPerson && !this.firstPerson) this.setFirstPerson(true);

    if (this.engineLaw) {
      let ticks = Math.max(1, Math.round(dt * ENGINE_TICK));
      let h = dt / ticks;
      if (this.groundLaw) {
        // Whole server ticks off an accumulator (LOOP-1), whatever a caller
        // hands it: the spring's damper and the friction's one delta-v a tick
        // are per tick, not per second.
        const law = this.groundLaw;
        law.clock += Math.max(0, dt);
        ticks = Math.floor(law.clock / LAW_TICK + 1e-6);
        law.clock = Math.max(0, law.clock - ticks * LAW_TICK);
        if (ticks > 8) ticks = 8;
        h = LAW_TICK;
      }
      for (let i = 0; i < ticks; i++) {
        // Each Engine's own roll axis takes `c_PIThrottle`
        // (`calculateAndClipAngle`, GUN-2: under `setAutomaticReset 1` it
        // ramps to `input * maxRotation` at `|acceleration|` and back to rest
        // when the key is let go, clipped into `[minRotation, maxRotation]`),
        // `T1` is that angle over `maxRotation.z`, and the revs chase
        // `2*(T1 - L)` (TANK-12). A Corsair's W takes five seconds to open
        // fully and S closes it to `T1 = -0.6`, reverse thrust.
        if (this.groundLaw) this.#recordedTick(h);
        else this.#lawTick(h);
      }
      // What the propeller or rotor turns at and the note reads is the rev
      // state, not the key: `Engine::updateSound` (lnxded `0x0823e930`) hands
      // the patch `|PhysicsEngine+0xa0|` as its control 0, `Engine::Rpm`, and
      // stops the patch while `Engine+0x142` is clear; the spin is the same
      // revs (`PhysicsEngine::updatePhysics`'s tail, `0x0824cc9c`).
      if (this.rotorEngine) s.throttle = clamp(Math.abs(this.rotorEngine.revs), 0, 1);
      this.advancePropeller(dt, this.engineRunning);
    } else {
      // A ship's pedal spools: `throttleMin` -1, whose Engine declares
      // `setMinRotation 0/0/-4000` and whose `K = 0.1*|throttle| + e*|e|` is
      // signed, so a negative throttle is astern; then its gearbox in
      // `Engine::handleUpdate`'s slot, once per engine tick on the load the
      // previous tick left (`ship.js`, `engine-revs.js`, TANK-12/TANK-13).
      const wanted = clamp(this.input('c_PIThrottle'), k.throttleMin ?? 0, 1);
      const gap = wanted - s.throttle;
      const spool = k.throttleRate * dt;
      s.throttle = Math.abs(gap) <= spool ? wanted : s.throttle + Math.sign(gap) * spool;
      this.advanceEngines(dt);
      this.advancePropeller(dt, true);
      const steps = Math.max(SUBSTEPS, Math.round(dt * SUBSTEP_RATE));
      const h = dt / steps;
      for (let i = 0; i < steps; i++) this.step(h);
      this.autoGear();
    }
    s.airspeed = s.velocity.length();

    this.applyTransform();
    this.applyRig();
  }

  /** One engine tick on the per-tick law: the engines' `handleUpdate`, the
   *  step, the gear. */
  #lawTick(h) {
    for (const engine of this.lawEngines) {
      engine.advance(h, engine.pinnedInput ?? (engine.input ? this.input(engine.input) : 0), this.engineRunning);
    }
    this.step(h);
    this.autoGear();
  }

  /** The mutable state a law tick reads and writes, as one list for
   *  `drive-history.js`. */
  #historyRoots() {
    return [this.state, this.groundLaw, this.lawEngines, this.surfaces, this._wheelLatch];
  }

  /** One law tick, kept: the inputs it ran on and the whole state it ended
   *  in, so a correction can start again from any of the last
   *  `HISTORY_TICKS` (`rewind`). `tickId` counts the ticks run. */
  #recordedTick(h) {
    const inputs = new Map(this.state.inputs);
    this.#lawTick(h);
    this.tickId = (this.tickId ?? 0) + 1;
    const hist = this._history ??= [];
    const entry = hist.length >= HISTORY_TICKS ? hist.shift() : {};
    entry.id = this.tickId;
    entry.h = h;
    entry.inputs = inputs;
    // Whether its spawner held it this tick (`hull-bodies.js`
    // `holdSpawnedCraft` sets it from outside): a tick run again is held or
    // free as it was.
    entry.held = this.held;
    entry.snap = snapshotOf(this.#historyRoots(), HISTORY_SKIP, entry.snap);
    hist.push(entry);
  }

  /**
   * The server's state at a tick this airframe ran, adopted there and the
   * ticks since run again on their own inputs: the retail client's way of
   * taking a correction (`readControlObjectState`, TANK-25), as
   * `TrackedVehicle.rewind` does for a land hull. The delta reconciler it
   * replaces added the acked tick's error to the present a round trip late;
   * the lab Bf109 under it ran 8.5 mm median and 31 mm vertically an ack off
   * the server in a dive, where the per-tick law itself holds 0.4
   * (`features/aircraft-flight-law`). The wheels' springs are re-derived at
   * the corrected pose by `rebase` (AIRGND-3) on the first tick run again.
   *
   * @param {number} id the `tickId` the server's state belongs to
   * @param {{x:number, y:number, z:number, q?:number[], v?:number[], body?:object}} pose
   * @returns {{error: number, errorY: number}|false}
   */
  rewind(id, pose) {
    const hist = this._history;
    const at = hist && typeof id === 'number' ? hist.findIndex(e => e.id === id) : -1;
    if (at < 0) return false;
    const s = this.state;
    const was = hist[at].snap[0].position;
    const plan = { error: Math.hypot(pose.x - was[0], pose.z - was[2]), errorY: Math.abs(pose.y - was[1]) };
    const keep = new Map(s.inputs);
    const keepHeld = this.held;
    restoreInto(this.#historyRoots(), hist[at].snap, HISTORY_SKIP);
    s.position.set(pose.x, pose.y, pose.z);
    if (pose.q) s.orientation.set(pose.q[0], pose.q[1], pose.q[2], pose.q[3]).normalize();
    if (pose.v) s.velocity.set(pose.v[0], pose.v[1], pose.v[2]);
    if (pose.body) this.adopt(pose.body);
    hist[at].snap = snapshotOf(this.#historyRoots(), HISTORY_SKIP, hist[at].snap);
    try {
      for (let k = at + 1; k < hist.length; k++) {
        const e = hist[k];
        restoreInto(s.inputs, e.inputs, HISTORY_SKIP);
        this.held = e.held;
        this.#lawTick(e.h);
        e.snap = snapshotOf(this.#historyRoots(), HISTORY_SKIP, e.snap);
      }
    } finally {
      // The page's own present inputs; the gear's lever is the replay's.
      this.held = keepHeld;
      const levers = this.gears.map(gear => [gear.input, s.inputs.get(gear.input)]);
      restoreInto(s.inputs, keep, HISTORY_SKIP);
      for (const [input, value] of levers) if (value !== undefined) s.inputs.set(input, value);
    }
    s.airspeed = s.velocity.length();
    return plan;
  }

  /**
   * The rest of the server's state at a tick, on top of the pose and velocity
   * already set (`net-relay.js` `hullBodyOf`, the page frame): spin, the
   * accumulators and the sleep flag the root's step spends, and each
   * Engine's revs, throttle angle and load (each on the wire at 0.8 of its
   * value, the angle over its limit, TANK-28). An aircraft's spin is kept in
   * the world frame.
   */
  adopt(body) {
    const s = this.state, law = this.groundLaw;
    if (body.w) s.angularVelocity.fromArray(body.w);
    if (law) {
      if (body.acc) law.acc.fromArray(body.acc);
      if (body.racc) law.racc.fromArray(body.racc);
      if (body.fr) law.fr.fromArray(body.fr);
      if (body.rfr) law.rfr.fromArray(body.rfr);
      // `rebase` keeps these over its own pass on the next tick.
      law.adopted = !!(body.acc && body.fr);
      if (body.sleep === true) law.sleepiness = 0;
      else if (body.sleep === false && law.sleepiness <= 0) law.sleepiness = AIR_SLEEP_TICKS;
    }
    // As in presentEngines, a rotor with no input need not have a wire
    // record. Older feeds expose only the first engine.
    const rows = body.engines ?? (body.engine ? [body.engine] : []);
    const wired = rows.length ? this.lawEngines.filter(engine => engine.input) : [];
    const paired = wired.length === rows.length ? wired : this.lawEngines;
    for (let i = 0; i < rows.length; i++) {
      const e = rows[i], engine = paired[i];
      if (!e || !engine) continue;
      if (e.disabled || e.running === false) engine.revs = 0;
      else if (Number.isFinite(e.revs)) engine.revs = e.revs * ENGINE_WIRE;
      if (Number.isFinite(e.load)) engine.load = e.load * ENGINE_WIRE;
      if (Number.isFinite(e.roll) && engine.maxRotationZ) engine.roll.angle = e.roll * ENGINE_WIRE * engine.maxRotationZ;
    }
  }

  /**
   * The ground or the sea under (x, z), whichever is higher: the surface the
   * undercarriage and the airborne test measure height over. `groundHeight`
   * is the floor the airframe stops on, and that is the sea BED (ledger
   * COL-4/PHY-16: a plane meets the heightfield, water pushes nothing), so
   * "height above the surface" needs the sea added back without making it
   * solid.
   */
  surfaceHeight(x, z) {
    const floor = this.groundHeight(x, z);
    return Number.isFinite(this.waterHeight) && !(floor >= this.waterHeight) ? this.waterHeight : floor;
  }

  /**
   * The undercarriage, as `LandingGear::handleUpdate` (lnxded `0x08241470`)
   * runs it: a state byte (`+0x142`, down at construction) that goes DOWN
   * when the gear's own height over the terrain or the sea is under
   * `setGearDownHeight` and the revs of the Engine it hangs under are at or
   * under `setGearDownEngineInput`, and UP when the height is over
   * `setGearUpHeight` and the revs are at or over `setGearUpEngineInput`
   * (template `+0x1b0` / `+0x1b8` / `+0x1b4` / `+0x1bc`, named by `makeScript`
   * `0x08241ba0`; up is tested second, so it wins). Its three axes then take
   * +1 or -1 and the RotationalBundle servo moves them (`c_PILandingGear` 1
   * and 0 here). A gear with no Engine above it reads the down input as its
   * revs. `getCurrentDifferentialRPM(0)` is the revs themselves for a
   * `c_ETPlane` (`0x0824c990`). Height alone never moves it: a Corsair
   * parked on Midway's deck, 20-odd metres over the sea, keeps its gear down
   * at idle, and one diving at full power keeps it up to the deck.
   *
   * `revs` is a replay's recorded value; otherwise the gear's engine's.
   * A table with no `gear` (a ship's) keeps the old height thresholds, and
   * asks its floor every step whatever they are: `Ship.hullFloor` records the
   * bed contact `settle` reads.
   */
  autoGear(revs = null) {
    const s = this.state;
    const k = this.spec;
    if (k.gear === undefined) {
      const floor = this.groundHeight(s.position.x, s.position.z);
      const agl = s.position.y - (Number.isFinite(floor) ? floor : 0);
      const lowered = this.input('c_PILandingGear');
      if (lowered < 1 && agl > k.gearUpAltitude) this.setInput('c_PILandingGear', 1);
      else if (lowered > 0 && agl < k.gearDownAltitude) this.setInput('c_PILandingGear', 0);
      return;
    }
    // Each LandingGear on its own byte (`gears`): a folding wing's gear
    // spreads it at 0 m and revs 0.01 whatever the legs are doing.
    for (const [i, gear] of this.gears.entries()) {
      _r.set(gear.offset[0], gear.offset[1], gear.offset[2]).applyQuaternion(s.orientation).add(s.position);
      const floor = this.surfaceHeight(_r.x, _r.z);
      const height = _r.y - floor;
      const engine = this.gearEngines[i];
      const rpm = revs ?? (engine ? engine.revs : gear.downEngineInput);
      let up = this.input(gear.input) >= 0.5;
      if (height < gear.downHeight && rpm <= gear.downEngineInput) up = false;
      if (height > gear.upHeight && rpm >= gear.upEngineInput) up = true;
      this.setInput(gear.input, up ? 1 : 0);
    }
  }

  /** A replay's recorded flight (`Vehicle.presentKinematic`): the throttle
   *  spooled at the airframe's own rate, the gear on the recorded revs, then
   *  the propeller, the servos and the rig. */
  presentKinematic(dt, throttle = 0, running = true, engines = null) {
    this.state.airspeed = this.state.velocity.length();
    // A hull with no gear (a ship) has none to move, and a recorded pose
    // needs no bed contact.
    if (this.spec.gear) this.autoGear(throttle);
    // `presentEngines` runs inside, after the throttle's spool and before the
    // propeller reads the revs (`Vehicle.presentKinematic`).
    super.presentKinematic(dt, throttle, running, engines);
  }

  /**
   * The rev state a replayed hull's engines are at, which is what the note
   * reads (`engineRpm`). `integrate` advances each law engine's gearbox every
   * tick; a presented hull runs no physics, so without this the gearboxes sit
   * at the 0 they were made with and every replayed aircraft's note is the
   * idle's whatever its propeller is doing (the 2026-10-11 report: a Spitfire
   * flown at full power sounded like one standing on the strip, since the
   * engine laws landed on 2026-10-07).
   *
   * `recorded` is the recording's own engines (`replay-recording.js`
   * `enginesAt`: `{ revs, running, disabled }` each, in the order the
   * template made them), and they are the engine's own revs. A recorded
   * engine goes to the engine whose throttle axis takes an input -- the
   * Engines the server networks; a helicopter's two rotor Engines bind none
   * and the recorder never sees them -- or, where the counts disagree, in
   * order over all of them; a lone recorded engine is the one that spins the
   * propeller. Every other engine (and every engine of a recording with no
   * `g` records at all) takes the spooled throttle on its throttle channel
   * and rests elsewhere: the estimate the note had before the laws. An
   * engine with no input at all runs its own law (below).
   */
  presentEngines(dt, running, recorded = null) {
    if (!this.engineLaw) return;
    const engines = this.lawEngines;
    const wired = engines.filter(engine => engine.input);
    let paired = [];
    if (recorded?.length) {
      if (recorded.length === wired.length) paired = wired;
      else if (recorded.length === engines.length) paired = engines;
      else if (recorded.length === 1) paired = [wired.includes(this.rotorEngine) ? this.rotorEngine : (wired[0] ?? engines[0])];
    }
    const spooled = clamp(Math.abs(this.state.throttle), 0, 1);
    for (const engine of engines) {
      const i = paired.indexOf(engine);
      if (i >= 0) {
        const e = recorded[i];
        engine.revs = running && e.running && !e.disabled ? e.revs : 0;
      } else if (!engine.input) {
        // An Engine that binds no input is never recorded and has no pedal:
        // its gearbox runs on its own constant `T1` while the engine runs,
        // which is the whole of what turns Flettner_LeftRotor and _RightRotor
        // (`engine-spin.js`, PHY-30).
        engine.advance(dt, engine.pinnedInput ?? 0, running);
      } else {
        engine.revs = running && engine.input === 'c_PIThrottle' ? spooled : 0;
      }
    }
  }

  spoolThrottle(dt, wanted) {
    const s = this.state;
    const k = this.spec;
    const target = clamp(wanted, k.throttleMin ?? 0, 1);
    const gap = target - s.throttle;
    const spool = (k.throttleRate || 1) * dt;
    s.throttle = Math.abs(gap) <= spool ? target : s.throttle + Math.sign(gap) * spool;
  }

  /** One step of the rigid body: an engine tick for an aircraft, a sub-step
   *  of one for a ship. */
  step(h) {
    const s = this.state;
    const k = this.spec;

    // The servos run in the step, never once a frame. The regulator is a
    // proportional loop closed through a rate-limited servo, with a gain of
    // about 3. An aircraft keeps the engine's order within a tick: the servos
    // move toward last tick's commands (`Wing::handleUpdate`), the lift is
    // read at the new deflections, and the regulators write next tick's
    // command from the same state (`PhysicsWing::updatePhysics`'s tail),
    // before the root integrates. A ship's table keeps the order it has
    // always had: the command first, then the servo.
    if (!this.engineLaw) this.regulate();
    this.advanceSurfaces(h);
    for (const surface of this.surfaces) {
      if (surface.servoLaw) clipAngleStep(surface.reg, surface.axis, this.input(surface.axis.input), h);
    }
    this.poseSurfaces();

    // On the server's law the tick starts from the accumulators the last
    // tick left (gravity, the collision pass's rolling resistance), and the
    // springs push first (`aircraft-ground-law.js`).
    const law = this.groundLaw;
    if (law && (this.held ?? spawnHoldOf(this.node)?.released === false)) {
      // Pinned by its spawner (`hull-bodies.js` `holdSpawnedCraft`, which
      // sets the pose and the ship's velocity each tick): no physics, and a
      // fresh stand on its wheels when it is let go.
      law.fresh = true;
      law.last.valid = false;
      law.prev.valid = false;
      return;
    }
    if (law) {
      rebaseGroundLaw(this, law, s, this.engineRunning, -k.gravity);
      if (law.fresh) settleLegs(this, law, s);
      stepSteering(law, this.input(STEER_INPUT), h);
      _accel.copy(law.acc);
      _moment.copy(law.racc);
      applySprings(law, s, _accel, _moment);
    } else {
      _accel.set(0, 0, 0);
      _moment.set(0, 0, 0);
    }

    // Every surface, including the ones that take no input. The fin and the
    // regulators are why an aircraft that has never touched a control still
    // weathervanes and still holds itself up.
    for (const surface of this.surfaces) {
      surface.orient(this.deflection(surface), _qs);
      _up.copy(UP).applyQuaternion(_qs.premultiply(s.orientation));
      _r.copy(surface.apply).applyQuaternion(s.orientation);
      // The flow AT THE SURFACE, not at the centre of mass. This term is the
      // whole of aerodynamic damping: a rolling aircraft gives its ailerons a
      // vertical velocity component and their own lift opposes the roll.
      _flow.copy(s.velocity).add(_arm.crossVectors(s.angularVelocity, _r));
      const lift = calculateLift(_flow, _up, surface.coeff)
        * this.medium(s.position.y + _r.y);
      const a = -clamp(lift, -SURFACE_LIFT_CLAMP, SURFACE_LIFT_CLAMP);
      _force.copy(_up).multiplyScalar(a);
      _accel.add(_force);
      // Applied at the surface's own world position, so the off-centre ones
      // make the pitch, roll and yaw moments. This is the line that replaces
      // every commanded body rate the model used to carry.
      _moment.add(_arm.crossVectors(_r, _force));
    }

    // Thrust. `PhysicsEngine::updatePhysics`, `0x0057bfb0`:
    //
    //   rho = 1 - clamp(y/airDensityZeroAtHeight, 0, 1)
    //   e   = throttle - rho*(vel . fwd)/setNoPropellerEffectAtSpeed
    //   K   = 0.1*|throttle| + e*|e|
    //   F   = fwd * K * getCurrentRatio()
    //
    // `e*|e|` is a SIGNED SQUARE, not the linear fade this file used to carry,
    // and it goes negative above the fade speed: a propeller past
    // `setNoPropellerEffectAtSpeed` is a powerful airbrake, which is what caps
    // a dive far below `g/drag`. And `rho` multiplies only the *speed* term, so
    // thrust does not fade with altitude — it grows, because a high aircraft's
    // propeller does not know how fast it is going. The 1000 m ceiling is a
    // lift ceiling only.
    if (this.engineLaw) this.lawThrust(h);
    else this.noseThrust();

    // Anything the body carries that is neither a surface nor an engine. Empty
    // for an aircraft; a ship's eight `FloatingBundle`s are here, and because
    // they land in `_moment` as well their differing depths are what rights the
    // hull (`ship.js`).
    this.bodyForces(_accel, _moment, h);

    if (!law) _accel.y -= k.gravity;
    this.applyDrag(_accel, h, _moment);
    if (this.engineLaw) this.regulate();

    if (law) {
      // A turning engine keeps the root awake; then the root's step and the
      // collision pass over the wheels, whose push and friction the next
      // tick spends.
      for (const engine of this.lawEngines) wakeOnRevs(law, engine.revs);
      if (stepRoot(law, s, _accel, _moment, this.inertia, k.mass, h)) clearAccumulators(law, -k.gravity);
      collideWheels(this, law, s, this.engineRunning, -k.gravity);
      s.grounded = law.contacts > 0;
      // Failsafe, not suspension: an origin under the ground (nothing the
      // engine has; a hole in the page's own floor) is put back on it.
      const under = this.groundHeight(s.position.x, s.position.z);
      if (Number.isFinite(under) && s.position.y < under) {
        s.position.y = under;
        if (s.velocity.y < 0) s.velocity.y = 0;
      }
      return;
    }

    // Angular, in the body frame, which is the only one the inertia tensor is
    // diagonal in. The engine has no gyroscopic term (`updateRotationalPhysics`
    // `0x082539e0`, ledger COL-8): it adds each body axis's share of the
    // torque over that axis's inertia to a world-axis omega and turns the body
    // about it, which is this step without `omega x I.omega`. Every aircraft
    // runs that. With the term, a DC UH-60 (`inertiaModifier .2/.6/.6`) turned
    // two seconds of pedal into a 38 deg/s roll. A ship's table (`engineLaw`
    // false) still carries it.
    _qi.copy(s.orientation).invert();
    _torque.copy(_moment).applyQuaternion(_qi).multiplyScalar(k.mass);
    _omega.copy(s.angularVelocity).applyQuaternion(_qi);
    const I = this.inertia;
    if (this.engineLaw) {
      _gyro.set(0, 0, 0);
    } else {
      _iw.set(I.x * _omega.x, I.y * _omega.y, I.z * _omega.z);
      _gyro.crossVectors(_omega, _iw);
    }
    _omega.x += (_torque.x - _gyro.x) / I.x * h;
    _omega.y += (_torque.y - _gyro.y) / I.y * h;
    _omega.z += (_torque.z - _gyro.z) / I.z * h;
    const rate = _omega.length();
    if (rate > 1e-9) {
      _axis.copy(_omega).divideScalar(rate);
      s.orientation.multiply(_spin.setFromAxisAngle(_axis, rate * h)).normalize();
    }
    s.angularVelocity.copy(_omega).applyQuaternion(s.orientation);

    s.velocity.addScaledVector(_accel, h);
    s.position.addScaledVector(s.velocity, h);

    // Ground. Real collision against buildings is a separate problem; this is
    // only the heightfield and the sea, so the plane cannot fall through Wake.
    const floor = this.groundHeight(s.position.x, s.position.z);
    if (Number.isFinite(floor) && s.position.y < floor + k.groundClearance) {
      s.position.y = floor + k.groundClearance;
      if (s.velocity.y < 0) s.velocity.y = 0;
      s.grounded = true;
      this.settle(h, floor);
      if (this.vectored || k.wheels?.length) this.groundFriction(h);
    } else {
      s.grounded = false;
      this._wheelLatch.length = 0;
    }
  }

  /**
   * What holds a helicopter still on the ground: its wheels' friction.
   *
   * Every Desert Combat helicopter stands on `c_PGFDummyGrip` springs (the
   * AH-64's three, the UH-60's three, the Mi-24's four), and a bare DummyGrip
   * (0x20) runs the ordinary contact path of `ResponsePhysics::addFriction`
   * (lnxded `0x0825b6e0`; physics.md §6, ledger PHY-2): each touching wheel asks
   * for its whole tangential contact velocity back, clamped to a Coulomb disc
   * of `A * N.y * 1.5 * 9.82 / 30` m/s a tick, and latches static once it fits
   * inside that, holding until a demand passes 1.5 times it. `A` is the mean of
   * the two materials' `materialFriction` (a vehicle's is the `Material`
   * default 1.0, collision-response.md §8). No normal load enters it: a
   * helicopter light on its skids is held as hard as a parked one. A
   * `c_PGFRollGripWhenOccupied` wheel (DC Final's Mi-24 and Mi-8, the Harrier)
   * is rewritten each tick to RollGrip while the hull is occupied and to
   * ContactGrip while it is empty (`PhysicsSpring::updatePhysics`); RollGrip
   * asks back only the velocity along the wheel's axle.
   *
   * The idle floor's thrust is well under the airframe's weight, but its axis
   * is the engine's own and a hull standing nose-high on its gear tilts it, so
   * without this the AH-64 crept off at 2.6 m/s after 10 s with nobody
   * touching it. The engine's grip is a velocity change per 30 Hz tick; here
   * it is taken per sub-step, at the same budget per second, and applied as a
   * velocity change, so a held contact cancels the sub-step's creep outright.
   * The contact normal is the clamp's own, straight up: the aircraft model
   * stands a hull on the heightfield by its lowest wheel and has no slope under
   * it.
   *
   * A fixed-wing aircraft read from its tree comes here too, and this is the
   * whole of how it is steered on the ground. Every vanilla plane's three
   * wheels are `c_PGFRollGripWhenOccupied`: flown, each gives back only the
   * velocity along its axle, so the ground roll is untouched; empty, they are
   * ContactGrip and hold the parked hull. The tail wheel hangs under a
   * `RotationalBundle` on `c_PIYaw` (`steer`), and a wheel turned 20 degrees
   * at the tail swings the hull at any speed it is rolling at. Before, the
   * only yaw on the ground was the rudder's lift, which goes with the square
   * of the airspeed: nothing at a taxi. Every wheel is taken as touching
   * while the hull is on its clamp; a tail lifted off the strip in the
   * takeoff roll is not modelled. A table with no wheels (`CORSAIR`) does not
   * come here.
   */
  groundFriction(h) {
    const s = this.state;
    const wheels = this.spec.wheels?.length ? this.spec.wheels : [BELLY_CONTACT];
    const ground = this.surfaceFriction ? this.surfaceFriction(s.position.x, s.position.z) : DEFAULT_SURFACE_FRICTION;
    const mu = 0.5 * (WHEEL_MATERIAL_FRICTION + (Number.isFinite(ground) ? ground : DEFAULT_SURFACE_FRICTION));
    // Per second, `A * 1.5 * 9.82`; this sub-step's share of it.
    const kinetic = mu * COULOMB_KINETIC_COEFFICIENT * COULOMB_GRAVITY * h;
    const breakaway = COULOMB_STATIC_MULTIPLIER * kinetic;
    _gfDv.set(0, 0, 0);
    _gfMoment.set(0, 0, 0);
    let touching = 0;
    for (let i = 0; i < wheels.length; i++) {
      const wheel = wheels[i];
      const grip = liveGrip(wheel.grip, this.engineRunning);
      // EngineDummyGrip spins the wheel and leaves the solver; NoGrip clears
      // the latch. Neither is a sample in the mean.
      if (grip === 0 || (grip & GRIP_ENGINE_DUMMY) === GRIP_ENGINE_DUMMY) {
        this._wheelLatch[i] = false;
        continue;
      }
      _r.set(wheel.contact[0], wheel.contact[1], wheel.contact[2]).applyQuaternion(s.orientation);
      _gfWant.copy(s.velocity).add(_arm.crossVectors(s.angularVelocity, _r));
      _gfWant.y = 0;
      if (grip & GRIP_ROLL) {
        _gfAxle.set(wheel.axle[0], wheel.axle[1], wheel.axle[2]);
        if (wheel.steer) {
          // Turned about its bundle's own up axis by the angle `applyRig`
          // poses the bundle at (the glb's yaw is the negation of the
          // engine's, `vehicle-base.js` `SIGN`).
          const key = `${keyOf(wheel.steer.control, wheel.steer.axis.input)}/yaw`;
          const angle = -axisAngle(wheel.steer.axis, s.surfaces.get(key) ?? 0) * RAD;
          _gfAxle.applyAxisAngle(_arm.set(wheel.steer.pivot[0], wheel.steer.pivot[1], wheel.steer.pivot[2]), angle);
        }
        _gfAxle.applyQuaternion(s.orientation);
        _gfAxle.y = 0;
        const len = _gfAxle.length();
        if (len < 1e-6) { _gfWant.set(0, 0, 0); } else {
          _gfAxle.divideScalar(len);
          // The contact's own velocity along the axle, taken before `_gfWant`
          // is overwritten: read after the copy it was the axle against
          // itself, 1, and every occupied RollGrip wheel pushed a constant
          // -axle whatever the hull was doing (the Harrier slid off its pad
          // and yawed into a spin with nobody touching a key).
          const along = _gfWant.dot(_gfAxle);
          _gfWant.copy(_gfAxle).multiplyScalar(-along);
        }
      } else {
        _gfWant.negate();
      }
      const demand = _gfWant.length();
      let latched = this._wheelLatch[i] === true;
      if (latched) {
        if (demand > breakaway) { latched = false; _gfWant.multiplyScalar(kinetic / demand); }
      } else if (demand > kinetic) {
        _gfWant.multiplyScalar(kinetic / demand);
      } else {
        latched = true;
      }
      this._wheelLatch[i] = latched;
      _gfDv.add(_gfWant);
      _gfMoment.add(_arm.crossVectors(_r, _gfWant));
      touching += 1;
    }
    if (!touching) return;
    // `addFrictionAtAbsolutePosition`: a MEAN over the touching parts, at each
    // one's own contact, so the rotation takes its share through the inertia.
    // Only the share about the vertical: the wheels' pitch and roll moments
    // are answered in the engine by the same wheels' contact impulses, which
    // this model stands in for with its clamp and `settle`, so passing them
    // on here tipped a parked AH-64 back 12 degrees in 20 s.
    s.velocity.addScaledVector(_gfDv, 1 / touching);
    _qi.copy(s.orientation).invert();
    _omega.set(0, _gfMoment.y * this.spec.mass / touching, 0).applyQuaternion(_qi);
    const I = this.inertia;
    _omega.set(_omega.x / I.x, _omega.y / I.y, _omega.z / I.z).applyQuaternion(s.orientation);
    s.angularVelocity.add(_omega);
  }

  /**
   * Whether this airframe hovers on its collective: a vectored airframe whose
   * `c_PIThrottle` engines, weighted by their thrust ratio, push more up than
   * forward (every DC helicopter). The Harrier does not: W opens its forward
   * engine and closes its lift jets (their throttle axis runs the other way),
   * so it is flown like a plane.
   */
  get hovers() {
    if (!this.vectored) return false;
    if (this._hovers !== undefined) return this._hovers;
    let up = 0, ahead = 0;
    for (const engine of this.lawEngines) {
      if (engine.input !== 'c_PIThrottle' || !((engine.throttle?.direction ?? 1) > 0)) continue;
      engine.pose(_identityQuat, _fwd, _r);
      up += engine.ratio * Math.max(0, _fwd.y);
      ahead += engine.ratio * Math.max(0, -_fwd.z);
    }
    this._hovers = up > ahead;
    return this._hovers;
  }

  /**
   * How hard each stick channel turns the airframe from a hover, rad/s^2 per
   * unit of input: `{ pitch, roll, yaw }`, about the body's right, forward and
   * up axes. For a pilot that has to fly airframes whose cyclic authority
   * differs tenfold (an AH-64 rolls 17 degrees in the first second of full
   * stick, a Mi-24 two), not an engine quantity.
   *
   * Every vectored engine is taken at its share of a hover (its ratio times
   * how far it points up, scaled so the lift is `g`), posed once with its
   * racks at rest and once with each channel's racks at full deflection (the
   * `automaticReset` law's `input * maxRotation`), and the difference of
   * `r x F` goes through the inertia.
   */
  controlAuthority() {
    if (!this.vectored) return null;
    if (this._authority) return this._authority;
    let lift = 0;
    for (const engine of this.lawEngines) {
      engine.pose(_identityQuat, _fwd, _r);
      lift += engine.ratio * Math.max(0, _fwd.y);
    }
    const scale = lift > 0 ? this.spec.gravity / lift : 0;
    const out = { pitch: 0, roll: 0, yaw: 0 };
    for (const [channel, input] of [['pitch', 'c_PIPitch'], ['roll', 'c_PIRoll'], ['yaw', 'c_PIYaw']]) {
      _authority.set(0, 0, 0);
      for (const engine of this.lawEngines) {
        const thrust = engine.ratio * scale;
        engine.pose(_identityQuat, _g1, _r);
        const saved = [];
        for (const segment of engine.chain) {
          for (const a of segment.axes) {
            saved.push(a.reg.angle);
            if (a.axis.input === input && a.axis.automaticReset) {
              const x = a.axis.direction < 0 ? -1 : 1;
              a.reg.angle = clamp(x * (a.axis.max ?? 0), a.axis.min ?? 0, a.axis.max ?? 0);
            }
          }
        }
        engine.pose(_identityQuat, _g2, _arm);
        let n = 0;
        for (const segment of engine.chain) for (const a of segment.axes) a.reg.angle = saved[n++];
        _g2.sub(_g1).multiplyScalar(thrust);
        _authority.add(_g3.crossVectors(_arm, _g2));
      }
      // Per unit mass to angular acceleration, in the body frame.
      const I = this.inertia;
      const m = this.spec.mass;
      const alpha = [_authority.x * m / I.x, _authority.y * m / I.y, _authority.z * m / I.z];
      out[channel] = Math.abs(channel === 'pitch' ? alpha[0] : channel === 'roll' ? alpha[2] : alpha[1]);
    }
    this._authority = out;
    return out;
  }

  /**
   * `Engine::Rpm` for the Engine named `name` (the one its `.ssc` is loaded
   * on): `|PhysicsEngine+0xa0|`, which `Engine::updateSound` (`0x0823e930`)
   * hands the patch as its control 0 with no clamp, so a jet's revs past 1.0
   * reach its afterburner layer (DC's `C_F16_High` fades in over Rpm 1.0 to
   * 1.2, the gearbox's ceiling, TANK-12). An aircraft answers from that
   * engine's own gearbox; a table on the pedal (a ship's) returns null and
   * its note keeps `state.throttle`.
   */
  /**
   * The rev state of the Engine node `node` (`PhysicsEngine+0xa0`) on this
   * airframe's engine law, or null for a node it runs no engine for: the
   * lookup `Vehicle.advanceEngineLods` turns an input-less Engine's rotor by.
   * The k-th `c_ETPlane` Engine node of a name is the k-th engine of that
   * name in `spec.engines` (`aircraftSpec` walks the same tree in the same
   * order).
   */
  engineRevsOf(node) {
    if (!this.engineLaw || !node) return null;
    let byNode = this._engineByNode;
    if (!byNode) {
      byNode = this._engineByNode = new Map();
      const seen = new Map();
      this.node.traverse(n => {
        const data = n.userData;
        if (data?.templateKind !== 'Engine' || !FLOWN_ENGINE_TYPES.has(data.physics?.engineType)) return;
        const k = seen.get(n.name) ?? 0;
        seen.set(n.name, k + 1);
        const engine = this.lawEngines.filter(e => e.id === n.name)[k];
        if (engine) byNode.set(n, engine);
      });
    }
    const engine = byNode.get(node);
    return engine ? engine.revs : null;
  }

  engineRpm(name) {
    if (!this.engineLaw) return null;
    const engine = (name && this.lawEngines.find(e => e.id === name)) || this.rotorEngine;
    return engine ? Math.abs(engine.revs) : null;
  }

  /**
   * The thrust of a table flown on the pedal (a ship's): every engine pushes
   * along the NOSE on `state.throttle`, which `ship.js`'s `waterGate` turns
   * into its gearbox's revs. An aircraft's is `lawThrust`.
   */
  noseThrust() {
    const s = this.state;
    _fwd.copy(FORWARD).applyQuaternion(s.orientation);
    const along = s.velocity.dot(_fwd);
    for (const engine of this.engines) {
      _r.copy(engine.position).applyQuaternion(s.orientation);
      // The water gate. `engineType` bit 3 (`c_ETShip` = 9, `c_ETTorpedo` =
      // 0x19) versus bit 3 clear (`c_ETPlane` = 1) picks opposite rules at
      // `0x0824cc89`/`0x0824d047`, and an aircraft's is "an engine under water
      // makes no thrust". `waterGate` answers for both; the default is an
      // aircraft's, so nothing here changes for one.
      const throttle = this.waterGate(engine, s.position.y + _r.y);
      if (throttle === null) continue;
      const rho = 1 - clamp((s.position.y + _r.y) / AIR_DENSITY_ZERO_AT_HEIGHT, 0, 1);
      const e = throttle - rho * along / engine.fadeSpeed;
      const k = ENGINE_IDLE * Math.abs(throttle) + e * Math.abs(e);
      const a = k * engine.ratio;
      // `PhysicsEngine::feedbackLoop(K*fwd, fwd)` at `0x0824cfc1`, whose one
      // effect that survives the tick is the load the gearbox reads next tick.
      // Empty for an aircraft: `flight.js` feeds the pedal straight through, so
      // there is no rev state for a load to pull down.
      this.noteThrust(engine, k, throttle);
      _force.copy(_fwd).multiplyScalar(a);
      _accel.add(_force);
      // At the engine node, not the centre of mass — a nacelle 0.45 m above the
      // CoM and four nacelles out on a B17's wings.
      _moment.add(_arm.crossVectors(_r, _force));
    }
  }

  /**
   * The engine's own thrust law, one sub-step, for every aircraft.
   *
   * `PhysicsEngine::updatePhysics` (`0x0824cbb0`) per engine, on the
   * `VectoredEngine`'s own state: the bundles above it step first (a
   * helicopter's cyclic and pedals are `RotationalBundle`s tilting the hover
   * engines ±20 degrees), then the engine's `fwd` is read off the posed chain
   * and `F = fwd * K * getCurrentRatio()` goes on the root at the engine's own
   * position. `K` reads the gearbox's revs, which carry the throttle axis's
   * clip: an idle floor on a helicopter's collective (`setMinRotation
   * .../1500` holds `T1` at 0.3 with it down), a negative minimum on a
   * plane's (a Corsair's `-3000/5000` is reverse thrust on S). A fixed-wing
   * engine has no bundle above it and points along the nose (FHSW's Ar196's
   * sits two degrees off it), so this is the nose thrust with the gearbox's
   * revs in place of the pedal.
   *
   * The water rule is `c_ETPlane`'s (bit 3 clear, `0x0824cc89`): an engine
   * under the surface has its revs zeroed and makes nothing at all this
   * evaluation — the engine jumps straight to the propeller visual.
   */
  lawThrust(h) {
    const s = this.state;
    for (const engine of this.lawEngines) {
      engine.stepBundles(h, this._inputOf);
      engine.pose(s.orientation, _fwd, _r);
      const worldY = s.position.y + _r.y;
      // The water branch by the engine's bit 3: a plane's or a rocket's motor
      // is stopped under the surface, a torpedo motor pushes nothing above it.
      const wet = worldY < this.waterHeight;
      if (engine.waterEngine ? !wet : wet) { if (!engine.waterEngine) engine.revs = 0; continue; }
      const rho = 1 - clamp(worldY / AIR_DENSITY_ZERO_AT_HEIGHT, 0, 1);
      const k = engine.thrust(s.velocity.dot(_fwd), rho);
      _force.copy(_fwd).multiplyScalar(k * engine.ratio);
      _accel.add(_force);
      _moment.add(_arm.crossVectors(_r, _force));
    }
  }

  /**
   * What the undercarriage does that the aerodynamics cannot.
   *
   * Refractor stands a parked aircraft on three `Spring` wheels
   * (`CorsairWheelLeft`, `setStrength 24 / setDamping 12`, through
   * `PhysicsSpring::updatePhysics` at `0x0057f0d0`); modelling those is a
   * separate job — flight-model.md section 7 item 6. Two of their effects are
   * load-bearing for a takeoff and are stood in for here: the wheels hold the
   * wings level, and they stop the nose digging into the strip.
   *
   * Pitch-*up* is not damped, and deliberately: rotation is the aircraft
   * turning about its main wheels under elevator authority, and a ground
   * constraint that damped it would mean an aircraft that can never leave the
   * ground. What does stop it is the wheel it turns ONTO: `checkVsTerrain`
   * (`0x0825a960`) drops each spring's col0 vertex on the ground, `impulseOn`
   * pushes it out and `solveImpulse` posts half its closing speed back at the
   * contact every tick (collision-response.md sections 6.3, 6.4 and 7). With
   * the origin held on its clamp (the main gear's stand-in), that answer at an
   * aft contact is a nose-down turn about the origin, so a hull turning nose-up
   * stops on its tail wheel or rear skids: the Spitfire at 15.5 degrees, the
   * AH-64 at 5.75, the AH-6 at once. Before, nothing stopped it, and a
   * helicopter set down with a pitch rate stood itself on its tail.
   */
  settle(h, floor = NaN) {
    const s = this.state;
    _g1.copy(FORWARD).applyQuaternion(s.orientation);
    const digging = _g1.y < 0;
    if (digging) _g1.y = 0;
    if (_g1.lengthSq() < 1e-9) return;
    _g1.normalize();
    _g2.crossVectors(_g1, UP);
    if (_g2.lengthSq() < 1e-6) return;
    _g2.normalize();
    _g3.crossVectors(_g2, _g1).normalize();
    _basis.makeBasis(_g2, _g3, _g4.copy(_g1).negate());
    _qs.setFromRotationMatrix(_basis);
    s.orientation.slerp(_qs, 1 - Math.exp(-h / GROUND_LEVEL_TAU));

    _qi.copy(s.orientation).invert();
    _omega.copy(s.angularVelocity).applyQuaternion(_qi);
    _omega.z *= Math.exp(-h / GROUND_LEVEL_TAU);
    if (digging && _omega.x < 0) _omega.x = 0;
    s.angularVelocity.copy(_omega).applyQuaternion(s.orientation);

    // The wheels a nose-up turn drives into the ground (the doc comment).
    // Each contact's push is a turn about the body's X axis; only the
    // nose-down half is taken, since a nose-down turn into the ground is the
    // dig rule's above. The engine's half per 30 Hz tick, per sub-step.
    const wheels = this.spec.wheels;
    if (!wheels?.length || !Number.isFinite(floor)) return;
    // The contacts' floor is the clamp's: a wheel with no mesh of its own
    // (the AH-6's skids) has its contact at the spring node, deeper than the
    // clearance the clamp holds the origin at, and it must not read that as
    // being in the ground at rest.
    let low = 0;
    for (const wheel of wheels) low = Math.min(low, wheel.contact[1]);
    const ground = floor + Math.min(0, this.spec.groundClearance + low);
    const keep = 1 - Math.pow(0.5, h * 30);
    _g2.set(1, 0, 0).applyQuaternion(s.orientation);     // the pitch axis, world
    let push = 0;
    let rate = 0;
    for (const wheel of wheels) {
      _r.set(wheel.contact[0], wheel.contact[1], wheel.contact[2]).applyQuaternion(s.orientation);
      const depth = s.position.y + _r.y - ground;
      if (!(depth < 0)) continue;
      // How fast a unit (nose-up) pitch rate moves this contact up:
      // (axis x r).y. An aft contact's is negative, and only a nose-down
      // turn lifts it.
      const lever = _g2.z * _r.x - _g2.x * _r.z;
      if (!(lever < -0.05)) continue;
      push = Math.min(push, -depth / lever);
      const closing = s.velocity.y + (s.angularVelocity.z * _r.x - s.angularVelocity.x * _r.z);
      if (closing < 0) rate = Math.min(rate, -keep * closing / lever);
    }
    if (rate < 0) s.angularVelocity.addScaledVector(_g2, rate);
    if (push < 0) {
      s.orientation.premultiply(_spin.setFromAxisAngle(_g2, push)).normalize();
    }
  }

  /** Park the aircraft on the strip at its spawn, nose level, and step out. */
  reset() {
    if (this.autoFirstPerson) this.setFirstPerson(false);
    const s = this.state;
    s.velocity.set(0, 0, 0);
    s.angularVelocity.set(0, 0, 0);
    s.throttle = 0;
    s.airspeed = 0;
    s.propellerAngle = 0;
    s.propRpm = 0;
    s.surfaces.clear();
    s.inputs.clear();
    this.#lowerGears();
    for (const surface of this.surfaces) { surface.reg.angle = 0; surface.reg.speed = 0; }
    this.poseSurfaces();
    for (const engine of this.lawEngines) engine.reset();
    s.position.copy(this.node.userData.spawnPosition || s.position);
    s.orientation.copy(this.node.userData.spawnOrientation || s.orientation);
  }
}
