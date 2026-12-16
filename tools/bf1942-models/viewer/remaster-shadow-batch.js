// Remaster mode's moving shadow casters, drawn as one batch a cascade
// (features/remaster-browser, "Fewer objects").
//
// The statics cast through merged proxies (remaster-shadow-proxies.js).
// What moves cast for itself, part by part: a Sherman is 74 caster meshes
// (every wheel is three), a Priest 67, and each was an object three's WebGPU
// renderer handled in JavaScript in every cascade it fell in, some 5
// microseconds a time. Three tanks near the eye on El Alamein were 400 of the
// frame's 990 objects.
//
// Here every rigid moving caster is an instance of one `BatchedMesh` that
// only the sun's shadow cameras see. The instance's matrix is the part's own
// world matrix, copied each frame, so the shadow is the one the part cast by
// itself: the turret turns, the barrel lifts, a wheel rides its spring. A
// cascade then handles one object and issues the draws natively.
//
// What stays a caster of its own: a skinned mesh (its bones are not a
// matrix), a cut-out (it needs its texture), and a mesh whose material moves
// its vertices.
//
// `THREE` is handed in (three/webgpu on the page, three.core under node), so
// the tests run this module as it is.

export const SHADOW_BATCH_NAME = 'remaster shadow batch';

/** True when `obj` can cast as an instance: rigid, opaque, its vertices its own. */
export function batchable(obj) {
  if (!obj?.isMesh || obj.isSkinnedMesh || obj.isInstancedMesh || obj.isBatchedMesh) return false;
  const g = obj.geometry;
  if (!g?.attributes?.position || g.morphAttributes?.position) return false;
  for (const m of [obj.material].flat()) {
    if (!m) return false;
    // A cut-out casts the shape of its texture, a blend none of this.
    if (m.alphaTest > 0 || m.transparent || m.remasterSprite) return false;
    if (m.positionNode || m.castShadowPositionNode || m.displacementMap) return false;
  }
  return true;
}

/** `geometry`'s positions and index alone, as plain floats: what a shadow needs,
 *  and one layout for every part whatever its file stored. */
function shadowGeometry(THREE, geometry) {
  const pos = geometry.getAttribute('position');
  const n = pos.count;
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { out[i * 3] = pos.getX(i); out[i * 3 + 1] = pos.getY(i); out[i * 3 + 2] = pos.getZ(i); }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(out, 3));
  const index = geometry.getIndex();
  if (index) g.setIndex(Array.from(index.array));
  else g.setIndex(Array.from({ length: n }, (_, i) => i));
  if (!geometry.boundingSphere) geometry.computeBoundingSphere();
  g.boundingSphere = geometry.boundingSphere.clone();
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  g.boundingBox = geometry.boundingBox.clone();
  return g;
}

/**
 * The batch for one scene. `addAll(records)` takes caster records (`{ obj }`,
 * the renderer's own; `record.on` is its reach judgement, `record.proxied`
 * the proxies' claim on it), `sync(scene)` once a frame before the first
 * cascade, `remove(record)` when its mesh has gone or been given another
 * geometry, `compact()` now and then.
 *
 * An instance is of the geometry its mesh had when it was taken
 * (`record.batchGeometry`), never of the one the mesh holds now: a replay
 * lets the level's parked vehicles go by giving each mesh an empty geometry
 * (release-geometry.js), and a batch that read the mesh again when it grew
 * found a geometry it had never been given, threw half built, and left every
 * frame after it drawn into a shadow map (features/remaster-browser, "A
 * replay that never moved").
 *
 * The batch never grows in place. `BatchedMesh.setInstanceCount` and
 * `setGeometrySize` replace the instance textures and the geometry, and a
 * cascade's draw record, compiled against the old ones, is not rebuilt for
 * it: the shadow pass went on reading matrices nobody wrote any more, and
 * every moving caster lost its shadow. Out of room, a new batch is built at
 * twice the need and the old one let go, and only once the new one is whole:
 * a batch that cannot be built leaves the one in use as it was.
 */
export function createShadowBatch(THREE, root, { layer = 1, instances = 256, vertices = 32768, indices = 98304 } = {}) {
  const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
  material.name = 'shadow batch';
  let batch = null;
  let capInstances = 0, capVertices = 0, capIndices = 0;
  /** The batch's geometry space given out, and the part of it whose parts
   *  have all left: that space comes back with the next batch. */
  let usedVertices = 0, usedIndices = 0, idleVertices = 0;
  let builds = 0;
  /** geometry -> { id, vertices, indices, refs } in the batch. One no part
   *  uses any more (`refs` 0) keeps its place until the next batch, so the
   *  next part of that shape costs nothing. */
  const geometries = new Map();
  /** The records batched, in no order: each has an instance. */
  const records = new Set();

  const sizeOf = geometry => {
    const n = geometry.getAttribute('position').count;
    return { vertices: n, indices: geometry.getIndex()?.count ?? n };
  };

  function addGeometry(into, geometry) {
    const g = shadowGeometry(THREE, geometry);
    try { return into.addGeometry(g); } finally { g.dispose(); }
  }

  function place(record) {
    record.batchId = batch.addInstance(geometries.get(record.batchGeometry).id);
    record.batchShown = true;
  }

  /** A batch with room to spare for everything batched, in place of the last
   *  one. The geometries no part uses stay behind. */
  function build() {
    let nv = 0, ni = 0;
    for (const entry of geometries.values()) if (entry.refs > 0) { nv += entry.vertices; ni += entry.indices; }
    const cap = [Math.max(instances, records.size * 2), Math.max(vertices, nv * 2), Math.max(indices, ni * 2)];
    const next = new THREE.BatchedMesh(...cap, material);
    const ids = new Map();
    const placed = [];
    try {
      for (const [geometry, entry] of geometries) if (entry.refs > 0) ids.set(geometry, addGeometry(next, geometry));
      for (const record of records) placed.push(next.addInstance(ids.get(record.batchGeometry)));
    } catch (error) {
      next.dispose();
      throw error;
    }
    // Whole: from here it is the batch, and nothing below can fail.
    next.name = SHADOW_BATCH_NAME;
    next.castShadow = true;
    next.receiveShadow = false;
    next.frustumCulled = false;
    // Each cascade draws the instances inside its own box.
    next.perObjectFrustumCulled = true;
    next.sortObjects = false;
    next.matrixAutoUpdate = false;
    next.layers.set(layer);
    next.userData.rmShadow = true;
    next.userData.shadowProxy = true;
    if (batch) { batch.removeFromParent(); batch.dispose(); }
    batch = next;
    root.add(batch);
    builds++;
    [capInstances, capVertices, capIndices] = cap;
    usedVertices = nv; usedIndices = ni; idleVertices = 0;
    for (const [geometry, entry] of geometries) {
      if (entry.refs > 0) entry.id = ids.get(geometry);
      else geometries.delete(geometry);
    }
    let i = 0;
    for (const record of records) { record.batchId = placed[i++]; record.batchShown = true; }
  }

  /** `record` out of the books: its geometry one part fewer. */
  function forget(record) {
    records.delete(record);
    const entry = geometries.get(record.batchGeometry);
    if (entry && --entry.refs === 0) {
      // Never given a place (the batch it was meant for was not built).
      if (entry.id < 0) geometries.delete(record.batchGeometry);
      else idleVertices += entry.vertices;
    }
    record.batchGeometry = null;
  }

  return {
    get mesh() { return batch; },
    get count() { return records.size; },
    get capacity() {
      return { instances: capInstances, vertices: capVertices, indices: capIndices, usedVertices, usedIndices, idleVertices, builds };
    },
    /**
     * Take each record's mesh as an instance. A record that has to cast for
     * itself gets `batchId` -1; one taken gets its instance's id, and its
     * mesh stops casting.
     */
    addAll(list) {
      const take = [];
      const fresh = [];
      let nv = usedVertices, ni = usedIndices;
      for (const record of list) {
        if (record.batchId != null) continue;
        if (!batchable(record.obj)) { record.batchId = -1; continue; }
        const geometry = record.obj.geometry;
        let entry = geometries.get(geometry);
        if (!entry) {
          entry = { id: -1, refs: 0, ...sizeOf(geometry) };
          geometries.set(geometry, entry);
          fresh.push(geometry);
          nv += entry.vertices; ni += entry.indices;
        } else if (entry.refs === 0 && entry.id >= 0) {
          idleVertices -= entry.vertices;
        }
        entry.refs++;
        record.batchGeometry = geometry;
        records.add(record);
        take.push(record);
      }
      if (!take.length) return 0;
      try {
        if (!batch || records.size > capInstances || nv > capVertices || ni > capIndices) build();
        else {
          for (const geometry of fresh) {
            const entry = geometries.get(geometry);
            entry.id = addGeometry(batch, geometry);
            usedVertices += entry.vertices; usedIndices += entry.indices;
          }
          for (const record of take) place(record);
        }
      } catch (error) {
        // No room made for them (no memory for a batch that size, on a
        // phone): the batch in use keeps every part it had, and these cast
        // for themselves, as every part did before there was a batch.
        for (const record of take) {
          if (Number.isInteger(record.batchId)) batch.deleteInstance(record.batchId);
          forget(record);
          record.batchId = -1;
        }
        console.error('[remaster] shadow batch: the new parts cast for themselves', error);
        return 0;
      }
      // The mesh itself stops casting: its instance does.
      for (const record of take) record.obj.castShadow = false;
      return take.length;
    },
    /** `record`'s instance let go: its mesh has left, or holds another
     *  geometry than the one batched. */
    remove(record) {
      if (!records.has(record)) return;
      batch.deleteInstance(record.batchId);
      forget(record);
      record.batchId = null;
    },
    /**
     * A new batch without the geometry nothing uses, once that is more than
     * half of what the batch holds: after a replay let the level's parked
     * vehicles go, the batch was still most of their shapes, and the map
     * above the only thing keeping their arrays. Returns whether it built.
     */
    compact() {
      if (!batch || idleVertices * 2 <= usedVertices) return false;
      try {
        build();
      } catch (error) {
        // The batch in use still draws every part; it holds what it held.
        console.error('[remaster] shadow batch: not compacted', error);
        idleVertices = 0;
        return false;
      }
      return true;
    },
    /**
     * This frame's instances: each shown where its mesh would have cast
     * (judged in reach, not handed to a proxy, shown in `scene` through
     * every ancestor), at the mesh's own world matrix.
     */
    sync(scene) {
      if (!batch || !records.size) return 0;
      const data = batch._matricesTexture.image.data;
      let shown = 0;
      // The matrices go to the GPU only when one of them moved.
      let dirty = false;
      for (const record of records) {
        const obj = record.obj;
        let on = !!record.on && !record.proxied;
        if (on) {
          let top = obj;
          for (let a = obj; a; a = a.parent) { if (!a.visible) { on = false; break; } top = a; }
          if (on && top !== scene) on = false;
        }
        if (on !== record.batchShown) { record.batchShown = on; batch.setVisibleAt(record.batchId, on); }
        if (!on) continue;
        const e = obj.matrixWorld.elements;
        for (let i = 0, o = record.batchId * 16; i < 16; i++) {
          // Compared as the texture holds them, in single precision.
          const v = Math.fround(e[i]);
          if (data[o + i] !== v) { data[o + i] = v; dirty = true; }
        }
        shown++;
      }
      if (dirty) batch._matricesTexture.needsUpdate = true;
      return shown;
    },
    /** A new level: every instance and geometry let go. */
    reset() {
      for (const record of records) { record.batchId = null; record.batchGeometry = null; }
      records.clear();
      geometries.clear();
      usedVertices = 0; usedIndices = 0; idleVertices = 0;
      if (batch) { batch.removeFromParent(); batch.dispose(); batch = null; }
      capInstances = 0; capVertices = 0; capIndices = 0;
    },
  };
}
