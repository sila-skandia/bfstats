// The level: `show()` loads a level's scene and binds it, builds the world on
// it and spawns the bots onto it; `level` is what the rest of the page reads
// of it. Lifted out of map.html (features/vehicle-instance-refactor Part 2),
// then split along its seams, each part taking only the values it reads:
//
//   level-sky.js      sky, clouds, water, envmap, light rig, fog, far plane
//   level-shading.js  terrain detail, lightmaps, the engine's shading, fade
//   level-flare.js    the sun's lens flare
//   level-statics.js  the scene index, the frozen statics, the distance cull
//   level-terrain.js  `groundHeight`, `surfaceFriction`, `deckNormal`, the
//                     material and damage tables, the collider
//   level-warmup.js   programs and textures warmed before they are drawn
//
// The world (`level.world`), its combat area and its vehicle damage set are
// the level's: it builds them, and every other reader gets them from here.

import * as THREE from 'three';
import { createLevelSky } from './level-sky.js';
import { createLevelEdge } from './level-edge.js';
import { createLevelFlare } from './level-flare.js';
import { createLevelShading } from './level-shading.js';
import {
  createLevelStatics, isCollision, loadPadVariants, loadRoundSpawnPool,
} from './level-statics.js';
import { loadFirst } from './pose-bases.js';
import { createLevelTerrain } from './level-terrain.js';
import { createLevelWarmup } from './level-warmup.js';
import { bareFireArmsName } from './vehicle-audio.js';
import { idleFirePose } from './idle-vehicle.js';
import { restoreLoadedRounds } from './loaded-rounds.js';
import { collectSupplyDepots as collectDepots } from './supply-collect.js';
import { World } from './world.js';
import { artCandidates } from './level-art.js';
import { commentsWithBotCredit } from './briefing-screen.js';
import { VANILLA } from './mods.js';
import { CombatArea } from './combat-area.js';
import { VehicleDamageSet } from './vehicle-damage.js';
import { modeNames, modeProblem, nodeInMode, pruneToMode, selectGameMode } from './game-modes.js';
import { markStaticObjectsCon, pruneStaticObjectsCon, staticObjectsConOff } from './server-statics.js';

/** The page's query, for `?nobatch` and `?batch=<share>` (level-batching.js). */
const levelQuery = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
import { detachSpawnedCraft, spawnHoldOf } from './seats.js';
import { takeArmsOffMixer } from './held-arm.js';
import { clone as skeletonClone } from './vendor/utils/SkeletonUtils.js';
import { bindTreeFoliage } from './tree-foliage.js';
import { stampLevelNodes } from './level-nodes.js';
import { armTeamCloths, restoreFlagNodeNames } from './flag-cloth-teams.js';
import { createLevelSkin, repaintPage } from './level-skin.js';
import { holdUndrawn } from './texture-budget.js';
import { applyTemplateWords } from './template-words.js';
// Remaster mode's hooks (features/remaster-browser, remaster-mode.js):
// one registry on the global, so this module needs no import for it and
// stays loadable by the harnesses that copy it alone. Empty without
// the remaster.
const remasterHooks = globalThis.bfRemasterHooks ?? (globalThis.bfRemasterHooks = {});

/**
 * Built once by the page, where this code used to sit. `page` hands in
 * what it reads of the rest of the page, as getters (a binding the page
 * reassigns is read live):
 * `activeMod`, `bust`, `camera`, `capture`, `capturePresentationTick`,
 * `cubeLoader`, `damageVisuals`, `DEFAULT_DRAW`, `disposeSounds`, `effects`,
 * `ensureBotRoot`, `fireStates`, `floatPlacedVehicles`, `forgetEntryPoints`,
 * `forgetFlagChoice`, `forgetSeatViews`, `forgetSoldier`, `fullmapMeta`,
 * `fullmapName`, `guns`, `hemi`, `leaveOnFoot`, `leavePilot`, `loadCollisionMeshes`,
 * `loadEffectLibrary`, `loader`, `loadMapArt`, `logToConsole`, `MAPS_BASE`, `modelUrls`,
 * `onCrashDamage`, `openDeploy`, `optEntire`, `optGameFog`, `optPilot`,
 * `optVehicles`, `optWire`, `overlay`, `params`, `placeCamera`,
 * `rebaseDeckSpawns`, `rebuildVehicleInterp`, `registerDamageables`,
 * `renderer`, `resetBots`, `scene`, `seatWorldPos`, `settlePlacedVehicles`,
 * `setupSounds`, `setupVehicleBodies`, `soldier`, `soldierDead`, `spawnBotsForLevel`,
 * `spawnsBots` (false: the search maps are not fetched), `sun`,
 * `syncDeployReady`, `templateNameOf`, `texLoader`, `texManager`,
 * `toggleFullMap`, `unitRectOf`, `vehicles`, `vmScene`.
 */
// A depot's start phase (SUP-4) and the walk that finds a level's depots:
// one copy with the room server's (`supply-collect.js`).
/** The stages `preparing the level` names as it goes (`stage` in `loadLevel`). */
const WORLD_STAGES = 9;

export { depotStartPhase } from './supply-collect.js';

export function createLevel(page) {
  const level = {};
  // The level's own paint for the pad vehicles loaded from the models tree
  // (`loadPadVariants` below). One cache per tree with the arms' and the
  // soldiers' (`level-skin.js`), so a level's skin loads once a page.
  const padSkin = createLevelSkin({
    loader: () => page.loader,
    modelsBase: () => page.activeMod?.paths?.models || 'models',
    bust: () => page.bust(),
  });

  // level-sky.js: the sky, clouds, water, light rig, fog and far plane.
  const sky = createLevelSky({
    get bust() { return page.bust; },
    get camera() { return page.camera; },
    get cubeLoader() { return page.cubeLoader; },
    get DEFAULT_DRAW() { return page.DEFAULT_DRAW; },
    get extras() { return level.extras; },
    get hemi() { return page.hemi; },
    get MAPS_BASE() { return page.MAPS_BASE; },
    get optEntire() { return page.optEntire; },
    get optGameFog() { return page.optGameFog; },
    get scene() { return page.scene; },
    get simTime() { return level.simTime; },
    get sun() { return page.sun; },
    get texLoader() { return page.texLoader; },
    get vmScene() { return page.vmScene; },
    // OPTIONS > VIDEO's VIEW DISTANCE, a percentage (video-settings.js).
    get viewDistancePercent() { return page.viewDistancePercent; },
  });
  // level-edge.js: the terrain past the heightmap's edge, repeated.
  const edge = createLevelEdge({
    get camera() { return page.camera; },
    get extras() { return level.extras; },
    get scene() { return page.scene; },
  });
  // level-flare.js: the sun's lens flare.
  const flare = createLevelFlare({
    get bust() { return page.bust; },
    get camera() { return page.camera; },
    get extras() { return level.extras; },
    get MAPS_BASE() { return page.MAPS_BASE; },
    get renderer() { return page.renderer; },
  });
  // level-shading.js: the engine's shading passes and the doorway fade.
  const shading = createLevelShading({
    get bust() { return page.bust; },
    get camera() { return page.camera; },
    get extras() { return level.extras; },
    get levelEnvCube() { return sky.levelEnvCube; },
    get MAPS_BASE() { return page.MAPS_BASE; },
    get renderer() { return page.renderer; },
    get texLoader() { return page.texLoader; },
  });
  // level-statics.js: the scene index, the frozen statics and the distance cull.
  const statics = createLevelStatics({
    get camera() { return page.camera; },
    get drawDistance() { return sky.drawDistance; },
    get extras() { return level.extras; },
    get levelClips() { return level.levelClips; },
    get optEntire() { return page.optEntire; },
    get optVehicles() { return page.optVehicles; },
    get templateNameOf() { return page.templateNameOf; },
    get world() { return level.world; },
  });
  // level-terrain.js: the terrain queries, the material and damage tables, the collider.
  const terrain = createLevelTerrain({
    get bust() { return page.bust; },
    get effects() { return page.effects; },
    get extras() { return level.extras; },
    get floatPlacedVehicles() { return page.floatPlacedVehicles; },
    get guns() { return page.guns; },
    get loadEffectLibrary() { return page.loadEffectLibrary; },
    get MAPS_BASE() { return page.MAPS_BASE; },
    get rebaseDeckSpawns() { return page.rebaseDeckSpawns; },
    get registerDamageables() { return page.registerDamageables; },
    get scene() { return page.scene; },
    get settlePlacedVehicles() { return page.settlePlacedVehicles; },
    get spawnersRoot() { return statics.spawnersRoot; },
    get world() { return level.world; },
  });
  // level-warmup.js: programs linked and textures uploaded before the frame that draws them.
  const warm = createLevelWarmup({
    get camera() { return page.camera; },
    get effects() { return page.effects; },
    get guns() { return page.guns; },
    get renderer() { return page.renderer; },
    get scene() { return page.scene; },
  });

  level.currentRoot = null;
  // The game never lets you deploy into a level that has not finished loading;
  // the browser must not either. False from the moment show() starts streaming
  // a scene until its collider and bindings are up — deploySpawn refuses while
  // it is false, or a fast SPAWN drops the soldier into an empty fog-coloured
  // void that reads as "the map is broken".
  level.worldReady = false;
  level.extras = {};
  level.simTime = 0;
  // Drives everything the level glb animates. One mixer over the level root
  // plays every clip it carries: `FlagBlow <name>` per control point, over that
  // flag's own joints, which is the animation state `AnimatedFlag` declares —
  // and `spin`/`spin.N`, the `setContinousRotationSpeed` parts grouped by period.
  // The clips the mixer plays are kept for `freezeStatics`, which must leave
  // every node they drive in three's matrix walk.
  level.levelClips = [];
  level.flagMixer = null;
  /** The level's flag-cloth mixer, made on first use (a capture that raises a
   *  flag on a level whose cloths declared no clip). */
  level.ensureFlagMixer = () => (level.flagMixer ??= new THREE.AnimationMixer(level.currentRoot));
  // What `?mode=` could not give this level, for the console band. Null
  // whenever the URL got exactly what it asked for, which is every load
  // with no `?mode=` at all.
  level.modeNote = null;
  // The level's headless simulation core (world.js): N soldiers, the vehicle
  // bodies, guns, combat area, supply depots, tickets and the collider, stepped
  // at the engine's 30 Hz from one buffered input per player per tick. Built
  // once per level in show(); the page feeds it the local player's input every
  // frame (frame() in map.html) and keeps everything presentational. The one
  // player the page owns is always `LOCAL_PLAYER`; `world` is the same object a
  // P2 server would run for every remote one. Null until the first level.
  level.world = null;
  // `game.setActiveCombatArea` — the warning, its countdown and the damage
  // after it. All the engine reading is in `combat-area.js`; the page steps it
  // with the body's position and hands the result to the HUD and to the
  // soldier's Armor. The world's own from the first level on (show()); an
  // inert one before it.
  //
  // It has TWO halves, and the second one is why it is no longer inert on the
  // twelve levels that declare no rectangle: `GameServer::gameStatusPlaying`
  // also counts you as outside when the terrain material under you equals
  // `materialToGiveDamage` (CA-5, default 7, "Reserved (Outside map)"). Eleven
  // of the 23 vanilla levels paint that id, three of them without declaring any
  // rectangle at all. `heightfield.material(x, z)` is the channel — the same one
  // `surfaceFriction` already reads per wheel.
  level.combatArea = new CombatArea(null);
  // The world's `VehicleDamageSet` from the first level on (show()), so every
  // HUD feed, splash pass and console hook that reaches `level.vehicleDamage`
  // reaches the same object the world steps.
  level.vehicleDamage = new VehicleDamageSet();

  function dispose(root) {
    shading.disposeLightmaps();
    if (!root) return;
    root.traverse(obj => {
      obj.geometry?.dispose();
      for (const m of [obj.material].flat().filter(Boolean)) {
        m.map?.dispose();
        m.dispose();
      }
    });
    page.scene.remove(root);
  }

  function advanceSim(dt) {
    level.simTime += dt;
    if (level.flagMixer) level.flagMixer.update(dt);
    sky.advanceSky();
  }

  // --- engine audio -----------------------------------------------------------
  //
  // Every occupied hull's own engine and guns, played from the `.ssc` the
  // extractor shipped in `scene.json`. `engine-audio.js` owns the graph and the
  // curve evaluation, `vehicle-audio.js` owns the rack — one entry per vehicle,
  // claimed by the seats occupied on it — and everything here is the seam:
  // which hull is claimed when someone boards, what the control channels are
  // worth this frame, and the lifecycle rules the ambient path already
  // established (nothing starts inside an async gap, nothing survives a map
  // change).
  //
  // The FPOV assumption is gone. A bot in the driver's seat of a Sherman is a
  // claimed hull like the player's own: its Engine `.ssc` runs off its own
  // `state.throttle`, its guns gate on the groups its crew fires, and the
  // listener is the camera wherever it is. Two Shermans are two notes; a
  // driver and a hull gunner in one Sherman are one.

  level.currentDir = '';

  // The ammo/heat bookkeeping this track's `FireState` needs is spliced onto
  // `guns.onShot` in hand-weapon.js (search `chainOnShot(page.guns,` — right
  // after the hand weapon's own `guns.onShot = ...` assignment), not here: a
  // plain reassignment there would otherwise clobber whatever a `chainOnShot`
  // called this early had already wrapped, silently dropping every manned-gun
  // shot's ammo/heat update. See that call site's own comment.

  // What the `?shots` hook `__warmup` waits on: the level's warm-up (show()) and
  // the weapon in hand's (loadHandWeapon), plus the clock readings a check needs
  // to say how long the level's took. Neither promise gates anything the page
  // itself does.
  const warmups = { level: Promise.resolve(null), rig: Promise.resolve(), timing: {} };

  /** Wake's (or any level's) `SupplyDepot` nodes, world position resolved
   *  through the scene graph — a depot is usually parented under a `Bundle`
   *  (`extract_map.py`'s own placement) and does not carry its own world
   *  translation, only the chain above it does. Run once per level load, from
   *  `onFoot` (below), never per frame. */
  function collectSupplyDepots(root) {
    return collectDepots(root, {
      spawnersRoot: statics.spawnersRoot,
      random: typeof page.random === 'function' ? page.random : Math.random,
    });
  }


  function wireframe(on) {
    if (!level.currentRoot) return;
    level.currentRoot.traverse(obj => {
      if (!obj.isMesh || isCollision(obj)) return;
      for (const m of [obj.material].flat()) m.wireframe = on;
    });
  }

  // LoadingManager counters are cumulative for the life of the page and never
  // reset, so a per-load view has to be taken against a baseline captured when
  // that load starts.
  const tex = { total: 0, loaded: 0, baseTotal: 0, baseLoaded: 0, load: null };

  function texReport() {
    if (!tex.load) return;
    const total = tex.total - tex.baseTotal;
    const done = tex.loaded - tex.baseLoaded;
    tex.load.count('textures', done, total);
    if (total > 0 && done >= total) {
      tex.load.end();
      tex.load = null;
    }
  }

  page.texManager.onStart = (url, loaded, total) => {
    tex.loaded = loaded;
    tex.total = total;
    texReport();
  };
  page.texManager.onProgress = (url, loaded, total) => {
    tex.loaded = loaded;
    tex.total = total;
    texReport();
  };
  // Loose textures — lightmap atlases, the terrain detail map, sky and water —
  // can land after show() has warmed the level. Each drained queue puts what
  // arrived on the GPU there and then, between frames, so the frame that first
  // binds one is not also its upload (rule 6).
  const textureQueueWaiters = [];
  page.texManager.onLoad = () => {
    warm.uploadTextures(page.scene);
    for (const resolve of textureQueueWaiters.splice(0)) resolve();
  };
  function textureQueueDrained() {
    return tex.loaded >= tex.total
      ? Promise.resolve()
      : new Promise(resolve => textureQueueWaiters.push(resolve));
  }

  /** Where a level's loading picture may be besides the row's own: vanilla's
   *  row for the same level (a level the mod inherits shows vanilla's), then
   *  the theatre defaults. Fetched only when the row's picture did not load. */
  async function inheritedArt(entry) {
    const vanillaBase = VANILLA.paths.maps;
    const trees = [{ base: page.MAPS_BASE, rows: [entry] }];
    if (page.activeMod?.id !== VANILLA.id && page.MAPS_BASE !== vanillaBase) {
      const rows = await fetch(`${vanillaBase}/maps.json${page.bust()}`)
        .then(r => (r.ok ? r.json() : null)).catch(() => null);
      trees.push({ base: vanillaBase, rows });
    }
    return artCandidates(entry.name, trees);
  }

  /**
   * Load `entry` and bind it. Whatever throws on the way, the fetches or the
   * building after them, is said on the loading screen: a throw past the
   * download used to leave the bar to run into an empty briefing over black.
   */
  async function show(entry) {
    const run = { fail: null };
    try {
      await showLevel(entry, run);
    } catch (error) {
      run.fail?.(`could not load ${entry.name}: ${error?.message ?? error}`);
      throw error;
    }
  }

  async function showLevel(entry, run) {
    level.worldReady = false;
    page.syncDeployReady();
    const timing = warmups.timing = { showStart: performance.now() };
    let settleLevelWarmup;
    warmups.level = new Promise(resolve => { settleLevelWarmup = resolve; });
    // A phone lets go of the bitmaps nothing has drawn (texture-budget.js),
    // but not while a level loads: its warm-up uploads at the end what it
    // parsed all along.
    holdUndrawn(warmups.level);
    const loading = entry.loading || {};
    const load = page.overlay.begin(entry.name, {
      title: loading.title,
      background: loading.background,
      // A row with no picture, or one whose file is not in the tree, falls to
      // vanilla's picture for the same level (the engine's rule for an
      // inherited level), then to a theatre default. The fetch happens only
      // when the picture fails to load.
      backgroundFallbacks: () => inheritedArt(entry),
      music: loading.music,
      theme: loading.theme,
      assetBase: page.MAPS_BASE,
      // The briefing screen's READY is what lets the player into the level:
      // the game opens its spawn screen off the same click, and a level with
      // no soldier spawn starts free roam armed instead (the old join block's
      // rule, moved behind READY with the screen).
      onReady: () => {
        // A round replay watches the level; nobody deploys into it.
        if (page.params.has('replay')) return;
        // A life the server already had, taken up while the briefing was
        // up (`spawning.js` `resumeServerLife`), has no spawn to choose.
        if (page.soldier && !page.soldierDead) { page.capture(); return; }
        if (!page.optPilot.checked && !page.openDeploy()) page.capture();
      },
    });
    run.fail = message => {
      if (tex.load === load) tex.load = null;
      load.fail(message);
      settleLevelWarmup(null);
    };
    // The loading picture stays up until the level is built and warmed
    // (`progress.js` `hold`), not only until its bytes are in: the texture
    // queue can drain first, and the briefing then went up over 1.5 s of
    // level setup and 1.3 s of program links, frozen (Bombing the Reich).
    load.step('report', { label: 'level report', weight: 1 });
    // Weighted by what the bytes actually are: one ~70 MB scene against a couple
    // of MB of loose textures and a 2 KB report.
    load.step('scene', { label: 'scene geometry', weight: 88 });
    load.step('textures', { label: 'textures', weight: 11 });
    // Its own share of the bar: building the world from the bytes and
    // warming its programs took 2.2 s on Bombing the Reich after the last
    // byte, and a full bar that waits reads as a hang.
    load.step('world', { label: 'preparing the level', weight: 6 });
    // What the preparing is doing now, said under the bar with the seconds
    // it has taken, and the bar moved a share per stage: one line that sat
    // unchanged for seconds read as frozen (the owner, 2026-11-15).
    const world = { stage: null, n: 0, since: 0 };
    // Said at once, and given a frame to be painted in before the work it
    // names, which is mostly the main thread's (the collision, the bots, the
    // shaders): without it the line jumped from the ground to the effects.
    const stage = text => {
      world.stage = text;
      world.n += 1;
      world.since ||= performance.now();
      load.refreshStatus?.();
      return new Promise(resolve => (typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => setTimeout(resolve, 0)) : setTimeout(resolve, 0)));
    };
    load.hold?.(warmups.level, {
      step: 'world',
      status: () => {
        if (!world.stage) return null;
        const text = typeof world.stage === 'function' ? world.stage() : world.stage;
        const secs = Math.floor((performance.now() - world.since) / 1000);
        return { text: `Preparing the level: ${text}${secs >= 1 ? ` · ${secs} s` : ''}`, fraction: world.n / WORLD_STAGES };
      },
    });
    // On a server (`?relay=`) the loading screen also waits out the
    // server's world dump, as retail's does: the level loads in parallel
    // with it, and the briefing, its READY and the deploy screen behind it
    // come only once both are in. The dump is server-paced, 23 to 25 s on a full Midway, so this
    // is usually the last share of the bar to fill.
    const serverWait = page.params.has('relay') ? page.serverPlayWait : null;
    if (serverWait) load.step('server', { label: "the server's world", weight: 20 });
    page.holdForReplay?.(load);
    // The last level's briefing must not survive into this one's load screen;
    // the report below puts this level's own text up when it lands.
    load.briefing(null);
    tex.baseTotal = tex.total;
    tex.baseLoaded = tex.loaded;
    tex.load = load;

    let report;
    let gltf;
    // A level built in the page (`entry.synthetic`, the proving ground,
    // `proving-ground.js`) hands its report here and builds its scene below,
    // once this level's own model loader exists: no glb is fetched.
    const synthetic = entry.synthetic ?? null;
    report = synthetic
      ? await synthetic.report()
      : await fetch(`${page.MAPS_BASE}/${entry.report}${page.bust()}`).then(r => r.json());
    load.finish('report');
    if (!synthetic) {
      gltf = await page.loader.loadAsync(
        `${page.MAPS_BASE}/${entry.glb}${page.bust()}`,
        e => load.bytes('scene', e.loaded, e.lengthComputable ? e.total : 0),
      );
      load.finish('scene');
    }
    // Each placed node's index in `scene.glb`, the one name a room's server
    // and this page agree on for a hull or a static (`server/glb-scene.mjs`
    // stamps the same), whatever else either adds to the scene beside it.
    // Not off `parser.associations`: a mesh used by more than one node is
    // cloned per use and every clone shares its original's mapping object,
    // whose `nodes` the last use overwrites (every Stationary_mg42 on
    // Aberdeen read one index). The loader builds the tree in the file's own
    // order instead: the scene's nodes in order, and under each node its
    // glTF children last, in order, after any primitive meshes of its own.
    if (gltf) stampLevelNodes(gltf);
    // `?mode=` picks one of the level's gameplay layers; with no parameter this
    // resolves to the default layer, whose arrays are the top-level ones, so the
    // page is unchanged. A report from before `modes` existed passes straight
    // through. See `viewer/game-modes.js`.
    const wantedMode = page.params.get('mode');
    level.extras = selectGameMode(report, wantedMode);
    // Held from here, not from the start: the hulls' models it also waits for
    // pick their level variant from `level.extras` (net-room.js `prewarm`).
    // Uncapped: the briefing waits for the server's world however long its
    // dump takes, with the screen saying how it is going (`serverWorldStatus`)
    // and Escape leaving for the menu (map.html `cancelWith`).
    if (serverWait) load.hold?.(serverWait(), { step: 'server', uncapped: true, status: page.serverWorldStatus });
    // A `?mode=` that did not land says so, and says it where a player can read
    // it: the dev panel is hidden for everyone but a developer, so the message
    // goes to the game's own console band as well (`logToConsole`, below, once
    // the level header has been written). Silence is the one wrong answer —
    // falling back to the default layer without a word is a page that looks
    // right and is showing something else.
    const modeIssue = modeProblem(report, wantedMode);
    level.modeNote = modeIssue
      ? (modeIssue === 'missing'
        ? `"${wantedMode}" is a game type ${report.level} offers but ships no `
          + `layer for; showing ${level.extras.gameplayMode}. `
          + `Has: ${modeNames(report).join(', ')}`
        : `no "${wantedMode}" layer on ${report.level}; `
          + `showing ${level.extras.gameplayMode}. Has: ${modeNames(report).join(', ')}`)
      : null;
    if (level.modeNote) console.warn(level.modeNote);
    // The other side's vehicle for each pad that changes hands, from the
    // models tree (`level-statics.js` `loadPadVariants`), while the old level
    // still runs: nothing below has torn it down yet.
    // A pad vehicle from the models tree wears the mod's textures as no level
    // reads them; the level's own paint (`level-skin.js`, the same skins.json
    // the soldiers wear) puts on what its alternative paths answer instead
    // (ledger LOAD-3): doomed_budapest's Zrinyi and Nimrod snow-white, as the
    // Soviet pads the bake textured. Painted on the source glb, so every
    // clone of it shares the level's textures.
    const padDir = entry.glb.replace(/\/[^/]+$/, '');
    const loadPadModel = async template => {
      const urls = await page.modelUrls(template);
      const padGltf = urls.length ? await loadFirst(page.loader, urls).catch(() => null) : null;
      if (padGltf?.scene) await padSkin.wear(padGltf.scene, padDir);
      return padGltf;
    };
    if (synthetic) {
      gltf = await synthetic.scene(loadPadModel, level.extras,
        (done, total) => load.bytes('scene', done, total));
      load.finish('scene');
    }
    await stage('the vehicles on their pads');
    await loadPadVariants(gltf.scene, level.extras, { load: loadPadModel });
    // What the level's guns' rounds can stand up (`level-statics.js`
    // `loadRoundSpawnPool`): FH's mobile guns' static twins and back, from
    // the same models tree in the same paint, parked out of the world.
    // On a server, its hulls this level never places as well, which needs
    // the server's world dump in first (`net-room.js` `serverHullPool`).
    const extra = page.params.has('relay') && page.serverHullPool ? await page.serverHullPool() : [];
    // A tree baked before the exporter read the rocket and submarine words
    // takes them from the level's table (`template-words.js`): the scene
    // before the pool is sized, since a launcher whose round is a vehicle
    // parks one (FA-29), then what the pool added.
    applyTemplateWords(gltf.scene, level.extras.templateWords);
    await stage('what the guns\' rounds stand up');
    const pooled = await loadRoundSpawnPool(gltf.scene, {
      load: loadPadModel,
      inMode: node => nodeInMode(node, level.extras.gameplayMode),
      extra,
    });
    applyTemplateWords(pooled, level.extras.templateWords);
    // The bot side goes first: its bots, maps and door list are the old
    // level's, and the frames until `spawnBotsForLevel` below keep ticking the
    // referee -- against the new World once it is built.
    page.resetBots();
    // The local player's own seat goes first, through the exit every other
    // path takes (`local-player.js` `leavePilot` -> `setPilot(false)` ->
    // `leaveSeat`): the seat pose, the view rig, the HUD, the old world's
    // mount and the room's seat row, with the pilot box unticked. The
    // registry's `clear()` below forgets the seat but not the box, and a box
    // left ticked was read again further down as the old free-fly shortcut
    // (`setPilot(true)` with no seat picks the level's first aircraft), so a
    // player who switched level from a Sherman's seat came up seated in the
    // next level's Zero with no soldier, no deploy screen, and no world record
    // behind the seat: `world-vehicle-tick.js` never ran for him and no gun he
    // boarded from then on fired.
    page.leavePilot();
    // Before the old root is disposed: every gun is indexed off a node in it, and
    // the rounds in the air are clones of nodes it owns.
    // Every hull's seats go with the scene: nobody is carried across a level
    // switch, and the seat's view rig holds nodes of the old one.
    page.vehicles.clear();
    page.forgetSeatViews();
    // A level switch is not surgical, so the rounds in the air go back to their
    // pools here and every group goes with them.
    page.guns.clear();
    page.guns.groups.length = 0;
    edge.dispose();
    dispose(level.currentRoot);
    sky.disposeSky();
    page.disposeSounds();
    level.currentRoot = gltf.scene;
    // Which roots are the level's StaticObjects.con placements, read off the
    // bake's order while it is still the bake's; a BF42++ server can keep the
    // file out (`server-statics.js`), and a load after it said so goes
    // without them from the start.
    markStaticObjectsCon(level.currentRoot, level.extras);
    if (staticObjectsConOff()) pruneStaticObjectsCon(level.currentRoot);
    // The glb holds every mode's vehicles and flags; drop the ones this mode
    // does not park. Before anything indexes the scene, so the vehicle list, the
    // occupancy roots and the cull set never see them.
    pruneToMode(level.currentRoot, level.extras.gameplayMode);
    // The mode that came second in the file holds its points as `<point>_1`
    // until the first mode's set is gone; the capture, the cloths and the
    // `FlagBlow` tracks all look a point up by its own name.
    restoreFlagNodeNames(level.currentRoot);
    // Baked fire-effect payloads (muzzle flashes, projectile bodies, trail
    // quads) ride every assembled vehicle; only the model viewer animates
    // them, so here they must stay hidden or they render parked on the guns.
    //
    // `extras.propellerBlur` (see `_propeller_blur` in assemble.py) keeps both
    // the blade mesh and the blurred disc as real siblings, because the one
    // aircraft that should ever show the disc is the flown one — `applyRig` in
    // flight.js toggles it from live throttle. Every parked spawner here has no
    // throttle at all, so it gets the engine-off state the comment above already
    // establishes: blades visible, disc hidden.
    //
    // The stamp spells the authored child name; the scene document renames
    // every second instance (`MustangPropellerBlurred_1`), and an exact compare
    // left a parked second aircraft drawing blade and disc stacked. Same bare
    // name law as `bareFireArmsName` below.
    // `idleFirePose` is the same sweep this loop used to spell out inline, plus
    // the one payload it left out: `tracerMesh`, the baked streak template. It
    // is a real mesh parked on the barrel, and `GunFire.collect` hides it — so
    // it went dark the moment anybody climbed in and drew from the first frame
    // of the level on every gun nobody had touched yet. Fifteen of them on
    // Battle of Britain, four Spitfires and eleven Brownings.
    idleFirePose(level.currentRoot);
    // The bundles among them that the engine runs by itself (a track's dust,
    // a chimney's smoke) stay dark as nodes and are played from the effect
    // library where they hang (`ambient-effects.js`).
    page.effects?.ambient?.adoptLevel(level.currentRoot);
    // And the opposite payload shown: the rounds a rack carries in view
    // (`loaded-rounds.js`), full on every vehicle nobody has fired yet.
    restoreLoadedRounds(level.currentRoot);
    level.currentRoot.traverse(obj => {
      const blur = obj.userData?.propellerBlur;
      if (blur) {
        const key = bareFireArmsName(blur.blurred);
        const blurred = obj.children.find(child => bareFireArmsName(child.name) === key);
        if (blurred) blurred.visible = false;
      }
    });
    page.scene.add(level.currentRoot);
    // The flags, and the level's always-on rotators — windmills, watermills,
    // radar dishes — which the extractor bakes as `ambient`/`ambient.N`.
    // `spin*` is deliberately NOT played: that is throttle-gated rotation, and
    // a parked aircraft's propeller is stationary in the game. The one aircraft
    // that should turn is the flown one, whose propeller `advancePropeller` in
    // flight.js already accumulates from its rate axes — playing the baked clip
    // here as well would drive it twice.
    level.flagMixer = null;
    const ambient = (gltf.animations || [])
      .filter(c => !/^spin(\.\d+)?$/.test(c.name))
      // The glb bakes a flag's cloth clip for every mode's pole, and
      // `pruneToMode` has just detached the ones this mode does not fly. A
      // track whose node has gone is a `THREE.PropertyBinding: No target node
      // found` warning per bone per frame's worth of setup — 88 of them on
      // Wake's Conquest layer alone — so the tracks are dropped here, the same
      // test three itself applies when it gives up on one.
      .map(clip => {
        const live = clip.tracks.filter(track => THREE.PropertyBinding.findNode(
          level.currentRoot, THREE.PropertyBinding.parseTrackName(track.name).nodeName));
        if (live.length === clip.tracks.length) return clip;
        if (!live.length) return null;
        const trimmed = clip.clone();
        trimmed.tracks = live;
        return trimmed;
      })
      .filter(Boolean);
    level.levelClips = ambient;
    if (ambient.length) {
      level.flagMixer = new THREE.AnimationMixer(level.currentRoot);
      for (const clip of ambient) {
        const action = level.flagMixer.clipAction(clip);
        // The engine gives each flag a random start phase so a row of them does
        // not beat in unison; `randomStartPitch` in `flag.ssc` does the same for
        // the sound. Without it five flags on one map flap as one object.
        action.time = Math.random() * clip.duration;
        action.play();
      }
    }
    const dir = entry.glb.replace(/\/[^/]+$/, '');
    level.currentDir = dir;
    // A level's alternative paths answer every texture the client loads
    // while it is up (ledger LOAD-3), and the page keeps what it loaded for
    // the level before: the soldier's body and canopy, the arms, the rounds
    // held for a remote player. They take this level's paint now, or their
    // own back (`level-skin.js`). The new root's own bake painted it.
    repaintPage([...page.scene.children.filter(child => child !== level.currentRoot),
      page.vmScene]);
    // OPTIONS > VIDEO's LIGHTMAPS (ledger VID-4): unticked, the client draws
    // a lightmapped mesh by its lit path, as here a mesh the pass leaves
    // alone is shaded like the rest. Read once a level, when it is built.
    level.lightmapsBuilt = page.videoLightmaps?.() !== false;
    if (level.lightmapsBuilt) shading.bindLightmaps(level.currentRoot, dir);
    shading.unlightTerrain(level.currentRoot);
    shading.bindTerrainDetail(level.currentRoot, dir);
    sky.setupSky(level.currentRoot, dir);
    // Before setupWater and bindDynamicShading: both read `levelEnvCube`.
    sky.setupEnvCube(dir);
    flare.setupLensFlare(dir);
    level.combatArea = null;
    // The world is the simulation core of frame() from here: built from the
    // level data in hand (the collider lands a few lines down via buildCollider,
    // the parked hulls via setupVehicleBodies), fed the local player's input
    // per frame, and stepped at the engine's fixed 30 Hz (world.js, the tick
    // law in its header). The page keeps the scene graph, the cameras, the HUD,
    // the audio, the deploy flow and the effects; the world owns nothing that
    // paints. `level.combatArea` and `level.vehicleDamage` below are aliases of
    // the world's instances, so every HUD feed, console hook and debug readout
    // that always reached them reaches them still.
    level.world = new World({
      extras: level.extras,
      guns: page.guns,
      groundHeight: terrain.groundHeight,
      fireStates: page.fireStates,
      onCrash: page.onCrashDamage,
      isWrecked: owner => {
        const visual = page.damageVisuals.get(owner);
        return !!(visual?.wrecked || visual?.removed);
      },
      // Per tick, with every piece of the tick final: every seat's world
      // position into its occupant's record (a rider senses from his seat, the
      // combat area finds a bare gun's gunner there), then the one snapshot per
      // tick render interpolation needs (the render-interpolation block, beside
      // `footLookPending`).
      onTick: () => {
        page.vehicles.publishSeatPositions(page.seatWorldPos);
        page.capturePresentationTick();
      },
    });
    // A fresh level: none of the old one's nodes or poses survive it.
    page.rebuildVehicleInterp();
    level.combatArea = level.world.combatArea;
    level.vehicleDamage = level.world.vehicleDamage;
    // Bot visuals: create the root group now that `scene` exists.
    page.ensureBotRoot();
    // Bots spawn on the player's team. The call waits for `buildCollider`
    // below: `spawnBotsForLevel` builds the nav grid from `world.collider` and
    // `pickSpawn` runs its spawn-safety probes against it, and both are empty
    // before the collider lands — which is what left the grid all `-2` (no
    // terrain) and every bot with no path.
    sky.setupWater(level.currentRoot, dir);
    page.setupSounds(level.extras, dir);
    page.loadMapArt(dir);
    // A map held open across a level switch would be showing the old level.
    page.toggleFullMap(false);
    page.fullmapName.textContent = level.extras.level || entry.name;
    const cps = (level.extras.controlPoints || []).length;
    page.fullmapMeta.textContent = cps
      ? `${cps} control point${cps === 1 ? '' : 's'} · ${(level.extras.soldierSpawns || []).length} spawns`
      : '';
    // After the baked paths and the sky/water shaders have claimed their
    // meshes, everything still on a lit glTF material is the engine's
    // fixed-function path: vehicles and non-lightmapped statics.
    shading.bindDynamicShading(level.currentRoot);
    shading.bindAlphaLod(level.currentRoot);
    shading.bindTextureFade(level.currentRoot);
    sky.applyLighting();
    if (level.extras.sunDirection) {
      // The sun light points along -sunLightDirectionVec toward the origin.
      page.sun.position.set(
        level.extras.sunDirection[0] * -400,
        level.extras.sunDirection[1] * 400,
        level.extras.sunDirection[2] * -400,
      );
    }
    // A ship's landing craft are spawned objects of their own in the engine.
    const craft = detachSpawnedCraft(level.currentRoot, { clone: skeletonClone });
    if (craft.length) console.log(`[vehicles] ${craft.length} held or launched craft split from their hosts`);
    // An arm that carries a held craft (FH's flying spawn) turns with the
    // world's ticks, not with the mixer's frames (`held-arm.js`).
    takeArmsOffMixer(level.flagMixer, level.levelClips, level.currentRoot,
      craft.map(node => spawnHoldOf(node)?.host).filter(Boolean));
    statics.indexScene(level.currentRoot);
    terrain.collectTerrain(level.currentRoot);
    // The repeated statics into batches (level-batching.js): after
    // `indexScene` has tagged, lifted and frozen them and the terrain pass
    // has read the scene, before anything reads the cull list.
    if (!levelQuery.has('nobatch')) {
      const report = statics.batchStatics(level.currentRoot, shading, { minShare: Number(levelQuery.get('batch')) || 10 });
      if (report) {
        console.log(`[batch] ${report.placements} placements, ${report.instances} instances in ${report.batches} batches `
          + `(${report.groups} materials); skipped ${JSON.stringify(report.skipped)}`);
      }
    }
    if (levelQuery.has('shots')) window.__batching = () => statics.batching?.report() ?? null;
    // Leaf sprites face the camera and each tree past its billboardDistance
    // becomes the engine's pre-rendered card (`tree-foliage.js`). After the
    // material passes above, which rebuild materials, and after `indexScene`
    // froze the statics.
    bindTreeFoliage(level.currentRoot, {
      scene: page.scene, mapsBase: page.MAPS_BASE, bust: page.bust, texLoader: page.texLoader,
      maxAnisotropy: page.renderer.capabilities.getMaxAnisotropy(),
    }).then(r => console.log(`trees: ${r.trees} placed, ${r.sprites} sprite parts, ${r.impostors} billboards`));
    // A fresh extract starts every pole in its authored colours; a capture
    // rewrites cloth UVs in place, so seed the cache the swap reads (the
    // geometry's own baked cell) before anything can take a point.
    // A level baked with per-team cloths (`flag-cloth-teams.js`) draws only the
    // starting owner's; the rest leave the frame and the cull set until a
    // capture names their team.
    armTeamCloths(level.currentRoot, statics.cull, statics.flattenCull);
    level.currentRoot.traverse(obj => {
      if (obj.userData?.kind === 'flagCloth') {
        const uv = obj.geometry?.getAttribute('uv');
        if (uv && !obj.geometry.userData.flagUvCell) {
          obj.geometry.userData.flagUvCell = page.unitRectOf(uv);
        }
      }
    });
    // Both tables are small (damage.json 154 KB shared across every level,
    // materials.png a couple of KB) and both are needed before the first shot,
    // not before the first frame.
    // The level's baked search maps too (`pathfinding/`, under a megabyte a
    // level), which the bots' nav maps are taken from (`nav-baked.js`), on a
    // page that spawns bots. Nothing else reads them: a replay, a room and a
    // level opened without bots leave them on the server, and the load waits
    // on none of their files (one stalled a replay's load for 45 s,
    // 2026-12-06).
    // And the whole heightmap (`terrain/heightmap.png`, tens to hundreds of KB),
    // which the collider stands on where the bake drew no tile.
    const botMaps = page.spawnsBots !== false;
    await stage(botMaps ? 'the ground, the damage tables and the bots\' maps' : 'the ground and the damage tables');
    const [terrainMaterials, damageTables, collisionMeshes, searchMaps, heightmap] = await Promise.all([
      terrain.loadTerrainMaterials(dir), terrain.loadDamageTables(dir),
      // With the scene: what of the tree's whole collision file its bodies
      // need and the level's own share lacks is in before any is built.
      page.loadCollisionMeshes(dir, level.currentRoot),
      botMaps ? terrain.loadSearchMaps(dir) : null, terrain.loadHeightmap(dir),
    ]);
    if (level.extras) {
      Object.defineProperty(level.extras, 'bakedSearchMaps',
        { value: searchMaps, configurable: true, writable: true, enumerable: false });
    }
    terrain.setTables(terrainMaterials, damageTables, heightmap);
    await stage('building the collision');
    const collision = terrain.buildCollider(level.currentRoot, { collisionMeshes });
    // The statics' shade from the ground under them (ledger DL-10): after the
    // collider, whose height it asks, and never in the way of the load.
    shading.bindTerrainShade(level.currentRoot, dir, terrain.groundHeight)
      .catch(err => console.warn('[shade]', err?.message || err));
    // The collider wraps past the edge and its seam strip is the stitched one
    // (heightfield.js), so the order does not matter; after it, as the copies
    // want the shaded materials.
    edge.setup(level.currentRoot);
    // After the collider: a body is keyed by the owner id the index handed out.
    page.setupVehicleBodies();
    // The depots work from the level's first tick, on bots and on empty hulls
    // (SUP-19), not from the local player's first step on foot, which is
    // where `soldier-view.js` collects them again. After the collider, which
    // settles and floats the hulls a depot can ride.
    level.world.setSupplyDepots(collectSupplyDepots(level.currentRoot));
    // Now that the collider exists, spawn the bots so their nav grid and spawn
    // probes see it.
    stage('placing the soldiers');
    page.spawnBotsForLevel();
    // A new level means a new scene graph (the hulls' instances went with the
    // old one, above), and so are every cached door.
    page.forgetSoldier();
    // A new level starts the flag choice over; without this the rebuilt select
    // would keep the old map's index through `buildSpawnFlags`.
    page.forgetFlagChoice();
    page.forgetEntryPoints();
    // Joining is the spawn screen, not an instant teleport — clear a leftover
    // on-foot tick from the previous level so openDeploy owns the join. The
    // seat went above (`leavePilot`), so the join is the briefing's READY ->
    // `openDeploy`, never a seat picked for the player.
    page.leaveOnFoot();
    // A level's load sets its own view distance again (VID-6): a
    // `game.viewDistance` typed on the last level is gone.
    sky.viewOverride = null;
    sky.applyFar();
    stage('the sky and the fog');
    if (!sky.skyRoot) await sky.loadSky(entry);
    sky.applyFog();
    // A page opened on a recording never draws the level's parked vehicles:
    // they go now (map.html `releaseParkedAtLoad`), after the collider and the
    // bodies have read them and before the warm-up compiles their materials
    // and uploads their textures. Before remaster's shadows too: what is let
    // go is then never merged into a shadow proxy or held as an instance of
    // the shadow batch.
    page.releaseParkedAtLoad?.();
    // Remaster mode (features/remaster-browser): its own sky, sun, fog and
    // shadows over the level just built.
    remasterHooks.scene?.levelLoaded(level.extras, level.currentRoot);
    page.placeCamera();
    wireframe(page.optWire.checked);
    statics.applyVisibility();
    // The fog is up, so the programs this links are the ones the frame wants.
    timing.warmStart = performance.now();
    await stage('the effects: smoke, fire and blasts');
    Promise.resolve(page.loadEffectLibrary())
      .then(library => {
        return stage('compiling the shaders').then(() => warm.warmLevel(library));
      })
      .then(() => {
        timing.warmCompiled = performance.now();
        stage(() => {
          const left = Math.max(0, tex.total - tex.loaded);
          return left ? `the last textures, ${left} to go` : 'the last textures';
        });
        return textureQueueDrained();
      })
      .finally(() => {
        timing.warmResolved = performance.now();
        settleLevelWarmup(timing);
      });

    const t = level.extras.terrain || {};
    const o = level.extras.objects || {};
    // `objects` counts what the glb holds, and the glb holds every mode's
    // vehicles; what is standing in this level is what survived `pruneToMode`.
    const vehiclesHere = statics.spawnersRoot ? statics.spawnersRoot.children.length
                                      : (o.spawners || 0);
    document.getElementById('stats').innerHTML =
      `<strong>${level.extras.level || entry.name}</strong><br>` +
      `world ${level.extras.worldSize || '?'} m<br>` +
      `terrain ${t.triangles || 0} tris / ${t.tiles || 0} tiles` +
      (t.defaultTiles ? ` + ${t.defaultTiles} default` : '') +
      (t.detail ? ' + detail' : '') + `<br>` +
      `objects ${o.placed || 0} placed` +
      (vehiclesHere ? ` / ${vehiclesHere} vehicles` : '') +
      (o.lightmaps ? ` / ${o.lightmaps} lightmaps` : '') +
      (o.skipped?.length ? ` / ${o.skipped.length} skipped` : '') + `<br>` +
      `sky ${level.extras.sky ? level.extras.sky.mesh + (level.extras.sky.clouds ? ' + clouds' : '') :
          (level.extras.skybox ? 'env cubemap' : 'fog colour')} / ` +
      `water ${level.extras.water ? 'shader' : 'flat'}<br>` +
      // A level exported before the collision flip has a heightfield and a sea
      // and no hulls; saying so beats a silent half-working collider.
      `collision ${collision.statics
      ? `${collision.statics.count} tris` : 'hulls not exported'}` +
      (collision.heightfield
        ? ` / heightfield ${collision.heightfield.dim}^2 @ ${collision.heightfield.spacing} m`
        : ' / no heightfield') +
      (t.materials ? ` / ${Object.keys(t.materials.labels || {}).length} surfaces` : '');

    // The same facts into the console, because that is what a console is for:
    // the retail client fills `io::mainConsole` while it loads, which is why
    // the band in the user's capture is full-height on a session that had only
    // executed two lines. `getLines(20)` returns what the scrollback has, so a
    // console nobody has written to opens as a thin strip — in the game and
    // here alike.
    page.logToConsole(`level ${level.extras.level || entry.name} (${page.activeMod.id || 'bf1942'})`);
    page.logToConsole(`world ${level.extras.worldSize || '?'} m, ` +
                 `${t.triangles || 0} terrain tris over ${t.tiles || 0} tiles`);
    page.logToConsole(`${o.placed || 0} objects placed, ${vehiclesHere} vehicle spawners, ` +
                 `${o.lightmaps || 0} object lightmaps`);
    // The one line a player who typed a `?mode=` needs and would otherwise only
    // find in a browser console they never open.
    if (level.modeNote) page.logToConsole(level.modeNote);
    if (o.skipped?.length) page.logToConsole(`${o.skipped.length} objects skipped`);
    page.logToConsole(collision.statics
      ? `collision ${collision.statics.count} tris` + (collision.heightfield
          ? `, heightfield ${collision.heightfield.dim}^2 @ ${collision.heightfield.spacing} m`
          : ', no heightfield')
      : 'collision hulls not exported');

    // Geometry, collider and bindings are all up; only loose textures may still
    // be streaming, and the game deploys over those too.
    level.worldReady = true;
    timing.worldReady = performance.now();
    page.syncDeployReady();
    // The briefing screen's data, composed now that this level's own state is
    // in: the report's `briefing` (scene.json's `game` layer, from
    // Menu/Init.con) plus the name the game shows (maps.json's canonical
    // title, the same string the lexicon records for the level), the game
    // type, and the two sides' flags (`teamNation`, the deploy screen's own
    // answer, drawn from the hud pack with its mod overrides). The screen
    // itself goes up at `load.end()`, over the live level.
    const brief = report.briefing || {};
    const briefingFlag = team => {
      // The briefing screen's own flag: the ticket counter's sprite, not the
      // spawn screen's pole flag (icon_flag_*). That is the side's soldier's
      // own `setTicketIcon` (`mapSurfaces.ticketFlag`, HUD-11), so a mod's
      // nations fly their own art: BF1918's soldiers write `conp_Tu.tga`
      // and the mod ships no `flag_ticket_*` at all.
      const key = page.ticketFlag ? page.ticketFlag(team)
        : ((n => (n && n !== 'unknown' ? `flag_ticket_${n}` : null))(page.teamNation(team)));
      if (!key) return null;
      try {
        return `${page.hudPaths.url(`${key}.png`)}${page.bust()}`;
      } catch (_) {
        return null;
      }
    };
    const words = { ...brief, ...(page.briefingWords?.(brief) ?? {}) };
    load.briefing({
      ...brief,
      // A campaign mission's side's own words over the multiplayer trio.
      ...(page.briefingWords?.(brief) ?? {}),
      // A level whose bots are a generated layer says so under COMMENTS.
      comments: commentsWithBotCredit(words.comments, level.extras.ai),
      displayName: loading.title || level.extras.level || entry.name,
      gameType: level.extras.gameplayMode || 'Conquest',
      flags: [briefingFlag(1), briefingFlag(2)],
    });

    // Every texture this level needs has been queued by now, so a queue that is
    // already drained (or was never filled) means the load is done — texReport
    // alone would sit waiting for a callback that is not coming.
    if (tex.total - tex.baseTotal <= tex.loaded - tex.baseLoaded) {
      load.end();
      if (tex.load === load) tex.load = null;
    } else {
      texReport();
    }
  }

  page.optGameFog.addEventListener('change', sky.applyFog);
  page.optWire.addEventListener('change', e => wireframe(e.target.checked));
  page.optVehicles.addEventListener('change', statics.applyVisibility);
  page.optEntire.addEventListener('change', () => {
    sky.applyFar();
    sky.applyFog();
    statics.applyVisibility();
  });

  /** VIEW DISTANCE moved: the far plane, the fog and the statics' cull. The
   *  row's setter path calls the client's view distance setter with the
   *  level's own distance times the percentage (VID-6), so a distance typed
   *  at the console goes with it. */
  function applyViewDistance() {
    sky.viewOverride = null;
    sky.applyFar();
    sky.applyFog();
    statics.applyVisibility();
  }

  /** `game.viewDistance v` (console-commands.js): draw to `v` metres, the
   *  fog by the view distance's law (FOG-4), the statics culled at it. */
  function setConsoleViewDistance(v) {
    if (!(v > 0)) return;
    sky.viewOverride = v;
    sky.applyFar();
    sky.applyFog();
    statics.applyVisibility();
  }

  Object.assign(level, {
    DEFAULT_SURFACE_FRICTION: terrain.DEFAULT_SURFACE_FRICTION,
    applyViewDistance,
    setConsoleViewDistance,
    /** The distance the level draws to now (`game.viewDistance` reads it). */
    viewDistance: () => sky.drawDistance(),
    advanceSim,
    applyVisibility: statics.applyVisibility,
    batchingReport: () => statics.batching?.report() ?? null,
    bindDynamicShading: shading.bindDynamicShading,
    collectSupplyDepots,
    cull: statics.cull,
    deckNormal: terrain.deckNormal,
    flattenCull: statics.flattenCull,
    freezeVehicle: statics.freezeVehicle,
    getFloorAltitude: terrain.getFloorAltitude,
    groundHeight: terrain.groundHeight,
    isCollision,
    paintLensFlare: flare.paintLensFlare,
    releaseParkedVehicles: statics.releaseParkedVehicles,
    show,
    surfaceFriction: terrain.surfaceFriction,
    tagCull: statics.tagCull,
    thaw: statics.thaw,
    thawVehicle: statics.thawVehicle,
    shadeCockpit: shading.shadeCockpit,
    updateSky: () => { sky.updateSky(); edge.update(); },
    updateTextureFade: shading.updateTextureFade,
    updateAlphaLod: shading.updateAlphaLod,
    vehiclePads: {
      padOf: statics.padOf, stepVehiclePads: statics.stepVehiclePads,
      restartVehiclePads: statics.restartVehiclePads,
      // A respawned hull back under `spawners`, parked and shown.
      parkVehicle: statics.parkVehicle,
      get pads() { return statics.pads; },
      // What a round's ObjectSpawner stands up (`round-spawners.js`).
      get roundRecords() { return statics.roundRecords ?? []; },
      takeRoundNode: statics.takeRoundNode, setRoundLive: statics.setRoundLive,
      // The behaviour audit's `__standPad`: a pad's node stood up now.
      standPadNode: statics.standPadNode,
      growRoundNode: statics.growRoundNode, retagCull: statics.retagCull,
      // A room's server runs the pads (`net-room.js`): the page's stand down
      // and stand what its rows say.
      setRemoteLive: statics.setRemoteLive, vehicleSpawnActive: statics.vehicleSpawnActive,
      get remotePads() { return !!statics.remotePads; },
      set remotePads(on) { statics.remotePads = !!on; },
      // Server-authority mode draws every vehicle as the server's own entity
      // (`server-entities.js`), so NO level-placed vehicle is ever shown; the
      // one the page drives is reparented out of `spawners` and is not governed
      // by this. Set once with `remotePads` (`net-room.js`).
      get serverOwnsVehicles() { return !!statics.serverOwnsVehicles; },
      set serverOwnsVehicles(on) { statics.serverOwnsVehicles = !!on; },
    },
    vehicleSpawnActive: statics.vehicleSpawnActive,
    warmSubtree: warm.warmSubtree,
    warmups,
  });
  // What the rest of the page reads of the level's parts, read live.
  Object.defineProperties(level, {
    collider: { get: () => terrain.collider, enumerable: true },
    damageTables: { get: () => terrain.damageTables, enumerable: true },
    frozenCount: { get: () => statics.frozenCount, enumerable: true },
    mapVehicles: { get: () => statics.mapVehicles, enumerable: true },
    materialFrictionById: { get: () => terrain.materialFrictionById, enumerable: true },
    spawnersRoot: { get: () => statics.spawnersRoot, enumerable: true },
  });
  return level;
}
