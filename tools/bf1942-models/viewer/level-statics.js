// The level's statics: the scene indexed once per level (the spawners
// group, the parked vehicles, the collision nodes hidden), the per-object
// LOD chains the exporter ships lifted onto `THREE.LOD` (Gap 11), the static
// subtrees frozen out of three's per-frame matrix walk, and the draw-distance
// cull. Out of level-load.js; `show()` indexes each level through it.

import * as THREE from 'three';
import {
  SpawnerPad, arcadeAirRespawnDelay, calcSpawnDelay, followPadPoint, needsClearance, padControlPoint, padFromSpawn, padSides,
  preGameSetTeam, spawnClear,
} from './deployables.js';
import { craftSpawnerOf, heldSlotsOf, hullHeldActive, spawnHoldOf } from './spawned-craft.js';
import { bakedPadNode, padTemplateOf } from './pad-nodes.js';

export { bakedPadNode, padFirstTemplate, padTemplateOf, settleGroupsOf } from './pad-nodes.js';
import { clone as skeletonClone } from './vendor/utils/SkeletonUtils.js';
import {
  DEFAULT_CULL_FACTOR, GLOBAL_LOD_RADIUS, cullTerms, fovModifier, lodPercent, originRadius, selectLod,
} from './mesh-cull.js';
import { buildBatches } from './level-batching.js';
import { releaseUndrawn } from './release-geometry.js';

export function isCollision(obj) {
  return Boolean(obj.userData?.collision) || /collision/i.test(obj.name || '');
}

/**
 * Build a `THREE.LOD` out of an exporter chain: the geometry's own LOD rungs
 * (each carrying `extras.lod = { geometry, level, distance }`) are detached
 * from the part node and re-parented under a LOD inserted in the part's
 * place, with the part's own LOD0 mesh as level 0 at distance 0. Distances
 * are the engine's table: the geometry's authored `setLodDistance` metres
 * over the template constructor's 150 m steps (`DEFAULT_LOD_DISTANCES` in
 * bf42/assemble.py). The exporter ships only the rungs the client keeps
 * (`retail_lod_chain`), so a chain here is already the game's.
 *
 * Runs on the whole subtree, because a placed vehicle nests several meshed
 * parts (hull, turret, tracks, wheels) and each carries its own chain. All
 * of this happens after the material passes and before `freezeStatics`, so
 * the LOD sees the final materials and the freeze sees the final tree.
 */
function buildLodLevels(lodNode, partNode, seen) {
  // The rungs move under the LOD; the part does NOT. Its local transform is
  // load-bearing — vehicle rigs pose turret, wheels and propeller through it
  // (`applyRig` writes `part.node.quaternion` off a captured base) — and its
  // parent link is what the vehicle code reparents, so the LOD is a sibling,
  // not a wrapper. A part with no rung children gets no LOD at all.
  const levels = [];
  for (const child of [...partNode.children]) {
    const info = child.userData?.lod;
    if (!info || seen.has(info)) continue;
    seen.add(info);
    levels.push({ object: child, distance: Number(info.distance) || 0 });
    partNode.remove(child);
  }
  if (!levels.length) return false;
  levels.sort((a, b) => a.distance - b.distance);
  for (const level of levels) lodNode.addLevel(level.object, level.distance);
  return true;
}

/**
 * Swap every exporter chain in the scene for a `THREE.LOD`: a part node that
 * carries LOD rungs (its own `extras.lod` plus `_lod<N>` children) gets a LOD
 * spliced in where the node stands — same parent, same local transform — with
 * the part as level 0 and the rungs as the farther levels. Vehicles nest
 * several meshed parts (hull, turret, tracks, wheels) and each carries its
 * own chain, hence the whole-subtree walk. After the material passes (the
 * LOD's rungs must carry the bound materials) and before `freezeStatics`
 * (the freeze must see the final tree); `seen` keeps one rung — the same
 * shared node can only ever hang under one parent, and the guard turns a
 * duplicate visit into a no-op rather than a second LOD fighting for it.
 */
/**
 * Whether a part's mesh has a second UV set, LOD 0 or any rung: the mark of
 * a mesh whose `.sm` lightmap byte is set. The byte is not in a bake from
 * before 2026-10-15, and the set is: of 39,538 `.sm` files in the fifteen
 * installed mods' archives (vanilla, both packs, FH, FHSW, FHSWEurope, DC,
 * DC Final, EoD, bf1918, GC, Pirates, Interstate, FinnWars, bg42), every one
 * with a second UV set on any LOD has the byte set (the reverse does not
 * hold: 1,404 set it with one set, which only a re-bake catches). It reaches
 * the mods' vegetation: FHSW's and EoD's `F_Tree*`, `F_Palmtree*` are
 * lightmapped meshes, and retail draws them at LOD 0 at every distance. LOD 0's primitives
 * are the part itself or, for a multi-material part, its direct Mesh
 * children with no userData of their own (a child part carries some).
 */
function lod0Meshes(part) {
  return part.isMesh ? [part] : part.children.filter(
    c => c.isMesh && Object.keys(c.userData || {}).length === 0);
}

function carriesLightmapUvs(part) {
  const meshes = lod0Meshes(part);
  for (const rung of part.children) {
    if (rung.userData?.lod) rung.traverse(o => { if (o.isMesh) meshes.push(o); });
  }
  return meshes.some(m => Boolean(m.geometry?.getAttribute?.('uv1')));
}

const _cullBox = new THREE.Box3();
const _cullPart = new THREE.Box3();

/**
 * What `StandardMesh_selectLod` reads of a placed mesh part (`mesh-cull.js`):
 * `{ r, m, cullFactor, dists }`, with `dists` holding the part's own LOD 0
 * alone (a lifted chain appends its rungs'). `r` is measured off LOD 0's
 * geometry, which carries the geometry's scale already (SM-13); the template
 * words come from the level's `meshCull` (`scene_layers.py`). Null for a
 * level whose scene.json predates the key, a part that is no StandardMesh
 * (the key lists every other kind) and a part with nothing to measure.
 */
export function meshCullSpec(part, meshCull) {
  const name = part?.userData?.geometry;
  if (!meshCull || !name) return null;
  const entry = meshCull[String(name).toLowerCase()] ?? null;
  if (entry?.kind) return null;
  const meshes = lod0Meshes(part);
  if (!meshes.length || meshes.some(m => m.isSkinnedMesh)) return null;
  _cullBox.makeEmpty();
  for (const mesh of meshes) {
    const geometry = mesh.geometry;
    if (!geometry?.attributes?.position) continue;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    _cullPart.copy(geometry.boundingBox);
    if (mesh !== part) _cullPart.applyMatrix4(mesh.matrix);
    _cullBox.union(_cullPart);
  }
  if (_cullBox.isEmpty()) return null;
  const r = originRadius(_cullBox) * part.matrixWorld.getMaxScaleOnAxis();
  if (!(r > 0)) return null;
  return {
    r,
    m: entry?.scale ?? 1,
    cullFactor: entry?.cullFactor ?? DEFAULT_CULL_FACTOR,
    dists: [entry?.lod0 ?? 0],
  };
}

// The FOV modifier of the camera the LODs were last updated with: one tangent
// per lens change, not one per LOD per frame.
let fovCache = { fov: NaN, zoom: NaN, value: 1 };
function cameraFovModifier(camera) {
  if (camera.fov !== fovCache.fov || camera.zoom !== fovCache.zoom) {
    fovCache = { fov: camera.fov, zoom: camera.zoom, value: fovModifier(camera.fov, camera.zoom) };
  }
  return fovCache.value;
}

export function liftLods(root, spawnersRoot, meshCull = null) {
  // Candidates are collected before any mutation: `traverse` walks a live
  // snapshot of `children`, and `parent.add(lod)` (or an `addLevel` that
  // re-parents a rung) inside the walk would revisit nodes and nest LODs
  // inside LODs. Two passes: find the part nodes, then splice.
  const parts = [];
  // The owner of a chain is the part node the rungs hang beneath: the
  // exporter keeps LOD 0 on the placement's own mesh node (no lod extras —
  // everything that names a mesh today still reads it) and emits only the
  // farther levels as children tagged `extras.lod.level >= 1`. A rung is
  // never a chain owner of its own, and a node without rung children is
  // untouched.
  root.traverse(obj => {
    if (obj.children?.some(c => c.userData?.lod && c.userData.lod.level > 0)) {
      parts.push(obj);
    }
  });
  const seen = new Set();
  const inserted = [];
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  for (const obj of parts) {
    // A parked vehicle's root is a chain owner too (the hull template's own
    // rungs), but `Vehicle` reparents that node onto the level root the
    // moment anyone drives it — a LOD holding its rungs would stay behind at
    // the pad as a ghost shell, and a driven hull would leave its far rungs
    // standing where it spawned. Keep vehicle-root chains unlifted and hide
    // their rungs: parked hulls draw at full detail, exactly as they did
    // before the rungs shipped. The parts INSIDE the vehicle (turret, wheels,
    // propeller) lift normally — their LODs travel with the subtree.
    //
    // The game wraps every spawner vehicle one level deeper than the raw
    // spawner root: spawners -> M3A1 -> lodM3A1 -> M3A1Complex. A parent
    // check against the spawners root therefore misses the chain (measured:
    // M3A1Complex_LOD was spliced anyway), and a lifted root is worse than
    // an unlifted one — the wheels, doors and MG mount are CHILDREN of the
    // root part, so the moment its rung shows, the rig's parts vanish with
    // it (wheels gone at 10-20 m, where their own rungs are not yet due).
    // Walk the ancestors instead: anything under a spawner skips the lift.
    //
    // Building interiors (`*Interior`) skip the lift as well. The engine
    // never applied a geometry's own setLodDistance table to an interior — it
    // ran one interior switch at 70 m — and the interior shell is only ever
    // meant to be seen from inside: its decimated rungs tear straight through
    // the exterior walls when the chain swaps at 15 m (measured: the french
    // farm at 16 m showed rung0, not the shell). Hide the rungs and keep the
    // part; backface culling keeps it invisible from outside, the texture-fade
    // darkness planes handle the doorway sealing, and the draw-distance cull
    // covers the range.
    //
    // A lightmapped mesh keeps no rungs at all: the client's `readLods` stops
    // after LOD 0 once the `.sm`'s lightmap byte is set (ledger LOD-6), and a
    // bake from before 2026-10-15 still ships them. Its node carries the
    // level's lightmap (`lightmap`), which only a lightmapped mesh is given.
    // FHT Golf Hotel's two hotel wings swapped at 50 m to rungs laid out for a
    // texture their `.rs` never names, and drew as streaks. A lightmapped mesh
    // whose placement the level baked no lightmap for (FHSW Ramelle's 43
    // `sidewalkI_m1`) has no `lightmap`, but it still carries a second UV set,
    // and no installed `.sm` carries one with the byte clear
    // (`carriesLightmapUvs`).
    let underSpawner = false;
    for (let a = obj.parent; a; a = a.parent) {
      if (/spawner/i.test(a.name || '')) { underSpawner = true; break; }
    }
    if (underSpawner || /Interior(_\d+)?$/i.test(obj.name || '') || obj.userData?.lightmap
        || carriesLightmapUvs(obj)) {
      for (const child of [...obj.children]) {
        if (child.userData?.lod) child.visible = false;
      }
      continue;
    }
    // Capture the parent first: nothing below re-parents the part, but the
    // rung `remove`s run against it and the guard keeps the slot explicit.
    const parent = obj.parent;
    if (!parent) continue;          // a collected part that lost its parent
    const lod = new THREE.LOD();
    // The LOD takes the part's local transform and sits beside it — both
    // children of the same parent — so the LOD's world position IS the part's
    // and the distance test measures the part from where the part is. The
    // part itself is never touched.
    lod.position.copy(obj.position);
    lod.quaternion.copy(obj.quaternion);
    lod.scale.copy(obj.scale);
    const spec = meshCullSpec(obj, meshCull);
    if (!buildLodLevels(lod, obj, seen)) continue;
    lod.name = `${obj.name || 'part'}_LOD`;
    lod.part = obj;
    parent.add(lod);
    if (spec) spec.dists.push(...lod.levels.map(level => level.distance));
    // The stock `LOD.update` only toggles the levels it owns, so extend it:
    // the part is the implicit level 0 and yields to the first rung past its
    // threshold; the rungs yield back inside it. Hysteresis stays at its
    // default 0 — nothing here sets one.
    const part = obj;
    lod.update = function (camera) {
      v1.setFromMatrixPosition(camera.matrixWorld);
      v2.setFromMatrixPosition(this.matrixWorld);
      if (spec) {
        // The client's own choice (`mesh-cull.js`): the part is dists[0], the
        // rungs the rest, and -1 is none at all, a small mesh past its cull.
        const level = selectLod(spec, v1.distanceToSquared(v2), cameraFovModifier(camera), lodPercent());
        this._currentLevel = Math.max(level, 0);
        part.visible = level === 0;
        for (let i = 0; i < this.levels.length; i++) {
          this.levels[i].object.visible = i === level - 1;
        }
        return;
      }
      const distance = v1.distanceTo(v2) / camera.zoom;
      let showing = -1;
      for (let i = 0; i < this.levels.length; i++) {
        if (distance >= this.levels[i].distance) showing = i;
        else break;
      }
      this._currentLevel = showing + 1;
      part.visible = showing === -1;
      for (let i = 0; i < this.levels.length; i++) {
        this.levels[i].object.visible = i === showing;
      }
    };
    inserted.push(lod);
  }
  return inserted;
}

export function kindOf(obj) {
  return obj.userData?.kind || '';
}

function findSpawnersRoot(root) {
  let found = null;
  root?.traverse?.(obj => {
    if (!found && obj !== root && (kindOf(obj) === 'spawners' || obj.name === 'spawners')) found = obj;
  });
  return found;
}

const _padAt = new THREE.Vector3();

/**
 * The other side's vehicle for every pad that hands out a different template
 * per side, added to the level's spawners group beside the one the level
 * baked, at the same pose. The bake places one vehicle per pad, the one of
 * the placement's own team; a pad at a flag that changes hands spawns the
 * holder's (ledger SPAWN-2, SPAWN-12), so the holder's template is loaded
 * from the models tree here, before anything indexes the scene, and the pad
 * records (`indexScene`) choose which node stands on the pad. The node is
 * the model glb's root, which is the scene's pad node less its LOD rungs (a
 * parked hull draws at full detail anyway, `liftLods`) and its `spawner`
 * stamp, copied from the baked one.
 *
 * `load(template)` resolves to a parsed glTF, or null; a template that does
 * not load leaves its pad with the baked vehicle, as before (warned once).
 * Returns the nodes added.
 */
export async function loadPadVariants(root, extras, { load = null } = {}) {
  const spawns = extras?.objectSpawns;
  const spawners = findSpawnersRoot(root);
  if (!load || !spawners || !Array.isArray(spawns)) return [];
  const points = Array.isArray(extras.controlPoints) ? extras.controlPoints : [];
  const anyOsId = spawns.some(s => Number.isFinite(s?.osId));
  root.updateMatrixWorld(true);
  const wanted = [];
  spawns.forEach((spawn, index) => {
    if (!spawn?.templates) return;
    const sides = padSides(spawn, points, anyOsId);
    if (!sides?.length) return;
    const baked = bakedPadNode(spawners, spawn);
    if (!baked) return;
    const have = new Set([padTemplateOf(baked).toLowerCase()]);
    for (const team of sides) {
      const name = spawn.templates[String(team)];
      if (!name || have.has(name.toLowerCase())) continue;
      have.add(name.toLowerCase());
      wanted.push({ index, baked, template: name });
    }
  });
  const loads = new Map();
  for (const { template } of wanted) {
    const key = template.toLowerCase();
    if (!loads.has(key)) {
      loads.set(key, Promise.resolve().then(() => load(template)).catch(error => {
        console.warn(`[pads] ${template}: ${error?.message ?? error}`);
        return null;
      }));
    }
  }
  const added = [];
  // The model's root, once per template: the first pad takes it out of its
  // glTF scene, the others take clones of it.
  const sources = new Map();
  const used = new Set();
  for (const { index, baked, template } of wanted) {
    const key = template.toLowerCase();
    if (!sources.has(key)) {
      const scene = (await loads.get(key))?.scene ?? null;
      sources.set(key, scene?.children?.find(c => c.userData?.armor || c.userData?.templateKind)
        ?? scene?.children?.[0] ?? null);
    }
    const source = sources.get(key);
    if (!source) {
      console.warn(`[pads] no model for ${template}: its pads keep ${padTemplateOf(baked)}`);
      continue;
    }
    // A track is a skinned mesh: a plain clone would stay bound to the
    // first pad's bones.
    const node = used.has(source) ? skeletonClone(source) : source;
    used.add(source);
    node.position.copy(baked.position);
    node.quaternion.copy(baked.quaternion);
    node.scale.copy(baked.scale);
    if (baked.userData?.spawner) node.userData.spawner = structuredClone(baked.userData.spawner);
    node.userData.control ??= template;
    node.userData.padVariant = true;
    node.userData.objectSpawn = index;
    baked.parent.add(node);
    node.updateMatrixWorld(true);
    added.push(node);
  }
  if (added.length) console.log(`[pads] ${added.length} other-side vehicles added`);
  return added;
}

/** What `node`'s guns' rounds can stand up: template -> `{ n, entry }`, `n`
 *  the most of it they can have out at once (each spawner's
 *  `maxNrOfObjectSpawned`, summed) and `entry` the spawner record's
 *  `objects[template]` (its kind, and for an object that draws nothing its
 *  `logic`). The rounds' spawners are the exporter's `projectile.spawners`
 *  (`bf42/assemble.py` `round_spawner_record`); an object that draws nothing
 *  also carries the spawners of its own (`logic.spawners`). A Kit is not
 *  here: a laid kit is `kit-drops-page.js`'s (`round-spawners.js`). */
export function roundSpawnEntries(node) {
  const out = new Map();
  const add = spawners => {
    if (!Array.isArray(spawners)) return;
    for (const spawner of spawners) {
      const slots = Math.max(1, spawner?.maxNrOfObjectSpawned ?? 1);
      for (const name of new Set(Object.values(spawner?.templates ?? {}))) {
        if (!name) continue;
        const entry = spawner?.objects?.[name] ?? null;
        if (entry?.kind?.toLowerCase?.() === 'kit') continue;
        const have = out.get(name);
        if (have) have.n += slots;
        else out.set(name, { n: slots, entry });
      }
    }
  };
  node?.traverse?.(obj => {
    const projectile = obj.userData?.fireArms?.projectile;
    add(projectile?.spawners);
    // A round that is itself a vehicle (FA-29, `rocket-ride.js`): the
    // Wasserfall launcher throws a `WasserfallRocket` its gunner rides. One
    // is out at a time, for the launcher reloads only when it comes back.
    if (projectile?.vehicle === true && projectile.template && !out.has(projectile.template)) {
      out.set(projectile.template, { n: 1, entry: null });
    }
  });
  add(node?.userData?.logicObject?.spawners);
  return out;
}

/** `roundSpawnEntries` as template -> count. */
export function roundSpawnTemplates(node) {
  return new Map([...roundSpawnEntries(node)].map(([name, { n }]) => [name, n]));
}

/**
 * The node a round stands for an object that draws nothing
 * (`round_spawner_record`'s `drawn: false` entry with its `logic`): FH's
 * towed guns' `*_dummyRepairObjRepairObj`, FHSW's torpedo `*DummyPCO`s and
 * mine-icon `*IconPCO*Mother`s, the vehicles' `TimeLimitedSpawn*` posts. No
 * tree has a glb for one (`createInvisible` withholds its draw, PHY-24, and
 * its children carry no geometry), so it is an empty group carrying what
 * the object is: a PlayerControlObject with its Armor (`extras.armor`, which
 * the wreck side registers as any hull's), its SupplyDepots and its own
 * spawners (`logicObject`, which `round-spawners.js` runs while it stands).
 * It has no collision mesh, no seat and no body.
 */
export function logicObjectNode(template, entry) {
  const node = new THREE.Group();
  node.name = template;
  node.userData.templateKind = 'PlayerControlObject';
  node.userData.control = template;
  node.userData.logicObject = entry?.logic ?? {};
  if (entry?.logic?.armor) node.userData.armor = entry.logic.armor;
  return node;
}

/** The spawners group -> template (lower case) -> its mould: an unstood
 *  node of the pool that `growRoundNode` clones (`level-statics.js`). */
const roundMoulds = new WeakMap();

/**
 * The objects a round's ObjectSpawner can stand up, loaded before anything
 * indexes the scene and parked out of the world under the spawners group,
 * the way `loadPadVariants` adds a pad's other side. FH's mobile guns are the
 * case: `Flak18/36mobile`'s deploy round stands `Flak18/36mobilestatic`, whose
 * own deploy round stands a `Flak18/36mobile`. The engine creates each object
 * fresh (`ObjectSpawner::spawnObject` 0x083140a0), as many as the rounds
 * stand. The page parks, per template, nodes enough for every gun in the
 * level that can throw it to have its slots out at once, and its own guns'
 * templates are followed the same way, each template sized once; past that
 * the pool grows while the round is played (`createLevelStatics`
 * `growRoundNode`, a clone of the template's mould: one more node parked
 * with the rest, its first node, which no round stands). A node is a full
 * vehicle: indexed, damageable, enterable; `createLevelStatics` files it as
 * a pad no pad law ticks, absent until `round-spawners.js` stands it. An
 * object that draws nothing is its logic node (`logicObjectNode`), built
 * from the spawner's record with no glb asked for.
 *
 * `load(template)` resolves to a parsed glTF, or null; `inMode(node)` says
 * whether a baked vehicle is in the active mode. Returns the nodes added.
 */
export async function loadRoundSpawnPool(root, { load = null, inMode = null, extra = [] } = {}) {
  const spawners = findSpawnersRoot(root);
  if (!load || !spawners) return [];
  root.updateMatrixWorld(true);
  const counts = new Map();     // lower-case template -> { name, n, at, entry }
  const order = [];
  const add = (name, n, at, entry) => {
    const key = name.toLowerCase();
    const have = counts.get(key);
    if (have) { have.n += n; have.entry ??= entry; return; }
    counts.set(key, { name, n, at, entry });
    order.push(key);
  };
  for (const child of spawners.children) {
    if (child.userData?.roundSpawned || (inMode && !inMode(child))) continue;
    for (const [name, { n, entry }] of roundSpawnEntries(child)) add(name, n, child, entry);
  }
  // A server's hulls the level never places (`extra`, `{ name, n }`: a
  // custom layout's Stukas on market_garden's Axis side), parked the same
  // way so the page has a full vehicle to sit in when the server seats the
  // player in one (net-room.js `relayNodeFor`).
  const parkAt = spawners.children.find(c => !c.userData?.roundSpawned) ?? null;
  if (parkAt) {
    const placed = new Set(spawners.children.map(c => padTemplateOf(c).toLowerCase()));
    for (const { name, n } of extra) {
      if (!name || placed.has(name.toLowerCase())) continue;
      add(name, Math.max(1, n | 0), parkAt, null);
    }
  }
  if (!order.length) return [];
  const sources = new Map();
  // Breadth first: a template the level's own guns throw is sized by them; one
  // only a spawned object's guns throw, by how many of that object there are.
  for (let i = 0; i < order.length; i++) {
    const item = counts.get(order[i]);
    let source = null;
    if (item.entry?.drawn === false) {
      source = item.entry.logic ? logicObjectNode(item.name, item.entry) : null;
    } else {
      try {
        const gltf = await load(item.name);
        const scene = gltf?.scene ?? null;
        source = scene?.children?.find(c => c.userData?.armor || c.userData?.templateKind)
          ?? scene?.children?.[0] ?? null;
      } catch (error) {
        console.warn(`[round spawns] ${item.name}: ${error?.message ?? error}`);
      }
    }
    if (!source) {
      console.warn(`[round spawns] no model for ${item.name}: a round that places it stands nothing`);
      continue;
    }
    sources.set(order[i], source);
    for (const [name, { n, entry }] of roundSpawnEntries(source)) {
      if (!counts.has(name.toLowerCase())) add(name, item.n * n, item.at, entry);
    }
  }
  const added = [];
  const moulds = new Map();
  roundMoulds.set(spawners, moulds);
  for (const key of order) {
    const source = sources.get(key);
    if (!source) continue;
    const { name, n, at } = counts.get(key);
    for (let k = 0; k <= n; k++) {
      const node = k === 0 ? source : skeletonClone(source);
      // Parked where a gun that throws it stands: inside the level's grid,
      // and out of the world until a round stands it up somewhere else.
      node.position.copy(at.position);
      node.quaternion.copy(at.quaternion);
      node.userData.control ??= name;
      node.userData.roundSpawned = name;
      // The first is the mould the pool grows from: it goes through every
      // load-time pass the others do (the lift of its parts' LODs, the
      // paint, the index) and is never stood.
      if (k === 0) {
        node.userData.roundMould = true;
        moulds.set(key, node);
      } else {
        delete node.userData.roundMould;
      }
      node.visible = false;
      spawners.add(node);
      node.updateMatrixWorld(true);
      added.push(node);
    }
  }
  if (added.length) console.log(`[round spawns] ${added.length} nodes for ${sources.size} template(s)`);
  return added;
}

/** The mould `loadRoundSpawnPool` parked for `template` under `spawners`, or
 *  null. */
export function roundMouldOf(spawners, template) {
  return roundMoulds.get(spawners)?.get(String(template ?? '').toLowerCase()) ?? null;
}

/**
 * Built once by `createLevel` (level-load.js). `page` hands in what it reads,
 * as getters (a value the level reassigns is read live):
 * `camera`, `drawDistance`, `extras`, `levelClips`, `optEntire`,
 * `optVehicles`, `templateNameOf`, `world`.
 */
export function createLevelStatics(page) {
  const statics = {};
  const cull = [];
  statics.spawnersRoot = null;
  // The level's vehicles as `indexScene` found them under `spawners`. The live
  // group is not that list: `Vehicle`'s constructor reparents a hull onto the
  // level root the moment anyone drives it, and only its respawn puts it back
  // (`parkVehicle`), so a map that walked `spawnersRoot.children` lost every
  // jeep a bot had taken and left standing. Respawn reuses the same node, so
  // the list holds for the level's lifetime.
  statics.mapVehicles = [];

  const cullBonePos = new THREE.Vector3();
  function tagCull(obj) {
    // A skinned flag cloth sits at the scene root carrying no transform of its
    // own — glTF requires that of any skinned mesh — so its bind-pose geometry
    // boxes around the world origin and a distance test would hide it
    // everywhere except there. Its real position is wherever its joints are.
    if (obj.isSkinnedMesh && obj.skeleton && obj.skeleton.bones.length) {
      const box = new THREE.Box3();
      for (const bone of obj.skeleton.bones) {
        box.expandByPoint(bone.getWorldPosition(cullBonePos));
      }
      const sphere = new THREE.Sphere();
      box.getBoundingSphere(sphere);
      obj.userData.cullCenter = sphere.center.clone();
      // The joints are a lattice inside the cloth, not its extent; pad for it.
      obj.userData.cullRadius = sphere.radius + 2;
      return;
    }
    const box = new THREE.Box3().setFromObject(obj);
    const sphere = new THREE.Sphere();
    box.getBoundingSphere(sphere);
    obj.userData.cullCenter = sphere.center.clone();
    obj.userData.cullRadius = sphere.radius;
  }

  function indexScene(root) {
    cull.length = 0;
    statics.batching?.dispose();
    statics.batching = null;
    statics.spawnersRoot = null;
    statics.mapVehicles = [];
    root.traverse(obj => {
      if (isCollision(obj)) obj.visible = false;
    });
    root.updateMatrixWorld(true);
    root.traverse(obj => {
      if (obj === root) return;
      if (kindOf(obj) === 'spawners' || obj.name === 'spawners') {
        statics.spawnersRoot = obj;
      }
    });
    if (statics.spawnersRoot) statics.mapVehicles = [...statics.spawnersRoot.children];
    // The LODs go up before the cull spheres are tagged: each splice leaves a
    // part AND a LOD wrapper at the top level (both children of the same
    // parent), and both need their own distance test — the part draws below
    // the first rung threshold, the wrapper's rungs beyond it. `Box3
    // .setFromObject` walks invisible children too, so the vehicle roots'
    // hidden rungs do not distort their spheres. The swap itself must happen
    // inside the frozen subtree the same pass builds.
    const lods = liftLods(root, statics.spawnersRoot, page.extras?.meshCull ?? null);
    statics.lodCount = lods.length;
    statics.liftedParts = new Set(lods.map(lod => lod.part));
    for (const child of root.children) {
      if (child === statics.spawnersRoot) {
        for (const vehicle of child.children) tagCull(vehicle);
        continue;
      }
      if (kindOf(child) === 'water') continue;
      tagCull(child);
      cull.push(child);
    }
    tagVehicleControlPoints();
    buildVehiclePads();
    flattenCull();
    freezeStatics(root);
    buildSmallMeshCull(root, statics.liftedParts);
  }

  /** Associate parked hulls with the authored capture zone nearest their pad. */
  function tagVehicleControlPoints() {
    if (!statics.spawnersRoot || !Array.isArray(page.extras?.controlPoints)) return;
    const points = page.extras.controlPoints;
    const spawns = Array.isArray(page.extras.objectSpawns) ? page.extras.objectSpawns : [];
    const scratch = new THREE.Vector3();
    for (const vehicle of statics.spawnersRoot.children) {
      // What a round stands up is filed under no point (`loadRoundSpawnPool`).
      if (vehicle.userData?.roundSpawned) continue;
      // The other side's vehicle on a pad is filed under its pad's own entry.
      if (vehicle.userData?.padVariant) {
        vehicle.userData.controlPointName = spawns[vehicle.userData.objectSpawn]?.controlPointName ?? null;
        continue;
      }
      vehicle.getWorldPosition(scratch);
      const want = page.templateNameOf(vehicle).toLowerCase();
      let best = null;
      let bestDistance = Infinity;
      for (const spawn of spawns) {
        const name = String(spawn.vehicle || '').toLowerCase();
        if (name !== want && !want.startsWith(name + '_')) continue;
        const p = spawn.position || [];
        if (p.length !== 3) continue;
        const distance = Math.hypot(scratch.x - p[0], scratch.y - p[1], scratch.z - p[2]);
        if (distance < bestDistance) { best = spawn; bestDistance = distance; }
      }
      if (best?.controlPointName) {
        vehicle.userData.controlPointName = best.controlPointName;
        continue;
      }
      // Older scene.json files predate the association fields. Reconstruct the
      // same nearest-pad relationship so old extracts gain the gate too.
      let point = null;
      let pointDistance = Infinity;
      for (const candidate of points) {
        const p = candidate.position || [];
        if (p.length !== 3) continue;
        const distance = Math.hypot(scratch.x - p[0], scratch.z - p[2]);
        const radius = Number(candidate.radius) || 0;
        if (distance <= Math.max(60, radius * 4) && distance < pointDistance) {
          point = candidate;
          pointDistance = distance;
        }
      }
      if (point) vehicle.userData.controlPointName = point.name || null;
    }
  }

  // --- the vehicle pads ------------------------------------------------------
  //
  // Each `objectSpawns` entry with a node in the spawners group is one
  // `SpawnerPad` (deployables.js), the engine's ObjectSpawner law: the side
  // that holds the pad's flag picks the template (SPAWN-2, SPAWN-12), a flag
  // that opens neutral leaves its pads on their own side (SPAWN-19) and one
  // that goes neutral switches them off, the delay counts from a hull's destruction
  // and is drawn by `calcSpawnDelay` (SPAWN-10, SPAWN-11, SPAWN-18), and a hull
  // already spawned is never touched by the flag (SPAWN-19). `nodes` holds one node per
  // template the pad can hand out: the level's baked one and the other side's
  // (`loadPadVariants`), all at the pad's pose. `live` is the nodes standing
  // in the world: the one the pad spawned last and any wreck of an earlier one
  // not yet cleared. The ticking is `vehicle-wrecks.js`', which knows what is
  // alive, destroyed and wrecked; `stepVehiclePads` takes its answers.

  statics.pads = [];
  let padRecords = new WeakMap();
  let padsWorld = null;

  /** The pad a spawners child stands on, or null. */
  function padOf(node) {
    return padRecords.get(node) ?? null;
  }

  /** The side holding a control point now: its flag's live team, else the
   *  level's (a point that is no flag never changes hands); null for no point. */
  function pointTeam(record) {
    if (!record.point) return null;
    if (padsWorld !== page.world) {
      padsWorld = page.world;
      for (const r of statics.pads) r.flag = undefined;
    }
    if (record.flag === undefined) {
      record.flag = page.world?.flags?.find(f => f.controlPointName === record.point) ?? null;
    }
    if (record.flag) return record.flag.team ?? 0;
    const point = page.extras?.controlPoints?.find(p => p?.name === record.point);
    return point ? (point.team ?? 0) : null;
  }

  /** `ControlPoint::init` / `gotControl` / `lostControl` on the pads filed
   *  under the point (SPAWN-12). A decree that jumps sides goes through
   *  neutral, as the engine always does. A point that opens neutral leaves
   *  its pads alone (`init` runs `control(0)` only for a side, SPAWN-19): a
   *  pad with its own `Object.setTeam` side spawns that side's template from
   *  the first frame, and one with none has team 0 and spawns nothing, so it
   *  is switched off here rather than given the baked vehicle (SPAWN-2). */
  function followPoint(record) {
    followPadPoint(record, pointTeam(record));
  }

  /** The node a pad's spawn of `template` stands up. A template whose model
   *  did not load keeps the level's baked vehicle, as before. */
  function padNode(record, template) {
    const node = record.nodes.get(String(template).toLowerCase());
    if (node) return node;
    if (!record.warned) {
      record.warned = true;
      console.warn(`[pads] ${record.spawn.spawner}: no ${template} loaded, keeping ${padTemplateOf(record.baked)}`);
    }
    return record.baked;
  }

  function buildVehiclePads() {
    statics.pads = [];
    padRecords = new WeakMap();
    remoteGone = new WeakSet();
    padsWorld = null;
    const spawns = page.extras?.objectSpawns;
    const spawners = statics.spawnersRoot;
    statics.roundRecords = [];
    if (!spawners) return;
    buildHeldPads(spawners);
    buildRoundPool(spawners);
    if (!Array.isArray(spawns)) return;
    const points = Array.isArray(page.extras.controlPoints) ? page.extras.controlPoints : [];
    const anyOsId = spawns.some(s => Number.isFinite(s?.osId));
    const variants = new Map();
    for (const child of spawners.children) {
      const index = child.userData?.objectSpawn;
      if (!child.userData?.padVariant || !Number.isInteger(index)) continue;
      if (!variants.has(index)) variants.set(index, []);
      variants.get(index).push(child);
    }
    const claimed = new Set();
    spawns.forEach((spawn, index) => {
      const baked = bakedPadNode(spawners, spawn, 3, claimed);
      if (!baked) return;
      claimed.add(baked);
      const nodes = new Map([[padTemplateOf(baked).toLowerCase(), baked]]);
      for (const node of variants.get(index) ?? []) nodes.set(padTemplateOf(node).toLowerCase(), node);
      const pad = padFromSpawn(spawn);
      if (baked.userData?.physics?.vehicleCategory === 'VCAir') {
        pad.min = arcadeAirRespawnDelay(pad.min);
        pad.max = arcadeAirRespawnDelay(pad.max);
      }
      baked.getWorldPosition(_padAt);
      const record = {
        spawn, index, pad, baked, nodes, live: new Set(),
        point: padControlPoint(spawn, points, anyOsId), held: null, flag: undefined,
        at: [_padAt.x, _padAt.y, _padAt.z],
        // The first delay is drawn on the round's first tick, with its
        // players in (`stepVehiclePads`): the bake stands for that frame's
        // spawn, done here so the scene is right before anything is built.
        firstDraw: true,
      };
      pad.reset();
      followPoint(record);
      // The level loads in the pre-game, where a `setTeam` cancels the pad's
      // `spawnDelayAtStart` (SPAWN-21); after a restart the delay holds
      // (`restartVehiclePads`).
      preGameSetTeam(record);
      pad.tick(0, {
        alive: node => record.live.has(node),
        critical: () => false,
        distance: () => 0,
        spawn: template => {
          const node = padNode(record, template);
          record.live.add(node);
          return node;
        },
      });
      for (const node of nodes.values()) padRecords.set(node, record);
      markAbsent(record);
      // What `ObjectSpawner::reset` puts back at a restart (`+0x138`, the
      // team the pre-game gave it; on or off as the round opened).
      record.restart = { team: pad.team, active: pad.active, held: record.held };
      statics.pads.push(record);
    });
  }

  const _heldMatrix = new THREE.Matrix4();

  /**
   * The spawner a static carries (`spawned-craft.js` `detachSpawnedCraft`,
   * FH's flying spawn, FHR-10) is an ObjectSpawner like any pad, so it gets
   * the pad's record and the pad's law (`SpawnerPad`,
   * `ObjectSpawner::handleFrameUpdate` 0x083138c0), with what a carried,
   * holding spawner adds (SPAWN-24):
   *
   * - `MaxNrOfObjectSpawned` slots, one node each (`instances`: the baked
   *   craft and its copies). A slot is taken until its object's Armor is
   *   destroyed or the object is gone.
   * - The delay is drawn when an object spawns and runs only while the last
   *   one spawned is farther than `radius` from the spawner, destroyed or
   *   gone. A craft still on the hold is at the spawner, so the next one's
   *   delay starts the frame the first is flown off and has gone 5 m.
   * - The spawner is where its static's turning part has carried it: `at` is
   *   the hold's point now (`spawnerAt`), not a baked position.
   *
   * It is filed under no control point and spawns its own `team`'s template
   * all round. `timeToLive`, `distance` and `damageWhenLost` are the abandon
   * clock's (`vehicle-wrecks.js` `stepAbandoned`, SPAWN-13). A scene baked
   * before the exporter wrote the delay (`heldSpawner.minSpawnDelay`) draws
   * from the engine's default window, 30 to 60 s (SPAWN-9).
   */
  function buildHeldPads(spawners) {
    for (const baked of spawners.children) {
      const slots = heldSlotsOf(baked);
      const held = baked.userData?.heldSpawner;
      if (!slots || slots[0] !== baked || !held) continue;
      const template = padTemplateOf(baked);
      const team = held.team === 1 || held.team === 2 ? held.team : 0;
      const spawn = {
        spawner: held.spawner, vehicle: template, team,
        timeToLive: held.timeToLive, distance: held.distance, damageWhenLost: held.damageWhenLost,
        minSpawnDelay: held.minSpawnDelay, maxSpawnDelay: held.maxSpawnDelay,
      };
      const pad = new SpawnerPad({
        templates: { [String(team)]: template }, team,
        minSpawnDelay: held.minSpawnDelay, maxSpawnDelay: held.maxSpawnDelay,
        maxNr: slots.length, radius: held.radius,
      });
      if (baked.userData?.physics?.vehicleCategory === 'VCAir') {
        pad.min = arcadeAirRespawnDelay(pad.min);
        pad.max = arcadeAirRespawnDelay(pad.max);
      }
      // A ship's spawner too (`spawned-craft.js` `craftSpawnerOf`): her
      // landing craft are not held, and its point is where she has it now.
      const hold = spawnHoldOf(baked) ?? craftSpawnerOf(baked);
      if (!hold) continue;
      const record = {
        spawn, index: null, pad, baked, nodes: new Map([[template.toLowerCase(), baked]]),
        instances: slots, live: new Set(), point: null, held: null, flag: undefined,
        at: [0, 0, 0], firstDraw: true,
        spawnerAt() {
          hold.host.updateWorldMatrix(true, false);
          const e = _heldMatrix.multiplyMatrices(hold.host.matrixWorld, hold.local).elements;
          record.at[0] = e[12]; record.at[1] = e[13]; record.at[2] = e[14];
          return record.at;
        },
      };
      record.spawnerAt();
      pad.reset();
      // The bake stands for the first frame's spawn, as a pad's does.
      pad.tick(0, {
        alive: node => record.live.has(node),
        critical: () => false,
        distance: () => 0,
        spawn: () => {
          record.live.add(baked);
          return baked;
        },
      });
      for (const node of slots) padRecords.set(node, record);
      markAbsent(record);
      record.restart = { team: pad.team, active: pad.active, held: null };
      statics.pads.push(record);
    }
  }

  /**
   * The nodes `loadRoundSpawnPool` parked for what a round's ObjectSpawner
   * stands up. Each is filed as a pad (`padOf`) so the wreck side never brings
   * it back by itself and the visibility, collision and body passes follow its
   * `live` set, but no pad law ticks it: `round-spawners.js` stands it where
   * the round's spawner is and takes it back when it has gone (SPAWN-11: a slot
   * frees when its object is gone or destroyed).
   */
  function buildRoundPool(spawners) {
    for (const node of spawners.children) {
      if (node.userData?.roundSpawned) fileRoundNode(node);
    }
  }

  function fileRoundNode(node) {
    const template = node.userData.roundSpawned;
    const record = {
      round: true, template, baked: node, nodes: new Map([[template.toLowerCase(), node]]),
      live: new Set(), spawn: null, point: null, held: null,
      mould: !!node.userData.roundMould,
    };
    padRecords.set(node, record);
    markAbsent(record);
    statics.roundRecords.push(record);
    return record;
  }

  /** A parked node for `template` no round has standing, or null. `busy(node)`
   *  is the wreck side's word on a node still in the world (a wreck lingering).
   *  The mould is never handed out. */
  statics.takeRoundNode = (template, busy = null) => {
    const want = String(template ?? '').toLowerCase();
    for (const record of statics.roundRecords ?? []) {
      if (record.mould || record.template.toLowerCase() !== want || record.live.size) continue;
      if (busy?.(record.baked)) continue;
      return record;
    }
    return null;
  };

  /** How many nodes the pool may grow by, per template, in one level: a
   *  bound on the page's memory, not an engine rule (the engine creates every
   *  object a spawner stands, `spawnObject` 0x083140a0, and only each
   *  spawner's own slots and count limit it). Reached, a round stands
   *  nothing and the console says so. */
  statics.ROUND_POOL_GROWTH = 48;

  /**
   * One more parked node for `template`, a clone of its mould
   * (`loadRoundSpawnPool`), filed with the rest: what the pool does when
   * more of the object are out at once than the level's guns sized it for
   * (an artillery battery's shells in the air, each holding its
   * `PenetrateExplosion*`; a mobile gun put down again while its last static
   * still stands). The caller registers its owner, Armor and body
   * (`round-spawners.js`). A node freed later is reused like any other, so
   * the pool is as large as the most ever out at once, and goes with the
   * level. Null when there is no mould or the growth bound is reached.
   */
  const grown = new WeakMap();
  statics.growRoundNode = (template, entry = null) => {
    const spawners = statics.spawnersRoot;
    const mould = spawners ? (roundMouldOf(spawners, template) ?? logicMould(spawners, template, entry)) : null;
    if (!mould) return null;
    const key = String(template).toLowerCase();
    if (!grown.has(spawners)) grown.set(spawners, new Map());
    const counts = grown.get(spawners);
    const count = counts.get(key) ?? 0;
    if (count >= statics.ROUND_POOL_GROWTH) return null;
    let node;
    try {
      node = skeletonClone(mould);
    } catch (error) {
      console.warn(`[round spawns] ${template}: ${error?.message ?? error}`);
      return null;
    }
    delete node.userData.roundMould;
    node.visible = false;
    spawners.add(node);
    node.updateMatrixWorld(true);
    tagCull(node);
    counts.set(key, count + 1);
    if (!statics.mapVehicles.includes(node)) statics.mapVehicles.push(node);
    return fileRoundNode(node);
  };

  /**
   * A mould made on demand for an object that draws nothing
   * (`round_spawner_record`'s `drawn: false` entry with its `logic`), which
   * no level parked because no placed gun throws it: a hand weapon's round
   * (BF1918's gas grenades' `GasGrenadeDamage`) or an effect's spawner (its
   * flamethrower fire's `FireDamage`). Its node is an empty group
   * (`logicObjectNode`), so nothing has to load; it is filed as a parked
   * mould would be and never stood itself.
   */
  function logicMould(spawners, template, entry) {
    if (entry?.drawn !== false || !entry.logic) return null;
    const mould = logicObjectNode(template, entry);
    mould.userData.roundSpawned = template;
    mould.userData.roundMould = true;
    mould.visible = false;
    spawners.add(mould);
    mould.updateMatrixWorld(true);
    let moulds = roundMoulds.get(spawners);
    if (!moulds) roundMoulds.set(spawners, (moulds = new Map()));
    moulds.set(String(template).toLowerCase(), mould);
    fileRoundNode(mould);
    return mould;
  }

  /** A pad's node stood up now, whatever its pad's law says: the behaviour
   *  audit tests a pad vehicle its side's flag has not fielded yet, and a
   *  blast, a depot or a killer charge finds only a node that stands
   *  (`markAbsent`). A node parked for a round's spawner (a mobile gun's
   *  static, `loadRoundSpawnPool`) is filed as a pad and stood the same
   *  way. False for a node no pad files. */
  statics.standPadNode = node => {
    const record = padRecords.get(node);
    if (!record) return false;
    // A pad fields one object at a time (SPAWN-11): the other side's hull
    // still standing on the spot goes, or the two stand one inside the other
    // and the one driven out of it barely moves (Eastern Blitz's c7p-wz1897
    // pad, 9.8 m). One driven off the pad stays where it was left.
    if (!record.instances) {
      for (const other of [...record.live]) {
        if (other === node) continue;
        other.getWorldPosition(_standAt);
        if (padDistance(record, other, _standAt.toArray(_standArr)) < PAD_SWAP_REACH) record.live.delete(other);
      }
    }
    record.live.add(node);
    markAbsent(record);
    return true;
  };

  const _standAt = new THREE.Vector3();
  const _standArr = [0, 0, 0];
  /** How near its pad a standing hull is still the pad's object. [free] */
  const PAD_SWAP_REACH = 3;

  /** A round-spawned node stands (`on`) or has gone. */
  statics.setRoundLive = (record, on) => {
    if (on) record.live.add(record.baked);
    else record.live.delete(record.baked);
    markAbsent(record);
  };

  /** The cull sphere again, for a node a round stood somewhere new. */
  statics.retagCull = node => tagCull(node);

  /** Every node a pad can stand up: one per template, or a held spawner's
   *  one per slot. */
  function padNodes(record) {
    return record.instances ?? [...record.nodes.values()];
  }

  /** How far a pad's object is from its spawner. A craft the spawner still
   *  holds is at it: `handleFrameUpdate` puts it at the spawner's own
   *  transform every frame, while the page's node may be a frame behind the
   *  arm. */
  function padDistance(record, node, p) {
    if (record.instances && spawnHoldOf(node)?.released === false) return 0;
    return p ? Math.hypot(p[0] - record.at[0], p[1] - record.at[1], p[2] - record.at[2]) : Infinity;
  }

  /** Flag each of a pad's nodes that is not standing in the world: the pad
   *  has not stood it up (its side does not hold the point, its delay runs) or
   *  its object is gone. What the object carries goes with it, its supply
   *  depot first (`world-fields.js` `depotSuspended`): Medina Ridge's `fk1`
   *  and Bragg's `IS_Kill` / `USS_Kill` work only while their pads' objects
   *  stand. */
  function markAbsent(record) {
    for (const node of padNodes(record)) {
      const absent = !record.live.has(node);
      if (node.userData.padAbsent !== absent) node.userData.padAbsent = absent;
    }
  }

  /**
   * `restartMap`'s `ObjectSpawner::reset` (0x08314880) on every vehicle pad
   * (ledger ROUND-10): the slots empty, the team the pre-game gave it, on as
   * the round opened, and the delay -1 or, with `spawnDelayAtStart`, drawn
   * again for the server as it stands (the status is EndGame, so no `setTeam`
   * cancels it, SPAWN-21). The hulls are already off the field
   * (`vehicle-wrecks.js` `clearWorld`); each pad stands a fresh one up on its
   * own spot on its next frame. The page puts the points back first, as
   * `restartMap` runs `ControlPoint::reset` before it.
   */
  function restartVehiclePads({ players = 0, maxPlayers = 0 } = {}) {
    for (const record of statics.pads) {
      const { pad } = record;
      pad.reset({ players, maxPlayers });
      const start = record.restart ?? {};
      if (start.team != null) pad.team = start.team;
      if (start.active != null) pad.active = start.active;
      record.held = start.held ?? record.held;
      record.switchedOff = false;
      record.firstDraw = false;
      record.live.clear();
      markAbsent(record);
    }
  }

  /**
   * One frame of every vehicle pad. `world` is the wreck side's:
   * `alive(node)` (it stands in the world, a wreck included), `destroyed(node)`
   * (its Armor's `isDestroyed`, what the pad's `critical` hook asks, SPAWN-11),
   * `position(node)` -> [x, y, z], `destroy(node)` (a wreck on the pad goes
   * now), `spawn(node)` -> whether a fresh hull now stands there, and
   * `players` / `maxPlayers` for the delay's draw.
   */
  function stepVehiclePads(dt, world) {
    // In a room the server runs the pads (`server/room-pads.mjs`) and the page
    // stands what its rows say (`setRemoteLive`).
    if (statics.remotePads) return;
    for (const record of statics.pads) {
      const { pad } = record;
      followPoint(record);
      pad.players = world.players ?? 0;
      pad.maxPlayers = world.maxPlayers ?? 0;
      if (record.firstDraw) {
        record.firstDraw = false;
        if (pad.slots[0] != null) {
          pad.delay = calcSpawnDelay(pad.min, pad.max, pad.players, pad.maxPlayers);
        }
      }
      for (const node of record.live) if (!world.alive(node)) record.live.delete(node);
      record.spawnerAt?.();
      pad.tick(dt, {
        alive: node => record.live.has(node),
        critical: node => world.destroyed(node),
        distance: node => padDistance(record, node, world.position(node)),
        destroy: node => {
          world.destroy(node);
          record.live.delete(node);
        },
        spawn: template => {
          // A held spawner's slots have a node each: the first not standing,
          // else one whose wreck can go.
          const node = record.instances
            ? (record.instances.find(n => !record.live.has(n))
               ?? record.instances.find(n => world.destroyed(n)) ?? record.baked)
            : padNode(record, template);
          // No land hull (nor an air one, SPAWN-14's tooltip 0x24 aside:
          // `spawn-safety.js` `toolTipTypeOf`) is created
          // with a live human on foot within 2 m of the point: the slot
          // stays empty and the pad asks again next frame, as
          // `createObjectOnAllClients` does.
          if (!padSpawnClear(record, node, world)) return null;
          // One node per template: an earlier one of the same template still
          // standing has to clear first. The engine's next hull does not wait
          // for the last one's wreck, wherever it lies (an M2A3 with a 60 s
          // `timeToLiveAfterDeath` came back 40.0 s after its death with its
          // wreck still there, features/desert-combat-parity/lab-ground-truth.md),
          // so a wreck away from the pad goes now; the page cannot stand both.
          // One still falling, or a hull still alive, keeps the pad waiting,
          // and the pad tries every frame.
          if (record.live.has(node) && world.destroyed(node)) {
            world.destroy(node);
            if (!world.alive(node)) record.live.delete(node);
          }
          if (record.live.has(node) || !world.spawn(node)) return null;
          record.live.add(node);
          return node;
        },
      });
      markAbsent(record);
    }
  }

  /** SPAWN-14 for a pad: whether `node` may stand at its spawner now. */
  function padSpawnClear(record, node, world) {
    // The air hull the test lets through is tooltip type 0x24, the
    // Wasserfall's (`GameServer::createObjectOnAllClients` 0x08133a10).
    if (!needsClearance(node?.userData?.physics?.vehicleCategory ?? null,
                        world.toolTipTypeOf?.(node) ?? node?.userData?.hud?.toolTipType ?? null)) return true;
    return spawnClear(record.at, world.humanOrigins?.() ?? []);
  }

  /**
   * A level vehicle back under `spawners` as a parked pad hull, its world
   * pose kept, shown: what a respawn stands up (`vehicle-wrecks.js`
   * `respawnVehicle`). `Vehicle`'s constructor moves a hull out of the group
   * when anyone drives it, and nothing else brings it back; outside it the
   * visibility pass below never shows it again, so a hull that was ever
   * driven came back from its pad enterable and unseen once the sync had hid
   * it with its wreck (feedback #7, features/browser-play-feedback-2026-11-06).
   * Returns whether `node` is one of the level's vehicles.
   */
  function parkVehicle(node) {
    const spawners = statics.spawnersRoot;
    if (!spawners || !node || !statics.mapVehicles.includes(node)) return false;
    if (node.parent !== spawners) {
      node.updateWorldMatrix(true, false);
      spawners.attach(node);
      node.updateMatrix();
    }
    node.visible = true;
    return true;
  }

  /** Hulls a room's server has taken out of the world that no pad names
   *  (a pad's own are its record's `live` set). */
  let remoteGone = new WeakSet();

  /**
   * A room's word on a hull (`net-room.js`, from `server/room-pads.mjs`'s
   * rows): `live` it stands in the world, else it has gone. A pad's node is
   * its record's to hold, exactly as the page's own pad law holds it; any
   * other hull is held off the field by the room alone.
   */
  function setRemoteLive(node, live) {
    const record = padRecords.get(node);
    if (record) {
      if (live) record.live.add(node);
      else record.live.delete(node);
      // The page's own pad pass does not run in a room (`stepVehiclePads`),
      // so the flag it keeps is kept here: a hull the room took off this
      // page's field is no blast's target and no depot (`padAbsent`).
      markAbsent(record);
      return;
    }
    if (live) remoteGone.delete(node);
    else remoteGone.add(node);
  }

  function vehicleSpawnActive(vehicle) {
    if (remoteGone.has(vehicle)) return false;
    // Off the field since the end of the round (`vehicle-wrecks.js`
    // `clearWorld`) until it is stood up again.
    if (vehicle?.userData?.cleared) return false;
    const record = padRecords.get(vehicle);
    if (record) return record.live.has(vehicle);
    // What a hull's own spawner holds (`spawned-craft.js`
    // `hullHeldCraftUnder`) stands with that hull: on the hold it is in the
    // world exactly while the hull is (a pad's other-side Kolossal, not yet
    // stood, has its MG platform on it), and once let go it is an object of
    // its own that no flag takes back.
    const onHull = hullHeldActive(vehicle, vehicleSpawnActive);
    if (onHull !== null) return onHull;
    // A node no pad entry names (a scene written before `objectSpawns`): the
    // nearest flag's gate it always had.
    const name = vehicle?.userData?.controlPointName;
    if (!name || !page.world?.flags) return true;
    const flag = page.world.flags.find(item => item.controlPointName === name);
    return !flag || flag.team !== 0;
  }

  /* `cull`'s bounding spheres, as four flat arrays.
   *
   * `applyVisibility` runs a distance test per entry per frame — 814 of them on
   * Wake, before the 32 spawner children — and each one used to chase
   * `obj.userData.cullCenter` (a `Vector3` behind two property loads and a
   * dictionary lookup) plus `obj.userData.cullRadius`. The centres and radii are
   * fixed at `indexScene` time by `tagCull`, so they are hoisted out of the scene
   * graph once and the per-frame test becomes typed-array arithmetic
   * (features/mesh-viewer-performance, rule 5's sibling: no per-frame pointer
   * chase either).
   *
   * `Float64Array`, not `Float32Array`: the old test ran in doubles, and this has
   * to be a behavioural no-op. Rounding a centre to Float32 moves it by up to
   * ~4e-5 m at Wake's coordinates, which is enough to flip one object at exactly
   * the range boundary. 26 KB of doubles is not the cost being addressed.
   *
   * `userData.cullCenter`/`cullRadius` stay on the objects — `tagCull` is still
   * their only writer — so any future reader of them is unaffected.
   *
   * The SPAWNER children are deliberately NOT flattened. `Vehicle`'s constructor
   * reparents the driven vehicle out of `spawnersRoot`, where it stays through
   * its last occupant's exit, and its respawn puts it back (`parkVehicle`), so
   * that list's membership changes during play; 32 object-based tests a frame
   * are not worth the invalidation. `cull` itself is written only here.
   */
  statics.cullFlat = {
    x: new Float64Array(0), y: new Float64Array(0),
    z: new Float64Array(0), r: new Float64Array(0), small: new Int32Array(0),
  };
  function flattenCull() {
    const n = cull.length;
    const x = new Float64Array(n), y = new Float64Array(n);
    const z = new Float64Array(n), r = new Float64Array(n);
    // Each entry's index in `smallMeshes`, -1 for none: a placement that is
    // one small part (`buildSmallMeshCull`).
    const small = new Int32Array(n);
    const smallIndex = statics.smallMeshes?.index;
    for (let i = 0; i < n; i++) {
      small[i] = smallIndex?.get(cull[i]) ?? -1;
      const c = cull[i].userData.cullCenter;
      // `tagCull` gives every entry a centre; a `null` here would have meant
      // "always visible" to the old predicate, so keep that reading exactly.
      if (!c) { r[i] = Infinity; continue; }
      x[i] = c.x; y[i] = c.y; z[i] = c.z;
      r[i] = cull[i].userData.cullRadius || 0;
    }
    statics.cullFlat = { x, y, z, r, small };
  }

  /* The small meshes the client stops drawing (`mesh-cull.js`) that no lifted
   * chain carries: a placed part with one LOD (most small props, every
   * lightmapped one, LOD-6) or with its rungs kept hidden. A lifted chain's
   * part takes the same test inside its LOD's `update`. Only parts of frozen
   * subtrees are listed, so each one's origin is where `indexScene` read it;
   * the test is `d^2 > a x fovModifier + b` (`cullTerms`) over flat arrays,
   * and `.visible` is written only when this test's own answer flips, so a
   * part anything else hides stays hidden while the test holds it shown. A
   * part that is a placement of its own (a crate placed bare) is one of
   * `cull`'s entries, whose draw-distance test writes `.visible` every
   * frame: that loop reads its answer instead (`cullFlat.small`, rebuilt
   * with the rest of `cullFlat` whenever a flag cloth joins or leaves). */
  statics.smallMeshes = {
    nodes: [], x: null, y: null, z: null, a: null, b: null, culled: null, top: null, index: new Map(),
  };
  function buildSmallMeshCull(root, lifted, skip = null) {
    const meshCull = page.extras?.meshCull ?? null;
    const nodes = [];
    const at = [];
    const terms = [];
    const p = new THREE.Vector3();
    for (const child of meshCull ? root.children : []) {
      if (child === statics.spawnersRoot || !Object.hasOwn(child, 'updateMatrixWorld')) continue;
      if (skip?.has(child)) continue;   // a batched placement: its test is the instance's
      child.traverse(obj => {
        if (lifted.has(obj) || isCollision(obj)) return;
        const spec = meshCullSpec(obj, meshCull);
        if (!spec || !(spec.r < GLOBAL_LOD_RADIUS)) return;
        // A doorway darkness plane has its own distance fade (level-shading.js).
        if (lod0Meshes(obj).some(m => [m.material].flat().some(x => x?.userData?.textureFade))) return;
        obj.getWorldPosition(p);
        nodes.push(obj);
        at.push(p.x, p.y, p.z);
        terms.push(cullTerms(spec));
      });
    }
    const n = nodes.length;
    const placed = new Set(cull);
    const small = {
      nodes, x: new Float64Array(n), y: new Float64Array(n), z: new Float64Array(n),
      a: new Float64Array(n), b: new Float64Array(n), culled: new Uint8Array(n),
      top: new Uint8Array(n), index: new Map(nodes.map((node, i) => [node, i])),
    };
    for (let i = 0; i < n; i++) {
      small.top[i] = placed.has(nodes[i]) ? 1 : 0;
      small.x[i] = at[3 * i]; small.y[i] = at[3 * i + 1]; small.z[i] = at[3 * i + 2];
      small.a[i] = terms[i].a; small.b[i] = terms[i].b;
    }
    statics.smallMeshes = small;
    flattenCull();
  }

  function applySmallMeshCull(entire) {
    const { nodes, x, y, z, a, b, culled, top } = statics.smallMeshes;
    if (!nodes.length) return;
    const cam = page.camera.position;
    // `a` holds the percent at 1 (`cullTerms`), and is linear in it, so
    // GRAPHICS QUALITY's `globalLodPercent` joins the FOV modifier here.
    const fov = fovModifier(page.camera.fov, page.camera.zoom) * lodPercent();
    const cx = cam.x, cy = cam.y, cz = cam.z;
    for (let i = 0; i < nodes.length; i++) {
      const dx = x[i] - cx, dy = y[i] - cy, dz = z[i] - cz;
      const off = !entire && dx * dx + dy * dy + dz * dz > a[i] * fov + b[i] ? 1 : 0;
      if (off === culled[i]) continue;
      culled[i] = off;
      if (!top[i]) nodes[i].visible = !off;
    }
  }

  // --- static matrices --------------------------------------------------------
  //
  // `WebGLRenderer.render` opens with `scene.updateMatrixWorld()`, and in three
  // r169 that walk recomposes and multiplies EVERY object's world matrix every
  // frame: `updateMatrix()` on an auto-updating node flags it changed, and the
  // `force` that sets cascades down the whole subtree whether or not anything
  // under it moved. Over ~5,100 nodes, twice a frame, it was 18-21% of the
  // frame's JS time (features/mesh-viewer-performance, rule 2). The level is
  // mostly furniture — terrain tiles, buildings, palms, parked vehicles — that
  // never moves once show() has placed it, so those subtrees leave the walk:
  // their `updateMatrixWorld` is a no-op unless an ancestor genuinely forces
  // it, and the nodes above them (`scene`, the level root, the spawners group)
  // stop re-composing matrices they never change, so no force ever arrives.
  //
  // The contract: anything that moves a frozen node calls
  // `updateMatrixWorld(true)` on it, or thaws it. A driven vehicle is thawed
  // for the ride (`vehicles.enter`) and frozen again where it is parked (the
  // last occupant's `vehicles.leave`). `__matrixDrift()` under ?shots checks every world matrix
  // against a fresh recompute, and the perf harness runs it after a minute of
  // walking, firing and turning.
  statics.frozenCount = 0;
  // Vehicles a level clip animates while they are parked — the Hatsuzuki's
  // radar dish turns under an `ambient` clip — never leave the walk, ride or
  // no ride. Found by freezeStatics; `__matrixDrift` is what caught the dish
  // standing still.
  const neverFrozen = new WeakSet();
  const staticUpdateMatrixWorld = function (force) {
    if (force === true) THREE.Object3D.prototype.updateMatrixWorld.call(this, force);
  };
  function freeze(obj) {
    obj.updateMatrixWorld(true);   // commit wherever it was last posed
    obj.updateMatrixWorld = staticUpdateMatrixWorld;
  }
  function thaw(obj) {
    if (Object.hasOwn(obj, 'updateMatrixWorld')) delete obj.updateMatrixWorld;
  }
  /** The spawner child that owns `node`: the vehicle itself, or the one a
   *  nested seat sits in. Null for a node outside the spawners group. */
  function spawnerVehicleOf(node) {
    for (let n = node; n; n = n.parent) if (n.parent === statics.spawnersRoot) return n;
    return null;
  }
  // The subtree a ride thaws and a parking freezes. A seat being driven is not
  // under `spawners` any more: `Vehicle`'s constructor (flight.js; wheeled-vehicle.js
  // extends it) reparents the node onto the level root before setPilot gets to
  // thaw it. Looked up through `spawners` alone, the driven vehicle was never
  // thawed and never re-frozen: it kept the frozen `updateMatrixWorld` from
  // freezeStatics, so everything `applyRig` poses after `applyTransform`'s
  // forced update (propeller spin, control surfaces) was drawn a frame late,
  // and the pose `reset()` + `applyRig()` leave on a vehicle setPilot(false)
  // parks was never committed at all -- `__matrixDrift` read 1.43 on the parked
  // Corsair's drawn propeller after one such exit (features/mesh-viewer-performance,
  // rule 2). Once reparented, the node is its own vehicle root.
  function vehicleRootOf(node) {
    return spawnerVehicleOf(node) ?? node;
  }
  function thawVehicle(node) {
    const vehicle = vehicleRootOf(node);
    if (vehicle) thaw(vehicle);
  }
  function freezeVehicle(node) {
    const vehicle = vehicleRootOf(node);
    // A hull destroyed in the air is still being flown by the wreck's own tick
    // (`vehicle-wrecks.js`): freezing it swaps `updateMatrixWorld` for a no-op,
    // and the fall would then be drawn where the kill left it.
    if (vehicle && vehicle.userData?.fallingWreck) return;
    if (vehicle && !neverFrozen.has(vehicle)) freeze(vehicle);
  }
  /** Take every level subtree that nothing animates out of the per-frame
   *  matrix walk. Runs once per level, after `root.updateMatrixWorld(true)`
   *  has composed everything where the extract put it. */
  function freezeStatics(root) {
    // What moves: bones and skinned cloth (the flags), input-driven `rig`
    // parts, and any node an ambient clip targets, with its ancestors.
    const animated = new Set();
    for (const clip of page.levelClips) {
      for (const track of clip.tracks) {
        const { nodeName } = THREE.PropertyBinding.parseTrackName(track.name);
        const node = THREE.PropertyBinding.findNode(root, nodeName);
        for (let n = node; n && n !== root; n = n.parent) animated.add(n);
      }
    }
    const moves = obj => obj.isBone || obj.isSkinnedMesh
      || !!obj.userData?.rig || animated.has(obj);
    statics.frozenCount = 0;
    root.matrixAutoUpdate = false;
    for (const child of root.children) {
      if (child === statics.spawnersRoot) {
        child.matrixAutoUpdate = false;
        // Every parked vehicle, rigs and all: none of it moves until someone
        // climbs in, and setPilot thaws the one they climb into. Except the
        // ones a clip keeps moving while parked.
        for (const vehicle of child.children) {
          if (animated.has(vehicle)) { neverFrozen.add(vehicle); continue; }
          freeze(vehicle);
          statics.frozenCount++;
        }
        continue;
      }
      let dynamic = false;
      child.traverse(obj => { if (moves(obj)) dynamic = true; });
      if (dynamic) continue;
      freeze(child);
      statics.frozenCount++;
    }
  }

  /** The spawner children's distance test, and theirs alone since `applyVisibility`
   *  took the static list onto `cullFlat`: that list's membership moves during
   *  play (a driven vehicle leaves `spawnersRoot` and comes back), and 32 tests a
   *  frame do not pay for keeping a parallel array in step with it. */
  function inRange(obj, cam, limit) {
    const c = obj.userData.cullCenter;
    const r = obj.userData.cullRadius || 0;
    if (!c) return true;
    const dx = c.x - cam.x, dy = c.y - cam.y, dz = c.z - cam.z;
    const reach = limit + r;
    return dx * dx + dy * dy + dz * dz <= reach * reach;
  }

  function applyVisibility() {
    const entire = page.optEntire.checked;
    const cam = page.camera.position;
    const limit = page.drawDistance();
    // The static half runs off `cullFlat` (see `flattenCull`): no `userData`
    // lookup, no `Vector3`, and `.visible` written only when it flips, which on
    // a walking frame is a handful of the 814 rather than all of them. The test
    // itself is the old `inRange` arithmetic unchanged, in doubles.
    // `indexScene` is the only writer of either, and it rebuilds both together;
    // this is the assertion that says so out loud rather than reading `undefined`
    // out of a short array and hiding half a level.
    if (statics.cullFlat.x.length !== cull.length) flattenCull();
    applySmallMeshCull(entire);
    const { x, y, z, r, small } = statics.cullFlat;
    const smallCulled = statics.smallMeshes.culled;
    const cx = cam.x, cy = cam.y, cz = cam.z;
    for (let i = 0; i < cull.length; i++) {
      let shown = entire;
      if (!shown) {
        const dx = x[i] - cx, dy = y[i] - cy, dz = z[i] - cz;
        const reach = limit + r[i];
        shown = dx * dx + dy * dy + dz * dz <= reach * reach;
      }
      if (shown && small[i] >= 0 && smallCulled[small[i]]) shown = false;
      const obj = cull[i];
      if (obj.visible !== shown) obj.visible = shown;
    }
    // The batched placements' instances: the same sphere test, the small-mesh
    // test and the alpha LOD's switch, per instance (level-batching.js).
    statics.batching?.update(page.camera, limit, entire, fovModifier(page.camera.fov, page.camera.zoom), lodPercent());
    if (!statics.spawnersRoot) return;
    statics.spawnersRoot.visible = page.optVehicles.checked;
    if (!page.optVehicles.checked) return;
    // In server-authority mode the server owns every vehicle (drawn as its own
    // entity); no level-placed one is shown. The hull the page drives is
    // reparented out of `spawnersRoot` and keeps its own visibility, so this
    // hides the parked rest -- the phantom copy under a server hull and the one
    // left standing on exit (2026-10-18). `clearLevelVehicles` alone missed
    // them when it ran before the vehicles were registered.
    const serverOwns = !!statics.serverOwnsVehicles;
    for (const vehicle of statics.spawnersRoot.children) {
      vehicle.visible = !serverOwns && vehicleSpawnActive(vehicle)
        && (entire || inRange(vehicle, cam, limit));
    }
  }

  /** The parked vehicles' geometry, materials and textures let go
   *  (release-geometry.js `releaseUndrawn`), once the page will never draw
   *  them again: a replay's, which draws the recording's own hulls (map.html
   *  `hideBakedVehicles`). Their nodes, names and places stay; `keep` is the
   *  textures to leave on the GPU (the level's paint the replay's hulls
   *  wear). What `releaseUndrawn` returns, or null on a level with no
   *  spawners group. */
  function releaseParkedVehicles({ keep = null } = {}) {
    return statics.spawnersRoot ? releaseUndrawn(statics.spawnersRoot, { keep }) : null;
  }

  Object.assign(statics, {
    setRemoteLive,
    applyVisibility,
    parkVehicle,
    releaseParkedVehicles,
    cull,
    flattenCull,
    freezeVehicle,
    indexScene,
    padOf,
    restartVehiclePads,
    stepVehiclePads,
    tagCull,
    thaw,
    thawVehicle,
    vehicleSpawnActive,
  });
  /** The repeated statics into batches (level-batching.js), after
   *  `indexScene` and the collider's read of the scene: the batched
   *  placements leave the cull list and the small-mesh list, and their
   *  draw-distance test is the instance's from here on. Returns the report,
   *  or null when nothing qualified. */
  statics.batching = null;
  statics.batchStatics = (root, shading, options = {}) => {
    statics.batching?.dispose();
    statics.batching = buildBatches({
      root, cull, lifted: statics.liftedParts ?? new Set(), shading,
      meshCull: page.extras?.meshCull ?? null, freeze, ...options,
    });
    if (!statics.batching) return null;
    const batched = statics.batching.placements;
    const kept = cull.filter(c => !batched.has(c));
    cull.length = 0;
    cull.push(...kept);
    buildSmallMeshCull(root, statics.liftedParts ?? new Set(), batched);   // and `cullFlat` with it
    return statics.batching.report();
  };

  return statics;
}
