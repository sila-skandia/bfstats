// A ship read out of her own node tree: the root's own geometry box and keel
// (`hullGeometry`) and the `Aircraft`-shaped physics table (`shipSpec`) every
// number of which comes out of the glb. Split out of `ship.js`, which
// re-exports both; its header carries the engine reading, including why the
// box is the root's own hull mesh and not everything drawn under it. Its tail
// is the engine's own geometry search (`inertiaGeometryNode`, COL-14, COL-15), which
// the land drives read their inertia, box drag and sea depth through.

import * as THREE from 'three';
import { ownGeometryMeshes, ownCollisionMeshes, inertiaGeometryNode } from './geometry-search.js';

/**
 * `EngineTemplate`'s constructor defaults, the values an `Engine` keeps when
 * its `.con` omits the word (lnxded `EngineTemplate::EngineTemplate`
 * `0x0823f230`: `+0x364` differential 10.0, `+0x368` torque 60.0, `+0x520`
 * noPropellerEffectAtSpeed 100.0, the field names from `makeScript`
 * `0x0823f580`; the client's twin `0x005715d0` writes the same three at
 * `+0x414` / `+0x418` / `+0x5d0`; tank-driving.md §3). Shared by every engine
 * table: `shipSpec` here, `aircraftSpec` and `VectoredEngine`. Every vanilla,
 * XPack1 and XPack2 plane and ship engine authors all three; BF1918's
 * zeppelins and Lebaudy omit `setNoPropellerEffectAtSpeed`.
 */
export const DEFAULT_DIFFERENTIAL = 10;
export const DEFAULT_TORQUE = 60;
export const DEFAULT_NO_PROPELLER_EFFECT_AT_SPEED = 100;

/** The node kinds a root's own geometry may be reached THROUGH. Anything else
 *  under the root is a separate object with its own geometry, and the engine's
 *  box does not contain it. A plain untagged mesh counts, which is what makes a
 *  hand-built test hull work. */
const GEOMETRY_CHAIN_KINDS = new Set([undefined, null, '', 'LodObject', 'Bundle']);

/** The engine types whose bit 0 is set, the only ones `PhysicsEngine::
 *  updatePhysics` runs (`c_ETPlane` 1, `c_ETShip` 9, `c_ETRocket` 0x11,
 *  `c_ETTorpedo` 0x19; `ground-engine.js` `ENGINE_TYPES`), lower-cased. */
const THRUST_ENGINE_TYPES = new Set(['c_etplane', 'c_etship', 'c_etrocket', 'c_ettorpedo']);

const _box = new THREE.Box3();
const _size = new THREE.Vector3();
const _inv = new THREE.Matrix4();
const _local = new THREE.Matrix4();

/** A node's translation in Refractor's own frame (z forward), which is what a
 *  `flight.js` spec is written in: the exporter mirrored z on the way out. */
function conPosition(node) {
  return [node.position.x, node.position.y, -node.position.z];
}

/** The assembler's collision primitives, by the test `map.html` itself uses. */
function isCollisionNode(node) {
  return Boolean(node.userData?.collision || node.geometry?.userData?.collision
                 || /collision/i.test(node.name || ''));
}

/**
 * The root object's OWN geometry box, and the depth of its keel.
 *
 * `getGeometryInertia` and `PhysicsNode`'s box drag both ask the object for its
 * `IGeometry` (IID `0x492fe0fe`, one of the interfaces
 * `BStandardMesh::queryInterface` answers with itself), which is the root's own
 * standard mesh — not the union of everything drawn beneath it. On a Fletcher
 * that is `FletcherComplex`, reached down the LOD chain; its turrets, climbing
 * nets, ammo boxes, depth-charge projectiles, muzzle-flash sprites and water
 * wash sprites are all children with geometry of their own, and one of those
 * sprites alone used to add 0.67 m to `DY`.
 *
 * The walk descends only through `GEOMETRY_CHAIN_KINDS`, stops at the first node
 * that carries a mesh, and takes that node's mesh plus its own collision
 * children. If nothing is found it falls back to the whole subtree, which is
 * what this file did before and is still right for a hull with no LOD chain.
 *
 * @returns {{size: number[], bottom: number, keel: number}} `size` is
 *   `[DX, DY, DZ]`; `bottom` is how far the geometry box reaches below the root
 *   origin (negative); `keel` the same for the collision box, which is what
 *   `setUnderWater` measures.
 */
export function hullGeometry(root) {
  root.updateWorldMatrix(true, true);
  // The meshes that belong to ONE node: its own, plus every untagged non-collision
  // mesh child. The second half is what the level assembler needs — it splits a
  // hull's single StandardMesh into one sub-mesh per material, so a placed
  // Fletcher's geometry is nineteen `Fletch_hull_M1*` children of
  // `FletcherComplex` rather than a mesh on it, while the standalone glb puts the
  // mesh on the node. A child with a `templateKind` is a separate object with
  // geometry of its own and is never in it, a `Bundle` included: the box is
  // the object's own geometry (`+0x5c`, COL-14). Once con-reader read DC's
  // bare `geometry` word, the AH-64's `AH64HydraBundle` and the Mi-24's
  // `Mi24D_RearStand`, Bundles beside the cockpit LOD, carried meshes, and
  // taking them here shrank the AH-64's box to its rocket pods (5.1 x 0.48 x
  // 1.65 m) and the Mi-24's to its tail stand (0.09 x 0.06 x 0.29 m).
  const meshesOf = node => {
    const found = [];
    if (node.isMesh && node.geometry && !isCollisionNode(node)) found.push(node);
    for (const child of node.children) {
      if (isCollisionNode(child) || !child.isMesh || !child.geometry) continue;
      if (child.userData?.templateKind) continue;
      found.push(child);
    }
    return found;
  };
  // Down the chain to the first node that has any. `guard` is only there so a
  // pathological tree cannot hang the page.
  let body = null, meshes = [];
  for (let node = root, guard = 0; node && guard < 16; guard++) {
    meshes = meshesOf(node);
    if (meshes.length) { body = node; break; }
    node = node.children.find(child => !isCollisionNode(child)
      && GEOMETRY_CHAIN_KINDS.has(child.userData?.templateKind)) ?? null;
  }
  // In the ROOT's own frame, never the world's: `applyMatrix4` on a Box3 takes
  // the AABB of the transformed box, so measuring through `matrixWorld` would
  // make a hull placed at 45 degrees of yaw report a beam of 107 m.
  _inv.copy(root.matrixWorld).invert();
  const union = new THREE.Box3();
  const add = node => {
    node.geometry.computeBoundingBox();
    _box.copy(node.geometry.boundingBox)
      .applyMatrix4(_local.multiplyMatrices(_inv, node.matrixWorld));
    union.union(_box);
  };
  for (const mesh of meshes) add(mesh);
  if (union.isEmpty()) {
    // No mesh down the chain (a landing craft's hull is a `SimpleObject`
    // under its cockpit `LodObject`): every mesh under the root but the
    // effects', each in the root's own frame. Not `setFromObject`: that is a world AABB, and
    // a yawed hull inflates it (a Daihatsu lying at 45 deg read 20.8 m square
    // with its keel 3 m down, and grounded in 2.7 m of water).
    // Effect emitters (the bow-wave and foam sprites 2..3 m under the
    // waterline) are no part of the hull.
    const walk = node => {
      const kind = node.userData?.templateKind;
      if (kind === 'EffectBundle' || kind === 'Emitter') return;
      if (node.isMesh && node.geometry && !isCollisionNode(node)) add(node);
      for (const child of node.children) walk(child);
    };
    walk(root);
    if (union.isEmpty()) union.setFromObject(root).applyMatrix4(_inv);
  }
  union.getSize(_size);
  const size = [_size.x, _size.y, _size.z];
  const bottom = union.min.y;
  // The keel: the lowest point of the hull's own collision geometry, which is
  // the quantity `ResponsePhysics::checkVsTerrain` hands `setUnderWater`. It
  // hangs off whichever of the two shapes above carries it.
  let keel = Infinity;
  const hosts = body ? [body, ...meshes] : [];
  for (const host of hosts) {
    for (const child of host.children) {
      if (!child.isMesh || !child.geometry || !isCollisionNode(child)) continue;
      child.geometry.computeBoundingBox();
      _box.copy(child.geometry.boundingBox)
        .applyMatrix4(_local.multiplyMatrices(_inv, child.matrixWorld));
      keel = Math.min(keel, _box.min.y);
    }
  }
  // Where that box SITS, in x and z: a hull's geometry is not centred on its
  // origin (a Gato's reaches 56.6 m aft and 38.4 m forward), so a footprint
  // laid out symmetrically about the origin misses one end of her and
  // over-reaches the other. `Ship.deepestContact` needs the centre as well as
  // the extents.
  const centre = [(union.min.x + union.max.x) / 2, (union.min.z + union.max.z) / 2];
  return { size, bottom, centre, keel: Number.isFinite(keel) ? keel : bottom };
}

/**
 * An `Aircraft`-shaped physics table, read off a ship's own node tree.
 *
 * Unlike `CORSAIR` — a hand-typed table for one aeroplane — every number here
 * comes out of the glb: the hull's `ObjectTemplate.mass`/`drag`, each `Engine`'s
 * `setDifferential` and `setNoPropellerEffectAtSpeed`, and each `Wing`'s
 * `setWingLift`/`setFlapLift`/`setPositionOffset` with its own
 * `RotationalBundle` range and speed. The only free quantity is the inertia
 * box, and that is the drawn bounding box.
 *
 * Returns null when the root is not a ship, or authors no engine.
 */
export function shipSpec(root) {
  const physics = root?.userData?.physics;
  if (!physics || !(physics.mass > 0)) return null;
  const engines = [];
  const surfaces = [];
  let throttleRate = 0.1;
  // `T1 = Engine+0x10c / maxRotation.z`, and `+0x10c` is the CLIPPED angle, so
  // the pedal's own floor is `minRotation.z / maxRotation.z`. `Fletcher_Engine`
  // runs -4000 to 5000, which is -0.8, not -1: astern is 80 per cent of ahead
  // before the signed square ever sees it.
  let throttleMin = -1;
  root.traverse(node => {
    const data = node.userData || {};
    const part = data.physics;
    if (data.templateKind === 'Engine' && part?.engineType) {
      // A land engine has no thrust at all: `PhysicsEngine::updatePhysics`
      // returns at its second instruction unless `getEngineType() & 1`
      // (`0x0824cc16`), and `c_ETCar` (2) and `c_ETTank` (6) clear it. A PT
      // boat's two `c_ETCar` beach engines drive its beaching wheels, which a
      // ship here does not model; taken as screws they pushed along the nose
      // above the waterline and lent the hull their own throttle range.
      if (!THRUST_ENGINE_TYPES.has(String(part.engineType).toLowerCase())) return;
      engines.push({
        id: node.name,
        engineType: part.engineType,
        position: conPosition(node),
        // `getCurrentRatio` = 3.5*setDifferential / ratioCurve[100*gear/gears],
        // constant for a ship (one gear); `engine-revs.js` has the derivation.
        differential: part.differential ?? DEFAULT_DIFFERENTIAL,
        // `setTorque` is NOT thrust — but it is not only the engine sound
        // either. `getCurrentTorque()` (`0x0824cb10`) is the **divisor of the
        // gearbox's load** (TANK-13), so it sets how hard the rev governor
        // pulls the throttle down, and therefore the top speed.
        torque: part.torque ?? DEFAULT_TORQUE,
        numberOfGears: part.numberOfGears ?? undefined,
        noPropellerEffectAtSpeed: part.noPropellerEffectAtSpeed ?? DEFAULT_NO_PROPELLER_EFFECT_AT_SPEED,
      });
      // `setMaxSpeed` over the rev accumulator's own span, the same reading
      // `CORSAIR.throttleRate` is: `Fletcher_Engine` is 5000 over 5000, so a
      // second from stop to full ahead.
      const span = Math.abs(part.maxRotation?.[2] ?? 0);
      const speed = Math.abs(part.maxSpeed?.[2] ?? 0);
      if (span > 0 && speed > 0) throttleRate = speed / span;
      const roll = data.rig?.axes?.roll;
      if (roll && roll.max > 0 && Number.isFinite(roll.min)) {
        throttleMin = Math.max(-1, Math.min(0, roll.min / roll.max));
      }
    } else if (data.templateKind === 'Wing') {
      const axis = data.rig?.axes?.pitch;
      surfaces.push({
        id: node.name,
        node: node.name,
        attach: conPosition(node),
        offset: part?.positionOffset
          ? [part.positionOffset[0], part.positionOffset[1], part.positionOffset[2]]
          : [0, 0, 0],
        // The node's own glb quaternion IS the mount: a rudder's `setRotation
        // 0/0/-90` arrives already conjugated, and re-deriving it from Euler
        // words the extractor does not emit would be a guess.
        mountQuaternion: [node.quaternion.x, node.quaternion.y,
                          node.quaternion.z, node.quaternion.w],
        min: axis?.min ?? 0,
        max: axis?.max ?? 0,
        maxSpeed: axis?.maxSpeed ?? 0,
        direction: axis?.direction ?? 1,
        input: axis?.input,
        wingLift: part?.wingLift ?? 0,
        flapLift: part?.flapLift ?? 0,
        pitchOffset: part?.pitchOffset ?? 0,
        regulateToLift: part?.regulateToLift ?? 0,
        wingToRegulatorRatio: part?.wingToRegulatorRatio ?? 1,
      });
    }
  });
  if (!engines.length) return null;
  const hull = hullGeometry(root);
  return {
    mass: physics.mass,
    drag: physics.drag ?? 0,
    gravity: 14.73,
    inertiaModifier: physics.inertiaModifier || [1, 1, 1],
    size: hull.size,
    // How far the hull's own geometry and collision boxes reach below the root
    // origin. `keel` is what `setUnderWater` measures and what grounds her.
    boxBottom: hull.bottom,
    keel: hull.keel,
    // `[x, z]` of the geometry box's centre in the hull's own frame: where the
    // footprint the grounding samples actually lies.
    hullCentre: hull.centre,
    // The engine's own `getGeometryInertia`, `(DY²+DZ²)/3` and friends —
    // FOUR times a solid box's. A 115 m hull on a solid box's inertia turns
    // four times too eagerly, and that is most of "too manoeuvrable".
    inertiaLaw: 'geometry',
    // A ship does not stand on the sea bed at her origin: she grounds when her
    // KEEL touches it, which is `-keel` below the origin.
    groundClearance: -hull.keel,
    throttleRate,
    // Astern, from the Engine's own clipped roll range (see `throttleMin`
    // above): -0.8 for every vanilla ship, and `K` is a signed square.
    throttleMin,
    // A ship has no undercarriage to retract, and no `LandingGear` node; these
    // only keep `Aircraft.integrate`'s gear thresholds from firing on a value
    // nothing reads.
    gearUpAltitude: Infinity,
    gearDownAltitude: -Infinity,
    engines,
    surfaces,
  };
}

// --- the engine's own geometry search (COL-14, COL-15) ----------------------
//
// `hullGeometry` above walks the LOD chain the way a ship's tree is built. The
// engine's search for the geometry a body's inertia and box drag read, and for
// its root part's collision mesh, is `findLodGeometry`'s, and on a land
// vehicle the two part company: a car's hull mesh sits under its cockpit LOD,
// which the chain walk never reaches. These are the land drives' (`amphibious.js`
// re-exports them).

// The search itself is `geometry-search.js`, which needs no three.js.
export { ownGeometryMeshes, inertiaGeometryNode, rootCollisionPart } from './geometry-search.js';

/**
 * The `.sm` header box of `node`'s own geometry, `[DX, DY, DZ]`, from the
 * level's collision companion file (`collision-meshes.json`, which the page and the
 * runner load as `hullBodies.collisionMeshes`): its `geometries` maps the
 * geometry template to the mesh file, and that file's `bbox` is the header's
 * `boundsMin`/`boundsMax`, the box `getBoundingBox` (`0x083b4e40`) returns
 * (COL-14). Null without the table or the mesh. A `GeometryTemplate.scale`
 * would scale it (`setScale` `0x083b4640`); no land hull's geometry sets one.
 *
 * @returns {number[]|null}
 */
export function headerGeometryBox(node, collisionMeshes) {
  const geometry = node?.userData?.geometry;
  if (!collisionMeshes || !geometry) return null;
  const key = String(geometry).toLowerCase();
  const file = collisionMeshes.geometries?.[key] ?? key;
  // A geometry with no collision layer of its own is not a `meshes` entry;
  // its header box is kept in `headerBoxes` by template name (FinnWars' skis,
  // whose drawn hull is `scale 0.0001` and whose box is the file's, SM-13).
  const box = collisionMeshes.meshes?.[file]?.bbox ?? collisionMeshes.headerBoxes?.[key];
  if (!box) return null;
  const size = [box[1][0] - box[0][0], box[1][1] - box[0][1], box[1][2] - box[0][2]];
  return size.every(v => v > 0) ? size : null;
}

/**
 * `[DX, DY, DZ]` of the box `getGeometryInertia` (`0x08253930`) reads: the
 * found geometry's own `getBoundingBox` (`0x083b4e40`, the mesh's `+0x28`,
 * which its constructor copies from the template's `+0x40`, which
 * `loadHeader` `0x083a6200` reads straight out of the `.sm` header). Given the
 * level's collision companion file, that header box itself (`headerGeometryBox`).
 * Without it (a harness, the replay) the glb mesh's own vertex box, in the
 * root's frame, which is the header box on every vanilla, XPack1 and XPack2
 * land hull and is not on 17 of Desert Combat's 41 (a Humvee's header is
 * 2.545 x 1.905 x 5.008, its vertices 2.33 x 1.905 x 4.945; COL-15). Null when
 * the tree carries no such geometry (a test double).
 *
 * @returns {number[]|null}
 */
export function inertiaGeometryBox(root, collisionMeshes = null) {
  root.updateWorldMatrix(true, true);
  const node = inertiaGeometryNode(root);
  if (!node) return null;
  const header = headerGeometryBox(node, collisionMeshes);
  if (header) return header;
  const inverse = root.matrixWorld.clone().invert();
  const local = new THREE.Matrix4();
  const union = new THREE.Box3();
  const box = new THREE.Box3();
  // A geometry the exporter left as its collision mesh alone (FHSW's
  // `ISU122_Complex`, `inertiaGeometryNode` step 2) is measured on that.
  const drawn = ownGeometryMeshes(node);
  for (const mesh of drawn.length ? drawn : ownCollisionMeshes(node)) {
    mesh.geometry.computeBoundingBox();
    box.copy(mesh.geometry.boundingBox).applyMatrix4(local.multiplyMatrices(inverse, mesh.matrixWorld));
    union.union(box);
  }
  if (union.isEmpty()) return null;
  const size = union.getSize(new THREE.Vector3());
  return size.x > 0 && size.y > 0 && size.z > 0 ? [size.x, size.y, size.z] : null;
}

/** `getGeometryInertia`'s per-mass inertia off a box, as `(pitch, yaw, roll)`
 *  about the body's x, y and z: `Ix = (DY^2+DZ^2)/3`, `Iy = (DZ^2+DX^2)/3`,
 *  `Iz = (DX^2+DY^2)/3` (collision-response.md section 4.2). */
export function geometryInertia([dx, dy, dz], out = new THREE.Vector3()) {
  return out.set((dy * dy + dz * dz) / 3, (dz * dz + dx * dx) / 3, (dx * dx + dy * dy) / 3);
}

// --- a hull's own col0, for grounding her (the page's `hull-bodies.js` and the
// room server's `room-ships.mjs` both hand these to `Ship`) --------------------

/**
 * How far the hull's own col0 collision VERTICES reach below its origin, in the
 * hull's frame — the same set `BodyWorld.#drivenTerrainDamage` bills and the same
 * set `checkVsTerrain` (`0x0825a960`) drops on the heightfield.
 *
 * `Ship.keel` is the collision BOX's bottom, and on a level whose drawn tree
 * carries no hull collision node it is the drawn geometry box's bottom (ships
 * README §15). A Gato's col0 vertices reach 1.06 m below that box, so a hull
 * grounded on the box would report herself clear of a reef while the damage pass
 * still had a vertex inside it — the one hull on Midway that kept dying after the
 * footprint grounding went in. Handing `Ship` this number makes the two agree.
 */
export function hullCollisionKeel(spec) {
  let lowest = Infinity;
  for (const desc of spec?.parts || []) {
    if (desc.kind !== 'body') continue;
    const layer = desc.shape?.layers?.[0];
    const v = layer?.vertices;
    if (!v) continue;
    const rot = desc.rot;
    for (let i = 0; i < v.length; i += 3) {
      // Part-local -> body frame, `body-contact.js`'s own row convention.
      const y = desc.offset[1]
        + v[i] * rot[0][1] + v[i + 1] * rot[1][1] + v[i + 2] * rot[2][1];
      if (y < lowest) lowest = y;
    }
  }
  return Number.isFinite(lowest) ? lowest : null;
}

/** Every hull (`body`) part's layer-0 col0 in the body frame, as
 *  `[{ vertices, faces }]`: the surface `checkVsTerrain` grounds a hull on,
 *  for `Ship.underside`. */
export function hullCollisionLayers(spec) {
  const out = [];
  for (const desc of spec?.parts || []) {
    if (desc.kind !== 'body') continue;
    const layer = desc.shape?.layers?.[0];
    const v = layer?.vertices;
    if (!v) continue;
    const { offset: o, rot } = desc;
    const vertices = new Float32Array(v.length);
    for (let i = 0; i < v.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        vertices[i + k] = o[k] + v[i] * rot[0][k] + v[i + 1] * rot[1][k] + v[i + 2] * rot[2][k];
      }
    }
    out.push({ vertices, faces: layer.faces });
  }
  return out;
}
