// The hand weapon's fire loop: the trigger (semi-auto pulse, automatic hold,
// the throw's wind-up), the rounds on the bots, the reload clock, zoom and
// the two fields of view, the deviation inputs, the recoil kick, and the
// `guns.onShot` / `roundsLeft` hooks every gun on the page fires through.
// Lifted out of hand-weapon.js (features/vehicle-instance-refactor).

import * as THREE from 'three';
import { chainOnShot } from './seats.js';
import { FOV_DEG as FOOT_FOV } from './soldier.js';
import { fireVariantsFor, stanceClip, stanceFor } from './stance-clips.js';
import { BOT_BODY_RADIUS, BOT_BODY_HEIGHT, BOT_FIRE_RANGE } from './bot-referee.js';
import { roundHit } from './soldier-death.js';
import { meetSoldier } from './skeleton-hit.js';
import { friendlyDamage, roundPasses } from './friendly-fire.js';
import { calcRecoil } from './recoil.js';
import { disarmTarget, medPackHeals, repairPackTarget } from './healing-packs.js';
import { PACK_TICK_HZ, PackCharge, packChargeSpec } from './pack-charge.js';
import { CameraShake } from './fire-shake.js';
import { stepAlt, altBusy } from './hand-alt-fire.js';
import { wantsSwitch } from './kit-select.js';
import { delayedFireCycle, delaySpan, fireCycle, hideSpan, timerTicks } from './fire-timer.js';

/**
 * Built once by `createHandWeapon`. `page` is the narrow bag of getters it
 * builds, naming what this module reads:
 * `aimHeld`, `applyDamage`, `applyHeal`, `bodyAt`, `botRoundDamage`, `bots`, `camera`, `capsulesOf`, `captured`,
 * `clickQueued`, `damageVisuals`, `deployTeamId`, `dropClick`, `fireDetonator`, `fireStates`,
 * `guns`, `handWeapon`, `isDetonator`, `isExplosives`, `itemsLocked`,
 * `lineOfSight`, `LOCAL_PLAYER`, `healingPack`, `mouseInput`, `packThrown`, `params`, `playHandFire`,
 * `refundDisarmed`, `reportPack` (in a room: the pack's round goes to the server), `vehicles`,
 * `playViewmodelClip`, `refetchHandFireSound`, `releaseHandFireLoop`,
 * `selectBestLoadedWeapon`, `soldier`, `thirdPerson`, `triggerHeld`, `updateViewmodelAnimation`, `vehicleAudio`, `vehicleDamage`,
 * `world`.
 */
export function createHandFire(page) {
  const fire = {};

  /** Seconds a downed bot stays out before its side puts it back on a flag. */

  const _shotRayDir = new THREE.Vector3();
  const _shotConeDir = new THREE.Vector3();
  const _shotFrameU = new THREE.Vector3();
  const _shotFrameV = new THREE.Vector3();
  const _shotOrigin = new THREE.Vector3();
  // Scratch for the wrench sweep's world-position reads and bounding box.
  const _repairPos = new THREE.Vector3();
  const _repairBox = new THREE.Vector3();

  /**
   * The human's half of the same parity departure `resolveBotShot` documents
   * below: one hitscan round from the eye down the view axis, rolled into the
   * hand weapon's live deviation cone, against the soldier capsules. The
   * engine resolves a real projectile against a soldier body the viewer's
   * collider does not carry, so without this the player's rounds pass through
   * every bot and only the bots' rounds land.
   */
  function resolvePlayerShotOnBots() {
    // In a room the other soldiers, human and bot, are the server's: the
    // round is tested against where each is drawn, and the landing is
    // reported for the room to price (`resolvePlayerShotInRoom`).
    const inRoom = !!(page.roomJoined && page.roomClient);
    if ((!inRoom && !page.bots.length) || !page.world || !page.soldier) return;
    const myTeam = page.world.player(page.LOCAL_PLAYER)?.team ?? page.deployTeamId;

    page.camera.getWorldPosition(_shotOrigin);
    page.camera.getWorldDirection(_shotRayDir);
    _shotRayDir.normalize();

    // The engine's draw, as `round-launch.js` `deviate` makes it for the
    // visible round (DEV-9, `FireArms::fireBarrel` 0x0828aba0): a lateral
    // push of `u x total / 100` on each of the line's right and up axes, `u`
    // uniform in (-1, +1] for each, so the cone is in hundredths of a radian
    // and its pattern a square. This used to roll a disc of the total read as
    // DEGREES, 1.75 times the engine's reach on each axis.
    const total = page.handWeapon?.model?.current?.() ?? 0;
    _shotConeDir.copy(_shotRayDir);
    if (total > 0.01) {
      if (Math.abs(_shotRayDir.y) > 0.99) _shotFrameU.set(1, 0, 0);
      else _shotFrameU.set(0, 1, 0);
      _shotFrameU.cross(_shotRayDir).normalize();
      _shotFrameV.crossVectors(_shotRayDir, _shotFrameU);
      const rand = () => (page.guns?.rand ? page.guns.rand() : Math.random());
      const reach = total / 100;
      _shotConeDir.addScaledVector(_shotFrameU, (1 - 2 * rand()) * reach)
        .addScaledVector(_shotFrameV, (1 - 2 * rand()) * reach).normalize();
    }

    const origin = [_shotOrigin.x, _shotOrigin.y, _shotOrigin.z];
    const dir = [_shotConeDir.x, _shotConeDir.y, _shotConeDir.z];
    if (inRoom) { resolvePlayerShotInRoom(origin, dir); return; }
    let best = null;
    let bestT = Infinity;
    let bestHit = null;
    let bestMaterial = null;
    for (const bot of page.bots) {
      // Friend or foe (ledger FF-1): only a man in the hull the round is
      // fired from is passed.
      if (roundPasses(page.world, page.LOCAL_PLAYER, bot.playerId)) continue;
      // His body: on foot his soldier, in a seat that draws him the seat's
      // (`referee.bodyAt`), in one that does not, nothing to hit.
      const s = page.bodyAt(bot.playerId);
      if (!s || page.world.armorOf(bot.playerId)?.destroyed) continue;
      // The engine's capsules on the drawn body (`skeleton-hit.js`), else the
      // stand-in sphere.
      const met = meetSoldier(origin, dir, BOT_FIRE_RANGE, {
        capsules: page.capsulesOf(bot.playerId),
        center: [s.x, s.y + BOT_BODY_HEIGHT, s.z], radius: BOT_BODY_RADIUS,
      });
      if (!met || met.t >= bestT) continue;
      if (!page.lineOfSight(origin, met.at)) continue;
      bestT = met.t;
      best = bot.playerId;
      bestHit = roundHit(origin, met.at, s.y, s.seated, met.bone);
      bestMaterial = met.material;
    }
    if (best) {
      // A teammate it touched says "Watch your aim!", damage or none
      // (`BFSoldier::projectileHit` lnxded 0x0827ea20).
      page.roundTouchedSoldier?.(best, myTeam);
      // The held weapon's own round (`fireArms.projectile`), priced against the
      // capsule's material (head, chest and limbs are each their own defence
      // group) at the distance it flew, and by `calcDamage` on a friend.
      const stats = page.handWeapon?.group?.stats ?? null;
      const damage = friendlyDamage(page.botRoundDamage(stats, bestMaterial ?? undefined, bestT), {
        attackerTeam: myTeam, victimTeam: page.world.player(best)?.team ?? null,
      });
      page.applyDamage(best, damage,
                       page.LOCAL_PLAYER, origin, { hit: bestHit, weapon: page.handWeapon?.name ?? null, stamped: true });
    }
  }

  /**
   * The same round in a room: against every other soldier the room's
   * snapshots draw, on foot and alive, on his drawn body's capsules, else by
   * the stand-in body the bots' own rounds use (`BOT_BODY_RADIUS` about
   * `BOT_BODY_HEIGHT` over the feet, priced as the torso). The page applies nothing: the landing goes to the
   * room as an `impact` row naming the slot (`net-room.js` `reportImpact`
   * sends the hulls' the same way), and `server/room-hits.mjs` prices it
   * under `calcDamage` and decrees any death. Before the rooms had bots a
   * hand weapon's round met no soldier in a room at all.
   */
  function resolvePlayerShotInRoom(origin, dir) {
    const client = page.roomClient;
    let best = null;
    let bestT = Infinity;
    let bestMaterial = null;
    for (const slot of client.remoteSlots?.() ?? []) {
      const s = client.remotePlayer(slot);
      if (!s || !s.alive || s.seated || !Number.isFinite(s.x)) continue;
      // The engine's capsules on the body this page draws for him
      // (`netcode-render.js` `capsulesOf`): the head, the chest and the
      // limbs are each their own defending material (40, 41, 42), so a head
      // shot is priced as one. A soldier not drawn yet keeps the stand-in
      // sphere, priced as the torso.
      const met = meetSoldier(origin, dir, BOT_FIRE_RANGE, {
        capsules: client.remoteCapsulesOf?.(slot) ?? null,
        center: [s.x, s.y + BOT_BODY_HEIGHT, s.z], radius: BOT_BODY_RADIUS,
      });
      if (!met || met.t >= bestT) continue;
      if (!page.lineOfSight(origin, met.at)) continue;
      bestT = met.t;
      best = { slot, at: met.at };
      bestMaterial = met.material;
    }
    if (!best) return;
    const stats = page.handWeapon?.group?.stats ?? null;
    const damage = page.botRoundDamage(stats, bestMaterial ?? undefined, bestT);
    if (!(damage > 0)) return;
    client.action({ type: 'impact', point: best.at.map(Number), hit: { slot: best.slot }, damage, splash: null });
  }

  // The eases are the engine's, both frame-rate dependent by design (no dt in
  // either): the rig moves 25% of the remaining distance per visual update
  // (constant 0.25f, lnxded .rodata 0x086c08ac), the FOV factor converges
  // 0.7·cur + 0.3·target and snaps within 0.001. "Visual update" is the
  // drawer's clock, VERIFIED: `BFSoldier::handleVisualUpdate` is IObject slot
  // vptr+0x4c, called from `ObjectDrawer::objectsVisualUpdate` inside
  // `drawVisible(float)` — once per rendered frame — while the deviation cone
  // below steps on the fixed 30 Hz simulation tick (`deviation.js`). Two
  // clocks, and this page keeps them apart the way the engine does.
  const VIEW_EASE = 0.25;
  const FOV_SNAP = 0.001;
  const CROSSHAIR_MIN_PX = 4;        // bar gap floor, so the cross never closes
  const DEG_TO_RAD = Math.PI / 180;

  /**
   * Is the weapon in hand zoomed right now. Toggle weapons (`altFireOnce`,
   * all of vanilla) latch `hw.zoomed` per press; `hw.rezoom` is the sniper
   * bolt-cycle un-zoom window (`UnZoomBetweenFireTime`), during which the
   * latch holds but the view sits at the hip. Hold-to-zoom is the fallback
   * for mod weapons that do not declare the toggle.
   */
  function isZoomed() {
    const hw = page.handWeapon;
    if (!hw || !hw.data?.zoom) return false;
    if (hw.data.zoom.toggle) return hw.zoomed && !(hw.rezoom > 0);
    return page.aimHeld && page.captured;
  }

  /**
   * A magazine with no round left, as `FireArms::handleUpdate` (lnxded
   * 0x08288890) leaves it once the last round's fire cycle is over.
   *
   * `ejectClipTime` (the Garand's 0.6): the clip goes (`EjectClip`
   * 0x08289d20, the script's slot 6) and nothing reloads until that time is
   * out, once a clip (ledger FA-7).
   *
   * `autoReload`: the weapon asks for its own reload, the message R sends.
   * Without the word nothing does. The template starts with the byte clear
   * (`FireArmsTemplate` ctor 0x0828d678) and vanilla writes it on three hand
   * weapons with a magazine, the launchers; a Thompson run dry stays dry
   * until R. `Fire` on an empty magazine asks the same way and under the
   * same word (0x0828a858), so a pull does not reload either (BODY-7).
   */
  function stepDryMagazine(hw, magazine, dt) {
    if (hw.eject > 0) {
      hw.eject = Math.max(0, hw.eject - dt);
      return;
    }
    if (hw.rounds > 0 || hw.cool > 0) return;
    if (magazine.ejectClipTime > 0 && hw.ammo?.clipIn) {
      hw.ammo.clipIn = false;
      hw.eject = magazine.ejectClipTime;
      hw.fire?.playEject?.();
      // `BFSoldier::handleMessage` (lnxded `0x082775d8`) on `FireArms::
      // startedEjecting`: `Ub_LieEjectClip<W>` lying, else
      // `Ub_StandEjectClip<W>`, with the weapon's own `WeaponEjectClip<W>`
      // on its channel (the Garand's en-bloc clip going out). The rig bakes
      // them for a weapon that ejects (`extract_viewmodel.py`
      // `EJECT_FAMILIES`); one baked before has neither, and nothing plays.
      const has = hw.hasClip;
      const eject = stanceClip('eject', stanceFor(page.soldier?.gait, page.soldier?.stance), has);
      if (eject && (typeof has !== 'function' || has(eject))) {
        page.playViewmodelClip?.(hw, eject, { restart: true });
      }
      return;
    }
    if (magazine.autoReload && hw.mags > 0) startReload();
  }

  /** Begin a magazine change. True if one actually started. */
  function startReload() {
    const hw = page.handWeapon;
    const magazine = hw?.data?.magazine;
    if (!hw || !magazine || hw.reload > 0 || hw.mags <= 0) return false;
    // No active item, no magazine change: the ask goes through `handleMessage`
    // like every other item message and is dropped while `c_AsmHideWeapon` is up.
    // This also covers the automatic change `footFire` starts on a dry magazine.
    if (page.itemsLocked()) return false;
    if (hw.rounds >= magazine.size) return false;
    // `allowReloadOnEmptyClipOnly` (the Garand's en-bloc clip): `FireArms::
    // Reload` 0x08289d80 returns before it starts anything while the loaded
    // magazine holds a round (FA-6). The dry magazine's change is the only one.
    if (magazine.reloadOnEmptyOnly && hw.rounds > 0) return false;
    // Not while the last round's fire cycle runs (`hw.cool`, the round's
    // `1 / roundOfFire`): the reload message is refused while
    // `timeToFireFinished` is positive (`handleMessage` 0x082899c8), and the
    // automatic change waits for it the same way (BODY-7). So a Bazooka's
    // one round plays its fire state out, and its camera shake with it,
    // before the arms go to the reload.
    if (hw.cool > 0) return false;
    // Nor while the clip is on its way out (`ejectClipTime`, FA-7): both the
    // reload message and the automatic change test the eject timer.
    if (hw.eject > 0) return false;
    // Nor while the stab under the weapon is not ready to use (FA-11).
    if (altBusy(hw.alt)) return false;
    // `reloadTime` on the engine's tick: `FireArms::Reload` sets the timer
    // as the press's word runs and `handleUpdate` counts it down that tick
    // and each after, in float32 (fire-timer.js `timerTicks`), and the
    // trigger is refused while it runs (GUN-18), so the first round leaves
    // `timerTicks` ticks after the press: 121 for the BAR's 4.0 on the lab
    // (measured on the lab server), where the page's
    // frame clock fired at 119 or 120.
    hw.reloadTicks = timerTicks(magazine.reloadTime ?? 2);
    hw.reload = hw.reloadTicks / 30;
    // The tick this press's word runs on: the next the world steps.
    hw.reloadTick = Number.isFinite(page.world?.ticks) ? page.world.ticks + 1 : null;
    hw.reloadPlayed = false;   // the arms clip plays once per magazine change
    // `FireArms::Reload` triggers the script's Reload slot as it starts (SND-17).
    hw.fire?.playReload?.();
    // `FireArms::Reload` calls setZoom(false): a magazine change drops zoom.
    hw.zoomed = false;
    hw.rezoom = 0;
    if (hw.group) page.guns.setFiring(hw.group, false);
    // The magazine change on his own body, for the chase view. Only the
    // picture: the change itself is the clock above, the same in every view,
    // so unlike retail's a reload begun outside the man finishes.
    page.stabFootBody?.('reload');
    return true;
  }

  // Every round the soldier's own gun fires: the report plays, the magazine
  // empties, the cone blooms, and the view kicks. `onShot` fires for vehicle
  // guns too, so the group is checked first.
  page.guns.onShot = (group, rounds = 1) => {
    const hw = page.handWeapon;
    if (!hw || group !== hw.group) return;
    // A semi-auto pull is one round: the pulse lets go of the trigger on the
    // tick its round leaves, so a later tick of the same frame (a frame that
    // runs two, a gun whose cycle is one tick) cannot fire it again. The pulse
    // itself ends in `footTrigger`, which puts a charged throw's stats back
    // once `fireBarrel` has launched the round with them.
    if (hw.pulse) page.guns.setFiring(group, false);
    // A report that never arrived — a manifest or an mp3 that failed while the
    // page was still pulling the level down — is asked for once more here
    // rather than leaving this weapon silent for the rest of its life.
    // A `fireDelay` weapon started its clip on the trigger — `beginHandFire`,
    // below — and owes its report here, where the round leaves.
    if (!hw.throwBegun) beginHandFire(hw);
    else if (reportsOnRound(hw)) playReport(hw);
    hw.throwBegun = false;
    // The hand-off. A thrown weapon's own mesh goes away for
    // `hideDuringFireTime` at the moment the round is created — that is one
    // statement in `FireArms::Fire`, not two events to line up — so the grenade
    // in the palm and the grenade in the air are never both on screen. Started
    // here because here is where the round leaves: `guns.onShot` is called from
    // `fireShot`, the same call that spawns the projectile.
    // The timer counts whole ticks, the round's own the first (`hideSpan`):
    // 0.4 s is back 12 ticks after the round. One of a tick or less is out on
    // the round's own tick; the frame step below shows the weapon (and runs
    // the spent throw's switch) on the next frame.
    const hide = hw.data?.throw?.hideDuringFireTime;
    if (hide > 0 && hw.weaponNode) {
      hw.hideFire = hideSpan(hide) || Number.MIN_VALUE;
      hw.weaponNode.visible = false;
    }
    // What the pull cost, as `salvo()` charged it (`gunfire.js` hands it in):
    // one round per barrel for a multi-barrel weapon with no
    // `setAsynchronyFire` (BOMB-1), one for a `blastAmmoCount` salvo, whose
    // pellets are one shell (BOMB-13), and none for an unlimited one.
    hw.lastShotAt = performance.now();
    if (Number.isFinite(hw.rounds)) hw.rounds = Math.max(0, hw.rounds - handCharge(group, rounds));
    // The barrel's heat, once a pull however many barrels it fired: one add
    // in `FireArms::Fire`, after the barrel loop (ledger GUN-14). A grenade's
    // charge goes back to 0 instead. Its round's stats stay scaled until the
    // pulse that asked for them ends (`footFire`): `gunfire.js` `fireShot`
    // calls this before `fireBarrel` launches the round, so putting them back
    // here sent every charged throw at the full `velocity`.
    hw.heat?.registerShot(1);
    hw.charge?.spend();
    // A bullet round is resolved against the bots here only on a page whose
    // rounds cannot meet a soldier in flight. Where `guns.bodyCast` is installed
    // (`vehicle-hits.js`) the round itself meets the man's capsules, and a
    // hitscan on top billed every trigger pull twice. A thrown charge is never
    // resolved here (its damage is the explosion's), and neither is a melee
    // swing — both are weapons whose `onShot` carries no projectile down the
    // view axis.
    if (!page.guns?.bodyCast && hw.group?.stats?.projectile && !page.isExplosives(hw.name)
        && !(hw.data?.throw?.fireDelay > 0)) {
      resolvePlayerShotOnBots();
    }
    // A charge just left the hand: remember whose it was, so the plunger knows
    // what to set off after the pack has been swapped out of the hand. The
    // pouch itself was just charged above, on the kit's own entry, which is
    // what keeps it from refilling on the way back from the plunger.
    if (page.isExplosives(hw.name)) page.packThrown(group);
    hw.model.onShot();
    // `cool` is this frame clock's copy of `timeToFireFinished`, which runs
    // whole 1/30 s ticks (`fire-timer.js`, GUN-13): a Greasegun's 9.17 holds
    // the reload and an item change off for 4 ticks, not 0.109 s. The group's
    // own timer (`gun-cycle.js`) gates the next round the same way. A round a
    // `fireDelay` let go starts its timer a tick later (`delayedFireCycle`).
    const cycle = hw.data?.throw?.fireDelay > 0
      ? delayedFireCycle(hw.data?.roundOfFire) : fireCycle(hw.data?.roundOfFire);
    hw.cool = Math.max(hw.cool, cycle);
    finishHandShot(hw);
  };

  /**
   * Ticks from the word that raises an item to the first that its trigger
   * takes. `HandFireArms::enable` (lnxded 0x08293bb0) sets `+0x1fc` and posts
   * message 0x16 to the item 0.1 s ahead (`ObjectManager::postMessage`
   * 0x081a1a90, due = the manager's clock + 0.1); `FireArms::handleMessage`
   * drops every message but 0x16 while `+0x1fc` is set (0x082895f1..
   * 0x08289610), and 0x16 clears it. The manager's clock adds the tick's dt
   * in float32 in `checkMessages` 0x081a2080 (from `updateObjects`, after
   * the tick's input), so the message lands two or three ticks after the
   * raise's and the trigger is taken on the third or fourth: on the lab a
   * BAR held from the raise fired on the fourth in 4 raises of 5 and the
   * third in the other (ledger FA-20). The page waits four.
   */
  const RAISE_TICKS = 4;
  function raising() {
    const t = page.world?.ticks;
    const raised = page.raiseTick;
    // A raise stamped on another world's clock (a level loaded since, whose
    // world counts from 0) holds nothing.
    return Number.isFinite(t) && Number.isFinite(raised) && t + 1 >= raised
      && t + 1 < raised + RAISE_TICKS;
  }

  // Below a microsecond, `hideFire` is out.
  const HIDE_EPSILON = 1e-6;
  // Longest a semi-auto pulse is held waiting for its round: several world ticks.
  const PULSE_CEILING = 0.25;

  /**
   * One round of the medic bag: `BFSoldier::useMedPack()` (`0x082768d0`),
   * the law in `healing-packs.js` `medPackHeals` that the bots and the room
   * server run too: every wounded soldier within `healDistance` of the
   * holder, friend or enemy (the function has no team test), takes
   * `healFactor`, and the holder `selfHealFactor`. `pack` carries the three
   * numbers (`kit-loadout.js` `healingPack`); the amount is per invocation
   * and a held trigger invokes it every tick (pack-charge.js, SUP-34), so
   * holding it pays 7.5 HP/s to every wounded soldier in reach and 4.5 HP/s
   * to the holder, for as long as the bag's charge lasts (6.7 s from full).
   * `apply` false only asks whether anyone is there to heal. Returns whether
   * anyone was healed.
   */
  function useMedPack(pack, apply = true) {
    const world = page.world;
    const me = page.soldier;
    if (!world || !me) return false;
    const soldiers = [];
    for (const [id, player] of world.players) {
      const s = player.soldier;
      if (id === page.LOCAL_PLAYER || !s) continue;
      soldiers.push({ id, x: s.x, y: s.y, z: s.z, armor: world.armorOf(id) });
    }
    const holder = { id: page.LOCAL_PLAYER, x: me.x, y: me.y, z: me.z,
                     armor: world.armorOf(page.LOCAL_PLAYER) };
    const heals = medPackHeals(holder, soldiers, pack);
    if (apply) for (const heal of heals) page.applyHeal?.(heal.id, heal.amount);
    return heals.length > 0;
  }

  /**
   * One round of the wrench: `BFSoldier::useRepairPack()` (`0x08276100`),
   * the law in `healing-packs.js` `repairPackTarget`: nothing while the
   * holder crouches (`getPose() == 1`, `0x0827612d`; the crouched wrench
   * disarms instead, `disarmWithWrench`), no hull the other side holds (the
   * PlayerControlObject's team against the soldier's +0x53c, `0x08276731`),
   * no Armor outside a PlayerControlObject, and of the wounded hulls left
   * within `getRadius() + repairDistance` of their origin the closest, healed
   * by `repairFactor`. (The crouched branch keeps the two projectile templates
   * at `BFSoldierTemplate+0x2a0` / `+0x2b4`, `ExpPackProjectile` and
   * `LandmineProjectile`, which it disarms.)
   *
   * The viewer has no per-object radius to stand in for `getRadius`, so the
   * gate measures to the placed node's bounding-sphere radius, computed once
   * and memoised on the damage-visual entry. Placed armour is
   * `page.damageVisuals` joined to `page.vehicleDamage`, the same pair the
   * splash pass walks; a hull's side is its crew's, or the spawner's stamp
   * (`vehicles.teamOf`, SEAT-27).
   */
  function useRepairPack(pack, apply = true) {
    fire.repairTarget = null;
    const me = page.soldier;
    if (!me) return false;
    if (me.stance === 'crouch') return apply ? Boolean(disarmWithWrench(pack)) : false;
    const hulls = [];
    for (const [owner, visual] of page.damageVisuals ?? []) {
      if (visual?.wrecked || visual?.removed || !visual?.node) continue;
      const veh = page.vehicleDamage?.get?.(owner);
      if (!veh || veh.destroyed || veh.hitPoints >= veh.maxHitPoints) continue;
      const node = visual.node;
      // The engine measures to the object's origin, as the splash pass does
      // (vehicle-hits.js' `splashTargets`), and the gate widens by the hull
      // radius: `getRadius() + repairDistance`.
      if (visual.boundRadius == null) {
        const box = new THREE.Box3().setFromObject(node);
        visual.boundRadius = box.isEmpty() ? 0 : box.getSize(_repairBox).length() / 2;
      }
      const p = node.getWorldPosition(_repairPos);
      hulls.push({ owner, node, hud: node.userData?.hud ?? null,
                   x: p.x, y: p.y, z: p.z, radius: visual.boundRadius, armor: veh,
                   pco: veh.isPco !== false, team: page.vehicles?.teamOf?.(node) ?? 0 });
    }
    const holder = { x: me.x, y: me.y, z: me.z, crouched: me.stance === 'crouch',
                     team: page.world?.player(page.LOCAL_PLAYER)?.team ?? page.deployTeamId ?? 0 };
    const best = repairPackTarget(holder, hulls, pack);
    if (best) fire.repairTarget = best;
    if (best && apply) best.armor.heal(pack.repairHeal);
    return Boolean(best);
  }

  /**
   * One round of the crouched wrench: `useRepairPack`'s disarm branch
   * (`0x082764ed`, SUP-28), the law in `healing-packs.js` `disarmTarget`. The
   * first live `ExpPackProjectile` or `LandmineProjectile` within its own
   * radius plus `disarmMinesDistance` (2.0) of the holder, whoever laid it,
   * leaves the world unexploded (`resetProjectile` `0x082765e4`, `gunfire.js`
   * `retireRound`), and the holder's item 4 (pack) or 5 (mine) takes one round
   * back when it fires that round (`reloadAmmo(1)` `0x082765f6`,
   * `hand-weapon.js` `refundDisarmed`). Returns what was lifted, `{ at,
   * template }` in the page's (and the room's) frame, or null.
   */
  function disarmWithWrench(pack) {
    const me = page.soldier;
    if (!me || me.stance !== 'crouch' || !page.guns?.disarmRounds) return null;
    const hit = disarmTarget({ x: me.x, y: me.y, z: me.z, crouched: true }, page.guns.disarmRounds(), pack);
    if (!hit) return null;
    const { round } = hit;
    page.guns.retireRound(round.shot);
    page.refundDisarmed?.(hit.item, round.template, round.weapon);
    return { at: [round.x, round.y, round.z], template: round.template };
  }

  /** One semi-auto trigger pull, held by `footFire` until its round exists. */
  function pullHandTrigger(hw) {
    page.guns.setFiring(hw.group, true);
    hw.pulse = true;
    hw.pulseShots = hw.group.shots;
    hw.pulseMarks = hw.group.marks ?? 0;
    hw.pulseHeld = 0;
    // A grenade leaves at `velocity × heat` (`fireBarrel`, GUN-14): its charge
    // from the alt-fire button, 1.0 from the fire button (GUN-19).
    if (hw.charge) launchStrength(hw, hw.charge.heat);
  }

  /** This pull's round at `strength` of the weapon's `velocity`: the group's
   *  stats seen through one with the scaled velocity, until the round is out
   *  (`restoreLaunch`). Nothing at full strength. */
  function launchStrength(hw, strength) {
    const group = hw.group;
    // A pulse that never ended (the weapon swapped mid-throw) leaves its
    // scaled stats behind; put them back before this pull's.
    restoreLaunch(hw);
    if (!group || !(strength < 1)) return;
    const base = group.stats;
    hw.launchBase = base;
    group.stats = Object.create(base, {
      velocity: { value: (base.velocity ?? 0) * strength, enumerable: true },
    });
  }

  /** The group's own stats back once the round has left, or the pulse that
   *  asked for it has given up. */
  function restoreLaunch(hw) {
    if (!hw?.launchBase) return;
    hw.group.stats = hw.launchBase;
    hw.launchBase = null;
  }

  function playReport(hw) {
    if (!hw.fire) page.refetchHandFireSound(hw);
    page.playHandFire(hw.fire);
  }

  /**
   * A `fireDelay` weapon sounds when its round leaves, thrown or launched,
   * `fireOnce` or not. The FireArms constructor and `HandFireArms::enable`
   * (lnxded 0x08286db0, 0x08293bb0) load the delay timer (+0x1f4) with
   * `fireDelay` (template +0x1dc, the word `FireArmsTemplate::makeScript`
   * 0x0828e3b0 prints there). `FireArms::Fire` (0x0828a090) finds it running,
   * flags the shot pending (+0x294) and returns before anything else;
   * `handleUpdate` (0x08288890) counts it down only while the shot is pending
   * and calls `Fire` again at zero, and that call reloads the timer, triggers
   * the script's Fire and Fire Loop slots (SND-13) and fires the barrel. The
   * client is the same code (`FireArms__Fire` 0x0053d7b0: the test at
   * 0x0053d85a, the slots at 0x0053d8cc; the countdown at 0x0053e503), and
   * no other path triggers slot 0. FH's and FHSW's rifle grenades bang as the
   * grenade goes in the owner's retail capture; vanilla's hand grenades start
   * `SoFa1.wav`'s 0.9 s `Volume <- Time` gate at the release, not the click.
   */
  function reportsOnRound(hw) {
    return hw.data?.throw?.fireDelay > 0;
  }

  /** The trigger's half of a shot: the report and the arms' fire clip. For every
   *  ordinary weapon it runs from `guns.onShot`, on the round; for a
   *  `fireDelay` weapon the clip starts on the trigger, `fireDelay` ahead of
   *  the round, and the report waits for the round. */
  function beginHandFire(hw, { report = true } = {}) {
    if (report) playReport(hw);
    // PlayOnce arms: one restart per round, blended at the fire state's morph
    // factor and clamped between shots. Looping fire (BAR / Thompson) is owned
    // by updateViewmodelAnimation + the trigger latch — restarting it here
    // would un-freeze a just-released LoopRepeat and keep the post-fire shake.
    // The fire family this stance owes: `Ub_LieFire<W>` when he is prone, the
    // standing one otherwise (the engine declares no crouched fire state).
    const fireName = stanceClip('fire', stanceFor(page.soldier?.gait, page.soldier?.stance),
                                hw.hasClip);
    const fireMeta = hw.clips?.[fireName] || hw.clips?.fire;
    const fireReturnsToReload = /reload/i.test(fireMeta?.returnTo || '');
    const fireLoops = !!(fireMeta?.loop) && !fireReturnsToReload;
    if (!fireLoops) {
      // One swing per round, and for the knife one of its five registered
      // swings — the same `rand() % n` the engine's c_AsmRandom rolls on every
      // entry into the fire state. A lone family plays itself.
      const variants = fireVariantsFor(fireName, Object.keys(hw.actions));
      const pick = variants.length
        ? variants[Math.floor(Math.random() * variants.length)]
        : fireName;
      // A one-shot fire state entered anew restarts its camera shake (CS-9):
      // from the aim state, or once the last one has run out. A pull while it
      // still runs is the state's own `c_PIFire` transition, which restarts
      // the clip and not the shake. `stepViewShake` enters the state.
      if (!(hw.active === pick && hw.actions[pick]?.isRunning())) hw.shake?.enter(null, null);
      page.playViewmodelClip(hw, pick, { restart: true });
      // A knife's swing on his own body, for the outside views: only where
      // the grip's bundle bakes one for this weapon (`foot-body.js`).
      page.stabFootBody?.('swing');
    }
    // A gun's own torso fire on his body, for the chase view on foot; a
    // knife's bundle has none of this kind (`foot-body.js` `fires`).
    page.stabFootBody?.('fire');
  }

  /**
   * The alternate fire (`hw.alt`, `hand-alt-fire.js`): a knife's or a bayonet's
   * stab, on the right button. A press during the primary's own throw wind-up
   * or a reload is spent on nothing.
   */
  function stepAltFire(hw, dt) {
    const alt = hw.alt;
    const pressed = !!page.altQueued;
    if (pressed) page.dropAlt();
    // The stab's message is dropped while the weapon it hangs under reloads,
    // sits out an overheat or runs its fire cycle (`handleMessage`
    // 0x082895c0, the alternate's branch reading its parent's three timers;
    // ledger FA-11): a Garand's round holds the bayonet off for 1 / 6 s.
    const ready = (page.captured || page.params.has('shots'))
      && hw.reload <= 0 && !(hw.throwWind > 0) && !hw.pulse
      && !(hw.cool > 0) && !(hw.heat?.overheatRemaining > 0);
    const { began, fired } = stepAlt(alt, dt, {
      pressed, ready, fire: (group, on) => page.guns.setFiring(group, on),
    });
    const at = page.soldier;
    // The stab sounds as its round leaves, `fireDelay` after the press (the
    // bayonet's 0.12 s, the knife's 0.3 s), as every `fireDelay` weapon does
    // (`reportsOnRound`). His own patch, so his own clock: the soldier is the
    // owner, and a second stab inside the report's hold triggers the patch the
    // first one took instead of waiting for a free one (`world-fire.js`,
    // ledger SND-33).
    if (fired && alt.name && at) page.playWorldShot?.(alt.name, at.x, at.y + 1.4, at.z, at);
    // A sound-only child (`AimSound`) is no stab: no thrust, no swing.
    if (!began || alt.soundOnly) return;
    // His own body's thrust, for the outside views (`foot-body.js`).
    page.stabFootBody?.();
    // The swing, from the weapon's own clips when its rig carries them
    // (`altfire1..N`, `extract_viewmodel.py` FAMILIES); none otherwise, and
    // the stab still lands.
    // A knife's five swings are `altfire1..5`; a bayonet's one is `altfire`.
    const names = Object.keys(hw.actions ?? {});
    const swings = fireVariantsFor('altfire', names);
    const pick = swings.length
      ? swings[Math.floor(Math.random() * swings.length)]
      : (names.includes('altfire') ? 'altfire' : null);
    if (pick) page.playViewmodelClip(hw, pick, { restart: true });
  }

  /** What follows the round out of the barrel: the un-zoom and the kick. */
  function finishHandShot(hw) {
    // `UnZoomBetweenFireTime > 0` (the snipers' 3.0): the fire path flags it
    // and `FireArms::handleUpdate` un-zooms, then re-zooms when the timer
    // runs out — the bolt-cycle un-zoom. The toggle latch itself holds.
    const unzoom = hw.data?.zoom?.unZoomBetweenFire;
    if (unzoom > 0 && hw.zoomed) hw.rezoom = unzoom;
    // `BFSoldier::calcRecoil` (`recoil.js`, ledger FA-22): the shot only
    // arms the soldier's recoil ride -- the two amounts drawn from
    // `setRecoilForceUp` / `LeftRight` (Thompson up 0.21..0.25, leftRight
    // -0.1..0.1) and a 20-tick counter for a `setGoBackOnRecoil` weapon, 8
    // for one without. The world's soldier tick spends it on the look axes:
    // 0.75 of the kick over eight ticks, and for a goBack weapon the same back
    // over the next twelve. Nothing at all without `setHasRecoilForce`.
    if (page.soldier) {
      page.soldier.recoil ??= { count: 0, pitch: 0, yaw: 0, goBack: true, devMod: null };
      // The gun's dice, so a seeded check kicks the same way every run.
      // On a real server, the input index's draw, as the server's own
      // (`recoil.js` `inputRecoilRand`, FA-22; map.html `guns.recoilRandOf`).
      const rand = page.guns.recoilRandOf?.(hw.group) ?? page.guns.rand;
      calcRecoil(page.soldier.recoil, hw.data?.recoil, rand, hw.data?.deviation?.mod);
    }
  };
  // Chained on *after* the raw assignment above, never before: `chainOnShot`
  // captures whatever `guns.onShot` already is at the moment it runs and wraps
  // it, but the hand weapon's own `guns.onShot = ...` right above is a plain
  // reassignment that would discard any wrapper installed earlier in the file,
  // silently taking every manned-gun shot's ammo/heat bookkeeping with it (this
  // bit a first pass: every seat's `FireState` sat frozen at its starting ammo
  // through a full firing test). Splices ammo/heat onto every shot `gunfire.js`
  // fires, vehicle or hand weapon alike — a no-op for any group this track
  // never built a `FireState` for (the aircraft/car path has no magazine model
  // of its own yet; the hand weapon manages its own `hw.rounds` above).
  chainOnShot(page.guns, (group, rounds) =>
    page.fireStates.get(group.node)?.registerShot(rounds));
  // How many rounds a weapon still has in the magazine, so `gunfire.js` can serve
  // BOMB-5's partial salvo: a two-barrel dive bomber down to its last round drops
  // ONE bomb, because `FireArms::Fire` fires only as many barrels as the magazine
  // can pay for. Without this the rack would fire a fixed pair and be charged for
  // two it did not have, handing out a free bomb at the bottom of every magazine.
  // Unlimited when this page never built a `FireState` for the group, which is
  // the honest answer for one.
  // The hand weapon's magazine is `hw.rounds`, not a `FireState`: handed over
  // too, so a multi-barrel hand weapon fires only the barrels its magazine can
  // pay for (BOMB-5) and is charged at all. Unanswered, it read as unlimited
  // and `salvo()` charged it nothing.
  page.guns.roundsLeft = group => {
    const hw = page.handWeapon;
    if (hw && group === hw.group) return Number.isFinite(hw.rounds) ? hw.rounds : Infinity;
    const state = page.fireStates.get(group.node);
    return state && !state.unlimited ? state.ammo : Infinity;
  };

  /**
   * A hand weapon's pull, charged. `rounds` is `salvo()`'s answer. A
   * `blastAmmoCount` weapon (the template's `+0x348` byte, the FireArms
   * extras' `blastAmmoCount`; absent means not set) pays one round for the
   * whole salvo (BOMB-13), and that is enforced here as well as in `salvo()`,
   * so a `salvo()` that has not been told of the flag cannot bill a shotgun's
   * eight pellets as eight shells.
   */
  function handCharge(group, rounds) {
    const stats = group?.stats;
    // An export from before BOMB-13 carries no `blastAmmoCount` key at all
    // (a tree not re-extracted since: FHSW's and EoD's). Its pull keeps the
    // one round it always cost, instead of billing every pellet of a
    // shotgun whose flag the export never wrote.
    if (!stats || !('blastAmmoCount' in stats)) return 1;
    const charge = Math.max(0, Number.isFinite(rounds) ? rounds : 1);
    return stats.blastAmmoCount ? Math.min(1, charge) : charge;
  }
  // And the report. A gun `.ssc` is a one-shot event patch — the muzzle blast,
  // the casing, the crew reloading, the breech — so the round is what plays it,
  // exactly as a hand weapon's own `playHandFire` works two screens up. Chained
  // rather than assigned, for the reason the block above spells out.
  //
  // `vehicleAudio.trigger` reaches every claimed hull's gun patches, so a bot
  // firing a tank's coax is as loud as the player's own — the FPOV assumption
  // stopped at the engine and the guns have the same hole in them.
  chainOnShot(page.guns, group => page.vehicleAudio?.trigger(group?.node));

  // The weapon `footTrigger` stepped this frame, before the world did.
  let stepped = null;
  // Seconds of frames since the page began, for a holstered pack's recharge.
  let packClock = 0;

  /**
   * The medic bag's or the wrench's frame (pack-charge.js, SUP-34), on the
   * 30 Hz grid: each tick a held trigger pulls once (`use`, which answers
   * whether it healed, repaired or disarmed anything; a use that did nothing
   * costs nothing), then the item in hand regains `trunc(reloadTime)`. On
   * the first frame of a raise the holster's debt is paid,
   * `trunc(away x reloadTime x 30)`. The count lives on the kit's entry
   * (`hw.ammo`), so it survives the rig being rebuilt on every switch; the
   * rig in hand is a new raise whenever it is a different rig. Returns the
   * pulls that worked.
   */
  function stepPackCharge(hw, spec, dt, use = null) {
    const entry = hw.ammo;
    if (!entry) return 0;
    const pack = new PackCharge(spec, Number.isFinite(hw.rounds) ? hw.rounds : spec.cap);
    if (entry.packRig !== hw) {
      if (Number.isFinite(entry.packSeen)) pack.raise(packClock - entry.packSeen);
      entry.packRig = hw;
      entry.packTick = 0;
    }
    let worked = 0;
    entry.packTick = (entry.packTick ?? 0) + dt;
    while (entry.packTick >= 1 / PACK_TICK_HZ - 1e-9) {
      entry.packTick -= 1 / PACK_TICK_HZ;
      if (use && pack.pull(use)) worked += 1;
      pack.tick();
    }
    entry.packSeen = packClock;
    hw.rounds = pack.charge;
    return worked;
  }

  /** One use of the pack in hand, for `stepPackCharge`: whether it did
   *  anything. In a room the server runs the use on its own world and hands
   *  the hit points back (`server/room-packs.mjs`), so the page only asks its
   *  copy of the law whether there was anything to do, and names the pull;
   *  the crouched wrench's disarm is the page's to find either way. */
  function usePack(hw, pack) {
    if (page.reportPack) {
      const lifted = pack.kind === 'repair' ? disarmWithWrench(pack) : null;
      const worked = lifted ? true : pack.kind === 'medic' ? useMedPack(pack, false) : useRepairPack(pack, false);
      if (worked) page.reportPack(hw.name, lifted);
      return worked;
    }
    return pack.kind === 'medic' ? useMedPack(pack) : useRepairPack(pack);
  }

  /**
   * The trigger's half of a frame: the item gate, the barrel's heat, the
   * reload clock, the plunger, the packs, the stab and the trigger itself,
   * which is everything that decides whether a gun group is firing. It runs
   * BEFORE the world steps (map.html `frame()`, right after the input phase
   * has sampled the frame's word), so a press takes effect on the first world
   * tick of the frame that sampled it, as a real server fires it on the first
   * word that carries it. Run after the step, as it was until 2026-10-24, a
   * press made in a frame that ran N ticks fired on the next frame's first
   * tick, N ticks late (measured on the lab, 2026-10-24). `live`
   * false (dead, not on foot) runs nothing and forgets the frame's step.
   */
  function footTrigger(dt, live = true) {
    const hw = page.handWeapon;
    const repairHeld = live && hw && page.healingPack?.()?.kind === 'repair'
      && !page.itemsLocked() && page.triggerHeld && (page.captured || page.params.has('shots'))
      && hw.reload <= 0;
    if (!repairHeld) fire.repairTarget = null;
    stepped = live ? hw : null;
    // The packs' clock, run whether or not he has one in hand: a holstered
    // pack is paid what it missed when it is raised (pack-charge.js).
    if (Number.isFinite(dt) && dt > 0) packClock += dt;
    if (!hw || !live) return;
    // The 0.4 m `em_1P_*` sprite in first person, not the 1.76 m mesh; the
    // mesh in the chase view on foot, where the camera is outside the man.
    page.guns.firstPerson = !page.thirdPerson;

    // THE ITEM GATE (`itemsLocked` above has the addresses). While the lower
    // machine's `c_AsmHideWeapon` is up there is **no active item**, so the
    // trigger has nothing under it, the reload clock is not his weapon's any
    // more, the plunger is unreachable, and the first-person rig has nothing to
    // draw. Deliberately NOT a special case on the trigger: the engine never
    // blocks `c_PIFire` (index 8 is untouched by `handleSwimAction`), it takes the
    // item away, and modelling it the other way would leave a swimmer reloading
    // and zooming a weapon he does not have.
    //
    // There is no first-person swim clip to put in the rig's place, and that is
    // read rather than assumed: not one of the ten swim states declares a
    // `set1pAnimation` (the five `set1pAnimationSpeed Ub_*Swim*` lines in
    // `animations/1pAnimationsTweaking.con` tune a clip that was never
    // registered), so the engine's own first-person view of a swimmer is his
    // empty hands. The swimming the owner sees is the third-person body, which
    // `syncFootBody` draws from `swim.gait.glb`.
    const locked = page.itemsLocked();
    if (locked) {
      // Drop anything the trigger had in flight on the tick he went under, the
      // way losing the item does: the group stops firing, the Fire Loop's
      // `stop FinishSample` lets the cycle in flight finish, and no click is
      // banked for the moment he wades back out.
      if (hw.group) page.guns.setFiring(hw.group, false);
      page.releaseHandFireLoop();
      hw.pulse = false;
      hw.throwWind = 0;
      page.dropClick();
      // `FireArms::Reload` drops zoom; having no item at all certainly does.
      hw.zoomed = false;
      hw.rezoom = 0;
    }

    // The barrel cools (and an overheat runs out) on the item's own clock,
    // which, like the reload's below, is not running while he has no item.
    // The trigger goes in first: a held pull the heat refuses is what starts
    // and restarts the lockout (GUN-18), and a pull mid-reload never reaches
    // the heat at all.
    if (!locked && hw.heat) {
      hw.heat.trigger(page.triggerHeld && (page.captured || page.params.has('shots'))
        && hw.reload <= 0);
      hw.heat.step(dt);
    }

    const magazine = hw.data?.magazine;
    const worldTick = page.world?.ticks;
    if (locked) {
      // The reload clock is `FireArms::handleUpdate`'s, and that is not running on
      // an item the soldier does not have: a change begun on the bank finishes
      // where he left it when he wades out, and a dry magazine is not refilled in
      // the water either.
      if (hw.reload > 0 && hw.reloadTick != null && Number.isFinite(worldTick)) {
        hw.reloadTick += worldTick - (hw.reloadSeen ?? worldTick);
      }
    } else if (hw.reload > 0) {
      // A world that counts from below the stamp is a new one (a level
      // loaded mid-change): the change restarts on its clock.
      if (hw.reloadTick != null && Number.isFinite(worldTick) && worldTick + 1 < hw.reloadTick) {
        hw.reloadTick = worldTick + 1;
      }
      if (hw.reloadTick != null && Number.isFinite(worldTick)) {
        // On the world's ticks, as the server counts it: the timer runs
        // `timerTicks(reloadTime)` ticks from the one whose word asked
        // (`reloadTick`), and the first tick after that takes a trigger.
        const left = hw.reloadTicks - (worldTick + 1 - hw.reloadTick);
        hw.reload = left > 0 ? left / 30 : 0;
      } else {
        hw.reload -= dt;
      }
      if (hw.reload <= 0) {
        hw.reload = 0;
        hw.mags -= 1;
        hw.rounds = magazine.size;
        // `ReloadFinished`: a magazine with a round in it is a clip in the gun.
        if (hw.ammo) hw.ammo.clipIn = hw.rounds > 0;
      }
    } else if (magazine) {
      stepDryMagazine(hw, magazine, dt);
    }
    hw.reloadSeen = worldTick;

    // The plunger has no `projectileTemplate` and so no gun group at all, which
    // is why it needs its own trigger: a click on it is a `detonateProjectiles`
    // call, not a round.
    // Both triggers are `handleMessage` message 6, so both are gated: a swimming
    // engineer cannot work the plunger and cannot put a charge down either.
    if (!locked && page.isDetonator(hw.name)) {
      hw.cool = Math.max(0, hw.cool - dt);
      if (page.clickQueued && (page.captured || page.params.has('shots')) && hw.cool <= 0) {
        page.fireDetonator(hw);
      }
    }
    // The healing packs fire like any held trigger — at their own
    // `roundOfFire`, one round per `cool` window — but neither has a gun
    // group to fire through (`MedPack.glb`/`RepairPack.glb` both carry an
    // empty `fireArms`: no muzzle, no projectile), so the group branch below
    // never sees them. Their round is not a round anyway: `handleMessage`
    // message 6 reaches `useMedPack`/`useRepairPack` (above) behind the
    // magazine's ammo test, and both `.ssc` scripts mark the fire patch
    // `loop`, so the report is the Fire Loop following the trigger, released
    // on trigger-up exactly as the group path's `releaseHandFireLoop` does.
    // The kits' own AI tables split the two: the MedPack's `strength` rates
    // Infantry alone (the soldier sweep), the RepairPack's rates only the
    // armour classes (the placed-armour sweep).
    if (!locked && page.healingPack?.()) {
      // The pack's round is paced here, on the frame clock, so the cycle is
      // the timer's whole ticks (`fireCycle`, GUN-13) and what a frame runs
      // past it is carried while the trigger stays down: a held pack's rounds
      // land on the 30 Hz grid at any frame rate. Let go, nothing is owed.
      hw.cool -= dt;
      const held = page.triggerHeld && (page.captured || page.params.has('shots')) && hw.reload <= 0;
      // A `magType 1` pack (pack-charge.js, SUP-34): a held trigger pulls
      // every tick, each use that heals or repairs costs `trunc(roundOfFire)`
      // of its charge, it works only above `trunc(reloadTime)`, and the item
      // in hand regains `trunc(reloadTime)` a tick. The arms and the report
      // below keep the weapon's own cycle. An export without the magazine's
      // `type` keeps the round-a-cycle count.
      const charge = packChargeSpec(hw.data);
      if (charge) {
        const pack = page.healingPack();
        stepPackCharge(hw, charge, dt, held ? () => usePack(hw, pack) : null);
      }
      const firing = held && (charge ? hw.rounds > charge.floor : hw.rounds > 0);
      if (!firing) hw.cool = Math.max(0, hw.cool);
      if (firing && hw.cool <= 0) {
        const pack = page.healingPack();
        hw.cool = Math.max(0, hw.cool + fireCycle(hw.data?.roundOfFire));
        if (!charge && Number.isFinite(hw.rounds)) hw.rounds -= 1;
        beginHandFire(hw);
        // In a room the server runs the pack on its own world and hands the
        // hit points back (`server/room-packs.mjs`): the page's copy heals
        // when the server's does, never ahead of it.
        // The crouched wrench's disarm is the page's to find, the rounds
        // being the page's (the room flies none, `room-hits.mjs`): it lifts the
        // round here and names it to the room, which takes it off every page.
        // A charged pack was used above, a tick at a time.
        if (!charge) {
          if (page.reportPack) page.reportPack(hw.name, pack.kind === 'repair' ? disarmWithWrench(pack) : null);
          else if (pack.kind === 'medic') useMedPack(pack);
          else useRepairPack(pack);
        }
      }
      if (!firing) page.releaseHandFireLoop();
    }
    if (!locked && hw.alt) stepAltFire(hw, dt);
    if (!locked && hw.group) {
      // Whole ticks less a sum of frame times lands a rounding error over 0
      // (61/30 - 122 x 1/60 is 2e-15), which held a bolt rifle's next click a
      // frame, and at 60 fps a tick, past its cycle: the `hideFire` epsilon.
      hw.cool = hw.cool - dt <= HIDE_EPSILON ? 0 : hw.cool - dt;
      // `__setTrigger` stands in for the mouse under ?shots, where headless
      // Chromium never grants pointer lock — the capture gate would otherwise
      // dead-trigger every harness shot.
      // A gun in its overheat delay, or still at full heat, fires nothing
      // (GUN-14): `FireState.canFire`, the vehicle guns' own gate.
      // Nor does a weapon whose stab is under way: the fire message is
      // dropped until the child FireArms is ready again (FA-11).
      const canFire = (page.captured || page.params.has('shots'))
        && hw.reload <= 0 && hw.rounds > 0 && (!hw.heat || hw.heat.canFire)
        && !altBusy(hw.alt) && !raising();
      // A `fireDelay` weapon's round waits for its countdown whether the
      // trigger is `fireOnce` or held (FHSW's Molotov, `Molli`, is not
      // `fireOnce`): `handleMessage` message 6 reaches `Fire` every tick the
      // button is held (GUN-18), and while the shot is pending each of those
      // only flags it pending again, so a held trigger winds up, throws at the
      // end of the delay, and once the round's cycle (`1 / roundOfFire`) is out
      // winds up the next. Its fire clip is not a loop, and neither is its
      // report (`reportsOnRound`).
      const windUp = hw.data?.throw?.fireDelay || 0;
      const heldWindUp = windUp > 0 && !hw.data?.fireOnce;
      if (hw.data?.fireOnce || heldWindUp) {
        // Semi-auto: one queued click becomes exactly one frame of trigger,
        // which `advance` turns into exactly one round; `cool` holds the
        // declared cycle (a No4 works its bolt for 2.7 s); a click inside it
        // is dropped (above).
        // The pulse is held until the round it asked for exists, not for one
        // frame: `guns.advance` runs on the world's 30 Hz tick and this runs per
        // rendered frame, so a one-frame pulse that fell on a frame with no tick
        // in it fired nothing — the grenade stayed in the fist through the whole
        // fling and sank with the raise, on roughly every other throw at 60 fps.
        // `shots` moving is the round; the ceiling only stops a gun that cannot
        // fire (a collider mid-rebuild) from holding the trigger for ever.
        if (hw.pulse) {
          hw.pulseHeld += dt;
          // A marker weapon's pull places a marker and no round (SPOT-1).
          if (hw.group.shots !== hw.pulseShots || (hw.group.marks ?? 0) !== hw.pulseMarks
              || hw.pulseHeld > PULSE_CEILING) {
            page.guns.setFiring(hw.group, false);
            hw.pulse = false;
            restoreLaunch(hw);
          }
        }
        // A `fireDelay` weapon winds up first: `fireDelay` (the grenades'
        // 1.0 s, the rifle grenades' 0.8 s) is the time from the trigger to
        // the round (`reportsOnRound` has the engine's reading). The fire
        // clip pulls the pin and swings through its fling over that span, and
        // `hideDuringFireTime` (0.4) then covers what is left of the grenade's
        // 1.35 s clip before the next one is raised. So the trigger starts
        // the clip, and the trigger pulse that makes the round, and with it
        // the report, waits for the countdown. A weapon swapped or a soldier
        // killed mid-wind-up never throws: `hw` goes with them.
        // Clicks made during a throw are dropped at once: a grenade mashed
        // through its wind-up would follow itself with a second nobody asked
        // for. A rifle's click waits out the frame's tick (above), no longer.
        if (windUp > 0 && (hw.throwWind > 0 || hw.cool > 0)) page.dropClick();
        // A click during the stab is dropped with its message (FA-11).
        if (altBusy(hw.alt)) page.dropClick();
        // The alt-fire throw (GUN-19): a grenade's charge climbs a tick at a
        // time while alt-fire is held, waiting while a throw is under way, and
        // the tick after it is let go throws, as a click does, at the charged
        // strength.
        const released = hw.charge?.step(dt,
          !!page.aimHeld && (page.captured || page.params.has('shots')) && hw.rounds > 0,
          !(hw.throwWind > 0) && !(hw.cool > 0) && !(hw.reload > 0) && !hw.pulse);
        // The trigger this frame: a queued click, or for a held wind-up the
        // button down (a click that came and went between two frames counts).
        // A click is not banked across the cycle. The server takes a
        // semi-auto's press on the tick whose word first carries it and
        // refuses it while the fire, reload or overheat timer runs
        // (`FireArms::handleMessage` 0x082895c0, GUN-18); held on, it does
        // not fire when the timer runs out. On the lab a Colt's taps 3 and 5
        // ticks into its 6-tick cycle, and a press 2 ticks in held 400 ms,
        // fired nothing (measured on the lab server). So a
        // click still queued once a world tick has run since the page first
        // saw it was consumed by a tick that could not fire it, and is gone.
        // A frame that runs no tick keeps it for the next frame's first.
        const worldTick = page.world?.ticks;
        if (!page.clickQueued || !Number.isFinite(worldTick)) {
          hw.clickTick = null;
        } else if (hw.clickTick == null || worldTick < hw.clickTick) {
          hw.clickTick = worldTick;
        } else if (worldTick > hw.clickTick && !heldWindUp && !hw.pulse && !(hw.throwWind > 0)) {
          page.dropClick();
          hw.clickTick = null;
        }
        const pulled = page.clickQueued || (heldWindUp && page.triggerHeld);
        if (hw.throwWind > 0) {
          hw.throwWind -= dt;
          if (hw.throwWind <= 0) {
            hw.throwWind = 0;
            pullHandTrigger(hw);
          }
        } else if (page.clickQueued && !(hw.rounds > 0) && hw.reload <= 0) {
          // Dry, and not mid-reload: the click is spent on nothing. Left queued
          // it was honoured the moment an ammo box refilled the weapon — spam
          // the trigger on an empty grenade pouch and the resupply threw one.
          page.dropClick();
        } else if ((pulled || released) && canFire && hw.cool <= 0 && !hw.pulse) {
          // The fire button throws at full strength: its message sets the
          // heat to 1.0 (GUN-19). A released charge keeps its own.
          if (pulled && !released) hw.charge?.full();
          page.dropClick();
          if (windUp > 0) {
            // The delay timer counts whole ticks too (FA-13), and the press's
            // own tick is the first (`delaySpan`): a 0.4 s `fireDelay` counts
            // 13 and its round leaves 12 ticks after the press, as the lab
            // server recorded; a 0.3 s one 9 ticks after it.
            hw.throwWind = delaySpan(windUp);
            hw.throwBegun = true;
            // Held past the release so a second click cannot start a second
            // wind-up over this one; `onShot` then adds the declared cycle.
            hw.cool = hw.throwWind;
            beginHandFire(hw, { report: !reportsOnRound(hw) });
            // A delay of a tick or less is out on the press's own tick.
            if (!(hw.throwWind > 0)) pullHandTrigger(hw);
          } else {
            pullHandTrigger(hw);
          }
        }
      } else {
        const firing = page.triggerHeld && canFire;
        page.guns.setFiring(hw.group, firing);
        // The Fire Loop follows the trigger, not the rounds: the .ssc's
        // `stop FinishSample` lets the cycle in flight complete on release,
        // on running dry, and on a magazine change alike.
        if (!firing) page.releaseHandFireLoop();
      }
    }
  }

  /**
   * The view's half of a frame: aim blend and FOV, deviation state, the hidden
   * weapon's return and the arms. Runs from `onFoot` after the camera pose is
   * final. The trigger's half (`footTrigger`) ran before the world's step; a
   * caller that did not run it (a harness, a weapon changed during the step)
   * gets it here first, as one call.
   */
  function footFire(dt, input = null) {
    const hw = page.handWeapon;
    if (!hw) return;
    if (stepped !== hw) footTrigger(dt);
    stepped = null;
    page.guns.firstPerson = !page.thirdPerson;
    const locked = page.itemsLocked();

    // The sniper bolt-cycle un-zoom window counts down here; when it empties,
    // the still-set toggle latch zooms the view back in on its own.
    if (hw.rezoom > 0) hw.rezoom = Math.max(0, hw.rezoom - dt);
    const zoomed = !locked && isZoomed();

    // Two fields of view, as the engine keeps them. `zoom.soldierFov`
    // (`SoldierZoomFov`, a factor: the Mp40's 0.9 barely leans in, the
    // Thompson's 0.6 commits) belongs to the ARMS: `BFSoldier::applyFovModifier`
    // multiplies it into `set1pFov` and hands the product to every
    // first-person part through `setFirstPersonFov` (0x004f7120). It eases
    // `0.7·cur + 0.3·target` per visual frame and snaps within 0.001 —
    // `BFSoldier::handleVisualUpdate`, no dt, frame-rate dependent by design.
    // The near pass in frame() draws the rig with it.
    const fovTarget = zoomed ? (hw.data?.zoom?.soldierFov ?? 1) : 1;
    hw.fovCur = Math.abs(fovTarget - hw.fovCur) <= FOV_SNAP
      ? fovTarget
      : 0.7 * hw.fovCur + 0.3 * fovTarget;
    // The world camera is the other: zoom switches it to the weapon's
    // `zoomFov`, a whole field of view in the unit `renderer.fieldOfView 1`
    // uses (radians; the Thompson's 0.5 = 28.6°, a sniper's 0.1 = 5.7°), and
    // back to FOOT_FOV, at once: `FireArms::setZoom` (client 0x005391b0)
    // writes `zoomFov` straight into `RenderView::setFieldOfView` and the
    // unzoom writes the saved FOV back, with no ease (VIEW-12). Only the
    // arms' factor above eases.
    const worldTarget = zoomed && hw.data?.zoom?.fov
      ? hw.data.zoom.fov / DEG_TO_RAD : FOOT_FOV;
    hw.worldFov = worldTarget;
    page.camera.fov = hw.worldFov;
    page.camera.updateProjectionMatrix();
    // And displaces the rig from its hip pose to its zoom pose, eased 25% of
    // the remaining distance per visual frame (0.25f, same function, no dt).
    const at = zoomed ? hw.viewZoom : hw.viewHip;
    hw.pos.x += (at.x - hw.pos.x) * VIEW_EASE;
    hw.pos.y += (at.y - hw.pos.y) * VIEW_EASE;
    hw.pos.z += (at.z - hw.pos.z) * VIEW_EASE;
    hw.rig.position.set(hw.pos.x, hw.pos.y, hw.pos.z);
    // A scoped weapon aims through glass this page does not draw yet; hiding
    // the rifle is the half of the scope view the data can already pay for.
    // And an item that is not enabled is not drawn at all: that is the whole of
    // what first person looks like while swimming.
    hw.rig.visible = !locked && !(hw.data?.zoom?.scope && zoomed);

    // The deviation inputs, named for the engine's PlayerInput channels. Note
    // what is NOT fed: zoom — aiming has no effect on deviation, in either
    // binary. `jumps` gates miscDev: the ticks his body jumped on, which is
    // the engine's bool (c_PIAction while armed on the ground and standing,
    // lnxded 0x08274d7d, ledger DEV-15) -- one raise at the take-off, not one
    // a tick in the air, which put a shot just after landing in a cone 2.5
    // wider than the server's (measured on the lab). `dt` here is the frame's; the model converts it
    // to whole 1/30 s ticks itself (`TICK_HZ`), the engine's simulation step,
    // so the cone decays at the same rate on every monitor.
    //
    // The look is what `updateDeviation` reads off the soldier's stored
    // PlayerInput (DEV-10): the device's held `c_PIMouseLookX/Y` for this
    // frame's ticks (`local-look.js`'s `MouseInput`), in the engine's own
    // unit, before the zoom factor and the recoil ride, which only the
    // view's copy of the input carries.
    hw.model.update(dt, {
      stance: page.soldier.stance,
      throttle: input?.forward ?? 0,
      strafe: input?.strafe ?? 0,
      lookX: page.mouseInput?.x ?? 0,
      lookY: page.mouseInput?.y ?? 0,
      jumps: page.soldier.takeJumpTicks?.() ?? 0,
    });

    // `hideDuringFireTime` running out puts the weapon back in the hand, which
    // the engine does unconditionally: `handleUpdate` (0x08288890) shows the
    // visual again, and only then, for a `fireDelay` weapon whose throw spent
    // its loaded magazine's last round, runs `fireFinished` and
    // `BFSoldier::selectBestLoadedWeapon` (0x082890e0..0x08289135, ledger
    // FA-14), whatever `changeWeaponWhenNoAmmo` says. The page took the round
    // off at the throw, so the magazine that held one then is empty now.
    // Nothing hides a weapon for running dry: the switch is what takes a spent
    // grenade out of the hand (`kit-select.js`).
    let switched = false;
    if (hw.hideFire > 0) {
      hw.hideFire -= dt;
      // Whole ticks less a sum of frame times lands a rounding error off 0
      // (12/30 - 24 x 1/60 is 1e-17), which would hold the weapon a frame more.
      if (hw.hideFire <= HIDE_EPSILON) {
        hw.hideFire = 0;
        if (hw.weaponNode) hw.weaponNode.visible = true;
        if (hw.data?.throw?.fireDelay > 0 && !(hw.rounds > 0)) {
          switched = !!page.selectBestLoadedWeapon?.();
        }
      }
    }
    // And `BFSoldier::handlePlayerInput` (0x08275c24..0x08275c52), every tick
    // the held item's `getTotalAmmo` is 0 and it says `changeWeaponWhenNoAmmo
    // 1`, once its last round's cycle is over (`kit-select.js` `wantsSwitch`).
    if (!switched && hw === page.handWeapon && wantsSwitch(hw)) {
      switched = !!page.selectBestLoadedWeapon?.();
    }
    // The weapon just put away is gone; its arms are not this frame's.
    if (switched) return;

    // The arms last, once the reload clock and the trigger have settled what
    // this frame is: a reload begun above starts its clip this same frame. Not
    // while the item gate is shut: the rig is not drawn, and a fire or reload clip
    // must not run itself out behind the water — the engine's upper machine is in
    // `Ub_Floating`, which declares no 1P clip at all.
    if (!locked) page.updateViewmodelAnimation(hw, dt);
    stepViewShake(hw, dt, locked);
  }

  /**
   * The upper machine's camera shake for this frame (`fire-shake.js`, ledger
   * CS-8..CS-11): the state the arms are in, entered when it changes, and one
   * frame of its shake, which the page puts on the drawn view
   * (`soldierKit.shakeView`). The family the rig plays is the upper state
   * (`Ub_Fire<W>`, `Ub_LieFire<W>`, `Ub_StandAim<W>` ...), and its shake rides
   * in the viewmodel's clip extras. With no item (swimming) the machine is in
   * a state that declares none.
   */
  function stepViewShake(hw, dt, locked) {
    hw.shake ??= new CameraShake();
    const family = locked ? null : hw.active;
    const key = family ? `${hw.name}:${family}` : null;
    if (key !== hw.shake.key) hw.shake.enter(key, family ? hw.clips?.[family]?.cameraShake : null);
    hw.shake.update(dt, hw.viewShake ??= {});
    hw.viewShakeFresh = true;
  }

  Object.assign(fire, {
    DEG_TO_RAD,
    beginHandFire,
    footFire,
    footTrigger,
    isZoomed,
    startReload,
    stepDryMagazine,
  });
  return fire;
}
