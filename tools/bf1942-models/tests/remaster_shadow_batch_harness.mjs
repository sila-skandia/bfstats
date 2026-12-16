// tests/test_remaster_shadow_batch.py: `viewer/remaster-shadow-batch.js` under node,
// against three's own BatchedMesh (three.core has no GPU in it).
import * as THREE from '../viewer/vendor/three-webgpu/three.core.js';
import { batchable, createShadowBatch, SHADOW_BATCH_NAME } from '../viewer/remaster-shadow-batch.js';

const out = {};
const box = new THREE.BoxGeometry(1, 1, 1);
const ball = new THREE.SphereGeometry(0.5, 6, 4);
const solid = new THREE.MeshBasicMaterial();
const mesh = (geometry = box, material = solid) => new THREE.Mesh(geometry, material);

// What can be an instance.
{
  const cut = new THREE.MeshBasicMaterial({ alphaTest: 0.4 });
  const blend = new THREE.MeshBasicMaterial({ transparent: true });
  const moved = new THREE.MeshBasicMaterial(); moved.positionNode = {};
  const skinned = mesh(); skinned.isSkinnedMesh = true;
  const morphed = mesh(box.clone()); morphed.geometry.morphAttributes.position = [box.attributes.position];
  out.batchable = {
    solid: batchable(mesh()), cut: batchable(mesh(box, cut)), blend: batchable(mesh(box, blend)),
    movesItsVertices: batchable(mesh(box, moved)), skinned: batchable(skinned), morphed: batchable(morphed),
    twoMaterials: batchable(mesh(box, [solid, solid])), oneCutOfTwo: batchable(mesh(box, [solid, cut])),
    group: batchable(new THREE.Group()), nothing: batchable(null),
  };
}

const matrixAt = (batch, id) => Array.from(batch._matricesTexture.image.data.slice(id * 16, id * 16 + 16));
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-5);

// A tank of parts under a turning turret; a soldier's skinned body beside it.
{
  const scene = new THREE.Scene();
  const root = new THREE.Group(); scene.add(root);
  const tank = new THREE.Group(); tank.position.set(100, 5, -40); scene.add(tank);
  const turret = new THREE.Group(); turret.position.set(0, 2, 0); tank.add(turret);
  const hull = mesh(); tank.add(hull);
  const wheel = mesh(ball); wheel.position.set(1, -0.5, 2); tank.add(wheel);
  const gun = mesh(); gun.position.set(0, 0, 3); turret.add(gun);
  const body = mesh(); body.isSkinnedMesh = true; scene.add(body);
  scene.updateMatrixWorld(true);
  const records = [hull, wheel, gun, body].map(obj => ({ obj, on: true }));
  for (const r of records) r.obj.castShadow = true;
  const batch = createShadowBatch(THREE, root, { layer: 1 });
  const taken = batch.addAll(records);
  const m = batch.mesh;
  out.taken = {
    taken, count: batch.count, ids: records.map(r => r.batchId),
    meshesStopCasting: [hull.castShadow, wheel.castShadow, gun.castShadow], skinnedStillCasts: body.castShadow,
    name: m.name === SHADOW_BATCH_NAME, layer: m.layers.mask, casts: m.castShadow, culledByThree: m.frustumCulled,
    perInstanceCull: m.perObjectFrustumCulled, inRoot: m.parent === root, skippedByTheCasterFlagging: m.userData.rmShadow === true,
    againIsNothing: batch.addAll(records),
  };
  const shown = batch.sync(scene);
  out.synced = {
    shown,
    hull: near(matrixAt(m, records[0].batchId), hull.matrixWorld.elements),
    wheel: near(matrixAt(m, records[1].batchId), wheel.matrixWorld.elements),
    gun: near(matrixAt(m, records[2].batchId), gun.matrixWorld.elements),
  };
  // The turret turns and the tank drives: the instances follow the parts.
  turret.rotation.y = 1.1; tank.position.x += 7;
  scene.updateMatrixWorld(true);
  const v0 = m._matricesTexture.version;
  batch.sync(scene);
  const v1 = m._matricesTexture.version;
  out.follows = {
    gun: near(matrixAt(m, records[2].batchId), gun.matrixWorld.elements),
    gunAt: [gun.matrixWorld.elements[12], gun.matrixWorld.elements[14]].map(v => +v.toFixed(2)),
    uploaded: v1 > v0,
  };
  // Nothing moved: nothing goes to the GPU.
  batch.sync(scene);
  out.still = { uploaded: m._matricesTexture.version > v1 };
  // Hidden, out of reach, handed to a proxy, out of the scene: each instance leaves; shown again, it returns.
  const vis = () => records.slice(0, 3).map(r => m.getVisibleAt(r.batchId));
  const step = {};
  turret.visible = false; step.turretHidden = (batch.sync(scene), vis()); turret.visible = true;
  records[1].on = false; step.wheelOutOfReach = (batch.sync(scene), vis()); records[1].on = true;
  records[0].proxied = true; step.hullProxied = (batch.sync(scene), vis()); records[0].proxied = false;
  scene.remove(tank); step.tankGone = (batch.sync(scene), vis()); scene.add(tank);
  step.back = (batch.sync(scene), vis());
  out.shown = step;
  // A part that left for good gives its instance up; the next part takes the id.
  const leaving = records[1].batchId;
  batch.remove(records[1]);
  const spare = { obj: mesh(ball), on: true }; tank.add(spare.obj); scene.updateMatrixWorld(true);
  batch.addAll([spare]);
  out.removed = { count: batch.count, idCleared: records[1].batchId === null, reused: spare.batchId === leaving, sameBatch: batch.mesh === m };
  // A new level.
  batch.reset();
  out.reset = { mesh: batch.mesh === null, count: batch.count, ids: [records[0].batchId, records[2].batchId], gone: m.parent === null };
}

// Out of room: a new batch, never the old one resized.
{
  const scene = new THREE.Scene();
  const root = new THREE.Group(); scene.add(root);
  const batch = createShadowBatch(THREE, root, { layer: 1, instances: 2, vertices: 24, indices: 36 });
  const part = (geometry, x) => { const o = mesh(geometry); o.position.x = x; scene.add(o); return { obj: o, on: true }; };
  const first = [part(box, 1), part(box, 2)];
  scene.updateMatrixWorld(true);
  batch.addAll(first);
  const a = batch.mesh; const textureA = a._matricesTexture; const capA = { ...batch.capacity };
  batch.sync(scene);
  // Two more parts and a second shape: over every limit at once.
  const more = [part(box, 3), part(ball, 4), part(ball, 5)];
  scene.updateMatrixWorld(true);
  batch.addAll(more);
  const b = batch.mesh; const capB = { ...batch.capacity };
  batch.sync(scene);
  const all = [...first, ...more];
  out.grown = {
    newBatch: a !== b, oldGone: a.parent === null, newTextures: b._matricesTexture !== textureA,
    oneInRoot: root.children.length, builds: [capA.builds, capB.builds],
    room: [capB.instances >= all.length, capB.vertices >= capB.usedVertices, capB.indices >= capB.usedIndices],
    count: batch.count, ids: all.map(r => r.batchId).sort(),
    everyPartWhereItIs: all.every(r => near(matrixAt(b, r.batchId), r.obj.matrixWorld.elements)),
    everyPartShown: all.every(r => b.getVisibleAt(r.batchId)),
    geometries: b._geometryInfo.length,
  };
  // Inside the room there is, the same batch takes a part.
  const one = [part(box, 6)];
  scene.updateMatrixWorld(true);
  batch.addAll(one);
  out.grown.sameBatchWithRoom = batch.mesh === b;
}

const noVertices = () => {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
  return g;
};
const stage = options => {
  const scene = new THREE.Scene();
  const root = new THREE.Group(); scene.add(root);
  const part = (geometry, x) => { const o = mesh(geometry); o.position.x = x; o.castShadow = true; scene.add(o); return { obj: o, on: true }; };
  return { scene, root, part, batch: createShadowBatch(options.THREE ?? THREE, root, { layer: 1, ...options }) };
};
const attempt = fn => { try { fn(); return null; } catch (error) { return String(error.message); } };

// A replay lets the level's parked vehicles go: each mesh keeps its node and
// is given an empty geometry (release-geometry.js). Then the recording's own
// hulls arrive, and the batch has to grow with those parts still in it.
{
  const { scene, root, part, batch } = stage({ instances: 2, vertices: 24, indices: 36 });
  const parked = [part(box, 1), part(box, 2)];
  scene.updateMatrixWorld(true);
  batch.addAll(parked);
  const a = batch.mesh;
  batch.sync(scene);
  const empty = noVertices();
  for (const r of parked) r.obj.geometry = empty;
  const hulls = [part(ball, 3), part(ball, 4), part(ball, 5)];
  scene.updateMatrixWorld(true);
  const growThrew = attempt(() => batch.addAll(hulls));
  const b = batch.mesh;
  const syncThrew = attempt(() => batch.sync(scene));
  const all = [...parked, ...hulls];
  out.replaced = {
    growThrew, syncThrew, newBatch: b !== a, oneInRoot: root.children.length, count: batch.count,
    ids: all.map(r => r.batchId).sort(),
    hullsWhereTheyAre: hulls.every(r => near(matrixAt(b, r.batchId), r.obj.matrixWorld.elements)),
    hullsShown: hulls.every(r => b.getVisibleAt(r.batchId)),
    // Still the shapes they were taken as, until the renderer drops them.
    geometries: b._geometryInfo.length,
  };
  // The renderer drops them: their instances go and their shape idles.
  for (const r of parked) batch.remove(r);
  const freed = attempt(() => batch.sync(scene));
  out.replaced.dropped = {
    syncThrew: freed, count: batch.count, ids: parked.map(r => r.batchId),
    idle: batch.capacity.idleVertices, sameBatch: batch.mesh === b,
    againIsNothing: (batch.remove(parked[0]), batch.count),
  };
}

// The geometry nothing uses is left behind by the next batch; over half of
// what the batch holds, `compact` builds that batch.
{
  const { scene, root, part, batch } = stage({ instances: 8, vertices: 24, indices: 36 });
  const tiny = new THREE.PlaneGeometry(1, 1);
  const parked = [part(box, 1), part(box.clone(), 2), part(ball, 3)];
  const kept = part(tiny, 4);
  scene.updateMatrixWorld(true);
  batch.addAll([...parked, kept]);
  const a = batch.mesh; const before = { ...batch.capacity };
  const early = batch.compact();
  // One shape idle of four: its place is kept, and the next part of that
  // shape takes it without a byte more.
  batch.remove(parked[2]);
  const idleOne = batch.capacity.idleVertices;
  const again = part(ball, 5); scene.updateMatrixWorld(true);
  batch.addAll([again]);
  const reused = { sameBatch: batch.mesh === a, used: batch.capacity.usedVertices === before.usedVertices, idle: batch.capacity.idleVertices,
    geometries: a._geometryInfo.length };
  // Most of it idle: a new batch of what is still used.
  batch.remove(parked[0]); batch.remove(parked[1]); batch.remove(again);
  const idleMost = batch.capacity.idleVertices;
  const built = batch.compact();
  const b = batch.mesh; batch.sync(scene);
  out.compacted = {
    early, idleOne, reused, idleMost, usedBefore: before.usedVertices, built, newBatch: b !== a, oldGone: a.parent === null,
    oneInRoot: root.children.length, geometries: b._geometryInfo.length, used: batch.capacity.usedVertices, idle: batch.capacity.idleVertices,
    count: batch.count, keptWhereItIs: near(matrixAt(b, kept.batchId), kept.obj.matrixWorld.elements), keptShown: b.getVisibleAt(kept.batchId),
    againIsNothing: batch.compact(),
  };
}

// A batch that cannot be built (no memory for one that size) leaves the one
// in use as it was, and the new parts cast for themselves.
{
  const fail = { on: false, at: null };
  const tiny = new THREE.PlaneGeometry(1, 1);
  class Batched extends THREE.BatchedMesh {
    constructor(...args) { if (fail.on) throw new RangeError('Array buffer allocation failed'); super(...args); }
    addInstance(id) { if (fail.at === this.instanceCount) throw new Error('no instance'); return super.addInstance(id); }
  }
  const { scene, root, part, batch } = stage({ THREE: { ...THREE, BatchedMesh: Batched }, instances: 2, vertices: 24, indices: 36 });
  const first = [part(box, 1), part(box, 2)];
  scene.updateMatrixWorld(true);
  batch.addAll(first);
  const a = batch.mesh; const capA = { ...batch.capacity };
  const said = []; const error = console.error; console.error = (...args) => said.push(String(args[0]));
  fail.on = true;
  const more = [part(ball, 3), part(ball, 4)];
  scene.updateMatrixWorld(true);
  let taken = null;
  const threw = attempt(() => { taken = batch.addAll(more); });
  const syncThrew = attempt(() => batch.sync(scene));
  console.error = error;
  const held = {
    threw, syncThrew, taken, said: said.length, sameBatch: batch.mesh === a, stillInRoot: a.parent === root, count: batch.count,
    capacity: JSON.stringify(batch.capacity) === JSON.stringify(capA),
    firstWhereTheyAre: first.every(r => near(matrixAt(a, r.batchId), r.obj.matrixWorld.elements)),
    newIds: more.map(r => r.batchId), newCastThemselves: more.map(r => r.obj.castShadow),
    notAskedAgain: batch.addAll(more),
  };
  // Memory back: the next part is taken, in a batch of what is in the books.
  fail.on = false;
  const later = [part(ball, 5)];
  scene.updateMatrixWorld(true);
  held.laterTaken = batch.addAll(later);
  held.laterCount = batch.count;
  held.laterGeometries = batch.mesh._geometryInfo.length;
  held.laterSyncThrew = attempt(() => batch.sync(scene));
  // The same with room to spare: the second of two new parts gets no
  // instance, and the first gives its own back.
  const b = batch.mesh; const before = batch.count;
  const pair = [part(tiny, 6), part(tiny, 7)];
  scene.updateMatrixWorld(true);
  fail.at = b.instanceCount + 1;
  console.error = () => {};
  const inPlaceThrew = attempt(() => { held.inPlaceTaken = batch.addAll(pair); });
  console.error = error;
  fail.at = null;
  held.inPlace = {
    threw: inPlaceThrew, syncThrew: attempt(() => batch.sync(scene)), sameBatch: batch.mesh === b,
    count: batch.count === before, instances: b.instanceCount === before, ids: pair.map(r => r.batchId),
    castThemselves: pair.map(r => r.obj.castShadow),
    // Its shape was given a place, which the next part of that shape takes.
    idle: batch.capacity.idleVertices, next: batch.addAll([part(tiny, 8)]), idleAfter: batch.capacity.idleVertices,
  };
  out.notBuilt = held;
}

console.log(JSON.stringify(out));
