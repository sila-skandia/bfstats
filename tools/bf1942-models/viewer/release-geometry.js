// What a page will never draw again, let go: the level's parked vehicles in
// a replay, which draws the recording's own hulls instead (replay.js) and
// hides the level's for good (map.html `hideBakedVehicles`). On Sector 318
// the spawners group held 15,511 meshes: 167 MiB of geometry arrays, 10,850
// materials the renderer had compiled, and 336 textures nothing else
// samples, 109 MB on the GPU at a phone's size (features/replay-performance,
// "A phone's memory").
//
// Each mesh keeps its node, name, transform and userData: the replay reads
// the vehicles' places and part names (map.html `levelVehicles`). Its
// geometry becomes an empty one with the old one's name and userData, so a
// collision primitive is still one (`isCollisionMesh` reads the geometry's
// userData) and its defence material is still named, and its material one
// shared material that draws nothing. The old geometry and material are
// disposed, their GPU buffers and the renderer's compiled state with them,
// and so is every texture only those materials sampled, unless the caller
// keeps it: the level's own paint, which the replay's hulls wear
// (replay-assets.js `levelSkins`, read before the release). A geometry,
// material or texture something outside the group also uses is left whole.
// Nothing under the group samples anything after it, so a warm-up walks past
// it and a context brought back uploads none of it again (map.html
// `rewarmAfterRestore`).
//
// The static index keeps its own copy of the collision triangles
// (static-index.js `buildCollisionIndex`), and the replay has already taken
// the parked hulls out of the rounds' way (replay-gunfire.js
// `syncReplayCollision`), so nothing either answers changes.

import * as THREE from 'three';

/** The one position attribute every emptied geometry shares: no vertices,
 *  so a bounding volume, a raycast or a draw of one finds nothing. */
const NO_VERTICES = new THREE.BufferAttribute(new Float32Array(0), 3);

/** The one material every released mesh holds: it samples nothing and
 *  draws nothing. */
export const RELEASED_MATERIAL = new THREE.MeshBasicMaterial({ visible: false });
RELEASED_MATERIAL.name = 'released';

/** Every geometry `releaseUndrawn` made: a second pass leaves them be. */
const EMPTIED = new WeakSet();

/** The bytes of the typed arrays `geometry` holds, each array counted once
 *  across a pass (`seen`). */
function geometryBytes(geometry, seen) {
  let bytes = 0;
  const add = attribute => {
    const array = attribute?.array ?? attribute?.data?.array;
    if (!array || seen.has(array)) return;
    seen.add(array);
    bytes += array.byteLength;
  };
  add(geometry.index);
  for (const attribute of Object.values(geometry.attributes ?? {})) add(attribute);
  for (const list of Object.values(geometry.morphAttributes ?? {})) for (const attribute of list) add(attribute);
  return bytes;
}

/** Every texture `material` can sample, its own slots and its uniforms',
 *  added to `into`. */
function texturesOf(material, into) {
  for (const value of Object.values(material)) if (value?.isTexture) into.add(value);
  for (const uniform of Object.values(material.uniforms ?? {})) if (uniform?.value?.isTexture) into.add(uniform.value);
  return into;
}

/** A texture's bytes on the GPU at the size it was given: four a texel, and
 *  a third more for its mips. */
function textureBytes(texture) {
  const image = texture.image;
  const width = image?.width ?? 0;
  const height = image?.height ?? 0;
  const mips = texture.generateMipmaps !== false
    && texture.minFilter !== THREE.NearestFilter && texture.minFilter !== THREE.LinearFilter;
  return width * height * 4 * (mips ? 4 / 3 : 1);
}

const materialsOf = obj => (obj.material ? [obj.material].flat().filter(Boolean) : []);

/** The materials and geometries everything in `root`'s scene but `root`
 *  and what is under it draws with. */
function usedOutside(root) {
  let top = root;
  while (top.parent) top = top.parent;
  const materials = new Set();
  const geometries = new Set();
  const stack = [top];
  while (stack.length) {
    const node = stack.pop();
    if (node === root) continue;
    for (const material of materialsOf(node)) materials.add(material);
    if (node.geometry) geometries.add(node.geometry);
    for (const child of node.children) stack.push(child);
  }
  return { materials, geometries };
}

/** Whether `geometry` is one `releaseUndrawn` left in a mesh's place. */
export function isEmptied(geometry) {
  return EMPTIED.has(geometry);
}

/**
 * Every mesh under `root` drawn from an empty geometry and the material that
 * draws nothing, its own geometry and material disposed, and every texture
 * only they sampled. `keep` is a Set of textures to leave on the GPU all the
 * same. Returns `{ meshes, geometries, bytes, materials, textures,
 * textureBytes }`: the meshes emptied, the geometries let go and their typed
 * arrays' bytes, the materials disposed, the textures disposed and their
 * size on the GPU. A batched mesh keeps its geometry and material (they are
 * the batch). A geometry or material several meshes share is let go once; one
 * something outside `root` also uses is left whole, and so is a texture it
 * samples. Running it again releases only what has been given a geometry
 * since.
 */
export function releaseUndrawn(root, { keep = null } = {}) {
  const out = { meshes: 0, geometries: 0, bytes: 0, materials: 0, textures: 0, textureBytes: 0 };
  if (!root) return out;
  const outside = usedOutside(root);
  const empties = new Map();
  const seen = new Set();
  const materials = new Set();
  root.traverse(obj => {
    const old = obj.isMesh && !obj.isBatchedMesh ? obj.geometry : null;
    if (!old || EMPTIED.has(old)) return;
    let empty = empties.get(old);
    if (!empty) {
      empty = new THREE.BufferGeometry();
      empty.name = old.name;
      empty.userData = old.userData;
      empty.setAttribute('position', NO_VERTICES);
      EMPTIED.add(empty);
      empties.set(old, empty);
      if (!outside.geometries.has(old)) {
        out.geometries += 1;
        out.bytes += geometryBytes(old, seen);
        old.dispose();
      }
    }
    obj.geometry = empty;
    for (const material of materialsOf(obj)) if (material !== RELEASED_MATERIAL) materials.add(material);
    obj.material = RELEASED_MATERIAL;
    out.meshes += 1;
  });
  const outsideTextures = new Set();
  for (const material of outside.materials) texturesOf(material, outsideTextures);
  const textures = new Set();
  for (const material of materials) {
    if (outside.materials.has(material)) continue;
    texturesOf(material, textures);
    material.dispose();
    out.materials += 1;
  }
  for (const texture of textures) {
    if (outsideTextures.has(texture) || keep?.has(texture)) continue;
    out.textureBytes += textureBytes(texture);
    texture.dispose();
    out.textures += 1;
  }
  return out;
}
