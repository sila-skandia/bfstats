/**
 * The in-game HUD's vehicle and gun side: the Vehicle/* variables, the seat
 * dots, the ammo and reload bars, and the crosshair. Split out of
 * `hud-feed.js`, which keeps the HUD itself and the sprite pack.
 *
 * Built once by the page. `page` hands in what it reads of the rest of the
 * page, as getters (a binding the page reassigns is read live):
 * `aircraft`, `bust`, `car`, `crossHairColor`, `crosshairEl`,
 * `bots`, `fireStateFor`, `forgetOccupiedVehicle`, `fullmapBox`, `gameHud`,
 * `handWeapon`, `hudPaths`, `isZoomed`, `itemsLocked`, `LOCAL_PLAYER`,
 * `localName`, `mannedActive`, `mannedGuns`, `netOccupiedVehicleId`, `occupancy`,
 * `occupiedVehicleDamage`, `occupiedVehicleIdFor`, `optOnFoot`, `repairTarget`, `renderer`,
 * `replayAim`, `roomClient`, `roomJoined`, `soldier`, `vehicleGuns`, `view`, `world`;
 * and `guns` (the live rounds, for the friendly-mine icon).
 */

import { ammoTypeOf, crossGunOf } from './fire-state.js';
import { modulateSprite } from './map-sprites.js';
import { friendlyMineNear } from './mine-icon.js';
import { VehiclePlayersList, VEHICLE_PLAYERS_VARS, hudPlayerName } from './vehicle-players.js';

/** The HUD's virtual screen, the frame the cross is measured in. */
const CROSSHAIR_VIRTUAL = [800, 600];

/** HUD units per degree of the weapon's whole deviation, floor included:
 *  `Game.setCrossHairRadius 5` and `Game.setCrossHairSize 5` in the shipped
 *  `Game/Init/Menu.con`. The feed writes `CrossHair/Radius` = total x the
 *  first and `CrossHair/Deviation` = total x the second; `BfCrosshairNode`
 *  draws each arm from Radius off centre out to its rect's half-size (10)
 *  plus Deviation. No camera term: the gap is the same zoomed or not
 *  (XHIT-14, XHIT-15). */
const CROSSHAIR_RADIUS_PER_DEGREE = 5;
const CROSSHAIR_SIZE_PER_DEGREE = 5;

/** The two factors as the page holds them now: `game.crossHairRadius` and
 *  `game.crossHairSize` (the console's `Game.setCrossHairRadius 5` /
 *  `setCrossHairSize 5` are those properties through the set strip, CON-15)
 *  write them, the CrossHair group's `+0x3c` and `+0x40` (XHIT-15). */
export const CROSSHAIR_FACTORS = { radius: CROSSHAIR_RADIUS_PER_DEGREE, size: CROSSHAIR_SIZE_PER_DEGREE };

/** `game.serverCrossHairCenterPoint` -- 1 in the shipped
 *  `Settings/ServerSettings.con` -- which the owner's recording shows as a
 *  1x1-unit dot below and right of centre, the layout's `ShowCenterPoint`
 *  fill at (400,300). The Wake footage the cross was first measured on had
 *  none, so that server ran with it off. */
const SERVER_CROSSHAIR_CENTER_POINT = true;

/**
 * `Ammo/NumberOfWeaponIcons` for a seat's HUD block: which copy of the ammo
 * panel `menu/InGame` paints. The layout gates every primary leaf -- the
 * panel backdrop, the icon, the bar, the count -- on `== 1` and every
 * secondary one on `== 2` (VHUD-10, verify-r2.md R2-13), so a 0 paints no
 * weapon box at all.
 *
 * The value is the seat's own `setNumberOfWeaponIcons`, and an undeclared one
 * is 0: the PlayerControlObjectTemplate constructor zeroes the field the
 * setter writes (lnxded `setNumberOfWeaponIcons` 0x0831b650 stores to
 * `+0x1b0`; both constructors, 0x08319593 and 0x08319813, write 0 there).
 * Vanilla declares it on every seat with a gun and on none without: the
 * Willys, the M3A1 driver and its four passengers say only `setPrimaryAmmoBar
 * ABNone`. This used to fall back to 1, and the primary icon leaf, fed no
 * `PrimaryAmmoIcon`, drew its literal `icon_cannon` -- the shell the owner saw
 * in a jeep's weapon box, which retail does not draw.
 */
export function weaponIconCount(hud) {
  return hud?.numberOfWeaponIcons ?? 0;
}

/** A seat with no guns: one shared empty list, not one a frame. */
const NO_GUNS = Object.freeze([]);

/**
 * The vehicle reload bars' value, retail's feeder (ledger VHUD-10, client
 * `Vehicle::updateAmmoBar` 0x006d6af0): `f = reloadLeft / reloadTime` while
 * more than 0.1 s of reload is left (0.1f at 0x008c53cc), else
 * `f = fireLeft / interval` while more than 0.1 s of the shot interval is
 * left, else 0; the bar is `1 - f`. `interval` is the weapon's `1 /
 * roundOfFire` (`FireArms+0x264`, 0x0053cc1a). No overheat term. Shared by
 * the live seat (`readyFraction` below) and the replay (`replay-hud.js`).
 */
export function reloadBarValue(reloadLeft, reloadTime, fireLeft, interval) {
  let f = 0;
  if (reloadLeft > 0.1) f = reloadTime > 0 ? reloadLeft / reloadTime : 0;
  else if (fireLeft > 0.1 && interval > 0) f = fireLeft / interval;
  return 1 - f;
}

export function createVehicleHud(page) {
  const vehicleHud = {};

  // --- feeding the vehicle/gun HUD variables (BRIEFING2.md's contract) -------
  //
  // P1's painter (`viewer/hud.js`, a parallel track not yet merged into this
  // worktree) reads `window.__hud.vars`, keyed by the engine's own MemeFile
  // names exactly as `hud-layout.json` binds them. This track never paints —
  // every write below is a plain assignment behind an optional-chained lookup,
  // a documented no-op until that painter exists, and every value this seat
  // does not currently have is cleared (`delete`d, not set false/0) so the
  // painter's own culling rule ("unknown stays absent, cull the group") sees an
  // honest table rather than an invented zero.
  const HUD_VEHICLE_VARS = [
    'Vehicle/ShowVehicleIcon', 'Vehicle/VehicleIcon',
    'Vehicle/ShowTurretIcon', 'IconLookRotation',
    'Vehicle/VehicleHitPoints', 'Vehicle/VehicleMaxHitPoints',
    'Ammo/NumberOfWeaponIcons',
    'Ammo/PrimaryAmmoIcon', 'Ammo/PrimaryAmmoBar',
    'Ammo/PrimaryAmmo', 'Ammo/PrimaryAmmoText', 'Ammo/MaxPrimaryAmmo', 'Ammo/PrimaryMag',
    'Ammo/SecondaryAmmoIcon', 'Ammo/SecondaryAmmoBar',
    'Ammo/SecondaryAmmo', 'Ammo/SecondaryAmmoText', 'Ammo/MaxSecondaryAmmo',
    'Ammo/ReloadTime', 'Ammo/ReloadTimeSecondary', 'Overheat/OverHeat',
    // The depot icons and the mine warning as the seat wrote them
    // (`feedSeatedIcons`); on foot `soldier-view.js` writes them again.
    'ShowRepairIcon', 'ShowHealIcon', 'ShowReloadIcon', 'ShowMineIcon',
    // VHUD-11/VHUD-2: the seat-occupancy dots. One shared `Occupied/OccupiedData`
    // backs all six leaves (an array here, indexed by the leaf's own
    // `position`), and each dot's place inside the 128x128 vehicle icon is a
    // `Vehicle/VehiclePos/VehiclePosX<n>`/`Y<n>` pair — the layout's own
    // spelling, which nests the group (`test_hud_layout.py` has it verbatim).
    'Occupied/OccupiedData',
    ...Array.from({ length: 6 }, (_, i) => [
      `Vehicle/VehiclePos/VehiclePosX${i + 1}`,
      `Vehicle/VehiclePos/VehiclePosY${i + 1}`,
    ]).flat(),
    // The crew list (`vehicle-players.js`, VHUD-16..VHUD-18).
    ...VEHICLE_PLAYERS_VARS,
  ];

  /** Who shares the vehicle (`vehicle-players.js`): the engine's
   *  `ShowVehiclePlayers` and its rows, with the layout's own timeout. A name
   *  is drawn in the list's `standard6` face, decoded where the face has the
   *  glyphs for it. */
  vehicleHud.players = new VehiclePlayersList({
    display: name => hudPlayerName(name, page.gameHud?.fonts?.get('standard6')?.meta?.glyphs ?? null),
  });

  function setHudVar(name, value) {
    const table = window.__hud?.vars;
    if (!table) return;
    if (value === null || value === undefined) delete table[name];
    else table[name] = value;
  }

  function clearVehicleHud() {
    // Out of the seat: `0x006d6de0` drops the list's flag with the icon's.
    vehicleHud.players.leave();
    for (const name of HUD_VEHICLE_VARS) setHudVar(name, null);
    // The dot feed's memo goes with them, or re-entering the same vehicle at
    // the same seat would leave all thirteen variables deleted and never
    // rewritten. The cached room id is the same kind of stale-on-exit state:
    // every exit path (setPilot off, exitVehicle, exitManned) funnels here
    // through `leaveSeat`.
    vehicleHud.seatDotsFor = null;
    vehicleHud.seatDotsSig = null;
    page.forgetOccupiedVehicle();
  }

  // R2-8 (verify-r2.md's corrected report): the client's own case-sensitive
  // decode of `setPrimaryAmmoBar`/`setSecondaryAmmoBar`. A name it does not
  // recognise — a mod's typo, or the ambiguous bare `ABAmmoBar` vanilla itself
  // never disambiguates — silently becomes 7, the client's own default, not an
  // extraction bug.
  const AMMO_BAR_CODES = {
    ABNone: 0, ABAmmoBarOnly: 1, ABAmmoBarHeatBar: 2, ABAmmoBarReloadBar: 3,
    ABHeatBarOnly: 4, ABReloadBarOnly: 5, ABIconOnly: 6,
  };
  function ammoBarCode(name) {
    return name == null ? null : (AMMO_BAR_CODES[name] ?? 7);
  }

  /**
   * `IconLookRotation` for the seat currently manned, in radians, or
   * `undefined` when this seat has no dial to draw.
   *
   * Un-negated on purpose: this is the engine's own value, positive to the
   * controlled PCO's right, and `hud.js` owns the canvas-versus-`RotateEffect`
   * sign flip. See `feedVehicleHud`.
   */
  function turretDialAngle() {
    if (!page.occupancy?.showsTurretIcon(insideView())) return undefined;
    return page.occupancy.turret?.turretYawRadians();
  }

  // The seat-dot feed's memo: the vehicle it was last written for and the
  // state signature it wrote. The positions are template data and never move,
  // and the states only move when the local player switches seats or a room
  // player enters, leaves or switches seats in this vehicle — so the table is
  // rewritten on a change, not on every frame, and `frame()` can afford to ask
  // every frame whether anything changed.
  vehicleHud.seatDotsFor = null;
  vehicleHud.seatDotsSig = null;

  /** The room's other players seated in THIS vehicle, as the `{ seat, team }`
   *  rows `seatDots()` takes: `seat` in the occupancy's own position numbering
   *  (the snapshot's `seatIndex` is that index — `netcode-render.js` seats its
   *  replicas by the same law), `team` the server's team id. Empty when not in
   *  a room or when this vehicle has no room table id: single-player has no
   *  other occupants, and a vehicle the room does not track cannot be matched.
   *
   *  The table id is computed lazily rather than only on entry, because entry
   *  can happen before the first snapshot lands — `netVehicleIdFor` needs a
   *  pose to match against, and a null computed too early would otherwise stay
   *  null for the whole ride. */
  function remoteSeatOccupants() {
    if (!page.roomJoined || !page.roomClient || !page.occupancy) return [];
    if (page.occupiedVehicleIdFor(page.occupancy.root) == null) return [];
    const out = [];
    for (const slot of page.roomClient.remoteSlots()) {
      const p = page.roomClient.remotePlayer(slot);
      if (p && p.seated && p.inVehicle && p.vehicleId === page.netOccupiedVehicleId
          && Number.isInteger(p.seatIndex)) {
        out.push({ seat: p.seatIndex, team: page.roomClient.teamOf(slot) });
      }
    }
    return out;
  }

  /** The other occupants of the hull the human sits in -- bots, on this page --
   *  as the same `{ seat, team }` rows, from the hull's own seat map. */
  function hullSeatOccupants() {
    const seat = page.occupancy;
    if (!seat) return [];
    const out = [];
    for (const [seatId, playerId] of seat.instance.seats) {
      if (playerId === page.LOCAL_PLAYER) continue;
      out.push({ seat: seat.order.indexOf(seatId), team: page.world?.player(playerId)?.team ?? 0 });
    }
    return out;
  }

  function feedSeatDots() {
    if (!page.occupancy) return;
    const dots = page.occupancy.seatDots([...remoteSeatOccupants(), ...hullSeatOccupants()],
      page.roomClient?.hello?.team ?? page.world?.player(page.LOCAL_PLAYER)?.team ?? 0);
    const sig = dots.map(d => d.state).join(',');
    if (vehicleHud.seatDotsFor === page.occupancy && sig === vehicleHud.seatDotsSig) return;
    vehicleHud.seatDotsFor = page.occupancy;
    vehicleHud.seatDotsSig = sig;
    setHudVar('Occupied/OccupiedData', dots.map(d => d.state));
    for (let i = 0; i < 6; i++) {
      const dot = dots[i];
      setHudVar(`Vehicle/VehiclePos/VehiclePosX${i + 1}`, dot?.x ?? null);
      setHudVar(`Vehicle/VehiclePos/VehiclePosY${i + 1}`, dot?.y ?? null);
    }
  }

  /** The hull's crew by seat, as the crew list reads `getPcos()`: entry `i`
   *  is whoever sits in the occupancy's seat `i` -- the local player, a room
   *  or server player (the relay's roster names bots and real players
   *  alike), or one of this page's bots -- as `{ id, name }`, else null. */
  function crewBySeat() {
    const seat = page.occupancy;
    if (!seat) return [];
    const crew = new Array(seat.order.length).fill(null);
    const put = (at, id, name) => {
      if (Number.isInteger(at) && at >= 0 && at < crew.length && !crew[at]) crew[at] = { id, name };
    };
    put(seat.order.indexOf(seat.activeSeatId), 'local', page.localName?.() ?? 'Player');
    if (page.roomJoined && page.roomClient && page.occupiedVehicleIdFor(seat.root) != null) {
      for (const slot of page.roomClient.remoteSlots()) {
        const p = page.roomClient.remotePlayer(slot);
        if (p && p.seated && p.inVehicle && p.vehicleId === page.netOccupiedVehicleId
            && Number.isInteger(p.seatIndex)) {
          put(p.seatIndex, `slot:${slot}`, page.roomClient.nameOf(slot) ?? `Player ${slot}`);
        }
      }
    }
    for (const [seatId, playerId] of seat.instance.seats) {
      if (playerId === page.LOCAL_PLAYER) continue;
      const bot = page.bots?.find?.(b => b.playerId === playerId);
      put(seat.order.indexOf(seatId), `bot:${playerId}`, bot?.name ?? String(playerId));
    }
    return crew;
  }

  /** The crew list, once a frame while seated: a new hull or a new crew
   *  rebuilds it (the engine's enter and exit handlers), then the frame. */
  function feedVehiclePlayers() {
    if (!page.occupancy) return;
    const crew = crewBySeat();
    vehicleHud.players.observe(page.occupancy.root, crew);
    vehicleHud.players.frame(page.gameHud?.vars);
    // The same crew, for `entered your vehicle` / `left your vehicle`
    // (comms.js `observeCrew`).
    page.observeCrew?.(page.occupancy.root, crew);
  }

  /** A number key in a seat, 0-based (`c_PIMenuSelect1..6`, `0x006d7a00`):
   *  the list comes up whatever the key does to the seat. */
  function vehiclePlayersKey(position) {
    if (!page.occupancy) return;
    vehicleHud.players.observe(page.occupancy.root, crewBySeat());
    vehicleHud.players.press(position);
  }

  /**
   * Is the camera in the engine's view mode 3 — the inside view?
   *
   * Every seat has a `VehicleCamera` now and two of its modes are mode 3: the
   * cockpit and the nose cam, which is the same Camera with its eye displaced.
   * A seat with no rig yet (the frame between a mount and `buildSeatView`) is
   * inside, which is where every seat opens.
   */
  function insideView() {
    return page.view ? page.view.inside : !!page.occupancy;
  }

  /**
   * Push this vehicle's `Vehicle/*`/`Ammo/*` HUD block into `hud.vars`. Called
   * once on entry and every seat switch (icon/bar/hitpoints are effectively
   * static between those), and every tick from `manned()` so a manned gun's
   * live ammo/heat actually moves.
   */
  function feedVehicleHud() {
    if (!page.occupancy) return;
    const rootHud = page.occupancy.seatInfo(page.occupancy.rootId)?.hud;
    const seatHud = page.occupancy.activeHud();
    setHudVar('Vehicle/ShowVehicleIcon', true);
    setHudVar('Vehicle/VehicleIcon', seatHud?.vehicleIcon ?? null);
    // The turret dial (`vehicleIcon`'s other three sprites, VHUD-7's rects): a
    // fixed back plate and barrel with the hull's own icon rotating underneath,
    // which is how a tank commander reads where the hull is pointing relative
    // to where he is looking.
    //
    // The angle is the engine's own `IconLookRotation` (VHUD-9, client
    // `0x006ae5d9`–`0x006ae616`):
    //
    //   IconLookRotation = atan2(dot(pcoRight, camForward),
    //                            dot(pcoForward, camForward))     // radians
    //
    // positive to the PCO's right, about the CONTROLLED PCO's own axes — the
    // hull, for a tank driver. For a seat whose camera rides the turret that is
    // the turret's own traverse, which is what `turretYawRadians()` returns.
    //
    // It replaced `headingRadians()`, and the swap is one half of a PAIR: that
    // accessor carries `seats.js`'s `RIG_SIGN.yaw = -1`, and `hud.js` used to
    // rotate the sprite clockwise (canvas `rotate(+θ)`) where the engine's
    // `RotateEffect` is counter-clockwise. Two errors cancelling, which is why
    // the dial looked right. `hud.js` now rotates by `-angle`; feed it the
    // negated value again and every dial mirrors.
    //
    // Gated, for now, on there being a traverse to show at all. VHUD-9's real
    // trigger is `(seatCamera.viewMode == 3) && pcoTemplate.hasTurretIcon`, and
    // `setHasTurretIcon` only reached the extract in this round's `con.py`
    // change, so a scene baked before it has no field to read. Handled where
    // the gate is, not here.
    const heading = turretDialAngle();
    setHudVar('Vehicle/ShowTurretIcon', heading === undefined ? null : true);
    setHudVar('IconLookRotation', heading === undefined ? null : heading);
    // The seat-occupancy dots (VHUD-11). `in-game-hud.md` used to record their
    // positions as "live-bound per vehicle", i.e. carried by nothing the
    // extractor could reach; they are `setVehicleIconPos` on each seat's own
    // PlayerControlObject, and `con.py` simply had no hit for the word. Fed as
    // one shared state array (`Occupied/OccupiedData`, which is what the layout
    // binds — one `BfOccupiedVehicleData` object backs all six leaves) plus a
    // position pair per dot. A seat whose extract predates the word feeds no
    // pair and `hud.js` keeps the layout's own literal rect.
    //
    // Called here for the entry frame and on every seat switch; `frame()` also
    // calls it every frame, because a room player can change this vehicle's
    // occupancy at any moment. The feed's signature memo makes both cheap.
    feedSeatDots();
    // R2-31 (corrected, verify-r2.md): hitpoints/armor live on the root PCO
    // only, one Armor shared by every seat — never a nested seat's own value.
    //
    // Live when this vehicle is one the damage set knows about, and the template's
    // static number otherwise. Before the Armor existed this could only ever print
    // the authored maximum, so the bar never moved no matter what hit you.
    const live = page.occupiedVehicleDamage();
    setHudVar('Vehicle/VehicleHitPoints',
              live ? live.hitPoints : (rootHud?.hitpoints ?? null));
    setHudVar('Vehicle/VehicleMaxHitPoints',
              live ? live.maxHitPoints : (rootHud?.maxHitpoints ?? null));
    const soldierArmor = page.soldierArmor;
    if (soldierArmor && !page.soldierDead) {
      setHudVar('Soldier/SoldierHitPoints', soldierArmor.hitPoints);
      setHudVar('Soldier/SoldierMaxHitPoints', soldierArmor.maxHitPoints);
    }
    // Which copy of the ammo panel `menu/InGame` paints (`weaponIconCount`).
    setHudVar('Ammo/NumberOfWeaponIcons', weaponIconCount(seatHud));
    setHudVar('Ammo/PrimaryAmmoIcon', seatHud?.primaryAmmoIcon ?? null);
    setHudVar('Ammo/PrimaryAmmoBar', ammoBarCode(seatHud?.primaryAmmoBar));
    setHudVar('Ammo/SecondaryAmmoIcon', seatHud?.secondaryAmmoIcon ?? null);
    setHudVar('Ammo/SecondaryAmmoBar', ammoBarCode(seatHud?.secondaryAmmoBar));
    // Live ammo/heat: manned seats via `manned()`; drivetrain roots via
    // `drive()`/`pilot()` (T4a) — both step FireState and gate `canFire`, so
    // `chainOnShot` is not orphaning counters on the Sherman cannon/coax.
    //
    // A seat's `fireArms` array can hold two nodes (R2-30: the Sherman's root
    // declares `NumberOfWeaponIcons 2`, cannon then coax) — `nodes[0]`/`[1]` is
    // this viewer's stand-in for "primary"/"secondary" weapon-icon slot, the
    // same declaration-order assumption SEAT-22's own seat-position map already
    // rests on; the extracted data has no independent primary/secondary tag to
    // cross-check it against.
    const nodes = seatGunNodes();
    const primary = nodes[0] ? page.fireStateFor(nodes[0]) : null;
    const secondary = nodes[1] ? page.fireStateFor(nodes[1]) : null;
    // `hud-layout.json`'s vehicle-skin ammo panel prints `Ammo/{Primary,Secondary}
    // AmmoText` (registered by a DIFFERENT client function, R2-12, than the
    // `PrimaryAmmo`/`MaxPrimaryAmmo`/`PrimaryMag` trio) -- the soldier-skin
    // panel's own text binds `Ammo/PrimaryAmmo` directly instead (R1-20), so this
    // second name is unique to the vehicle layout and was missing entirely: a
    // seated ammo panel (Defgun, Sherman) drew its icon and bar but never its
    // number. Neither verify-r2.md nor hud-layout.json's own notes say whether
    // the real engine ever lets `*AmmoText` diverge from the live count; mirrored
    // here rather than left unfed, since an unfed one is a confirmed-wrong "no
    // number ever" and a mirrored one is at worst a guess about a case nothing
    // surveyed exercises.
    setHudVar('Ammo/PrimaryAmmo', primary && !primary.unlimited ? primary.ammo : null);
    setHudVar('Ammo/PrimaryAmmoText', primary && !primary.unlimited ? primary.ammo : null);
    setHudVar('Ammo/MaxPrimaryAmmo', primary ? primary.stats.magSize : null);
    setHudVar('Ammo/PrimaryMag',
      primary ? (primary.magsLeft === Infinity ? -1 : primary.magsLeft) : null);
    setHudVar('Ammo/SecondaryAmmo', secondary && !secondary.unlimited ? secondary.ammo : null);
    setHudVar('Ammo/SecondaryAmmoText', secondary && !secondary.unlimited ? secondary.ammo : null);
    setHudVar('Ammo/MaxSecondaryAmmo', secondary ? secondary.stats.magSize : null);
    // `hud-layout.json` binds exactly one `Overheat/OverHeat` (no "...Secondary"
    // variant) shared by both panels' heat-bar copy — R2-30's own Sherman is the
    // real case this matters for, since its heat weapon is the coax (secondary),
    // not the cannon (primary): reading only `nodes[0]` would silently show no
    // heat at all while the coax cooked. No array/closure here — this runs every
    // tick `manned()` steps (rule 5, features/mesh-viewer-performance/README.md).
    const heated = primary?.hasHeat ? primary : secondary?.hasHeat ? secondary : null;
    setHudVar('Overheat/OverHeat', heated ? heated.heat : null);
    // Both reload-bar copies are the client's own feeder (ledger VHUD-10,
    // `Vehicle::updateAmmoBar` 0x006d6af0): first weapon to `ReloadTime`,
    // second to `ReloadTimeSecondary`, each `1 - f` (full when ready).
    // `readyFraction` is a module-level function, not a closure allocated here,
    // for the same per-tick reason as `heated` above.
    setHudVar('Ammo/ReloadTime', readyFraction(primary, nodes[0]));
    setHudVar('Ammo/ReloadTimeSecondary', readyFraction(secondary, nodes[1]));
    feedSeatedIcons(nodes);
  }

  /** Show the repaired hull's current health in the normal vehicle health
   *  panel while a standing engineer holds the wrench on it. This is a browser
   *  usability addition: retail target-health presentation during wrench use
   *  remains unconfirmed. */
  function feedRepairProgress() {
    const target = page.repairTarget;
    if (!target || page.occupancy || !page.optOnFoot?.checked || !target.armor) return;
    setHudVar('Vehicle/ShowVehicleIcon', true);
    setHudVar('Vehicle/VehicleIcon', target.hud?.vehicleIcon ?? null);
    setHudVar('Vehicle/ShowTurretIcon', false);
    setHudVar('IconLookRotation', null);
    setHudVar('Vehicle/VehicleHitPoints', target.armor.hitPoints);
    setHudVar('Vehicle/VehicleMaxHitPoints', target.armor.maxHitPoints);
  }

  // --- the depot icons and the mine warning, seated ---------------------------
  //
  // `MenuMapNode::onPaint` writes `ShowRepairIcon`, `ShowHealIcon`,
  // `ShowReloadIcon` and `ShowMineIcon` every paint for the local player,
  // seated or not (gap audit 2026-11-12, entries 44 and 23). On foot the
  // writer is `soldier-view.js`; in a seat it is here, by the seated halves of
  // the three `show*IconInMenu` predicates (`supply.js` `seatedIcons`, SUP-5,
  // SUP-17) and the 30 m mine radius (`mine-icon.js`). Scratch objects: this
  // runs every frame in a seat. Cost: one pass over the level's depots (52 on
  // Wake) and, for the mine, one over the live rounds.
  // World places read off `matrixWorld` (the last render's, a frame old at
  // most): no vector class is imported here.
  const seatAt = { x: 0, y: 0, z: 0 };
  const rootAt = { x: 0, y: 0, z: 0 };
  const worldPlace = (node, into) => {
    const e = node.matrixWorld.elements;
    into.x = e[12]; into.y = e[13]; into.z = e[14];
  };
  const bodyAt = { x: 0, y: 0, z: 0 };
  const seatProbe = { team: 0, root: null, x: 0, y: 0, z: 0, rootX: 0, rootY: 0, rootZ: 0,
                      bodyX: 0, bodyY: 0, bodyZ: 0, template: null, ammoTags: [] };
  const seatIcons = { repair: false, heal: false, reload: false };
  const mineViewer = { alive: true, seated: true, kit: null, team: 0, x: 0, y: 0, z: 0 };
  // A round's side: its firer's in the world, else (a room's remote player,
  // whose rounds are drawn here under their slot) the roster's.
  const mineTeamOf = firer => (firer == null ? null
    : page.world?.player(firer)?.team
      ?? (page.roomJoined && Number.isInteger(firer) ? page.roomClient?.teamOf?.(firer) || null : null));

  function feedSeatedIcons(nodes) {
    const occ = page.occupancy;
    const root = occ?.root;
    if (!root?.matrixWorld) return;
    const me = page.world?.player?.(page.LOCAL_PLAYER) ?? null;
    const alive = me ? !me.armor?.destroyed : true;
    const team = me?.supply?.team ?? me?.team ?? 0;
    const seat = occ.seatInfo(occ.activeSeatId);
    const seatNode = seat?.node?.matrixWorld ? seat.node : root;
    worldPlace(seatNode, seatAt);
    worldPlace(root, rootAt);
    // The soldier is the SeatObject's child (SEAT-37): the heal and soldier
    // reload predicates measure to it (`showHealIconInMenu` 0x08324700).
    const body = seat?.seatObjects?.[0];
    worldPlace(body?.matrixWorld ? body : seatNode, bodyAt);
    const field = page.world?.supplyField;
    if (field?.depots.length && alive) {
      seatProbe.team = team;
      seatProbe.root = root;
      seatProbe.x = seatAt.x; seatProbe.y = seatAt.y; seatProbe.z = seatAt.z;
      seatProbe.rootX = rootAt.x; seatProbe.rootY = rootAt.y; seatProbe.rootZ = rootAt.z;
      seatProbe.bodyX = bodyAt.x; seatProbe.bodyY = bodyAt.y; seatProbe.bodyZ = bodyAt.z;
      // The player's vehicle is the seat's own PlayerControlObject: the hull
      // for its driver, the seat object for anyone else, and it is that
      // template a depot's `addVehicleType` rows are matched against.
      seatProbe.template = seatNode.userData?.control ?? seatNode.name ?? null;
      const tags = seatProbe.ammoTags;
      tags.length = 0;
      const table = page.world?.damageTables?.ammoTypes ?? null;
      for (const node of nodes) {
        tags.push(ammoTypeOf(page.fireStateFor(node)?.stats, node?.name, table));
      }
      field.seatedIcons(seatProbe, seatIcons);
    } else {
      seatIcons.repair = false; seatIcons.heal = false; seatIcons.reload = false;
    }
    setHudVar('ShowRepairIcon', seatIcons.repair);
    setHudVar('ShowHealIcon', seatIcons.heal);
    setHudVar('ShowReloadIcon', seatIcons.reload);
    mineViewer.alive = alive;
    mineViewer.team = team;
    mineViewer.x = seatAt.x; mineViewer.y = seatAt.y; mineViewer.z = seatAt.z;
    setHudVar('ShowMineIcon', friendlyMineNear(mineViewer, page.guns?.projectiles,
      page.world?.damageTables?.projectiles, mineTeamOf));
  }

  /** The active seat's FireArms nodes, primary first: the ammo panel's
   *  `nodes[0]`/`[1]` (`feedVehicleHud`) and the cross's gun (`crossGunOf`). */
  function seatGunNodes() {
    if (page.mannedActive()) return page.occupancy.activeFireArmsNodes();
    if (page.occupancy.isActiveRoot() && (page.aircraft || page.car)) {
      return page.occupancy.seatInfo(page.occupancy.rootId)?.fireArms || NO_GUNS;
    }
    return NO_GUNS;
  }

  /** The `GunFire` group that actually fires this FireArms node — `mannedGuns`
   *  for a seat someone is sitting in, `vehicleGuns` for the drivetrain root's
   *  own.
   *
   *  Which list is asked first matters, and is not a detail: a drivetrain
   *  root's own FireArms end up in BOTH, because `collectMannedGuns()` collects
   *  whatever `occupancy.activeFireArmsNodes()` names and for the root seat
   *  that is the same pair of nodes `collectGuns()` already put in
   *  `vehicleGuns`. Only one of the two copies is ever fired — `manned()` and
   *  `drive()` each own their own list — so reading the idle copy's `cooldown`
   *  is reading a clock nothing winds, which is exactly how the reload bar came
   *  back "ready" a frame after the shell left. `mannedActive()` is the same
   *  test `frame()` uses to pick which of the two runs.
   *
   *  Plain loops rather than `find`, because this runs from `feedVehicleHud` on
   *  every tick and an arrow predicate would allocate a closure a frame
   *  (features/mesh-viewer-performance, rule 5). */
  function fireGroupFor(node) {
    if (!node) return null;
    const live = page.mannedActive() ? page.mannedGuns : page.vehicleGuns;
    for (const group of live) if (group.node === node) return group;
    const other = live === page.mannedGuns ? page.vehicleGuns : page.mannedGuns;
    for (const group of other) if (group.node === node) return group;
    return null;
  }

  /** How ready this weapon is to fire again, `0` (just fired) to `1` (ready),
   *  or `null` when there is no weapon in that slot at all.
   *
   *  Retail's feeder, read on BF1942.exe (ledger VHUD-10): `Vehicle::update`
   *  (0x006d7179..0x006d71ad) hands `updateAmmoBar` (0x006d6af0) the weapon's
   *  `timeToReloadFinished` (`FireArms+0x184`, 0x00539980), its
   *  `timeToFireFinished` (`+0x18c`, 0x00539a10), the template's `reloadTime`
   *  (`+0x3a8`) and the weapon's shot interval (`+0x264 = 1 / roundOfFire`,
   *  0x0053cc1a). It takes `f = reloadLeft / reloadTime` while more than 0.1 s
   *  of reload is left (0.1f at 0x008c53cc), else `f = fireLeft / interval`
   *  while more than 0.1 s of the shot interval is left, else 0, and stores
   *  `1 - f`. No max of the two, no overheat term (the heat has its own
   *  `Overheat/OverHeat` bar), and the bar snaps full in the last 0.1 s.
   *  The `roundOfFire` cooldown lives on the `GunFire` group (`cooldown` is
   *  `timeToFireFinished`, gun-cycle.js), not on `FireState`. */
  function readyFraction(state, node) {
    if (!state) return null;
    const group = fireGroupFor(node);
    const rate = group?.stats.roundOfFire;
    return reloadBarValue(state.reloadRemaining, state.stats.reloadTime,
                          group ? group.cooldown : 0, rate > 0 ? 1 / rate : 0);
  }

  /**
   * What is under the trigger this frame, as the crosshair needs to know it:
   * the `setCrossHairType` word of the weapon in hand, or of the seat.
   *
   * The word is declared per HandFireArms AND per PlayerControlObject, and it
   * is the whole of the decision. Vanilla splits 37 templates across
   * `CHTCrossHair` (the four bars: every rifle and SMG, and the Sherman,
   * PanzerIV, Tiger, T34, Chi-ha and every hull/stationary MG), 49 across
   * `CHTIcon` (one texture, `hk.tga` — no vanilla template overrides
   * `CrossHair/CrossHairIcon`, so the bazooka, the K98, the Defgun, the
   * Priest, the Sexton and every aircraft draw the same picture) and 64 across
   * `CHTNone` (passengers, ships, the Willy).
   *
   * The page used to ask only the hand weapon, and only on foot, so a
   * CHTCrossHair tank drew nothing and a CHTIcon launcher drew a bare dot.
   * `deviation` is the weapon's whole cone, `minDev` included, in the
   * cone's own unit (DEV-9): the hand weapon's, or the seat gun's
   * (`FireState.spread`, XHIT-15). The seat gun's is the total its update
   * stored at the last tick, the same number its rounds are drawn in
   * (`seat-cone.js`, DEV-12), so the bars part exactly as wide as the rounds
   * scatter. A tank's main gun ships no deviation words and its bars meet at
   * centre; the hull and stationary MGs open the cross by their `setMinDev`
   * and `setFireDev`.
   */
  function crosshairAim() {
    // A replay's first person draws the followed player's own cross: his
    // weapon's or his seat's, spread as his aim was (replay-hud.js).
    const replay = page.replayAim;
    if (replay) return replay;
    // The seat he holds, not the hull's drive: a drive outlives his seat (a bot
    // may still be driving it), and a soldier who had just stepped out of a
    // Sherman used to be asked what the Sherman draws.
    if (page.occupancy) {
      // The CONTROLLED PCO's own `hud` block, which is where `setCrossHairType`
      // is declared — a Sherman's driver and its hull gunner are two PCOs and
      // answer separately. A scene extracted before the word was carried has
      // none, and an absent word draws nothing rather than a guess.
      const gun = crossGunOf(seatGunNodes());
      return { style: page.occupancy?.activeHud?.()?.crossHairType ?? null,
               deviation: gun ? page.fireStateFor(gun).spread : 0, scoped: false, centre: serverCentrePoint() };
    }
    const hw = page.handWeapon;
    // No active item, no `setCrossHairType` to read: the item gate takes the
    // reticle with the weapon.
    if (!page.optOnFoot.checked || !page.soldier || !hw || page.itemsLocked()) {
      return { style: null, deviation: 0, scoped: false };
    }
    return {
      style: hw.data?.crossHair ?? null,
      // The cross reads the stored total, as `getMenuCrossHairRadius` does
      // (DEV-12): a pull shows from the next update tick.
      deviation: Math.max(0, hw.model.stored()),
      scoped: !!hw.data?.zoom?.scope && page.isZoomed(),
      centre: serverCentrePoint(),
    };
  }

  /** A real server's `serverCrossHairCenterPoint`, from its GameRulesEvent
   *  (net-room.js `serverRules`): retail writes the event's byte into the
   *  crosshair group's ShowCenterPoint (+0x85, BF1942.exe 0x004952ec; the
   *  group ctor's default 1 is 0x006e9d71). Undefined off a server. */
  function serverCentrePoint() {
    const rules = page.serverRules;
    return typeof rules?.crosshairCentre === 'boolean' ? rules.crosshairCentre : undefined;
  }

  // The picture has the same VariableColorEffect as the full cross. Keep
  // the tinted pixels in the background image that Creator also captures.
  let crosshairImage = null;
  let crosshairInk = null;
  function paintCrosshairIcon() {
    if (!crosshairImage || !crosshairInk) return;
    const image = modulateSprite(crosshairImage, crosshairInk).toDataURL();
    page.crosshairEl.querySelector('.ch-pic').style.backgroundImage = `url("${image}")`;
    page.crosshairEl.classList.add('ch-art');
  }

  /** The `CrossHair/CrossHairIcon` leaf of the layout's own crosshair group:
   *  the rect a CHTIcon crosshair occupies in the 800x600 virtual screen, and
   *  the sprite it defaults to. Read from `hud-layout.json` rather than written
   *  here, so a mod that moves or replaces it is followed. */
  vehicleHud.crosshairIcon = undefined;          // undefined until the layout has been looked at
  function crosshairIconLeaf() {
    if (vehicleHud.crosshairIcon !== undefined) return vehicleHud.crosshairIcon;
    const layout = page.gameHud.layout;
    if (!layout) return null;   // not loaded yet; ask again next frame
    const leaf = (layout.groups?.crosshair?.elements || []).find(
      el => el.kind === 'variable-picture' && el.var === 'CrossHair/CrossHairIcon');
    vehicleHud.crosshairIcon = leaf?.rect && leaf.texture
      ? { rect: leaf.rect, virtual: layout.virtual || [800, 600], texture: leaf.texture }
      : null;
    if (vehicleHud.crosshairIcon) {
      // One fetch, and the `ch-art` class only once the bytes are in: a pack
      // without `hk` keeps the centre dot instead of an empty box.
      const url = `${page.hudPaths.url(`${vehicleHud.crosshairIcon.texture}.png`)}${page.bust()}`;
      const img = new Image();
      img.onload = () => {
        crosshairImage = img;
        paintCrosshairIcon();
      };
      img.src = url;
    }
    return vehicleHud.crosshairIcon;
  }

  function updateCrosshair() {
    const { style, deviation, scoped, centre: serverCentre } = crosshairAim();
    // `!fullmapBox.hidden` covers both overlays this can now collide with: the
    // deploy screen and the full map. They did not need saying while this ran
    // only from `footFire`, which the overlay suppresses; it runs every frame
    // now, so a soldier waiting to spawn would otherwise aim at his own map.
    const show = (style === 'CHTCrossHair' || style === 'CHTIcon')
      && !scoped && page.fullmapBox.hidden;
    // Written only on change, and read back from the element rather than a
    // cache because enterVehicle and disposeHandWeapon hide it behind this
    // function's back: every DOM write here invalidates style, and a frame
    // with nothing new to say must cost the page nothing (rule 3).
    if (page.crosshairEl.hidden !== !show) page.crosshairEl.hidden = !show;
    if (!show) return;
    const icon = style === 'CHTIcon';
    if (page.crosshairEl.classList.contains('ch-icon') !== icon) {
      page.crosshairEl.classList.toggle('ch-icon', icon);
    }
    // `serverCrossHairCenterPoint`: the layout's own 1x1 fill at (400,300),
    // gated on the CHTCrossHair branch (XHIT-11). A replay knows the
    // recorded server's (its `gameRules`).
    const centre = !icon && (serverCentre ?? SERVER_CROSSHAIR_CENTER_POINT);
    if (page.crosshairEl.classList.contains('ch-centre') !== centre) {
      page.crosshairEl.classList.toggle('ch-centre', centre);
    }
    setCrosshairInk(page.crossHairColor());
    // The renderer's own backing store, not `stageHeight`: a headless capture
    // resizes the renderer through `__renderOnce` and never touches the page,
    // so the cached page height is stale there and the crosshair gap came out
    // scaled for a window nobody is looking at. Same reasoning, and the same
    // source, as the HUD canvas's own size in `frame()`.
    const ratio = page.renderer.getPixelRatio();
    const height = page.renderer.domElement.height / ratio || 800;
    const width = page.renderer.domElement.width / ratio || 1280;
    // The cross is drawn in the HUD's 800x600 virtual screen, stretched on each
    // axis like the rest of it (hud.js `_scaleFor`, VHUD-11), so its sizes are
    // per-axis units: 1 unit thick (the node's `Thickness 1`), on the
    // (400..401) line (XHIT-11).
    // A narrow clip being filmed has one size on both axes, the game's own
    // rather than its width squeezed (replay-studio-fx.js `clipLayout`).
    const unit = page.clipHud?.(width, height)?.unit ?? null;
    const ux = unit ?? width / CROSSHAIR_VIRTUAL[0];
    const uy = unit ?? height / CROSSHAIR_VIRTUAL[1];
    setCrosshairVar('--ch-ux', ux);
    setCrosshairVar('--ch-uy', uy);
    if (icon) {
      const leaf = crosshairIconLeaf();
      if (!leaf) return;
      setCrosshairVar('--ch-icon-w', leaf.rect[2] * ux * CROSSHAIR_VIRTUAL[0] / leaf.virtual[0]);
      setCrosshairVar('--ch-icon-h', leaf.rect[3] * uy * CROSSHAIR_VIRTUAL[1] / leaf.virtual[1]);
      return;
    }
    // Each arm runs from Radius off centre to the rect's half-size plus
    // Deviation, both a fixed number of units per degree (XHIT-14): the
    // same number of units on both axes, and no field of view in it.
    const radius = CROSSHAIR_FACTORS.radius * deviation;
    const length = 10 + CROSSHAIR_FACTORS.size * deviation - radius;
    setCrosshairVar('--ch-gap-x', radius * ux);
    setCrosshairVar('--ch-gap-y', radius * uy);
    setCrosshairVar('--ch-len-x', length * ux);
    setCrosshairVar('--ch-len-y', length * uy);
  }

  function setCrosshairVar(name, px) {
    const value = `${px.toFixed(2)}px`;
    if (page.crosshairEl.style.getPropertyValue(name) !== value) {
      page.crosshairEl.style.setProperty(name, value);
    }
  }

  /** `--ch-ink` from the profile's `game.setCrossHairColor` (0-255), divided
   *  by 256 the way the layout's `VariableColorEffect` divides it, so the
   *  cross and the hit marks the HUD canvas paints are one colour (XHIT-7). */
  vehicleHud.inkFor = null;   // the [r, g, b] the ink was last written for
  function setCrosshairInk(rgb) {
    const last = vehicleHud.inkFor;
    if (last && last[0] === rgb[0] && last[1] === rgb[1] && last[2] === rgb[2]) return;
    vehicleHud.inkFor = [rgb[0], rgb[1], rgb[2]];
    const byte = v => Math.round(Math.max(0, Math.min(1, v / 256)) * 255);
    crosshairInk = vehicleHud.inkFor.map(byte);
    page.crosshairEl.style.setProperty('--ch-ink', `rgb(${crosshairInk.join(', ')})`);
    paintCrosshairIcon();
  }

  Object.assign(vehicleHud, {
    ammoBarCode,
    clearVehicleHud,
    crosshairAim,
    crosshairIconLeaf,
    crewBySeat,
    feedSeatDots,
    feedVehicleHud,
    feedRepairProgress,
    feedVehiclePlayers,
    fireGroupFor,
    hullSeatOccupants,
    insideView,
    readyFraction,
    remoteSeatOccupants,
    seatGunNodes,
    setCrosshairVar,
    setHudVar,
    turretDialAngle,
    updateCrosshair,
    vehiclePlayersKey,
  });
  return vehicleHud;
}
