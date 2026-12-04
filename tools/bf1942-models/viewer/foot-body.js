// The human's own body on foot, for the third-person views and the canopy:
// the kit's soldier with the gait families and the stance clips, the
// parachute canopy, drawn at the interpolated feet. Lifted out of map.html
// (features/vehicle-instance-refactor Part 2); `soldier-body.js` stays the
// clip rules.

import { RocketFlames, orientRocketPack, packNodeOf } from './rocket-flame.js';
import * as THREE from 'three';
import { GLTFLoader } from './glb-loader.js';
import { clone as skeletonClone } from './vendor/utils/SkeletonUtils.js';
import { rigBones, rigCapsules } from './rig-capsules.js';
import { BODY_CLIPS, BODY_DEATHS, BODY_ONCE, BODY_HIDES_WEAPON, bodyClipFamily, canopyClip, canopyPosition } from './soldier-body.js';
import { EXPLOSION_CLIPS } from './knockback.js';
import { IdleClock, bundleClips, weaponSwingClips } from './soldier-actions.js';
import { LIVE_CLIPS, bodyLowerState, liveFamily } from './remote-gait.js';
import { HandSignOverlay } from './hand-sign.js';
import { attachSoldierFace, familyFaceStates } from './soldier-face.js';
import { createSoldierDress, undress, weaponNodeOf } from './soldier-dress.js';
import { switchFamily } from './swim.js';
import { leanOnto } from './soldier-lean.js';
import { poseBases } from './pose-bases.js';
import { createPoseComposer, ungraft } from './pose-compose.js';
import { byName } from './model-file.js';
import { wearPagePaint } from './level-skin.js';
import { setSoldierMovement } from './soldier-locomotion.js';
import { CAMERA_SHAKE_FACTOR, setCameraShakeFactorGlobal } from './soldier.js';

/**
 * Built once by the page, where this code used to sit. `page` hands in
 * what it reads of the rest of the page, as getters (a binding the page
 * reassigns is read live):
 * `bindDynamicShading`, `bust`, `currentDir`, `currentKit`, `deathFamily`,
 * `deathYaw`, `deployKit`, `deployTeamId`, `footFeetCur`, `footFeetPrev`, `footView`,
 * `footView3p`, `kitLoadout`, `MODELS_BASE`, `optOnFoot`, `optPilot`,
 * `presentAlpha`, `scene`, `soldier`, `soldierDead`.
 */
export function createFootBody(page) {
  const footBodies = {};

  // --- the third-person body ---------------------------------------------------
  //
  // The local player's own soldier, drawn in the world. Until this existed the
  // page drew him as a first-person arms rig parented to the camera and nothing
  // else: every external view framed an empty point in space, and so the external
  // views were gated off.
  //
  // The assets are the pose pipeline's, and they already existed for the
  // remotes -- `<Soldier>__<Weapon>.pose.glb` is the body, head, hands and the
  // welded weapon, and the shared companion files under `poses/gaits/` carry the clips,
  // now seven locomotion families as lower/upper pairs plus the parachute's
  // eleven. `soldier-body.js` picks the family; the two halves are played at full
  // weight together because the engine runs two state machines over disjoint bone
  // sets (11 lower bones, 44 upper), which is the same reason the seat poses play
  // `seat.lower` and `seat.upper` together.
  //
  // Three placement facts, all of them read rather than chosen:
  //
  //  * `soldier.y` is the FEET (`Soldier.spawn`: "place the soldier's feet"), and
  //    a pose glb's root is the skeleton root at the same place, which is why
  //    `netcode-render.js` puts a remote's group straight at his snapshot
  //    position.
  //  * the body's own yaw is the drawn view yaw and NOTHING else. The remote
  //    renderer multiplies a remote's quaternion by a baked half turn
  //    (`SOLDIER_YAW_FLIP`) and this path must not: driven on Wake with the flip
  //    in, the chase view showed the man's FACE -- the camera sits behind him at
  //    `-forward * R` and he had been turned to meet it. The pose export's root
  //    already carries the pitch that stands the bind pose up
  //    (`quat_from_ypr(0, -90, 0)`), and the page's own forward convention,
  //    `(sin yaw, 0, cos yaw)`, is the one that rig is built in.
  //  * the canopy hangs at the soldier template's own `addTemplate Parachute`
  //    offset, which every vanilla soldier writes as `0/0.3/0` and which rides
  //    out in the canopy bundle's `extras.attach` rather than being written here.
  //
  // The rig is hidden whenever the camera is inside the man (`CVMInside`), which
  // is everywhere but under a canopy with C pressed -- drawing a head from the
  // inside is a mouthful of neck.
  const footBodyLoader = new GLTFLoader();
  footBodies.footBody = null;        // { scene, mixer, families, want, soldier, weapon }
  footBodies.footCanopy = null;      // { scene, mixer, actions, attach, want }
  footBodies.footBodyToken = 0;      // which load is still the current one
  // `window.__footBodyHide(true)`: keep the body and the canopy out of the frame
  // so a headless check can read the same pixels with and without them.
  footBodies.footBodyForceHidden = false;
  /** Keep the body and the canopy out of the frame (`__footBodyHide`). */
  footBodies.forceHide = on => {
    footBodies.footBodyForceHidden = !!on;
    if (footBodies.footBody) footBodies.footBody.scene.visible = footBodies.footBody.scene.visible && !on;
    if (footBodies.footCanopy) footBodies.footCanopy.scene.visible = footBodies.footCanopy.scene.visible && !on;
    return footBodies.footBodyForceHidden;
  };
  const footBodyCache = new Map();
  const footBundleCache = new Map();
  /** Where a pose comes from: the split tree's recipe + rig + weapon when the
   *  tree has them, the monolithic `.pose.glb` when it does not
   *  (`pose-compose.js`). One composer per module is cheap — the rigs and the
   *  weapons are cached across the whole page — so this is not shared. */
  const footPoses = createPoseComposer({
    loader: footBodyLoader,
    modelsBase: () => page.MODELS_BASE,
    bust: () => page.bust(),
    shade: node => page.bindDynamicShading(node),
  });
  footBodies.footPoses = footPoses;
  footBodies.footGaitsManifest = null;
  /** `gaits.json`'s `soldierBody` -- the hit capsules and the corpse time --
   *  once the manifest is in; null before, and on a tree that predates it. */
  footBodies.soldierBody = null;
  const footBodyQuat = new THREE.Quaternion();
  const footBodyEuler = new THREE.Euler(0, 0, 0, 'YXZ');

  /** The model root whose `gaits.json` answered: its bundles are read from
   *  the same root (`footBundle`, the canopy). */
  footBodies.gaitsBase = null;

  /** The tree's `Soldier.*` globals (`soldierBody.movement`, ledger
   *  PHY-40..PHY-43 and CS-6): the speed tables every soldier walks by, the
   *  bots' as well as the human's, and the lower-body bob's factor. A tree
   *  that writes none (vanilla) runs the engine's own. */
  function applySoldierMovement(body) {
    const movement = body?.movement ?? null;
    setSoldierMovement(movement);
    setCameraShakeFactorGlobal(movement?.cameraShakeFactor ?? CAMERA_SHAKE_FACTOR);
  }

  function footGaits() {
    if (!footBodies.footGaitsManifest) {
      // The mod's own gait tree, then vanilla's (`pose-bases.js`): a mod
      // extracted before its tree carried bundles still walks.
      footBodies.footGaitsManifest = (async () => {
        for (const base of poseBases(page.MODELS_BASE)) {
          try {
            const r = await fetch(`${base}/poses/gaits/gaits.json${page.bust()}`);
            if (!r.ok) continue;
            const json = await r.json();
            footBodies.gaitsBase = base;
            footBodies.soldierBody = json?.soldierBody ?? null;
            applySoldierMovement(footBodies.soldierBody);
            return json;
          } catch { /* the next root */ }
        }
        return null;
      })();
    }
    return footBodies.footGaitsManifest;
  }

  /** One shared clip file's animations, by its path relative to `poses/`.
   *  Each clip carries its state as `clip.userData` (`soldier-actions.js`
   *  `bundleClips`: the rate, loop, morph factor and follow-on state the
   *  bundle's `extras.states` gives it), so whoever binds the clip has it. */
  function footBundle(relative) {
    if (!relative) return Promise.resolve([]);
    if (!footBundleCache.has(relative)) {
      footBundleCache.set(relative, footBodyLoader
        .loadAsync(`${footBodies.gaitsBase ?? page.MODELS_BASE}/poses/${relative}${page.bust()}`)
        .then(bundleClips, () => []));
    }
    return footBundleCache.get(relative);
  }

  /** `gaits.json` `stateMachine`: the torso transitions with no clip of their
   *  own, and the weapons whose rate differs from their grip's bake. Null on a
   *  tree that predates it. */
  async function footStateMachine() {
    return (await footGaits())?.stateMachine ?? null;
  }

  /** `gaits.json` `triggerShakes`: the soldier's camera-shake trigger
   *  states (`CstHitShake` -> `HitShake`, ...) with the tree's own shake
   *  blocks (`extract_pose.py` `trigger_shakes`). Null on a tree that
   *  predates them, and a view then shakes for none of them. */
  async function footTriggerShakes() {
    return (await footGaits())?.triggerShakes ?? null;
  }

  /** Every clip the body can play: the grip's upper half, the shared lower half,
   *  and the parachute bundle. A bundle that is not in the tree contributes
   *  nothing and `soldier-body.js`'s chains fall back past it. */
  async function footBodyClips(weapon) {
    const manifest = await footGaits();
    if (!manifest) return [];
    // A blast's knockback (`knockback.js`), from `DieHit/`: this body's own
    // (`syncFootBody`), the bots' and a replay's. Asked for now so its fetch
    // runs beside the others rather than after them.
    const blastLoad = footBundle(manifest.explosion);
    // Case-blind (`byName`): FHSW's kits say `Mp40`, its gaits `MP40`.
    const grip = byName(manifest.weaponGrip, weapon) ?? weapon;
    let upper = await footBundle(byName(manifest.grips, grip));
    if (!upper.length && manifest.grips?.Colt) {
      // The same fallback the remote renderer takes: a weapon whose grip has no
      // bundle borrows the pistol's rather than sliding along unanimated.
      upper = await footBundle(manifest.grips.Colt);
    }
    // The swing or thrust this weapon plays where its grip's bake is another
    // weapon's (`weaponSwingClips`).
    upper = weaponSwingClips(upper, weapon, byName(manifest.stateMachine?.weaponSpeeds, weapon));
    const lower = await footBundle(manifest.lower);
    const chute = await footBundle(manifest.parachute);
    // The swim bundle is weapon-independent like the parachute's -- every swim
    // state names a clip under `animations/3P_NoWeapon/`, because every one of them
    // declares `c_AsmHideWeapon`.
    const swim = await footBundle(manifest.swim);
    // The deaths, weapon-independent too: `DieHit/LowerBody/`,
    // `DieHit/3p/EmptyHands/` and `Vehicle/`.
    const die = await footBundle(manifest.die);
    // The torso's flinch when he is hurt and lives (`Ub_HitChestStand` and
    // its kin, `SoldierActions.hit`), from `DieHit/3P/EmptyHands/` too. A
    // tree baked before `gaits/hit.gait.glb` has no key, and the torso then
    // keeps its aim through a hit.
    const hit = await footBundle(manifest.hit);
    // The hand signs a shout plays (`hand-sign.js`, RADIO-3), from
    // `gaits/handsign.gait.glb`; a tree baked before it has no key and its
    // soldiers shout with their arms still.
    const signs = await footBundle(manifest.handsign);
    // The ladder's states (`gaits/climb.gait.glb`, `ladder-climb.js`
    // `isClimbState`), weapon-free like the swim's; a tree baked before it has
    // no key, and a climber is drawn standing.
    const climb = await footBundle(manifest.climb);
    const blast = await blastLoad;
    return [...lower, ...upper, ...chute, ...swim, ...die, ...hit, ...signs, ...climb, ...blast];
  }

  /** The death bundle's clips (`gaits/die.gait.glb`), for a body that is not
   *  this one -- the human's seat, whose slump is `Ub_DieInVehicle`. */
  async function dieClips() {
    const manifest = await footGaits();
    return footBundle(manifest?.die);
  }

  function footPosePair(soldierName, weapon, statesFrom = null) {
    return footPoses.pose(soldierName, weapon, statesFrom);
  }

  function footCanopyAsset() {
    if (!footBodyCache.has('__canopy')) {
      footBodyCache.set('__canopy', footGaits().then(manifest => {
        if (!manifest?.canopy) return null;
        return footBodyLoader
          .loadAsync(`${footBodies.gaitsBase ?? page.MODELS_BASE}/poses/${manifest.canopy}${page.bust()}`)
          .then(async gltf => {
            gltf.scene.traverse(obj => {
              if (obj.isSkinnedMesh) obj.frustumCulled = false;
            });
            // The level's paint over the canopy (`level-skin.js`), on the
            // materials every soldier's copy shares.
            await wearPagePaint(gltf.scene);
            // Document-level extras land on `gltf.userData`, the same place the
            // arms rig reads its armoury block from.
            const doc = (Object.keys(gltf.userData ?? {}).length
              ? gltf.userData : null) ?? gltf.parser?.json?.extras ?? {};
            const attach = doc.attach ?? manifest.canopyAttach;
            return {
              scene: gltf.scene,
              animations: gltf.animations ?? [],
              // The `Parachute` child's own `setPosition`, read out of the
              // bundle. The literal is the last resort: every vanilla soldier
              // writes `0/0.3/0`, and a tree published before the bundle carried
              // the offset has nothing else to say.
              attach: (Array.isArray(attach) && attach.length === 3)
                ? attach : [0, 0.3, 0],
            };
          }, () => null);
      }, () => null));
    }
    return footBodyCache.get('__canopy');
  }

  /** One mixer over the pose rig, with an action per half per family. Actions are
   *  parked at weight 0 and switched by `syncFootBody`, the same discipline the
   *  remote renderer uses; a one-shot (`BODY_ONCE`: the four `c_AsmPlayOnce`
   *  parachute states) clamps at its last frame instead of looping, and the
   *  engine's own `addTransitionWhenDone` — which `parachute.js` already runs —
   *  is what moves it on. */
  function buildFootBodyRig(scene, clips, weapon = null) {
    const mixer = new THREE.AnimationMixer(scene);
    const action = (name, once) => {
      const clip = THREE.AnimationClip.findByName(clips, name);
      if (!clip) return null;
      const a = mixer.clipAction(clip);
      if (once) { a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; }
      else a.setLoop(THREE.LoopRepeat, Infinity);
      a.play();
      a.setEffectiveWeight(0);
      a.paused = true;
      return a;
    };
    const families = {};
    for (const [family, spec] of Object.entries(BODY_CLIPS)) {
      const once = BODY_ONCE.has(family);
      const lower = action(spec.lower, once);
      const upper = action(spec.upper, once);
      // A family counts only when both halves resolved, which is the pose
      // pipeline's own rule: half a body is worse than the family before it.
      if (lower && upper) families[family] = [lower, upper];
    }
    // A blast's states (`knockback.js`), by `blastFamily`'s key: the two
    // flights loop (`c_AsmLooping`), the landings, bounces and get-ups play
    // once and hold, and `Knockback`'s own clocks move him on.
    for (const [family, spec] of Object.entries(EXPLOSION_CLIPS)) {
      const once = family !== 'flyForward' && family !== 'flyBackward';
      const lower = action(spec.lower, once);
      const upper = action(spec.upper, once);
      if (lower && upper) families[blastFamily(family)] = [lower, upper];
    }
    // A live body's own lower states (`remote-gait.js` `LIVE_CLIPS`): the
    // jumps, the backward run, the turn on the spot and the relaxed stand,
    // each a pair like any family. A turn's torso is the standing aim's own
    // action, shared with `stand` (`switchFamily` knows a shared half).
    for (const [family, spec] of Object.entries(LIVE_CLIPS)) {
      const lower = action(spec.lower, !!spec.lowerOnce);
      const upper = action(spec.upper, !!spec.upperOnce);
      if (lower && upper) families[family] = [lower, upper];
    }
    // The alternate fire's thrust (`Ub_AltFire`, `Ub_LieAltFire`: the grip
    // bundle's, `extract_pose.py` `ALT_ACTIONS`), a one-shot over the torso
    // only. Null for a grip with none.
    const stabs = { stand: action('Ub_AltFire', true), prone: action('Ub_LieAltFire', true) };
    // A knife's own swing (`Ub_Fire`, `Ub_LieFire` where the bundle bakes
    // them from the fire hub's first swing, `SWING_ACTIONS`): the clip names
    // the weapons whose hub hands to a swing the game has, and only those
    // swing. A gun's fire carries no such list and is not played here.
    const held = String(weapon ?? '').toLowerCase();
    const swing = name => {
      const only = THREE.AnimationClip.findByName(clips, name)?.userData?.weapons;
      return Array.isArray(only) && only.some(w => String(w).toLowerCase() === held)
        ? action(name, true) : null;
    };
    const swings = { stand: swing('Ub_Fire'), prone: swing('Ub_LieFire') };
    // A gun's own fire and its magazine change, for the chase view on foot
    // (`features/soldier-third-person-camera`): the grip bundle's `Ub_Fire` /
    // `Ub_LieFire` where it names no weapons (a knife's swing does, and is
    // `swings` above), and `Ub_StandReload` / `Ub_LieReload`, the two states
    // `soldier-actions.js` `reload` plays on a bot. The engine declares no
    // crouched fire or reload state, so a crouched man plays the standing one.
    const gun = name => {
      const clip = THREE.AnimationClip.findByName(clips, name);
      return clip && !Array.isArray(clip.userData?.weapons) ? action(name, true) : null;
    };
    const fires = { stand: gun('Ub_Fire'), prone: gun('Ub_LieFire') };
    const reloads = { stand: action('Ub_StandReload', true), prone: action('Ub_LieReload', true) };
    // The draw (`Ub_<Pose>RaiseWeapon<W>`, set by name on an item change)
    // and the torso's idle fidgets (`Ub_Idle<W>1..3`, `Ub_CrouchIdle<W>1..3`;
    // a clip lists the weapons of the grip that have one, `IDLE_ACTIONS`).
    const listed = name => {
      const only = THREE.AnimationClip.findByName(clips, name)?.userData?.weapons;
      return !Array.isArray(only) || only.some(w => String(w).toLowerCase() === held)
        ? action(name, true) : null;
    };
    const draws = { stand: action('Ub_StandRaiseWeapon', true),
                    crouch: action('Ub_CrouchRaiseWeapon', true),
                    prone: action('Ub_LieRaiseWeapon', true) };
    const idles = { stand: [1, 2, 3].map(n => listed(`Ub_Idle${n}`)),
                    crouch: [1, 2, 3].map(n => listed(`Ub_CrouchIdle${n}`)) };
    const sign = new HandSignOverlay(clips, name => THREE.PropertyBinding.findNode(scene, name));
    return { mixer, families, stabs, swings, fires, reloads, draws, idles, sign };
  }

  /**
   * The weapon's alternate fire went off (`hand-fire.js` `stepAltFire`): the
   * torso thrusts, over whatever the legs are doing, for the clip's length.
   * The engine's state cuts in (`setMorphFactor 10000`) and hands back to the
   * pose. False when this body's grip has no such clip, or he is not drawn
   * holding a weapon. `kind` 'swing' is a knife's primary fire instead
   * (`beginHandFire`), from `swings`.
   */
  function stabFootBody(kind = 'alt', idle = null) {
    const body = footBodies.footBody;
    if (!body || page.soldierDead || BODY_HIDES_WEAPON.has(body.want)) return false;
    // 'fire' is a gun's round, 'reload' its magazine change (`fires`,
    // `reloads` above). A round fired while the last one's torso is still
    // playing leaves it running, so an automatic's burst reads as one recoil
    // rather than restarting the clip ten times a second.
    const set = kind === 'swing' ? body.swings
      : kind === 'fire' ? body.fires
        : kind === 'reload' ? body.reloads : body.stabs;
    const stance = page.soldier?.stance;
    // The draw has a state per pose; an idle fidget is handed in whole.
    const action = kind === 'draw' ? body.draws?.[stance === 'prone' ? 'prone' : stance === 'crouch' ? 'crouch' : 'stand']
      : kind === 'idle' ? idle
        : set?.[stance === 'prone' ? 'prone' : 'stand'];
    if (!action) return false;
    if (kind === 'fire' && body.stab?.action === action && body.stab.left > 0) return true;
    // A reload is not cut short by the round that emptied the magazine.
    if (kind === 'fire' && body.stab?.kind === 'reload' && body.stab.left > 0) return false;
    if (body.stab) body.stab.action.setEffectiveWeight(0);
    action.reset();
    action.paused = false;
    action.setEffectiveWeight(1);
    action.play();
    body.stab = { action, kind, left: action.getClip().duration };
    return true;
  }

  /** The thrust's frame: the family's torso is out while it plays, and back
   *  when the clip is over or the body leaves the aim (a death, a blast, the
   *  water). After the family switch, which sets every weight itself. */
  function stepFootStab(body, dt, want, interrupted) {
    const stab = body.stab;
    if (!stab) return;
    stab.left -= dt;
    const torso = body.families[want]?.[1];
    if (stab.left <= 0 || interrupted) {
      stab.action.setEffectiveWeight(0);
      stab.action.paused = true;
      torso?.setEffectiveWeight(1);
      body.stab = null;
    } else {
      torso?.setEffectiveWeight(0);
    }
  }

  /** The rig's key for an explosion state, kept apart from `BODY_CLIPS`'. */
  function blastFamily(family) { return `blast.${family}`; }

  function disposeFootBodyScene(root) {
    // The kit's worn parts are clones of the dresser's cache, sharing its
    // geometry and textures with every other wearer: off first, then free
    // only what is the figure's own. The grafted weapon is the same story --
    // its meshes and materials belong to the page's cached weapon glb.
    undress(root);
    ungraft(root);
    // The figure is the same story again. What a `skeletonClone` owns is its
    // skeleton (one per source skin, bone texture and all); its geometry is
    // the cached pose's, and its materials' textures too (the page's shading
    // makes each body new materials over the cache's maps), shared with every
    // other body cloned from the pose. The materials hold no GPU memory, only
    // a program the next body asks for again. Freeing them freed what every
    // other soldier was still drawing with: a round replay lets every body go
    // at a seek, and the frames after it uploaded 150 textures and 700 buffers
    // again and linked a program (60-80 ms frames against 21-26 ms,
    // features/replay-performance); in play each corpse did it as it went.
    root.traverse(obj => obj.skeleton?.dispose?.());
  }

  function disposeFootBody() {
    for (const held of [footBodies.footBody, footBodies.footCanopy]) {
      if (!held) continue;
      if (held.mixer) {
        held.mixer.stopAllAction();
        held.mixer.uncacheRoot(held.mixer.getRoot());
      }
      page.scene.remove(held.scene);
      // The scenes are `skeletonClone`s of a cached original, so their GPU
      // resources are their own and the cache's stay for the next life.
      disposeFootBodyScene(held.scene);
    }
    footBodies.footBody = null;
    footBodies.footCanopy = null;
  }

  // What the soldiers the page draws wear (`soldier-dress.js`): one dresser,
  // one cache of kit parts, for this body and the bots' and the seats'.
  footBodies.soldierDress = createSoldierDress({
    loader: footBodyLoader,
    bases: () => [...new Set([page.MODELS_BASE, 'models'])],
    bust: () => page.bust(),
    shade: node => page.bindDynamicShading(node),
    level: () => page.currentDir,
  });

  /** The kit this body wears (`kit-loadout.js` `currentKit`: the one he
   *  picked up off the ground, else the deploy row's), or null. */
  function footKit() {
    if (page.currentKit) return page.currentKit(page.deployTeamId) ?? null;
    return page.kitLoadout?.(page.deployTeamId, page.deployKit)?.kit ?? null;
  }

  /** Hang the deploy kit's parts on the body, and change them when the kit
   *  changes under a body that stays (a new kit with the same weapon). The
   *  corpse under the death cam wears them too: it is the same scene. */
  function dressFootBody() {
    const held = footBodies.footBody;
    if (!held) return;
    const kit = footKit();
    if (held.kit === kit) return;
    undress(held.scene);
    held.kit = kit;
    if (!kit) return;
    footBodies.soldierDress.dress(held.scene, kit,
      () => footBodies.footBody === held && held.kit === kit)
      .catch(err => console.warn('3P body kit:', err));
  }

  /** (Re)build the third-person body for `soldierName` holding `weapon`.
   *
   * Called wherever the weapon in hand changes, because the pose glb carries the
   * welded weapon — swapping to the knife has to change the body, not just the
   * arms rig. A repeat call for the pair already loaded is a no-op, so a respawn
   * with the same kit costs nothing. */
  async function ensureFootBody(soldierName, weapon, statesFrom = null) {
    if (!soldierName || !weapon) return null;
    // `statesFrom` is the weapon held before this one: the pose a graft (a
    // weapon the state machine never names) is drawn in (`pose-compose.js`).
    const held = footBodies.footBody;
    if (held && held.soldier === soldierName && held.weapon === weapon
        && (!held.graftOf || held.graftOf === statesFrom)) {
      // The body already holds this weapon, so a load still in flight for
      // another one is stale: without the bump it lands on the token it was
      // given and swaps the body to it. Raising the rifle and the knife again
      // in one tick left the knife in hand and the rifle on the body (FHX-15).
      ++footBodies.footBodyToken;
      dressFootBody();
      return footBodies.footBody;
    }
    const mine = ++footBodies.footBodyToken;
    const [pair, weaponClips, canopy] = await Promise.all([
      footPosePair(soldierName, weapon, statesFrom),
      footBodyClips(weapon),
      footCanopyAsset(),
    ]);
    // A graft's upper half plays the grip of the pose it wears.
    const clips = pair?.graftOf ? await footBodyClips(pair.graftOf) : weaponClips;
    if (mine !== footBodies.footBodyToken) return null;
    if (!pair) return null;
    const body = skeletonClone(pair.scene);
    page.bindDynamicShading(body);
    // Dressed before it replaces the body he has: swapped in bare, a weapon
    // change drew a bare head for the frames the helmet took to load (T-0020).
    const kit = footKit();
    if (kit) {
      try {
        await footBodies.soldierDress.dress(body, kit, () => mine === footBodies.footBodyToken);
      } catch (err) {
        console.warn('3P body kit:', err);
      }
    }
    if (mine !== footBodies.footBodyToken) { disposeFootBodyScene(body); return null; }
    disposeFootBody();
    const rig = buildFootBodyRig(body, [...pair.animations, ...clips], weapon);
    body.visible = false;
    page.scene.add(body);
    // The welded weapon, so the swim states can stow it. The pose export names
    // that subtree after the weapon template and records the name in
    // `extras.weapon`, so this is read out of the file rather than guessed.
    const weaponNode = weaponNodeOf(body, pair.weaponName ?? weapon);
    footBodies.footBody = { scene: body, mixer: rig.mixer, families: rig.families,
                 stabs: rig.stabs, swings: rig.swings, fires: rig.fires, reloads: rig.reloads, stab: null, want: null, soldier: soldierName, weapon, weaponNode, kit: null,
                 draws: rig.draws, idles: rig.idles, sign: rig.sign,
                 relax: new IdleClock(), fidget: new IdleClock(), relaxed: false,
                 graftOf: pair.graftOf ?? null };
    // Already wearing `kit`; a kit changed during the dressing is changed here.
    if (kit) footBodies.footBody.kit = kit;
    dressFootBody();
    // The item in the hands changed: the new body draws it (`Ub_<Pose>
    // RaiseWeapon<W>`, a cut, then the pose).
    if (held && held.soldier === soldierName && held.weapon !== weapon) stabFootBody('draw');
    if (canopy) {
      const chute = skeletonClone(canopy.scene);
      page.bindDynamicShading(chute);
      // The asset was painted for the level it loaded on and is kept for the
      // page; this copy wears the level it opens over (`level-skin.js`).
      void wearPagePaint(chute);
      const mixer = new THREE.AnimationMixer(chute);
      const actions = {};
      for (const clip of canopy.animations) {
        const a = mixer.clipAction(clip);
        const once = clip.name === 'open';
        if (once) { a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; }
        else a.setLoop(THREE.LoopRepeat, Infinity);
        a.play();
        a.setEffectiveWeight(0);
        a.paused = true;
        actions[clip.name] = a;
      }
      chute.visible = false;
      page.scene.add(chute);
      footBodies.footCanopy = { scene: chute, mixer, actions, attach: canopy.attach,
                     want: null };
    }
    return footBodies.footBody;
  }

  /** One display frame of the third-person body: place it, pick its clips, tick
   *  its mixers. Runs whether or not the body is on screen, so that stepping into
   *  a chase view does not catch a rig frozen where it was last visible. */
  function syncFootBody(dt) {
    if (!footBodies.footBody || !page.soldier) return;
    // Under the death cam too. The death cam parks over the corpse and pitches
    // down onto it (`DEATH_CAM.foot`), and the corpse plays the death the engine
    // chose on the blow (`soldier-death.js`, `localPlayer.deathFamily`): chest or
    // back by the round's direction, a head shot, the slow fall, the crouched
    // and prone ones, the swim and the chute's. The arms rig stays out of that
    // frame on its own (`hand-weapon.js` gates the near pass on `soldierDead`).
    // `footView3p.firstPerson` stays true while dead, and the death cam is an
    // external view whatever it says, so a corpse ignores it. A death whose
    // clips did not bind draws nobody, as before: a corpse standing to
    // attention is the thing this replaces.
    const dead = !!page.soldierDead;
    // A blast's flight and landing outrank the rest, alive or dead: his legs
    // are in the state his body's `Knockback` holds (`knockback.js`), and a
    // man the blast killed flies dead and holds the landing as his corpse.
    const thrown = page.soldier.body?.knockback?.family ?? null;
    const blastWant = thrown && footBodies.footBody.families[blastFamily(thrown)]
      ? blastFamily(thrown) : null;
    let want = blastWant ?? bodyClipFamily({
      gait: page.soldier.gait,
      stance: page.soldier.stance,
      // The pack's flight is the glide's clip under the pack's own name
      // (`rocket-pack.js` `ROCKETEERING_ALIAS`): the parachute's family.
      parachute: page.soldier.chute?.clips(dead) ?? page.soldier.rocketClips?.(dead) ?? null,
      swim: page.soldier.swimClips?.(dead) ?? null,
      death: dead ? page.deathFamily : null,
    }, family => !!footBodies.footBody.families[family]);
    const gaitWant = want;
    let reverse = false;
    if (!dead && !blastWant) {
      // The body's own lower machine over the gait (`remote-gait.js`
      // `liveFamily`): the jump, the backward run and the turn on the spot
      // as families of their own, a backward walk or crawl as its gait
      // reversed, and the relaxed stand once the idle timer has run out
      // (ANIM-6), until anything else takes the legs.
      const body = footBodies.footBody;
      const state = bodyLowerState(page.soldier.body, page.soldier.stance);
      const still = want === 'stand' && (state === 'stand' || state == null);
      if (!still) body.relaxed = false;
      else if (body.relax.step('stand', dt, 1) >= 0) body.relaxed = true;
      if (!still) body.relax.step(null, dt);
      const live = liveFamily(state, want, family => !!body.families[family], body.relaxed);
      want = live.family;
      reverse = live.reverse;
    }
    const visible = page.optOnFoot.checked && !page.optPilot.checked
      && (dead ? (BODY_DEATHS.has(want) || !!blastWant) : !page.footView3p.firstPerson)
      && !footBodies.footBodyForceHidden;
    // `soldier.y` is the feet and so is the pose rig's root; the body's yaw is
    // the soldier's plus the half turn the export bakes in. The position is this
    // frame's blend between the last two tick boundaries, the same `presentAlpha`
    // the drawn eye uses -- a raw tick position under an interpolated camera is a
    // man juddering inside his own chase view.
    const bx = page.footFeetPrev.x + (page.footFeetCur.x - page.footFeetPrev.x) * page.presentAlpha;
    const by = page.footFeetPrev.y + (page.footFeetCur.y - page.footFeetPrev.y) * page.presentAlpha;
    const bz = page.footFeetPrev.z + (page.footFeetCur.z - page.footFeetPrev.z) * page.presentAlpha;
    // ...plus a server correction still being drawn in, as the eye takes it
    // (local-look.js `footOffset`), so the man and his camera never part.
    const off = page.footOffset;
    footBodies.footBody.scene.position.set(bx + (off?.x ?? 0), by + (off?.y ?? 0), bz + (off?.z ?? 0));
    // The view angles are not blended anywhere on this path (see the
    // render-interpolation block beside `footLookPending`): the drawn view is
    // predicted forward from the pending mouse counts, and the body turns with
    // the drawn view, not with the tick's.
    // A corpse keeps the heading it fell on while the death cam's look turns.
    footBodyEuler.set(0, dead ? page.deathYaw : page.footView.yaw, 0);
    footBodyQuat.setFromEuler(footBodyEuler);
    footBodies.footBody.scene.quaternion.copy(footBodyQuat);
    // Lying on a slope, leaned onto it as the server draws him (PHY-38).
    if (!dead) leanOnto(footBodies.footBody.scene, page.soldier.body?.up);
    footBodies.footBody.scene.visible = visible;
    // `c_AsmHideWeapon`: every lower swim state declares it and
    // `BFSoldier::enableItem` obeys it (`0x082784af`), so a swimming soldier's
    // weapon is put away. The clips are from `animations/3P_NoWeapon/` and leave
    // his hands empty; the pose glb welds the rifle to the bones regardless, so
    // the renderer has to hide that subtree itself.
    if (footBodies.footBody.weaponNode) {
      // Every explosion state's legs declare `c_AsmHideWeapon` too.
      footBodies.footBody.weaponNode.visible = !BODY_HIDES_WEAPON.has(want) && !blastWant;
    }

    // The family was resolved above the visibility gate, because a corpse is
    // drawn only when its death bound. The order inside `bodyFamily` is the
    // engine's: the death, the parachute's whole-body pair, the swim's, the gait.
    // Into and out of the water the switch is the swim states' own morph
    // (`swim.js` `switchFamily`); every other switch is the cut it was.
    if (want !== footBodies.footBody.want) {
      const was = footBodies.footBody.want;
      footBodies.footBody.want = want;
      switchFamily(footBodies.footBody.families, was, want);
    }
    // A gait played backwards (`Lb_WalkBackward`: the walk's clip at -0.7).
    for (const a of footBodies.footBody.families[want] ?? []) {
      const scale = reverse ? -1 : 1;
      if (a.timeScale !== scale) a.timeScale = scale;
    }
    const stowed = dead || !!blastWant || BODY_HIDES_WEAPON.has(want);
    // The torso's idle fidget: the aim's timer, standing or crouched and
    // still, draws one of three, and this grip has a clip for some or none.
    {
      const body = footBodies.footBody;
      const key = stowed || body.stab ? null
        : gaitWant === 'stand' ? 'stand' : gaitWant === 'crouch' ? 'crouch' : null;
      const drawn = body.fidget.step(key, dt, 3);
      if (drawn >= 0) {
        if (!stabFootBody('idle', body.idles?.[key]?.[drawn] ?? null)) body.fidget.rearm();
      }
    }
    stepFootStab(footBodies.footBody, dt, want, stowed);
    footBodies.footBody.sign?.restore();
    footBodies.footBody.mixer.update(dt);
    if (stowed) footBodies.footBody.sign?.stop();
    footBodies.footBody.sign?.update(dt);
    // The player's own face, seen from a chase or death camera inside
    // retail's 5 m (`soldier-face.js`); attached on the body's first frame.
    {
      const body = footBodies.footBody;
      if (body.face === undefined) body.face = attachSoldierFace(body.scene, body.soldier, page.faceId?.() ?? 'player');
      if (body.face) {
        const [lower, upper] = familyFaceStates(want, body.stab, LIVE_CLIPS[want]);
        body.face.update(dt, lower, upper, body.weapon);
      }
    }

    // A worn rocket pack burns while the part says so (`rocket-pack.js`), on
    // the part's own node of this figure.
    if (page.soldier.pack) orientRocketPack(footBodies.footBody.scene);
    if (page.effects) {
      footBodies.rocketFlames ??= new RocketFlames(page.effects);
      const burning = !dead && !!page.soldier.pack?.burning;
      const node = burning || footBodies.rocketFlames.flames.has('local')
        ? packNodeOf(footBodies.footBody.scene) : null;
      if (node) footBodies.rocketFlames.set('local', node, burning && visible);
      else footBodies.rocketFlames.clear('local');
    }

    if (footBodies.footCanopy) {
      const clip = canopyClip(want);
      canopyPosition(bx, by, bz, footBodies.footCanopy.attach, footBodies.footCanopy.scene.position);
      footBodies.footCanopy.scene.quaternion.copy(footBodyQuat);
      footBodies.footCanopy.scene.visible = visible && !!clip;
      if (clip !== footBodies.footCanopy.want) {
        footBodies.footCanopy.want = clip;
        for (const [name, a] of Object.entries(footBodies.footCanopy.actions)) {
          a.setEffectiveWeight(name === clip ? 1 : 0);
          if (name === clip) { a.paused = false; a.reset(); a.play(); }
        }
      }
      footBodies.footCanopy.mixer.update(dt);
    }
  }

  /** The local player shouted on foot: the hand sign on their own body, seen
   *  in the chase view (`hand-sign.js`, RADIO-3). */
  function footHandSign(sign) {
    const body = footBodies.footBody;
    if (!body?.sign || page.soldierDead) return false;
    return body.sign.play(sign);
  }

  /** The local player shouted on foot: the line's lip-sync symbols on their
   *  own face (`soldier-face.js`), where the animated head is the one drawn. */
  function footLipSync(symbols) {
    const body = footBodies.footBody;
    if (!body?.face || page.soldierDead) return false;
    return body.face.speak(symbols);
  }

  /** The human's own body's hit capsules on foot (`rig-capsules.js`), or null
   *  while it has none to offer. */
  function footCapsules() {
    const body = footBodies.footBody;
    if (!body || page.soldierDead) return null;
    return rigCapsules(body.scene, footBodies.soldierBody?.collisionBones);
  }

  /** The human's own skeleton bones on foot, for the bots' sense rays and
   *  aim (`rig-capsules.js` `rigBones`); null while no body is posed. */
  function footBones(soldier) {
    const body = footBodies.footBody;
    if (!body || page.soldierDead) return null;
    return rigBones(body.scene, soldier);
  }

  Object.assign(footBodies, {
    // The canopy asset, for the bots' and a replay's bodies too
    // (`bot-visuals.js` `syncCanopy`): one load for the page.
    canopyAsset: footCanopyAsset,
    dieClips,
    disposeFootBodyScene,
    footCapsules,
    footBones,
    ensureFootBody,
    footBodyClips,
    footBodyLoader,
    footStateMachine,
    footTriggerShakes,
    footHandSign,
    footLipSync,
    stabFootBody,
    syncFootBody,
  });
  return footBodies;
}
