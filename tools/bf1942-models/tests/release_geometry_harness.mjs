// `viewer/release-geometry.js` and the level's `releaseParkedVehicles`
// (level-statics.js) under node: a parked vehicles group whose geometry,
// materials and textures a replay lets go, every node kept, and the level's
// paint (replay-assets.js `levelSkins`) read before and handed back after.
// Prints one JSON object for test_release_geometry.py.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installModuleHooks, viewerDir } from '../sim/env.mjs';

const viewer = viewerDir();
installModuleHooks(viewer);
const imp = name => import(pathToFileURL(path.join(viewer, name)).href);
const [THREE, { releaseUndrawn, isEmptied, RELEASED_MATERIAL }, { isCollisionMesh }, { createLevelStatics },
  { levelSkins }] = await Promise.all([
  imp('vendor/three.module.js'), imp('release-geometry.js'), imp('collision-meshes.js'), imp('level-statics.js'),
  imp('replay-assets.js'),
]);

/** A box's geometry (24 vertices, 36 indices: positions, normals, uvs). */
const boxGeometry = () => new THREE.BoxGeometry(2, 1, 4);
const bytesOf = g => [g.index, ...Object.values(g.attributes)].reduce((n, a) => n + (a ? a.array.byteLength : 0), 0);

/** The level: a parked group (a tank whose hull and turret share one
 *  geometry and one paint, a collision primitive, a skinned track, a
 *  two-material part; a jeep) under `spawners`, and outside it a wreck
 *  drawing the jeep's own geometry and material and a wall sampling one of
 *  the track's textures. */
function parked() {
  const level = new THREE.Group();
  const spawners = new THREE.Group();
  spawners.name = 'spawners';
  level.add(spawners);
  // A mipmapped texture (a third more for its mips) and a data texture
  // (none).
  const paintTex = new THREE.Texture({ width: 128, height: 128 });
  paintTex.name = 'texture/tiger_paint';
  const lightTex = new THREE.DataTexture(new Uint8Array(64 * 64 * 4), 64, 64);
  const sharedTex = new THREE.Texture({ width: 32, height: 32 });
  const skinTex = new THREE.Texture({ width: 256, height: 256 });
  skinTex.name = 'texture/africa/tiger_mantlet';
  const willyTex = new THREE.Texture({ width: 16, height: 16 });
  const textures = { paintTex, lightTex, sharedTex, skinTex, willyTex };

  const tank = new THREE.Group();
  tank.name = 'Tiger';
  tank.position.set(10, 0, -20);
  tank.userData.templateKind = 'PlayerControlObject';
  spawners.add(tank);
  const armour = boxGeometry();
  armour.name = 'tiger_hull_m1';
  const paint = new THREE.MeshLambertMaterial({ name: 'tiger_paint', map: paintTex, lightMap: lightTex });
  const hull = new THREE.Mesh(armour, paint);
  hull.name = 'TigerHull';
  const turret = new THREE.Mesh(armour, paint);
  turret.name = 'TigerTurret';
  turret.position.y = 1.5;
  tank.add(hull, turret);
  const collisionGeometry = boxGeometry();
  collisionGeometry.userData = { collision: true, defenseMaterial: 61 };
  const collisionMaterial = new THREE.MeshBasicMaterial();
  const collision = new THREE.Mesh(collisionGeometry, collisionMaterial);
  collision.name = 'TigerHull_col';
  collision.visible = false;
  tank.add(collision);
  const trackGeometry = boxGeometry();
  const count = trackGeometry.attributes.position.count;
  trackGeometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4));
  trackGeometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(new Float32Array(count * 4).fill(0.25), 4));
  const bone = new THREE.Bone();
  bone.name = 'track_bone';
  const trackMaterial = new THREE.MeshLambertMaterial({ map: sharedTex });
  const track = new THREE.SkinnedMesh(trackGeometry, trackMaterial);
  track.name = 'TigerTrack';
  track.add(bone);
  track.bind(new THREE.Skeleton([bone]));
  tank.add(track);
  const twoGeometry = boxGeometry();
  twoGeometry.clearGroups();
  twoGeometry.addGroup(0, 18, 0);
  twoGeometry.addGroup(18, 18, 1);
  // A shader's own uniform samples a texture too.
  const skinMaterial = new THREE.ShaderMaterial({ uniforms: { tSkin: { value: skinTex } } });
  const two = new THREE.Mesh(twoGeometry, [skinMaterial, new THREE.MeshLambertMaterial({ map: paintTex })]);
  two.name = 'TigerMantlet';
  tank.add(two);
  const jeepGeometry = boxGeometry();
  const willy = new THREE.MeshLambertMaterial({ name: 'willy', map: willyTex });
  const jeep = new THREE.Mesh(jeepGeometry, willy);
  jeep.name = 'Willy';
  jeep.position.set(-5, 0, 3);
  spawners.add(jeep);
  const wreck = new THREE.Mesh(jeepGeometry, willy);
  wreck.name = 'StaticWilly';
  level.add(wreck);
  const wall = new THREE.Mesh(boxGeometry(), new THREE.MeshLambertMaterial({ map: sharedTex }));
  wall.name = 'Wall';
  level.add(wall);
  level.updateMatrixWorld(true);
  return {
    level, spawners, tank, hull, turret, collision, track, two, jeep, wreck, wall, textures,
    geometries: { armour, collisionGeometry, trackGeometry, twoGeometry, jeepGeometry },
    materials: { paint, collisionMaterial, trackMaterial, skinMaterial, twoSecond: two.material[1], willy },
  };
}

const tree = root => {
  const out = [];
  root.traverse(o => out.push([o.name, o.type, o.parent?.name ?? null, o.matrixWorld.elements.map(v => +v.toFixed(4))]));
  return out;
};
/** A dispose counter on each of `things`, by its key. */
const counting = things => {
  const counts = {};
  for (const [key, thing] of Object.entries(things)) {
    counts[key] = 0;
    thing.addEventListener('dispose', () => { counts[key] += 1; });
  }
  return counts;
};

const out = {};
{
  const p = parked();
  const geometryDisposed = counting(p.geometries);
  const materialDisposed = counting(p.materials);
  const textureDisposed = counting(p.textures);
  const { armour, collisionGeometry, trackGeometry, twoGeometry } = p.geometries;
  const expectBytes = [armour, collisionGeometry, trackGeometry, twoGeometry].reduce((n, g) => n + bytesOf(g), 0);
  const before = tree(p.level);
  const userData = p.geometries.collisionGeometry.userData;
  const released = releaseUndrawn(p.spawners, { keep: new Set([p.textures.skinTex]) });
  const inside = [p.hull, p.turret, p.collision, p.track, p.two, p.jeep];
  out.first = {
    released,
    expectBytes,
    // The paint's 128 x 128 with its mips, and the lightmap's 64 x 64 without.
    expectTextureBytes: 128 * 128 * 4 * 4 / 3 + 64 * 64 * 4,
    geometryDisposed,
    materialDisposed,
    textureDisposed,
    sameTree: JSON.stringify(tree(p.level)) === JSON.stringify(before),
    releasedMaterial: inside.every(m => m.material === RELEASED_MATERIAL),
    releasedDrawsNothing: RELEASED_MATERIAL.visible === false
      && Object.values(RELEASED_MATERIAL).every(v => !v?.isTexture),
    emptied: inside.map(m => isEmptied(m.geometry)),
    vertices: [p.hull, p.collision, p.track, p.jeep].map(m => m.geometry.attributes.position.count),
    sharedOneEmpty: p.hull.geometry === p.turret.geometry,
    namesKept: [p.hull.geometry.name, p.jeep.geometry.name],
    collisionStill: isCollisionMesh(p.collision),
    collisionUserData: p.collision.geometry.userData === userData && p.collision.geometry.userData.defenseMaterial,
    // The wreck outside the group draws the jeep's geometry and material:
    // its own, whole, the material's texture with it.
    outsideKept: p.wreck.geometry === p.geometries.jeepGeometry && !isEmptied(p.wreck.geometry)
      && p.wreck.material === p.materials.willy,
    outsideVertices: p.wreck.geometry.attributes.position.count,
    wallKept: p.wall.material.map === p.textures.sharedTex,
    arraysIntact: p.geometries.jeepGeometry.attributes.position.array.length,
  };
  // A box, a raycast and a draw's bounds over the emptied group: nothing,
  // and no throw (the skinned track included).
  let boxEmpty = null, hits = null, err = null;
  try {
    boxEmpty = new THREE.Box3().setFromObject(p.tank).isEmpty();
    const ray = new THREE.Raycaster(new THREE.Vector3(10, 0.5, 30), new THREE.Vector3(0, 0, -1));
    hits = ray.intersectObject(p.spawners, true).map(h => h.object.name);
    p.track.computeBoundingSphere();
    p.track.computeBoundingBox();
  } catch (e) {
    err = String(e?.stack ?? e).slice(0, 400);
  }
  out.after = { boxEmpty, hits, err };
  // Again: nothing left to let go; a mesh given a geometry since is, and
  // its material.
  out.again = releaseUndrawn(p.spawners);
  const lateMaterial = new THREE.MeshLambertMaterial({ map: new THREE.Texture({ width: 8, height: 8 }) });
  const late = new THREE.Mesh(boxGeometry(), lateMaterial);
  late.name = 'Late';
  p.spawners.add(late);
  out.late = releaseUndrawn(p.spawners);
  out.none = releaseUndrawn(null);
}
{
  // A group with no scene around it: nothing is outside it.
  const p = parked();
  p.level.remove(p.spawners);
  const r = releaseUndrawn(p.spawners);
  out.alone = { geometries: r.geometries, materials: r.materials, textures: r.textures };
}
{
  // The level's own: what the statics call `spawnersRoot`, or nothing.
  const statics = createLevelStatics({});
  out.noGroup = statics.releaseParkedVehicles();
  const p = parked();
  statics.spawnersRoot = p.spawners;
  const r = statics.releaseParkedVehicles({ keep: new Set([p.textures.skinTex]) });
  out.level = { meshes: r.meshes, geometries: r.geometries, materials: r.materials, textures: r.textures,
    wreckWhole: !isEmptied(p.wreck.geometry) };
}
{
  // A page opened on a recording reads the level's paint (`levelSkins`)
  // before it lets the parked vehicles go, at the level's load (map.html
  // `releaseParkedAtLoad`), keeps it, and is handed the same map when the
  // replay asks after: the paint in it whole, though the level no longer
  // draws it anywhere. The replay's hulls wear it.
  const p = parked();
  const africa = new THREE.Texture({ width: 64, height: 64 });
  africa.name = 'texture/Africa/sherma_i';
  const sherman = new THREE.Mesh(boxGeometry(), new THREE.MeshLambertMaterial({ map: africa }));
  sherman.name = 'Sherman';
  p.spawners.add(sherman);
  const disposed = counting({ africa });
  const skins = levelSkins(p.level);
  const released = releaseUndrawn(p.spawners, { keep: new Set(skins.values()) });
  const again = levelSkins(p.level);
  // What a fresh read of the emptied level would find.
  const drawn = [];
  p.level.traverse(o => { for (const m of [o.material].flat()) if (m?.map?.name) drawn.push(m.map.name); });
  const other = levelSkins(parked().level);
  out.skins = {
    keys: [...skins.keys()],
    same: again === skins,
    kept: again.get('sherma_i') === africa,
    disposed: disposed.africa,
    shermanEmptied: sherman.material === RELEASED_MATERIAL,
    stillDrawn: drawn.includes('texture/Africa/sherma_i'),
    releasedTextures: released.textures,
    otherRoot: other !== skins && other.size === 0,
    none: levelSkins(null).size,
  };
}
console.log(JSON.stringify(out));
