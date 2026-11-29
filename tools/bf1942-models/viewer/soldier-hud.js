import { AMMO_TYPE_CODES, AMMO_TYPES_WITH_BAR, AMMO_TYPES_WITH_ROUNDS, hitFromDirAlpha } from './hud.js';
import { soldierArt } from './nation.js';
import { recoverBar } from './rocket-burn.js';

// c_BfSoldierStanding/Crouching/Lying, the engine's own pose vocabulary
// (CommonSoldierData.inc), against the sprite pack's own suffix — a direct
// rename, not an inference.
export const STANCE_TEXTURE = { stand: 'standing', crouch: 'crouching', prone: 'lying' };

// The scope pictures a weapon has when its `.con` names none: what the
// FireArmsTemplate constructor builds its two strings from (client
// 0x0053c610 / 0x0053c621, ledger SCOPE-6).
export const SCOPE_ICON_DEFAULT = 'sniper.tga';

/** `RifleGrenadeSight_K98.tga` -> `riflegrenadesight_k98`, the pack's key. */
const spriteStem = path => String(path).replace(/\\/g, '/').split('/').pop().replace(/\.[^.]+$/, '').toLowerCase();
export const SIGHT_ICON_DEFAULT = 'scout_ring_128x128.tga';

// `setHudAmmoType` -> `Ammo/AmmoType`, and which of those print a round
// count: both live in `hud.js` beside the rest of the layout's own
// vocabulary, so `tests/hud_harness.mjs` can drive them under node. HUD-10.
//
// Every `soldierAmmo` variable this file writes, so a weapon swap starts from
// nothing. The `Ammo/Primary*` names are shared with the vehicle panel, which
// is fine: the two groups are mutually exclusive in the layout
// (`Vehicle/ShowVehicleIcon` gates one and `NotData` of it the other), and
// only one of them is fed at a time.
export const SOLDIER_AMMO_VARS = [
  'Ammo/AmmoType', 'Ammo/PrimaryAmmo', 'Ammo/MaxPrimaryAmmo', 'Ammo/PrimaryMag',
  'Ammo/SoldierAmmo/SoldierAmmoHasMag', 'Ammo/SoldierAmmo/SoldierAmmoIcon',
  'Ammo/SoldierAmmo/SoldierAmmoBar', 'Ammo/SoldierAmmo/SoldierAmmoBarFill',
  'Ammo/SoldierAmmo/SoldierAmmoBarSize', 'Overheat/OverHeat',
];

/**
 * The soldier ammo panel for the weapon in hand: `data` its glb's weapon
 * block (`hw.data`), `rounds` the loaded magazine and `mags` the spares, and
 * `heat` the barrel's heat when it has one (`hw.heat.heat`). The page's own
 * soldier feeds it, and a replay's first person (replay-hud.js) the soldier
 * it looks out of.
 */
export function writeSoldierAmmo(vars, data, rounds, mags, heat = null) {
  const magazine = data?.magazine;
  const hudAmmo = (data?.hudAmmo || '').toLowerCase();
  const ammoHud = data?.hud;
  const ammoType = AMMO_TYPE_CODES[hudAmmo];
  // Every branch below only ever WRITES, so without this a weapon swap left
  // the previous weapon's leaves behind: switch off a bazooka and its rocket
  // icon stayed in `SoldierAmmoIcon`, switch to a knife (`ATNone`, which no
  // branch feeds) and the rifle's `AmmoType 1` kept the whole magazine panel
  // on screen. Harmless while only two branches existed and only one of them
  // fed an icon; not once every type in HUD-10's enum is reachable. Cleared
  // to undefined rather than to a zero, which is the painter's own rule.
  for (const name of SOLDIER_AMMO_VARS) delete vars[name];
  if (hudAmmo === 'atammobar' && magazine) {
    // R1-19/HUD-9, the magazine-bar branch. PrimaryAmmo is the loaded round
    // count (top-right, "14" in the retail shot); PrimaryMag is a SEPARATE
    // int, the spare-magazine count (bottom-right small box, "5") — the two
    // numbers verify-r1.md's report was asked to settle, and they are not
    // the same count.
    vars['Ammo/AmmoType'] = 1;
    vars['Ammo/PrimaryAmmo'] = rounds;
    vars['Ammo/MaxPrimaryAmmo'] = magazine.size;
    vars['Ammo/PrimaryMag'] = mags;
    // OPEN: no `.con` word or client write-site for SoldierAmmoHasMag turned
    // up in R1's survey; fed true unconditionally so the spare-count readout
    // shows at all for a magazine weapon — an assumption this file is making,
    // not a confirmed engine default.
    vars['Ammo/SoldierAmmo/SoldierAmmoHasMag'] = true;
    // The weapon's own bar art/size (weaponStats.hud), tolerant per HUD-1:
    // absent leaves hud-layout.json's own literal (vanilla's rifle-style bar).
    if (ammoHud?.ammoBar) vars['Ammo/SoldierAmmo/SoldierAmmoBar'] = ammoHud.ammoBar;
    if (ammoHud?.ammoBarFill) vars['Ammo/SoldierAmmo/SoldierAmmoBarFill'] = ammoHud.ammoBarFill;
    if (ammoHud?.ammoBarSize) vars['Ammo/SoldierAmmo/SoldierAmmoBarSize'] = ammoHud.ammoBarSize;
  } else if (ammoType >= 2) {
    // Every icon-style type. HUD-10 closed the enum: the `.meme` value and
    // the `.con` value are THE SAME enumeration, so the weapon's own
    // `setHudAmmoType` goes straight through with no converter to write.
    //
    // The one real change is `ATIcon`, which this fed as **6** on the
    // reasoning that 6 and 7 painted identically and the choice was
    // arbitrary. It is 2, and it is not arbitrary: the layout's `{2,3,4,5}`
    // group draws the rounds text (gated `ne 4 && ne 5 && ne 6`) where the
    // `{6,7}` group does not, so a Bazooka, Panzerschreck, ExpPack,
    // Detonator or Landmine was showing an icon with no rocket count beside
    // it. 6 is `ATIconAndHeatBar`, which in vanilla is the MedPack alone.
    //
    // `Ammo/PrimaryAmmo` is fed for every type whose layout branch prints it,
    // and left alone for the two that do not (4 `ATIconAndReloadBar`, the
    // RepairPack; 5 `ATIconNoText`).
    vars['Ammo/AmmoType'] = ammoType;
    // `magSize -1` is the engine's unlimited ammo (`rounds` = Infinity),
    // and the detonator is the one weapon in vanilla that declares it AND an
    // icon type that prints a count — left alone it painted the word
    // "Infinity" beside the demokit icon. An unlimited weapon has no count to
    // print, so it gets none.
    if (AMMO_TYPES_WITH_ROUNDS.has(ammoType) && Number.isFinite(rounds)) {
      vars['Ammo/PrimaryAmmo'] = rounds;
    }
    // The client feeds the same three words for every ammo type (0x006ea380
    // -> 0x006ea490): the loaded magazine, `magSize` and the spare magazines
    // (`mags().size() - 1`), `SoldierAmmoHasMag` the template's (default true,
    // 0x0053c5fd). The `{2,3,4,5}` group's black box prints the spares, so a
    // Bazooka reads 1 and 5 at spawn; without them it showed no rocket count
    // but the loaded one (0 for the whole reload after every shot).
    if (magazine && Number.isFinite(rounds) && Number.isFinite(mags)) {
      vars['Ammo/MaxPrimaryAmmo'] = magazine.size;
      vars['Ammo/PrimaryMag'] = mags;
      vars['Ammo/SoldierAmmo/SoldierAmmoHasMag'] = true;
    }
    if (ammoHud?.icon) vars['Ammo/SoldierAmmo/SoldierAmmoIcon'] = ammoHud.icon;
    // The bar types: 4 `ATIconAndReloadBar` (the wrench's
    // `reloadtimebar`), 6 `ATIconAndHeatBar` (the medic bag's `heatbar`) and
    // 7. Each layout leaf fills `Ammo/PrimaryAmmo` over
    // `Ammo/MaxPrimaryAmmo` and prints no number, so for a `magType 1` pack
    // the bar is its charge over `magSize` (pack-charge.js, SUP-34). Left
    // unfed, the painter culls a leaf whose `valueVar` is missing
    // (hud.js `contentVarsOf`): the medic and the engineer had an icon and
    // no bar at all.
    // A pack declares `setHasMag 0`, so the `{2,3,4,5}` panel's spare-count
    // box stays down over the wrench.
    if (AMMO_TYPES_WITH_BAR.has(ammoType) && magazine && Number.isFinite(rounds)) {
      vars['Ammo/PrimaryAmmo'] = rounds;
      vars['Ammo/MaxPrimaryAmmo'] = magazine.size;
      if (magazine.type === 1) vars['Ammo/SoldierAmmo/SoldierAmmoHasMag'] = false;
    }
  }
  // The held weapon's raw heat, every frame (client 0x006e9773 ->
  // `0x006e9a50`, `fld [weapon+0x268]`, GUN-16). The layout's
  // `ATIconAndStrengthBar` leaf draws it as the heat bar, `max 1.0`: the
  // M249's and the PKM's bar beside the rounds. Shared with the vehicle
  // panel's, which only one of the two feeds at a time.
  if (Number.isFinite(heat)) vars['Overheat/OverHeat'] = heat;
  // `ATNone` (0, the two knives) and anything unrecognised leave
  // `Ammo/AmmoType` unset: every soldierAmmo leaf requires it, so the whole
  // panel culls rather than guessing a shape for a weapon this file cannot
  // classify. For a knife that is also what the engine does -- 0 is tested by
  // no layout branch at all.
}

/**
 * The in-game HUD's soldier side: health, stance, kit and nation art, the
 * soldier ammo bars, the combat-area warning, the damage-direction arc and the
 * crosshair group (its hit marks and scope). Split out of `hud-feed.js`, which
 * keeps the HUD itself and the sprite pack.
 *
 * Built once by the page. `page` hands in what it reads of the rest of the
 * page, as getters (a binding the page reassigns is read live):
 * `carriedKit`, `combatArea`, `LOCAL_PLAYER`, `crossHairColor`, `currentDir`, `deployKit`, `deployTeamId`,
 * `feedFlagIconVars`, `feedTicketVars`, `gameHud`, `handWeapon`,
 * `hudPack`, `isZoomed`, `kitLoadout`, `kitWeaponSlots`, `loadouts`, `occupancy`,
 * `optOnFoot`, `optPilot`, `playSoldierHurtSound`, `soldier`,
 * `soldierArmor`, `soldierDead`, `teamNation`, `WEAPON_ICON_VARS`,
 * `weaponBar`.
 */
export function createSoldierHud(page) {
  const soldierHud = {};
  let wantedOpticOf = null;   // the hand weapon whose optic pictures were asked for

  // The stance icon is the local soldier's own template's
  // (BF1942.exe 0x006ad639..0x006ad6ce, ledger HUD-12): its class checked
  // against the soldier's, then `getSoldierStandingIcon` / `Crouch` / `Prone`
  // (vtable +0xa0/+0xa8/+0xb0) by stance, handed to the HUD at 0x006e9430.
  // The pack's `soldier-icons.json` carries each template's three paths, so a
  // US Marine gets `Icon_us_marine_*` and a Secret Weapons commando
  // `icon_EliteBrit_*`. Only a pack without that file falls back to the old
  // approximation: the side's nation, spelled the icon set's way (`jap`).
  const STANCE_NATION = { us: 'us', ger: 'ger', brit: 'brit', rus: 'rus', jp: 'jap' };
  const STANCE_WORD = { stand: 'standing', crouch: 'crouch', prone: 'prone' };

  // The kit's own health-bar art, memoised: `kitLoadout` allocates a small
  // object per call, so this only re-resolves it when the level/team/kit
  // actually changed instead of on every rendered frame
  // (features/mesh-viewer-performance, rule 5). Compared field by field, not
  // via a joined-string key: a template literal built fresh every call to
  // throw away immediately is itself the per-frame allocation rule 5 rules out.
  // The kit is the one the soldier CARRIES: the client reads the art off the
  // template of the kit object his soldier holds (`getKitId` -> the object ->
  // its template's `+0x238` / `+0x254`, BF1942.exe 0x006ad7c4..0x006ad810),
  // so a kit picked up off the ground (`carried`, `kit-drops-page.js`) brings
  // its own bar with it.
  soldierHud.kitArtDir = null;
  soldierHud.kitArtTeam = null;
  soldierHud.kitArtKitName = null;
  soldierHud.kitArtCarried = null;
  soldierHud.kitArtCache = null;
  function kitHealthArt(team, kitName, carried = null) {
    if (team !== soldierHud.kitArtTeam || kitName !== soldierHud.kitArtKitName
        || carried !== soldierHud.kitArtCarried || page.currentDir !== soldierHud.kitArtDir) {
      soldierHud.kitArtDir = page.currentDir;
      soldierHud.kitArtTeam = team;
      soldierHud.kitArtKitName = kitName;
      soldierHud.kitArtCarried = carried;
      const resolved = carried ?? page.kitLoadout(team, kitName).kit;
      soldierHud.kitArtCache = (resolved && page.loadouts?.kits?.[resolved]) || null;
    }
    return soldierHud.kitArtCache;
  }

  // The weapon bar's icons: the carried kit's `addWeaponIcon` list in
  // declaration order (`_shared/loadouts.json` `weaponIcons`), the list the
  // client copies into `Weapon/Icon/WeaponIcon<i>` every frame (0x006ad836 ->
  // 0x006d4c20). It is the JSON's own array, so `WeaponBar.setIcons` sees the
  // same identity every frame and copies nothing. A loadouts file from before
  // that field has only the per-weapon `icon`s, in slot order; that list is
  // built once per kit table.
  soldierHud.slotIconsFor = null;
  soldierHud.slotIcons = null;
  function kitWeaponIcons() {
    const row = kitHealthArt(page.deployTeamId, page.deployKit, page.carriedKit ?? null);
    if (Array.isArray(row?.weaponIcons)) return row.weaponIcons;
    const slots = page.kitWeaponSlots;
    if (slots !== soldierHud.slotIconsFor) {
      soldierHud.slotIconsFor = slots;
      soldierHud.slotIcons = Array.isArray(slots)
        ? slots.filter(w => w.icon).sort((a, b) => a.slot - b.slot).map(w => w.icon) : null;
    }
    return soldierHud.slotIcons;
  }

  // The stance icon's own nation, memoised the same way and for a bigger
  // reason: `teamNation` allocates a `Map` and walks every control point on
  // the level (found while reviewing this track — it was being called
  // unmemoised, once per rendered frame, the exact per-frame-allocation-plus-
  // O(n)-scan shape rule 5 exists to catch). The team's nation cannot change
  // without a fresh spawn, so this only re-runs it when the team or level did.
  soldierHud.nationArtDir = null;
  soldierHud.nationArtTeam = null;
  soldierHud.nationArtCache = null;
  soldierHud.nationArtSoldiers = null;
  soldierHud.nationArtLoadouts = null;
  soldierHud.stanceArtCache = null;
  function stanceNation(team) {
    stanceArt(team);
    return soldierHud.nationArtCache;
  }
  /** The soldier template's own three stance paths, or null for a pack
   *  without `soldier-icons.json`. Memoised with the nation: both land
   *  asynchronously, so their identities are part of the key. */
  function stanceArt(team) {
    const soldiers = page.hudPack?.soldiers ?? null;
    const loadouts = page.loadouts ?? null;
    if (team !== soldierHud.nationArtTeam || page.currentDir !== soldierHud.nationArtDir
        || soldiers !== soldierHud.nationArtSoldiers || loadouts !== soldierHud.nationArtLoadouts) {
      soldierHud.nationArtDir = page.currentDir;
      soldierHud.nationArtTeam = team;
      soldierHud.nationArtSoldiers = soldiers;
      soldierHud.nationArtLoadouts = loadouts;
      soldierHud.nationArtCache = STANCE_NATION[page.teamNation(team)] || (team === 1 ? 'ger' : 'us');
      const own = soldierArt(soldiers, page.kitLoadout?.(team)?.soldier);
      soldierHud.stanceArtCache = own?.standing ? own : null;
    }
    return soldierHud.stanceArtCache;
  }

  /** The stance icon for a soldier of `team` in `stance` ('stand' /
   *  'crouch' / 'prone'): his template's own (`soldier-icons.json`, so an SW
   *  Elite German is `icon_EliteGer_*`), else the side's nation set. The page's
   *  own soldier and a replay's followed one both ask this (T-0014.2: the
   *  replay built the nation path itself and drew vanilla icons on every
   *  mod). */
  function stanceIcon(team, stance) {
    const own = stanceArt(team);
    const icon = own && (own[STANCE_WORD[stance]] || own.standing);
    if (icon) return icon;
    return `Soldier/Icon_${stanceNation(team)}_soldier_${STANCE_TEXTURE[stance] || 'standing'}.tga`;
  }

  /**
   * Keep `gameHud.vars` current with the soldier's own state, once per
   * rendered frame (HUD-3: the engine itself recomputes this HUD once per
   * `Renderer_drawFrame`, not the 30Hz tick) — called from `frame()`, right
   * before `gameHud.paint()`. Writes plain fields on an existing object only;
   * the nation and kit-art lookups are memoised above (rule 5), so the only
   * per-call allocation left is the display-string template literal itself.
   */
  // The damage indicator: the red wash over the whole screen and the arc on
  // the side the damage came from (ledger HFD-1..HFD-6). The game keeps two
  // HUD fields, `HitFromDir` (0 is off, 1..8 the octant) and
  // `HitFromDirAlpha`, and only ever writes them together, on a hit. Nothing
  // fades them: the alpha holds until the layout's own `TimeoutActionNode`
  // puts `HitFromDir` back to 0, 0.2 s of menu time later. The menu's time
  // is not the frame's -- `BfMenu::paint` steps it 1/30 per painted frame,
  // whatever the frame rate -- so the flash is exactly six painted frames.
  // Written here and nowhere else, as is the HP the poll below last saw.
  const MENU_STEP = Math.fround(1 / 30);         // `Setup+0x184`, 1 / g_simulationFps
  const HIT_FROM_DIR_TIMEOUT = Math.fround(0.2);  // menu/InGame TimeoutActionNode
  soldierHud.hitFromDir = 0;
  soldierHud.hitFromDirClock = 0;
  soldierHud.lastSoldierHp = null;

  /** `BfMenu::setHitFromDir` (client 0x006acb60): both fields, and nothing
   *  else -- the timeout's clock keeps running through a second hit, so a
   *  burst does not stretch the flash. `alpha` is `hitFromDirAlpha`'s. The
   *  HP this hit took is marked seen, so the poll does not raise it again. */
  function triggerHitIndicator(direction, alpha) {
    soldierHud.hitFromDir = direction;
    page.gameHud.vars['HitFromDir/HitFromDir'] = direction;
    page.gameHud.vars['HitFromDir/HitFromDirAlpha'] = alpha;
    if (page.soldierArmor) soldierHud.lastSoldierHp = page.soldierArmor.hitPoints;
    page.gameHud.requestRepaint();
  }

  // The crosshair's hit marks (ledger XHIT-1..XHIT-4): the local player's own
  // `CrossHair/HitIndicationTime`. The game sets it to 1.0 when his round lands
  // directly on a soldier or on a manned hull -- friend or foe, the server never
  // compares teams -- and runs it down `t = max(0, t - dt)` every frame
  // (`BFPlayer::update`, client 0x00406890). The layout multiplies the four
  // marks' alpha by it, so they flash at full and are gone a second later; a
  // new hit starts them at full again rather than adding. `vehicle-hits.js`
  // raises it, where every round's impact is resolved.
  soldierHud.hitIndicationTime = 0;
  function raiseHitIndication() {
    soldierHud.hitIndicationTime = 1.0;
  }

  // Whether the loaded layout carries the marks' own alpha binding. A
  // `hud-layout.json` from before it has the four quads as plain unrotated
  // fills in near-black, which is why hip fire used to keep the group down;
  // until the file is re-extracted it still has to.
  soldierHud.hitMarksLayout = null;
  function layoutHasHitMarks() {
    if (soldierHud.hitMarksLayout?.layout === page.gameHud.layout) return soldierHud.hitMarksLayout.has;
    const has = (page.gameHud.layout?.groups?.crosshair?.elements || [])
      .some(el => el.alphaVars?.includes('CrossHair/HitIndicationTime'));
    soldierHud.hitMarksLayout = { layout: page.gameHud.layout, has };
    return has;
  }

  /** Put the wash and the arc out and forget the HP they were tracking (the
   *  body is gone). The game has no such reset; this one leaves its clock at
   *  zero, where every one of the game's own flashes starts. */
  function clearHitIndicator() {
    soldierHud.hitFromDir = 0;
    soldierHud.hitFromDirClock = 0;
    if (page.gameHud?.vars) {
      page.gameHud.vars['HitFromDir/HitFromDir'] = 0;
      page.gameHud.vars['HitFromDir/HitFromDirAlpha'] = 0;
    }
    soldierHud.lastSoldierHp = null;
  }

  function updateSoldierHud(dt = 0.016) {
    const vars = page.gameHud.vars;
    const inVehicle = page.optPilot.checked && !!page.occupancy;

    soldierHud.hitIndicationTime = Math.max(0, soldierHud.hitIndicationTime - dt);
    vars['CrossHair/HitIndicationTime'] = soldierHud.hitIndicationTime;

    if (page.soldierArmor && !page.soldierDead && !inVehicle) {
      if (soldierHud.lastSoldierHp !== null && page.soldierArmor.hitPoints < soldierHud.lastSoldierHp - 0.01) {
        const drop = soldierHud.lastSoldierHp - page.soldierArmor.hitPoints;
        // A lethal fall's voice is `dieOnFoot`'s `Dying`, not a grunt too.
        if (page.soldierArmor.hitPoints > 0) page.playSoldierHurtSound(false);
        // A real server's client is washed by the server's own HitFromPos
        // (net-room.js), which carries the arc this poll cannot name; raising
        // the wash here as well would put a later hit's arc back to 1.
        // HP lost outside `applyDamageToPlayer` -- a fall, drowning, the
        // combat area, a room's snapshot. The game washes the screen for
        // every one of them (they all reach `_giveDamage`, HFD-4), but points
        // the arc at a source this poll cannot name: the landing's contact
        // point, or the world's origin. So it raises 1, whose arc the data
        // never draws (MEME-14): the wash alone, which every octant shares.
        if (!page.hitFromServer) triggerHitIndicator(1, hitFromDirAlpha(drop, page.soldierArmor.maxHitPoints));
      }
      soldierHud.lastSoldierHp = page.soldierArmor.hitPoints;
    } else {
      soldierHud.lastSoldierHp = page.soldierArmor?.hitPoints ?? null;
    }

    // The layout's `TimeoutActionNode`, once per painted frame (HFD-5,
    // HFD-6). It runs only while its CullNode shows the group, and it fires
    // in the same update that still draws the frame, so the sixth frame
    // shows and the seventh does not. The clock is float32, as the game's is.
    if (soldierHud.hitFromDir !== 0) {
      vars['HitFromDir/HitFromDir'] = soldierHud.hitFromDir;
      soldierHud.hitFromDirClock = Math.fround(soldierHud.hitFromDirClock + MENU_STEP);
      if (soldierHud.hitFromDirClock >= HIT_FROM_DIR_TIMEOUT) {
        soldierHud.hitFromDirClock = 0;
        soldierHud.hitFromDir = 0;
      }
    } else if (vars['HitFromDir/HitFromDir']) {
      vars['HitFromDir/HitFromDir'] = 0;
    }
    // Any seat at all, which `seats.js` answers for: `occupancy` is non-null
    // from the moment `setPilot` seats someone until `leaveVehicle` /
    // `exitManned` clears it, whatever the seat is — a cockpit, a driver's
    // bench, or a Defgun that has no drivetrain to be an `aircraft`/`car` at
    // all. This runs after `frame()`'s dispatch has already called
    // `feedVehicleHud`, so testing `aircraft || car` here would blank the
    // vehicle groups that a manned gun had just filled in.
    // A seated soldier's optOnFoot box is still ticked — he is only suspended,
    // per disposeHandWeapon's own comment on the old #ammo element — so the
    // vehicle check has to be explicit here too.
    // A dead body is in the world (his corpse and the ticket counter stay) but
    // his HUD is not: retail drops the stance/health, weapon and ammo groups
    // the instant the local player dies -- the death cam shows only the
    // minimap, the tickets and the spawn chrome -- so everything below the
    // ticket feed gates on `onFootActive`, which a death clears.
    const inWorld = page.optOnFoot.checked && !!page.soldier && !inVehicle;
    const onFootActive = inWorld && !page.soldierDead;
    // The `CrossHair` group itself (XHIT-10). The client builds it shown and
    // only a generic HUD show()/hide() moves it: `CrossHairType` and
    // `ScopeIndex` decide what it draws, not whether it is up. So it is up
    // whenever the player is in the world, on foot or in any seat, and it
    // stays up through the death cam -- the owner's recording draws the cross
    // over the dropped helmet -- which is what lets a hit landed in the last
    // instant finish its fade. The periscope gate is the submarine feed's
    // (`submarine-hud.js`), which writes false rather than leaving it unfed
    // outside a boat, or the whole group would cull. Nothing feeds
    // `CrossHairType`: the DOM `#crosshair` draws the cross (updateCrosshair),
    // so the layout's share is the hit marks and, below, the scope.
    // The periscope rides in this group (`ShowCrossHair` and
    // `Submarine/ShowPeriscope`), so a boat's driver raises it too.
    page.submarineHud?.update(dt);
    vars['CrossHair/ShowCrossHair'] = ((inWorld || inVehicle) && layoutHasHitMarks())
      || !!vars['Submarine/ShowPeriscope'];
    vars['CrossHair/ScopeIndex'] = 0;
    // `game.setCrossHairColor`, in the profile's 0-255: the layout divides by
    // 256 itself, as the game's does (XHIT-7).
    const crossHairRgb = page.crossHairColor();
    vars['CrossHair/CrossHairRed'] = crossHairRgb[0];
    vars['CrossHair/CrossHairGreen'] = crossHairRgb[1];
    vars['CrossHair/CrossHairBlue'] = crossHairRgb[2];
    // The ticket counter is not the soldier's, and its own `when` is only
    // `ShowTicket`, so it would otherwise ride over a free-fly camera — where
    // this viewer deliberately shows no HUD chrome at all and the game would
    // not be in a round. Gate it on the player being in the world (on foot or
    // in any seat), which is the same condition that raises the rest of the
    // HUD. Fed before every early return below, because a soldier who has just
    // died leaves `soldier` null while the counter is still up in the game.
    page.feedTicketVars(vars, { paint: true });
    if (!inWorld && !inVehicle && !page.watchingRound?.()) vars['ShowTicket'] = false;
    // The soldier ammo panel is gated on `Ammo/AmmoType` alone (plus not being
    // in a vehicle), and the live branches below only ever write it, so a
    // death would leave the last magazine readout painted over the death cam.
    // In a seat the shared `Ammo/Primary*` names carry the vehicle's own feed,
    // hence dead-only here.
    if (page.soldierDead) for (const name of SOLDIER_AMMO_VARS) delete vars[name];
    // The capture flag beneath the minimap: the layout's own `ShowFlagIcon`
    // leaf, up while the local player stands in the radius of a point he can
    // take (HUD-15; `ticket-feed.js`).
    page.feedFlagIconVars(vars);
    // The combat-area warning, drawn by the layout's own `outside` group, from
    // the area's own readout of the local player: his accumulator's last
    // record, which a painted frame that ticked nothing still has (reading the
    // per-tick report instead read "inside" on those frames and blinked the
    // plate at the beat of sim against render). A player the world is not
    // stepping (dead, a free camera) reads inside; the countdown is 0 inside
    // and the engine's own gate is `0 < Outside/OutsideTime`, so the group
    // culls. Not gated on `onFootActive`: the warning is exactly as much the
    // pilot's as the rifleman's.
    page.combatArea.feed(vars, page.combatArea.readout(page.LOCAL_PLAYER));
    // T4a / V-R4: retail keeps the soldier stance icon inside vehicles.
    vars['Soldier/ShowSoldierIcon'] = !!page.soldier && (onFootActive || inVehicle);
    vars['Vehicle/ShowVehicleIcon'] = inVehicle;
    // The hull's engine heat (VHUD-20, `rocket-burn.js`): the Natter's and
    // the Wasserfall rocket's burn left, on the `vehicleHealth` group's bar
    // of the engine's `heatBarType`, through the node the rocket pack's fuel
    // uses on foot (below). A vehicle's own, so ahead of the soldier's gate.
    const burn = inVehicle ? recoverBar(page.occupancy?.drive?.lawEngines) : null;
    vars['Recover/ShowRecover'] = burn?.show ?? 0;
    if (burn?.show) vars['Recover/Recover'] = burn.value;
    // The weapon bar: the client HUD's `Weapon` group (`weapon-bar.js`, ledger
    // HUD-14..HUD-17), fed whole every painted frame, before every early
    // return below. `ShowWeaponIcon` gates the wheel (0x006d4a72); the icons
    // are the CARRIED kit's `addWeaponIcon` list, read every frame the way
    // 0x006ad836 reads it, so `NumberOfItems` raises the fifth and sixth slots
    // for a kit that declares them; the layout's timeout node runs once per
    // painted frame. A seat takes the bar down (0x006d77c5), and a dead man
    // has none, so `SelectingWeapon` is also false off foot: the group is
    // gated on that one var, and a stale true would draw it over a cockpit.
    const bar = page.weaponBar;
    bar.show = onFootActive && !!page.handWeapon;
    vars['Weapon/ShowWeaponIcon'] = bar.show;
    if (!onFootActive) bar.close();
    if (page.soldier) bar.setIcons(kitWeaponIcons());
    bar.tick();
    bar.feed(vars, page.WEAPON_ICON_VARS);

    if (!page.soldier) return;

    vars['Soldier/SoldierIcon'] = stanceIcon(page.deployTeamId, page.soldier.stance);

    // The kit glyph is baked into these two textures already (opened
    // healthbar_full_scout_64x64.png directly: the scout scope icon sits in the
    // art itself), not a separate layout element — feeding these two is the
    // whole of "the health bar and its kit art".
    const art = kitHealthArt(page.deployTeamId, page.deployKit, page.carriedKit ?? null);
    vars['Soldier/SoldierHealthBarIcon'] = art?.healthBarIcon;
    vars['Soldier/SoldierHealthBarFullIcon'] = art?.healthBarFullIcon;

    // TEMPORARY seed, not a feed: `Soldier/SoldierHitPoints` and
    // `SoldierMaxHitPoints` are supply-and-health's (BRIEFING2), and nothing in
    // this worktree tracks damage yet. Vanilla's own constant
    // (CommonSoldierData.inc: HitPoints 30, MaxHitPoints 30) seeds the bar so
    // its fill layer has something to paint before that track lands; the `??=`
    // means a real tracked value, once written, is never stomped back to this.
    vars['Soldier/SoldierMaxHitPoints'] ??= 30;
    vars['Soldier/SoldierHitPoints'] ??= 30;

    // The pack's heat: the layout's `Recover` bar is the one the engine's own
    // HUD shows for an `ActiveKitPart` with heat (the leaf gated on
    // `Recover/ShowRecover == 3` beside the soldier icon, filled from
    // `Recover/Recover`, over `reloadtimebar_empty` with
    // `rocketpackbar_full_32x64`). Retail writes the part's heat as it is,
    // with no inversion (`menu::Soldier::update` 0x006E98D7:
    // setRecoverData(3, [part+128h]), SWB-6): the bar fills as the pack
    // heats and is empty when it is cool.
    const pack = onFootActive ? page.soldier.pack : null;
    // Seated, the node is the hull's engine heat, fed above (VHUD-20).
    if (!burn?.show) vars['Recover/ShowRecover'] = pack ? 3 : 0;
    if (pack) vars['Recover/Recover'] = Math.max(0, Math.min(1, pack.heat));

    // SCOPE-1 / V-R5: CrossHair/* is owned here (T5). Off-foot, `ScopeIndex`
    // stays at the 0 written above so the overlay cannot stick into a seat.
    // Soldier art above already ran for the seated case (T4a).
    if (!onFootActive) return;

    const hw = page.handWeapon;
    if (!hw) return;
    // SCOPE-1 / V-R5: FireArms::setZoom writes ScopeIndex 0/1 when useScope;
    // weapon sync copies ScopeIcon / SniperSight / SightIcon. spriteKeyFromRef
    // in hud.js turns `sniper.tga` into atlas key `sniper`. The group is forced
    // up here for the one layout that could not otherwise show it: one from
    // before the hit marks' binding, whose group stays down in hip fire.
    // The pack's `scopes.json` is the weapon's own four words out of the
    // mod's `Objects.rfa` (SCOPE-2), which a viewmodel baked before
    // `setSightIcon` was read does not carry: Desert Combat's M25, RPG-7 and
    // the rest name `scope_blank.tga` there, and without it they drew the
    // binoculars' range ring over their own reticle.
    //
    // A weapon that names no picture gets the template's own: the
    // FireArmsTemplate constructor starts `ScopeIcon` as `sniper.tga` and
    // `SightIcon` as `scout_ring_128x128.tga`, and the sync copies them
    // whatever the weapon declared (SCOPE-6). So Desert Combat's Stinger and
    // SA-7, `useScope 1` with only a `setSightIcon`, draw the sniper blackout
    // with the ring inside it, in retail as here.
    const zoom = hw.data?.zoom;
    const optic = page.hudPack?.scopes?.[String(hw.name || '').toLowerCase()] ?? null;
    // The optic's pictures go to the head of the sprite queue as the weapon
    // comes to hand, so the first zoom has them (`hud-feed.js` `pending`).
    if (hw !== wantedOpticOf && (optic || zoom)) {
      wantedOpticOf = hw;
      page.hudPack?.want?.([optic?.scopeIcon || zoom?.icon, optic?.sightIcon || zoom?.sightIcon]
        .filter(Boolean).map(spriteStem));
    }
    const scoped = !!((optic?.useScope ?? zoom?.scope) && page.isZoomed());
    if (scoped) {
      const sniperSight = !!(optic?.sniperSight ?? zoom?.sniperSight);
      vars['CrossHair/ShowCrossHair'] = true;
      vars['CrossHair/ScopeIndex'] = 1;
      vars['CrossHair/SniperSight'] = sniperSight;
      vars['CrossHair/ScopeIcon'] = optic?.scopeIcon || zoom?.icon || SCOPE_ICON_DEFAULT;
      if (!sniperSight) {
        // Binoculars branch (SCOPE-3): the ring, or whatever the weapon's
        // own `setSightIcon` names.
        vars['CrossHair/SightIcon'] = optic?.sightIcon || zoom?.sightIcon || SIGHT_ICON_DEFAULT;
      }
    }
    // The heat bar: a machine gun's heat, or a grenade's charge (GUN-16, GUN-19).
    writeSoldierAmmo(vars, hw.data, hw.rounds, hw.mags, hw.heat?.heat ?? hw.charge?.heat ?? null);
  }

  Object.assign(soldierHud, {
    clearHitIndicator,
    kitHealthArt,
    layoutHasHitMarks,
    raiseHitIndication,
    stanceIcon,
    stanceNation,
    triggerHitIndicator,
    updateSoldierHud,
  });
  return soldierHud;
}
