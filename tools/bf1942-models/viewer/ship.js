// A ship under way: the aircraft's own thrust law, two rudders, and buoyancy.
//
// Since 2026-10-23 a hull with a `c_ETShip` Engine and floats runs the
// dedicated server's own per-tick law instead, `ship-law.js` (ledger
// SHIPLAW-1..SHIPLAW-4, `features/ship-ground-law`), measured on the lab to
// under a millimetre an ack. What follows describes the pedal path it
// replaced, which still runs a hull on the sea bed (`#beachedTick`) and one
// built with `shipLaw: false`. Where the two disagree the law is the server's:
// the submerged drag scale is on the angular arm too (SHIPLAW-3), the rudders
// ramp at `setAcceleration` (SHIPLAW-4), and the depth is the col0's.
//
// There is **no ship-specific propulsion code in the engine at all.**
// `PhysicsEngine::updatePhysics` (`0x0824cbb0`) is one function for every
// engine type, and `c_ETShip = 9` — proved from
// `operator<<(ostream&, EngineType)` `0x0823ef60`, whose table reads
// 1 `c_ETPlane`, 2 `c_ETCar`, 6 `c_ETTank`, **9 `c_ETShip`**, 0x11
// `c_ETRocket`, 0x19 `c_ETTorpedo` — has bit 0 set, so a destroyer's screw
// runs the same `rho` / signed-square / `getCurrentRatio()` body a Corsair's
// propeller does. A car and a tank have bit 0 clear and return at the `& 1`
// gate, which is why they need `wheeled-vehicle.js` / `tracked-vehicle.js` and a ship
// does not.
//
// Bit 3 is the ship's own rule, read at `0x0824cc89`/`0x0824d047`:
//
//   screw BELOW the waterline  -> thrust runs (the normal case: `Fletcher_Engine`
//                                is authored at 0/-4/-40, absolute y about 16.2
//                                against a water level of 20)
//   screw ABOVE it, |throttle| > 0.02
//                              -> thrust is SKIPPED and the stored throttle is
//                                 pinned to 1.0
//
// A plane has bit 3 clear and gets the mirror rule: an engine under water has
// its throttle zeroed. Both live in `Aircraft.waterGate`, which this class
// overrides.
//
// Steering is two ordinary `Wing`s. `Fletcher_rudder` and `Fletcher_HullWing`
// declare `setWingLift 0 / setFlapLift 2` on `c_PIYaw` with opposite
// `setAcceleration` signs, so they deflect against each other and their lift,
// applied 55 m fore and aft of the centre, is a yaw couple. They work at all
// only because `PhysicsWing::updatePhysics` multiplies a surface below the
// water surface by a flat **10** (`SUBMERGED_MEDIUM` in `flight.js`) instead of
// the `1 - y/1000` air density — which is why `waterHeight` has to be set for a
// ship and why nothing else about the rudder is special.
//
// So a ship is an `Aircraft` with a different spec, one extra force
// (`FloatingBundle`, `body-float.js`) and the opposite water gate. What is NOT
// inherited is the drag: the linear `-drag*v` `flight.js` carries is a fitted
// stand-in, and for a ship it is not even the right order of magnitude —
// `Fletcher`'s `drag 3` against a `mass` of 2.5e6 through the box law with the
// submerged multiplier is the only thing that sets a terminal speed at all. See
// `applyDrag`.
//
// The throttle in that thrust law is NOT the pedal. It is
// `PhysicsEngine+0xa0`, the gearbox's rev state, and the gearbox has a load
// feedback whose divisor is the torque curve — `engine-revs.js` holds the whole
// of it, and it is what makes a destroyer move at a destroyer's speed. Without
// it a Fletcher accelerates as though the pedal were the engine.
//
// A ship also runs aground. `ResponsePhysics::checkVsTerrain` (`0x0825a960`) is
// the only caller of `setUnderWater` on the vehicle side, and the same function
// is where a hull meets the sea bed; `Ship.settle` is the beaching half of it.
//
// Divergences from the engine, all of them:
//
//  - **`underWater` is the box bottom's depth, not the lowest collision
//    vertex's.** The caller is now read: `ResponsePhysics::checkVsTerrain`
//    (`0x0825a960`) walks the object's collision vertices into world space,
//    keeps the **minimum world y** (seeded to 9999.0 at `ds:0x86d16d0`), asks
//    `dice::ref2::geom::terrainBase` (`0x087435f0`) for the water level through
//    vtable `+0x5c` (`PatchTerrain::getWaterLevel` `0x083d7a80`, which discards
//    both arguments and returns the level's flat scalar), and calls
//    `setUnderWater(waterLevel - minVertexY)` at `0x0825ac60` when the lowest
//    vertex is below the sea, `setUnderWater(0.0)` at `0x0825ad41` when it is
//    not. So `underWater` is **a depth in metres**, of one point: the keel.
//    This file takes that depth off the lowest corner of the hull's collision
//    box rather than off its lowest vertex, which are the same number for an
//    upright hull and differ by the hull's own roll when she leans.
//  - **Every hull reaches that call** (read 2026-10-15, `features/fhswe-
//    mechanics-audit` item 8). `n` is slot `+0x18` of the col0 mesh's
//    `ICollisionMesh`, `getVertexCount` (`SimpleCollisionMesh` `0x083ca7f0`,
//    through `BStandardMesh` `0x083b5290`); it is forced to 1 when `<= 3`
//    (`0x0825aa5c`), and when `> 10` the jump to `0x0825b04f` is a bow-and-
//    stern box pre-test that only gates the per-vertex terrain test and then
//    rejoins the loop at `0x0825aa7f` (`clearOfTheBed`). The minimum y and
//    `setUnderWater` run for every hull. Grounding is one `impulseOn` per
//    col0 vertex under the bed (`undersideSamples`); the box-bottom grid
//    below is the fallback for a hull with no col0 companion file.
//  - The geometry box is the **root object's own hull mesh**, found by walking
//    the LOD chain (`hullGeometry`), not every mesh drawn under the root. The
//    engine asks the object for its own `IGeometry` (IID `0x492fe0fe`), which is
//    the root's standard mesh: a Fletcher's turrets, climbing nets, ammo boxes,
//    depth-charge projectiles and water-effect sprites belong to child objects
//    and are not in it. Masts ARE in it — `FletcherComplex` measures
//    18.87 x 35.26 x 115.49 m — because they are part of the hull mesh.
//  - `getCurrentRatio()` is **not** rev-dependent, and the corpus's note that
//    it is comes from reading `PhysicsEngine+0xbc` as a rev. `0x0824ca70`
//    indexes the curve at `100*gear/numberOfGears` (`fild [ebx+0xbc]` over
//    `fild [edx+0x360]`), `+0xbc` is the **gear** (TANK-12, physics.md §5),
//    `EngineTemplate`'s ctor defaults `numberOfGears` to 1 (`0x0823f018`), and
//    no vanilla ship authors the word — so the index is 100 and the divisor is
//    0.94 at every rev. `Fletcher`'s 7.447 is exact, not a max-rev figure.
//  - The box law's **angular** half is now implemented too, and it does nothing:
//    at five degrees a second of yaw a Fletcher's own hull damps itself at
//    2.2e-9 rad/s², thirteen orders below what the rudders are doing. A ship's
//    turn is damped by her two `Wing`s and by nothing else — which is why the
//    steady turn rate barely moved when the inertia was corrected, and why the
//    correction shows up as **responsiveness** instead.
//  - The propeller visual's two-LOD spin (`revs*20` above a `|revs|` of 0.08,
//    `revs*400` below) and its blade/disc swap are keyed on the rev state
//    `+0xa0` (`0x0824cd1a`), which is `this.revs` here: `engineRevsOf` hands it
//    to `Vehicle.advanceEngineLods` (`engine-spin.js`, PHY-30), so a screw
//    spins up as fast as the thrust does. Until 2026-10-11 it ran on the
//    pedal's `state.throttle` and `advancePropeller`'s invented rates.

import * as THREE from 'three';
import { Aircraft } from './aircraft.js';
import { floatAcceleration, floatNodesOf, sinkRate } from './body-float.js';
import {
  currentRatio, currentTorque, loadSample, revAdvance,
} from './engine-revs.js';
import {
  COULOMB_GRAVITY, COULOMB_KINETIC_COEFFICIENT, SIMULATION_FPS,
} from './body-friction.js';
import { DEFAULT_TORQUE, shipSpec } from './ship-spec.js';
import { heldAxisStep } from './vehicle-base.js';
import { spawnHoldOf } from './spawned-craft.js';
import { createShipLaw, seedShipLaw, shipTick, SHIP_TICK } from './ship-law.js';

// Reading a ship out of its node tree (`hullGeometry`, `shipSpec`) is
// `ship-spec.js`, re-exported from here.
export { hullGeometry, shipSpec } from './ship-spec.js';

/** `ObjectTemplate.engineType` values whose bit 3 is set: the water rule. */
const WATER_ENGINE_TYPES = new Set(['c_ETShip', 'c_ETTorpedo']);

/** `|throttle| > 0.02`: the dead band the above-water branch tests. */
const WATER_THROTTLE_BAND = 0.02;

/** `1 + 24*min(depth/DY, 1)`: the 25.0 at `0x086ccce0`, again. */
const SUBMERGED_DRAG_TOP = 25;

/** `(pi/4)` — the box law's faces are ellipses inscribed in them. */
/** `3.14 * 0.25`, the engine's 3.14 and not pi (lnxded `0x082545b8`,
 *  client 0.785 at `0x8f733c`; SHIPLAW-3). */
const BOX_AREA = 3.14 * 0.25;

/**
 * The friction scalar `A` for a hull resting on a sea bed, when the page has
 * not said what the bottom is made of.
 *
 * `impulseOn` (`0x08258900`) writes `A = 0.5*(friction(matA) + friction(matB))`
 * — the mean of the two surfaces' `MaterialManager.materialFriction`, whose
 * vanilla table (physics.md §10) reads 0 default 1.0, 10/11 sand 0.8, 12 rock
 * 0.6. A steel hull (material 0) on sand is `0.5*(1.0 + 0.8)`. [data]
 */
const SEABED_FRICTION = 0.9;

/**
 * The hull's own footprint, as fractions of the collision box's bottom face.
 *
 * `ResponsePhysics::checkVsTerrain` (`0x0825a960`) drops **every** col0 vertex
 * on the heightfield and calls `impulseOn` for each one that is under it
 * (`0x0825ae1b`), so the engine's hull is pushed out of the ground along its
 * whole length, not at its origin. A hull grounded on its origin's column alone
 * puts a 265 m Yamato's bow 133 m inside an island before anything stops her —
 * and `BodyWorld.#drivenTerrainDamage` then bills her for a contact with the
 * face of whatever she is buried in. See §18 of `features/viewer-ships/README.md`.
 *
 * A grid over the box's bottom face rather than the hull's real vertex list,
 * because a `Ship` is built from the node tree's BOXES (`hullGeometry`), which
 * is all `keel`, `size` and `hullCentre` are; the box's bottom face is the same
 * surface those vertices lie on for an upright hull. The step is the vanilla
 * heightfield's own cell size, so no cell under the hull is stepped over.
 */
const HULL_SAMPLE_STEP = 4;

/** Never more than this many samples along or across, whatever the hull's size:
 *  a Yamato is 265 m long and 47 wide, which at a 4 m step would be 67 x 13. */
const HULL_SAMPLE_CAP = 33;

/**
 * A hull's footprint on its own col0: every layer-0 vertex, which is what
 * `ResponsePhysics::checkVsTerrain` (`0x0825a960`) tests against the bed, one
 * `impulseOn` per vertex under it (`0x0825ae18`). A layer of three vertices or
 * fewer is tested at its first vertex alone (`0x0825aa5c`). `layers` is
 * `[{ vertices }]` in the hull's frame, flat arrays. Returns `[x, y, z, ...]`,
 * or null when there is nothing to sample.
 */
export function undersideSamples(layers) {
  const out = [];
  for (const { vertices: v } of layers || []) {
    if (!v?.length) continue;
    const n = v.length / 3 <= 3 ? Math.min(1, v.length / 3) : v.length / 3;
    for (let i = 0; i < n; i++) out.push(v[3 * i], v[3 * i + 1], v[3 * i + 2]);
  }
  return out.length ? out : null;
}

/**
 * `checkVsTerrain`'s pre-test for a col0 of more than ten vertices
 * (`0x0825b04f`..`0x0825b2fd`): the terrain test runs unless BOTH the bow and
 * the stern end of the geometry box's centreline (`pos + Z * max.z`,
 * `pos + Z * min.z`) stand more than `R` over the bed, `R = 1.43 x` the box's
 * largest half-extent in x and y (`ds:0x86d16d4`), capped at 30
 * (`ds:0x86b01b4`). Nothing else changes: the water test runs either way.
 */
const PRETEST_VERTICES = 10;
const PRETEST_SCALE = 1.43;
const PRETEST_CAP = 30;

/** How many times a sub-step re-resolves the deepest penetration. The push-out
 *  is exact for a locally flat bed; a second and third pass catch a keel that
 *  straddles two slopes. */
const PUSH_OUT_PASSES = 3;

/** How many ticks after her last contact with the bed a hull stays on the
 *  page's beaching model rather than the law. [free] */
const BED_HOLD_TICKS = 8;

const _r = new THREE.Vector3();
const _force = new THREE.Vector3();

/**
 * How much of her weight the bed carries: what the floats do not, and never
 * less than `BED_BEARING_MIN` of it. The engine's Coulomb disc is a fixed
 * 13.3 m/s^2 whatever the load (no normal load enters it), so a hull that
 * touched the bottom with the water still holding her up stopped inside a
 * second and a hull-length. The owner (FEEDBACK 83) says retail's destroyer
 * grinds up the shallows and only grounds for good when it is driven up far
 * enough: the bed owes its friction in proportion to the part of her weight it
 * takes, with a floor over her engine's 1.5 m/s^2 so a keel on a flat shelf
 * still stops her.
 */
const BED_BEARING_MIN = 0.2;
function bedBearing(lift, gravity) {
  if (!(lift >= 0) || !(gravity > 0)) return 1;
  return Math.min(1, Math.max(BED_BEARING_MIN, 1 - lift / gravity));
}
const _arm = new THREE.Vector3();
const _spin = new THREE.Vector3();
const _rel = new THREE.Vector3();
const _qi = new THREE.Quaternion();
const _sample = new THREE.Vector3();
const _bedN = new THREE.Vector3();
const _cn = new THREE.Vector3();
const _cr = new THREE.Vector3();
const _cv = new THREE.Vector3();
const _cw = new THREE.Vector3();
const _ct = new THREE.Vector3();

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

/** A flat bed, for a caller that has installed no `groundNormal`. Every number
 *  W8-A measured on a sea bed of one gradient is unchanged by the footprint
 *  pass under this default. */
function flatNormal(_x, _z, out) {
  out.set(0, 1, 0);
  return out;
}

/** A ship: an `Aircraft` whose lift comes from the water rather than the air. */
export class Ship extends Aircraft {
  /** A ship's spin is kept in the world frame as an aircraft's is, but her
   *  contacts with the static world and other hulls (`DrivenBody`) are still
   *  read and posted as body rates, the reading her landing and docking runs
   *  were tuned on (Wake's LCVP beach landing, `test_sim_vehicles`). Moving
   *  her to the world frame is its own change, measured on her own runs. */
  get spinIsWorld() { return false; }

  constructor(node, parent, options = {}) {
    super(node, parent, { ...options, spec: options.spec || shipSpec(node) });
    // Its ramps hold where the key left them (a Daihatsu's, an LCVP's), as a
    // land hull's selectors do (`vehicle-base.js` `holdsAngle`).
    this.holdsKeyAxes = true;
    /** `hasMobilePhysics 0`: the engine runs, the hull never moves
     *  (`#staticTick`, PHY-17). */
    this.staticBody = node?.userData?.physics?.hasMobilePhysics === false;
    /** The flat sea. `PatchTerrain::getWaterLevel(x, z)` `0x083d7a80` discards
     *  both arguments, so one scalar is the whole of it — and it is what makes
     *  the rudder's `medium()` return 10 instead of 1. */
    this.waterHeight = Number.isFinite(options.waterLevel)
      ? options.waterLevel : -Infinity;
    /** The float nodes, each with its offset in the HULL's frame.
     *
     *  `floatNodesOf` measures world offsets — right for the law, which is a
     *  world-space call — but they have to be re-rotated every sub-step as the
     *  hull turns, so the spawn rotation is taken out of them once here. */
    const inverse = _qi.copy(this.state.orientation).invert();
    this.floats = floatNodesOf(node).map(float => ({
      ...float,
      local: new THREE.Vector3(float.offsetX, float.offsetY, float.offsetZ)
        .applyQuaternion(inverse),
    }));
    /** `DX*DZ`, the bounding-box footprint the float nodes' damping scales with
     *  — the same box the drag law's three faces come out of. */
    this.footprint = this.spec.size[0] * this.spec.size[2];
    /** How far the hull's own geometry box reaches below its origin, so the drag
     *  law can say how deep the box is, and how far its collision box does,
     *  which is what `setUnderWater` measures and what grounds her. */
    this.boxBottom = this.spec.boxBottom ?? 0;
    this.keel = this.spec.keel ?? this.boxBottom;
    /** `PhysicsEngine+0xa0`: the gearbox's rev state, which IS the throttle the
     *  thrust law reads. Not the pedal — see the file header. */
    this.revs = 0;
    /** `PhysicsEngine+0xa4` and `+0xac`: the load `feedbackLoop` accumulates
     *  during a tick and the gearbox reads at the start of the next. */
    this.load = 0;
    this.loadCount = 0;
    /**
     * The contact friction scalar `A` for the sea bed under her.
     *
     * A number, or a function of `(x, z)` the page installs so the material
     * under the keel is the level's own rather than a default. `impulseOn`
     * averages the two surfaces' `materialFriction`; a hull on sand is 0.9.
     */
    this.seabedFriction = SEABED_FRICTION;
    /**
     * The sea bed's unit normal at (x, z), written into `out`.
     *
     * `checkVsTerrain` asks the terrain for height AND normal in one call
     * (`PatchTerrain::getHeightAndNormal` `0x083d6f10`, vtable `+0x54`) and
     * hands the normal straight to `impulseOn`, whose push-out is along it
     * (§7). Without it a hull would be pushed straight up the face of a bank
     * instead of back off it. The page installs the level's own; the default is
     * flat.
     */
    this.groundNormal = flatNormal;
    /** The deepest footprint contact `hullFloor` found this sub-step, for
     *  `settle` to finish resolving. Never read across sub-steps. */
    this._contact = null;
    /**
     * The depth to sample the footprint at, when the page knows better than the
     * box does.
     *
     * `keel` is the hull's collision BOX bottom, and on a level whose drawn
     * tree carries no hull collision node it is the drawn geometry box's bottom
     * instead (W8-A §15). `BodyWorld.#drivenTerrainDamage` bills the hull's real
     * col0 VERTICES, which on a Gato reach 1.06 m below that box — so a
     * footprint sampled at the box would report her clear while the damage pass
     * had a vertex under the bed. The page installs the col0 minimum here; the
     * deeper of the two is what grounds her.
     */
    this.sampleKeel = null;
    /**
     * The footprint's samples on the hull's real underside, `[x, y, z, ...]`
     * in the hull's frame (`undersideSamples`), or null for the box's bottom
     * face.
     *
     * `checkVsTerrain` drops the col0 VERTICES on the bed, and a hull is not
     * a box: an FHSW PT boat's col0 is 1.35 m deep a third of the way back
     * from the bow and 0.72 m at the stern, where the box's bottom face is
     * 1.51 m deep from end to end. Docked over a shelf that shoals to 1.6 m,
     * the box put the stern on the bed and she could not be driven off it.
     * The page installs the hull's col0 vertices here.
     */
    this.underside = null;
    /**
     * The server's own per-tick law (`ship-law.js`, ledger SHIPLAW-1..), or
     * null for the old pedal-spool path at 240 Hz sub-steps
     * (`options.shipLaw: false`, a hull without a `c_ETShip` Engine or floats).
     * The rudders turn on the law's own registers, which `deflection` reads.
     */
    this.law = options.shipLaw === false ? null : createShipLaw(this);
    if (this.law) {
      for (const wing of this.law.wings) {
        wing.surface.servoLaw = true;
        wing.surface.reg = wing.reg;
      }
    }
  }

  /**
   * `Aircraft.step`'s floor clamp reads `groundHeight`, and for a hull that is
   * the wrong question: a ship does not stand on the bed under her origin, she
   * rests on the highest part of the bed under her **hull**.
   *
   * `checkVsTerrain` (`0x0825a960`) drops every col0 vertex on the heightfield
   * and calls `impulseOn` for each one under it, so the engine resolves the
   * contact over the hull's whole length. Grounding on the origin's column
   * alone let a 265 m hull's bow travel half her length inside an island before
   * anything stopped her, and `BodyWorld.#drivenTerrainDamage` then billed her
   * against the face she was buried in rather than against the bank she was
   * riding — 2,400 to 4,400 hit points where the bank itself costs 1.8.
   *
   * So a `Ship` answers `groundHeight` with the footprint's own floor, and
   * keeps the page's raw heightfield query as `bedHeight`.
   */
  get groundHeight() {
    return this._floorQuery ??= (x, z) => this.hullFloor(x, z);
  }

  set groundHeight(fn) {
    this.bedHeight = typeof fn === 'function' ? fn : (() => -Infinity);
  }

  /** Ground her on her own col0 (`[{ vertices, faces }]` in her frame, the
   *  page's `hullCollisionLayers`) rather than her box. */
  useHullUnderside(layers) {
    this.underside = undersideSamples(layers);
  }

  /** `checkVsTerrain`'s pre-test (`PRETEST_VERTICES`): both ends of the box's
   *  centreline more than R over the bed. */
  #clearOfTheBed(bed) {
    const s = this.state;
    const [dx, dy, dz] = this.spec.size ?? [0, 0, 0];
    const bottom = this.boxBottom;
    const cx = this.spec.hullCentre?.[0] ?? 0;
    const cz = this.spec.hullCentre?.[1] ?? 0;
    const r = Math.min(PRETEST_CAP, PRETEST_SCALE * Math.max(
      Math.abs(cx - dx / 2), Math.abs(cx + dx / 2), Math.abs(bottom), Math.abs(bottom + dy)));
    for (const end of [cz - dz / 2, cz + dz / 2]) {
      _sample.set(0, 0, end).applyQuaternion(s.orientation);
      const x = s.position.x + _sample.x, z = s.position.z + _sample.z;
      const h = bed(x, z);
      if (!Number.isFinite(h) || !((s.position.y + _sample.y - r) - h > 0)) return false;
    }
    return true;
  }

  /**
   * The deepest point of the hull's footprint that is under the bed, with the
   * bed's normal there: `{depth, x, z, nx, ny, nz}`, or `null` when the hull is
   * clear. `depth` is `|penetration|`, positive. `point` and `mean` are the
   * mean contact point and unit normal over every sample under the bed.
   */
  deepestContact() {
    const bed = this.bedHeight;
    if (typeof bed !== 'function') return null;
    const s = this.state;
    const dx = this.spec.size?.[0] ?? 0;
    const dz = this.spec.size?.[2] ?? 0;
    const keelY = Number.isFinite(this.sampleKeel)
      ? Math.min(this.sampleKeel, this.keel) : this.keel;
    const cx = this.spec.hullCentre?.[0] ?? 0;
    const cz = this.spec.hullCentre?.[1] ?? 0;
    const nx = Math.min(HULL_SAMPLE_CAP, Math.max(3, Math.ceil(dx / HULL_SAMPLE_STEP) + 1));
    const nz = Math.min(HULL_SAMPLE_CAP, Math.max(5, Math.ceil(dz / HULL_SAMPLE_STEP) + 1));
    // The hull's own col0 underside when the page has installed it
    // (`undersideSamples`), else the box's bottom face at the keel.
    const under = this.underside;
    if (under && under.length / 3 > PRETEST_VERTICES && this.#clearOfTheBed(bed)) return null;
    let depth = 0, at = null;
    // The running means `impulseOn` keeps over a tick's contacts (section
    // 6.3): the contact point and the normal, over every sample under the bed.
    let count = 0, mx = 0, my = 0, mz = 0, mnx = 0, mny = 0, mnz = 0;
    const normal = this.groundNormal || flatNormal;
    const total = under ? under.length / 3 : nx * nz;
    for (let k = 0; k < total; k++) {
      if (under) _sample.set(under[3 * k], under[3 * k + 1], under[3 * k + 2]);
      else {
        const lz = cz + dz * (Math.floor(k / nx) / (nz - 1) - 0.5);
        const lx = cx + dx * ((k % nx) / (nx - 1) - 0.5);
        _sample.set(lx, keelY, lz);
      }
      _sample.applyQuaternion(s.orientation);
      const x = s.position.x + _sample.x;
      const z = s.position.z + _sample.z;
      const h = bed(x, z);
      if (!Number.isFinite(h)) continue;
      const pen = h - (s.position.y + _sample.y);
      if (!(pen > 0)) continue;
      if (pen > depth) { depth = pen; at = [x, z]; }
      normal(x, z, _bedN);
      count++;
      mx += x; my += h; mz += z;
      mnx += _bedN.x; mny += _bedN.y; mnz += _bedN.z;
    }
    if (!at) return null;
    normal(at[0], at[1], _bedN);
    const length = _bedN.length();
    if (!(length > 1e-9)) _bedN.set(0, 1, 0);
    else _bedN.divideScalar(length);
    // A normal that has gone horizontal, or over, would push a hull sideways
    // for ever and never lift her; the engine's own terrain normals are the
    // heightfield's and always have a positive y.
    const ny = Math.max(_bedN.y, 1e-3);
    // The mean normal, unit length, for the impulse; the deepest point's own
    // normal stays the push-out's (`setAdjust` keeps the largest correction).
    let ln = Math.hypot(mnx, mny, mnz);
    if (!(ln > 1e-9)) { mnx = 0; mny = 1; mnz = 0; ln = 1; }
    return {
      depth, x: at[0], z: at[1], nx: _bedN.x, ny, nz: _bedN.z,
      // `checkVsTerrain`'s contact point is `(x, terrainHeight, z)` (section
      // 7); this is the mean of them, where `stopAtContact` pushes.
      point: { x: mx / count, y: my / count, z: mz / count },
      mean: { x: mnx / ln, y: Math.max(mny / ln, 1e-3), z: mnz / ln },
    };
  }

  /**
   * The floor to hand the clamp: `-Infinity` while the hull is clear (so it
   * does not report `grounded` in open water), else a value that makes the
   * clamp lift her by exactly the push-out's VERTICAL component,
   * `depth * normal.y`. `settle` applies the horizontal half.
   */
  hullFloor() {
    const contact = this.deepestContact();
    this._contact = contact;
    if (contact) this._touchedBed = true;
    if (!contact) return -Infinity;
    // The clamp does `position.y = floor + groundClearance`, so a floor of
    // `y - groundClearance + lift` lifts her by exactly `lift` whatever depth
    // the footprint was sampled at.
    const clearance = Number.isFinite(this.spec.groundClearance)
      ? this.spec.groundClearance : -this.keel;
    return this.state.position.y - clearance + contact.depth * contact.ny;
  }

  /**
   * Bit 3's rule, the ship half — over the gearbox's rev state, not the pedal.
   *
   * Below the waterline the screw bites and the thrust runs on `+0xa0`. Above
   * it, with the revs off their dead band, the engine **skips the thrust
   * entirely and pins `+0xa0` to 1.0** (`0x0824d06d`) — so a hull lifted clear
   * of the water, or one going down by the bow, roars at full power and makes
   * nothing. Returning `null` is "no thrust this step", which is exactly the
   * engine's `goto propellerVisual`.
   *
   * The pin is on the REVS, not on the pedal: `0x0824d06d` writes `[edi+0xa0]`.
   * Pinning the pedal instead would have the hull come out of the water with
   * the helm order changed under the player's hand.
   */
  waterGate(engine, worldY) {
    const ship = WATER_ENGINE_TYPES.has(engine.engineType);
    if (!ship) return super.waterGate(engine, worldY);
    if (worldY < this.waterHeight) return this.revs;
    if (Math.abs(this.revs) > WATER_THROTTLE_BAND) {
      this.revs = 1;
      return null;
    }
    return this.revs;
  }

  /**
   * The rev state the propeller tail turns a screw by. A ship runs ONE
   * gearbox for all her engines (`advanceEngines`, `noteThrust`), so every
   * Engine node answers `this.revs`.
   */
  engineRevsOf(node) {
    return node ? this.revs : null;
  }

  /**
   * A replay presents no physics, so nothing advances `revs`: the spooled
   * recorded revs (the page passes the engine's own, else its estimate) are
   * the rev state while the helm is held, and 0 while it is not
   * (`Engine+0x142` clear, `0x0823e2e6`).
   */
  presentEngines(_dt, running) {
    this.revs = running ? this.state.throttle : 0;
  }

  /** A ship's Engines read the running byte: the world stops them on
   *  critical damage (`world-vehicle-tick.js`, PHY-14). */
  get shipDrive() { return true; }

  /**
   * `Engine::handleUpdate` (`0x0823e120`) — the whole gearbox, once a tick.
   *
   * `revs += 0.05*((T1 - L) - 0.5*revs)`, clamped to [-1, 1.2], where `T1` is
   * the clipped pedal angle over `maxRotation.z` and `L` is the load the
   * previous tick's `feedbackLoop` calls accumulated. The load is then cleared,
   * exactly as the engine clears `+0xa4`/`+0xac` at the function's tail.
   *
   * The 0.05 is per ENGINE tick, so the caller's `dt` is converted to ticks
   * rather than used as a time: `engine-revs.js` `revAdvance` is the closed form
   * of the same filter and is exact for a fractional count.
   */
  advanceEngines(dt) {
    const t1 = clamp(this.state.throttle, this.spec.throttleMin ?? -1, 1);
    // An engine that is off stores its revs as 0.0 (`0x0823e2e6`-`0x0823e2ec`,
    // TANK-12, whatever the type): with the helm empty (TemplateMessage 5)
    // or the hull critical (0x14, PHY-14), the screws make no thrust and
    // `e*|e|` drags her down on her own way.
    this.revs = this.engineRunning === false
      ? 0 : revAdvance(this.revs, t1, this.load, dt * SIMULATION_FPS);
    this.load = 0;
    this.loadCount = 0;
  }

  /**
   * `PhysicsEngine::feedbackLoop(K*fwd, fwd)` (`0x0824cfc1` -> `0x0824c850`).
   *
   * `L0 = dot(K*fwd, fwd) * getCurrentRatio() / getCurrentTorque()` — and `fwd`
   * is a unit vector, so the dot is `K` itself. A ship's `engineType` has bits 1
   * and 2 clear, so neither the `& 2` clamp nor the `& 4` frame min/max applies
   * and the value lands in the running mean.
   *
   * This is the negative feedback that holds a destroyer's revs near 0.46 at
   * full pedal from rest, and lower still the faster she goes: `K` climbs with
   * `e`, `L` climbs with `K`, and the revs come down.
   */
  noteThrust(engine, k, _throttle) {
    if (!WATER_ENGINE_TYPES.has(engine.engineType)) return;
    const torque = currentTorque(engine.torque ?? DEFAULT_TORQUE, this.revs);
    if (!(Math.abs(torque) > 1e-9)) return;
    const ratio = engine.ratio ?? currentRatio(engine.differential ?? 1);
    this.load = loadSample(this.load, this.loadCount, k * ratio / torque);
    this.loadCount++;
  }

  /**
   * Aground: the keel is on the bottom.
   *
   * `Aircraft.integrate`'s floor clamp has already pushed her up so the keel
   * rests on the sea bed (`groundClearance` is `-keel`) and killed the downward
   * speed. What is left is the friction, and for a beached hull the friction is
   * the whole behaviour the owner asked for: **full throttle does not free
   * her**.
   *
   * `ResponsePhysics::addFriction` (`0x0825b6e0`, physics.md §10) caps the
   * per-tick tangential velocity change at
   *
   *     mu_lo = A * 1.50 * 9.82 * L / 30        (sliding)
   *     mu_hi = A * 2.25 * 9.82 * L / 30        (break-away)
   *
   * with `A` the mean of the two surfaces' `materialFriction` and `L` the
   * averaged contact normal's y — 1.0 for a hull sitting flat on the bottom.
   * The sliding arm is the smaller of the two and is the one used here, so this
   * is the *weakest* the engine's own friction can be: 0.9 * 1.5 * 9.82 = 13.3
   * m/s² against a thrust of about 1.5. She stops, and she stays.
   *
   * Only the horizontal velocity and the yaw rate are taken: the vertical is the
   * clamp's and buoyancy's, and a hull that has flooded enough to come off the
   * bottom must be free to rise.
   */
  settle(h) {
    this.pushOutOfBed();
    const s = this.state;
    const friction = typeof this.seabedFriction === 'function'
      ? this.seabedFriction(s.position.x, s.position.z)
      : this.seabedFriction;
    const bearing = bedBearing(this._floatLift, this.spec.gravity);
    const budget = Math.max(0, friction) * COULOMB_KINETIC_COEFFICIENT
      * COULOMB_GRAVITY * h * bearing;
    const speed = Math.hypot(s.velocity.x, s.velocity.z);
    if (speed <= budget) {
      s.velocity.x = 0;
      s.velocity.z = 0;
    } else {
      const keep = (speed - budget) / speed;
      s.velocity.x *= keep;
      s.velocity.z *= keep;
    }
    // A grounded hull does not pivot either: the same budget, taken on the yaw
    // rate over the hull's own half-length, so a 115 m ship on the bottom is
    // held far harder than a launch is.
    const arm = Math.max(1, this.spec.size[2] / 2);
    const spin = Math.abs(s.angularVelocity.y) * arm;
    if (spin > 1e-9) {
      const keep = spin <= budget ? 0 : (spin - budget) / spin;
      s.angularVelocity.y *= keep;
    }
  }

  /**
   * The rest of `impulseOn` (`0x08258900`): push the hull out by the remaining
   * penetration **along the sloped normal**, and cancel the closing speed along
   * it (§7, COL-9).
   *
   * `Aircraft.step`'s clamp has already applied the vertical component of the
   * first pass — that is what `hullFloor` handed it — so the first pass here
   * only owes the horizontal half. Two further passes resolve a keel that
   * straddles two gradients. Without the horizontal half a hull meeting the
   * face of a bank would be lifted up it rather than stopped against it, and
   * she would end up perched above the waterline.
   *
   * The reason this matters for hit points and not just for looks: once no part
   * of the hull is left under the bed, `BodyWorld.#drivenTerrainDamage` finds no
   * penetrating vertex and the crash-damage path is never reached. Beaching
   * costs nothing, which is what the game does.
   */
  pushOutOfBed() {
    const s = this.state;
    let contact = this._contact;
    this._contact = null;
    for (let pass = 0; pass < PUSH_OUT_PASSES; pass++) {
      if (pass > 0) contact = this.deepestContact();
      if (!contact) return;
      s.position.x += contact.depth * contact.nx;
      s.position.z += contact.depth * contact.nz;
      // Pass 0's vertical half is the clamp's; later passes owe their own.
      if (pass > 0) s.position.y += contact.depth * contact.ny;
      this.stopAtContact(contact);
    }
  }

  /**
   * Take the closing speed out of the contact, the spin's share included.
   *
   * `checkVsTerrain` measures the contact's speed as the root's tangent speed
   * there, `getTangentSpeed(C)` = `v + omega x r` (section 7), and
   * `solveImpulse` hands the correction back AT the averaged contact point
   * (`addAccelerationAtAbsolutePosition`, section 6.4), so it turns the hull as
   * well as stopping it. This took only the centre's speed and pushed only at
   * the centre, so a contact never touched the hull's spin: an OSA-2 run onto
   * Midway's beach at 35 m/s kept the pitch and roll she had picked up in the
   * surf, pivoted on her own footprint for good, and the push-out lifted her
   * origin 13 m above the sand as she stood on end.
   *
   * Two halves, neither of which adds anything the hull did not have:
   *
   *  - the centre's own closing speed along the deepest point's normal is
   *    cancelled outright, as it always was (the inelastic contact the engine
   *    converges to: every vehicle and terrain material has elasticity 0,
   *    section 8);
   *  - the spin's closing speed at the mean contact point, `(omega x r) . n`,
   *    is taken off the spin alone, along the hull's own answer to a push
   *    there, `w = I_m^-1 (r x n)` (`I_m` the inertia per unit mass the
   *    integrator turns a per-mass moment with): `omega += mu w` with
   *    `mu = -closing / (n . (w x r))`.
   *
   * Divergence: the engine applies one acceleration at the averaged point,
   * which moves and turns the hull together and rocks one whose support is
   * not under her centre. Split this way a hull at rest stays exactly at rest
   * and only spin into the bed is removed.
   */
  stopAtContact(contact) {
    const s = this.state;
    const closing = s.velocity.x * contact.nx + s.velocity.y * contact.ny
      + s.velocity.z * contact.nz;
    if (closing < 0) {
      s.velocity.x -= closing * contact.nx;
      s.velocity.y -= closing * contact.ny;
      s.velocity.z -= closing * contact.nz;
    }
    _cn.set(contact.mean.x, contact.mean.y, contact.mean.z);
    const p = contact.point;
    _cr.set(p.x - s.position.x, p.y - s.position.y, p.z - s.position.z);
    const spinning = _cv.crossVectors(s.angularVelocity, _cr).dot(_cn);
    if (!(spinning < 0)) return;
    // The angular answer to a unit push along n at r: I_m^-1 (r x n), with the
    // inverse taken in the body frame where the tensor is diagonal.
    const I = this.inertia;
    const mass = this.spec.mass;
    _qi.copy(s.orientation).invert();
    _cw.crossVectors(_cr, _cn).applyQuaternion(_qi);
    _cw.set(_cw.x * mass / I.x, _cw.y * mass / I.y, _cw.z * mass / I.z)
      .applyQuaternion(s.orientation);
    const response = _cn.dot(_ct.crossVectors(_cw, _cr));
    if (!(response > 1e-12)) return;
    s.angularVelocity.addScaledVector(_cw, -spinning / response);
  }

  /**
   * Buoyancy, node by node, world-vertical, at each node's own world position.
   *
   * This is `body-float.js`'s law with nothing added. The reason the hull
   * rights itself — and the reason a shell hole down one end makes it list — is
   * that each node's force lands in `_moment` as `r x a` with its own depth, so
   * eight nodes at eight depths make their own couple. Nothing here says
   * "level the hull".
   *
   * The vertical speed each node sees is the hull's speed AT that node,
   * `v + omega x r`, which is `PhysicsNode::getTangentSpeed` (`+0x74`).
   */
  bodyForces(accel, moment, _h) {
    if (!this.floats?.length || !Number.isFinite(this.waterHeight)) return;
    const s = this.state;
    let lift = 0;
    for (const float of this.floats) {
      _r.copy(float.local).applyQuaternion(s.orientation);
      _rel.copy(s.velocity).add(_spin.crossVectors(s.angularVelocity, _r));
      const a = floatAcceleration(float, {
        nodeY: s.position.y + _r.y,
        waterLevel: this.waterHeight,
        verticalSpeed: _rel.y,
        angle: float.angle || 0,
        sinkOffset: float.sinkOffset || 0,
        drag: this.spec.drag,
        mass: this.spec.mass,
        areaXZ: this.footprint,
      });
      // What the water carries of her weight, leaving out what her own
      // heave adds or takes: the part a bed under her keel does not owe.
      lift += floatAcceleration(float, {
        nodeY: s.position.y + _r.y,
        waterLevel: this.waterHeight,
        verticalSpeed: 0,
        angle: float.angle || 0,
        sinkOffset: float.sinkOffset || 0,
        drag: this.spec.drag,
        mass: this.spec.mass,
        areaXZ: this.footprint,
      });
      if (a === 0) continue;
      _force.set(0, a, 0);
      accel.add(_force);
      moment.add(_arm.crossVectors(_r, _force));
    }
    this._floatLift = lift;
  }

  /**
   * The box drag law, which for a ship is the whole of its top speed.
   *
   * `PhysicsNode`'s Advanced/box drag (physics.md §3, client `0x0053f5f0` /
   * `0x0053f7c0`), linear terms only:
   *
   *   relV  = scale * v
   *   k     = -drag * |relV| / mass
   *   accel += k * (Ax*proj0(relV) + Ay*proj1(relV) + Az*proj2(relV))
   *   Ax = (pi/4)*DY*DZ   Ay = (pi/4)*DX*DZ   Az = (pi/4)*DX*DY
   *   scale = 1 + 24*min(depth/DY, 1)
   *
   * Quadratic in speed, and `scale` enters twice, so a fully submerged body
   * feels 625 times its dry drag on the same speed. That factor is why a
   * destroyer settles at a walking-pace-times-ten rather than at 200 m/s, and
   * it is the term the linear stand-in in `flight.js` has no way to express.
   *
   * The angular half of the law is not implemented: a ship's yaw damping comes
   * from its two `Wing`s, which is where the engine's own turning rate comes
   * from too, and adding a second unmeasured damper on top would be tuning
   * rather than porting.
   */
  /**
   * True while the keel is on the bottom.
   *
   * `Aircraft.step`'s own floor test is one sub-step's answer, and since W9-A
   * the push-out shoves the hull clear of the bed within the sub-step that found
   * the contact — so a hull grinding against a bank reads `grounded` on one
   * sub-step and not the next. The engine's own flag is per TICK: `checkVsTerrain`
   * latches a byte (`ResponsePhysics+0xd0`, written at the function's tail,
   * `0x0825b03a`) if ANY vertex was under the bed anywhere in the tick. This is
   * that byte, cleared at the top of `integrate`.
   */
  get aground() { return this.state.grounded || this._touchedBed === true; }

  /**
   * A submarine's dive: each `FloatingBundle` that authors an axis on a key
   * (`GatoFloater`, `Sub7C_Floater`: `c_PIPitch`, `setMinRotation 0/0/0`,
   * `setMaxRotation 0/50/0`, `setMaxSpeed 0/2/0`, `setAcceleration 0/1/0`,
   * no `setAutomaticReset`) is a RotationalBundle, and
   * `FloatingBundle::handleUpdate` (`0x08240180`) runs its
   * `calculateAndClipAngle` once a tick and writes the negated angle into
   * the float node's `+0xa0`, the `angle` term of the lift (SHIP-7). That
   * angle is a depth setpoint in metres: the boat settles at
   * `angle + 0.5` under her float plane. The axis holds where the key left it
   * (GUN-2, `heldAxisStep`), so the arrows dive and surface her and a
   * released key keeps the depth.
   *
   * `float.trim` is built on first use from the node's own rig, so a hull
   * with no such float pays one empty pass.
   */
  advanceTrim(dt) {
    if (this._trims === undefined) {
      this._trims = [];
      for (const float of this.floats || []) {
        const rig = float.node?.userData?.rig;
        if (!rig || rig.automaticReset) continue;
        const spec = Object.values(rig.axes || {})
          .find(axis => axis?.input && !axis.free && axis.driver !== 'rate');
        if (!spec) continue;
        const span = Math.max(Math.abs(spec.min ?? 0), Math.abs(spec.max ?? 0));
        if (!(span > 0)) continue;
        float.trim = { spec, span, reg: { value: 0, speed: 0 } };
        float.angle = 0;
        this._trims.push(float);
      }
    }
    for (const float of this._trims) {
      const { spec, span, reg } = float.trim;
      heldAxisStep(spec, reg, this.input(spec.input), dt);
      float.angle = -reg.value * span;
    }
  }

  /** The dive setpoint in metres (the first trimmed float's bundle angle), or
   *  null for a hull that cannot dive. */
  get diveSetpoint() {
    if (this._trims === undefined) this.advanceTrim(0);
    const float = this._trims[0];
    return float ? float.trim.reg.value * float.trim.span : null;
  }

  /**
   * `FloatingBundle::handleMessage` 0x082402b0 on TemplateMessage 0x14, the
   * crossing into critical (`cmpl $0x14` at 0x082402d6; HP-13, SHIP-4): each
   * float takes its own sink rate, `(q + 0.1) * 0.05 * sinkingSpeedMod`
   * (0x086b1ca0, 0x086c08a8, `+0x1c4`; stored `+0xb0` at 0x08240557), with
   * `q` over `4 R` (0x086c0304), whoever is aboard: the message goes to every
   * child of the object. From then `PhysicsFloatingBundle::updatePhysics`
   * 0x0824d640 adds the rate to the float's offset every tick and wakes the
   * root, so she goes down by the end whose floats sink fastest and never
   * sleeps. Nothing disarms it: 0x13 (safe again) leaves the rate alone.
   * `offsets` restores a hull that was already going down (its
   * `sinkOffsets()`). Returns whether this call armed her.
   */
  armSinking(offsets = null) {
    if (this.sinking) return false;
    let radius = 0;
    for (const float of this.floats) {
      radius = Math.max(radius, Math.hypot(float.offsetX, float.offsetY, float.offsetZ));
    }
    this.floats.forEach((float, i) => {
      float.sinkRate = sinkRate(float, { offsetX: float.local.x, offsetZ: float.local.z, boundingRadius: radius });
      if (offsets) float.sinkOffset = offsets[i] ?? 0;
    });
    this.sinking = true;
    return true;
  }

  /** Each float's sink offset, in `floats` order, for whoever takes the
   *  hull over when this drive stops stepping her. */
  sinkOffsets() {
    return this.floats.map(float => float.sinkOffset || 0);
  }

  /** What a holding spawner tests against 0.1: `fabs` of her Engine's revs
   *  (`ObjectSpawner::handleFrameUpdate`, Mac 001510a0, reads `+0xa0`), which
   *  spool on the hold (`#heldLaw`). A hull off the law: the helm's throttle. */
  get holdRevs() { return Math.abs(this.law ? this.law.revs : this.input('c_PIThrottle')); }

  #pinned() {
    const law = this.law;
    if (!law) return;
    law.acc.set(0, -this.spec.gravity, 0);
    law.racc.set(0, 0, 0);
    law.fr.set(0, 0, 0);
    law.rfr.set(0, 0, 0);
    law.sleepiness = 100;
  }

  /**
   * A craft her ship's spawner holds. `ObjectSpawner::handleFrameUpdate`
   * (Mac 001510a0) puts her hull back on its pad every frame, but her
   * children still run their handleUpdate: the Engine spools from the helm's
   * throttle (what the spawner tests, `holdRevs`), with the load her screw
   * finds at the ship's speed, and the rudders and the ramp turn. Each law
   * tick runs whole where the hold stood her and the body is put back; the
   * law is pinned for the moment she is let go.
   */
  #heldLaw(dt) {
    const s = this.state, law = this.law;
    if (!law) { this.#pinned(); return; }
    law.clock += Math.max(0, dt);
    let ticks = Math.floor(law.clock / SHIP_TICK + 1e-6);
    law.clock = Math.max(0, law.clock - ticks * SHIP_TICK);
    if (ticks > 8) ticks = 8;
    for (let i = 0; i < ticks; i++) {
      const b = this.#save();
      shipTick(this, law, this.input('c_PIThrottle'), this.input('c_PIYaw'), this.engineRunning !== false);
      s.position.copy(b.position); s.orientation.copy(b.orientation);
      s.velocity.copy(b.velocity); s.angularVelocity.copy(b.angularVelocity);
      this.advanceSurfaces(SHIP_TICK);
    }
    this.#pinned();
    s.grounded = false;
    this.revs = law.revs;
    this.load = law.load;
    s.throttle = law.engine.reg.angle / law.engine.maxRotation;
    this.advancePropeller(dt, this.engineRunning !== false);
    s.airspeed = s.velocity.length();
    this.applyRig();
  }

  /** The engine's own per-tick contact latch, cleared once a tick.
   *  Also latches `beachedThisTick` on the frame the keel first touches. */
  integrate(dt) {
    // On her ship's davit (`hull-bodies.js` `holdSpawnedCraft` sets her pose and
    // her ship's velocity each tick): her children update, her hull does not
    // move, and a fresh law when she is let go.
    if (this.held ?? spawnHoldOf(this.node)?.released === false) {
      this._seaHistory = null;
      this.#heldLaw(dt);
      return;
    }
    const wasAground = this.aground;
    this._touchedBed = false;
    if (this.law) this.#integrateLaw(dt);
    else {
      this.advanceTrim(dt);
      super.integrate(dt);
    }
    this.beachedThisTick = !wasAground && this.aground;
    if (this.beachedThisTick) {
      this.beachSpeed = Math.hypot(this.state.velocity.x, this.state.velocity.z);
    }
  }

  /**
   * Whole server ticks off an accumulator (LOOP-1), whatever `dt` a caller
   * hands it: the gearbox, the rudders' ramps and the float damping are per
   * tick. Then what the page draws and hears: the revs the screw turns at,
   * the Engine's `T1` as `state.throttle`.
   *
   * A hull on the sea bed is the exception. The engine's answer there (each
   * col0 vertex's `impulseOn` and friction) is not ported, so while she
   * touches the bed, and for `BED_HOLD_TICKS` after, each tick runs the
   * page's own beaching model instead (the pedal path, its 240 Hz sub-steps,
   * the push-out and `settle`), which W8-A/W9-A tuned against the bank and
   * the reef; so does a law tick whose step would reach the bed, run again
   * from where it started. The gearbox, the throttle's angle and the rudders
   * carry over both ways.
   */
  #integrateLaw(dt) {
    const s = this.state;
    const law = this.law;
    if (this.autoFirstPerson && !this.firstPerson) this.setFirstPerson(true);
    law.clock += Math.max(0, dt);
    let ticks = Math.floor(law.clock / SHIP_TICK + 1e-6);
    law.clock = Math.max(0, law.clock - ticks * SHIP_TICK);
    if (ticks > 8) ticks = 8;
    for (let i = 0; i < ticks; i++) {
      if (this.staticBody) { this.#staticTick(); continue; }
      if (this.recordPrediction) this.tickId = (this.tickId ?? 0) + 1;
      // A hull going down: the offset first, once a tick (`armSinking`).
      if (this.sinking) {
        for (const float of this.floats) {
          if (float.sinkRate) float.sinkOffset = (float.sinkOffset || 0) + float.sinkRate;
        }
      }
      this.advanceTrim(SHIP_TICK);
      if ((this._bedHold ?? 0) > 0 || this.deepestContact()) {
        this.#beachedTick();
        continue;
      }
      if (this._beached) this.#leaveTheBed();
      const saved = this.#save();
      const throttle = this.input('c_PIThrottle'), yaw = this.input('c_PIYaw'), running = this.engineRunning !== false;
      const awake = shipTick(this, law, throttle, yaw, running);
      // A tick whose step reaches the bed is run again on the beaching
      // model, from where it started. A sleeping root is not tested (TANK-20).
      if (awake && this.deepestContact()) {
        this.#restore(saved);
        this.#beachedTick();
      } else {
        s.grounded = false;
        // The hull's own RotationalBundles, once a tick, as the beaching
        // model's sub-steps run them (`Aircraft.step`): `shipTick` turns only
        // the Engine's and the rudders' law registers. Without this no part
        // on a key moved while she floated: FHSWEurope's Hamakaze and
        // HMS_Laforey round selectors and HUD needles (`c_PIPitch`, held per
        // GUN-2), which the root seat's rig leaves to the drive
        // (`vehicle-occupancy.js` `rigFor`), and every ramp and dive plane.
        this.advanceSurfaces(SHIP_TICK);
        if (this.recordPrediction && !this.sinking) {
          const history = this._seaHistory ??= [];
          const word = history.length < 96 ? {} : history.shift();
          word.id = this.tickId;
          word.throttle = throttle; word.yaw = yaw; word.running = running;
          word.trim = this._trims.map(f => f.angle);
          word.state = this.#save(word.state ?? null);
          history.push(word);
        }
      }
    }
    if (!this._beached) {
      this.revs = law.revs;
      this.load = law.load;
      s.throttle = law.engine.reg.angle / law.engine.maxRotation;
    }
    this.advancePropeller(dt, this.engineRunning !== false);
    s.airspeed = s.velocity.length();
    this.applyTransform();
    this.applyRig();
  }

  /**
   * One tick of a root whose template writes `hasMobilePhysics 0` (DC's
   * `Nimitz_Static*`, PHY-17). Its physics node is a `StaticPhysicsNode`,
   * whose update and every adder are a bare `ret`, so the hull never moves;
   * but its Engine's `PhysicsEngine` is registered with the manager on its own
   * (`EngineTemplate::setPhysicsNodeComponent`) and runs `updatePhysics`
   * every tick, so the helm's throttle still turns the gearbox, the load
   * still comes back from a hull at rest, and `NimitzEngine.ssc` plays on
   * those revs. The tick runs whole and the body is put back where it was.
   */
  #staticTick() {
    const s = this.state, law = this.law;
    const b = this.#save();
    shipTick(this, law, this.input('c_PIThrottle'), this.input('c_PIYaw'), this.engineRunning !== false);
    s.position.copy(b.position); s.orientation.copy(b.orientation);
    s.velocity.set(0, 0, 0); s.angularVelocity.set(0, 0, 0);
    law.acc.set(0, 0, 0); law.racc.set(0, 0, 0); law.fr.set(0, 0, 0); law.rfr.set(0, 0, 0);
    s.grounded = false;
  }

  /** One tick of the page's own beaching model (`Aircraft.integrate`'s pedal
   *  path through `hullFloor`, `settle` and `pushOutOfBed`). */
  #beachedTick() {
    this._seaHistory = null;
    const law = this.law;
    if (!this._beached) {
      this._beached = true;
      this.revs = law.revs;
      this.load = law.load;
      this.loadCount = 0;
      this.state.throttle = law.engine.reg.angle / law.engine.maxRotation;
      // The pedal path turns `servoLaw` surfaces on their own axis: the
      // law's, so the rudders ramp as the engine's do there too.
      for (const wing of law.wings) wing.surface.axis = wing.axis;
    }
    const had = this._touchedBed;
    this._touchedBed = false;
    super.integrate(SHIP_TICK);
    this._bedHold = this._touchedBed ? BED_HOLD_TICKS : Math.max(0, (this._bedHold ?? 0) - 1);
    this._touchedBed = had || this._touchedBed;
  }

  /** Back on the law from the beaching model: the gearbox and the throttle's
   *  angle as the pedal path left them, the root awake. */
  #leaveTheBed() {
    const law = this.law;
    this._beached = false;
    law.revs = this.revs;
    law.load = this.load;
    law.loadCount = 0;
    law.engine.reg.angle = this.state.throttle * law.engine.maxRotation;
    law.acc.set(0, -this.spec.gravity, 0);
    law.racc.set(0, 0, 0);
    law.fr.set(0, 0, 0);
    law.rfr.set(0, 0, 0);
    law.sleepiness = 100;
  }

  /** The state a law tick changes, to run it again on the beaching model. */
  // Under way, correct the acknowledged hull and re-run just the physics.
  // Keep the helm's current key state, sounds and visible servos untouched.
  rewind(id, pose) {
    const history = this._seaHistory;
    const at = history?.findIndex(word => word.id === id) ?? -1;
    if (at < 0 || this.sinking || history.at(-1).id !== this.tickId
        || this.tickId - id !== history.length - 1 - at) return false;
    const s = this.state, law = this.law;
    const before = history[at].state.position;
    const plan = { error: Math.hypot(pose.x - before.x, pose.z - before.z), errorY: Math.abs(pose.y - before.y) };
    this.#restore(history[at].state);
    s.position.set(pose.x, pose.y, pose.z);
    if (pose.q) s.orientation.fromArray(pose.q).normalize();
    if (pose.v) s.velocity.fromArray(pose.v);
    const b = pose.body;
    if (b?.w) s.angularVelocity.fromArray(b.w);
    for (const key of ['acc', 'racc', 'fr', 'rfr']) if (b?.[key]) law[key].fromArray(b[key]);
    if (typeof b?.sleep === 'boolean' && (b.sleep || law.sleepiness <= 0)) seedShipLaw(law, { sleeping: b.sleep });
    if (Number.isFinite(b?.engine?.revs)) law.revs = b.engine.revs * 1.25;
    if (Number.isFinite(b?.engine?.load)) law.load = b.engine.load * 1.25;
    this.#save(history[at].state);
    for (let i = at + 1; i < history.length; i++) {
      const word = history[i];
      for (let j = 0; j < word.trim.length; j++) this._trims[j].angle = word.trim[j];
      shipTick(this, law, word.throttle, word.yaw, word.running);
      this.#save(word.state);
    }
    this.revs = law.revs;
    this.load = law.load;
    s.throttle = law.engine.reg.angle / law.engine.maxRotation;
    s.airspeed = s.velocity.length();
    this.applyTransform();
    return plan;
  }

  #save(reuse = this._saved) {
    const s = this.state, law = this.law;
    const b = reuse ?? {
      position: new THREE.Vector3(), orientation: new THREE.Quaternion(),
      velocity: new THREE.Vector3(), angularVelocity: new THREE.Vector3(),
      acc: new THREE.Vector3(), racc: new THREE.Vector3(), fr: new THREE.Vector3(), rfr: new THREE.Vector3(),
      regs: [],
    };
    if (reuse === undefined) this._saved = b;
    b.position.copy(s.position); b.orientation.copy(s.orientation);
    b.velocity.copy(s.velocity); b.angularVelocity.copy(s.angularVelocity);
    b.acc.copy(law.acc); b.racc.copy(law.racc); b.fr.copy(law.fr); b.rfr.copy(law.rfr);
    b.revs = law.revs; b.load = law.load; b.loadCount = law.loadCount;
    b.sleepiness = law.sleepiness; b.engine = { ...law.engine.reg };
    b.regs = law.wings.map(wing => ({ ...wing.reg }));
    return b;
  }

  #restore(b) {
    const s = this.state, law = this.law;
    s.position.copy(b.position); s.orientation.copy(b.orientation);
    s.velocity.copy(b.velocity); s.angularVelocity.copy(b.angularVelocity);
    law.acc.copy(b.acc); law.racc.copy(b.racc); law.fr.copy(b.fr); law.rfr.copy(b.rfr);
    law.revs = b.revs; law.load = b.load; law.loadCount = b.loadCount;
    law.sleepiness = b.sleepiness;
    Object.assign(law.engine.reg, b.engine);
    law.wings.forEach((wing, i) => Object.assign(wing.reg, b.regs[i]));
  }

  /**
   * `PhysicsNode+0x8c`, as `ResponsePhysics::checkVsTerrain` writes it.
   *
   * `waterLevel - (lowest collision point's world y)`, floored at zero — the
   * `0x0825ac60` / `0x0825ad41` pair. Taken off the collision box's bottom
   * corner rather than off each vertex, so it ignores the hull's roll; see the
   * file header.
   */
  underWater() {
    if (!Number.isFinite(this.waterHeight)) return 0;
    return Math.max(0, this.waterHeight - (this.state.position.y + this.keel));
  }

  applyDrag(accel, _h, moment) {
    const k = this.spec;
    const [dx, dy, dz] = k.size;
    if (!(k.drag > 0) || !(k.mass > 0) || !(dy > 0)) return;
    const scale = 1 + (SUBMERGED_DRAG_TOP - 1) * Math.min(this.underWater() / dy, 1);
    const ax = BOX_AREA * dy * dz, ay = BOX_AREA * dx * dz, az = BOX_AREA * dx * dy;
    _qi.copy(this.state.orientation).invert();
    _rel.copy(this.state.velocity).multiplyScalar(scale);
    const speed = _rel.length();
    if (speed > 1e-9) {
      const coefficient = -k.drag * speed / k.mass;
      // Into the body frame, scaled by each face's own ellipse, and back out:
      // the engine's `projN` onto row N of the absolute transform, written as
      // one rotate-scale-rotate rather than three projections.
      _spin.copy(_rel).applyQuaternion(_qi);
      _force.set(_spin.x * ax, _spin.y * ay, _spin.z * az)
        .applyQuaternion(this.state.orientation);
      accel.addScaledVector(_force, coefficient);
    }
    // The angular half of the same law, which the linear half's own comment used
    // to say was left out:
    //
    //   k'      = -drag * |w| / mass
    //   angAcc += k' * ((Ay+Az)*proj0(w) + (Ax+Az)*proj1(w) + (Ax+Ay)*proj2(w))
    //
    // No `scale`: the submerged multiplier is on the linear arm only. It is
    // ported because it is in the law, not because it does anything — for a
    // Fletcher at 5 degrees a second of yaw it is 4.7e-6 rad/s² against a rudder
    // couple three orders of magnitude larger, so a hull's turn is damped by its
    // own two `Wing`s and by nothing else. That is measured, in `test_ship.py`.
    if (!moment) return;
    const w = this.state.angularVelocity;
    const rate = w.length();
    if (rate < 1e-9) return;
    _spin.copy(w).applyQuaternion(_qi);
    _force.set(_spin.x * (ay + az), _spin.y * (ax + az), _spin.z * (ax + ay))
      .applyQuaternion(this.state.orientation);
    moment.addScaledVector(_force, -k.drag * rate / k.mass);
  }
}
