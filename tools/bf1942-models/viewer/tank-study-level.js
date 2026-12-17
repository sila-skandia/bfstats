// The gunner's view uses the map viewer's scenery passes. No second world,
// vehicle spawns or flag ownership are inferred from a two-tank recording.
import * as THREE from 'three';
import { GLTFLoader } from './glb-loader.js';
import { disposeModel } from './dispose-model.js';
import { idleFirePose } from './idle-vehicle.js';
import { createLevelSky } from './level-sky.js';
import { createLevelShading } from './level-shading.js';
import { createLevelStatics } from './level-statics.js';
import { createLevelEdge } from './level-edge.js';
import { bindTreeFoliage } from './tree-foliage.js';
import { buildHeightfield } from './heightfield.js';
import { studyLevel } from './tank-study-terrain.js';

// Omit the gameplay layer before GLTFLoader starts fetching textures.
// Its animation tracks would pull the vehicles and cloth back in.
const gameplay = new Set(['spawners', 'controlPoints', 'flagCloth', 'flagClothAlt']);
function sceneryOnly({ json }) {
  return {
    name: 'BFSTATS_study_scenery',
    beforeRoot() {
      json.animations = [];
      for (const scene of json.scenes) {
        scene.nodes = scene.nodes.filter(i => {
          const node = json.nodes[i];
          return node.name !== 'spawners' && !gameplay.has(node.extras?.kind);
        });
      }
    },
  };
}

/** Load a private scene. The caller adds the two tanks and owns the camera. */
export async function loadStudyLevel(fight, renderer, signal) {
  if (signal?.aborted) return null;
  const level = await studyLevel(fight);
  if (!level?.row.glb || signal?.aborted) return null;
  const { base, row, extras } = level;
  const url = `${base}/${row.glb}`;
  const dir = row.glb.replace(/\/[^/]+$/, '');
  const scene = new THREE.Scene();
  const hemi = new THREE.HemisphereLight();
  const sun = new THREE.DirectionalLight();
  const [x, y, z] = extras.sunDirection || [-0.35, 0.8, 0.45];
  sun.position.set(-x, y, -z).multiplyScalar(400);
  scene.add(hemi, sun);

  // A paused sight gets one render, so wait for all loose textures including
  // the ones queued by the asynchronous tree and sky passes.
  const manager = new THREE.LoadingManager();
  const ready = new Promise(resolve => { manager.onLoad = resolve; });
  manager.itemStart('scenery');
  const texLoader = new THREE.TextureLoader(manager);
  const page = {
    scene, vmScene: scene, hemi, sun, extras, renderer, texLoader,
    cubeLoader: new THREE.CubeTextureLoader(manager),
    MAPS_BASE: base, bust: () => '', DEFAULT_DRAW: 700, levelClips: [],
    optEntire: { checked: false }, optGameFog: { checked: true },
    get levelEnvCube() { return sky.levelEnvCube; },
    drawDistance: () => sky.drawDistance(),
  };
  const sky = createLevelSky(page);
  const edge = createLevelEdge(page);
  const shading = createLevelShading(page);
  const statics = createLevelStatics(page);
  let root, detail;

  function dispose() {
    edge.dispose();
    sky.disposeSky();
    shading.disposeLightmaps();
    detail?.dispose();
    disposeModel(root);
    scene.clear();
  }

  // Test only the drawn scenery, never the tanks or the tracers. Hidden
  // collision meshes and alternative LODs must not mask the opponent.
  const ray = new THREE.Raycaster();
  function clearSight(from, to) {
    ray.ray.origin.copy(from);
    ray.ray.direction.subVectors(to, from).normalize();
    ray.far = from.distanceTo(to);
    const hits = [];
    root.traverseVisible(o => {
      if (!hits.length && o.isMesh && o.material.depthWrite && !o.material.alphaTest) o.raycast(ray, hits);
    });
    return !hits.length;
  }

  function update(camera, timeSeconds) {
    page.simTime = timeSeconds;
    if (camera !== page.camera) {
      page.camera = camera;
      sky.applyFar();
    }
    sky.advanceSky();
    sky.updateSky();
    edge.update();
    statics.applyVisibility();
    shading.updateTextureFade();
    shading.updateAlphaLod();
  }

  try {
    const response = await fetch(url, { signal });
    if (!response.ok) return null;
    const loader = new GLTFLoader(manager).register(sceneryOnly);
    const gltf = await loader.parseAsync(await response.arrayBuffer(), new URL('.', url).href);
    root = gltf.scene;
    signal?.throwIfAborted();
    // On browsers without WebGL, tanks.html installs the WebGPU side
    // renderer alone. The scenery needs its node materials too, otherwise
    // tree cards show every frame of the strip and the water cannot draw.
    if (globalThis.bfWebglDead) {
      const [materials, foliage, water] = await Promise.all([
        import('./remaster-materials.js'), import('./remaster-foliage.js'),
        import('./remaster-water.js'), renderer.whenReady,
      ]);
      signal?.throwIfAborted();
      materials.bindEngineSun(sun);
      Object.assign(globalThis.bfRemasterHooks, {
        materials: materials.remasterMaterials, foliage: foliage.remasterFoliage,
        water: water.remasterWaterMaterial,
      });
      // This view uses the painted sky without the remaster's cloud pass.
      if (extras.sky?.clouds) page.extras = { ...extras, sky: { ...extras.sky, clouds: null } };
    }
    scene.add(root);
    idleFirePose(root);
    shading.bindLightmaps(root, dir);
    shading.unlightTerrain(root);
    // Unlike the other maps the detail texture lives in a shader closure.
    page.texLoader = { load: url => (detail = texLoader.load(url)) };
    shading.bindTerrainDetail(root, dir);
    page.texLoader = texLoader;
    sky.setupSky(root, dir);
    if (!sky.skyRoot && extras.skybox) await sky.loadSky(row);
    sky.setupEnvCube(dir);
    sky.setupWater(root, dir);
    sky.applyLighting();
    sky.applyFog();
    shading.bindDynamicShading(root);
    shading.bindAlphaLod(root);
    shading.bindTextureFade(root);
    statics.indexScene(root);
    edge.setup(root);
    if (!edge.sources.length) throw new Error('Level has no terrain');
    const ground = buildHeightfield(edge.sources, { worldSize: extras.worldSize, dim: extras.heightmap?.dim });
    await Promise.all([
      shading.bindTerrainShade(root, dir, (x, z) => ground?.height(x, z)),
      bindTreeFoliage(root, {
        scene, mapsBase: base, texLoader, maxAnisotropy: renderer.capabilities.getMaxAnisotropy(),
      }),
    ]);
    manager.itemEnd('scenery');
    await ready;
    signal?.throwIfAborted();
    return { scene, update, clearSight, dispose };
  } catch (error) {
    dispose();
    if (!signal?.aborted) console.warn('[tank study] level unavailable', row.name, error);
    return null;
  }
}
