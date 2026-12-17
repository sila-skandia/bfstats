// The weapon in the human's hand: what is in it (`soldierKit.handWeapon`,
// its load token, the kit's ammunition), the inventory slots and the weapon
// bar, the item gate, and the load, raise and teardown of a weapon. Lifted out
// of map.html (features/vehicle-instance-refactor Part 2) and split up after it;
// the rest is composed here from its own modules, each handed only what it
// reads:
//
//   kit-loadout.js      the kits and loadouts (the deploy row to a kit to its
//                       items, the bots' kits too); owns `loadouts.json`
//   arms-rig.js         the first-person arms rig, its near pass and the clip
//                       machine that follows the soldier's gait
//   hand-fire-sound.js  the report at the shoulder
//   demolitions.js      the engineer's pack and plunger
//   hand-fire.js        the fire loop: trigger, deviation, rounds on the bots,
//                       reload, zoom, and the page's `guns.onShot` hooks
//
// `createHandWeapon` stays the page's one entry point, and the object it
// returns (`soldierKit`) carries the same members it always did; a member
// another module owns is a read-only getter onto that module.

import { FOV_DEG as FOOT_FOV } from './soldier.js';
import { DeviationModel } from './deviation.js';
import { handAimRay, releaseFor } from './hand-aim.js';
import { KitAmmo, itemHeat } from './kit-ammo.js';
import { createKitLoadout } from './kit-loadout.js';
import { createHandFireSound } from './hand-fire-sound.js';
import { createArmsRig } from './arms-rig.js';
import { createDemolitions } from './demolitions.js';
import { createHandFire } from './hand-fire.js';
import { familiesOf } from './stance-clips.js';
import { createAlt, stopAlt } from './hand-alt-fire.js';
import { WeaponBar, ICON_SLOTS } from './weapon-bar.js';
import { applyViewShake } from './fire-shake.js';
import { ThrowCharge } from './throw-charge.js';
import { bestLoadedSlot, heldKitSlots, kitItemOrder, totalAmmo } from './kit-select.js';
import { fireCycle } from './fire-timer.js';
import { copyViewOffset } from './video-settings.js';

/**
 * Built once by the page, where this code used to sit. `page` hands in
 * what it reads of the rest of the page, as getters (a binding the page
 * reassigns is read live):
 * `aimHeld`, `aircraft`, `applyDamage`, `applyHeal`, `AUDIO_OFF`, `audioListener`, `bodyAt`, `capsulesOf`,
 * `botRoundDamage`, `bots`, `bust`, `camera`, `captured`, `car`,
 * `altQueued`, `dropAlt`, `playWorldShot`, `stabFootBody`, `clickQueued`, `currentDir`, `damageVisuals`, `deployKit`, `deployTeamId`, `dropClick`,
 * `ensureFootBody`, `fireStates`, `footAimEye`, `footView3p`, `guns`, `hemi`,
 * `isCollision`, `KITS`, `lineOfSight`, `loader`, `LOCAL_PLAYER`, `mouseInput`,
 * `MAPS_BASE`, `masterVolume`, `MODELS_BASE`, `modelSoundBuffer`,
 * `optOnFoot`, `optPilot`, `params`, `playSupplyGive`, `renderer`, `scene`,
 * `soldier`, `SOLDIER_MAX_HP_FALLBACK`, `soldierBody`, `soldierDead`, `spawnLayout`, `sun`,
 * `supplyTarget`, `teamNation`, `triggerHeld`, `vehicleAudio`, `vehicleDamage`, `vehicles`,
 * `reportPack`,
 * `warmSubtree`, `warmups`, `world`.
 */
export function createHandWeapon(page) {
  const soldierKit = {};

  /**
   * The eye the hand weapon fires from, zooms and hangs its first-person rig
   * off: the drawn camera in first person, and in the chase view on foot the
   * soldier's own eye (`soldier-view.js` `footAimEye`). A round leaves the man
   * down his view axis as `fireInCameraDof` has it (XHIT-12), never the
   * chase camera three metres behind him, and the flash shows at his gun.
   * The reload, the magazine and the trigger do not depend on the view at
   * all, which is the point: retail's reload in an outside view never
   * finishes, and this one does (`features/soldier-third-person-camera`).
   */
  function eyeCamera() {
    const eye = page.footAimEye;
    if (!eye || !page.footView3p || page.footView3p.firstPerson) return page.camera;
    if (page.soldierDead || page.optPilot?.checked) return page.camera;
    return eye;
  }
  soldierKit.eyeCamera = eyeCamera;

  // The kits and loadouts (`kit-loadout.js`): owns `_shared/loadouts.json`,
  // fetched here, at the same moment it always was.
  const loadout = createKitLoadout({
    get bust() { return page.bust; }, get currentDir() { return page.currentDir; },
    get deployKit() { return page.deployKit; },
    get deployTeamId() { return page.deployTeamId; },
    get handWeapon() { return soldierKit.handWeapon; }, get KITS() { return page.KITS; },
    get MAPS_BASE() { return page.MAPS_BASE; }, get params() { return page.params; },
    get SOLDIER_MAX_HP_FALLBACK() { return page.SOLDIER_MAX_HP_FALLBACK; },
    // The soldier templates' own numbers (`gaits.json`): the medic bag's and
    // the wrench's words (`healingPack`).
    get soldierBody() { return page.soldierBody; },
    get spawnLayout() { return page.spawnLayout; },
    get teamNation() { return page.teamNation; },
  });
  const { kitLoadout, kitSlotsFor, slotOf, soldierTemplateFor, weaponTemplateFor } = loadout;
  Object.defineProperty(soldierKit, 'loadouts', {
    get: () => loadout.loadouts, enumerable: true,
  });

  // The shot's report (`hand-fire-sound.js`): owns the manifest, the bus and
  // the Fire Loop voice.
  const sound = createHandFireSound({
    get AUDIO_OFF() { return page.AUDIO_OFF; },
    get audioListener() { return page.audioListener; }, get bust() { return page.bust; },
    get masterVolume() { return page.masterVolume; },
    get MODELS_BASE() { return page.MODELS_BASE; },
    get modelSoundBuffer() { return page.modelSoundBuffer; },
    get weaponToken() { return soldierKit.weaponToken; },
  });
  const { ensureHandFireBus, fetchHandFireSound, playHandFire, refetchHandFireSound,
          releaseHandFireLoop, setReplayFireLoop, weaponSoundsManifest } = sound;
  Object.defineProperties(soldierKit, {
    weaponSoundsIndex: { get: () => sound.weaponSoundsIndex, enumerable: true },
    handFireBus: { get: () => sound.handFireBus, enumerable: true },
    handFireLoop: { get: () => sound.handFireLoop, enumerable: true },
  });

  // The first-person arms rig (`arms-rig.js`): owns the viewmodel scene, its
  // camera and light proxies, and the arms' clip machine.
  const armsRig = createArmsRig({
    get aircraft() { return page.aircraft; },
    get bindDynamicShading() { return page.bindDynamicShading; }, get bust() { return page.bust; },
    get camera() { return eyeCamera(); }, get car() { return page.car; },
    get currentDir() { return page.currentDir; },
    get holstered() { return !!soldierKit.holstered; },
    get isCollision() { return page.isCollision; }, get loader() { return page.loader; },
    get MODELS_BASE() { return page.MODELS_BASE; }, get optPilot() { return page.optPilot; },
    get soldier() { return page.soldier; }, get warmSubtree() { return page.warmSubtree; },
    get warmups() { return page.warmups; },
    get weaponToken() { return soldierKit.weaponToken; },
  });
  const { playViewmodelClip, stanceDeployName, updateViewmodelAnimation,
          viewmodelRigFor, vmCamera, vmHemi, vmRoot, vmScene, vmSun } = armsRig;

  // The engineer's pack and plunger (`demolitions.js`): owns which pair the
  // kit carries and the gun group the plunger reaches.
  const demolitions = createDemolitions({
    get beginHandFire() { return fire.beginHandFire; }, get deployKit() { return page.deployKit; },
    get deployTeamId() { return page.deployTeamId; }, get dropClick() { return page.dropClick; },
    get guns() { return page.guns; }, get handWeapon() { return soldierKit.handWeapon; },
    get itemsLocked() { return itemsLocked; }, get kitAmmo() { return kitAmmo; },
    get kitLife() { return soldierKit.kitLife; },
    get kitLoadout() { return kitLoadout; }, get kitSide() { return loadout.kitSide; },
    get kitWeaponSlots() { return soldierKit.kitWeaponSlots; },
    get loadHandWeapon() { return loadHandWeapon; },
    get loadouts() { return loadout.loadouts; }, get optOnFoot() { return page.optOnFoot; },
    get optPilot() { return page.optPilot; },
    get selectKitWeapon() { return selectKitWeapon; },
    get showWeaponBar() { return showWeaponBar; }, get slotOf() { return slotOf; },
    get soldier() { return page.soldier; },
    get soldierTemplateFor() { return soldierTemplateFor; },
  });
  const { altFireDemolitions, fireDetonator, isDetonator, isExplosives, packAmmo, packsLeft,
          selectDetonator } = demolitions;
  Object.defineProperties(soldierKit, {
    explosivesTemplate: { get: () => demolitions.explosivesTemplate, enumerable: true },
    detonatorTemplate: { get: () => demolitions.detonatorTemplate, enumerable: true },
    thrownPackGroup: { get: () => demolitions.thrownPackGroup, enumerable: true },
  });

  soldierKit.handWeapon = null;    // { name, data, rig, group, model, ammo, ... }
  // The soldier's ammunition, per kit item, for the life of the soldier
  // (`kit-ammo.js`). The rig in hand is destroyed and rebuilt on every slot
  // switch, so the counts cannot live on it: `hw.rounds` / `hw.mags` are
  // accessors onto this kit's entry for the weapon, which a switch away and
  // back finds exactly as it was left — a pouch thrown empty stays empty
  // until a spawn (`ensureHandWeapon`'s reset) or a depot (`refillAmmo`).
  const kitAmmo = new KitAmmo();
  // A supply depot's "give ammo" call (`supplyTarget`, above): the whole kit,
  // not just the item in hand — the engine's `reloadAmmo` walks every item
  // the soldier carries. Wired here rather than where `supplyTarget` is
  // declared only because this is where the kit's ammunition first exists.
  page.supplyTarget.refillAmmo = types => {
    // `types` are the depot's ammo rows with what each gave this cycle; every
    // item takes its row's units through the engine's `FireArms::reloadAmmo`
    // (`KitAmmo.rearm`, SUP-8), the law a hull's guns go by too: spare
    // magazines back, a one-magazine pouch topped up, the loaded magazine of
    // anything else left as it is. A magazine change in progress runs on (the
    // depot never touches it); a dry `autoReload` item given a spare starts
    // its own reload (`stepDryMagazine`), and a dry Thompson still waits for
    // R. Until 2026-10-19 the box filled the loaded magazine at once and
    // cancelled the reload, rounds a relay's server never gave.
    // A soldier who is owed nothing gets nothing, and hears nothing: the depot
    // ticks every half second for as long as he stands on it.
    if (performance.now() < kitAmmo.serverSupplyUntil) return;
    if (!kitAmmo.rearm(types, page.world?.damageTables?.ammoTypes ?? null)) return;
    page.playSupplyGive();
  };
  soldierKit.weaponToken = 0;      // guards a slow load landing after a mode/map switch
  const crosshairEl = document.getElementById('crosshair');

  // --- kit rotation ------------------------------------------------------------
  //
  // The engine's soldier carries every kit item in an inventory slot and the
  // number keys raise one: 1 knife, 2 pistol, 3 primary, 4 grenade, then the
  // special items (5 medpack / binoculars / ...), each weapon's slot being its
  // own `ObjectTemplate.itemIndex` (kit.py's census). `PRIMARY_ITEM_INDEX` 3 is
  // the slot the engine selects on spawn — `weaponTemplateFor` above — and
  // these two bring the rest of the inventory: keys 1..N and the scroll wheel
  // cycle what the level's kit actually hands out, from `_shared/loadouts.json`'s
  // per-kit `weapons` list (slot, template, weapon-bar icon).

  soldierKit.kitWeaponSlots = null;  // [{ slot, weapon, icon }] for the spawned kit
  // The kit template's own item list (`KitTemplate+0x170`, `kit-select.js`):
  // its items' slots in `addTemplate` order, the order the automatic switch
  // tries them in.
  soldierKit.kitItemOrder = [];
  // Each item's magazine words, by name, as its rig brought them: what a
  // linked weapon counts and whether an item put away empty may come back.
  const raisedMagazines = new Map();
  // Each raised item's projectile template, by name: which round a disarm
  // may give back to it (`refundDisarmed`).
  const raisedProjectiles = new Map();
  // The last kit-item press, for the next input word (local-player.js): the
  // retail control map puts c_PIMenuSelect<n> on the wire, one tick a press.
  let menuPress = 0;
  soldierKit.takeMenuPress = () => { const n = menuPress; menuPress = 0; return n; };
  soldierKit.handSlot = null;        // the slot number currently in hand, or null
  /** The kit object the soldier carries, as a token every group its weapons
   *  make carries too (`group.kitLife`): a fresh one each life
   *  (`ensureHandWeapon`), the picked-up kit's on a pickup (`equipKit`). When
   *  that kit object is destroyed its weapons' rounds go with it, unexploded
   *  (`gunfire.js` `releaseRounds`, `kit-drops-page.js`). */
  soldierKit.kitLife = { kit: null };
  // The weapon-select bar: the client HUD's `Weapon` group, whose every field
  // the layout reads (`weapon-bar.js`, ledger HUD-14..HUD-17). The wheel only
  // moves its highlight; Fire commits it; an item change raises it for 1.5
  // menu-seconds, or takes it down when it was already up.
  const weaponBar = new WeaponBar();
  soldierKit.weaponBar = weaponBar;
  // The weapon-bar icon variable names, built once (rule 5: nothing per frame):
  // all ten the group registers, of which a layout draws six (FHSW eight).
  const WEAPON_ICON_VARS = Array.from({ length: ICON_SLOTS },
    (_, i) => `Weapon/Icon/WeaponIcon${i + 1}`);

  /**
   * THE ENGINE'S ITEM GATE: is there an active item at all?
   *
   * `c_AsmHideWeapon` (bit 0x2 of the LOWER animation machine's state flags) is
   * declared by all five swim states, and while it is up the engine leaves the
   * soldier with nothing in his hands. It is not a gate on the *input*: it is a
   * gate on the item, in three places, and `viewer/swim.js`'s `itemsLocked` has
   * the full derivation with addresses. The short version:
   *
   *   `BFSoldier::handleMessage`     `0x082772ac` — discards **every** message its
   *                                  jump table dispatches (6..22): Fire (6),
   *                                  AltFire (7), the MenuSelect slots (13 is
   *                                  MenuSelect4), everything.
   *   `selectBestLoadedWeapon`       `0x08273af4` — no automatic switch either.
   *   `enableItem(char)`             `0x082784b2` — nothing can be enabled.
   *
   * So every one of the page's own item verbs consults this, and none of them
   * special-cases the trigger. That is what the owner means by "locked down".
   */
  function itemsLocked() {
    return !!page.soldier?.itemsLocked;
  }

  /**
   * The kit's counts for `name`: its own entry, or, for a weapon that says
   * `setWeaponLink <itemIndex>`, the entry of the kit's item at that index
   * (`kit-ammo.js` `linked`, ledger FA-8). A link to an index the kit does
   * not fill, or to the weapon itself, is no link: `mags()` then stops at the
   * weapon's own vector.
   */
  function ammoFor(name, magazine) {
    const link = magazine?.link;
    if (Number.isInteger(link) && link >= 0) {
      const own = String(name || '').toLowerCase();
      const target = soldierKit.kitWeaponSlots?.find(
        entry => entry.slot === link && entry.weapon.toLowerCase() !== own);
      if (target) return kitAmmo.linked(target.weapon, magazine);
    }
    return kitAmmo.entry(name, magazine);
  }

  /**
   * `BFSoldier::isNotFireingOrHaveRecoil` (lnxded 0x0827eaf0), the fire half:
   * every MenuSelect is dropped while the held weapon's fire timer runs, and
   * `timeToNotAllowChange` shortens that to its own seconds after the round
   * (a K98's 0.25 s of a 2.7 s bolt cycle; ledger FA-9).
   */
  function fireHoldsItem(hw) {
    if (!hw || !(hw.cool > 0) || !hw.group) return false;
    const hold = hw.data?.magazine?.timeToNotAllowChange;
    if (!(hold >= 0)) return true;
    // `cool` started at the whole-tick cycle (`hand-fire.js` `onShot`), so
    // this is the time since the round, as `timeToFireFinished` counts it.
    const cycle = fireCycle(hw.data?.roundOfFire);
    return cycle - hw.cool < hold;
  }

  /** Raise the weapon in `slot` (1..N) — the engine's
   *  `c_PIMenuSelect<slot>` (`c_PIWeaponSelect1..6` on the MemeFile side).
   *  Selecting the slot already in hand is a no-op, like the engine's: the
   *  soldier's `enableItem` (client 0x004f9a00) returns before it tells the
   *  HUD anything, so the bar does not come up either. */
  function selectKitWeapon(slot) {
    if (!page.optOnFoot.checked || !page.soldier || page.optPilot.checked) return false;
    // `handleMessage`'s gate: a MenuSelect never reaches the dispatch while
    // `c_AsmHideWeapon` is up, so a swimmer cannot change weapon.
    if (itemsLocked()) return false;
    // And its MenuSelect cases (lnxded 0x082772ea..0x08277302) drop the press
    // while the last shot's recoil ride is still running (`recoil.js`): 20
    // ticks for a goBack weapon, 8 without. The other half of that gate is
    // the fire cycle (`fireHoldsItem`).
    if (page.soldier?.recoil?.count) return false;
    if (fireHoldsItem(soldierKit.handWeapon)) return false;
    const entry = soldierKit.kitWeaponSlots?.find(w => w.slot === slot);
    if (!entry) return false;
    // The press itself goes on the wire (the next input word's MenuSelect
    // bit), the way the retail client's control map puts it there: a real
    // server raises its own copy of the soldier's item from it.
    menuPress = slot;
    if (entry.slot === soldierKit.handSlot && !isDetonator(soldierKit.handWeapon?.name)) return true;
    // `cantSelectWhenNoAmmo 1`: `HandFireArms::enable` refuses to raise a
    // weapon with nothing in it (`kit-select.js`). For the explosives pack
    // that refusal is load-bearing: its MenuSelect4 branch, finding something
    // other than the `ExpPack` in hand, falls through to `selectItem(11)`, the
    // detonator, which is how you reach the plunger after putting all four
    // charges down. See `demolitions.js`.
    if (!enableItem(entry)) return isExplosives(entry.weapon) ? selectDetonator() : false;
    return true;
  }

  /** The item a real server has in the soldier's hands (the relay's `st`
   *  row `item`, net-room.js `keepItemWithServer`), raised here with no
   *  press of its own: the server already holds it. A press the page refused
   *  and the server took (a number key while the page still had him seated,
   *  a round trip before the server's exit reached it) otherwise left the
   *  page on one weapon and the server on another for the rest of the life:
   *  the server threw grenades the page never drew (live, Liberation of
   *  Caen, 2026-11-19). The server's own counts allowed it, so the page's
   *  `cantSelectWhenNoAmmo` does not refuse it. True if the slot is in hand. */
  function adoptServerItem(slot) {
    if (!page.optOnFoot.checked || !page.soldier || page.optPilot.checked) return false;
    const entry = soldierKit.kitWeaponSlots?.find(w => w.slot === slot);
    if (!entry) return false;
    return enableItem(entry, { force: true });
  }

  /** The kit's counts for the item at `entry`, without creating them: null
   *  for an item not raised this life (the engine's is full). A weapon whose
   *  words say `setWeaponLink` counts its target's rounds (FA-8), once its
   *  words are known. */
  function itemEntry(entry) {
    if (!entry) return null;
    const own = kitAmmo.peek(entry.weapon);
    const link = raisedMagazines.get(String(entry.weapon).toLowerCase())?.link;
    if (Number.isInteger(link) && link >= 0) {
      const target = soldierKit.kitWeaponSlots?.find(
        w => w.slot === link && w.weapon.toLowerCase() !== entry.weapon.toLowerCase());
      if (target) return kitAmmo.peek(target.weapon) ?? own;
    }
    return own;
  }

  /**
   * `BFSoldier::enableItem` (lnxded 0x08278460) for a kit item: raise it, or
   * leave the item in hand where `HandFireArms::enable` refuses
   * (`cantSelectWhenNoAmmo`, `kit-select.js`). No MenuSelect gate stands in
   * front of it: the automatic switch calls it directly. True if it came up
   * (or was already up).
   */
  function enableItem(entry, { force = false } = {}) {
    if (!entry) return false;
    if (entry.slot === soldierKit.handSlot && !isDetonator(soldierKit.handWeapon?.name)) return true;
    const counts = itemEntry(entry);
    if (!force && counts?.cantSelect && totalAmmo(counts) === 0) return false;
    soldierKit.handSlot = entry.slot;
    // The tick the raise's word runs on: `hand-fire.js` holds the new item's
    // trigger off from it (`RAISE_TICKS`, ledger FA-20).
    soldierKit.raiseTick = Number.isFinite(page.world?.ticks) ? page.world.ticks + 1 : null;
    loadHandWeapon(entry.weapon, soldierTemplateFor({ team: page.deployTeamId }));
    // `enableItem` tells the HUD last (0x004f9b3e -> 0x006d4b50).
    weaponBar.itemEnabled(entry.slot);
    return true;
  }

  /**
   * `BFSoldier::selectBestLoadedWeapon` (lnxded 0x08273a80, `kit-select.js`):
   * the held explosives pack spent raises the detonator; otherwise the first
   * item in the kit's own order with ammunition left, else the kit's first.
   * Called by `hand-fire.js` where the engine calls it. True if an item
   * other than the one in hand came up.
   */
  function selectBestLoadedWeapon() {
    if (!page.optOnFoot.checked || !page.soldier || page.optPilot.checked) return false;
    if (itemsLocked()) return false;
    const slots = soldierKit.kitWeaponSlots;
    if (!slots?.length) return false;
    const held = soldierKit.handWeapon;
    const before = soldierKit.handSlot;
    const heldIsPack = !!held && isExplosives(held.name);
    if (heldIsPack && held.ammo && totalAmmo(held.ammo) === 0) {
      return selectDetonator() && soldierKit.handSlot !== before;
    }
    const slot = bestLoadedSlot(soldierKit.kitItemOrder, {
      filled: n => slots.some(w => w.slot === n),
      total: n => totalAmmo(itemEntry(slots.find(w => w.slot === n))),
    });
    if (slot == null || slot === before) return false;
    return enableItem(slots.find(w => w.slot === slot)) && soldierKit.handSlot !== before;
  }

  /** The HUD's item-changed call for a weapon raised outside
   *  `selectKitWeapon` (the plunger with no kit slot): the item index in hand. */
  function showWeaponBar(slot = soldierKit.handSlot) {
    if (Number.isInteger(slot)) weaponBar.itemEnabled(slot);
  }

  /** The wheel (`c_PINextItem` / `c_PIPrevItem`, `dir` +1/-1): the bar's
   *  highlight moves one icon, wrapping, and nothing is raised until Fire
   *  commits it (`weaponBarFire`). True when the bar took the step. */
  function cycleKitWeapon(dir) {
    return dir > 0 ? weaponBar.next() : weaponBar.prev();
  }

  /** A press of Fire or AltFire, offered to the bar first, as the client's
   *  input dispatcher does (0x00448e41). True when the bar swallowed it; the
   *  commit is the MenuSelect of the highlighted slot. */
  function weaponBarFire() {
    const slot = weaponBar.firePress();
    if (slot < 0) return false;
    if (slot > 0) selectKitWeapon(slot);
    return true;
  }

  /** Tear down the viewmodel, its gun group and the HUD it owns. */
  function disposeHandWeapon({ keepArms = false } = {}) {
    releaseHandFireLoop();
    const hw = soldierKit.handWeapon;
    soldierKit.weaponToken++;
    soldierKit.handWeapon = null;
    page.dropClick();
    crosshairEl.hidden = true;
    if (!hw) return;
    if (hw.group) {
      page.guns.setFiring(hw.group, false);
      // Surgical, not `collect(replace: true)`: that would evict a flown
      // aircraft's guns too. Rounds already in the air keep their reference to
      // the group and finish their flight.
      const index = page.guns.groups.indexOf(hw.group);
      if (index >= 0) page.guns.groups.splice(index, 1);
    }
    if (hw.alt) {
      stopAlt(hw.alt, (group, on) => page.guns.setFiring(group, on));
      const index = page.guns.groups.indexOf(hw.alt.group);
      if (index >= 0) page.guns.groups.splice(index, 1);
    }
    // An aim in progress was narrowing the FOV; hand the soldier his own back.
    if (page.optOnFoot.checked && page.soldier) {
      page.camera.fov = FOOT_FOV;
      page.camera.updateProjectionMatrix();
    }
    // Kept for `loadHandWeapon` to graft the next weapon into (an arms rig
    // only): hidden, and handed back.
    if (keepArms && hw.rigFile && hw.mixer) {
      hw.rig.visible = false;
      return hw;
    }
    armsRig.disposeRig(hw);
    return null;
  }

  /** Load the weapon into hand — the arms rig where one is extracted for
   *  `soldierName` holding it, the bare `name`.glb where not — hang it off the
   *  camera-following `vmRoot` and index its gun. The template name must not be called `soldier`:
   *  that would shadow the live soldier the guard and `platformVelocity` read. */
  async function loadHandWeapon(name, soldierName = null) {
    // The arms in hand, kept until the new weapon is known: one the state
    // machine never names is drawn in them (`arms-rig.js` `graftRig`).
    const held = disposeHandWeapon({ keepArms: true });
    const token = soldierKit.weaponToken;
    const release = () => { if (held) armsRig.disposeRig(held); };
    // The third-person body carries the same weapon welded into its hand, so it
    // is rebuilt beside the arms rig rather than only on spawn — raising the
    // knife has to change the body too. Fire-and-forget: it has its own token and
    // cannot delay the arms. A graft's body wears the pose held before it.
    page.ensureFootBody(soldierName, name, held ? (held.graftOf ?? held.name) : null).catch(
      err => console.warn('3P body:', err));
    // Kicked off now, in parallel with the (usually much bigger) visual load
    // below, rather than after `hw` exists: a JSON manifest plus one small mp3
    // almost always resolves before a rigged, textured glb does, so by the
    // time a soldier can even pull the trigger — which needs `hw` published,
    // which needs the glb below to finish first — the report is normally
    // already decoded. Sequencing it after `hw` (the previous shape of this
    // function) meant the fetch for a weapon's very first equip in the session
    // hadn't even started yet when firing became possible; a shot taken in
    // that window played the round but not its sound, on every hand weapon —
    // reproduced headless on the Garand, No4, Type5 and Thompson alike, worse
    // on Wake's Marine Garand once it gained its own first-person rig (a much
    // bigger fetch to queue behind) via the kit-loadout fix.
    const firePromise = fetchHandFireSound(name);
    const fetched = await armsRig.fetchRig(name, soldierName, { arms: !!held });
    if (!fetched) { release(); return null; }
    const { gltf, fp, rigFile } = fetched;
    if (token !== soldierKit.weaponToken || !page.optOnFoot.checked || !page.soldier) {
      release();
      return null;
    }
    const graft = fp && !!held && armsRig.isGraft(gltf);
    if (!graft) release();
    const { doc, data, rig, fov1p, viewHip, viewZoom, mixer, actions, fireVariants,
            fidgetNames, weaponNode, detached, weaponParts } = graft
      ? armsRig.graftRig(held, gltf, name)
      : armsRig.mountRig(gltf, fp, name, token);
    const magazine = data?.magazine || null;
    if (magazine) raisedMagazines.set(String(name).toLowerCase(), magazine);
    const roundOf = typeof data?.projectile === 'string' ? data.projectile : data?.projectile?.template;
    if (roundOf) raisedProjectiles.set(String(name).toLowerCase(), roundOf);
    const hw = {
      name, data, rig,
      soldier: soldierName,  // whose sleeves were asked for
      rigFile: fp ? rigFile : null,   // the arms rig that answered, if one did
      fov1p,                 // `set1pFov` in radians, or null for a bare weapon
      mixer, actions,        // the arms rig's state machine; both empty when bare
      // Which families this rig baked — what `stance-clips.js` resolves a
      // stance's chain against. A rig extracted before the crouch/prone families
      // existed answers false for them and every chain falls back to a standing
      // clip, which is what the page did for all three stances before — except
      // for a moving crouched or prone soldier, who now lands on the walk clip
      // rather than idle.
      // A family is there when its variants are (`familiesOf`): the knife's
      // `proneFire1..5` with no lone `proneFire`.
      hasClip: familiesOf(Object.keys(actions ?? {})),
      fireVariants,          // the fire one-shot variants (`fire1..fireN`), when the
                             // weapon's aim state registers several (the knife)
      // The arms rig's document: a graft (`armsRig.graftRig`) keeps the arms
      // and reads their `view.center1pHands` and clips from here. Unset, a
      // graft read `undefined.clips` and threw (DC's Mortar_weap, 2026-11-27).
      doc: fp ? doc ?? null : null,
      clips: fp ? doc?.clips ?? null : null,   // per-family frames/speed/span extras
      active: graft ? held.active : null,   // the clip currently owning the arms
      fidgetNames,           // baked idle fidget families (`idle1..idleN`)
      fidget: null,          // the fidget selected/playing, or null
      fidgetTimer: null,     // seconds left of the ANIM-6 dwell, null = parked
      group: null,
      // The loaded magazine plus the spares — the KIT's entry for this item
      // (`kit-ammo.js`), created full the first time the item is raised this
      // life and found as it was left on every raise after. `magazines 5` is
      // read as the total carried, which is how the game's HUD counts them. A
      // negative `magSize` is the engine's unlimited ammo (the knife's -1):
      // rounds is Infinity so the trigger gate and the reload checks read it
      // plainly. `rounds` / `mags` below are accessors onto it, so every
      // reader and writer in this file keeps its plain `hw.rounds`.
      ammo: ammoFor(name, magazine),
      get rounds() { return this.ammo.rounds; },
      set rounds(n) { this.ammo.rounds = n; },
      get mags() { return this.ammo.mags; },
      set mags(n) { this.ammo.mags = n; },
      reload: 0,       // seconds left of a reload in progress
      reloadPlayed: false,  // the arms' reload clip has been started for this magazine
      cool: 0,         // seconds until a semi-auto weapon has cycled
      weaponNode,      // the welded weapon inside the rig, or null when bare
      // The weapon's own parts (the shell, the clip, a pin), posed from the
      // clip owning the arms and never crossfaded (`weapon-part-pose.js`).
      weaponParts: weaponParts ?? [],
      // A graft: the weapon whose arms and clips it is drawn in, and the
      // weapon nodes it took off the hand (`arms-rig.js` `graftRig`).
      graftOf: graft ? (held.graftOf ?? held.name) : null,
      detached: detached ?? null,
      hideFire: 0,     // seconds of `hideDuringFireTime` left on the weapon mesh
      throwWind: 0,    // seconds of `fireDelay` wind-up left before the round leaves
      throwBegun: false,  // the wind-up already played this round's clip and report
      pulse: false,    // a semi-auto trigger pull is being held for its round
      pulseShots: 0,   // `group.shots` when it was pulled; moving means it fired
      pulseHeld: 0,    // seconds it has been held
      fire: null,      // { spec, buffer } once firePromise (above) resolves
      fireRetry: false, // the shot path has already asked again for a missing report
      zoomed: false,   // the press-toggle latch (`altFireOnce`)
      rezoom: 0,       // seconds of `UnZoomBetweenFireTime` un-zoom left
      fovCur: 1,       // the eased ARMS FOV factor, 1 hip .. `zoom.soldierFov` zoomed
      worldFov: FOOT_FOV,   // the eased world FOV, degrees, FOOT_FOV .. `zoom.fov` zoomed
      viewHip, viewZoom,
      pos: { ...viewHip },   // the eased rig offset, chasing hip or zoom
      model: new DeviationModel({ deviation: data?.deviation }),
    };
    // The barrel's heat, on the kit's entry for the item like its rounds
    // (`kit-ammo.js` `itemHeat`): `hand-fire.js` steps it, gates the trigger
    // on it and bills each pull to it, and the HUD's heat bar reads it.
    hw.heat = itemHeat(hw.ammo, data);
    // A grenade's `heatAddWhenFire` is its throw's charge instead
    // (`velocityDependentOnHeat`, GUN-14/GUN-19): the rig's own, so raising
    // the weapon starts it at 0, as `HandFireArms::enable` does.
    hw.charge = data?.heat?.velocityDependentOnHeat && data.heat.heatAddWhenFire > 0
      ? new ThrowCharge(data.heat.heatAddWhenFire) : null;
    if (data) {
      const found = page.guns.collect(rig, {
        replace: false,          // the flown aircraft's guns must survive this
        speedScale: 1,           // real muzzle velocity, like the pilot path
        maxRange: 1200,
        roundLifetime: 'data',
        platformVelocity: () => (page.soldier ? page.soldier.body.velocity : null),
        // `fireInCameraDof 1` (XHIT-12): the round leaves the eye, down the
        // view axis turned by the barrel it leaves from, and the muzzle node
        // otherwise only places the flash (`hand-aim.js`). That turn is a
        // shotgun's pellet pattern. All 25 armed vanilla hand weapons declare
        // it; a mod one that does not falls back to its muzzle. A thrown
        // weapon's round first appears at the fist's release point, a
        // launcher's at its `projectilePosition` (`hand-aim.js` `releaseFor`).
        // Remaster: a round's streak is drawn from the muzzle as this rig's
        // camera shows it (round-launch.js `spawnTracer`).
        viewCamera: soldierKit.vmCamera,
        aimRay: data.fireInCameraDof
          ? handAimRay(eyeCamera, { release: releaseFor(data) })
          : null,
        // The STORED total (DEV-12): the pull's own bloom, raised in `onShot`
        // before the barrels fire, waits for the next update tick.
        spreadDeg: () => (soldierKit.handWeapon ? soldierKit.handWeapon.model.stored() : 0),
      });
      hw.group = found[0] || null;
      // Whose rounds these are, on the group every round keeps: only the human
      // fires a hand weapon through `gunfire.js` (the bots' are the referee's),
      // and a round still flying after a weapon swap has to answer too --
      // `vehicle-hits.js` `roundFirer`, which the crosshair's hit marks and the
      // teammates a round may meet both read. The template rides with it: the
      // kill line names the weapon that fired the killing round
      // (`chat-log.js` `killStamp`).
      if (hw.group) {
        hw.group.firer = page.LOCAL_PLAYER;
        // The kit this weapon belongs to: its rounds die with that kit.
        hw.group.kitLife = soldierKit.kitLife;
        hw.group.weapon = name;
        // Its `magSize`, which sizes a pack's or a mine's pool (FA-2,
        // `round-launch.js` `roundPoolSize`).
        hw.group.magSize = magazine?.size ?? null;
        // `addRootSpeed 0` (every vanilla rifle, pistol and MG): the round
        // leaves without the soldier's velocity or the root speed's lift
        // (`round-launch.js` `muzzleVelocity`, ledger FA-23). A tree patched
        // before the word was read carries no field and keeps the default.
        hw.group.addRootSpeed = data.addRootSpeed !== false;
      }
      // The alternate fire: a child FireArms on `c_PIAltFire` (SW's knives
      // stab with `CommandoKnifeStab`, RtR's rifles with the bayonet's
      // `K98BayonetStabFireArm`). It is its own group on the rig, fired by the
      // right button through `hand-alt-fire.js`; the weapon's `data` is
      // the primary's.
      const altGroup = found.find(g => g !== hw.group
        && g.node?.userData?.fireArms?.input === 'c_PIAltFire') ?? null;
      if (altGroup) {
        altGroup.firer = page.LOCAL_PLAYER;
        altGroup.kitLife = soldierKit.kitLife;
        // The kill line names the weapon in hand, as the engine's names the
        // object a round belongs to: the knife, not its stab.
        altGroup.weapon = name;
        hw.alt = createAlt(altGroup, altGroup.node.userData.fireArms,
                           altGroup.node.userData.name ?? altGroup.node.name ?? null);
        // Its report is decoded now: the first stab is as loud as the second.
        page.playWorldShot?.prime?.(hw.alt.name);
      }
    }
    soldierKit.handWeapon = hw;
    // A spawn into a seat (`setEnterOnSpawn`, SPAWN-25) starts this load and
    // climbs in before it lands: published visible, the kit's rifle stood in
    // front of the B-29 gunner's view on Saipan, as if he were on foot.
    if (soldierKit.holstered) rig.visible = false;
    if (mixer && actions.idle && !graft) {
      // Idle underneath from the first frame — the breathing sway, slow enough
      // at its declared 0.1x to read as stillness — and the raise over it:
      // §11's deploy one-shot on spawn.
      actions.idle.play();
      hw.active = 'idle';
      playViewmodelClip(hw, stanceDeployName(hw), { restart: true });
    }
    // The fetch has been in flight since the top of this function; attach it
    // to `hw` whenever it lands. The guard is the load token, not
    // `handWeapon === hw`: a report that beats the glb home would otherwise be
    // dropped for the very weapon about to be published, while the token still
    // keeps one from landing on a weapon the soldier has already swapped away
    // from.
    firePromise.then(fire => { if (fire && soldierKit.weaponToken === token) hw.fire = fire; });
    return hw;
  }

  /** The right weapon for `flag` and the chosen kit, loaded only if it is not
   *  already in hand — in the right sleeves: a redeploy across the team line
   *  with the same weapon still changes soldier, so the rig is compared too.
   *  Also (re)arms the kit-rotation slots: the spawned kit's inventory, with
   *  the slot in hand matching whatever `weaponTemplateFor` picked (slot 3 on
   *  a normal spawn, `?weapon=`'s own slot under the override). */
  function ensureHandWeapon(flag) {
    // A new soldier carries the deploy row's kit, whatever the last one
    // picked up (`BFSoldier::addKitByName` makes him a fresh one).
    loadout.carriedKit = null;
    // ...and a new kit object, which rolls its `Random*` items: this life's
    // No2 or Sten (`random-items.js`, ledger KIT-4). Everything below names
    // the variant.
    loadout.rollSpawnKit(flag);
    soldierKit.kitWeaponSlots = kitSlotsFor(flag);
    soldierKit.kitItemOrder = kitItemOrder(loadout.kitRowFor(kitLoadout(loadout.kitSide(flag), page.deployKit).kit));
    // A fresh kit: a fresh pouch, and a plunger wired to nothing. The charges
    // and mines the last life laid belong to the last kit's weapons, which the
    // kit takes with it when it is destroyed (`kit-drops-page.js`,
    // `gunfire.js` `releaseRounds`); a fresh kit object is a fresh token.
    soldierKit.kitLife = { kit: null };
    demolitions.armDemolitions(flag);
    demolitions.forgetThrownPacks();
    // A new life is a new kit: every item full again. This is the one place
    // ammunition comes back other than a depot — a slot switch rebuilds the
    // rig but never passes through here.
    kitAmmo.reset();
    const name = weaponTemplateFor(flag);
    soldierKit.handSlot = soldierKit.kitWeaponSlots ? slotOf(soldierKit.kitWeaponSlots, name) : null;
    // A new life's bar: down, its highlight on the item he spawned holding.
    weaponBar.reset(soldierKit.handSlot);
    // ...and no recoil left over from the last one (`recoil.js`): the ride is
    // the soldier's, and in the engine a new life is a new soldier.
    if (page.soldier?.recoil) page.soldier.recoil.count = 0;
    const who = soldierTemplateFor(flag);
    if (soldierKit.handWeapon?.name === name
        && (soldierKit.handWeapon.rigFile || null) === (viewmodelRigFor(name, who) || null)
        && (!soldierKit.handWeapon.group || page.guns.groups.includes(soldierKit.handWeapon.group))) {
      // Same weapon, new life: the raise plays again on every spawn. The body is
      // already the right one — `ensureFootBody` is a no-op for the pair it holds
      // — but a redeploy across the team line changes soldier, and that it is not.
      // The rig survived the last life; its counts did not — it is re-pointed at
      // the new kit's full entry, and a magazine change in progress is dropped.
      soldierKit.handWeapon.ammo = ammoFor(name, soldierKit.handWeapon.data?.magazine || null);
      // The new kit's: its rounds from now on are this life's
      // (`round-launch.js` stamps each round at launch, so the last life's
      // keep the last kit's token).
      if (soldierKit.handWeapon.group) soldierKit.handWeapon.group.kitLife = soldierKit.kitLife;
      if (soldierKit.handWeapon.alt?.group) soldierKit.handWeapon.alt.group.kitLife = soldierKit.kitLife;
      soldierKit.handWeapon.reload = 0;
      // The heat is the entry's too (`itemHeat`): the new life's barrel is
      // cold, not the last one's carried over through the kept rig.
      soldierKit.handWeapon.heat = itemHeat(soldierKit.handWeapon.ammo, soldierKit.handWeapon.data);
      page.ensureFootBody(who, name).catch(err => console.warn('3P body:', err));
      playViewmodelClip(soldierKit.handWeapon, stanceDeployName(soldierKit.handWeapon), { restart: true });
      return;
    }
    loadHandWeapon(name, who);
  }

  /**
   * Take up `kitName` off the ground (`kit-drops-page.js`): its inventory, the
   * counts its last owner left in it (`ammo`, `kit-ammo.js` rows), its
   * demolitions pair, and the weapon `BFSoldier::pickupKit` (lnxded
   * 0x08279390) ends on -- `enableItem(2)`, `selectBestLoadedWeapon`,
   * `enableItem(3)`: slot 3, the primary, whenever the kit has one. The body
   * keeps its own uniform and sleeves (`soldierTemplateFor` is the team's); the
   * kit's worn parts follow `currentKit`. Nothing here heals or refills.
   * False when the level's loadouts do not know the kit.
   */
  /**
   * A round the crouched wrench lifted, given back: `useRepairPack` takes the
   * holder's item at `item` (4 for a pack, 5 for a mine; `getItemFromIndex`
   * `0x08276582` / `0x082765a4`) and, when it is a FireArms whose projectile
   * template is the lifted round's, runs `FireArms::reloadAmmo(1)`
   * (`0x082765f6`): the depot's own fill, one round (`kit-ammo.js`
   * `AmmoEntry.rearm`, SUP-8), so a pouch already full takes nothing. Which
   * round an item fires is known once it has been raised; an item of a kit
   * picked up and never raised is matched by the weapon that laid the round
   * (`layer`). True when a round went back.
   */
  function refundDisarmed(item, template, layer = null) {
    const entry = soldierKit.kitWeaponSlots?.find(w => w.slot === item);
    if (!entry?.weapon || !template) return false;
    const key = String(entry.weapon).toLowerCase();
    const fires = raisedProjectiles.get(key);
    const same = fires != null
      ? String(fires).toLowerCase() === String(template).toLowerCase()
      : key === String(layer ?? '').toLowerCase();
    if (!same) return false;
    return !!kitAmmo.peek(entry.weapon)?.rearm(1);
  }

  function equipKit(kitName, ammo = [], flag = { team: page.deployTeamId }, kitLife = null) {
    if (!kitName || !loadout.loadouts?.kits?.[kitName]) return false;
    // The kit object he takes, with whatever its weapons left in the world
    // (FA-2: the pool is the weapon's, so its last owner's laid packs answer
    // his plunger now, and go when this kit goes).
    soldierKit.kitLife = kitLife ?? { kit: kitName };
    // The kit's rolled items are the ones its last owner was handed.
    loadout.adoptKitRolls(kitName, ammo);
    const row = loadout.kitRowFor(kitName);
    loadout.carriedKit = kitName;
    const held = heldKitSlots(row);
    const weapons = held.length ? held.map(w => ({ ...w })) : null;
    soldierKit.kitWeaponSlots = weapons;
    soldierKit.kitItemOrder = kitItemOrder(row);
    demolitions.armDemolitions(flag, kitName);
    kitAmmo.adopt(ammo);
    const primarySlot = loadout.loadouts?.primaryItemIndex ?? 3;
    const entry = weapons?.find(w => w.slot === primarySlot) ?? null;
    const name = entry?.weapon ?? row.primary ?? weapons?.[0]?.weapon ?? row.items?.[0] ?? null;
    soldierKit.handSlot = entry?.slot ?? (weapons && name ? slotOf(weapons, name) : null);
    // `pickupKit`'s `enableItem(2)` then `enableItem(3)` raise the bar and take
    // it down again; what is left is the new item in hand.
    weaponBar.reset(soldierKit.handSlot);
    if (name) loadHandWeapon(name, soldierTemplateFor(flag));
    return true;
  }

  // The fire loop (`hand-fire.js`): the trigger, the reload clock, zoom and the
  // shot hooks. Built last, where its `guns.onShot` was always installed: after
  // the depot's refill, and before the chained hooks it sets up itself.
  const fire = createHandFire({
    get aimHeld() { return page.aimHeld; }, get applyDamage() { return page.applyDamage; },
    get applyHeal() { return page.applyHeal; },
    get bodyAt() { return page.bodyAt; }, get capsulesOf() { return page.capsulesOf; },
    get botRoundDamage() { return page.botRoundDamage; }, get bots() { return page.bots; },
    get camera() { return eyeCamera(); }, get thirdPerson() { return eyeCamera() !== page.camera; },
    get captured() { return page.captured; },
    get clickQueued() { return page.clickQueued; },
    // The right button's queued press, spent on the weapon's alternate fire
    // (a stab); `playWorldShot` is that stab's report, at the soldier.
    get altQueued() { return page.altQueued; }, get dropAlt() { return page.dropAlt; },
    get playWorldShot() { return page.playWorldShot; },
    get roundTouchedSoldier() { return page.roundTouchedSoldier; },
    get stabFootBody() { return page.stabFootBody; },
    get damageVisuals() { return page.damageVisuals; },
    get deployTeamId() { return page.deployTeamId; }, get dropClick() { return page.dropClick; },
    get fireDetonator() { return fireDetonator; }, get fireStates() { return page.fireStates; },
    get guns() { return page.guns; }, get handWeapon() { return soldierKit.handWeapon; },
    get isDetonator() { return isDetonator; }, get isExplosives() { return isExplosives; },
    get itemsLocked() { return itemsLocked; }, get lineOfSight() { return page.lineOfSight; },
    get LOCAL_PLAYER() { return page.LOCAL_PLAYER; },
    get healingPack() { return soldierKit.healingPack; },
    get packThrown() { return demolitions.packThrown; }, get params() { return page.params; },
    get playHandFire() { return playHandFire; },
    get playViewmodelClip() { return playViewmodelClip; },
    get selectBestLoadedWeapon() { return selectBestLoadedWeapon; },
    get refetchHandFireSound() { return refetchHandFireSound; },
    get releaseHandFireLoop() { return releaseHandFireLoop; },
    get soldier() { return page.soldier; }, get triggerHeld() { return page.triggerHeld; },
    get updateViewmodelAnimation() { return updateViewmodelAnimation; },
    get vehicleAudio() { return page.vehicleAudio; }, get vehicleDamage() { return page.vehicleDamage; },
    get world() { return page.world; }, get mouseInput() { return page.mouseInput; },
    get raiseTick() { return soldierKit.raiseTick; },
    get reportPack() { return page.reportPack; }, get vehicles() { return page.vehicles; },
    get refundDisarmed() { return refundDisarmed; },
  });
  const { footFire, footTrigger, isZoomed, startReload } = fire;
  Object.defineProperty(soldierKit, 'repairTarget', {
    get: () => fire.repairTarget ?? null,
    enumerable: true,
  });

  /** The trigger lets go without the viewmodel being packed away.
   *
   *  The .ssc's `stop FinishSample` is a *trigger* event, not a round event, so
   *  a hand weapon whose trigger is released stops its Fire Loop while the rig
   *  stays in hand. Two callers need it and neither runs `footFire`: the death
   *  paths (`local-player.js` `dieOnFoot` — a dead body fires nothing, and it is
   *  the rig that outlives the trigger there) and `holster` below. Without it the
   *  loop voice outlives the trigger that started it and rings until the weapon
   *  is next torn down — i.e. until respawn.
   */
  soldierKit.releaseFireTrigger = () => {
    const hw = soldierKit.handWeapon;
    releaseHandFireLoop();
    if (hw?.group) page.guns.setFiring(hw.group, false);
    if (hw) hw.pulse = false;
    if (hw?.alt) stopAlt(hw.alt, (group, on) => page.guns.setFiring(group, on));
    page.dropClick();
    page.dropAlt?.();
  };

  /** Climbing into a seat: only the presentation is packed away. The trigger
   *  lets go and the viewmodel hides; holstering drops zoom
   *  (`HandFireArms::disable`, lnxded 0x08293da0, calls setZoom(false)) and
   *  the eased FOV factor goes home with it. */
  soldierKit.holster = () => {
    // Remembered, so a rig still loading when he climbs in lands holstered
    // (below, where `loadHandWeapon` publishes it).
    soldierKit.holstered = true;
    const hw = soldierKit.handWeapon;
    if (!hw) return;
    soldierKit.releaseFireTrigger();
    hw.rig.visible = false;
    hw.zoomed = false;
    hw.rezoom = 0;
    hw.fovCur = 1;
    hw.worldFov = FOOT_FOV;
  };
  /** Back on foot (out of a seat, or a fresh body): the weapon in hand again. */
  soldierKit.drawWeapon = () => {
    soldierKit.holstered = false;
    if (soldierKit.handWeapon) soldierKit.handWeapon.rig.visible = true;
  };

  /**
   * The upper body's camera shake on the drawn view, for this frame's draw
   * only (`fire-shake.js`, ledger CS-11): the engine multiplies it into
   * `Camera::getTransformation`, the render path, and launches the rounds from
   * the camera's absolute transform, which carries none of it. So the page
   * shakes the camera around `renderer.render` and the near pass (which copies
   * the camera and so rides the shake, as the engine's rig does) and puts it
   * back before anything else reads it. Null when there is nothing to undo: a
   * frame `footFire` did not run (seated, dead), or a view outside the man.
   */
  soldierKit.shakeView = () => {
    const hw = soldierKit.handWeapon;
    if (!hw?.viewShakeFresh) return null;
    hw.viewShakeFresh = false;
    const shake = hw.viewShake;
    if (!shake || !page.footView3p.firstPerson || page.soldierDead) return null;
    if (!(shake.pitch || shake.yaw || shake.roll || shake.x || shake.y || shake.z)) return null;
    return applyViewShake(page.camera, shake);
  };

  /** The near pass: the arms rig and its muzzle emitters, drawn over the
   *  frame just rendered. */
  soldierKit.renderViewmodel = () => {
    // The near pass: everything in vmScene — the arms rig and the muzzle
    // emitters inside it, all on VIEWMODEL_LAYER — drawn over a cleared depth buffer, so
    // the world can occlude none of it (§11 step 6). Retail does exactly this:
    // `Renderer_drawView` (0x004662c0) draws the world, clears depth to 1.0,
    // forces the finest mip and calls `StandardMeshRenderer::drawFov`
    // (0x0062cb00), where each first-person part is drawn with a projection
    // baked when its field of view was set (`BStandardMesh::setFieldOfView`
    // 0x005ad160): the render view's own perspective for `set1pFov` × the
    // eased `SoldierZoomFov` factor as a whole vertical angle, the window's
    // aspect, and the world's near plane — 0.1 m, nothing moves it. That is
    // the code (corpus doc §3, "The drawFov pass"), and retail has now been
    // caught drawing it: an Engineer's Garand and Type 5, screenshotted at
    // 2560x1440, reproduce the 0.47 rad framing (forearm only, hand off the
    // corner) at 1.7-2.1x this rig's old 57.3 degree size. Retail also has a
    // *smaller* first-person state — Thompson-at-the-hip OBS clips that
    // measure at the world's 57.3 degrees instead — with the trigger between
    // the two still open (corpus doc §7). So this pass now defaults to
    // `set1pFov`, the value the code actually bakes, and keeps the world's
    // FOV only for `?fov1p=world` and the bare 3P fallback, whose
    // VIEWMODEL_BASE was eyeballed under it. See first-person-soldier.md's
    // 2026-09-16 note and handweapon-view-and-deviation.md §3/§7.
    // `footView3p.firstPerson` is the soldier's `CVMInside`: an arms rig drawn
    // over a chase view would hang in front of the camera with nothing holding
    // it. It is true everywhere but under a canopy with C pressed. A dead man
    // holds no weapon either: the death cam (on foot or over a wreck) is a shot
    // of the body from outside, and retail draws no first-person rig over it.
    if (!(soldierKit.handWeapon?.rig.visible && page.footView3p.firstPerson && !page.soldierDead)) return;
    page.renderer.autoClear = false;
    page.renderer.clearDepth();
    // Two traps in an overlay pass, both learned the hard way. Three draws
    // `scene.background` in EVERY render call, autoClear or not — rendered
    // over the world scene, this pass painted the fog-coloured backdrop over
    // the entire frame, and every on-foot map read as one wall of colour.
    // `vmScene` has no background to paint (and nothing to walk but the rig:
    // the reason it exists, see its declaration). And the pass gets its own
    // camera rather than flipping the main camera's layer mask, so nothing
    // the pass does can leak into the world render's view of that page.camera.
    // The fog is the world's own object, shared, so the rig's materials
    // compile and shade against exactly the fog they always did.
    soldierKit.vmScene.fog = page.scene.fog;
    soldierKit.vmHemi.color.copy(page.hemi.color);
    soldierKit.vmHemi.groundColor.copy(page.hemi.groundColor);
    soldierKit.vmHemi.intensity = page.hemi.intensity;
    soldierKit.vmHemi.position.copy(page.hemi.position);
    soldierKit.vmSun.color.copy(page.sun.color);
    soldierKit.vmSun.intensity = page.sun.intensity;
    soldierKit.vmSun.position.copy(page.sun.position);
    // Remaster mode: the rig's own materials are the engine's combine and
    // read no light; this hands them the exposure, and the sky's light to
    // what else the pass draws (features/remaster-browser).
    globalThis.bfRemasterHooks?.scene?.lightOverlay?.(soldierKit.vmScene);
    soldierKit.vmCamera.matrixWorld.copy(page.camera.matrixWorld);
    soldierKit.vmCamera.matrixWorldInverse.copy(page.camera.matrixWorld).invert();
    // `set1pFov` (handWeapon.fov1p) by default now that retail is confirmed
    // to draw it; `?fov1p=world` forces the old world-FOV reading (`fov1p=
    // engine` still works — it is no longer a distinct branch, just not
    // `world`). A bare 3P fallback (no fov1p) keeps FOOT_FOV unconditionally,
    // because its VIEWMODEL_BASE was eyeballed under that projection, not
    // set1pFov.
    const baseFov = soldierKit.handWeapon.fov1p && page.params.get('fov1p') !== 'world'
      ? soldierKit.handWeapon.fov1p / soldierKit.DEG_TO_RAD : FOOT_FOV;
    soldierKit.vmCamera.fov = baseFov * soldierKit.handWeapon.fovCur;
    soldierKit.vmCamera.aspect = page.camera.aspect;
    copyViewOffset(soldierKit.vmCamera, page.camera);   // the world's crop (`screenFrame`)
    soldierKit.vmCamera.near = 0.1;   // the engine's render-view near, baked unchanged
    soldierKit.vmCamera.far = page.camera.far;
    soldierKit.vmCamera.updateProjectionMatrix();
    page.renderer.render(soldierKit.vmScene, soldierKit.vmCamera);
    page.renderer.autoClear = true;
  };

  Object.defineProperty(soldierKit, 'carriedKit', {
    get: () => loadout.carriedKit, enumerable: true,
  });
  Object.assign(soldierKit, {
    DEG_TO_RAD: fire.DEG_TO_RAD,
    KIT_ROW_KEYS: loadout.KIT_ROW_KEYS,
    KIT_ACTIVE_ROW_KEYS: loadout.KIT_ACTIVE_ROW_KEYS,
    WEAPON_ICON_VARS,
    altFireDemolitions,
    botKitFor: loadout.botKitFor,
    // The rows the kit he drops carries away: every item he raised this life,
    // as he left it (`kit-ammo.js` `snapshot`).
    kitAmmo,
    carriedAmmo: () => kitAmmo.snapshot(),
    crosshairEl,
    currentKit: loadout.currentKit,
    cycleKitWeapon,
    disposeHandWeapon,
    ensureHandFireBus,
    ensureHandWeapon,
    equipKit,
    refundDisarmed,
    fetchHandFireSound,
    footFire,
    footTrigger,
    isZoomed,
    itemsLocked,
    kitLoadout,
    kitSide: loadout.kitSide,
    kitRowLabelFor: loadout.kitRowLabelFor,
    kitActiveLabelFor: loadout.kitActiveLabelFor,
    kitRowLayoutText: loadout.kitRowLayoutText,
    loadoutsLoad: loadout.loadoutsLoad,
    localWeaponSoundRadius: loadout.localWeaponSoundRadius,
    healingPack: loadout.healingPack,
    packAmmo,
    packsLeft,
    playHandFire,
    selectKitWeapon,
    adoptServerItem,
    selectBestLoadedWeapon,
    setReplayFireLoop,
    soldierMaxHp: loadout.soldierMaxHp,
    soldierTemplateFor,
    startReload,
    teamVoice: loadout.teamVoice,
    viewmodelRigFor,
    vmCamera,
    vmHemi,
    vmRoot,
    vmScene,
    vmSun,
    weaponBarFire,
    weaponSoundsManifest,
    weaponTemplateFor,
  });
  return soldierKit;
}
