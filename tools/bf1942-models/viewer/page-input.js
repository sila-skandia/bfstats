// The page's input devices: the keyboard (the game's own bindings for the
// soldier, the seats and the free camera), the mouse and pointer lock, the
// touch pad and buttons on a phone, the full-screen keyboard lock, and the
// free-fly camera they steer when nobody is in the world. What reaches the
// simulation is sampled once a frame in the frame loop and handed to
// `world.setInput`. Lifted out of map.html (features/vehicle-instance-
// refactor Part 2).

import { GameConsole } from './console.js';
import { TOUCH_LOOK_SCALE } from './touch-controls.js';
import { routePointerMove } from './pointer-route.js';
import { createOperaHint } from './opera-gestures.js';

/**
 * Built once by the page, where this code used to sit. `page` hands in
 * what it reads of the rest of the page, as getters (a binding the page
 * reassigns is read live):
 * `aircraft`, `altFireDemolitions`, `bfmap`, `camera`, `cameraMode`, `activeCodes`,
 * `cancelDeploy`, `car`, `closeDeploy`, `chatCaptures`, `chatKeydown`, `chatOpen`,
 * `clampAltitude`, `consoleCaptures`, `codeTriggers`, `mobileCycleWeapon`,
 * `cycleKitWeapon`, `cycleView`, `deployActive`, `deploySpawn`,
 * `dollyCamera`, `ensureAudioContext`, `enterVehicle`,
 * `escMenuCaptures`, `escMenuKeydown`, `escMenuKeyup`, `exitSeat`, `FLY_KEYS`, `FLY_SLOW`,
 * `fullmapBox`, `gameConsole`, `handWeapon`, `isSlow`, `minimapBox`,
 * `overlay` (the load overlay's `briefingCaptures`/`acceptBriefing` handshake),
 * `isTouchDevice`, `itemsLocked`, `LOCAL_PLAYER`, `lookDelta`,
 * `nearEntry`, `occupancy`, `openDeploy`, `optOnFoot`, `optPilot`, `requestHeldSeat`, `requestSeatToggle`,
 * `panCamera`, `params`, `pickupKit`, `radioKeydown`, `renderer`, `resetCamera`,
 * `scoreboardOpen`, `scoutStep`,
 * `scoreFromSpawn`, `selectDeployFlag`, `selectKitWeapon`, `setConsoleOpen`,
 * `setEscMenu`, `setScoreboard`, `soldier`, `soldierDead`, `spawnAtFlag`, `stage`,
 * `startReload`, `switchSeat`, `throttleKey`, `toggleFullMap`, `toggleProne`, `uiFocused`,
 * `updateMobileControls`, `weaponBarFire`, `world`; for the pause
 * `audioListener`, `hudVars`, `pauseText`, `replayActive`, `roomJoined`; and
 * `toggleToolTip` for the tooltip key.
 */
export function createPageInput(page) {
  // The pad and pointer (mouse or touch) can overlap. Releasing either one
  // must leave the other's held trigger alone, including on disconnect.
  const pointer = { fire: false, aim: false };
  const pad = { fire: false, aim: false };
  const pageInput = {
    get triggerHeld() { return pointer.fire || pad.fire; },
    get aimHeld() { return pointer.aim || pad.aim; },
  };

  const keys = new Set();
  /** Keys let go while the chat line had the keyboard (see `openChat`). */
  const chatReleased = new Set();
  pageInput.captured = false;
  /** The `e.buttons` mask last seen (pointer-route.js). */
  pageInput.buttons = 0;
  pageInput.lockHeld = false;
  pageInput.dragging = false;
  pageInput.lastPointerX = 0;
  pageInput.lastPointerY = 0;

  // --- pause (single player) -----------------------------------------------------
  //
  // Retail: P is `c_GITogglePause` in the shipped `Controls.con`, and the game
  // input pass hands it to `Setup::toggleGamePause` (lnxded 0x080c6b60; Mac
  // 0x005dd014). That does nothing unless this machine is the game's server
  // (`game->queryInterface(0x1d4c1)`, 0x080c6b80) and the game is not in
  // status 2; then it flips between the status it was in and status 4
  // (0x080c6c0e pushes 4), where nothing is simulated. Pausing writes the
  // `Default` volume group to 0 and puts `GAME_PAUSE` ("PAUSED") on the
  // `Pause/ShowPauseMessage` plate of `menu/InGame`
  // (`BfMenu::outputPauseMessage`); the second press restores the status,
  // the menu's master volume and clears the plate. A client of somebody
  // else's server cannot pause, so a joined room cannot.
  //
  // Here: the page is the server in single player and Instant Battle, and
  // not in a room or under a replay. Paused, the frame loop runs no frame
  // (`map.html` asks `gamePaused` and only repaints the HUD's plate), the
  // audio context is suspended, which silences every voice and holds every
  // loop where it was, and the keyboard answers only the pause key (and
  // Escape, which resumes and then opens the menu).
  pageInput.gamePaused = false;
  function canPause() {
    return !!page.world && !page.roomJoined?.() && !page.replayActive?.();
  }
  function setGamePaused(on) {
    on = !!on;
    if (on === pageInput.gamePaused || (on && !canPause())) return pageInput.gamePaused;
    pageInput.gamePaused = on;
    const vars = page.hudVars?.();
    if (vars) {
      vars['Pause/ShowPauseMessage'] = on;
      vars['Pause/PauseStatusMessage'] = page.pauseText?.() ?? 'PAUSED';
      // The plate's second gate; nothing on this page raises a loading text
      // over a running level.
      if (vars['Loading/ShowLoadingText'] === undefined) vars['Loading/ShowLoadingText'] = false;
    }
    const audio = page.audioListener?.context;
    try {
      if (on) audio?.suspend?.();
      else audio?.resume?.();
    } catch { /* a context that never started has nothing to hold */ }
    if (on) {
      // Nothing held when the game stops is still held when it starts.
      keys.clear();
      pageInput.releaseButtons?.();
    }
    return on;
  }
  pageInput.setGamePaused = setGamePaused;
  pageInput.toggleGamePause = () => setGamePaused(!pageInput.gamePaused);

  addEventListener('keydown', e => {
    // The console gets first refusal on every key. Tilde toggles it (the
    // game's `c_GIToggleConsole`); while it is up it eats the keyboard, so
    // movement, fire, the deploy screen and the map never see a keystroke —
    // the same gate the engine puts in front of `Setup`'s input dispatch.
    if (GameConsole.isToggleKey(e)) {
      e.preventDefault();
      page.setConsoleOpen(!page.gameConsole.open);
      return;
    }
    if (page.consoleCaptures()) {
      if (e.code === 'Escape') { page.setConsoleOpen(false); return; }
      if (page.gameConsole.keydown(e)) e.preventDefault();
      return;
    }
    // Under the Escape menu the keyboard is the menu's, the way it is the
    // console's above: the list and the arrow keys answer, and nothing behind
    // it moves. Escape is the way back to the game.
    if (page.escMenuCaptures()) {
      // The screen up may claim Escape first: OPTIONS > CONTROLS takes it
      // while a box waits for DEFINE KEY (retail's Escape unbinds the box)
      // and as CANCEL to DEFAULT's question. Otherwise it closes the menu.
      if (page.escMenuKeydown(e)) { e.preventDefault(); return; }
      if (e.code === 'Escape') page.setEscMenu(false);
      return;
    }
    // The mission-briefing screen owns the keyboard while it is up, the way
    // the console and the Escape menu own theirs: Enter accepts the briefing
    // (the game's own READY key — `c_GIInGameMenu` opens the spawn interface
    // only once the briefing is gone) and nothing else reaches the page.
    if (page.overlay?.briefingCaptures?.()) {
      if ((e.code === 'Enter' || e.code === 'NumpadEnter') && !e.repeat) {
        e.preventDefault();
        page.overlay.acceptBriefing();
      }
      return;
    }
    // The typed chat line (K / L, comms.js and chat-input.js) has the
    // keyboard while it is open, behind the console as retail's is (the
    // game-input pass 0x004466D0 asks the console first): every key is the
    // line's, Enter sends, Escape drops it, and none reaches movement, fire,
    // the radio, the map or the spawn screen.
    if (page.chatCaptures?.()) {
      if (page.chatKeydown(e) === true) e.preventDefault();
      if (!page.chatCaptures()) chatClosed();
      return;
    }
    // A paused game answers the pause key alone. Escape resumes it and goes
    // on to open the menu, so a paused page is never a trap.
    if (pageInput.gamePaused) {
      const pauseKey = page.codeTriggers(e.code).includes('c_GITogglePause');
      if ((pauseKey || e.code === 'Escape') && !e.repeat) setGamePaused(false);
      if (e.code !== 'Escape') {
        if (pauseKey || pageInput.captured) e.preventDefault();
        return;
      }
    }
    if (e.code === 'Escape') {
      // The map is the topmost thing Escape can dismiss. In its deploy state
      // it is dismissed with intent: a redeploy resumes the life in progress,
      // and a join nobody committed to leaves for the free camera, which is
      // what closing the game's own spawn menu does on a server that allows
      // it. With Keyboard Lock active Escape is a locked key and reaches the page in
      // fullscreen too; the browser leaves the fullscreen only on a long
      // press, and `kbLockLeave` is the page's own way out of a session the
      // pointer has already left.
      //
      // With all of those away, Escape is the game's own: it brings up the
      // menu, in one press even mid-play, because the browser has already
      // taken the pointer lock off us by the time this runs.
      if (page.scoreboardOpen()) page.setScoreboard(false);
      else if (page.deployActive()) page.cancelDeploy();
      else if (!page.fullmapBox.hidden) page.toggleFullMap(false);
      else if (pageInput.kbSession && !pageInput.captured && !e.repeat) kbLockLeave();
      else if (!e.repeat) page.setEscMenu(true);
      return;
    }
    // Caps Lock is the spawn screen — the retail game's own arrangement, and
    // the one key the page has for it; the console never takes it (the
    // control map's Capital line is dropped in controls.js).
    if (e.code === 'CapsLock' && !e.repeat) {
      // Retail's close: a dead man's commits the selection (`closeDeploy`).
      if (page.deployActive()) page.closeDeploy();
      else if (!page.optPilot.checked) page.openDeploy();
      return;
    }
    // Deploy owns Enter and 1-9 even when a sidebar INPUT/SELECT is focused:
    // otherwise Enter toggles `#onfoot` or activates RESUME and the commit
    // either never runs or is immediately undone into fly-through. Not while
    // the score board stands in for the screen: the spawn interface is not up
    // to be driven, and DONE or Escape is the way back to it.
    if (page.deployActive() && !page.scoreFromSpawn) {
      if (e.code === 'Enter' && !e.repeat) {
        e.preventDefault();
        e.stopPropagation();
        page.deploySpawn();
        return;
      }
      const digit = /^Digit([1-9])$/.exec(e.code);
      // A vote running in the room has the vote keys first, on the spawn
      // screen too (a dead or waiting player still votes).
      if (digit && !e.repeat) {
        const bound = page.codeTriggers(e.code);
        const yes = bound.includes('c_PIVoteYes');
        if ((yes || bound.includes('c_PIVoteNo')) && page.voteKey?.(yes ? 0 : 1)) {
          e.preventDefault();
          return;
        }
      }
      if (digit) {
        e.preventDefault();
        page.selectDeployFlag(Number(digit[1]) - 1);
        return;
      }
    }
    if (page.uiFocused()) return;
    // The control map speaks first: what this keypress is, in the game's own
    // trigger vocabulary (`c_PIMap`, `c_PIShowScoreBoard`, ...), read from
    // the merged map — game, common and all three contexts, because a key's
    // meaning rarely changes context (Tab is the scoreboard everywhere).
    // Only the `e.code` literals are gone; the engine's own gating stays,
    // branch by branch. features/viewer-profile-controls.
    const triggers = page.codeTriggers(e.code);
    // SAY ALL / SAY TEAM (K and L in every shipped map). Retail opens the
    // line from either map: `c_PISayAll`/`c_PISayTeam` for a living player
    // (`Setup__dispatchPlayerInput` 0x00448C3F..0x00448CE1) and the game
    // map's `c_GISayAll`/`c_GISayTeam` for a dead one, on the spawn screen
    // (0x004468A5..0x00446924). The key that opens it is not typed.
    const sayAll = triggers.includes('c_PISayAll') || triggers.includes('c_GISayAll');
    const sayTeam = triggers.includes('c_PISayTeam') || triggers.includes('c_GISayTeam');
    if ((sayAll || sayTeam) && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey
        && page.chatOpen) {
      e.preventDefault();
      openChat(!sayAll);
      return;
    }
    // `c_GITogglePause` (P): single player's pause (`setGamePaused` above).
    if (triggers.includes('c_GITogglePause') && !e.repeat
        && !e.ctrlKey && !e.metaKey && !e.altKey && canPause()) {
      e.preventDefault();
      setGamePaused(true);
      return;
    }
    // `c_PIToolTip` (T): closes the tooltip up, else flips the profile's
    // tooltip option (`tooltips.js`, `Setup` player input 0x0044895c).
    if (triggers.includes('c_PIToolTip') && !e.repeat
        && !e.ctrlKey && !e.metaKey && !e.altKey && page.toggleToolTip
        && !page.deployActive()) {
      e.preventDefault();
      page.toggleToolTip();
      return;
    }
    // F1..F8 are the radio (`c_PIRadio1..8`, input 0x22..0x29, handled by
    // the menu's key handler 0x006D42A0): comms.js takes them, and they never
    // reach the browser (F1 help, F5 reload). The numbers come from the
    // control map too — an imported profile may move them.
    if (!page.deployActive() && page.radioKeydown?.(e)) return;
    // `c_PIMap`. A live player's map key grows the minimap into the open map
    // over the world and leaves every control his: retail walks, flies and
    // fires with it up. The spawn screen is Enter's (`c_GIInGameMenu`) and
    // death's, not this key's; over it the key still puts it away.
    if (triggers.includes('c_PIMap') && !e.repeat
        && !e.ctrlKey && !e.metaKey && !e.altKey) {
      mapKey();
      return;
    }
    // `c_PIShowScoreBoard`, `c_CMPushAndHold` in every shipped control map:
    // the board is up for as long as the key is down. Not over the spawn
    // screen, whose own SCORE BOARD button is the way in there.
    if (triggers.includes('c_PIShowScoreBoard')
        && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (!e.repeat && !page.deployActive() && !page.scoreboardOpen()) {
        page.setScoreboard(true, false);
      }
      return;
    }
    // The vote keys (`c_PIVoteYes`, `c_PIVoteNo`: 7 and 8 in the shipped map)
    // lay a vote on the one running in the room, and `c_PIShowMapVote`
    // (Insert) lists the room's maps with their ids (`room-host-client.js`).
    // Off a room, or with no vote running, they do nothing, as in the game.
    if (!e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const yes = triggers.includes('c_PIVoteYes');
      if (yes || triggers.includes('c_PIVoteNo')) {
        if (page.voteKey?.(yes ? 0 : 1)) { e.preventDefault(); return; }
      } else if (triggers.includes('c_PIShowMapVote') && page.showMapVote?.()) {
        e.preventDefault();
        return;
      }
    }
    // `c_PIZoomMap`: it steps the minimap's three-level zoom counter
    // (bfmap.js). Behind the same gates as the map key — the console, the
    // Escape menu and a focused form control have all returned above.
    if (triggers.includes('c_PIZoomMap') && !e.repeat
        && !e.ctrlKey && !e.metaKey) {
      zoomMapKey();
      return;
    }
    // The menu-select row (`c_PIMenuSelect1..9`): seated, it switches seats
    // (SEAT-23/24, verify-r5.md); on foot it raises kit weapons —
    // `ObjectTemplate.itemIndex` is the inventory slot and the number key
    // that selects it (1 knife .. 3 primary .. 5 special), so a key with no
    // such slot in the spawned kit's inventory does nothing, exactly as in
    // the game. Only the slots the map binds answer: in the shipped maps
    // that is 1-6 and 9 — 7 and 8 are the vote keys (`c_PIVoteYes/No`).
    // Recorded in `keys` as well as acted on, and the reason is slot 9: the
    // engine gives `c_PIMenuSelect9` a second job on a falling soldier (the
    // ripcord, `parachute.js`), and the per-frame input word reads it through
    // `controls.held`, which reads `keys`. This branch used to return before
    // `keys.add` and the ripcord never reached it.
    const menu = triggers.map(t => /^c_PIMenuSelect([1-9])$/.exec(t)).find(Boolean);
    if (menu && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      keys.add(e.code);
      if (page.optPilot.checked && page.occupancy) {
        page.switchSeat(Number(menu[1]) - 1);
        return;
      }
      if (page.optOnFoot.checked && page.soldier) {
        kitDigit(Number(menu[1]));
        return;
      }
    }
    keys.add(e.code);
    if (triggers.includes('c_PIReload') && !e.repeat) reloadKey(e.shiftKey);
    // `c_PIUse` (SEAT-2, verify-r5.md — the report's own correction: there
    // is no distinctly-named "enter/exit" enum value, vehicle use shares the
    // same trigger a real Use-key bind would). In free fly E is already the
    // vertical thrust, so both branches ask for a mode first. The 1.0s
    // per-player cooldown (SEAT-6) below gates the whole branch, same as the
    // real `toggleEntryPoint`.
    if (triggers.includes('c_PIUse') && !e.repeat && !e.ctrlKey && !e.metaKey
        && !e.altKey && pageInput.seatToggleReady()) {
      useKey();
    }
    // `c_PIToggleCameraMode` is input channel 26, bound to IDKey_C in every
    // one of the game's own control maps -- Infantry's included, which is
    // why it reaches a soldier at all. In a seat the seat's own
    // `VehicleCamera` owns the cycle (every seat has one: driver, passenger,
    // gunner, bare gun). On foot `soldier-camera.js` owns it: C walks the
    // canopy's three views, and on the ground toggles first person and the
    // chase view (`FOOT_VIEW_CYCLE`), as retail's C does on foot.
    // Dead, the same key walks the death camera to the next living human
    // teammate (`FreeCamera::handlePlayerInput`, `death-camera.js`).
    if (triggers.includes('c_PIToggleCameraMode') && !e.repeat
        && !e.ctrlKey && !e.metaKey) {
      if (page.soldierDead) page.toggleDeathCamera?.();
      else page.cycleView();
    }
    // `c_PILie`, a non-repetitive trigger, so it toggles rather than holds.
    if (triggers.includes('c_PILie') && !e.repeat
        && page.optOnFoot.checked && page.soldier) page.toggleProne();
    // `c_PIDrop` (DROP / PICK-UP KIT, G in the shipped Infantry.con), also
    // non-repetitive: the kit at his feet, if one is in reach
    // (`kit-drops-page.js`; input bit 25 in `checkPlayerTriggers`).
    if (triggers.includes('c_PIDrop') && !e.repeat && !e.ctrlKey && !e.metaKey
        && !e.altKey && page.optOnFoot.checked && page.soldier) page.pickupKit?.();
    if (!e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      for (const t of triggers) if (cameraOrSpawnTrigger(t)) break;
    }
    // Every key any context binds stops being the browser's while the page
    // is captured: the control map's set, not a hand-written list. The free
    // camera's `FLY_KEYS` is the viewer's own and rides along.
    if (pageInput.captured && (page.FLY_KEYS.has(e.code)
        || page.activeCodes().has(e.code))) e.preventDefault();
  });
  addEventListener('keyup', e => {
    // Push-and-hold: the board held up on the scoreboard key goes with the
    // key, whatever else has the keyboard by then. One opened from the spawn
    // screen stays.
    if (page.codeTriggers(e.code).includes('c_PIShowScoreBoard')
        && page.scoreboardOpen() && !page.scoreFromSpawn) page.setScoreboard(false);
    // A key released under an open console must not reach `keys` either: the
    // set is only ever read for movement, and the console has the keyboard.
    // The Escape menu has it on the same terms.
    if (page.escMenuCaptures() && page.escMenuKeyup(e)) e.preventDefault();
    if (page.consoleCaptures() || page.escMenuCaptures()) return;
    // Under the chat line a held throttle key stays held until the line
    // closes (`openChat`); the release is remembered and applied then.
    if (page.chatCaptures?.()) {
      chatReleased.add(e.code);
      return;
    }
    keys.delete(e.code);
  });

  /** The line opens (0x006AC0A0 / 0x006AC0E0). While it is open retail's
   *  `Setup__dispatchPlayerInput` passes the player's input through
   *  0x00446ED0, which zeroes all of it but `c_PIThrottle`, held at the value
   *  it had when the line opened (`Setup+0x150`, read at 0x00448C5F), and the
   *  mouse-look and camera axes. So a soldier running forward keeps running,
   *  strafe, fire and every trigger stop, and the mouse still turns the
   *  view. Here: every held key but a throttle key is let go, the mouse
   *  buttons are let go, and a throttle key released while typing is let go
   *  when the line closes. */
  function openChat(team) {
    if (!page.chatOpen(team)) return;
    chatReleased.clear();
    for (const code of [...keys]) if (!page.throttleKey?.(code)) keys.delete(code);
    pageInput.releaseButtons();
  }
  function chatClosed() {
    for (const code of chatReleased) keys.delete(code);
    chatReleased.clear();
  }

  // The trigger bodies the keyboard branches and the joystick's dispatched
  // edges share. None of them may name a key: the binding is the control
  // map's, and these are only what the triggers *do*.
  function mapKey() {
    if (page.deployActive()) page.closeDeploy();
    // A level whose map is a place to click (the proving ground: a click
    // stands the man there, `mapPicks`) opens the big map with the pointer
    // free rather than growing the HUD widget under a captured one.
    else if (!page.mapPicks?.() && page.fullmapBox.hidden && !page.minimapBox.hidden
             && (page.optPilot.checked || (page.soldier && !page.soldierDead))) {
      // BfMap's byte +0x3c: z eases the HUD widget to the 512 square
      // (MMAP-1, MEME-13). The pointer stays captured and nothing is let go.
      page.bfmap.toggleOpen();
    } else page.toggleFullMap();
  }
  function zoomMapKey() { page.bfmap.zoomIn(); }
  function kitDigit(slot) { page.selectKitWeapon(slot); }
  function reloadKey(shift) {
    // The seat is checked before the soldier: a driver who walked in on foot
    // still has his rifle slung, and reload must reset the vehicle he is
    // actually holding the wheel of, not work the bolt.
    if (page.optPilot.checked && (page.aircraft || page.car)) {
      (page.aircraft || page.car).reset();
      page.world?.resetStick(page.LOCAL_PLAYER);
    } else if (page.optOnFoot.checked && page.soldier) {
      // Reload once there is a magazine to reload — the game's own binding —
      // and it stays the respawn only for a soldier holding nothing (a
      // weapon glb that failed to load). Shift is the deliberate road back:
      // it reopens the deploy screen rather than guessing a flag.
      if (shift) {
        if (!page.deployActive()) page.openDeploy();
      } else if (page.handWeapon?.data?.magazine) page.startReload();
      else page.spawnAtFlag(true);
    } else if (!page.optPilot.checked) {
      page.resetCamera();
    }
  }
  function useKey() {
    // Against a real server the press is Use on the wire and the server's
    // answer moves the player (net-room.js `requestSeatToggle`).
    const seated = page.optPilot.checked && page.occupancy;
    const onFoot = page.optOnFoot.checked && page.soldier && pageInput.captured;
    if ((seated || onFoot) && page.requestSeatToggle?.()) { pageInput.noteSeatToggle(); return; }
    // `exitSeat` picks the exit: the hull's own for a driver or a passenger
    // of a drivetrain, the seat's for a gunner or a seat of a hull with no
    // drive (`mannedActive()` is the check that is right either way).
    if (page.optPilot.checked && page.occupancy) {
      // A press: a restricted exit blocked on both sides refuses it and the
      // press is spent (SEAT-42, `toggleEntryPoint` 0x0814eee3).
      page.exitSeat({ press: true });
      pageInput.noteSeatToggle();
    } else if (page.optOnFoot.checked && page.soldier && pageInput.captured) {
      // The door is looked up on the PRESS, not read off the HUD's offer.
      // `c_PIUse`'s rising edge runs `checkPlayerTriggers` -> `toggleEntryPoint`
      // -> `BFfindEntryPoint` (lnxded 0x0831d770; ledger SEAT-1/SEAT-2), with the
      // player's position as it stands when the key goes down. The hint line is
      // driven by a 4 Hz proximity sweep (`vehicle-entry.js` `scanForEntry`), so
      // entering the cached offer makes E depend on standing in the right place
      // long enough for a sweep to latch it — and it can seat him in a door he
      // has already walked away from. `nearestEntry()` asks the same question
      // the sweep asks, at the instant of the press; the cached offer is only
      // the fallback for a page whose door list has not been indexed yet.
      const entry = page.nearestEntry() ?? page.nearEntry;
      if (entry) {
        page.enterVehicle(entry);
        pageInput.noteSeatToggle();
      } else {
        // No free door: `toggleEntryPoint` asks the bot holding the nearest
        // one for it (0x0814f1b6..0x0814f21a; bot-referee.js `requestSeat`).
        page.requestHeldSeat?.();
      }
    }
  }

  /** F9-F12 (`c_PICameraMode1..4`: INSIDE, CHASE REAR, CHASE FRONT, FLY BY)
   *  straight to that view, and SHOW SPAWNINTERFACE (`c_GIInGameMenu`, Enter
   *  in every shipped map) up — the Caps Lock branch's job, from the binding
   *  the profile gives it. Key and pad both come through here. True when the
   *  trigger was one of these. */
  function cameraOrSpawnTrigger(trigger) {
    const camera = /^c_PICameraMode([1-4])$/.exec(trigger);
    if (camera) { page.cameraMode(Number(camera[1])); return true; }
    if (trigger === 'c_GIInGameMenu') {
      // Start follows Enter through the briefing and spawn interface.
      if (page.overlay?.briefingCaptures?.()) { page.overlay.acceptBriefing(); return true; }
      if (page.deployActive()) {
        if (!page.scoreFromSpawn) page.deploySpawn();
      } else if (!page.optPilot.checked) page.openDeploy();
      return true;
    }
    return false;
  }

  // These overlays can keep pointer capture. Stop the continuously sampled
  // sticks and buttons too, even for a trigger held before the overlay opened.
  pageInput.padBlocked = () => pageInput.gamePaused || page.consoleCaptures()
    || page.chatCaptures?.() || page.overlay?.briefingCaptures?.() || page.deployActive();

  pageInput.padTriggerDown = trigger => {
    // Keep gameplay presses out of chat and menus, especially DEFINE KEY
    // which polls the very same pad. Start and Map can bring capture back.
    if (page.escMenuCaptures() || page.scoreFromSpawn) return;
    if (trigger === 'c_GIInGameMenu' || trigger === 'c_PIMap') {
      if (pageInput.gamePaused || page.consoleCaptures() || page.chatCaptures?.()) return;
      if (trigger === 'c_PIMap' && page.overlay?.briefingCaptures?.()) return;
    } else if (!pageInput.captured || pageInput.padBlocked()) return;
    if (cameraOrSpawnTrigger(trigger)) return;
    if (trigger === 'c_PIFire' || trigger === 'c_PIAltFire') {
      // Seats sample the controller level directly. On foot the hand
      // weapon needs the same clicks and zoom edges as the mouse.
      if (page.optOnFoot.checked && page.soldier && !page.soldierDead && !page.occupancy) {
        footPress(pad, trigger === 'c_PIAltFire');
      }
    } else if (trigger === 'c_PINextItem' || trigger === 'c_PIPrevItem') {
      if (inPlay() && !page.soldierDead) page.mobileCycleWeapon(trigger === 'c_PINextItem' ? 1 : -1);
    } else if (trigger === 'c_PIMap') mapKey();
    else if (trigger === 'c_PIZoomMap') zoomMapKey();
    else if (trigger === 'c_PIUse' && pageInput.seatToggleReady()) useKey();
    else if (trigger === 'c_PIToggleCameraMode') page.cycleView();
    else if (trigger === 'c_PILie') {
      if (page.optOnFoot.checked && page.soldier) page.toggleProne();
    } else if (trigger === 'c_PIDrop') {
      if (page.optOnFoot.checked && page.soldier) page.pickupKit?.();
    } else if (trigger === 'c_PIReload') reloadKey(false);
    else if (trigger === 'c_PIShowScoreBoard') {
      if (!page.deployActive() && !page.scoreboardOpen()) page.setScoreboard(true, false);
    } else {
      // The menu row as the keyboard has it: seated it switches seats, on
      // foot it raises a kit slot.
      const menu = /^c_PIMenuSelect([1-9])$/.exec(trigger);
      if (menu && page.optPilot.checked && page.occupancy) page.switchSeat(Number(menu[1]) - 1);
      else if (menu && page.optOnFoot.checked && page.soldier) kitDigit(Number(menu[1]));
    }
  };
  pageInput.padTriggerUp = trigger => {
    if (trigger === 'c_PIFire') pad.fire = false;
    if (trigger === 'c_PIAltFire') pad.aim = false;
    // Push-and-hold: the board held up on the pad button goes with it, the
    // way the keyboard's keyup does.
    if (trigger === 'c_PIShowScoreBoard' && page.scoreboardOpen()
        && !page.scoreFromSpawn) page.setScoreboard(false);
  };

  // Crouch is left Ctrl, for game parity with `c_PICrouch` -- but the browser
  // owns Ctrl+W outright by default, so firing while crouching still closes
  // the tab. Chromium's Keyboard Lock API (`navigator.keyboard.lock()`) can
  // reserve it, but only inside a fullscreen session the page has to request
  // first; supported desktop browsers now request that in on-foot play
  // (`kbLockEnter`, below). In Firefox and Safari, which have no Keyboard
  // Lock -- the only lever a page has is asking before the tab actually goes,
  // the way any unsaved-work page does. Scoped to mid-play (captured, on foot,
  // a live soldier) so it never fires over the spawn screen or a fly-by.
  // Chromium shows the prompt only for a page that has had a real click or key
  // press since it loaded, which mid-play always has.
  //
  // Seated play is guarded too (report #10 of features/browser-play-feedback-
  // 2026-11-06): a gunner or a pilot holds the same keys and the same right
  // button, and a tab lost from a seat loses the round as surely.
  addEventListener('beforeunload', e => {
    if (!(pageInput.captured && inPlay())) return;
    e.preventDefault();
    e.returnValue = '';
  });

  const sideEl = document.getElementById('side');
  const sideCollapseBtn = document.getElementById('side-collapse-btn');
  const mapFabBtn = document.getElementById('map-controls-fab');

  function setSideCollapsed(collapsed) {
    sideEl.classList.toggle('side-collapsed', collapsed);
    if (mapFabBtn) mapFabBtn.hidden = !collapsed;
  }
  sideCollapseBtn?.addEventListener('click', e => {
    e.stopPropagation();
    setSideCollapsed(true);
  });
  mapFabBtn?.addEventListener('click', e => {
    e.stopPropagation();
    setSideCollapsed(false);
  });
  // Debug options start pulled away on every screen size; the fab restores them.
  setSideCollapsed(true);

  /** The seated player's two triggers, straight off the mouse: left is the
   *  vehicle's `c_PIFire`, right its `c_PIAltFire`. Which weapon either one
   *  reaches is the weapon's own business — a Sherman's cannon declares the
   *  first and its coaxial machine gun the second, a Corsair's guns the first
   *  and its bombs the second — so nothing here names a gun. Space still works
   *  and still means `c_PIFire`; it was the only binding there was. */
  pageInput.seatFire = false;
  pageInput.seatAltFire = false;

  // SEAT-6 (verify-r5.md, confirmed both passes): `toggleEntryPoint` opens with
  // a hard-coded 1.0s cooldown per player, refreshed on every actual toggle
  // (both `exitPlayer` and `toggleEntryPoint`'s own success path) — not a
  // per-vehicle or per-entry-point value. One shared timestamp is therefore
  // correct for this page's single soldier.
  const SEAT_TOGGLE_COOLDOWN_MS = 1000;
  pageInput.lastSeatToggle = -Infinity;

  // One queued semi-auto shot per press, spent by the hand weapon with
  // `dropClick` even if the trigger was released before its next tick.
  pageInput.clickQueued = false;
  /** A press of the right button a weapon with an alternate fire spends
   *  (`hand-fire.js` `stepAlt`): SW's knives stab, RtR's bayonets stab. */
  pageInput.altQueued = false;
  /** The touch AIM button's last state, for its press edge. */
  pageInput.touchAltHeld = false;
  /** A press of the right button on foot that no input word has carried
   *  yet. The page acts on the press itself (the zoom latch, a stab, the
   *  demolitions swap), and the server must see it too: its soldier zooms,
   *  stabs and swaps on the record's AltFire bit (ledger ZOOM-4). */
  pageInput.altPress = false;
  /** The AltFire bit of the next input word on foot, spending the press. An
   *  `altFireOnce` weapon (every vanilla zoom) gets the bit on one word only,
   *  the press, as the retail client masks a held AltFire to its fresh press
   *  (0x00500901, ZOOM-1); a weapon that zooms while held keeps it while
   *  the button is down. Until 2026-10-24 the word read only a keyboard or
   *  pad binding, so the right mouse button never reached a real server: the
   *  page zoomed and the server's soldier never did (wire.md section 44). */
  pageInput.wireAltFire = () => {
    const press = pageInput.altPress;
    pageInput.altPress = false;
    return press || (pageInput.aimHeld && !page.handWeapon?.data?.zoom?.toggle);
  };

  /** A press of the left button on foot that no input word has carried yet. */
  pageInput.firePress = false;
  /** The Fire bit a semi-auto's click adds to the next input word, spending
   *  the press: the hand weapon fires a round for a click it queued even
   *  when the button came up before the frame sampled it, so the word must
   *  carry that click too or the page fires a round the server never sees.
   *  An automatic follows the held button alone, on both sides. */
  pageInput.wireFirePress = () => {
    const press = pageInput.firePress;
    pageInput.firePress = false;
    return press && !!page.handWeapon?.data?.fireOnce;
  };

  /** Every button let go: nothing held across a mode change, an Escape, a
   *  console or a seat change may still be pulling a trigger afterwards. */
  pageInput.releaseButtons = () => {
    pointer.fire = pad.fire = false;
    pageInput.clickQueued = false;
    pageInput.firePress = false;
    pointer.aim = pad.aim = false;
    pageInput.altQueued = false;
    pageInput.altPress = false;
    pageInput.seatFire = false;
    pageInput.seatAltFire = false;
  };
  /** The left button on foot: held, and a press queues one shot. `button` 2
   *  is the right one's press on a weapon with an alternate fire of its own
   *  (a stab), for a harness that has no pointer to press it with. */
  pageInput.pressTrigger = (on, button = 0) => {
    // A press is offered to a wheel-raised weapon bar first, as `buttonChange`
    // offers the mouse's.
    if (on && page.optOnFoot.checked && page.soldier && page.weaponBarFire?.()) return;
    if (button === 2) {
      if (on && page.handWeapon?.alt && !page.itemsLocked()) pageInput.altQueued = true;
      return;
    }
    pointer.fire = !!on;
    if (on) pageInput.clickQueued = pageInput.firePress = true;
  };
  pageInput.setAim = on => { pointer.aim = !!on; };
  /** The seat's `c_PIFire` and `c_PIAltFire`. */
  pageInput.setSeatTriggers = (main, alt = false) => {
    pageInput.seatFire = !!main;
    pageInput.seatAltFire = !!alt;
  };
  /** The hand weapon has spent (or refused) the queued shot. */
  pageInput.dropClick = () => { pageInput.clickQueued = false; };
  pageInput.dropAlt = () => { pageInput.altQueued = false; };
  /** The touch FIRE button: the soldier's trigger (a press queues its shot)
   *  and the seat's `c_PIFire`, whichever the mode lets it reach. */
  pageInput.setTouchTriggers = (foot, seat) => {
    pointer.fire = foot;
    if (foot) pageInput.clickQueued = pageInput.firePress = true;
    pageInput.seatFire = seat;
  };
  /** The alternate fire press on foot from a mouse, touch or controller.
   *  Returns true for a hold, false when the press was spent on its edge.
   *  The touch button used to set only the held flag, which every vanilla
   *  weapon ignores (all of them latch the zoom per press, `altFireOnce`), so
   *  on a phone the sights never came up. */
  function footAltPress(source = pointer) {
    if (page.itemsLocked()) return false;
    pageInput.altPress = true;
    const hw = page.handWeapon;
    // The demolitions pair first: AltFire on the pack or the plunger swaps
    // between them and never reaches the zoom latch. Neither weapon declares
    // a `zoomFov`, so nothing is lost by taking the press here.
    if (page.altFireDemolitions()) return false;
    // A weapon with a FireArms of its own on the right button (a knife's
    // stab, a bayonet's: `setInputFire c_PIAltFire` on a child of the
    // HandFireArms) spends the press on it. `altFireOnce` on such a weapon
    // is the stab's, not a zoom's, and the knife has no sight to zoom.
    if (hw?.alt) {
      pageInput.altQueued = true;
      // A sound-only child (`AimSound`) hears the press and leaves it to the
      // zoom: both FireArms take `c_PIAltFire`.
      if (!hw.alt.soundOnly) return false;
    }
    if (hw?.data?.zoom?.toggle) {
      // `altFireOnce` masks the *held* alt-fire input on the client
      // (0x00500901, mask 0x800000) so only a fresh press reaches the
      // weapon -- the button that just transitioned to pressed is a fresh
      // press whether it arrived alone or as half of a chord.
      hw.zoomed = !hw.zoomed;
      hw.rezoom = 0;
      return false;
    }
    source.aim = true;
    return true;
  }
  pageInput.footAltPress = footAltPress;
  pageInput.footAltRelease = () => { pointer.aim = false; };
  pageInput.setTouchAltFire = (foot, seat) => {
    // A weapon with an alternate fire of its own (a bayonet's or a knife's
    // stab) spends the press on it, as the right button does in
    // `buttonChange`: one stab on the press edge, and no zoom.
    const alt = foot ? page.handWeapon?.alt : null;
    const stab = !!alt && !alt.soundOnly;
    if (alt && !pageInput.touchAltHeld) pageInput.altQueued = true;
    pageInput.touchAltHeld = !!foot;
    pointer.aim = foot && !stab;
    pageInput.seatAltFire = seat;
  };
  /** SEAT-6's cooldown, shared by the E key and the touch ENTER button. */
  pageInput.seatToggleReady = () => performance.now() - pageInput.lastSeatToggle >= SEAT_TOGGLE_COOLDOWN_MS;
  pageInput.noteSeatToggle = () => { pageInput.lastSeatToggle = performance.now(); };

  function setFly(on) {
    pageInput.captured = on;
    if (on && page.isTouchDevice && !sideEl.classList.contains('side-collapsed')) {
      setSideCollapsed(true);
    }
    if (!on) {
      pageInput.dragging = false;
      pageInput.lockHeld = false;
      // A trigger held across an Escape must not still be firing when the
      // pointer comes back.
      pageInput.releaseButtons();
      if (document.pointerLockElement === page.renderer.domElement) {
        document.exitPointerLock();
      }
    }
    page.updateMobileControls();
  }
  /**
   * The pointer lock, asked for with the OS's pointer acceleration off
   * (`unadjustedMovement`). The engine reads the mouse through DirectInput,
   * raw counts with no acceleration (`mouse-input.js`: 0.001 x counts x
   * scale, one gain for every speed), and every look law here is written
   * against those counts. An accelerated `movementX` (the desktop's default
   * pointer profile) shrinks a slow hand and stretches a fast one, so a look
   * that starts gently barely moves and then catches up when the hand
   * speeds: the view "sticks, then updates" whatever the page does with the
   * counts (wire.md section 36). A browser that cannot give raw motion
   * refuses the option (`NotSupportedError`): the plain lock is asked for at
   * once (it spends no user activation), and the refusal is remembered so
   * the next capture asks plainly. `pageInput.rawMouse` says which one the
   * page got (null until a lock is granted).
   */
  pageInput.rawMouse = null;
  let rawRefused = false;
  /** The last mouse-state line printed, so a click that re-captures says
   *  nothing when the state has not moved (a player clicks the world a lot). */
  let lastMouseNote = null;
  try { rawRefused = localStorage.getItem('bfstats.rawMouseRefused') === '1'; } catch { /* storage off */ }
  function requestRawPointerLock(el) {
    if (rawRefused) {
      pageInput.rawMouse = false;
      return el.requestPointerLock();
    }
    let lock;
    try { lock = el.requestPointerLock({ unadjustedMovement: true }); } catch { lock = null; }
    if (!lock || typeof lock.then !== 'function') {
      // An older browser: no promise, the options ignored.
      pageInput.rawMouse = false;
      return lock;
    }
    return lock.then(() => { pageInput.rawMouse = true; }, err => {
      if (err?.name !== 'NotSupportedError') throw err;
      rawRefused = true;
      pageInput.rawMouse = false;
      try { localStorage.setItem('bfstats.rawMouseRefused', '1'); } catch { /* storage off */ }
      page.logToConsole?.('mouse: this browser gives no raw counts; the look follows the desktop\'s pointer acceleration');
      return el.requestPointerLock();
    });
  }
  /** On foot with a live soldier, or in a seat: the round's own play, where
   *  the buttons are triggers and a lost tab loses the life. */
  function inPlay() {
    return !!((page.optOnFoot.checked && page.soldier)
      || (page.optPilot.checked && page.occupancy));
  }
  // Opera's mouse gestures (opera-gestures.js): the first capture in play
  // shows the card instead, and its button takes the mouse with the click
  // the player gave it.
  const operaHint = createOperaHint({
    nav: typeof navigator !== 'undefined' ? navigator : null,
    storage: (() => { try { return localStorage; } catch { return null; } })(),
    doc: document,
    host: page.stage,
    // No fine pointer at all is a phone or a tablet, where Opera has no
    // mouse gestures. Not `isTouchDevice`: a Windows laptop with a touch
    // screen says yes to that and still plays with a mouse.
    touch: typeof matchMedia === 'function' && !matchMedia('(any-pointer: fine)').matches,
  });
  pageInput.operaHint = operaHint;
  function capture() {
    if (operaHint.gate(inPlay(), captureNow)) return;
    captureNow();
  }
  function captureNow() {
    setFly(true);
    page.ensureAudioContext();
    // The lock is asked for, not depended on: Chrome refuses one for about a
    // second after the player pressed Escape out of the last one, and it
    // rejects rather than throws. `captured` is already true either way, so
    // dragging still turns the view and the next click takes the lock.
    const lock = requestRawPointerLock(page.renderer.domElement);
    if (lock && typeof lock.catch === 'function') lock.catch(() => {});
    // Which mouse the page actually got, once per change of state. The look can
    // only be the engine's count for count when the lock was granted for raw
    // movement, and a player comparing his pans against the retail client needs
    // to know which of the three states (`mouseReport`) he is in.
    if (typeof setTimeout === 'function') {
      setTimeout(() => {
        const r = pageInput.mouseReport();
        const note = r.locked
          ? (r.raw ? "mouse: raw counts (the engine's own device)"
            : 'mouse: pointer acceleration (this browser refused raw counts)')
          : 'mouse: no pointer lock, so the look stops at the window edge';
        if (note !== lastMouseNote) { lastMouseNote = note; page.logToConsole?.(note); }
      }, 400);
    }
    // After the pointer, never before: fullscreen spends the click's user
    // activation, and Chrome 149 refuses a pointer lock asked for after it.
    kbLockEnter();
  }
  function release() {
    setFly(false);
  }

  // --- Keyboard Lock (`?nokblock` disables it) ------------------------------
  //
  // Crouch-walking is Ctrl+W, and Chrome claims Ctrl+W before the page sees it:
  // IDC_CLOSE_TAB is one of the commands `BrowserCommandController::
  // IsReservedCommandOrKey` reserves, so no preventDefault stops the tab
  // closing. `navigator.keyboard.lock()` is the page's one lever. A locked key
  // reaches the page with every modifier -- locking KeyW sends Control+W and
  // Control+Shift+W to the page (WICG Keyboard Lock) -- because Chromium's view
  // marks it `skip_if_unhandled` and the browser never pre-handles it
  // (render_widget_host_view_event_handler.cc). The lock is live only while
  // the tab is in a fullscreen the page itself requested
  // (`KeyboardLockController::LockKeyboard` checks IsFullscreen(); F11 does not
  // count), so on foot, at capture, this asks for both.
  //
  // Measured headless in Chromium 141 and Chrome 149
  // (features/mesh-viewer-performance, Keyboard Lock):
  //  - requestFullscreen() consumes the click's activation; requestPointerLock()
  //    and keyboard.lock() do not.
  //  - keyboard.lock() needs no activation and resolves once the browser has
  //    registered the request, fullscreen or not -- the promise says nothing
  //    about whether the key is reserved.
  //  - requestFullscreen({ keyboardLock }) is not implemented; the option is
  //    never read.
  //  - With Escape locked, a short Escape reaches the page, so it still releases
  //    capture, cancels the deploy screen and closes the map; the browser leaves
  //    fullscreen only after Escape is held. Unlocked, the first Escape leaves
  //    fullscreen and the page never sees it.
  // Chromium drops the lock while the window is unfocused and re-arms it on
  // focus (`RenderWidgetHostImpl::SetPageFocus`). Firefox and Safari have no
  // navigator.keyboard: there the beforeunload prompt above remains the guard.
  // This requires fullscreen to reserve Ctrl+W, so on-foot players in a
  // supporting browser enter fullscreen on capture. `?nokblock` opts out.
  const KBLOCK = !page.params.has('nokblock') && typeof navigator.keyboard?.lock === 'function'
    && !page.isTouchDevice;
  // On-foot play holds Ctrl with -- walking, strafing, a crouched reload
  // (Ctrl+R reloads the page), E, Z, the map keys, jump -- and Escape, so its
  // short press stays the page's. The list is derived from the control map at
  // lock time, not hardcoded: the shipped player bindings carry W A S D R E Z
  // M Space Shift Ctrl, the zoom map's Alt, the chute's 9 and the rest, and
  // an imported profile moves all of them, so the lock has to follow. Keys
  // the game does not bind stay the browser's: a deliberate Ctrl+T still
  // opens a tab.
  const kblockKeys = () => ['Escape', ...page.kblockKeys()];
  pageInput.kbSession = false;        // inside the fullscreen this page asked for
  pageInput.kbLockState = 'idle';     // what lock() last said; the ?shots hook reads it

  function kbLockEnter() {
    if (!KBLOCK || !(page.optOnFoot.checked && page.soldier)) return;
    if (document.fullscreenElement !== page.stage) page.stage.requestFullscreen().catch(() => {});
    // Asked again on every capture: the session's own `fullscreenchange`
    // handler unlocks when the fullscreen ends, however it ends.
    navigator.keyboard.lock(kblockKeys()).then(
      () => { pageInput.kbLockState = 'requested'; },
      error => { pageInput.kbLockState = `rejected: ${error.name}`; });
  }

  // Leaving on-foot play ends the session, and so does the Escape that
  // closes the menu with the pointer already free.
  function kbLockLeave() {
    if (!pageInput.kbSession) return;
    navigator.keyboard.unlock();
    pageInput.kbLockState = 'unlocked';
    document.exitFullscreen().catch(() => {});
  }

  if (KBLOCK) {
    document.addEventListener('fullscreenchange', () => {
      const inside = document.fullscreenElement === page.stage;
      if (inside === pageInput.kbSession) return;
      pageInput.kbSession = inside;
      if (!inside) {
        navigator.keyboard.unlock();
        pageInput.kbLockState = 'unlocked';
      }
    });
  }
  pageInput.touchFlying = false;
  const activeTouches = new Map();
  pageInput.touchPinchDist = 0;
  pageInput.touchMidX = 0;
  pageInput.touchMidY = 0;
  pageInput.isPanning = false;

  function getTouchesCenterAndDist() {
    const pts = Array.from(activeTouches.values());
    if (pts.length < 2) return null;
    const dx = pts[1].x - pts[0].x;
    const dy = pts[1].y - pts[0].y;
    return {
      midX: (pts[0].x + pts[1].x) / 2,
      midY: (pts[0].y + pts[1].y) / 2,
      dist: Math.hypot(dx, dy)
    };
  }

  // The bit a button sets in `e.buttons`, indexed by its own `e.button` number.
  // The two numberings disagree on middle vs. right: `button` calls middle 1
  // and right 2, `buttons` puts right at bit 2 (0x2) and middle at bit 4 (0x4).
  // Getting this backwards would read a right-click as a middle-click, so it
  // is a lookup table, not an arithmetic guess.
  const BUTTON_BIT = [1, 4, 2, 8, 16];

  // Real pointer lock, or -- under `?shots` -- captured and stood in for it,
  // the same way `canFire` (Infantry advance) already treats `?shots` as a
  // substitute for `captured` itself: headless Chromium never grants pointer
  // lock, so a harness has nothing else to gate on.
  function pointerLocked() {
    return document.pointerLockElement === page.renderer.domElement || page.params.has('shots');
  }

  /**
   * Where the mouse stands, as one object: the answer to "why does this page
   * turn less than the retail client for the same hand?".
   *
   * The engine reads a DirectInput device in exclusive mode, raw counts, one
   * gain at every speed (`mouse-input.js`, and `0.001 x counts x (5s + 0.1)`).
   * A browser can only match that with a pointer lock granted for
   * `unadjustedMovement`. So there are three states, and only the first is
   * parity:
   *
   *   locked + raw      the browser hands out raw counts: the look law is the
   *                     engine's, count for count.
   *   locked, not raw   the desktop's pointer acceleration shapes
   *                     `movementX`: a slow hand barely moves and a fast one
   *                     is stretched, so a pan starts late and overshoots.
   *   not locked        the page reads the cursor's travel instead, which stops
   *                     at the window edge. The view still turns (the handler
   *                     below feeds motion without a held button for exactly
   *                     this case) but one sweep is all there is until the lock
   *                     is granted.
   *
   * `countsPerSecond` is the hand's own speed, so a report from the player's
   * browser says which of the three he is in and how fast the hand was.
   */
  pageInput.mouseReport = () => ({
    locked: pointerLocked(),
    raw: pageInput.rawMouse,
    captured: pageInput.captured,
    dragging: pageInput.dragging,
    countsPerSecond: Math.round(page.mouseInput?.countsPerSecond ?? 0),
    axis: { x: page.mouseInput?.x ?? 0, y: page.mouseInput?.y ?? 0 },
    profile: page.mouseInput?.profile ?? null,
    sensitivity: page.mouseInput ? page.mouseInput.sensitivityFor(page.mouseInput.profile) : null,
    scale: page.mouseInput ? page.mouseInput.scaleFor() : null,
    countsPerPixel: page.mouseInput?.countsPerPixel ?? null,
    // Degrees a count buys this page, and the counts a full turn costs: the
    // two numbers to compare against the retail client on the same mouse.
    degreesPerCount: page.mouseInput ? 0.001 * 3 * 30 * page.mouseInput.scaleFor() * page.mouseInput.countsPerPixel : null,
    countsPerTurn: page.mouseInput ? 360 / (0.001 * 3 * 30 * page.mouseInput.scaleFor() * page.mouseInput.countsPerPixel) : null,
  });
  // A debug global, like `__net` and `__roomHullAt`: `pageInput` lives in this
  // module's closure and the composed page bag cannot carry a plain field, so
  // the report is published where the console and `__net()` can reach it.
  if (typeof window !== 'undefined') window.__mouseReport = pageInput.mouseReport;

  // Left is `c_PIFire`, right is `c_PIAltFire` (`Infantry.con`) while captured,
  // on foot and pointer-locked -- the same gate `pointerdown` always checked.
  // A second button pressed while the first is already held never reaches
  // `pointerdown`: the browser reports it as a `pointermove` carrying the
  // button that changed (`e.button`) and the new chord (`e.buttons`), plus a
  // `mousedown` this page does not listen for. Releasing one of two held
  // buttons is the same story on `pointerup`'s side. `pointerdown`, `pointerup`
  // and that chorded `pointermove` all funnel through here so a chord is never
  // silently dropped -- confirmed against real Chromium event order with
  // `scratchpad/chord.cjs` (a held left + a right press/release fires
  // `pointermove button=2 buttons=3` then `buttons=1`, no `pointerdown`/`up`
  // at all for the right button).
  //
  // A release is handled before the gate, not after it: death or a redeploy
  // while the trigger is held nulls `soldier` out from under it (see the
  // `soldier = null` sites), and the pointerup that follows must still clear
  // `triggerHeld`/`aimHeld` or the next life starts with the trigger stuck.
  // A fresh press still needs the full gate -- there is no weapon, no rig and
  // no meaning to "zoomed" without one. Zoom is never touched on a release;
  // `altFireOnce` only toggles on a fresh press.
  function buttonChange(e) {
    // Both triggers are dead under an open console, press and release alike.
    if (page.consoleCaptures()) return;
    const pressed = !!(e.buttons & BUTTON_BIT[e.button]);
    if (!pressed) {
      if (e.button === 0) { pointer.fire = false; pageInput.seatFire = false; }
      else if (e.button === 2) { pointer.aim = false; pageInput.seatAltFire = false; }
      return;
    }
    // `c_PIFire` and `c_PIAltFire` are zeroed while the chat line is open
    // (0x00446ED0); a release still lands above.
    if (page.chatCaptures?.()) return;
    // Captured is enough: the look already runs without the lock (the
    // unlocked `pointermove` branch), so a trigger that also demanded it was
    // dead whenever the browser dropped or refused the lock -- the owner's
    // tank and flak that would not fire in one browser and did in Chrome
    // (2026-10-22). The press asks for the lock back (`pointerdown`).
    if (!pageInput.captured) return;
    // Seated, the two buttons are the vehicle's own two triggers rather than
    // the soldier's. `Sherman.con` is the case that makes this matter: the
    // cannon declares `c_PIFire` and `Coaxial_browning` declares `c_PIAltFire`,
    // so with only Space wired to `c_PIFire` the coaxial machine gun had no
    // input at all and could never be fired from the driver's seat — the guns
    // were collected, the FireState existed, and nothing ever pulled it.
    if (page.optPilot.checked && page.occupancy) {
      if (e.button === 0) pageInput.seatFire = true;
      else if (e.button === 2) pageInput.seatAltFire = true;
      return;
    }
    if (!(page.optOnFoot.checked && page.soldier)) return;
    if (e.button === 0 || e.button === 2) footPress(pointer, e.button === 2);
  }

  function footPress(source, alternate) {
    // The weapon bar the wheel raised takes either button first: the client's
    // input dispatcher swallows Fire and AltFire while it is up and turns the
    // press into the highlighted slot's `c_PIMenuSelect` (0x00448e41, ledger
    // HUD-16). A bar raised by a number key lets the shot through.
    if (page.weaponBarFire?.()) return;
    // No active item, no shot. Both buttons are `handleMessage` messages -- Fire
    // is 6 and AltFire is 7 -- and the gate at `0x082772ac` drops the dispatch
    // whole while `c_AsmHideWeapon` is up. `footFire` would refuse the trigger
    // anyway; this is here so a swimmer does not bank a click or toggle a zoom on
    // a weapon he is not holding.
    if (alternate) footAltPress(source);
    else if (!page.itemsLocked()) {
      source.fire = true;
      pageInput.clickQueued = pageInput.firePress = true;
    }
  }

  /** Drag-to-fly-forward is the free camera's gesture only: with a soldier
   *  on foot or in a seat, a canvas drag is the LOOK, and walking belongs to
   *  the MOVE pad (the viewer's own separation,
   *  features/mobile-four-finger-controls). */
  function syncTouchFlying() {
    pageInput.touchFlying = !((page.optOnFoot.checked && page.soldier)
      || page.occupancy);
  }

  page.renderer.domElement.addEventListener('pointerdown', e => {
    pageInput.buttons = e.buttons | 0;
    // The mission briefing owns the pane while it is up, the way it owns the
    // keyboard. A click behind it would `capture()` the pointer — and once
    // the lock is held the cursor is gone and READY can never be clicked;
    // the drag then moves the free camera behind the plate. The game's own
    // rule: the briefing is closed before the game takes any input at all.
    if (page.overlay?.briefingCaptures?.()) return;
    if (e.pointerType === 'touch') {
      activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try { page.renderer.domElement.setPointerCapture(e.pointerId); } catch {}
      setFly(true);
      page.ensureAudioContext();

      if (activeTouches.size === 1) {
        pageInput.lastPointerX = e.clientX;
        pageInput.lastPointerY = e.clientY;
        pageInput.dragging = true;
        syncTouchFlying();
        pageInput.isPanning = false;
      } else if (activeTouches.size === 2) {
        pageInput.touchFlying = false;
        pageInput.isPanning = true;
        const geom = getTouchesCenterAndDist();
        if (geom) {
          pageInput.touchMidX = geom.midX;
          pageInput.touchMidY = geom.midY;
          pageInput.touchPinchDist = geom.dist;
        }
      }
      return;
    }

    // Desktop mouse. On foot with the pointer already locked, the buttons stop
    // being a drag and become the game's own bindings — `c_PIFire` on the left,
    // `c_PIAltFire` (aim) on the right, `Infantry.con` — so the very first
    // click still captures and only the clicks after it pull the trigger.
    // Seated players get the same gate: the buttons are triggers, not a drag,
    // and must not fall through to the orbit/pan branch below.
    // In play the buttons are triggers whether or not the lock is held. A
    // press without it used to fall through to the drag below, which pulled
    // no trigger and swung the camera instead: a gunner who had lost the lock
    // saw his view turn while the flak stood still and fired nothing. The same
    // press asks for the lock back, as the capturing click does.
    if (pageInput.captured && ((page.optPilot.checked && page.occupancy)
        || (page.optOnFoot.checked && page.soldier))) {
      if (!pointerLocked()) {
        const lock = requestRawPointerLock(page.renderer.domElement);
        if (lock && typeof lock.catch === 'function') lock.catch(() => {});
      }
      buttonChange(e);
      return;
    }
    if (e.button === 0) {
      pageInput.dragging = true;
      pageInput.isPanning = false;
      pageInput.lastPointerX = e.clientX;
      pageInput.lastPointerY = e.clientY;
      try { page.renderer.domElement.setPointerCapture(e.pointerId); } catch {}
      capture();
    } else if (e.button === 1 || e.button === 2) {
      pageInput.dragging = true;
      pageInput.isPanning = true;
      pageInput.lastPointerX = e.clientX;
      pageInput.lastPointerY = e.clientY;
      try { page.renderer.domElement.setPointerCapture(e.pointerId); } catch {}
      setFly(true);
      page.ensureAudioContext();
    }
  });

  page.renderer.domElement.addEventListener('pointerup', e => {
    pageInput.buttons = e.buttons | 0;
    if (e.pointerType === 'touch') {
      activeTouches.delete(e.pointerId);
      try {
        if (page.renderer.domElement.hasPointerCapture(e.pointerId)) {
          page.renderer.domElement.releasePointerCapture(e.pointerId);
        }
      } catch {}

      if (activeTouches.size === 0) {
        pageInput.touchFlying = false;
        pageInput.dragging = false;
        pageInput.isPanning = false;
      } else if (activeTouches.size === 1) {
        const remaining = activeTouches.values().next().value;
        pageInput.lastPointerX = remaining.x;
        pageInput.lastPointerY = remaining.y;
        syncTouchFlying();
        pageInput.isPanning = false;
      } else {
        const geom = getTouchesCenterAndDist();
        if (geom) {
          pageInput.touchMidX = geom.midX;
          pageInput.touchMidY = geom.midY;
          pageInput.touchPinchDist = geom.dist;
        }
      }
      return;
    }

    pageInput.dragging = false;
    pageInput.isPanning = false;
    // Same gate and the same function as the press: `buttonChange` reads
    // `pressed` off `e.buttons`, which is already false for the button that
    // just came up, so this clears the right one without repeating the check.
    buttonChange(e);
    try {
      if (page.renderer.domElement.hasPointerCapture(e.pointerId)) {
        page.renderer.domElement.releasePointerCapture(e.pointerId);
      }
    } catch {}
  });

  page.renderer.domElement.addEventListener('pointercancel', e => {
    if (e.pointerType === 'touch') {
      activeTouches.delete(e.pointerId);
    }
    if (activeTouches.size === 0) {
      pageInput.touchFlying = false;
      pageInput.dragging = false;
      pageInput.isPanning = false;
    }
  });

  page.renderer.domElement.addEventListener('contextmenu', e => {
    e.preventDefault();
  });

  // While the game has the mouse, its buttons are the game's and nothing
  // else's (report #10, features/browser-play-feedback-2026-11-06): every
  // down, up and auxclick of every button, and the context menu anywhere on
  // the document, have their default taken away. That keeps a held right
  // button from starting anything the browser can stop, and the side buttons
  // from going Back or Forward mid-round. It does not stop Opera's gestures
  // (opera-gestures.js says why and shows the hint); it is the cheap half.
  //
  // Only presses the game itself takes: on the canvas, or anywhere under the
  // pointer lock (where every event is the canvas's). The side panel stops
  // its own pointerdown before it gets here, a field, a button or a menu
  // canvas is never the target, and none of this runs uncaptured -- the
  // Escape menu, the map and the console all release the mouse first. Touch
  // is left alone: a prevented touch pointerdown would cancel the click the
  // phone's buttons are made of. (Not `isTouchDevice`, which a touch-screen
  // laptop and a narrow window both answer yes to, mouse or not.)
  const isField = t => !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA'
    || t.tagName === 'SELECT' || t.tagName === 'BUTTON' || !!t.isContentEditable);
  function gameOwnsPress(e) {
    if (!pageInput.captured) return false;
    if (e.pointerType !== undefined && e.pointerType !== 'mouse') return false;
    if (e.sourceCapabilities?.firesTouchEvents) return false;
    if (isField(e.target)) return false;
    return document.pointerLockElement === page.renderer.domElement
      || e.target === page.renderer.domElement;
  }
  pageInput.gameOwnsPress = gameOwnsPress;
  /** The right button, as the page last heard it from the mouse itself: a
   *  chord's second button reaches only `mousedown`, never `pointerdown`,
   *  and a prevented `pointerdown` may suppress the `mousedown`, so both
   *  report the mask. */
  pageInput.rightDown = false;
  function blockPress(e) {
    if (e.type !== 'auxclick' && typeof e.buttons === 'number') pageInput.rightDown = !!(e.buttons & 2);
    if (!gameOwnsPress(e)) return;
    // A prevented press may keep the focus where it was. The click that
    // took the mouse would have taken it off a sidebar field, and a field
    // left focused would swallow every key (`uiFocused`), so it goes here.
    if (e.type === 'pointerdown' || e.type === 'mousedown') {
      const a = document.activeElement;
      if (isField(a) && typeof a.blur === 'function') a.blur();
    }
    e.preventDefault();
  }
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'auxclick']) {
    document.addEventListener(type, blockPress);
  }
  document.addEventListener('contextmenu', e => {
    if (pageInput.captured && !isField(e.target)) e.preventDefault();
  });
  // The page went hidden in play with the right button held: the shape of
  // an Opera gesture taking the window (a new tab came to the front). The
  // hint comes back when the player does, dismissed or not.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      const rightHeld = pageInput.rightDown || !!(pageInput.buttons & 2)
        || pageInput.aimHeld || pageInput.seatAltFire;
      operaHint.noteHidden(inPlay(), rightHeld);
      return;
    }
    pageInput.rightDown = false;
    if (operaHint.noteVisible(() => { if (inPlay()) captureNow(); })) release();
  });
  document.getElementById('side').addEventListener('pointerdown', e => {
    e.stopPropagation();
  });

  document.addEventListener('pointerlockchange', () => {
    if (document.pointerLockElement === page.renderer.domElement) {
      pageInput.lockHeld = true;
      pageInput.dragging = false;
      setFly(true);
      return;
    }
    if (pageInput.lockHeld) {
      pageInput.lockHeld = false;
      setFly(false);
    }
  });
  document.addEventListener('pointermove', e => {
    if (!pageInput.captured) return;
    // Mouse look is off under an open console. The pointer lock is kept — the
    // console is a keyboard surface and closing it should drop you straight
    // back into play — so the deltas are simply dropped.
    if (page.consoleCaptures()) return;
    // A paused game turns no view: the deltas would all land on the first
    // frame after it.
    if (pageInput.gamePaused) return;
    if (pointerLocked()) {
      // Motion, a button edge, or both, decided off the `buttons` mask
      // against the last one seen (pointer-route.js): a held right button
      // (the aim) must never swallow the look, whatever `e.button` says.
      routePointerMove(pageInput, e, {
        buttonChange,
        lookDelta: (dx, dy) => page.lookDelta(dx, dy),
      });
      return;
    }

    if (e.pointerType === 'touch') {
      if (!activeTouches.has(e.pointerId)) return;
      activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (activeTouches.size >= 2) {
        const geom = getTouchesCenterAndDist();
        if (geom) {
          const dMidX = geom.midX - pageInput.touchMidX;
          const dMidY = geom.midY - pageInput.touchMidY;
          pageInput.touchMidX = geom.midX;
          pageInput.touchMidY = geom.midY;

          page.panCamera(dMidX, dMidY);

          const dDist = geom.dist - pageInput.touchPinchDist;
          pageInput.touchPinchDist = geom.dist;
          if (Math.abs(dDist) > 1) {
            page.dollyCamera(dDist * 0.7);
          }
        }
        return;
      }

      if (!pageInput.dragging) return;
      const dx = e.clientX - pageInput.lastPointerX;
      const dy = e.clientY - pageInput.lastPointerY;
      pageInput.lastPointerX = e.clientX;
      pageInput.lastPointerY = e.clientY;

      if (pageInput.isPanning) {
        page.panCamera(dx, dy);
      } else if (pageInput.touchFlying) {
        // Free roam only: the drag flies the free camera forward and looks
        // with it. In play the left-half look zone owns the pan
        // (features/mobile-four-finger-controls: navigation on the left,
        // actions on the right), so a stray drag on the action side must not
        // jerk the camera while the right thumb is firing. `TOUCH_LOOK_SCALE`
        // times the raw finger travel (touch-controls.js).
        page.lookDelta(dx * TOUCH_LOOK_SCALE, dy * TOUCH_LOOK_SCALE);
      }
      return;
    }

    // Captured and in play, but the lock is not held (the browser refused it,
    // or an Escape dropped it and the next click has not got it back): retail's
    // mouse is exclusive by construction, so the page keeps the look alive from
    // the travel it can see instead of demanding a held button the game never
    // asks for. The travel stops at the window edge, which is the one thing the
    // lock exists to remove (`mouseReport` above): bounded, not parity.
    const inPlay = (page.optOnFoot.checked && page.soldier)
      || (page.optPilot.checked && page.occupancy);
    if (inPlay && !pageInput.dragging) {
      page.lookDelta(e.movementX, e.movementY);
      return;
    }

    if (!pageInput.dragging) return;
    const dx = e.clientX - pageInput.lastPointerX;
    const dy = e.clientY - pageInput.lastPointerY;
    pageInput.lastPointerX = e.clientX;
    pageInput.lastPointerY = e.clientY;

    if (pageInput.isPanning) {
      page.panCamera(dx, dy);
    } else {
      page.lookDelta(dx, dy);
    }
  });
  document.addEventListener('wheel', e => {
    if (!pageInput.captured) return;
    // A panel over the page that scrolls its own lists (the dogfight school,
    // `data-own-wheel`) keeps its wheel: cancelled here, its sidebar would
    // only scroll by dragging the scrollbar.
    if (e.target instanceof Element && e.target.closest('[data-own-wheel]')) return;
    // The briefing owns the pane; the dolly does not reach through it.
    if (page.overlay?.briefingCaptures?.()) return;
    e.preventDefault();
    // `c_PINextItem` / `c_PIPrevItem` are zeroed under the chat line too.
    if (page.chatCaptures?.()) return;
    // On foot the wheel is `c_PINextItem` / `c_PIPrevItem`: it walks the weapon
    // bar's highlight over the kit's icons (wrapping) and raises nothing until
    // Fire commits it — the game's own mouse-wheel behaviour — instead of
    // dollying. The free-fly dolly does nothing lasting on foot anyway: the
    // soldier's own eye height sets camera.position.y every frame.
    if (page.optOnFoot.checked && page.soldier && page.cycleKitWeapon(e.deltaY > 0 ? 1 : -1)) {
      return;
    }
    // In an `artPos` seat with a teammate's marker up, the pair steps through
    // the scouts' markers instead (ledger SPOT-9); otherwise it keeps its
    // usual meaning.
    if (page.optPilot.checked && page.occupancy && page.scoutStep?.(e.deltaY > 0 ? 1 : -1)) {
      return;
    }
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 80 : 1;
    page.camera.position.y -= e.deltaY * scale * 0.12 * (page.isSlow() ? page.FLY_SLOW : 1);
    page.clampAltitude();
  }, { passive: false });


  Object.assign(pageInput, {
    KBLOCK,
    capture,
    kbLockLeave,
    keys,
    release,
    setFly,
    setSideCollapsed,
  });
  // `KBLOCK_KEYS` keeps its name for the `?kblock` hooks, but it is now the
  // control map's player bindings read live — an import moves it.
  Object.defineProperty(pageInput, 'KBLOCK_KEYS', {
    get: () => kblockKeys(),
    enumerable: true,
  });
  return pageInput;
}
