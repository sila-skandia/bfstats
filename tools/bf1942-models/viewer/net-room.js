// The page in a room (`?room=`): the netcode client, the remote players'
// renderer, the prediction ledger and its reconciler, the seat rows on the
// control channel, the parked-hull replicas, and the room's error card.
// Lifted out of map.html (features/vehicle-instance-refactor Part 2); built
// where the block sat, and the join starts there as it did.

import * as THREE from 'three';
import { createRoomClient } from './netcode-client.js';
import { createRelayClient, VIEW_PITCH_PER_AIM } from './net-relay.js';
import { createServerStatics } from './server-statics.js';
import { createKitSync } from './relay-kit-ammo.js';
import { glbJson } from './tank-launchers.js';
import { fetchFirst, weaponUrls } from './pose-bases.js';
import { createRemoteRounds } from './net-remote-rounds.js';
import { createHandRounds } from './net-hand-rounds.js';
import { createRemoteRenderer, heldHullIds } from './netcode-render.js';
import { createServerRounds } from './net-server-rounds.js';
import { fireArmsOrder, reconcileGun } from './gun-sync.js';
import { createServerEntities } from './server-entities.js';
import { createServerSpawnGroups, knownGroups } from './server-spawn-groups.js';
import { deltaRotation } from './correction-blend.js';
import { CORRECTION_Y_TOLERANCE, createAimReconciler, createHullReconciler, createPredictionGuard, createReconciler } from './netcode-reconcile.js';
import { classifyRoot, DRIVE_KINDS, surveyVehicle } from './seat-survey.js';
import { heldSlotsOf } from './spawned-craft.js';
import { turnCarriedRunningGear } from './carried-wheels.js';
import { deployCountdownLine, DEFAULT_SPAWN_TIME, DEFAULT_SPAWN_DELAY } from './spawn-timer.js';
import { Knockback } from './knockback.js';
import { playerChatLine, SayQueue, warningPlate, plateString } from './chat-log.js';
import { shouldResumeServerLife } from './server-life.js';
import { hullHpChange, matchServerGuns, seatHost, seatPlanForRow, takeServerMagazines } from './server-seat.js';
import { createInputPacer } from './input-pace.js';
import { createInputIndex } from './input-index.js';
import { createStatusMessage, stepStatusMessage } from './status-message.js';
import { closeNotice, createRoomHostClient, joinExtras, roomStore } from './room-host-client.js';
import { indexRelayCopies, indexSceneCopies, relayCopiesByTemplate } from './relay-copies.js';

/**
 * Built once by the page, where this code used to sit. `page` hands in
 * what it reads of the rest of the page, as getters (a binding the page
 * reassigns is read live):
 * `announceCapture`, `applyVisibility`, `bindDynamicShading`, `bust`,
 * `camera`, `captured`, `damageVisuals`, `deployActive`, `enterVehicle`,
 * `exitSeat`, `extras`, `flags`, `groundHeight`, `hoistCaptureFlag`, `loader`, `lockHeld`,
 * `logToConsole`, `manifest`, `MODELS_BASE`, `nearEntry`, `occupancy`,
 * `openDeploy`, `optOnFoot`, `optPilot`, `paintDeployChrome`, `params`,
 * `deployJoined`, `deployWaiting`, `resumeServerLife`, `worldReady`,
 * `renderer`, `scene`, `setDeployTeam`,
 * `soldier`, `soldierArmor`, `soldierDead`, `syncVehicleSpawnOwnership`,
 * `templateNameOf`, `vehicleDamage`, `vehiclePads`, `remoteStand`, `remoteGone`, `fireStateFor`,
 * `dropEntryPoints`, `handWeapon`, `handSlot`, `adoptServerItem`, `vehicles`, `playWorldReload`, `placeParkedHull`, `world`,
 * `currentRoot`, `collider`.
 */
export function createNetRoom(page) {
  const room = {
    get roomName() {
      return nameInUse || browserPlayerName?.current({ forRoom: !!roomCode }) || 'Player';
    },
    set roomName(name) { nameInUse = name; },
  };
  // The server's GameRules switches the page does not route through
  // ServerSettings (the crosshair's centre point); null until a server sends
  // them, and the crosshair keeps its default.
  room.serverRules = null;

  // --- the room (netcode-play-multiplayer P2) ----------------------------------
  //
  // `?room=<code>` joins the room server at the same origin (`/netcode` —
  // HAProxy's path-beg ACL rides it through, WS and the JSON lobby both).
  // netcode-client.js owns the wire (the engine's 104-bit input word, the 20 Hz
  // snapshots, the seq law); netcode-render.js draws the server-confirmed
  // remotes the way replay.js draws recordings; this page glues the two onto
  // the local sim's seams and sends the engine's control-channel rows (seat
  // enter/exit/switch, respawn) from the page's own mount/spawn code. Without
  // `?room=` every binding below is a no-op — single-player is untouched.
  const roomCode = page.params.get('room');
  // `?relay=127.0.0.1:17942` (or a full `ws://` URL) plays against a real
  // BF1942 server through a local relay app instead of a
  // room server: the same page, the same renderer, the same input path, a
  // different transport behind the client seam (`net-relay.js`). The relay
  // holds the connection to the server, so the page's join asks it to spawn
  // rather than opening anything. Nothing else is needed in the URL: the
  // relay knows the server's mod, level and game type, and the join reloads
  // the page onto them (`onjoined`).
  const relayParam = page.params.get('relay');
  const relayUrl = relayParam
    ? (/^wss?:\/\//i.test(relayParam) ? relayParam : `ws://${relayParam}`)
    : null;
  const browserPlayerName = relayUrl ? null : page.browserPlayerName;
  // Solo play follows the current profile until a console command renames
  // the player. A room keeps the name it sent at join until the server updates it.
  let nameInUse = browserPlayerName ? null : page.params.get('name');
  // Server-authoritative multiplayer: the server's stream is the world, and
  // the page simulates only its own player
  // (`features/server-authoritative-multiplayer/README.md`).
  //
  // ON for every relay join, because that is what joining a server means:
  // the server owns the world and the page draws it. `&authority=0` returns
  // to the old behaviour -- the page's own level vehicles married to the
  // server's objects by template and proximity -- which is worth keeping
  // for a side-by-side while this is young. Single player never sees any of
  // it: without a relay there is no authority to defer to.
  const serverAuthority = !!relayUrl && page.params.get('authority') !== '0';
  /**
   * `&predict=0`: do not predict the local player at all -- put his body
   * where the server's lerped stream has it, every tick, and run no
   * reconciliation.
   *
   * OFF by default, because the retail client is the reference: it predicts
   * its own soldier from the same actions it sends (netcode.md P-1) and takes
   * the server's word whole at the acked tick (`readControlObjectState`,
   * which the reconciler at smoothing 1 is a port of; error measured live at
   * 1.8 cm median, 12 cm p90). The strict mode instead draws the OWN body a
   * render lookback (100 ms) plus half a round trip behind the keys -- the
   * view turns at once while the translation lags, which reads as rubber --
   * and that is the one feel retail never has. It stays behind `&predict=0`
   * for the side-by-side; the server is still the truth either way, the two
   * differ only in who moves the body between the server's words.
   * (History: the strict mode was the default for a day on the strict reading
   * of "the server stream is the absolute source of truth", and the owner's
   * next session reported the result as stuttery.)
   */
  const noPredict = serverAuthority && page.params.get('predict') === '0';
  /** `?blend=0` draws every server correction as the jump it is, for an A/B
   *  against the eased drawing (correction-blend.js). */
  const noBlend = page.params.get('blend') === '0';
  /** How the seated gun takes the server's word at an ack: `state` (the
   *  default) the angle and the speed register, its newer ticks re-run;
   *  `?seatAimSync=angle` the angle alone, the law before wire.md section
   *  40, kept for an A/B. */
  const seatAimSync = page.params.get('seatAimSync') === 'angle' ? 'angle' : 'state';
  room.serverNoPredict = noPredict;
  room.serverAuthority = serverAuthority;
  // The server's spawn groups (`server-spawn-groups.js`): which a human can
  // spawn on and where each ring is, the table retail's spawn map draws from.
  // A relay page reads them off its `e:'spawnGroups'` rows; the deploy
  // screen's carried points take them through `hull-bodies.js`.
  room.serverSpawnGroups = relayUrl ? createServerSpawnGroups({
    known: () => knownGroups(page.extras, page.extras?.worldSize),
    width: () => page.extras?.worldSize ?? 0,
  }) : null;
  /** The spawn rows of one relay frame, ahead of the client: a cheap test
   *  first, since nearly every frame carries none. */
  function noteSpawnGroups(data) {
    if (!room.serverSpawnGroups || typeof data !== 'string') return;
    if (data.includes('"setLevel"')) room.serverSpawnGroups.clear();
    if (!data.includes('"spawnGroups"')) return;
    for (const line of data.split('\n')) {
      if (!line.includes('"spawnGroups"')) continue;
      try { room.serverSpawnGroups.apply(JSON.parse(line)); } catch { /* a bad row is the client's to report */ }
    }
  }

  // The join, the retail client's way. Retail connects first ("CONNECTING TO <addr>", BF1942.exe
  // 0x0069f5e0), loads the level the server's SetLevel names, and plays only
  // once the server's world dump is complete. map.html waits on
  // `relayLevel()` before it loads any level (no default Aberdeen), and
  // level-load.js holds the loading screen on `serverWorldWait()`, so the
  // deploy screen cannot open, nor a spawn go out, before the world is in.
  let levelWaiters = [];
  let worldWaiters = [];
  /** True when nothing stands between the page and play on the server's
   *  side: no relay, or the server's world dump for this load is in. */
  room.netWorldReady = () => !relayUrl || !room.roomClient || !!room.roomClient.worldReady?.();
  /** The server's level `{level, mod, mode, modeDefault, server, address}`,
   *  once the join names it; null without a relay or when the join is
   *  given up (PLAY SOLO). */
  room.relayLevel = () => {
    if (!relayUrl) return Promise.resolve(null);
    const known = room.roomClient?.serverLevel?.();
    if (known) return Promise.resolve(known);
    return new Promise(resolve => levelWaiters.push(resolve));
  };
  /** Settles when the server's world dump for the current load is complete. */
  room.serverWorldWait = () => {
    if (room.netWorldReady()) return Promise.resolve(true);
    return new Promise(resolve => worldWaiters.push(resolve));
  };
  /** The address the relay joins, once it has said (its `server` row). */
  room.relayAddress = () => room.roomClient?.serverAddress?.() ?? null;
  /** What the loading screen holds on (level-load.js): the world dump, then
   *  the models of every hull it named (`server-entities.js` `prewarm`). */
  room.serverPlayWait = () => {
    worldWaitSince = performance.now();
    return room.serverWorldWait()
      .then(ok => (ok && room.serverEntities && room.roomClient ? room.serverEntities.prewarm(room.roomClient) : ok));
  };
  /** How the wait above is going, for the loading screen (`progress.js`
   *  `hold`'s `status`): the bar's share for the server's world creeps on with
   *  the time (the dump names no total; 23 to 25 s on a full Midway reads
   *  about 0.7), and after a few seconds a line says what has come in. The
   *  hold has no cap, so this is what tells a slow server from a hung page;
   *  Escape leaves (map.html), and a server that refuses, drops or kicks the
   *  relay puts its own modal over the screen (`roomIssueShow`). */
  let worldWaitSince = null;
  const WORLD_STATUS_TEXT_AFTER_S = 5;
  room.serverWorldStatus = () => {
    const client = room.roomClient;
    if (!client || worldWaitSince == null) return null;
    const secs = (performance.now() - worldWaitSince) / 1000;
    const ready = room.netWorldReady();
    const fraction = ready ? 0.95 : 0.9 * (1 - Math.exp(-secs / 16));
    if (secs < WORLD_STATUS_TEXT_AFTER_S) return { fraction, text: '' };
    // The object table as it fills (during the dump an object's class is not
    // known yet, so this is every object the server has made, not its hulls).
    const objects = client.vehicles?.size ?? 0;
    const text = ready
      ? "LOADING THE SERVER'S VEHICLES"
      : `RECEIVING THE SERVER'S WORLD  \u00b7  ${objects} OBJECT${objects === 1 ? '' : 'S'}  \u00b7  ${Math.floor(secs)} S`;
    return { fraction, text };
  };
  /** The server's hull templates once its world dump is in (at most
   *  SERVER_POOL_WAIT_MS), for level-load.js to park the ones the level does
   *  not place (`level-statics.js` `loadRoundSpawnPool` `extra`). Without
   *  them a server's Stuka on a level that places none had no page copy to
   *  sit in: the server seated the player, his keys flew it, and the page
   *  kept him on foot watching it (TheGreatEscape market_garden,
   *  2026-10-25). */
  const SERVER_POOL_WAIT_MS = 30000;
  room.serverHullPool = async () => {
    if (!relayUrl) return [];
    await Promise.race([room.serverWorldWait(), new Promise(r => setTimeout(r, SERVER_POOL_WAIT_MS))]);
    return room.serverEntities?.hullTemplates?.(room.roomClient) ?? [];
  };
  let lastPrewarm = -Infinity;
  function settleJoinWaiters() {
    const client = room.roomClient;
    if (!client) return;
    // The hulls' models load during the dump, as retail's load with the level.
    // Not before the level's report is in: a model picks its level variant
    // and paint from it (`vehicle-wrecks.js` `variantUrls`), and the cache
    // keeps the first one fetched.
    const now = performance.now();
    if (room.serverEntities && page.extras && now - lastPrewarm > 500) {
      lastPrewarm = now;
      room.serverEntities.prewarm(client);
    }
    const level = levelWaiters.length ? client.serverLevel?.() : null;
    if (level) for (const resolve of levelWaiters.splice(0)) resolve(level);
    if (worldWaiters.length && client.worldReady?.()) for (const resolve of worldWaiters.splice(0)) resolve(true);
  }
  /**
   * A body the server stood on a hull (a carrier's deck, a ship's spawn) is
   * stood on the page only once that hull can hold it. The page collides with
   * a server hull from its scope entry and its glb (`server-entities.js`), and
   * the server scopes the hull in with the very spawn that puts the player on
   * it: Midway's Enterprise came into scope at 49.461 s, the tick the owner
   * spawned on its deck, and the page's body fell through the 1.1 MB carrier
   * that had not loaded (2026-10-24, run 2). Retail has every model loaded at
   * the level load, so its deck is solid on the same tick. Held at most
   * DECK_WAIT_MS, so a model that never arrives cannot keep a player off the
   * field.
   */
  const DECK_WAIT_MS = 5000;
  let deckWaitSince = null;
  function deckNotReady(row) {
    const pending = !!room.serverEntities?.pendingNear?.(room.roomClient, row.x, row.y, row.z);
    if (!pending) { deckWaitSince = null; return false; }
    const now = performance.now();
    if (deckWaitSince == null) deckWaitSince = now;
    if (now - deckWaitSince > DECK_WAIT_MS) return false;
    room.netDeckWaits = (room.netDeckWaits ?? 0) + 1;
    return true;
  }
  function abandonJoinWaiters() {
    for (const resolve of levelWaiters.splice(0)) resolve(null);
    for (const resolve of worldWaiters.splice(0)) resolve(false);
  }
  // A real server marks the crosshair itself (the `hitMark` row): the retail
  // client of a dedicated server raises the marks only on the server's bool
  // (ledger XHIT-6), never from its own rounds, so the page does not either.
  room.serverMarksHits = !!relayUrl;
  // The input index the server will run each of this page's ticks at
  // (input-index.js, ledger DEV-14). The page's own rounds draw their
  // deviation at it (map.html `guns.inputDiceOf`), so a round the page
  // predicts lands where the server's does in the cone.
  const inputIndex = createInputIndex({ ackOf: () => (room.roomJoined ? room.roomClient?.ackIndex?.() ?? null : null) });
  room.netInputIndex = () => (relayUrl && page.world ? inputIndex.roundIndexAt(page.world.ticks) : null);
  // The frame's input before the world steps it (map.html `simulate`): the
  // trigger's press, against the first tick it will run.
  room.notePageInput = (input) => {
    if (relayUrl && page.world) inputIndex.notePress(page.world.ticks + 1, !!(input?.fire || input?.firePress));
  };
  // The same tick's index with no round asking: a read that fixes no lag.
  room.netTickIndex = () => (relayUrl && page.world ? inputIndex.indexAt(page.world.ticks) : null);
  // The last of the page's own draws at it, `{ tick, index, k }`, for
  // `__net().inputDraws` (a lab check reads them against the server's
  // rounds).
  room.netInputDraws = [];
  room.noteInputDraw = (index, k) => {
    room.netInputDraws.push({ tick: page.world?.ticks ?? null, index, k, ...inputIndex.debug() });
    if (room.netInputDraws.length > 64) room.netInputDraws.shift();
  };
  /**
   * Server-authority mode: the page has asked the server for a spawn and is
   * waiting to be told WHERE. Single player decides its own spawn point and
   * multiplayer must not: the server picks the point inside the group it is
   * given, so the page's guess was wrong by the width of a base -- 224 m,
   * 76 m, 76 m and 51 m in one measured round, once a life, each one a
   * teleport a round trip after the body appeared. The body waits, hidden,
   * for the first snapshot that has it alive.
   */
  let awaitingServerSpawn = false;
  let serverSpawnAskedAt = 0;
  room.noteServerSpawnAsked = () => {
    if (!serverAuthority) return;
    awaitingServerSpawn = true;
    serverSpawnAskedAt = performance.now();
  };
  /** How long the deploy screen waits for the server's spawn before asking
   *  again. A request is lost whenever the round restarts under it -- the
   *  server drops every client and the relay rejoins -- and a screen that
   *  waited for ever on a dropped word would be a player who could not play. */
  const SPAWN_REASK_MS = 5000;
  /** Whether the deploy screen must wait for the server's own spawn instead of
   *  standing a body on the press (`spawning.js` `deploySpawn`). */
  room.serverOwnsSpawn = () => serverAuthority && !!room.roomJoined;
  /** Whether the server, and not this page's sim, says where the local
   *  soldier ends each tick (`placeServerSelf`, hooked into the world's own
   *  tick by `hookServerBodyIntoTick`). */
  room.serverWalksSoldier = () => noPredict && !!room.roomJoined;
  /**
   * The deploy screen's "TIME TO SPAWN: N" line (`spawn-timer.js`), or null when
   * there is nothing to count. Retail shows the wait while the player has no
   * body -- on a fresh join and after a death -- counting to the next
   * reinforcement wave; the client reads a float it decrements
   * (`spawnScreenObj+0xC0`, BF1942.exe `FUN_006ad0a0`). Here the wait is measured
   * off the server's own clock (`roomClient.clock`) from when the page first
   * noticed it had no body, against the wave period (`spawn-timer.js`'s fallback defaults).
   * The spawn itself stays server-gated (`spawning.js`), so the number is the
   * client's own estimate of the wait, never a gate on the real spawn.
   */
  const spawnWaveParams = { spawnTime: DEFAULT_SPAWN_TIME, spawnDelay: DEFAULT_SPAWN_DELAY };
  room.spawnCountdown = () => {
    if (!serverAuthority || !room.roomJoined) return null;
    // Alive with a body: nothing to count, and the next wait starts fresh.
    if (page.soldier && !page.soldierDead) { room.spawnDiedAt = null; return null; }
    // The server's own number when the relay carries it: BFPlayer +0x8c,
    // the wait it counts down and re-arms to the next wave when the spawn
    // window closes on a player still waiting -- the retail plate's reset
    // (sent by the relay). The estimate below is the fallback for a
    // relay that does not send it.
    const served = room.roomClient?.spawnWait?.();
    if (Number.isFinite(served)) return deployCountdownLine(0, 0, { spawnTime: 0, spawnDelay: served });
    const clock = room.roomClient?.clock?.();
    if (!Number.isFinite(clock)) return null;
    // Seed the wait the first paint we notice there is no body (a death decree
    // may have set it already); self-seeding covers every death path. Re-seed
    // when the server clock has gone BACKWARD past the seed -- a round restart
    // resets it (the lab server runs `+restart 1`), and a death time from the
    // old round left the wave grid computing a ~35-minute wait ("TIME TO SPAWN:
    // 2118", live 2026-10-19) instead of the real one-wave countdown.
    if (room.spawnDiedAt == null || clock < room.spawnDiedAt) room.spawnDiedAt = clock;
    return deployCountdownLine(clock, room.spawnDiedAt, spawnWaveParams);
  };
  /** Whether the server is in its pre-game (GameStatus 3, ledger ROUND-1):
   *  the respawn plate then reads TIME_TO_START over the same wait. */
  room.serverPreGame = () => {
    if (!room.roomJoined) return false;
    if (typeof room.roomClient?.gameStatus === 'function') return room.roomClient.gameStatus() === 3;
    // An own room's pre-game (`server/authority.mjs`, ROUND-14): the HELLO's
    // and the restart row's seconds, until its `roundStart` row.
    return room.roomPreGameUntil != null && performance.now() < room.roomPreGameUntil;
  };
  /** performance.now() when an own room's pre-game ends, or null. */
  room.roomPreGameUntil = null;
  /** An own room's pre-game of `seconds`: the plate's label, and the wait
   *  the page's commit holds for (`spawning.js` `noteServerSpawnWait`). */
  function notePreGame(seconds) {
    if (!(Number(seconds) > 0)) { room.roomPreGameUntil = null; return; }
    room.roomPreGameUntil = performance.now() + Number(seconds) * 1000;
    page.noteServerSpawnWait?.(Number(seconds));
  }
  /** The status line over the respawn HUD on a retail server ("ADDITIONAL
   *  PLAYERS NEEDED...", "GAME IS RESTARTING"), stepped on the page's clock
   *  each paint: `{ show, text }` (`status-message.js`, ledger HUD-24), null
   *  off a retail server. */
  const statusPlate = createStatusMessage();
  let statusPlateAt = null;
  room.statusPlate = (strings = null) => {
    const client = room.roomClient;
    if (!room.roomJoined || typeof client?.gameStatus !== 'function') { statusPlateAt = null; return null; }
    const now = performance.now();
    const dt = statusPlateAt == null ? 0 : (now - statusPlateAt) / 1000;
    statusPlateAt = now;
    return stepStatusMessage(statusPlate, dt, {
      status: client.gameStatus(), minPlayers: client.minPlayers?.() ?? null,
      players: client.playerCount?.() ?? 0, strings,
    });
  };
  room.spawnDiedAt = null;
  room.roomClient = null;
  room.roomRenderer = null;
  room.roomJoined = false;
  room.roomPingTimer = null;
  room.roomTornDown = false;    // a deliberate teardown; not a join failure
  // P3: HP follows the server's word past this window — a destroyed-Armor decree
  // is a hard event (the page's own death loop latches the cam), but a drop
  // smaller than this is the prediction's own business, so the prediction stays
  // the predictor (netcode.md §4).
  const NET_HP_GRACE = 1.5;
  /** A room's rise past the page's count, more than the wire's whole-point
   *  rounding, that the page takes as a heal (`onsnapshot`). */
  const NET_HP_RISE = 0.5;
  // P4: the correction law lives in netcode-reconcile.js — the hard-set limit,
  // the smoothing share and the replay of the client's unacknowledged ticks are
  // all its numbers, each justified from the sim in its own header. The page
  // keeps the ledger it needs (one pose per tick, flat xyz triples) and writes
  // the plan the module hands back.
  room.netReconciler = null;
  const netTickPoses = [];
  /** Entries per tick in `netTickPoses` (local-look.js capturePresentationTick). */
  const TICK_POSE = 32;
  /** The seated rig's axis angles at the end of each tick ride
   *  `SEAT_AIM_SLOTS` numbers of a tick's pose from offset 15 (NaN past the
   *  rig's axes); its speed registers, held inputs and HP-15 scale ride
   *  offsets 22, 26 and 30. */
  const SEAT_AIM_SLOTS = 4;
  /** The last correction the reconciler asked for, for `?data` and the smoke. */
  room.netLastCorrection = null;
  room.netCorrectionCount = 0;
  room.netHardCorrectionCount = 0;
  room.netReplays = room.netRecoveries = 0;
  /** The last twelve corrections worth seeing (netJumps), for `__net().jumps`. */
  room.netJumps = [];
  /** Per acknowledged tick, the server's own view advance split into its body
   *  and twist halves, beside the correction that ack asked for. The correction
   *  is `viewYaw(seq) - this page's yaw at seq`, so it can only be nonzero if
   *  one of the two advanced differently: `dv` should equal
   *  `db + 3 x dt` on every ack, and `yaw` should be 0 on every ack where the
   *  page and the server agreed about the turn (2026-10-21, the owner's pan). */
  room.netAckTrace = [];
  /** This page's own facing at the last acked serial, degrees (`trace.dl`). */
  room.netLastAckYaw = null;

  /** A correction moves the body and touches nothing else.
   *
   *  NOT `Soldier.spawn()`, which is a respawn: it zeroes the velocity and the
   *  PHY-6 ramps, resets the stance, the gait, the bob, the view pitch and the
   *  soldier's own 60 Hz clock, and — called with no yaw — sets the facing to 0.
   *  The rigid body's `setPosition` moves `position` and `previous` together, so
   *  the render interpolation does not draw a smear across the correction
   *  either. */
  function netPlaceSoldier(x, y, z) {
    page.soldier.body.body.setPosition(x, Number.isFinite(y) ? y : page.soldier.y, z);
  }

  /**
   * Strict server authority: the local body, put where the server's own
   * samples have it AT THIS INSTANT. Run at the end of every world tick,
   * ahead of the page's presentation capture (`hookServerBodyIntoTick`), so
   * every drawn instant is interpolated between two SERVER samples rather
   * than between two sim steps.
   *
   * The sim still runs the man whole -- his stance, his gait, his bob, his
   * footsteps and his collisions are the page's as they always were, because
   * every one of those is read off the tick he has just run. Only where he
   * ENDS that tick is the server's word, so none of his own travel survives
   * into the next one.
   *
   * It replaces a hard set at every snapshot, which was two bugs at once
   * (both measured live, 2026-10-18, el_alamein through the relay):
   *
   *  * The sim kept walking him between snapshots and the row yanked him back
   *    onto the server's position ten times a second. The camera moved 0.04 m
   *    one frame and 0.21 m the next in a repeating six-frame pulse -- the
   *    jitter, which no amount of smoothing downstream could have hidden
   *    because the body really was surging and stalling.
   *  * The sim walked along the page's VIEW yaw while the server walked his
   *    body along the BODY yaw it holds, and the two are not the same angle:
   *    the engine turns the body after the view in 60 degree twist steps
   *    (measured: the server's body yaw stepped -141.7 -> -81.7 while the
   *    page's view held -103.3, so travel came out 21 degrees off the way he
   *    faced). Far enough apart -- which is exactly where a fresh spawn
   *    leaves them -- and the two motions oppose: he walks backwards.
   *
   * `remotePlayer` is the same lerp every other body on the field is drawn
   * through (`netcode-client.js` `lerped`, the window 50 ms behind the newest
   * sample), so the own body is now drawn by the law its neighbours are.
   */
  room.placeServerSelf = () => {
    if (!noPredict || !room.roomJoined || !room.roomClient) return;
    if (!page.soldier || page.soldierDead) return;
    if (page.occupancy || page.optPilot.checked || !page.optOnFoot.checked) return;
    const slot = room.roomClient.slot;
    if (slot == null) return;
    const self = room.roomClient.remotePlayer(slot, performance.now());
    if (!self || !self.alive || self.seated || self.inVehicle) return;
    if (!Number.isFinite(self.x) || !Number.isFinite(self.z)) return;
    netPlaceSoldier(self.x, self.y, self.z);
    room.netServerPlacements = (room.netServerPlacements ?? 0) + 1;
  };

  /** Put `placeServerSelf` at the end of every world tick, ahead of whatever
   *  the page hands the world as its `onTick` -- which is the presentation
   *  capture, and must read the position the server gave rather than the one
   *  the sim walked to. The same chaining `hull-bodies.js` uses for the held
   *  craft; once per World, and a no-op without strict authority. */
  function hookServerBodyIntoTick(world) {
    if (!world || world.onTick?.placesServerBody) return;
    const next = world.onTick;
    const tick = () => { room.placeServerSelf?.(); next?.(); };
    tick.placesServerBody = true;
    world.onTick = tick;
  }
  const parkedHullCache = new Map();   // room vehicle id -> local scene node
  // The room table id of the vehicle the local player is sitting in, cached on
  // entry: `netVehicleIdFor` is a matrix read over the room table, and the
  // seat-dot feed asks for it every frame while seated.
  room.netOccupiedVehicleId = null;
  /** The local player took a seat on `root`: the room's id for that hull. */
  room.noteOccupiedVehicle = root => { room.netOccupiedVehicleId = netVehicleIdFor(root); };
  /** The id, resolved late when the replica table was not ready at the entry. */
  room.occupiedVehicleIdFor = root => (room.netOccupiedVehicleId ??= netVehicleIdFor(root));
  room.forgetOccupiedVehicle = () => { room.netOccupiedVehicleId = null; };
  const netScratchV = new THREE.Vector3();

  // --- the room's hulls, by name (server/room-pads.mjs) -----------------------
  //
  // A room vehicle names its hull two ways the page can answer exactly: its
  // node's index in `scene.glb` (`node`; `level-load.js` stamps `levelNode` on
  // the page's copy from GLTFLoader's own associations), or, for a pad's
  // other-side vehicle that no scene node stands for, its pad (`pad`, the
  // layer's `objectSpawns` row, `level-statics.js` record `index`) and
  // template. Built once the level's hulls are registered.
  let hullNames = null;
  function hullIndex() {
    const root = page.currentRoot;
    if (hullNames && hullNames.root === root) return hullNames;
    // On a real server, the copies the models tree added are named too: a
    // parked pool copy for a hull the level never places, and a pad's
    // other-side vehicle, the only copy of a template the bake stood the
    // other side's on (`relay-copies.js`).
    hullNames = { root, byLevel: relayUrl ? indexRelayCopies(root) : indexSceneCopies(root) };
    return hullNames;
  }

  /** The owner id the level's collision index gave a placed node (`-1`, null
   *  here, for none): the key of its hit points and its wreck, when it has
   *  an Armor; a stationary gun has none and is only stood or not. */
  function ownerOfNode(node) {
    const owner = page.collider?.statics?.ownerOf?.(node);
    return Number.isInteger(owner) && owner >= 0 ? owner : null;
  }

  /** The page's own copy of a room vehicle, `{ node, owner }`, or null. */
  function pageHullOf(v) {
    if (!v) return null;
    let node = null;
    // A relay's vehicles carry no scene node or pad (a real server names
    // neither): bind each to the page's own copy once, the level node of the
    // same template nearest where the server first had it, so its parked hull
    // is hidden behind the replica rather than drawn twice.
    if (v.node == null && v.pad == null && relayUrl) v.node = relayNodeFor(v);
    if (v.node != null) {
      node = hullIndex().byLevel.get(v.node) ?? null;
      // A ship's spawner's second or third craft (`slot`): this page's copy
      // of the baked one's, in the same place among them
      // (`spawned-craft.js` `heldSlotsOf`).
      if (node && v.slot > 0) node = heldSlotsOf(node)?.[v.slot] ?? null;
    } else if (v.pad != null) {
      const record = page.vehiclePads?.pads?.find(r => r.index === v.pad);
      node = record?.nodes?.get(String(v.template).toLowerCase()) ?? null;
    } else if (v.round != null) node = roundNodeFor(v);
    return node ? { node, owner: ownerOfNode(node) } : null;
  }

  /** A fired round's hull (`round`: the launcher it is thrown from,
   *  `server/room-missiles.mjs`, FA-29): the page's pooled copy of the
   *  template (`level-statics.js` `roundSpawnEntries` parks one a launcher),
   *  the k-th for the room's k-th round of that template. */
  function roundNodeFor(v) {
    const want = String(v.template).toLowerCase();
    let k = 0;
    for (const [id, other] of room.roomClient.vehicles) {
      if (other.round == null || String(other.template).toLowerCase() !== want) continue;
      if (id === v.id) break;
      k++;
    }
    const pooled = (page.vehiclePads?.roundRecords ?? [])
      .filter(r => !r.mould && r.template.toLowerCase() === want);
    return pooled[k]?.baked ?? null;
  }

  /** The room's round for the launcher at `launcherRoot`: `{ id, launcher,
   *  node }` (the round's room id, the launcher's, the page's copy), or null
   *  when the room has none (an older server, a tree with no model). */
  room.roundVehicleFor = launcherRoot => {
    const launcher = netVehicleIdFor(launcherRoot);
    if (launcher == null) return null;
    for (const [id, v] of room.roomClient.vehicles) {
      if (v.round !== launcher) continue;
      const node = roundNodeFor(v);
      return node ? { id, launcher, node } : null;
    }
    return null;
  };

  /** `fn` run with the page's seat rows held back: a seat the server gives
   *  on its own (a launch, the return to the launcher) is followed, not
   *  asked for again (`netSendAction`). */
  room.withServerSeat = fn => {
    const was = adoptingSeat;
    adoptingSeat = true;
    try { return fn(); } finally { adoptingSeat = was; }
  };

  /** The level node a relay vehicle stands for, or null (`pageHullOf`):
   *  same template, nearest the server's pose, and not already bound to
   *  another of the server's vehicles. */
  const RELAY_BIND = 25;
  const relayBound = new Map(); // levelNode -> room id
  function relayCandidates(want) {
    const index = hullIndex();
    index.byTemplate ??= relayCopiesByTemplate(index.byLevel, node => page.templateNameOf(node));
    return index.byTemplate.get(want) ?? [];
  }
  function relayNodeFor(v) {
    const pose = room.roomClient?.remoteVehicle?.(v.id);
    if (!pose || !v.template) return null;
    const want = String(v.template).toLowerCase();
    // Nearest of the same template; one within RELAY_BIND is its own pad's
    // copy, and past it (the hull was driven off before this page joined)
    // the nearest free copy stands in and is moved to the server's pose.
    let best = null;
    let bestD = Infinity;
    for (const [levelNode, node] of relayCandidates(want)) {
      if (relayBound.has(levelNode) && relayBound.get(levelNode) !== v.id) continue;
      node.updateWorldMatrix(true, false);
      const e = node.matrixWorld.elements;
      const d = (e[12] - pose.x) ** 2 + (e[13] - pose.y) ** 2 + (e[14] - pose.z) ** 2;
      // A far copy that another server hull of the template stands on is
      // that hull's own.
      if (d > RELAY_BIND ** 2 && padHeldByAnother(v, want, e)) continue;
      if (d < bestD) { bestD = d; best = levelNode; }
    }
    if (best != null) relayBound.set(best, v.id);
    return best;
  }

  /**
   * The hull the server seats the player in takes a level copy whatever the
   * others hold. `relayNodeFor` binds one to one, and a server can have more
   * of a template than the level places. On TheGreatEscape's Wake
   * (2026-10-25) the round restart at 345 s made 8 Willys where the stock
   * level places 7, some where no stock pad stands (a layout of its own, as
   * its market_garden's Stukas), and by 862.6 s 14 Willy objects had no
   * destroyObject. Every one of the level's seven copies was held, the south
   * base pad's own by a Willy that had left it, so the owner's seat in the
   * pad's fresh Willy found no copy: the server had him driving, the page
   * kept him on foot. Retail has no such limit: its client builds every
   * object the server creates from its template (`createObjectOnAllClients`
   * 0x08133a10, SPAWN-14). In server-authority
   * mode a copy is only drawn while this page drives it (the server's entities
   * are every other hull), so taking one from another hull costs that hull
   * nothing. Free copies first, nearest; then the nearest held one, its
   * holder unbound.
   */
  function claimRelayCopy(v) {
    if (!relayUrl || !serverAuthority || !v?.template || v.pad != null) return;
    if (v.node != null && hullIndex().byLevel.has(v.node)) return;
    v.node = null;
    const free = relayNodeFor(v);
    if (free != null) { v.node = free; return; }
    const pose = room.roomClient?.remoteVehicle?.(v.id);
    if (!pose) return;
    const want = String(v.template).toLowerCase();
    let best = null;
    let bestD = Infinity;
    for (const [levelNode, node] of relayCandidates(want)) {
      if (node === drivenLevelNode || node === page.occupancy?.root) continue;
      node.updateWorldMatrix(true, false);
      const e = node.matrixWorld.elements;
      const d = (e[12] - pose.x) ** 2 + (e[13] - pose.y) ** 2 + (e[14] - pose.z) ** 2;
      if (d < bestD) { bestD = d; best = levelNode; }
    }
    if (best == null) return;
    const holder = relayBound.get(best);
    if (holder != null && holder !== v.id) {
      const held = room.roomClient?.vehicles.get(holder);
      if (held) held.node = null;
      parkedHullCache.delete(holder);
      room.netCopiesClaimed = (room.netCopiesClaimed ?? 0) + 1;
    }
    relayBound.set(best, v.id);
    v.node = best;
  }

  /** Give a gone vehicle's level node back, so the server's replacement (a
   *  fresh netId on the same pad) can bind to it. The entry's own `node` goes
   *  too: `pageHullOf` binds once and would otherwise hand out the dead id's
   *  copy, and the parked-hull cache is keyed by room id, so its row for this
   *  id is stale the moment the id is retired. */
  function releaseRelayBinding(id) {
    for (const [levelNode, boundId] of relayBound) {
      if (boundId === id) relayBound.delete(levelNode);
    }
    const v = room.roomClient?.vehicles.get(id);
    if (v) v.node = null;
    parkedHullCache.delete(id);
  }

  function padHeldByAnother(v, want, e) {
    for (const [id, other] of room.roomClient.vehicles) {
      if (id === v.id || String(other.template).toLowerCase() !== want) continue;
      const p = room.roomClient.remoteVehicle(id);
      if (p && (e[12] - p.x) ** 2 + (e[14] - p.z) ** 2 < RELAY_BIND ** 2) return true;
    }
    return false;
  }

  /** The room table id for a LOCAL vehicle node: by name first (its
   *  `scene.glb` node, else its pad and template), then — for a server whose
   *  table carries neither — the template name (the scene node's
   *  `userData.control`), closest to the server pose among the same
   *  template's entries, the `spawnDelayForNode` matching law over the wire
   *  table instead of the local scene. */
  function netVehicleIdFor(node) {
    if (!room.roomJoined || !node) return null;
    // In server-authority mode the hulls on the field are the server's own
    // entities, not the level's nodes this function was written to read, so
    // they answer for themselves first.
    const own = room.serverEntities?.idForNode?.(node);
    if (own != null) return own;
    // One of a spawner's craft (a ship's Daihatsus, `heldSlotsOf`): the room
    // names each by the baked one's node and its place among them.
    const slots = !relayUrl ? heldSlotsOf(node) : null;
    if (slots && slots[0].levelNode != null) {
      const slot = slots.indexOf(node);
      for (const [id, v] of room.roomClient.vehicles) {
        if (v.node === slots[0].levelNode && (v.slot ?? 0) === slot) return id;
      }
      return null;
    }
    const record = node.levelNode == null ? page.vehiclePads?.padOf?.(node) : null;
    for (const [id, v] of room.roomClient.vehicles) {
      if (node.levelNode != null && v.node === node.levelNode) return id;
      if (record && v.pad === record.index
          && v.template.toLowerCase() === page.templateNameOf(node).toLowerCase()) return id;
    }
    // A pooled round is the room's by its place in the pool (`roundNodeFor`),
    // never by where it happens to be.
    if (node.userData?.roundSpawned && !relayUrl) {
      for (const [id, v] of room.roomClient.vehicles) {
        if (v.round != null && roundNodeFor(v) === node) return id;
      }
      return null;
    }
    const name = page.templateNameOf(node).toLowerCase();
    netScratchV.setFromMatrixPosition(node.matrixWorld);
    let best = null;
    let bestD = Infinity;
    for (const [id, v] of room.roomClient.vehicles) {
      if (v.template.toLowerCase() !== name) continue;
      const pose = room.roomClient.remoteVehicle(id);
      if (!pose) continue;
      const d = (netScratchV.x - pose.x) ** 2
        + (netScratchV.y - pose.y) ** 2 + (netScratchV.z - pose.z) ** 2;
      if (d < bestD) { bestD = d; best = id; }
    }
    return best;
  }

  const gunOrders = new WeakMap();
  /** A `gun` row: each of the held seat's guns put right against the
   *  server's magazine (`gun-sync.js` `reconcileGun`). The gun is named by
   *  its place among the hull's FireArms, the same walk on both sides. */
  function takeGunState(row) {
    const root = page.occupancy?.root;
    if (!root || !page.world || !Array.isArray(row.guns) || netVehicleIdFor(root) !== row.vehicle) return;
    let order = gunOrders.get(root);
    if (!order) gunOrders.set(root, order = fireArmsOrder(root));
    for (const [index, ammo, mags, reload, heat, overheat] of row.guns) {
      const node = order[index];
      if (!node) continue;
      const barrels = node.userData.fireArms.asynchronyFire ? 1 : Math.max(1, node.userData.fireArms.muzzles ?? 1);
      const changed = reconcileGun(page.world.fireStateFor(node), { ammo, mags, reload, heat, overheat }, { barrels });
      room.netGunRows = (room.netGunRows ?? 0) + 1;
      if (changed.length) room.netGunFixes = (room.netGunFixes ?? 0) + 1;
    }
  }

  /** Whether a seated-fire row (`f`, net-relay.js) is the local player's
   *  own vehicle — one he already fired from his own prediction, so the
   *  server's copy of it must not be drawn too. His own by the firer's slot
   *  (the `f` row credits the occupant) or by the hull he controls. */
  function isOwnVehicleShot(row) {
    const client = room.roomClient;
    if (!client) return false;
    if (row.slot != null && row.slot === client.slot) return true;
    // A room's row names its firer, so another seat of the local player's
    // own hull (a bot on the hull MG) is someone else's shot.
    if (!relayUrl) return false;
    return !!(page.occupancy && row.vehicle != null
      && netVehicleIdFor(page.occupancy.root) === row.vehicle);
  }

  /** The team of the room's other players seated in the LOCAL hull `root`,
   *  0 when none is (or out of a room): the hull's team as the room sees it,
   *  for the human's entry rule (local-player.js `mayEnterHull`). They share
   *  one side by that same rule, so the first one found answers. */
  room.remoteCrewTeam = root => {
    if (!room.roomJoined || !room.roomClient || !root) return 0;
    const id = netVehicleIdFor(root);
    if (id == null) return 0;
    for (const slot of room.roomClient.remoteSlots()) {
      const p = room.roomClient.remotePlayer(slot);
      if (p?.seated && p.inVehicle && p.vehicleId === id) return room.roomClient.teamOf(slot);
    }
    return 0;
  };

  /** The active seat's position in the occupancy's own survey order, the same
   *  index the server's seat rows and the snapshot records carry (root = 0). */
  function netSeatIndex() {
    const occ = page.occupancy;
    if (!occ) return null;
    const i = occ.order.indexOf(occ.activeSeatId);
    return i >= 0 ? i : 0;
  }

  function netSeatRow(action) {
    const occ = page.occupancy;
    if (!occ?.root) return null;
    const id = netVehicleIdFor(occ.root);
    if (id == null) return null;
    return { type: 'seat', vehicle: id, seat: netSeatIndex() ?? 0, action };
  }

  // --- the round's clock ------------------------------------------------------
  //
  // What turns with the world's time and carries something the simulation
  // reads (FH's flying spawn, `held-arm.js`) must stand at one angle on the
  // server and on every page, so a page in a room names its ticks as the
  // server does: `World.tickBase` is the server's lead over this world's own
  // count, read off each snapshot's tick. A snapshot is late by its trip and
  // lands between this page's ticks, so one reading is a tick or two out
  // either way: the lead is closed a little per snapshot (a held craft does
  // 0.6 m a tick, and must not be seen to step) and taken whole only when it
  // is far out, which is the join, a stalled tab or a dropped backlog.
  const TICK_FOLLOW_SHARE = 0.02;
  const TICK_FOLLOW_SNAP = 15;
  let tickFollowed = false;
  function followRoomTick(tick) {
    const world = page.world;
    if (!world || !Number.isFinite(tick)) return;
    const lead = tick - world.ticks;
    if (!tickFollowed || Math.abs(lead - world.tickBase) > TICK_FOLLOW_SNAP) world.tickBase = lead;
    else world.tickBase += (lead - world.tickBase) * TICK_FOLLOW_SHARE;
    tickFollowed = true;
  }

  function netSendAction(row) {
    // Taking a seat the server already gave this player (a reloaded page,
    // adoptServerSeat) is the page catching up, not a press: sent, its Use
    // would get him out again.
    // A seat row moves the body somewhere the soldier sim did not walk it
    // (a hull pose, an exit point), so every pose in the prediction ledger
    // describes a different situation from the one the next snapshot will.
    // That holds for a seat the server gave or took as well, which is not sent.
    if (row?.type === 'seat') {
      room.netReconciler?.reset();
      netTickPoses.length = 0;
    }
    if (row?.type === 'seat' && adoptingSeat) return;
    if (room.roomJoined && room.roomClient) room.roomClient.action(row);
  }

  /** The local scene's parked hull for a room vehicle id: the level node whose
   *  template matches and whose position is closest to the server pose. The
   *  replica draws a remote driver's vehicle, so the parked hull under it must
   *  not double-draw (and it is asleep either way — `damageVisuals`' own node,
   *  the frozen spawn tree, not the body world). */
  function parkedHullFor(vehicleId) {
    // A relay's binding lives on the vehicle entry (`pageHullOf`), which a
    // hull out of scope and back replaces: a cache here kept the old node, the
    // hide went to it, and the bound copy stood visible (live: Sherman 532).
    if (relayUrl) return pageHullOf(room.roomClient?.vehicles.get(vehicleId))?.node ?? null;
    if (parkedHullCache.has(vehicleId)) return parkedHullCache.get(vehicleId);
    const v = room.roomClient?.vehicles.get(vehicleId);
    let found = pageHullOf(v)?.node ?? null;
    // A relay's hull has one copy, the one `pageHullOf` binds: a second,
    // nearest-node search here could pick the airfield's OTHER Corsair while
    // the level was still loading, hide that one, and leave the bound copy
    // standing on its pad under the server's flying plane. A miss waits for
    // the binding instead.
    if (v && !found && !relayUrl) {
      const want = v.template.toLowerCase();
      const pose = room.roomClient.remoteVehicle(vehicleId);
      let bestD = Infinity;
      for (const visual of page.damageVisuals.values()) {
        const node = visual?.node;
        if (!node || page.templateNameOf(node).toLowerCase() !== want) continue;
        const d = pose
          ? (node.position.x - pose.x) ** 2
            + (node.position.y - pose.y) ** 2 + (node.position.z - pose.z) ** 2
          : 0;
        if (d < bestD) { bestD = d; found = node; }
      }
    }
    // A miss is not kept: before the level's hulls are indexed every lookup
    // misses, and a cached miss left a bot-driven Sherman's parked copy
    // standing on its pad for the whole session (live, 2026-10-16: 532
    // occupied 38 m away, its copy visible).
    if (found) parkedHullCache.set(vehicleId, found);
    return found;
  }
  /**
   * Every vehicle the level placed, taken off the field for good: hidden,
   * out of the pads' live set and out of the collider. Server-authority
   * mode stands its own from the server's object table
   * (`server-entities.js`), so a level copy left standing is a second,
   * un-enterable hull in the same bay and a collision the server does not
   * have.
   */
  function clearLevelVehicles() {
    for (const visual of page.damageVisuals?.values?.() ?? []) standDownLevelCopy(visual?.node);
  }

  /**
   * One level copy off the field in server-authority mode: not drawn, out of
   * the pads' live set, and nothing of it in the collider or the body world.
   * The server's entity is the hull. A copy the page has driven is the case
   * that needs all of it: the drive reparented it out of `spawnersRoot`
   * (`vehicle-base.js`), so the pads' visibility pass no longer hides it, and
   * leaving the seat stood it on its own springs (`releaseDrivenBody`), with
   * a moved-owner collision that the static index's disable flag does not
   * reach.
   */
  function standDownLevelCopy(node) {
    if (!node) return;
    page.vehiclePads?.setRemoteLive?.(node, false);
    // A pool copy (`standPoolCopy`) goes back to the pool, absent.
    if (node.userData?.roundSpawned) {
      const record = page.vehiclePads?.roundRecords?.find(r => r.baked === node);
      if (record) page.vehiclePads.setRoundLive?.(record, false);
    }
    node.visible = false;
    const owner = ownerOfNode(node);
    if (owner == null) return;
    page.collider?.clearMovedOwner?.(owner, { enable: false });
    page.collider?.statics?.disableOwner?.(owner);
    page.world?.removeBody?.(owner);
  }

  /** Room vehicles another player occupies: their copies are off the
   *  page's field (syncHulls, applyHull). */
  const remoteHeld = new Set();

  /** The room's hulls a remote player's newest row has them seated in: the
   *  ones `netcode-render.js` draws a replica of (`heldHullIds`). */
  function remoteCrewedHulls() {
    const client = room.roomClient;
    return heldHullIds(client.remoteSlots().map(slot => client.remotePlayer(slot)));
  }

  // --- a hull shared with another player (the page's own room) -----------------
  //
  // Retail seats any player in any free seat of a hull his side crews
  // (SEAT-11, SEAT-26). Here a hull another player sits in is a replica and
  // this page's copy of it is off the field, so: its doors are the replica's
  // (`heldHullRoots`, read by `vehicle-entry.js`); taking one stands the copy
  // where the server has the hull and seats him in the copy
  // (`claimHeldHull`), which then IS the hull on this page (the renderer
  // draws no replica of the page's own hull, and draws its other crew in the
  // copy's seats: `serverEntity` below); and while he rides without driving,
  // the copy is carried on the server's pose (`carryRiddenHull`).
  const sharesHulls = () => !relayUrl && room.roomJoined && !!room.roomClient && !!room.roomRenderer;

  /** A level copy's own seat table, taken once. */
  const copySurveys = new WeakMap();
  function surveyOfCopy(node) {
    let survey = copySurveys.get(node);
    if (!survey) copySurveys.set(node, survey = surveyVehicle(node));
    return survey;
  }

  /** The ships other players crew. Their copies stay on this page's field,
   *  where the server has them: the deck under anyone standing on it, the
   *  doors of her guns, and her crew drawn in her own seats. No replica is
   *  drawn of one. She goes where the room has her (`carryShips`). */
  const shipsHeld = new Set();
  function isShip(id) {
    if (shipsHeld.has(id)) return true;
    const hull = pageHullOf(room.roomClient.vehicles.get(id));
    return hull?.owner != null && !!page.ownerIsShip?.(hull.owner);
  }
  function dropLeftShips(crewed) {
    for (const id of [...shipsHeld]) if (!crewed?.has(id)) shipsHeld.delete(id);
  }

  /** A held ship's copy as the renderer seats her crew in it, or null. */
  function shipCopy(id) {
    if (!shipsHeld.has(id)) return null;
    const node = pageHullOf(room.roomClient.vehicles.get(id))?.node;
    return node ? { id, survey: surveyOfCopy(node), group: node } : null;
  }

  /** The replica roots of the hulls other players hold, `{ id, root }`. */
  room.heldHullRoots = () => {
    if (!sharesHulls()) return [];
    const roots = [];
    for (const id of remoteHeld) {
      const replica = room.roomRenderer.replica?.(id);
      const hull = replica ? pageHullOf(room.roomClient.vehicles.get(id)) : null;
      if (hull?.owner != null) roots.push({ id, root: replica.root });
    }
    return roots;
  };

  /** Whether one of the room's other players sits in seat `seatId` of the
   *  hull at `root` (a replica's root, or a level copy). */
  room.roomSeatHeld = (root, seatId) => {
    if (!sharesHulls() || !root) return false;
    const client = room.roomClient;
    const rows = client.remoteSlots().map(slot => client.remotePlayer(slot)).filter(p => p?.seated && p.inVehicle);
    if (!rows.length) return false;
    let id = room.roomRenderer.replicaIdOf?.(root) ?? null;
    let order = id != null ? room.roomRenderer.replica(id)?.survey.order : null;
    if (id == null) {
      id = page.occupancy?.root === root ? room.occupiedVehicleIdFor(root) : netVehicleIdFor(root);
      order = page.occupancy?.root === root ? page.occupancy.order : surveyOfCopy(root).order;
    }
    if (id == null) return false;
    const index = order.indexOf(seatId);
    return index >= 0 && rows.some(p => p.vehicleId === id && p.seatIndex === index);
  };

  /** E on a replica's door (`vehicle-entry.js` `enterVehicle`): the page's
   *  copy of that hull stood where the server has it, and the door's seat on
   *  it, `{ vehicle, seatId }`; null when the page has no copy to stand. */
  room.claimHeldHull = entry => {
    if (!sharesHulls()) return null;
    const id = entry.heldHull;
    const hull = pageHullOf(room.roomClient.vehicles.get(id));
    const pose = room.roomClient.remoteVehicle(id, performance.now());
    if (!hull || hull.owner == null || !pose) return null;
    remoteHeld.delete(id);
    page.vehiclePads.setRemoteLive?.(hull.node, true);
    page.applyVisibility();
    page.syncVehicleSpawnOwnership();
    if (!page.placeParkedHull?.(hull.owner, pose, pose.q)) {
      // No body to stand (a ship): the next frame holds it off again.
      hullDirty.add(id);
      return null;
    }
    hull.node.visible = true;
    parkedHullCache.delete(id);
    return { vehicle: hull.node, seatId: entry.seatId };
  };

  /** The hull the page's player rides without driving goes where the server
   *  has it, every frame; where the ride ends its parked body stands again. */
  let carriedId = null;
  let carriedWas = null;
  let carriedAt = 0;
  function carryRiddenHull() {
    if (relayUrl) return;
    const occ = page.occupancy;
    // He drove it and has moved off the wheel: the hull keeps the drive this
    // page built (`local-player.js` `switchSeat`), which is nobody's to run
    // now, so its state is the server's pose rather than a prediction.
    if (occ?.drive?.state?.position && occ.activeSeatId !== occ.rootId) {
      const pose = room.roomClient.remoteVehicle(room.occupiedVehicleIdFor(occ.root), performance.now());
      const st = occ.drive.state;
      if (pose) {
        // The velocity it is being moved at, so the drive's own wheels and
        // belts turn (`TrackedVehicle.applyRig` reads it); the position is
        // put back every frame, so it integrates nothing.
        const dt = (performance.now() - carriedAt) / 1000;
        if (st.velocity && dt > 0 && dt < 0.25) {
          st.velocity.set((pose.x - st.position.x) / dt, (pose.y - st.position.y) / dt, (pose.z - st.position.z) / dt);
          if (st.velocity.length() > 80) st.velocity.set(0, 0, 0);
        } else st.velocity?.set(0, 0, 0);
        st.position.set(pose.x, pose.y, pose.z);
        if (pose.q && st.orientation) st.orientation.set(pose.q[0], pose.q[1], pose.q[2], pose.q[3]);
        st.angularVelocity?.set?.(0, 0, 0);
        carriedAt = performance.now();
      }
    }
    const id = occ?.root && !occ.drive ? room.occupiedVehicleIdFor(occ.root) : null;
    const riding = id != null ? pageHullOf(room.roomClient.vehicles.get(id)) : null;
    if (riding?.owner != null && riding.node === occ.root) {
      const now = performance.now();
      const pose = room.roomClient.remoteVehicle(id, now);
      const node = riding.node;
      // Where it was drawn last frame, for its wheels and belts.
      const was = carriedId === id ? carriedWas : null;
      if (was) { was.pos.copy(node.position); was.quat.copy(node.quaternion); }
      if (pose && page.carryParkedHull?.(riding.owner, pose, pose.q)) {
        if (was) turnCarriedRunningGear(node, was, (now - carriedAt) / 1000);
        else carriedWas = { pos: node.position.clone(), quat: node.quaternion.clone() };
        carriedAt = now;
        carriedId = id;
        return;
      }
    }
    if (carriedId == null) return;
    const was = pageHullOf(room.roomClient.vehicles.get(carriedId));
    const pose = room.roomClient.remoteVehicle(carriedId);
    carriedId = null;
    // Not the hull he now drives: its drive took the body (`placeParkedHull`
    // refuses a driven one itself).
    if (was?.owner != null && pose) page.placeParkedHull?.(was.owner, pose, pose.q);
  }

  // --- the room's ships (the page's own room) ----------------------------------
  //
  // The room sails every ship (`server/room-ships.mjs`): her helmsman's page
  // predicts her and is corrected (`correctDrivenHull`), and on every other
  // page she goes where the room's snapshots have her, each frame, crewed or
  // running on empty: the node, the collider under anyone on her deck, her
  // deck points and the aircraft her spawners hold (`hull-bodies.js`
  // `carryShip`, `rebaseDeckSpawns`, `holdSpawnedCraft`).

  /** The room's ships as this page holds them, `{ id, owner, node }`, taken
   *  again when the room's table changes. */
  let shipCopies = null;
  let shipCopiesFor = -1;
  function roomShips() {
    const vehicles = room.roomClient.vehicles;
    if (shipCopies && shipCopiesFor === vehicles.size) return shipCopies;
    shipCopies = [];
    shipCopiesFor = vehicles.size;
    for (const [id, v] of vehicles) {
      const hull = pageHullOf(v);
      if (hull?.owner != null && page.ownerIsShip?.(hull.owner)) shipCopies.push({ id, owner: hull.owner, node: hull.node });
    }
    return shipCopies;
  }

  /** A ship lying closer than this to the room's pose is where she is, m. */
  const SHIP_AT = 0.002;
  /** ...and turned less than this from it (1 - |q . q'|). */
  const SHIP_TURNED = 1e-9;
  const _shipQuat = new THREE.Quaternion();
  const _shipPos = new THREE.Vector3();
  const _shipScale = new THREE.Vector3();

  function carryShips() {
    if (relayUrl || !page.carryShip || !room.roomClient.snapCount()) return;
    const now = performance.now();
    let moved = false;
    for (const ship of roomShips()) {
      const v = room.roomClient.vehicles.get(ship.id);
      if (!v || v.live === false) continue;
      // The one this page sails is its drive's.
      if (page.occupancy?.root === ship.node && page.occupancy.drive) continue;
      const pose = room.roomClient.remoteVehicle(ship.id, now);
      if (!pose?.q) continue;
      ship.node.updateWorldMatrix(true, false);
      ship.node.matrixWorld.decompose(_shipPos, _shipQuat, _shipScale);
      const dot = Math.abs(_shipQuat.x * pose.q[0] + _shipQuat.y * pose.q[1] + _shipQuat.z * pose.q[2] + _shipQuat.w * pose.q[3]);
      if (Math.abs(_shipPos.x - pose.x) + Math.abs(_shipPos.y - pose.y) + Math.abs(_shipPos.z - pose.z) < SHIP_AT
          && 1 - dot < SHIP_TURNED) continue;
      if (page.carryShip(ship.owner, pose, pose.q)) moved = true;
    }
    // Her doors are read off her nodes at each scan, as a ship this page
    // sails has them: the door list is left alone.
    if (moved) page.rebaseDeckSpawns?.();
  }

  function hideParkedHull(roomId, occupied) {
    // A gun manned on its server entity (`adoptServerSeat`) has no level copy
    // to show or hide, and showing one would stand a second gun metres away.
    // Clear the mark as he leaves it.
    if (entityOccupied.has(roomId)) { if (!occupied) entityOccupied.delete(roomId); return; }
    const node = parkedHullFor(roomId);
    // In server-authority mode the hull is the server's entity, drawn whenever
    // the page is not driving its own predicted copy (`server-entities.js`).
    // So the level copy is only ever shown WHILE he drives it; on exit it stays
    // hidden and the entity takes over. Showing it on exit stood a second hull
    // beside the reappearing entity -- the bail/nudge double (2026-10-18). A
    // room without a server entity keeps the old behaviour: the page draws the
    // parked copy itself, so it is shown on exit and stood at the server's pose.
    if (node) node.visible = occupied ? false : !serverAuthority;
    if (!occupied && !serverAuthority) placeAtServerPose(roomId);
  }

  /** The page's parked copy of room vehicle `id` put where the server's
   *  snapshot has it, when the two are more than `PARKED_DRIFT` apart. */
  const PARKED_DRIFT = 1.5;
  function placeAtServerPose(id) {
    const v = room.roomClient?.vehicles.get(id);
    const hull = pageHullOf(v);
    const pose = room.roomClient?.remoteVehicle(id);
    if (!hull || hull.owner == null || !pose || v.live === false) return false;
    if (page.occupancy?.root === hull.node) return false;
    hull.node.updateWorldMatrix(true, false);
    const e = hull.node.matrixWorld.elements;
    if (Math.hypot(e[12] - pose.x, e[13] - pose.y, e[14] - pose.z) <= PARKED_DRIFT) return false;
    return !!page.placeParkedHull?.(hull.owner, pose, pose.q);
  }

  /** Room vehicles whose page copy must be brought to the server's word,
   *  and whether the page has taken the server's pads over yet. */
  const hullDirty = new Set();
  /** Relay capture rows waiting for the page's flags (cp name -> row). */
  const pendingCaptures = new Map();
  /** The server's latest ticket row per side (team -> row), kept written. */
  const pendingTickets = new Map();
  let hullsSynced = false;
  let posesSynced = false;
  let relayPoseFrame = 0;

  /** A static's hit points by its `scene.glb` node (`object` rows and HELLO's
   *  `damage.objects`), waiting for the page's copy to exist. */
  const objectHp = new Map();
  const objectDirty = new Set();

  /** A static's row: the server's hit points for the node. */
  function noteObject(node, hp, destroyed) {
    objectHp.set(node, { hp, destroyed: !!destroyed });
    objectDirty.add(node);
  }

  /** The page's copy of a static brought to the server's hit points; its own
   *  damage pass draws the tiers and the death tier from there. */
  function applyObject(node) {
    const want = objectHp.get(node);
    const copy = hullIndex().byLevel.get(node);
    const owner = copy ? ownerOfNode(copy) : null;
    const local = owner != null ? page.vehicleDamage?.get(owner) : null;
    if (!want || !local) return;
    if (want.destroyed) {
      if (!local.destroyed) local.damage(local.hitPoints + 1);
      return;
    }
    const diff = local.hitPoints - want.hp;
    if (diff > 0.05) local.damage(diff);
    else if (diff < -0.05 && !local.destroyed) local.heal(-diff);
  }

  /**
   * One landing of the page's own round, to the room (`server/room-hits.mjs`
   * prices it): where it met what, the direct hit's damage as its round
   * computed it, and its blast's own fields. The object is named the way the
   * room names it, a room vehicle by its table id, a placed static by its
   * `scene.glb` node. A round that met nothing with hit points and carries no
   * blast is not sent: there is nothing to price.
   */
  room.reportImpact = record => {
    if (!room.roomJoined || !record) return;
    const splash = record.splashRadius > 0 && Number.isFinite(record.splashMaterial2)
      ? { radius: record.splashRadius, material2: record.splashMaterial2,
          yMod: record.splashYMod ?? null, force: record.splashForce ?? null }
      : null;
    let hit = null;
    let struck = null;
    if (record.owner != null && record.owner >= 0 && record.damage > 0) {
      struck = page.damageVisuals.get(record.owner)?.node ?? null;
      const id = struck ? netVehicleIdFor(struck) : null;
      if (id != null) hit = { vehicle: id };
      else if (struck?.levelNode != null) hit = { node: struck.levelNode };
    }
    if (!hit && !splash) return;
    // A fuse's end-of-life blast stands on the round (`point`); a hand-built
    // one (`__blast`) may name only its centre, and a hand-built direct hit
    // (`__roundHit`) nothing but the object, whose origin then stands for it.
    let point = record.point ?? record.splashPoint;
    if (!Array.isArray(point) && struck) {
      struck.updateWorldMatrix(true, false);
      const e = struck.matrixWorld.elements;
      point = [e[12], e[13], e[14]];
    }
    if (!Array.isArray(point) || point.length !== 3) return;
    netSendAction({
      type: 'impact', point: point.map(Number),
      splashPoint: Array.isArray(record.splashPoint) ? record.splashPoint.map(Number) : null,
      hit, damage: hit ? record.damage : 0, splash,
    });
  };

  /**
   * One round of the medic bag or the wrench in hand, to the room
   * (`server/room-packs.mjs`), which runs `useMedPack` / `useRepairPack` on
   * its own world (`healing-packs.js`) and hands the hit points back: the
   * soldiers' on the snapshot, the hulls' as `hull` rows. The page heals
   * nothing of its own in a room (`hand-fire.js`), so a heal is the server's
   * or nobody's, the way retail's client shows its server's.
   */
  room.reportPack = (weapon, disarm = null) => {
    if (!room.roomJoined || typeof weapon !== 'string' || !weapon) return;
    // A crouched wrench's lift (`hand-fire.js` `disarmWithWrench`): the page
    // took the round out and gave its pouch the charge back; the room tells
    // every other page, the layer's among them (`takeDisarm`).
    netSendAction(disarm ? { type: 'pack', weapon, disarm } : { type: 'pack', weapon });
  };

  /** Another soldier's wrench lifted a mine or a pack (`server/room-packs.mjs`,
   *  SUP-28): this page's copy of it leaves the world unexploded. The copy is
   *  the round of that template nearest the lifter's report, within
   *  `DISARM_MATCH_M` (the copies are laid by each page from the same rows,
   *  so they sit within a frame's drift of each other). */
  const DISARM_MATCH_M = 1.0;
  function takeDisarm(row) {
    const guns = page.guns;
    if (!guns?.disarmRounds || !Array.isArray(row.at) || typeof row.template !== 'string') return;
    const want = row.template.toLowerCase();
    let best = null;
    let bestD2 = DISARM_MATCH_M * DISARM_MATCH_M;
    for (const round of guns.disarmRounds()) {
      if (String(round.template).toLowerCase() !== want) continue;
      const dx = round.x - row.at[0], dy = round.y - row.at[1], dz = round.z - row.at[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 <= bestD2) { bestD2 = d2; best = round; }
    }
    if (best) guns.retireRound(best.shot);
  }

  /** A blast the room priced pushed this soldier (`room-hits.mjs`): the same
   *  push into the page's own body, its flight run by the page's own
   *  `Knockback` (the human's landing, KNOCK-8). The ledger's poses describe
   *  a soldier no blast had reached, so the prediction starts again from
   *  here, as after a seat change. */
  function takeBlast(row) {
    const body = page.soldier?.body;
    if (!body?.blast || page.soldierDead || !Array.isArray(row.push)) return;
    if (page.optPilot.checked || !page.optOnFoot.checked) return;
    const [ax, ay, az] = row.push.map(Number);
    if (![ax, ay, az].every(Number.isFinite)) return;
    body.knockback ??= new Knockback();
    body.blast(ax, ay, az, { ai: false });
    room.netReconciler?.reset();
    netTickPoses.length = 0;
  }

  /** Whether the page's seat is on server hull `id`: the server entity it
   *  mans, the level copy bound to it, or the id it noted on boarding. Read
   *  on the hull's `vehicleGone`, when the vehicle table no longer has the
   *  id, so `netVehicleIdFor` (which would find the nearest other hull of
   *  the template) cannot answer. */
  function occupiesServerHull(id) {
    const root = page.occupancy?.root;
    if (!root || id == null) return false;
    if (room.serverEntities?.idForNode?.(root) === id) return true;
    if (root.levelNode != null && relayBound.get(root.levelNode) === id) return true;
    return room.netOccupiedVehicleId === id;
  }

  /**
   * The server destroyed the hull the page has the player in. Retail has no
   * seat left to sit in: the object is gone, and a destroyed object takes
   * its children with it. The page gets out of it at once, quietly (the
   * server took the hull, so no Use goes back), and its copy leaves the
   * field. Whether he is alive is the server's to say: a round restart
   * killed him a row earlier, and the death loop has him; otherwise the next
   * snapshot puts him where the server has him. Left in, the page went on
   * driving its copy of a hull that no longer existed, and the same netId
   * made again a moment later (a round restart, ROUND-10) was a second
   * Sherman (Wake, 2026-10-24).
   */
  function leaveGoneHull(id) {
    const root = page.occupancy?.root ?? null;
    leaveSeatQuietly();
    if (serverAuthority && root && root !== room.serverEntities?.entityFor?.(id)?.group) standDownLevelCopy(root);
    if (drivenLevelNode === root) drivenLevelNode = null;
    room.netSeatGone = (room.netSeatGone ?? 0) + 1;
  }

  /** Out of the seat without a press: the server already moved him, so the
   *  exit sends no Use (`netSendAction` holds a seat row while
   *  `adoptingSeat`). */
  function leaveSeatQuietly() {
    if (!page.occupancy) return;
    adoptingSeat = true;
    try { page.exitSeat(); } finally { adoptingSeat = false; }
  }

  /** A pad or hull row (`server/room-pads.mjs`), on the table's own record. */
  function noteHull(row) {
    // A destroyed hull takes its binding with it. The server gives the
    // replacement a fresh netId, and `relayNodeFor` passes over every level
    // node already bound to another id: with the dead id still holding the
    // level's only M3A1, El Alamein's respawned APC could never bind and was
    // never drawn — the page kept the wreck 108 m away and the owner, standing
    // beside the new one, saw the page walk past it (live, 2026-10-17).
    if (row.type === 'vehicleGone') {
      // Read before the binding goes: it is how a level copy names its hull.
      if (relayUrl && seatPlanForRow(row, { occupies: occupiesServerHull }).leave) leaveGoneHull(row.vehicle);
      entityOccupied.delete(row.vehicle);
      releaseRelayBinding(row.vehicle);
    }
    const v = room.roomClient?.vehicles.get(row.vehicle);
    if (!v) return;
    if (row.type === 'padSpawn') {
      v.live = true; v.fresh = true; v.hp = null; v.destroyed = false;
      // The round this page fired and already rides (`rocket-ride.js`) is
      // stood: standing it again would put its rider out.
      if (row.round != null && page.occupancy && pageHullOf(v)?.node === page.occupancy.root) v.fresh = false;
    } else if (row.type === 'vehicleGone') {
      v.live = false;
    } else if (row.type === 'hull') {
      v.hp = row.hp; v.destroyed = !!row.destroyed;
      if (row.hitX != null) v.hitX = row.hitX;
    }
    // In server-authority mode the field is the server's own entities, and
    // their hit points are its word alone.
    if (room.serverEntities) {
      if (row.type === 'hull') room.serverEntities.hull(row.vehicle, row.hp, !!row.destroyed);
      else if (row.type === 'padSpawn') room.serverEntities.hull(row.vehicle, null, false);
    }
    hullDirty.add(row.vehicle);
  }

  /** The page's copy of one room vehicle brought to the server's word: on the
   *  field or off it (the pads' live set, `level-statics.js`
   *  `setRemoteLive`), stood up fresh on a `padSpawn` (`vehicle-wrecks.js`
   *  `remoteStand`), its wreck cleared on a `vehicleGone`, and its hit points
   *  the server's, which the page's own damage pass then draws (its tiers,
   *  its wreck, the crew it kills). */
  function applyHull(id) {
    const v = room.roomClient.vehicles.get(id);
    const hull = pageHullOf(v);
    if (!hull) return;
    // In server-authority mode the hull is the server's entity
    // (`server-entities.js`), which takes this row's hit points itself
    // (`noteHull`). The level copy bound to it is the page's drive while the
    // player drives it and nothing at any other time. Standing it up here
    // (`remoteStand` -> `respawnVehicle` -> `respawnVehicleBody`) put the
    // copy back on its pad on its own springs, and a copy the page had driven
    // is outside the pads' visibility pass: it stood, bouncing, beside the
    // server's hull (Wake, 2026-10-24).
    if (serverAuthority) {
      if (hull.node !== page.occupancy?.root) standDownLevelCopy(hull.node);
      else takeServerHp(hull.owner, v);
      return;
    }
    // Another player's hull is drawn by its replica, not by this copy.
    if (remoteHeld.has(id)) {
      page.vehiclePads.setRemoteLive?.(hull.node, false);
      return;
    }
    page.vehiclePads.setRemoteLive?.(hull.node, !!v.live);
    if (v.live) placeAtServerPose(id);
    if (!v.live) {
      if (hull.owner != null) page.remoteGone?.(hull.owner);
      return;
    }
    if (v.fresh) {
      v.fresh = false;
      if (hull.owner != null) page.remoteStand?.(hull.owner);
    }
    const local = hull.owner != null ? page.vehicleDamage?.get(hull.owner) : null;
    if (!local || v.hp == null) return;
    if (v.destroyed) {
      if (!local.destroyed) local.damage(local.hitPoints + 1);
      return;
    }
    const diff = local.hitPoints - v.hp;
    // The side the server's hit landed on, before the damage it came with.
    if (v.hitX != null) local.noteHitPlace?.(v.hitX);
    if (diff > 0.05) local.damage(diff);
    else if (diff < -0.05 && !local.destroyed) local.heal(-diff);
  }

  /**
   * The level copy the player drives, at the server's hit points. It is the
   * Armor his HUD bar, the critical-damage burn and smoke, and the input gate
   * of a hull on fire all read (`vehicle-hits.js` `occupiedVehicleDamage`), and
   * in server-authority mode nothing else wrote it: the server bills every
   * hit, crash and burn (`world.remoteDamage`), and the server entity that took
   * those rows is not the copy he drives. A Sherman shot to burning under him
   * showed a full bar and drove on unhurt. The copy is never destroyed here:
   * the server's own rows end that seat (`killed`, `vehicleGone`,
   * `server-seat.js`), so the page does not kill him in it first.
   */
  function takeServerHp(owner, v) {
    const local = owner != null ? page.vehicleDamage?.get(owner) : null;
    const diff = hullHpChange(local, v ? { hp: v.hp ?? NaN, destroyed: !!v.destroyed } : null);
    if (v?.hitX != null) local?.noteHitPlace?.(v.hitX);
    if (diff > 0) local.damage(diff);
    else if (diff < 0) local.heal(-diff);
  }

  /** Once a frame: once the level's pads and hulls exist, the server runs
   *  them (`remotePads`) and every room vehicle the rows have touched is
   *  brought to its word; the first time, all of them (HELLO's states). */
  // A BF42++ server's own statics and its StaticObjects.con switch
  // (`server-statics.js`): part of the world the player collides with.
  const serverStatics = relayUrl ? createServerStatics({
    get bindDynamicShading() { return page.bindDynamicShading; },
    get bust() { return page.bust; },
    get collider() { return page.collider; },
    get currentRoot() { return page.currentRoot; },
    get extras() { return page.extras; },
    get loader() { return page.loader; },
    get logToConsole() { return page.logToConsole; },
    get MODELS_BASE() { return page.MODELS_BASE; },
  }) : null;
  room.serverStatics = serverStatics;

  room.syncHulls = () => {
    if (serverStatics && room.roomClient?.serverStatics) serverStatics.sync(room.roomClient.serverStatics());
    // A seat waiting on the server's hull to come up (`adoptServerSeat`'s
    // `'wait'`) is taken the frame it does, not on the next snapshot: a
    // field where nothing moves sends none.
    if (serverAuthority && room.netAdoptNote?.waiting && !page.occupancy && room.roomJoined) {
      const self = room.roomClient.selfPlayer?.();
      if (self?.alive && self.inVehicle && self.vehicleId === room.netAdoptNote.vehicle) adoptServerSeat(self);
    }
    // The level's load replaces its extras object, and with it the counts a
    // row wrote into the one before: the latest of each side is kept and
    // written again whenever the counters do not show it.
    if (pendingTickets.size && page.extras) {
      for (const row of pendingTickets.values()) {
        const key = `team${row.team}`;
        if (page.extras.tickets?.[key] !== row.count) page.extras.tickets = { ...page.extras.tickets, [key]: row.count };
      }
    }
    if (pendingCaptures.size && page.flags?.length && room.roomClient?.onevent) {
      const rows = [...pendingCaptures.values()];
      pendingCaptures.clear();
      for (const row of rows) room.roomClient.onevent(row);
    }
    if (!room.roomJoined || !page.vehiclePads?.pads || !page.damageVisuals?.size) return;
    carryRiddenHull();
    carryShips();
    // Against a real server the server's occupancy says which copies stand
    // down, every frame, whatever the renderer is doing (it does not run on
    // the deploy screen or between lives): a hull another player is in is
    // off the field on this page, the replica drawn in its place, and back on
    // it where the server has it when he leaves (`applyHull`). Hiding the node
    // instead was undone by the pads' own visibility pass every frame, and a
    // bot's Sherman stood on its pad while the server had it at the beach.
    // The page's own room server is no different (2026-11-13, Wake: a jeep a
    // player drove off stood on its pad as well on every other page). There
    // the copy stands down exactly while the renderer draws a replica of the
    // hull, which is while a remote's row names it (`remoteCrewedHulls`).
    {
      const mine = page.occupancy ? netVehicleIdFor(page.occupancy.root) : null;
      const crewed = relayUrl ? null : remoteCrewedHulls();
      for (const id of room.roomClient.vehicles.keys()) {
        let remote = id !== mine
          && (crewed ? crewed.has(id) : !!room.roomClient.remoteVehicle(id)?.occupied);
        // A ship is never stood down: players stand on her deck, and a
        // replica has none. Her copy stays where it is (`shipsHeld`).
        if (remote && crewed && isShip(id)) { shipsHeld.add(id); remote = false; }
        if (remote !== remoteHeld.has(id)) {
          if (remote) remoteHeld.add(id); else remoteHeld.delete(id);
          hullDirty.add(id);
        }
      }
      for (const id of remoteHeld) if (!room.roomClient.vehicles.has(id)) remoteHeld.delete(id);
      if (shipsHeld.size) dropLeftShips(crewed);
    }
    // Once the first snapshot is in: a hull another player moved before this
    // page joined stands where he left it.
    if (!posesSynced && room.roomClient.snapCount() > 0) {
      posesSynced = true;
      for (const id of room.roomClient.vehicles.keys()) placeAtServerPose(id);
    }
    // A relay's hulls come into scope over time, not in a join table, and a
    // hull someone drove and left stands where they left it: keep the page's
    // empty copies where the server has them (a copy left at its pad was the
    // one the player walked to and pressed E on, while the server's hull was
    // across the base, so the server seated nobody).
    if (relayUrl && ++relayPoseFrame % 30 === 0) {
      for (const id of room.roomClient.vehicles.keys()) {
        const pose = room.roomClient.remoteVehicle(id);
        if (pose && !pose.occupied) placeAtServerPose(id);
      }
    }
    if (!hullsSynced) {
      hullsSynced = true;
      page.vehiclePads.remotePads = true;
      // Server-authority mode draws every vehicle as the server's own entity,
      // so no level-placed vehicle is ever shown (applyVisibility). This is the
      // reliable hide that `clearLevelVehicles` could not guarantee by timing.
      if (serverAuthority) page.vehiclePads.serverOwnsVehicles = true;
      // And the objects' damage: the server bills it, the page draws it.
      if (page.world) page.world.remoteDamage = true;
      // HELLO's word: each hull's state and the hit points of what is not at
      // its full count.
      const damage = room.roomClient.hello?.damage;
      // The host, when the memory cap gave the room fewer bots than the settings.
      const helloBots = room.roomClient.hello?.bots;
      if (room.roomClient.hello?.admin && helloBots) page.comms?.onBotTier?.(helloBots.botTier, helloBots.botTierTop);
      for (const [id, hp, hitX] of damage?.hulls ?? []) {
        const v = room.roomClient.vehicles.get(id);
        if (v) { v.hp = hp; v.destroyed = hp <= 0; if (hitX != null) v.hitX = hitX; }
      }
      for (const [node, hp] of damage?.objects ?? []) noteObject(node, hp, hp <= 0);
      for (const id of room.roomClient.vehicles.keys()) hullDirty.add(id);
    }
    for (const node of objectDirty) applyObject(node);
    objectDirty.clear();
    if (!hullDirty.size) return;
    for (const id of hullDirty) applyHull(id);
    hullDirty.clear();
    parkedHullCache.clear();
    page.applyVisibility();
    page.syncVehicleSpawnOwnership();
    page.dropEntryPoints?.();
  };

  function netTeardownRoom({ dropped = false } = {}) {
    room.roomTornDown = true;
    if (!dropped) abandonJoinWaiters();
    if (!room.roomJoined && !room.roomClient) return;
    // Leaving a joined server empties the field and the scoreboard; who asked
    // is in the stack (the vanished players of 2026-10-24 left no trace).
    if (room.roomJoined) {
      console.warn('[net] left the server feed', new Error().stack);
      page.logToConsole('[net] left the server feed');
    }
    room.roomJoined = false;
    // Solo again: the views and the dot are the viewer's own (SESS-1).
    room.serverRules = null;
    try { page.serverSettings?.release?.(); } catch { /* a nicety */ }
    if (room.roomPingTimer !== null) { clearInterval(room.roomPingTimer); room.roomPingTimer = null; }
    room.roomRenderer?.reset();
    room.serverRounds?.dispose();
    room.serverRounds = null;
    room.serverEntities?.dispose();
    room.serverEntities = null;
    room.roomClient?.close();
    room.roomClient = null;
    resetPrediction();
    room.netReconciler = null;
    room.netLastCorrection = null;
    room.netJumps.length = 0;
    room.netAckTrace.length = 0;
    room.netLastAckYaw = null;
    parkedHullCache.clear();
    // Solo again: the page's own pads and damage run its level from here on.
    if (page.vehiclePads) page.vehiclePads.remotePads = false;
    if (page.world) page.world.remoteDamage = false;
    if (page.world) page.world.tickBase = 0;
    tickFollowed = false;
    hullsSynced = false;
    posesSynced = false;
    hullDirty.clear();
    objectHp.clear();
    objectDirty.clear();
  }

  // --- the room's trouble modal -------------------------------------------------
  //
  // A room that will not open must say so: the join fails with no feedback
  // today, and a player staring at an empty map navigates away. The modal is
  // the game's own panel (this page's tokens, the deploy family) with the
  // reason, RETRY (one reload — the URL holds the room), and PLAY SOLO.
  const ROOM_CLOSE_MESSAGES = {
    room_full: 'the room is full',
    server_full: 'the server has no room for another game: join one that is running, or try again later',
    bad_room: 'no room with that code',
    bad_name: 'that name is no good',
    no_peer: 'the server lost your connection',
    handler_error: 'the server had a problem',
    silent_timeout: 'the server dropped you (silence)',
  };
  const roomIssue = document.getElementById('roomIssue');
  const roomIssueCode = document.getElementById('roomIssueCode');
  const roomIssueMessage = document.getElementById('roomIssueMessage');

  function roomIssueShow(code, message, opts = {}) {
    // The panel's heading names what was lost: a relay page is on a
    // server, not in one of the page's own rooms. A server that ended the
    // session names it the retail way (`opts.title`, KICKED FROM SERVER).
    const title = document.getElementById('roomIssueTitle');
    if (title) title.textContent = opts.title || (relayUrl ? 'SERVER' : 'ROOM');
    roomIssueCode.textContent = code ? `· ${code}` : '';
    roomIssueMessage.textContent = message;
    // After a kick or a ban there is nothing to retry: retail's box goes back
    // to its main menu, and so does this one (`opts.menu`).
    const retry = document.getElementById('roomIssueRetry');
    const menu = document.getElementById('roomIssueMenu');
    if (retry) retry.hidden = !!opts.menu;
    if (menu) menu.hidden = !opts.menu;
    roomIssue.classList.toggle('ri-final', !!opts.menu);
    // Over the loading screen too: a server that refuses or drops the join
    // while the screen waits on its world must be read, not hidden under it.
    roomIssue.classList.toggle('ri-over-load', !!page.overlay?.loadingCaptures?.());
    roomIssue.hidden = false;
    // Mid-round the pointer is locked to the view; the box needs it back.
    try { document.exitPointerLock?.(); } catch { /* not locked */ }
    (opts.menu ? menu : retry)?.focus?.();
  }

  function roomIssueHide() { roomIssue.hidden = true; }

  function roomPlaySolo() {
    roomIssue.hidden = true;
    netTeardownRoom();
    abandonJoinWaiters();
    page.logToConsole('playing solo');
  }
  document.getElementById('roomIssueRetry').addEventListener('click',
    () => location.reload());
  document.getElementById('roomIssueSolo').addEventListener('click', roomPlaySolo);
  document.getElementById('roomIssueMenu')?.addEventListener('click',
    () => location.assign(page.MENU_URL));

  /** The rows the message log prints: another player's radio, the server's
   *  kills and captures (comms.js builds the engine's own lines from them). */
  function roomRowToComms(row) {
    const comms = page.comms;
    const client = room.roomClient;
    if (!comms || !client || !row) return;
    const who = slot => ({
      id: slot,
      // The key the map and the name tags know a room player by.
      key: `slot:${slot}`,
      name: slot === client.slot ? room.roomName : (client.nameOf(slot) ?? `Player ${slot}`),
      team: slot === client.slot ? client.hello?.team : client.teamOf(slot),
      local: slot === client.slot,
    });
    if (row.type === 'radio' && Number.isInteger(row.msg) && row.slot != null) {
      const at = Array.isArray(row.at) ? { x: row.at[0], y: row.at[1], z: row.at[2] } : null;
      comms.receive(row.msg, { ...who(row.slot), position: at });
    } else if (row.type === 'chat' && typeof row.text === 'string') {
      // Another player's line (the server never sends a player his own), or
      // the server's, which names nobody: the retail chat-box format.
      if (row.slot == null) { comms.chatLine?.(row.text, 0); return; }
      // A player's line: the ignore list, the beep and the line (comms.js
      // `playerChat`, `BfMenu::outputChatMessage`).
      comms.playerChat(who(row.slot), row.text, { teamOnly: !!row.team });
    } else if ((row.type === 'team' || row.type === 'join') && row.slot != null
               && (row.team === 1 || row.team === 2)) {
      // The initial roster describes players already on the field.
      if (relayUrl && !client.worldReady?.()) return;
      // A player took a side (client event 0x36): `name joined the axis
      // team`, to everyone, the player's own page included. A room's join
      // row carries the side the room gave the newcomer.
      comms.onTeam?.({ ...who(row.slot), team: row.team }, row.team);
    } else if (row.type === 'name' && row.slot === client.slot && typeof row.text === 'string') {
      // The server took the local player's new name (`room.rename`).
      room.roomName = row.text;
    } else if (row.type === 'killed' && row.slot != null && !row.cleared) {
      // A round's end kills everyone (`clearWorld`) with no line of its own.
      // The server names the weapon (the ScoreEvent's weapon id the relay
      // resolved to a template, `net-relay.js` `weaponName`); hand it to the
      // kill line so it reads "killer [weapon] victim" and not a bare "killed"
      // (the owner's kill log, 2026-10-18). `stamped` means the word is stated
      // -- trust it, `null` included -- the way a live damage path states its
      // own (`chat-log.js` `killStamp`).
      //
      // A retail server's row says which ScoreEvent it was (`kind`,
      // net-relay.js), and the retail client prints each one by its kind
      // alone (BF1942.exe 0x004933d0, case 0x2a): 3 the kill line, 6 the
      // team-kill line, 4 `is no more`, 5 nothing. The server sends 5 only
      // from killPlayer(victim, true), which follows a 3 (lnxded 0x0814c128,
      // 0x0814c27d); every other death is a 4 (killPlayer(..., false)). So a
      // 5 the page saw no kill for is silent, and a 3 or 6 settles the team
      // kill instead of the sides as the page has them.
      if (row.kind === 5 && row.other == null) return;
      // A man the room's hull ran over (`server/authority.mjs`, `roadkill`)
      // is `[killed]`, never the driver's hull.
      const how = row.roadkill ? { roadkill: true }
        : row.weaponName != null || row.weapon != null || typeof row.teamKill === 'boolean'
          ? { weapon: row.weaponName ?? null, stamped: row.weaponName != null || row.weapon != null,
              ...(typeof row.teamKill === 'boolean' ? { teamKill: row.teamKill } : {}) }
          : null;
      comms.onKill(who(row.slot), row.other != null ? who(row.other) : null, how);
    } else if (row.type === 'captured' && !row.quiet && Number.isInteger(row.flag) && page.flags[row.flag]) {
      // The first report of a point is how the round stood at the join: no line.
      comms.onCapture(page.flags[row.flag], row.team);
    } else if (row.type === 'ctf') {
      // A CTF flag event of the server's law (`server/authority.mjs`): the
      // page's copy plays it, with the actor's name (`ctf-page.js` `onRow`).
      // A flag that went home on its own timer names nobody.
      page.ctfRow?.({ ...row, name: row.player != null ? who(row.player).name : '' });
    }
  }

  // The room's host half on this page (`room-host-client.js`): the votes'
  // lines and keys, the welcome lines, the settings, and what a join carries.
  const hostStore = roomStore();
  room.host = createRoomHostClient({
    client: () => (room.roomJoined && !relayUrl ? room.roomClient : null),
    print: text => page.comms?.chatLine?.(text, 0),
    strings: () => page.comms?.lexicon?.()?.strings ?? null,
    plate: () => !!page.votePlateReady?.(),
    keys: () => ({ yes: page.triggerKeyName?.('c_PIVoteYes') ?? '7',
                   no: page.triggerKeyName?.('c_PIVoteNo') ?? '8' }),
  });
  /** The admin's word, to the room (`console-commands.js`, `admin.*`). */
  room.sendAdmin = (cmd, args = []) => {
    if (!room.roomJoined || relayUrl) return false;
    room.roomClient?.admin?.(cmd, args);
    return true;
  };

  /** The local player's radio, to the room. */
  room.sendRadio = (msg, team) => {
    if (room.roomJoined) room.roomClient?.radio(msg, team);
  };

  /** The room page's own waiting lines (`StringManager`, CHAT-2): four at
   *  most, the head leaving in 15-byte pieces 0.5 s apart. A retail relay
   *  paces its own (`net-relay.js`), so its lines go straight out. */
  const sayQueue = new SayQueue();
  const sayNow = () => performance.now() / 1000;

  /** The local player's typed chat line, all or team, to the server. The
   *  server never echoes a line to its sender, so the page writes its own,
   *  at once and whether or not the line is then refused for flooding
   *  (`BfMenu::sayAll`: `GameClient::say`, then `outputChatMessage`). */
  room.sendChat = (text, team = false) => {
    const client = room.roomClient;
    if (!room.roomJoined || typeof client?.chat !== 'function' || !String(text ?? '').trim()) return false;
    if (relayUrl) {
      // Match the 63 single-byte characters other players will receive.
      text = Array.from(String(text)).slice(0, 63).join('').replace(/[^ -~\u00a0-\u00ff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/gu, '?');
      client.chat(text, team);
    }
    else if (sayQueue.add({ text, team: !!team }, sayNow())) pumpSay();
    const side = client.hello?.team ?? 0;
    const me = { id: client.slot, key: `slot:${client.slot}`, name: room.roomName, team: side, local: true };
    if (page.comms?.playerChat) page.comms.playerChat(me, text, { teamOnly: !!team });
    else page.comms?.chatLine?.(playerChatLine(room.roomName, text,
      { teamOnly: !!team, team: side, strings: page.comms?.lexicon?.()?.strings }), side);
    return true;
  };

  /** `game.changePlayerName <name>` (the alias `name`): the local player's
   *  name. Off a server it is the page's own; a room's server takes it and
   *  tells every roster (`onName`); a retail relay's name is its profile's.
   *  Returns whether the name was taken or sent. */
  room.rename = name => {
    const next = String(name ?? '').trim();
    if (!next || next.length > 24 || /[\x00-\x1f\x7f]/.test(next)) return false;
    if (!room.roomJoined) { room.roomName = next; return true; }
    if (relayUrl) return false;
    room.roomClient?.action({ type: 'name', name: next });
    return true;
  };

  /** The waiting line's next piece, on a timer of its own that runs only
   *  while a line waits: the spawn screen talks too, and the page's frame
   *  does not reach the message log's tick there. */
  let sayTimer = null;
  function pumpSay() {
    const line = sayQueue.update(sayNow());
    if (line && room.roomJoined) room.roomClient?.chat?.(line.text, line.team);
    if (!sayQueue.lines.length) {
      if (sayTimer !== null) { clearInterval(sayTimer); sayTimer = null; }
    } else if (sayTimer === null) {
      sayTimer = setInterval(pumpSay, 50);
    }
  }

  /** When the server was last heard (any frame on the socket), page ms. */
  room.serverHeardAt = null;
  let saidDisconnected = false;
  /**
   * The warning plate (`menu/InGame`'s `DisconnectMessage`, the yellow line
   * at (310, 141)): `{ show, text }` for this frame, null off a room.
   * `GameClient::update` (BF1942.exe 0x00495f02) shows the connection
   * warning once the local player's `ActionBuffer` holds more than 45 input
   * ticks the server has not answered, and the disconnect past 450
   * (`chat-log.js` `warningPlate`). The page counts the same ticks off the
   * socket's silence: thirty a second since the server was last heard, which
   * is what fills that buffer. Past 450 the message log gets
   * `DISCONNECTED_FROM_SERVER` once; the socket's own close ends the game
   * (the room's 25 s heartbeat, NET-22), where retail hangs up there.
   */
  room.warningPlate = (strings = null) => {
    if (!room.roomJoined || room.serverHeardAt == null) { saidDisconnected = false; return null; }
    const ticks = (performance.now() - room.serverHeardAt) / 1000 * 30;
    const plate = warningPlate(ticks, sayQueue.showChoke(sayNow()), strings);
    if (!plate.disconnected) saidDisconnected = false;
    else if (!saidDisconnected) {
      saidDisconnected = true;
      page.comms?.info?.(plateString('DISCONNECTED_FROM_SERVER', strings), 0);
    }
    return plate;
  };

  /** map.html's level list, once its top-level await has settled. */
  async function manifestWhenReady() {
    for (;;) {
      try { if (page.manifest) return page.manifest; } catch { /* still in its TDZ */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  /** The hull the local player drives, corrected the retail client's way: at
   *  the acked tick, whole, the newer ticks on top (netcode-reconcile.js
   *  `createHullReconciler`). Against the present pose instead, the round
   *  trip read as error: 2 m at 12 m/s, the hull dragged back as it drove. */
  const hullLedger = createHullReconciler();
  const hullGuard = createPredictionGuard();
  /** Word serial -> the driven drive's `tickId` that word's tick ran as, for
   *  `TrackedVehicle.rewind`. */
  const hullTickOfSeq = new Map();
  function recordHullTick(seq, P, at, vAt) {
    hullLedger.record(seq, P[at], P[at + 1], P[at + 2], P[at + 3], P[at + 4], P[at + 5], P[at + 6],
      P[vAt], P[vAt + 1], P[vAt + 2]);
  }
  /** The rig the seated player aims with, or null. local-look.js
   *  `capturePresentationTick` reads the same one into the tick ledger. */
  function seatRig() {
    const occ = page.occupancy;
    return occ?.turret ?? occ?.rigFor?.(occ?.activeSeatId ?? occ?.seatId) ?? null;
  }

  /**
   * The ack's `haim` lined up with the rig's axes: one angle (degrees) or
   * null per axis. `haim` is one `[yaw, pitch]` pair per rotational bundle in
   * the template's declared order, null where the bundle has no such
   * component (a Sherman's tower is `[yaw, null]` and its gun base
   * `[null, pitch]`; a manned MG's one bundle carries both), and the rig's
   * axes are built in the same order. So each axis takes the next unused
   * component of its own kind. (Pairing axis i with bundle i / 2 gave the
   * Sherman's gun the tower's empty pitch: the gun was never corrected.)
   */
  function ownAimTargets(rig, bundles) {
    return ownAimState(rig, bundles).map(t => t?.angle ?? null);
  }

  /**
   * The same, with each axis's speed register beside its angle, in deg/s:
   * `[{ angle, speed }]`, `speed` null where the ack carried none. The
   * register rides the wire as a share of its range, `|maxSpeed| x 16`
   * (RotationalBundleNetworkable::getNetUpdate 0x082345c0), so it is scaled
   * by the axis's own `maxSpeed`.
   */
  function ownAimState(rig, bundles, speeds = null) {
    const comps = [];
    bundles.forEach((pair, b) => {
      if (!Array.isArray(pair)) return;
      const sp = Array.isArray(speeds?.[b]) ? speeds[b] : [];
      if (pair[0] != null) comps.push({ kind: 'yaw', v: pair[0], s: sp[0] ?? null });
      if (pair[1] != null) comps.push({ kind: 'pitch', v: pair[1], s: sp[1] ?? null });
    });
    return rig.axes.map(axis => {
      const kind = axis.axisName === 'yaw' ? 'yaw' : 'pitch';
      const c = comps.find(x => !x.used && x.kind === kind);
      if (!c) return null;
      c.used = true;
      const range = Math.abs(axis.spec?.maxSpeed ?? 0) * 16;
      return { angle: c.v, speed: Number.isFinite(c.s) && range > 0 ? c.s * range : null };
    });
  }

  /** The seated rig's angles per tick, against which an ack's `haim` is
   *  measured (`createAimReconciler`). Rebuilt for every rig. */
  const aimLedger = createAimReconciler();
  let aimLedgerRig = null;
  function recordSeatAimTick(seq, P, at) {
    const rig = seatRig();
    if (rig !== aimLedgerRig) { aimLedger.reset(); aimLedgerRig = rig; }
    if (!rig?.axes?.length) return;
    const angles = [], speeds = [], inputs = [];
    for (let k = 0; k < SEAT_AIM_SLOTS; k++) {
      angles.push(P[at + k]);
      speeds.push(P[at + 7 + k]);
      inputs.push(P[at + 11 + k]);
    }
    if (angles.some(Number.isFinite)) aimLedger.record(seq, angles, { speeds, inputs, scale: P[at + 15] });
  }

  /**
   * How far the page's own turret has drifted from the server's, per joint,
   * in degrees. Measurement only -- nothing is corrected here.
   *
   * A seated player's aim is the one thing the page never reconciles: the
   * snapshot's `self.yaw` is the HULL's for a seated man, and the relay
   * computes an aim state only for a `BFSoldierNetworkable`, so in a vehicle
   * there has never been anything to correct against. Measured live on
   * 2026-10-17 the page's camera swept 6.67 degrees while the server's
   * reported yaw did not move at all, and the owner's Tiger ended up aiming
   * somewhere other than where he was looking.
   *
   * The server does say where the gun points: the hull's joint rows
   * (`net-relay.js` `jn` names them -- `ShermanTower`, `PriestGunBase` --
   * and `j` carries each one's quaternion relative to the hull, already in
   * the page's frame). This lines those up with the page's own rig nodes by
   * name and reports the angle between them about each node's own rig axis.
   */
  function seatAimDrift() {
    const occ = page.occupancy;
    if (!occ?.root || !room.roomJoined) return { why: 'not seated' };
    const id = netVehicleIdFor(occ.root);
    if (id == null) return { why: 'hull not identified' };
    // Two sources, and which one answers depends on whose hull it is. For
    // another player's the server ghosts joint rows (`jn` names the parts,
    // `j` carries their rotations). For THIS player's it ghosts nothing at
    // all -- a client is not sent updates about the object it controls --
    // and the only word is the ack's own `haim`, the bundles of the control
    // state the server just ran.
    // The ack always describes the object this client controls, and there
    // is only ever one: no id check. It is NOT the hull's id when a gunner
    // controls a seat -- the seat is its own networkable, and comparing the
    // two rejected every gunner's turret (live, 2026-10-18, a Wespe's seat
    // 1, whose gun is the one that aims at all).
    const own = room.roomClient.selfHullAim?.();
    const ownBundles = own?.bundles?.length ? own.bundles : null;
    const pose = room.roomClient.remoteVehicle?.(id);
    if (!ownBundles && !pose?.joints?.length) {
      return { why: 'no turret word from the server', vehicle: id };
    }
    const rig = occ.turret ?? occ.rigFor?.(occ.activeSeatId ?? occ.seatId) ?? null;
    if (!rig?.axes?.length) return { why: 'seat has no aim rig', vehicle: id, joints: pose?.joints?.length ?? 0 };
    const rows = [];
    // The ack's bundles are degrees in the template's order, which is the
    // order the rig's axes are built in, so they line up pairwise.
    if (ownBundles) {
      const wants = ownAimTargets(rig, ownBundles);
      rig.axes.forEach((axis, i) => {
        const want = wants[i];
        if (want == null) return;
        let d = want - axis.angle;
        while (d > 180) d -= 360;
        while (d < -180) d += 360;
        rows.push({ axis: axis.axisName, node: axis.node?.name ?? null,
                    page: +axis.angle.toFixed(2), server: +want.toFixed(2),
                    deg: +Math.abs(d).toFixed(2) });
      });
      return { vehicle: id, source: 'ack', ack: own.ack, bundles: ownBundles, rows };
    }
    // Another player's hull: the ghosted joint rows, matched by part name.
    const byName = new Map();
    for (const j of pose?.joints ?? []) if (j?.name) byName.set(String(j.name).toLowerCase(), j);
    for (const axis of rig?.axes ?? []) {
      const node = axis.node;
      if (!node) continue;
      const want = byName.get(String(page.templateNameOf?.(node) ?? node.name ?? '').toLowerCase());
      if (!want?.q) continue;
      // The page's node against the server's, both relative to the hull:
      // the shortest angle between the two orientations.
      const a = new THREE.Quaternion(want.q[0], want.q[1], want.q[2], want.q[3]);
      const b = node.quaternion;
      const dot = Math.min(1, Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w));
      rows.push({ axis: axis.axisName, node: node.name,
                  pageAngle: +axis.angle.toFixed(2),
                  deg: +(2 * Math.acos(dot) * 180 / Math.PI).toFixed(2) });
    }
    return { vehicle: id, joints: pose.joints.length, rows };
  }
  room.seatAimDrift = seatAimDrift;

  /**
   * The page's own turret, brought to where the server has it, the retail
   * client's way: the server's angle at the acked tick (the ack's `haim`)
   * against this page's own at that tick, closed whole, the newer ticks'
   * turns riding on top (netcode-reconcile.js `createAimReconciler`). The
   * on-foot view and the driven hull are corrected the same way.
   *
   * It used to pull the PRESENT angle 30% of the way to the acked one every
   * snapshot: a turret traversing under a steady hand was dragged back a
   * round trip's worth of turn at every snapshot and ran on between them,
   * so it stepped backwards and its rate pulsed (wire.md section 35).
   *
   * No-op when the server has said nothing about this hull, so a seat whose
   * bundles never arrive behaves exactly as it did before.
   */
  function correctSeatAim() {
    const own = room.roomClient?.selfHullAim?.();
    const rig = seatRig();
    if (!own?.bundles?.length || !rig?.axes?.length || rig !== aimLedgerRig) return;
    const state = ownAimState(rig, own.bundles, own.speeds).slice(0, SEAT_AIM_SLOTS);
    const wants = state.map(t => t?.angle ?? null);
    // The whole servo state at the acked tick, as the retail client takes it
    // (readControlObjectState sets the control object's state, its bundles'
    // angle and speed registers among it, then re-runs the unacknowledged
    // actions): the page's newer ticks are re-run from the server's angle
    // AND speed with the inputs they held, by the axis's own law. Closing the
    // angle alone left the speed register the page's own, and a gun with a
    // slow servo (the Defgun ramps at 50 deg/s^2) coasted on it between acks.
    const speeds = (seatAimSync === 'state') ? state.map(t => t?.speed ?? null) : null;
    const deltas = aimLedger.accept(own.ack, wants, speeds ? {
      speeds,
      replay: (i, angle, speed, input, scale) => rig.axes[i]?.stepFrom(angle, speed, input, 1 / 30, scale) ?? [angle, speed],
    } : undefined);
    if (!deltas) return;
    let moved = false;
    deltas.forEach((d, i) => {
      const axis = rig.axes[i];
      if (!axis) return;
      const dv = deltas.speeds?.[i] ?? 0;
      if (dv && Math.abs(dv) >= 1e-4) { axis.speed += dv; moved = true; }
      if (!d || Math.abs(d) < 1e-4) return;
      axis.angle += d;
      moved = true;
    });
    if (moved) {
      rig.apply?.();
      room.netSeatAimFixes = (room.netSeatAimFixes ?? 0) + 1;
    }
    room.netSeatAimCorrection = { ack: own.ack, deltas };
  }
  room.correctSeatAim = correctSeatAim;

  /**
   * The guns of the seat the player holds, at the server's ammunition. The
   * retail client's FireArms take the server's magazine count and loaded
   * rounds from every control state (SEAT-36, `server-seat.js`
   * `takeServerMagazines`); the page kept its own, so a gun boarded after
   * someone else had fired it showed, and fired, a full magazine the
   * server's gun did not hold, and the hull's own depot's refills never
   * reached it. The page's own rounds are its prediction: an ack is taken
   * only once it covers every word the page fired a round of this gun on,
   * so a burst in flight is not counted back up. (Taken from the newest
   * ack, as the client's readControlObjectState takes the state whole.)
   */
  const seatAmmoMemo = new WeakMap();
  function correctSeatAmmo() {
    const own = room.roomClient?.selfMags?.();
    const occ = page.occupancy;
    if (!occ || !page.fireStateFor) return;
    const nodes = occ.activeFireArmsNodes?.() ?? [];
    if (!nodes.length) return;
    const sent = room.roomClient.sentSeq?.() ?? 0;
    const states = nodes.map(node => page.fireStateFor(node));
    // The page's own rounds since the last look: the word they rode is at
    // most the newest sent.
    for (const state of states) {
      const memo = seatAmmoMemo.get(state);
      if (!memo) seatAmmoMemo.set(state, { ammo: state.ammo, firedSeq: 0 });
      else {
        if (state.ammo < memo.ammo) memo.firedSeq = sent;
        memo.ammo = state.ammo;
      }
    }
    if (!own?.guns?.length || !Number.isInteger(own.ack)) return;
    // The control object the ack describes must be this seat.
    const rootId = netVehicleIdFor(occ.root);
    const seatIndex = occ.order?.indexOf?.(occ.activeSeatId) ?? -1;
    if (rootId == null || seatIndex < 0 || own.id !== rootId + seatIndex) return;
    const entries = matchServerGuns(nodes.map(n => n.name), own.guns);
    let changed = false;
    states.forEach((state, i) => {
      const entry = entries[i];
      const memo = seatAmmoMemo.get(state);
      if (!entry || own.ack < memo.firedSeq) return;
      if (takeServerMagazines(state, entry[1], entry[2])) changed = true;
      memo.ammo = state.ammo;
    });
    if (changed) room.netSeatAmmoFixes = (room.netSeatAmmoFixes ?? 0) + 1;
  }
  room.correctSeatAmmo = correctSeatAmmo;

  const _hullWas = { p: new THREE.Vector3(), q: [0, 0, 0, 1] };
  const _hullMove = new THREE.Vector3();
  const _hullTurn = [0, 0, 0, 1];
  /** The speed the room's last drawn poses of ship `id` give, onto a drive
   *  just put at her pose (the wire's hull row carries no velocity). */
  const SHIP_WAY_MS = 200;
  function keepShipsWay(id, st) {
    const now = performance.now();
    const was = room.roomClient.remoteVehicle(id, now - SHIP_WAY_MS);
    const is = room.roomClient.remoteVehicle(id, now);
    if (!was || !is || !st.velocity) return;
    const k = 1000 / SHIP_WAY_MS;
    const vx = (is.x - was.x) * k, vy = (is.y - was.y) * k, vz = (is.z - was.z) * k;
    // A pose that jumped (a hull stood up fresh) is no speed.
    if (Math.hypot(vx, vy, vz) < 40) st.velocity.set(vx, vy, vz);
  }

  function correctDrivenHull() {
    const occ = page.occupancy;
    const st = occ?.drive?.state;
    if (!st?.position) return;
    // In the page's own room only the man at the wheel predicts the hull; off
    // it the hull is the server's (`carryRiddenHull`), and the wheel taken
    // again starts fresh.
    if (!relayUrl && occ.activeSeatId !== occ.rootId) { room.netHullRoot = null; return; }
    const id = netVehicleIdFor(occ.root);
    const ack = room.roomClient.selfPlayer?.()?.ack ?? 0;
    const acked = room.roomClient.selfHull?.();
    const exact = acked && acked.id === id && acked.ack === ack ? acked : null;
    const pose = (relayUrl && exact) || (id != null ? room.roomClient.remoteVehicle(id) : null);
    if (!pose) return;
    // Just seated: the page's parked copy can stand a metre or two from the
    // server's hull and holds no prediction yet, so it starts from the
    // server's pose exactly, and the ledger from here.
    const fresh = room.netHullRoot !== occ.root;
    room.netHullRoot = occ.root;
    // A drive that has gone non-finite is put back where the server has it.
    const lost = !Number.isFinite(st.position.x + st.position.y + st.position.z);
    if (lost) room.netHullBad = (room.netHullBad ?? 0) + 1;
    function startHull() {
      hullGuard.reset();
      if (relayUrl) {
        if (occ.drive.shipDrive) occ.drive.recordPrediction = true;
        room.netReconciler?.reset();
        page.snapPresentation?.();
        netTickPoses.length = 0;
      }
      hullLedger.reset();
      hullTickOfSeq.clear();
      st.position.set(pose.x, pose.y, pose.z);
      if (pose.q && st.orientation) st.orientation.set(pose.q[0], pose.q[1], pose.q[2], pose.q[3]);
      if (relayUrl && exact?.v) st.velocity?.set(...exact.v);
      else st.velocity?.set(0, 0, 0);
      // A ship taken as she runs on keeps her way: the room keeps her one
      // drive (`server/room-ships.mjs` `takeHelm`), and a page that started
      // her from rest was half a metre behind at every ack while its own
      // screw spun up.
      if (!relayUrl && occ.drive.shipDrive) keepShipsWay(id, st);
      // The drive's wheels stand on the ground at the pose it was put in
      // (`TrackedVehicle.reanchor`), not on the parked copy's.
      occ.drive.reanchor?.({ rest: true });
      if (relayUrl && exact?.body) occ.drive.adopt?.(exact.body);
      room.netHullSnaps = (room.netHullSnaps ?? 0) + 1;
      room.netHullCorrection = { id, error: 0, acked: null };
    }
    if (fresh || lost) return startHull();
    // The tick the server's state describes: the newest it acknowledged. The
    // ack row carries the hull's own state at that tick, the
    // whole of what the retail client's readControlObjectState sets:
    // position, rotation and velocity. The newest transform row stands in
    // for an older relay's ack, without a velocity.
    // No state AT the acked tick, no correction. The newest transform describes
    // the server's present, and measured against the ledger's entry for `ack`
    // it reads this page's own motion since then as error: 0.3-0.8 m steps at
    // 12 m/s. A missed
    // correction costs one ack of convergence.
    if (!exact) { room.netHullSkipped = (room.netHullSkipped ?? 0) + 1; return; }
    const was = _hullWas;
    was.p.copy(st.position);
    if (st.orientation) { was.q[0] = st.orientation.x; was.q[1] = st.orientation.y; was.q[2] = st.orientation.z; was.q[3] = st.orientation.w; }
    // A drive that keeps its ticks takes the server's state at the acked one
    // and runs the ticks since again (`TrackedVehicle.rewind`, the retail
    // client's way): a correction then costs the springs nothing, where the
    // delta below, a round trip late, rang them (features/tank-ground-law).
    let plan = null;
    const tickId = hullTickOfSeq.get(ack);
    if (tickId != null && occ.drive.rewind) {
      const r = occ.drive.rewind(tickId, exact);
      if (r) { plan = { ...r, acked: ack, rewound: true }; hullLedger.reset(); }
    }
    if (!plan) {
      plan = hullLedger.accept(exact, ack, st);
      // The springs follow the corrected pose: each wheel's push re-stood on
      // the ground there, its damper's last D moved with it, so a correction
      // is not a bounce the next tick answers (`TrackedVehicle.reanchor`).
      if (plan) occ.drive.reanchor?.();
    }
    if (relayUrl) {
      const error = plan ? Math.hypot(plan.error, plan.errorY ?? 0)
        : Math.hypot(st.position.x - exact.x, st.position.y - exact.y, st.position.z - exact.z);
      const recovery = hullGuard.observe(exact.tick ?? ack, performance.now(), error, !plan, true);
      if (recovery) {
        startHull();
        room.netHullCorrection = { id, error, acked: ack, recovery };
        return;
      }
    }
    if (plan) {
      room.netHullCorrection = { id, ...plan };
      // The drawn hull, its cockpit and every camera on it ease onto the
      // corrected state instead of jumping with it (correction-blend.js).
      _hullMove.subVectors(st.position, was.p);
      const dq = st.orientation
        ? deltaRotation(was.q, [st.orientation.x, st.orientation.y, st.orientation.z, st.orientation.w], _hullTurn)
        : null;
      if (!noBlend) page.blendHullCorrection?.(occ.drive, _hullMove, dq, !!relayUrl);
    }
  }

  /** Remote soldiers holding a trigger (the relay's 'shot' rows with
   *  `hold`): their rounds at the weapon's own rate on the engine's whole
   *  1/30 s ticks (`net-remote-rounds.js` `cycle`, GUN-13: a Greasegun every
   *  4th tick), until the fire state ends. The vanilla automatic's 3 ticks
   *  until his weapon has loaded. The schedule keeps its phase, so the 25 ms
   *  poll does not stretch every interval. */
  const REMOTE_ROUND_MS = 100;
  const remoteTriggers = new Map(); // slot -> { weapon, next }
  const remoteRoundMs = (slot, weapon) => {
    const cycle = remoteRounds?.cycle?.(`slot${slot}`, weapon);
    return cycle > 0 ? cycle * 1000 : REMOTE_ROUND_MS;
  };
  setInterval(() => {
    if (handRounds?.pending() && room.roomJoined) drawHandRounds();
    if (!remoteTriggers.size || !room.roomJoined) return;
    const now = performance.now();
    for (const [slot, trig] of remoteTriggers) {
      if (now < trig.next) continue;
      trig.next = Math.max(trig.next + remoteRoundMs(slot, trig.weapon), now);
      // Where he is drawn, on the remotes' clock: his aim with his body
      // (net-relay.js `aimAt`), as retail's predict sets both.
      const at = room.roomClient.remotePlayer(slot, now);
      if (!at?.alive || at.inVehicle) { remoteTriggers.delete(slot); continue; }
      page.playWorldShot?.(trig.weapon, at.x, at.y + 1.4, at.z, `remote:${slot}`);
      remoteRound(slot, trig.weapon, at);
    }
  }, 25);

  /** A relay's remote soldiers' rounds, one for each the server fired, on
   *  its line (the `handRound` rows, `net-hand-rounds.js`), each drawn when
   *  the page's clock for the remotes reaches it: the report, the flash and
   *  the round together. The fire state's own 'shot' row only moves his body
   *  on a relay page (the 'shot' case below). */
  let handRounds = null;
  function takeHandRound(row) {
    const client = room.roomClient;
    if (!client || row.slot == null || row.slot === client.slot) return;
    room.netHandRows = (room.netHandRows ?? 0) + 1;
    handRounds ??= createHandRounds({
      drawnTime: now => room.roomClient?.drawnTime?.(now) ?? null,
      playerAt: (slot, now) => room.roomClient?.remotePlayer(slot, now) ?? null,
      playerAtTime: (slot, t) => room.roomClient?.remotePlayerAtTime?.(slot, t) ?? null,
    });
    handRounds.push(row, performance.now());
    drawHandRounds();
  }
  function drawHandRounds() {
    for (const shot of handRounds.due(performance.now())) {
      const at = shot.shooter;
      if (!at?.alive || at.inVehicle || !Number.isFinite(at.x)) { room.netHandSkipped = (room.netHandSkipped ?? 0) + 1; continue; }
      const weapon = heldWeapon(at.kit, at.item);
      if (!weapon) { room.netHandSkipped = (room.netHandSkipped ?? 0) + 1; continue; }
      room.netHandDrawn = (room.netHandDrawn ?? 0) + 1;
      if (Number.isFinite(shot.late)) room.netHandLate = shot.late;
      page.playWorldShot?.(weapon, at.x, at.y + 1.4, at.z, `remote:${shot.slot}`);
      remoteRound(shot.slot, weapon, at, shot);
    }
  }

  /** The flash and the round of a remote soldier's shot (net-remote-rounds.js):
   *  down his drawn camera, or on the server's line when `line` is a relay
   *  round row's (`{ origin, dir }`, the page's frame). */
  let remoteRounds = null;
  function remoteRound(slot, weapon, at, line = null) {
    if (!relayUrl || !at?.alive) return;
    remoteRounds ??= createRemoteRounds({
      scene: page.scene, loader: page.loader, modelsBase: page.MODELS_BASE, bust: page.bust,
      guns: () => page.guns, shadeModel: root => page.bindDynamicShading(root),
    });
    // Down his camera, not his body: the view yaw (the body plus the twist)
    // and the view pitch, 2.5 times the aim register (ledger VIEW-14).
    const rad = Math.PI / 180;
    remoteRounds.fire(`slot${slot}`, weapon, at, (at.viewYaw ?? at.yaw ?? 0) * rad,
      (at.aim ?? 0) * VIEW_PITCH_PER_AIM * rad,
      room.roomRenderer?.weaponAt?.(slot) ?? null,
      tmpl => room.serverRounds?.isPooled?.(tmpl) ?? false,
      line?.origin || line?.dir ? line : null).catch(() => {});
  }

  // The server can spell a kit differently from the files. Both the
  // renderer and the object table consult these names on every frame.
  let indexedKits = null;
  const kitNames = new Map();
  function kitRow(kit) {
    const kits = page.loadouts?.kits;
    if (!kits || !kit) return null;
    if (indexedKits !== kits) {
      indexedKits = kits;
      kitNames.clear();
      for (const key of Object.keys(kits)) {
        const name = key.toLowerCase();
        if (!kitNames.has(name)) kitNames.set(name, key);
      }
    }
    const key = kitNames.get(String(kit).toLowerCase());
    return key ? kits[key] : null;
  }

  /**
   * A remote soldier's stab: the report of the FireArms his weapon carries on
   * the right button (`weapons.json` keys it by that FireArms, as the
   * player's own `hand-fire.js stepAltFire` plays it), at him, and the thrust
   * on his drawn body (`netcode-render.js stab`). A room row names both; a
   * relay's names his kit and the item his state says he holds
   * (`loadouts.json` `weapons[].slot`), and the FireArms is read off that
   * weapon's glb.
   */
  /** The weapon a remote has in his hands: the item his state names
   *  (`loadouts.json` `weapons[].slot`), else his kit's primary. */
  function heldWeapon(kit, item) {
    const row = kitRow(kit);
    return (Number.isInteger(item) ? row?.weapons?.find(w => w.slot === item)?.weapon : null)
      ?? row?.primary ?? null;
  }

  function remoteStab(row) {
    const at = room.roomClient.remotePlayer(row.slot);
    if (!at?.alive || at.inVehicle || !Number.isFinite(at.x)) return;
    room.netStabRows = (room.netStabRows ?? 0) + 1;
    const kit = kitRow(row.kit ?? at.kit);
    const weapon = row.weapon ?? kit?.weapons?.find(w => w.slot === row.item)?.weapon ?? kit?.primary ?? null;
    if (room.roomRenderer?.stab?.(row.slot, weapon)) room.netStabsDrawn = (room.netStabsDrawn ?? 0) + 1;
    const play = alt => {
      if (alt) page.playWorldShot?.(alt, at.x, at.y + 1.4, at.z, `remote:${row.slot}`);
    };
    if (row.alt) { play(row.alt); return; }
    if (!weapon) return;
    remoteRounds ??= createRemoteRounds({
      scene: page.scene, loader: page.loader, modelsBase: page.MODELS_BASE, bust: page.bust,
      guns: () => page.guns, shadeModel: root => page.bindDynamicShading(root),
    });
    remoteRounds.altName(weapon).then(play, () => {});
  }

  /** The stab the room was last told of: the hand weapon and its press count. */
  let stabTold = null;

  /** The local soldier's stab, to the room as it begins (`hand-alt-fire.js`
   *  counts the presses that began one), named by the weapon and the FireArms
   *  that went off, so the others can play its report at him
   *  (`server/room-control.mjs` `onStab`). */
  function tellStab() {
    const hw = page.handWeapon;
    const alt = hw?.alt;
    if (!alt) { stabTold = null; return; }
    const presses = alt.presses ?? 0;
    if (stabTold?.hw !== hw) { stabTold = { hw, presses }; return; }
    if (presses === stabTold.presses) return;
    stabTold.presses = presses;
    if (!page.soldierDead && hw.name) netSendAction({ type: 'stab', weapon: hw.name, alt: alt.name ?? null });
  }

  /** The server has this player in a hull the page does not: a page loaded
   *  (or reloaded) while he sat in it. The page takes the same seat on its
   *  own copy, quietly; without this its first E pressed Use on the server
   *  and got him out. */
  let adoptingSeat = false;
  let adoptTried = 0;
  // Vids the page mans ON the server's own entity (a stationary gun), not a
  // bound level copy. The server spawns guns where the level has no copy -- a
  // flak at a captured flag stood 600 m from its nearest level node and both
  // drew (2026-10-18) -- so a gun is manned on the server entity itself, which
  // is already at the right place with the glb's seat and turret and needs no
  // drivetrain. These skip the level-copy machinery (`hideParkedHull`).
  const entityOccupied = new Set();
  // The level node the page is driving as its predicted copy (a drivable hull,
  // reparented out of `spawnersRoot` and so shown by `vehicle-base` rather than
  // `applyVisibility`). On exit it must be hidden by hand or it stands beside
  // the server entity that returns -- the bail/nudge double (2026-10-18).
  let drivenLevelNode = null;
  /** `seatHost` for server hull `id` and a seat index: drivable as its
   *  entity says, or its level copy while the entity is not up. */
  // How long a gunner's seat waits on the server's hull before taking the
  // copy (`seatHost` `entityGiven`): a hull the server never scopes back in,
  // or one whose glb never comes, would otherwise leave him seated nowhere
  // with the wait asked every frame.
  const SEAT_ENTITY_WAIT_MS = 3000;
  const drivableMemo = new WeakMap();
  function seatHostOf(id, seatIndex) {
    const ent = room.serverEntities?.entityFor?.(id) ?? null;
    const ready = !!(ent?.loaded && ent.group);
    const node = ready ? ent.group : pageHullOf(room.roomClient?.vehicles.get(id))?.node ?? null;
    // `classifyRoot` surveys the whole hull; the wait asks every frame.
    let drivable = node ? drivableMemo.get(node) : false;
    if (drivable === undefined) { drivable = DRIVE_KINDS.includes(classifyRoot(node)); drivableMemo.set(node, drivable); }
    const note = room.netAdoptNote;
    const waited = note?.waiting && note.vehicle === id && performance.now() - note.since > SEAT_ENTITY_WAIT_MS;
    return seatHost({ drivable, seatIndex, entityReady: ready, entityGiven: !!ent?.failed || !!waited });
  }
  function adoptServerSeat(self) {
    if (!page.soldier || page.soldierDead || performance.now() - adoptTried < 2000) return;
    // A stationary gun has no drivetrain (`classifyRoot` not in DRIVE_KINDS):
    // man the server entity. A drivable hull still takes its predicted level
    // copy -- the drivetrain path is unchanged until the seam ports it.
    // Any seat but a drivable hull's driver's is manned on the server's hull
    // too (`server-seat.js` `seatHost`): the hull is then a ghost, moved by
    // whoever drives it, and the gunner rides it there.
    const ent = serverAuthority ? room.serverEntities?.entityFor?.(self.vehicleId) : null;
    const host = serverAuthority ? seatHostOf(self.vehicleId, self.seatIndex) : 'copy';
    // The server's hull is not up yet (the page let its copy go a frame ago):
    // the next snapshot asks again.
    if (host === 'wait') {
      const was = room.netAdoptNote;
      const since = was?.waiting && was.vehicle === self.vehicleId ? was.since : performance.now();
      room.netAdoptNote = { vehicle: self.vehicleId, waiting: true, since };
      return;
    }
    const gunEntity = host === 'entity';
    const seatHull = room.roomClient.vehicles.get(self.vehicleId);
    if (!gunEntity) claimRelayCopy(seatHull);
    const node = gunEntity ? ent.group : pageHullOf(seatHull)?.node;
    room.netAdoptNote = { vehicle: self.vehicleId, bound: !!node, entity: gunEntity };
    // Only a hull the page cannot find waits to be asked again: a seat the
    // server gives is taken on the snapshot that says so.
    if (!node) { adoptTried = performance.now(); return; }
    // A pool copy is parked out of the world: stood up at the server's pose
    // first, as a round stands one (`round-spawners.js` `stand`).
    if (!gunEntity && node.userData?.roundSpawned) standPoolCopy(node, self.vehicleId);
    adoptingSeat = true;
    try {
      if (gunEntity) {
        // Straight into the seat: through the root seat first would build the
        // hull a drivetrain, and the page would predict a hull it does not drive.
        const seatId = self.seatIndex > 0 ? (ent.survey?.order?.[self.seatIndex] ?? null) : null;
        page.enterVehicle({ vehicle: node, seatId, granted: true });
      } else {
        page.enterVehicle({ vehicle: node, seatId: null, granted: true });
        if (self.seatIndex > 0 && page.occupancy) page.switchSeat?.(self.seatIndex);
      }
    } finally { adoptingSeat = false; }
    // Refused all the same (a seat this page holds for someone else): wait
    // before asking again rather than on every snapshot.
    if (!page.occupancy) { adoptTried = performance.now(); room.netAdoptNote.refused = true; return; }
    if (gunEntity) entityOccupied.add(self.vehicleId);
    else if (node !== page.scene) drivenLevelNode = node;
    // The copy takes the hull's hit points as the server has them now: a
    // hull someone else shot up is boarded damaged (`takeServerHp`).
    hullDirty.add(self.vehicleId);
    room.netSeatAdopted = (room.netSeatAdopted ?? 0) + 1;
  }

  const _poolMatrix = new THREE.Matrix4();
  const _poolPos = new THREE.Vector3();
  const _poolQuat = new THREE.Quaternion();
  const _poolScale = new THREE.Vector3(1, 1, 1);
  function standPoolCopy(node, id) {
    const pads = page.vehiclePads;
    const record = pads?.roundRecords?.find(r => r.baked === node);
    if (record) pads.setRoundLive(record, true);
    page.padWorld?.spawn?.(node);
    // A fresh object in the node: its guns stand at rest, not where the
    // last hull here was left (vehicle-instance.js `rigAngles`).
    page.vehicles?.forgetRigAngles?.(node);
    const pose = room.roomClient?.remoteVehicle?.(id);
    if (!pose || !Number.isFinite(pose.x + pose.y + pose.z)) return;
    _poolPos.set(pose.x, pose.y, pose.z);
    if (Array.isArray(pose.q)) _poolQuat.set(pose.q[0], pose.q[1], pose.q[2], pose.q[3]).normalize();
    else _poolQuat.identity();
    page.standSpawnedObject?.(node, _poolMatrix.compose(_poolPos, _poolQuat, _poolScale));
    pads?.retagCull?.(node);
    node.visible = true;
  }

  /** Seated in the hull the server has him in, but not in its seat: take the
   *  server's seat (a switch it made, or one it refused). Once per 2 s for a
   *  seat index the page cannot take, rather than every snapshot. */
  let seatFollowTried = 0;
  function followServerSeat() {
    const self = room.roomClient.selfPlayer?.();
    const occ = page.occupancy;
    if (!occ || !self?.inVehicle || !Number.isInteger(self.seatIndex)) return;
    if (netVehicleIdFor(occ.root) !== self.vehicleId) return;
    const mine = occ.order.indexOf(occ.activeSeatId);
    if (mine === self.seatIndex || performance.now() - seatFollowTried < 2000) return;
    seatFollowTried = performance.now();
    // A switch between the driver's seat and any other of a drivable hull
    // changes which copy the seat lives on (`seatHost`): out of this one
    // quietly, and the server's seat taken on the other.
    if (serverAuthority) {
      const onEntity = entityOccupied.has(self.vehicleId);
      const wantEntity = seatHostOf(self.vehicleId, self.seatIndex) !== 'copy';
      if (onEntity !== wantEntity) {
        const copy = drivenLevelNode;
        leaveSeatQuietly();
        if (copy) standDownLevelCopy(copy);
        drivenLevelNode = null;
        entityOccupied.delete(self.vehicleId);
        adoptTried = 0;
        adoptServerSeat(self);
        room.netSeatRehosted = (room.netSeatRehosted ?? 0) + 1;
        return;
      }
    }
    adoptingSeat = true;
    try { page.switchSeat?.(self.seatIndex); } finally { adoptingSeat = false; }
    room.netSeatFollowed = (room.netSeatFollowed ?? 0) + 1;
  }

  /** The other way round: the page sits in a hull the server has the player
   *  out of (an exit the page's own rules refused, a hull the server took
   *  from him). Past a grace for the round trip of his own exit or seat row,
   *  the page gets out too, quietly. */
  let seatMismatchSince = 0;
  function leaveSeatServerLeft() {
    const self = room.roomClient.selfPlayer?.();
    const wrongHull = self?.inVehicle && page.occupancy && netVehicleIdFor(page.occupancy.root) !== self.vehicleId;
    if (!page.occupancy || !self?.alive || (self.inVehicle && !wrongHull)) { seatMismatchSince = 0; return; }
    const now = performance.now();
    // With the server giving the seats the page never sits ahead of it, so
    // the server's word is the exit itself: no grace for a round trip.
    if (wrongHull || !room.serverSeats()) {
      if (!seatMismatchSince) { seatMismatchSince = now; return; }
      if (now - seatMismatchSince < (wrongHull ? 600 : 1500)) return;
    }
    seatMismatchSince = 0;
    leaveSeatQuietly();
    resetPrediction(false);
    if (wrongHull) { adoptTried = 0; adoptServerSeat(self); }
    room.netSeatLeft = (room.netSeatLeft ?? 0) + 1;
  }

  /** Against a real server the seat is the server's to give. Retail's E is
   *  c_PIUse on the input word (SEAT-1); `checkPlayerTriggers` ->
   *  `toggleEntryPoint` -> `BFfindEntryPoint` decide on the server, from where
   *  the SERVER has the soldier, and the client changes seat only when the
   *  server's enter or exit arrives. A page that seated itself on its own copy
   *  boarded hulls the server had not given it: on 2026-10-16 the page sat in
   *  its parked copy of the south base Sherman while the server's (a bot's,
   *  at the beach) was 170 m away, its hull was then thrown to the beach and
   *  back, and the server never had the player in it. */
  room.serverSeats = () => !!(relayUrl && room.roomJoined);
  /** A seat switch (1..9), as the server hears it: c_PIMenuSelect on the
   *  input word, with no local change; the server's own seat row moves the
   *  page (`followServerSeat`). The adoption itself switches locally. */
  room.requestSeatSwitch = position => {
    if (!room.serverSeats() || adoptingSeat || !room.roomClient) return false;
    const id = page.occupancy ? netVehicleIdFor(page.occupancy.root) : null;
    room.roomClient.action({ type: 'seat', action: 'switch', vehicle: id, seat: position });
    return true;
  };
  /** E, as the server hears it: Use, with no local change. True when sent. */
  room.requestSeatToggle = () => {
    if (!room.serverSeats() || !room.roomClient) return false;
    room.roomClient.action({ type: 'seat', action: page.occupancy ? 'exit' : 'enter' });
    return true;
  };

  async function joinRoom() {
    if ((!roomCode && !relayUrl) || room.roomClient) return;
    try {
      const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
      // The relay's URL is the whole address (it is not behind the page's
      // own host), so it is used as given.
      const ws = new WebSocket(relayUrl || `${proto}${location.host}/netcode`);
      // The server only ever sends binary frames; say so before the first one
      // lands (the hello follows the join immediately).
      ws.binaryType = 'arraybuffer';
      room.roomClient = relayUrl
        ? createRelayClient({ ws, now: () => performance.now() })
        : createRoomClient({ ws, now: () => performance.now() });
      // A remote soldier's drawn capsules, for the page's own round
      // (`hand-fire.js` `resolvePlayerShotInRoom`).
      room.roomClient.remoteCapsulesOf = slot => room.roomRenderer?.capsulesOf?.(slot) ?? null;
      // Against a real server, the retail client's own law: the control-object
      // state's handler (BF1942.exe 0x00491c90, reached from the client's
      // readControlObjectState at 0x00496be8 through IGameClient vt+0xa0)
      // drops the acknowledged actions, puts the body at the server's state and
      // re-runs every unacknowledged action at the fixed tick. No smoothing and
      // no threshold: the whole error at the acked tick, then the replay. The
      // reconciler's rebase is that replay (the recorded displacement since the
      // acked tick), so a smoothing of 1 is the port. y stays the local ground
      // solver's: the replay re-solves it against the same terrain.
      // The facing is the server's whole as well: the page now turns by the
      // engine's own yaw law, twist and fold included (soldierYawStep), and
      // the correction replays the unacknowledged ticks through it from the
      // server's twist, so the residue the 0.5 share used to ease
      // (2026-10-21) is zero by construction rather than spread out.
      // y is the server's too once it disagrees by more than the ground law
      // could (CORRECTION_Y_TOLERANCE): a body the page has under a deck the
      // server has him on.
      // `?yTol=` moves the line for a measurement.
      const yTol = Number.parseFloat(page.params.get('yTol'));
      room.netReconciler = relayUrl
        ? createReconciler({ relay: true, smoothing: 1, facing: 'acked',
                             yTolerance: Number.isFinite(yTol) ? yTol : CORRECTION_Y_TOLERANCE })
        : createReconciler();
      room.roomRenderer = createRemoteRenderer({
        scene: page.scene, camera: page.camera, loader: page.loader, bust: page.bust,
        modelsBase: page.MODELS_BASE,
        // The engine's vehicle lighting, as the level's own vehicles get it —
        // replicas are drawn the way replay.js draws recorded ones.
        shadeModel: root => page.bindDynamicShading(root),
        // The level's variant of a template, as its pads load it.
        modelUrls: template => page.modelUrls?.(template),
        onOccupyChange: hideParkedHull,
        // A remote soldier's steps, stance changes and strokes (`page-audio.js`).
        soldierSound: (s, state, dt) => page.remoteSoldierSoundTick?.(s, state, dt),
        // The hull this page is sitting in, or null. A replica of it must
        // never be drawn: the page already draws that hull from its own
        // simulation and the server's corrections, and a second, snapshot-lerped
        // copy of the same aircraft shivers against it (live, 2026-10-17: a
        // retail gunner in seat 2 of the page's Stuka, steady on his screen,
        // shaking left and right on the page's).
        ownVehicleId: () => (page.occupancy ? netVehicleIdFor(page.occupancy.root) : null),
        // Server-authority mode draws every hull itself (`server-entities.js`).
        replicateVehicles: () => !serverAuthority,
        // The hull a seated remote rides in that mode: the server's own, or
        // the copy this page drives, which stands in for it while the server's
        // has no entity (`server-entities.js` `drivenId`). Without it a man
        // the server had in the gunner's seat of the page's own hull was
        // drawn nowhere at all.
        // In the page's own room the hull its player sits in, whatever his
        // seat, is the copy: the others aboard are drawn in the copy's seats.
        serverEntity: id => room.serverEntities?.entityFor?.(id)
          ?? (serverAuthority && page.occupancy?.drive && netVehicleIdFor(page.occupancy.root) === id
            ? { id, survey: page.occupancy.survey, group: page.occupancy.root } : null)
          ?? (!relayUrl && page.occupancy?.root && room.occupiedVehicleIdFor(page.occupancy.root) === id
            ? { id, survey: page.occupancy.survey, group: page.occupancy.root } : null)
          ?? shipCopy(id),
        // A ship another player sails is the page's own copy, carried.
        pageDrawsHull: id => shipsHeld.has(id),
        // A replica's doors exist once its glb is in (`heldHullRoots`).
        onReplicaReady: () => page.dropEntryPoints?.(),
        // A remote wears his side's soldier on this level and his kit: the
        // kit's primary in his hands and its helmet and packs on his bones,
        // as a bot does (bot-visuals.js). The kit is the server's template
        // name, whose casing the kit files do not share.
        soldierTemplateFor: team => page.soldierTemplateFor?.({ team }) ?? null,
        kitPrimary: kit => kitRow(kit)?.primary ?? null,
        soldierDress: page.soldierDress ?? null,
        // What he actually holds, so the body is built on that grip rather
        // than always on the kit's primary.
        kitHeld: (kit, item) => heldWeapon(kit, item),
      });
      // The server's own ordnance and the guns that threw it: a real server
      // pools its rounds (`projPool`) and names each vehicle shot (the `f`
      // row's hull, gun template, muzzle and axis). Neither was drawn before
      // -- bombs never fell, tank shells never flew and no vehicle weapon
      // ever flashed (live, 2026-10-17).
      // Every vehicle on the field, stood up from the server's object table
      // rather than borrowed from the level's own copies.
      // And the level's own copies leave the field: in this mode the level
      // supplies terrain, statics and models, never entity identity. Two
      // copies of one tank -- the level's and the server's -- is the double
      // draw the binding was invented to avoid, and the binding is what this
      // mode removes.
      if (serverAuthority) clearLevelVehicles();
      room.serverEntities = serverAuthority ? createServerEntities({
        scene: page.scene,
        model: tmpl => room.roomRenderer?.model?.(tmpl) ?? Promise.resolve(null),
        collider: () => page.collider ?? null,
        // Where to stand a hull whose createObject height came as NaN
        // (server-entities.js `place`): the level's own ground.
        groundY: (x, z) => page.groundHeight?.(x, z) ?? null,
        // The hull this page controls, whose parts the server does not ghost.
        ownId: () => (page.occupancy ? netVehicleIdFor(page.occupancy.root) : null),
        // The hull this page actively DRIVES, which it already draws from its
        // own prediction (the reparented, visible copy, `vehicle-base.js`) and
        // corrects to the server (`correctDrivenHull`). The server entity for
        // it must not be drawn too, or a second copy stands at the server's
        // lerped pose beside the predicted one -- the clone that drifts as the
        // hull moves and stutters when it flies (the owner's report,
        // 2026-10-18). A seat the page only GUNS from has no local drive
        // (`vehicle-occupancy.js` builds the drivetrain for the root seat
        // alone), so its hull is still the server's to draw and keeps its
        // entity.
        drivenId: () => (page.occupancy?.drive && page.occupancy.root ? netVehicleIdFor(page.occupancy.root) : null),
        registerDamageable: (owner, node, opts) => page.registerDamageable?.(owner, node, opts) ?? null,
        // A dropped server entity gives its Armor (and collider owner) back, so
        // a level's respawning hulls do not leak damageables over a long round.
        unregisterDamageable: owner => page.unregisterDamageable?.(owner),
        // The server's word that a hull died places the wreck model (and plays
        // the death tier, retires the body); `server-entities.js` `hull` calls
        // it on the destroyed transition, the same hook a local round uses.
        wreckVehicle: vehicle => page.wreckVehicle?.(vehicle),
        // The page's vehicle sound rack, which these hulls claim while a
        // remote crews them (`server-entities.js` `voice`).
        claimVehicleAudio: (key, node, drive) => page.claimVehicleAudio?.(key, node, drive, []),
        releaseVehicleAudio: (key, node) => page.releaseVehicleAudio?.(key, node),
        cutVehicleAudio: node => page.cutVehicleAudio?.(node),
        // The mod's own kit list, so a dropped kit is never mistaken for a
        // hull when the server sends no class for it.
        isKit: tmpl => !!kitRow(tmpl),
      }) : null;
      // A room flies its seat guns itself too and names each pull the same
      // way (`server/room-guns.mjs`, a `shot` row with `seat`), so another
      // crew's gun is lit and its round drawn here from the same rows.
      room.serverRounds = createServerRounds({
        scene: page.scene, loader: page.loader, modelsBase: page.MODELS_BASE, bust: page.bust,
        guns: () => page.guns, effects: () => page.guns?.effects ?? null,
        shadeModel: root => page.bindDynamicShading(root),
        templateOf: id => room.roomClient?.vehicles.get(id)?.template ?? null,
      });
      // The page's own grenade, mine or pack is the server's ghost alone, as
      // on a retail client (net-server-rounds.js `fliesRound`, ledger NET-15).
      if (page.guns) page.guns.serverFlies = group => room.serverRounds?.fliesRound?.(group) ?? false;
      room.roomClient.onevent = row => {
        // A teardown mid-batch (the 'closed' row below): the rows behind it
        // describe a server this page has already left.
        if (!room.roomClient) return;
        // The round from the hull THIS page drives is one it already fired from
        // its own prediction (gunfire.js), exactly as the retail client draws
        // its own vehicle round and never a second from the server. The `f`
        // round the relay hands us for it is read off the player's own
        // control-object state -- the FireArms counter the server sends him to
        // RECONCILE his predicted gun (readControlObjectState, session.mjs
        // carries it in as the `control` record; ghost-writer's `_fires` turns
        // each step down into a `k:"f"`), not a word to fire again. Drawing it
        // too is the owner's second tracer (2026-10-18). A remote hull, which
        // the page cannot predict, still draws its rounds from the server. The
        // recording keeps every `f` for replay; only the live, predicting page
        // skips its own.
        if (!(row?.type === 'shot' && row.seat && isOwnVehicleShot(row))) room.serverRounds?.onRow(row);
        // The relay is up but not on the server: the page must not play on
        // as if it were. A server that never answered, or refused the join,
        // ends the join here with the SERVER modal, the same one a relay
        // that cannot be reached gets (before this the page loaded the
        // default level, solo, and only the empty roster said so).
        if (row?.type === 'serverState') {
          if (row.state === 'connecting' && !room.roomJoined) page.logToConsole(`connecting to ${row.server}`);
          if ((row.state === 'unreachable' || row.state === 'denied') && !room.roomJoined) {
            netTeardownRoom();
            roomIssueShow(null, row.state === 'denied'
              ? `THE SERVER REFUSED THE JOIN\n${row.server ?? 'The server'} said ${row.text || row.reason || 'no'}. RETRY — or play solo.`
              : `CAN'T REACH THE SERVER\n${row.server ?? 'The server'} is not answering. Start it, then RETRY — or play solo.`);
          }
          return;
        }
        // The page's world emptied in one row while joined (net-relay.js
        // `rosterDrop`): said on screen, so the next time it happens the
        // player and the session's log both name the row that did it.
        if (row?.type === 'rosterDrop' && row.live && room.roomJoined) {
          const line = `[net] players ${row.from} -> ${row.to} after a server '${row.cause}' row`;
          console.warn(line);
          page.logToConsole(line);
          page.comms?.chatLine?.(line, 0);
        }
        if (row?.text) page.logToConsole(row.text);
        // The relay lost the server for good (a kick, a ban, a shutdown —
        // its rejoin gave up): the game is over here, exactly as if the
        // relay itself had dropped. A non-final loss is the relay
        // reconnecting, which the level-change path already plays through.
        if (row.type === 'closed' && row.final) {
          // Retail's box (BF1942.exe 0x006b42f0): the heading, then the
          // server's own reason as it sent it. The relay has stopped and
          // will not rejoin, so the way on is the main menu, not RETRY.
          const title = String(row.title || 'DISCONNECTED FROM SERVER');
          const said = String(row.serverText || '');
          const ended = row.kind === 'kicked' || row.kind === 'banned' || row.kind === 'closed';
          netTeardownRoom();
          roomIssueShow(row.reason != null && Number.isInteger(row.reason) ? `0x${row.reason.toString(16)}` : null,
            `${said || (ended ? 'The server ended your session.' : 'The connection to the server is lost.')}\n`
            + 'The relay has stopped and will not rejoin on its own.',
            { title, menu: true });
          return;
        }
        // First, so the message log below has the flag too (it printed no
        // capture line for a real server's capture, live 2026-10-17).
        // A join names the point by its template (a real server sends no
        // flag index); the page's flag carries the same name.
        if (row.type === 'captured' && !Number.isInteger(row.flag) && row.cp) {
          const want = String(row.cp).toLowerCase();
          const index = page.flags.findIndex(f => String(f.controlPointName || '').toLowerCase() === want);
          if (index >= 0) row.flag = index;
          // The page's flags are built with its level, after the relay's
          // first rows: keep the row and try again each frame (syncHulls).
          else if (!page.flags.length) { pendingCaptures.set(want, row); }
        }
        roomRowToComms(row);
        // The host's rows (a vote, a welcome line, the live settings).
        if (!relayUrl) room.host.onRow(row);
        // A room moved to another level (`server/room-registry.mjs`
        // `changeLevel`): this page loads it and joins the code again, as a
        // retail client goes through the loading screen to the next map.
        if (!relayUrl && row.type === 'levelChange' && row.level) {
          const q = new URLSearchParams(location.search);
          q.set('map', String(row.level).toLowerCase());
          if (row.mode && !row.modeDefault) q.set('mode', row.mode); else q.delete('mode');
          room.leaving = true;
          location.replace(`${location.pathname}?${q}`);
          return;
        }
        // P3: death by server decree. The page's own death loop
        // (`soldierDead` latch on a destroyed Armor) is the cam, the deploy
        // screen and the spectator work — the decree only has to make the
        // Armor agree with the server's. The suicide path's own precedent
        // (`soldierArmor.applyDamage(maxHitPoints)`).
        // The server's wash and arc for this player's own hurt (HitFromPos):
        // on a real server the page's HUD takes them from here alone.
        if (row.type === 'hitFrom') page.triggerHitIndicator?.(row.dir, row.alpha);
        // The crosshair's hit marks: the server's word that this player's
        // round hit someone (net-relay.js `hitMark`, ledger XHIT-6), for
        // every weapon the server prices, hand weapon, seat gun or bomb.
        if (row.type === 'hitMark') { room.netHitMarks = (room.netHitMarks ?? 0) + 1; page.raiseHitIndication?.(); }
        // The server's magazine for the seat this player holds
        // (`server/room-guns.mjs` `syncGuns`, `gun-sync.js`).
        if (row.type === 'gun' && row.slot === room.roomClient.slot) takeGunState(row);
        // The server's view and crosshair switches (net-relay.js
        // `gameRules`, ledger SESS-1): a server with external views off
        // leaves a seat its inside view alone, as retail does.
        if (row.type === 'gameRules') {
          room.serverRules = { crosshairCentre: !!row.crosshairCentre };
          try { page.serverSettings?.adopt?.({ externalViews: !!row.externalViews, allowNoseCam: !!row.allowNoseCam }); }
          catch (e) { console.warn('[net-room] server view rules not applied:', e?.message ?? e); }
        }
        if (seatPlanForRow(row, { slot: room.roomClient.slot }).die
            && page.soldierArmor && !page.soldierDead) {
          // Killed in a seat: the death loop latches on the Armor, and the
          // Armor is the soldier's, so a seated player took the decree and
          // went on sitting there -- `__seat()` still named the hull, the
          // trigger still went to its gun, and no deploy screen came up. The
          // seat is a prediction the server has just ended, the way
          // `seatRefused` ends one; put him out of it before he dies in it
          // (live, 2026-10-17: killed in a PanzerIV's MG, the page fired from
          // that seat as a corpse until the pilot was restarted).
          // The server's exit, not a press: no Use goes back.
          leaveSeatQuietly();
          page.soldierArmor.applyDamage(page.soldierArmor.maxHitPoints);
        }
        // The server would not spawn this body (ROUND-11: the round is not
        // playing, or the side is out of tickets): the page's own spawn was
        // only a prediction, so it dies back to the spawn screen.
        if (row.type === 'spawnRefused' && page.soldierArmor && !page.soldierDead) {
          page.soldierArmor.applyDamage(page.soldierArmor.maxHitPoints);
        }
        // A room's wave (SPAWN-35, `server/authority.mjs`): the death and a
        // spawn asked too early carry this player's wait, which the page's
        // own commit then waits out (`spawning.js` `noteServerSpawnWait`).
        if ((row.type === 'killed' || row.type === 'spawnRefused')
            && row.slot === room.roomClient.slot && Number.isFinite(row.sw)) {
          page.noteServerSpawnWait?.(row.sw);
        }
        // The server would not seat him (the hull is the other side's, the
        // seat would not take him): the page's own seat was a prediction, so
        // he is put out of it, and the snapshots put him where the server
        // has him standing.
        if (row.type === 'seatRefused' && row.slot === room.roomClient.slot && page.occupancy
            && netVehicleIdFor(page.occupancy.root) === row.vehicle) {
          page.exitSeat();
        }
        // The room would not launch the round the page fired (FA-29).
        if (row.type === 'launchRefused' && row.slot === room.roomClient.slot) page.launchRefused?.(row);
        // The round's end and the restart are the server's (ROUND-9): the
        // page's round takes the result and its debriefing shows it; the
        // restart row puts the field back the way the server has it.
        if (relayUrl && ((row.type === 'killed' && row.slot === room.roomClient.slot)
            || row.type === 'restart' || (row.type === 'roundEnd' && !row.refresh))) resetPrediction();
        if (row.type === 'roundEnd') page.roundEndRow?.(row);
        if (row.type === 'restart') {
          page.restartRow?.(row);
          notePreGame(row.preGame);
        }
        if (row.type === 'roundStart') room.roomPreGameUntil = null;
        // `teamKillPunished` / `teamKillForgiven` (FF-10) draw nothing: the
        // retail client prints nothing for either.
        // The server loaded a level (net-relay.js setLevel): another map,
        // or the same one restarted. Another map is a reload of the page on
        // it, the one clean way to switch (onjoined's own law); the same map
        // starts the round over -- the old world's replicas go, the flags
        // and tickets come from the rows the server resends behind the load,
        // and the player is back on the deploy screen.
        if (row.type === 'levelChange') {
          const asked = (page.params.get('map') || '').toLowerCase();
          const want = String(row.level || '').toLowerCase();
          // The server's game type too: another layer is another set of pads,
          // flags and hulls, and the page loads one layer per load.
          const askedMode = (page.params.get('mode') || '').toLowerCase();
          const otherMode = row.mode && String(row.mode).toLowerCase() !== (askedMode || 'conquest');
          // A real SetLevel from a server (`row.load`) is a new load whatever
          // the map: retail restarts its process on it and
          // shows the loading screen while the new world dump arrives, so the
          // page reloads and joins through the same path as a first join.
          // Only the in-place restart (a GameStatus 3) is handled below.
          if ((want && asked && want !== asked) || otherMode || (relayUrl && row.load)) {
            const q = new URLSearchParams(location.search);
            if (want) q.set('map', want);
            if (row.mode) q.set('mode', row.mode);
            room.leaving = true;
            location.replace(`${location.pathname}?${q}`);
            return;
          }
          room.roomRenderer?.reset();
          resetPrediction();
          // Out of any seat the old round left him in, and the copy he drove
          // off the field: the restart's own rows stand the new round's hulls
          // (`server-entities.js`), as they would for a page that joined now.
          leaveSeatQuietly();
          if (serverAuthority && drivenLevelNode) standDownLevelCopy(drivenLevelNode);
          drivenLevelNode = null;
          entityOccupied.clear();
          room.levelChanges = (room.levelChanges ?? 0) + 1;
          page.logToConsole(`the server restarted ${row.level ?? 'the map'}`);
          page.restartRow?.({ type: 'restart', flags: null });
        }
        // The pads and the hulls are the server's (`server/room-pads.mjs`).
        if (row.type === 'padSpawn' || row.type === 'vehicleGone' || row.type === 'hull') noteHull(row);
        if (row.type === 'object' && Number.isInteger(row.node)) noteObject(row.node, row.hp, row.destroyed);
        // A blast the room priced (`server/room-hits.mjs`): this soldier's own
        // push; another's flight is in the snapshot (`netcode.js` `FLIGHT_WIRE`).
        if (row.type === 'blast' && row.slot === room.roomClient.slot) takeBlast(row);
        // A wrench lifted a round (`room-packs.mjs`): the lifter's page has.
        if (row.type === 'disarm' && row.slot !== room.roomClient.slot) takeDisarm(row);
        // Another soldier's magazine change, where he stands: his weapon's
        // Reload slot, as a bot's plays (SND-17). Its own `Volume <- Distance`
        // ramps are why almost nobody hears it past a metre.
        if (row.type === 'reload' && row.slot != null && row.slot !== room.roomClient.slot) {
          const at = room.roomClient.remotePlayer(row.slot);
          if (at && !at.seated && Number.isFinite(at.x)) {
            // `remotePlayer` hands back a new state a call, so the slot's
            // number stands for the man who owns the patch (SND-33).
            page.playWorldReload?.(row.weapon, at.x, at.y + 1.4, at.z, `remote:${row.slot}`);
          }
        }
        // Another player's round (the relay's 'shot' row): the report at
        // the shooter, from his kit's primary, or at the hull for a vehicle
        // gun. The local player's own rounds are already his prediction's.
        if (row.type === 'shot') room.netShotRows = (room.netShotRows ?? 0) + 1;
        if (row.type === 'handRound') takeHandRound(row);
        // On a relay page a soldier's fire state is only his body's: his
        // rounds, their reports and their flashes are the `handRound` rows,
        // one for each the server fired (wire.md section 44). Drawn from the
        // fire state as well, an automatic's rounds came on the page's own
        // timer and the count was not the server's.
        const handFromRows = !!relayUrl && row.type === 'shot' && !row.seat && row.slot != null;
        if (handFromRows && row.slot !== room.roomClient.slot) room.roomRenderer?.fire?.(row.slot);
        if (row.type === 'shot' && row.slot !== room.roomClient.slot && !handFromRows) {
          const drawnAt = performance.now();
          const at = row.slot != null ? room.roomClient.remotePlayer(row.slot, drawnAt) : null;
          const hull = row.vehicle != null ? room.roomClient.remoteVehicle?.(row.vehicle, drawnAt)
            : (at?.inVehicle ? room.roomClient.remoteVehicle?.(at.vehicleId, drawnAt) : null);
          const where = hull ?? (at && Number.isFinite(at.x) ? at : null);
          const weapon = row.weapon ?? heldWeapon(row.kit ?? at?.kit, row.item);
          if (where && weapon) page.playWorldShot?.(weapon, where.x, where.y + 1.4, where.z, `remote:${row.slot ?? row.vehicle}`);
          if (at && !hull && weapon) remoteRound(row.slot, weapon, at);
          // And move the man: the flash and the round were drawn and his body
          // never fired (live, 2026-10-17). Once a shot row, not once a
          // round: the repeater below is an automatic's rounds between two
          // rows, and animating each of them threw a grenade three times.
          if (row.slot != null && !hull) room.roomRenderer?.fire?.(row.slot);
          if (row.hold && row.slot != null && weapon) remoteTriggers.set(row.slot, { weapon, next: performance.now() + remoteRoundMs(row.slot, weapon) });
        }
        if (row.type === 'shotEnd') remoteTriggers.delete(row.slot);
        if (row.type === 'reload' && row.slot != null && row.slot !== room.roomClient.slot) {
          room.roomRenderer?.reload?.(row.slot);
        }
        // Another soldier's stab (a relay's `Ub_AltFire` state, a room
        // page's own stab relayed): its report where he stands and the
        // thrust on his body.
        if (row.type === 'stab' && row.slot != null && row.slot !== room.roomClient.slot) remoteStab(row);
        // Flags move by decree too: the deploy screen's list and the map's
        // markers read `flags[]` live, so a team write is the whole repaint.
        if (row.type === 'captured' && Number.isInteger(row.flag)
            && page.flags[row.flag] && page.flags[row.flag].team !== row.team) {
          const prevTeam = page.flags[row.flag].team;
          page.flags[row.flag].team = row.team;
          page.hoistCaptureFlag(page.flags[row.flag]);
          if (!row.quiet) page.announceCapture(prevTeam, row.team);
          page.syncVehicleSpawnOwnership();
          page.applyVisibility();
          if (typeof page.paintDeployChrome === 'function') page.paintDeployChrome();
        }
        // The tickets: the layout's own group reads `extras.tickets` — the
        // memoised painters re-run when the object CHANGES, so a fresh object
        // per row is the page's own prescribed live-update path (the comment
        // at `ticketFlagTexture`: "mutated the counts IN PLACE would have to
        // bump the key here too" — a replacement bumps it for us).
        // Before the level's extras exist the count waits (syncHulls).
        if (row.type === 'ticket' && Number.isFinite(row.count)) pendingTickets.set(row.team, row);
        if (row.type === 'ticket' && Number.isFinite(row.count) && page.extras) {
          const key = `team${row.team}`;
          if (page.extras.tickets?.[key] !== row.count) {
            page.extras.tickets = {
              ...page.extras.tickets,
              [key]: row.count,
            };
            // The spawn screen paints its ticket counter on demand, so a
            // count that moves while it is open is painted here. A round
            // restart opens it a row before the server's fresh 56 / 56, and
            // it went on showing the old round's 49 / 13 (Wake, 2026-10-24).
            if (typeof page.paintDeployChrome === 'function') page.paintDeployChrome();
          }
        }
      };
      // P3/P4: the snapshot is the server's word. HP drops apply, and so do
      // rises (the server runs the packs and the depots), and the position goes through the correction law: the error
      // is measured at the tick the authority acknowledges, the client's own
      // unacknowledged ticks are replayed on top, and what is left is closed a
      // fraction at a time unless it is large enough to be a different event
      // (netcode-reconcile.js owns every one of those decisions and its own
      // numbers). Only when the local player is alive and on foot — a seated
      // player's snapshot position is the hull's.
      room.roomClient.onsnapshot = snap => {
        followRoomTick(snap.tick);
        if (relayUrl && [2, 5].includes(room.roomClient.gameStatus?.())) return;
        if (relayUrl && room.netHullRoot && !page.occupancy) resetPrediction(false);
        if (relayUrl && page.occupancy) { followServerSeat(); correctDrivenHull(); }
        // The page's own room server: the hull the player drives is corrected
        // by the same law, against the snapshot's own row of it at the word it
        // acknowledges (`netcode-client.js` `selfHull`). Left to its own
        // prediction it ended a 12 s steered drive 20 m from where the server
        // and every other page had it (Wake, 2026-11-13).
        else if (!relayUrl && page.occupancy) correctDrivenHull();
        // Out of the hull he drove: the predicted level copy is reparented out
        // of `spawnersRoot`, so `applyVisibility` never hides it; hide it here
        // so the server entity that returns is the only hull (the bail double).
        if (serverAuthority && !page.occupancy && drivenLevelNode) {
          standDownLevelCopy(drivenLevelNode);
          drivenLevelNode = null;
        }
        // The gun the player is sitting behind, brought to the server's
        // angle. Server-authority mode only while it is unproven live.
        if (serverAuthority && page.occupancy) { correctSeatAim(); correctSeatAmmo(); }
        // Out of the hull: the next seat, even in the same hull, starts fresh.
        // Only out of it: cleared on every snapshot of a seated player, each
        // one read as a fresh seat and stood the hull at the server's pose
        // with no velocity (`correctDrivenHull`).
        else if (!page.occupancy) room.netHullRoot = null;
        if (relayUrl) leaveSeatServerLeft();
        // The spawn the page asked for, answered. In server-authority mode the
        // deploy screen stands NO body on the press (`spawning.js`
        // `deploySpawn`): the server owns both halves of a spawn, the point
        // and the moment, and the retail screen waits out its respawn timer
        // the same way. So this is where the body first appears -- stood now,
        // at the place the server put it. Standing one on the press instead
        // let the player walk a base's width and then teleported him when the
        // server's spawn finally arrived (live, 2026-10-18).
        // A life the server already has: the page was reloaded (the relay
        // stayed connected, so the server's soldier never died) or joined
        // while he was alive. Taken up where he stands, with his kit and no
        // spawn screen (`server-life.js`); a seat he holds is taken by the
        // seated path below on the next snapshot (`adoptServerSeat`).
        if (serverAuthority && !page.optPilot.checked) {
          const row = snap.players.find(p => p.slot === room.roomClient.slot);
          if (shouldResumeServerLife({
            row, hasSoldier: !!page.soldier, awaiting: awaitingServerSpawn, waiting: !!page.deployWaiting,
            joined: !!page.deployJoined, worldReady: !!page.worldReady && room.netWorldReady(),
          }) && !deckNotReady(row) && page.resumeServerLife?.(row)) {
            if (page.soldier) {
              netPlaceSoldier(row.x, row.y, row.z);
              page.snapPresentation?.();
            }
            room.netReconciler?.reset();
            netTickPoses.length = 0;
            room.netServerResumes = (room.netServerResumes ?? 0) + 1;
            return;
          }
        }
        if (awaitingServerSpawn && serverAuthority && (!page.soldier || page.soldierDead)) {
          const row = snap.players.find(p => p.slot === room.roomClient.slot);
          if (!row?.alive || !Number.isFinite(row.x) || row.seated || row.inVehicle) return;
          if (deckNotReady(row)) return;
          if (!page.standServerSpawn?.(row)) return;
          awaitingServerSpawn = false;
          deckWaitSince = null;
          if (page.soldier) {
            netPlaceSoldier(row.x, row.y, row.z);
            page.snapPresentation?.();
          }
          room.netReconciler?.reset();
          netTickPoses.length = 0;
          room.netServerSpawns = (room.netServerSpawns ?? 0) + 1;
          return;
        }
        if (!page.soldier || page.soldierDead || !page.soldierArmor) return;
        if (page.optPilot.checked || !page.optOnFoot.checked) return;
        let self = null;
        for (const p of snap.players) {
          if (p.slot === room.roomClient.slot) { self = p; break; }
        }
        if (!self || !self.alive) return;
        // The spawn the page asked for, answered: the body goes where the
        // server put it, not where the page guessed, and the ledger starts
        // from there so the first correction has nothing to undo.
        if (awaitingServerSpawn) {
          awaitingServerSpawn = false;
          if (Number.isFinite(self.x) && !self.seated && !self.inVehicle) {
            netPlaceSoldier(self.x, self.y, self.z);
            page.snapPresentation?.();
            room.netReconciler?.reset();
            netTickPoses.length = 0;
            room.netServerSpawns = (room.netServerSpawns ?? 0) + 1;
          }
        }
        if (self.hp != null && self.hp < page.soldierArmor.hitPoints - NET_HP_GRACE) {
          page.soldierArmor.applyDamage(page.soldierArmor.hitPoints - self.hp);
        } else if (self.hp != null && self.hp > page.soldierArmor.hitPoints + NET_HP_RISE) {
          // The server heals (a medic's bag, a depot: `server/room-packs.mjs`,
          // `world-fields.js` in a room, the game's own on a real server), so
          // the rise is its word too. The wire's hit points are whole (netcode.js), so a rise is
          // taken once it is more than the rounding.
          page.soldierArmor.heal(self.hp - page.soldierArmor.hitPoints);
        }
        if (self.seated || self.inVehicle) {
          if (relayUrl && !page.occupancy) adoptServerSeat(self);
          return;
        }
        // The strict reading: his body is the server's, whole. The placing is
        // not done here, on the snapshot, but once a frame from the lerped
        // stream (`placeServerSelf`) -- a hard set at snapshot rate was the
        // 10 Hz surge and the sideways walk. No ledger, no replay, no easing.
        if (noPredict) return;
        {
          // The server's view advance since the last ack, and its two terms.
          const wrap = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
          const last = room.netAckTrace[room.netAckTrace.length - 1];
          const has = (v) => Number.isFinite(v);
          if (last && has(self.viewYaw) && has(last.view) && has(self.yaw) && has(last.body)) {
            room.netAckTrace.push({
              seq: self.ack,
              dv: +wrap(self.viewYaw - last.view).toFixed(2),
              db: +wrap(self.yaw - last.body).toFixed(2),
              dt: has(self.twist) && has(last.twist) ? +(self.twist - last.twist).toFixed(2) : null,
            });
          } else {
            room.netAckTrace.push({ seq: self.ack, dv: null, db: null, dt: null });
          }
          room.netAckTrace[room.netAckTrace.length - 1].view = self.viewYaw;
          room.netAckTrace[room.netAckTrace.length - 1].body = self.yaw;
          room.netAckTrace[room.netAckTrace.length - 1].twist = self.twist;
          room.netAckTrace[room.netAckTrace.length - 1].tw = Number.isFinite(self.twist) ? self.twist : null;
          room.netAckTrace[room.netAckTrace.length - 1].at = performance.now?.() ?? Date.now();
          if (room.netAckTrace.length > 24) room.netAckTrace.shift();
        }
        const wasX = page.soldier.x, wasY = page.soldier.y, wasZ = page.soldier.z;
        const plan = room.netReconciler?.accept(self, page.soldier);
        if (!plan) return;
        if (!plan.replayedMotion) {
          netPlaceSoldier(plan.x, plan.hard || plan.yTaken ? plan.y : null, plan.z);
          if (plan.hard && self.motion?.vel) {
            Object.assign(page.soldier.body.velocity, self.motion.vel);
            page.soldier.body.grounded = Math.abs(self.motion.vel.y) < .5;
          }
        }
        // Raised onto the server's surface: the fall the page was in is not
        // the server's (retail takes the state's velocities with its
        // position), so it does not land him on the deck at that speed.
        if (!plan.replayedMotion && plan.yTaken && !plan.hard && plan.y > wasY) {
          const v = page.soldier.body?.body?.velocity;
          if (v && v.y < 0) v.y = 0;
        }
        if (plan.yTaken) room.netYTaken = (room.netYTaken ?? 0) + 1;
        // The body is the server's from here; the drawn eye and body ease onto
        // it instead of jumping (correction-blend.js). A hard correction is a
        // different event (a respawn, a push out of geometry) and snaps.
        if (plan.hard) page.snapPresentation?.();
        else if (!noBlend) page.blendFootCorrection?.(page.soldier.x - wasX, page.soldier.y - wasY, page.soldier.z - wasZ, plan.blendLimit);
        // The facing: the one divergence that grows without bound if nothing
        // repairs it (netcode-reconcile.js's `yawDeltaOf`). Against a real
        // server it is the retail client's law: the server's view yaw at the
        // acked tick against this page's own yaw at that tick, closed whole,
        // the newer turns riding on top. (A pull toward the server's yaw
        // against the CURRENT one dragged the view back a round trip, and
        // taking it only on a hard set left a standing soldier's body yaw,
        // which is not his view, as the page's heading for a whole life: 48
        // degrees off, every ack dragging the body sideways, live 2026-10-16.)
        if (plan.yawDelta) page.soldier.body.yaw += plan.yawDelta;
        // And the torso twist the replay left him with: the register is the
        // server's at the acked tick, run forward through this page's own
        // unacknowledged ticks by the same law (netcode-reconcile.js).
        if (Number.isFinite(plan.twist)) page.soldier.twist = plan.twist;
        // The view's pitch, the same way (`look` keeps it in the soldier's
        // clamp).
        if (plan.pitchDelta) page.soldier.look(0, plan.pitchDelta);
        // Every correction big enough to see, in degrees, with the gap since
        // the one before it: the owner's "the screen adjusts at the end of a
        // turn" (2026-10-21) is a correction landing after the input stops,
        // and a burst at one instant reads differently from a steady drag.
        {
          const e = room.netAckTrace[room.netAckTrace.length - 1];
          if (e && e.seq === self.ack) {
            e.yaw = +((plan.yawDelta * 180) / Math.PI).toFixed(2);
            e.pitch = +((plan.pitchDelta * 180) / Math.PI).toFixed(2);
            // Keep sub-centimetre residuals for comparison with server traces.
            e.err = plan.error;
            // The vertical error at the same ack, in mm (the y law's measure).
            e.dy = Number.isFinite(plan.yError) ? Math.round(plan.yError * 1000) : null;
            // The page's own facing advance between the same two acks, so the
            // trace shows both sides of the disagreement it corrected.
            if (Number.isFinite(plan.atYaw)) {
              const wrap = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
              e.dl = Number.isFinite(room.netLastAckYaw)
                ? +wrap(plan.atYaw - room.netLastAckYaw).toFixed(2) : null;
              room.netLastAckYaw = plan.atYaw;
            }
          }
        }
        if (Math.abs(plan.yawDelta) + Math.abs(plan.pitchDelta) > 0.0035) {
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          const last = room.netJumps[room.netJumps.length - 1];
          room.netJumps.push({
            yaw: +((plan.yawDelta * 180) / Math.PI).toFixed(2),
            pitch: +((plan.pitchDelta * 180) / Math.PI).toFixed(2),
            err: +plan.error.toFixed(2),
            hard: !!plan.hard,
            acked: plan.acked,
            ms: last ? Math.round(now - last.at) : null,
            at: now,
          });
          if (room.netJumps.length > 12) room.netJumps.shift();
        }
        room.netLastCorrection = { error: plan.error, hard: plan.hard, recovery: plan.recovery,
                              replayed: plan.replayed, acked: plan.acked,
                              yawDelta: plan.yawDelta, pitchDelta: plan.pitchDelta };
        room.netCorrectionCount++;
        if (plan.hard) room.netHardCorrectionCount++;
        if (plan.replayedMotion) room.netReplays++;
        if (plan.recovery) room.netRecoveries++;
      };
      room.roomClient.onclosed = code => {
        const wasIn = room.roomJoined;
        room.roomJoined = false;
        if (room.roomPingTimer !== null) { clearInterval(room.roomPingTimer); room.roomPingTimer = null; }
        room.roomRenderer?.reset();
        if (wasIn) page.logToConsole(`room closed (${code})`);
        // The reason, on the screen: a dropped round or a refused join both
        // end in this modal — the message names the failure and the two
        // ways back in.
        // The host's refusals in retail's words: a password asked for, a
        // kick, a ban (`room-host-client.js` `closeNotice`).
        const notice = relayUrl ? null : closeNotice(code, page.comms?.lexicon?.()?.strings ?? null);
        if (notice?.password) {
          // Retail's password box: the answer is kept for this tab and the
          // join made again. Cancel leaves the modal, with PLAY SOLO.
          hostStore.setPassword(roomCode, null);
          const typed = window.prompt(notice.text, '');
          if (typed) {
            hostStore.setPassword(roomCode, typed);
            location.reload();
            return;
          }
        }
        if (notice) {
          roomIssueShow(null, notice.text || notice.title, { title: notice.title, menu: !!notice.final });
          return;
        }
        const message = ROOM_CLOSE_MESSAGES[code]
          ?? (typeof code === 'string' && code ? `the room closed: ${code}` : null);
        if (message) roomIssueShow(code, message.toUpperCase());
      };
      room.roomClient.onjoined = async () => {
        // A real server names the player (the relay's --name, or name_1 when
        // the server still holds a dropped connection's player under it): the
        // scoreboard, the message log and the kill lines use the server's.
        if (relayUrl && room.roomClient.hello?.name) room.roomName = room.roomClient.hello.name;
        // The page's level list is a top-level await in map.html that this
        // module can be called ahead of: reading it before it settles throws
        // (a TDZ ReferenceError). A room's hello used to arrive after it; the
        // relay replays its feed the moment the socket opens, so its join
        // lands first. Wait for the list rather than read it early.
        const manifest = await manifestWhenReady();
        room.roomJoined = true;
        if (!relayUrl) room.host.onHello(room.roomClient.hello, { store: hostStore, code: roomCode });
        roomIssueHide();
        // (The heartbeat was already running — it starts at open, see above,
        // so the join's own silence during the page's load is covered.)
        // The room names the level it runs. When the URL already asked for
        // that level the page's own load covers it; when it asked for
        // another (or nothing), the ONE clean way to switch is a reload with
        // the room's level in the URL — `show()` is not safe to run twice,
        // and the manifest flow would be mid-flight in the same breath. The
        // reload re-joins the same room from the URL and loads once.
        const want = (room.roomClient.hello.level || '').toLowerCase();
        const asked = (page.params.get('map') || '').toLowerCase();
        // A real server's mod first: its levels are in that mod's list, not
        // this page's. The page reloads into it once; a mod the viewer has not
        // extracted comes back as another mod (`selectMod`), so a URL that
        // already names the server's mod says so instead of reloading again.
        // A relay page has done all of this before it loaded anything
        // (map.html waits on `relayLevel()`), so it never reloads here: the
        // hello can land before map.html has read the level, and a reload on
        // that race would be a second load for nothing.
        const serverMod = relayUrl ? String(room.roomClient.hello.mod || '').toLowerCase() : '';
        const pageMod = String(page.activeMod?.id || '').toLowerCase();
        if (!relayUrl && serverMod && pageMod && serverMod !== pageMod) {
          if ((page.params.get('mod') || '').toLowerCase() !== serverMod) {
            const q = new URLSearchParams(location.search);
            q.set('mod', serverMod);
            if (want) q.set('map', want);
            if (room.roomClient.hello.mode && !room.roomClient.hello.modeDefault) q.set('mode', room.roomClient.hello.mode);
            room.leaving = true;
            location.replace(`${location.pathname}?${q}`);
            return;
          }
          page.logToConsole(`the server runs ${room.roomClient.hello.mod}, which the viewer has no maps for`);
        }
        if (relayUrl && want && !manifest.some(e => e.name.toLowerCase() === want)) {
          page.logToConsole(`the server runs ${want}, which is not in the viewer yet`);
        }
        // The layer too: a room plays one (`?mode=`, the level's default when
        // its creator named none), and a page on another has other flags,
        // pads and vehicles. A page with no `?mode=` already has the default.
        const wantMode = room.roomClient.hello.mode || '';
        const askedMode = page.params.get('mode') || '';
        const otherMode = wantMode
          && (askedMode ? askedMode.toLowerCase() !== wantMode.toLowerCase()
            : room.roomClient.hello.modeDefault === false);
        const otherLevel = want && asked !== want && manifest.some(e => e.name.toLowerCase() === want);
        if (!relayUrl && (otherLevel || otherMode)) {
          const q = new URLSearchParams(location.search);
          if (otherLevel) q.set('map', want);
          if (otherMode) q.set('mode', wantMode);
          // Leaving on purpose: the level load in flight is aborted with the
          // page, and its rejected fetch is not an error (map.html's first
          // `level.show`).
          room.leaving = true;
          location.replace(`${location.pathname}?${q}`);
          return;
        }
        // Joined mid-way through a round's end: its debriefing and countdown.
        if (room.roomClient.hello.round?.status === 'endGame') page.roundEndRow?.(room.roomClient.hello.round);
        // Joined in the pre-game: its clock is every player's wait (ROUND-14).
        if (room.roomClient.hello.round?.status === 'preGame') notePreGame(room.roomClient.hello.round.preGameIn);
        page.logToConsole(`room ${room.roomClient.hello.room} · ${room.roomClient.hello.level} · slot ${room.roomClient.slot}`);
        page.logToConsole(`you are on team ${room.roomClient.hello.team === 1 ? 'AXIS' : 'ALLIED'}`);
        // The join's own `joined the ... team` line (event 0x36 reaches the
        // player it is about too); a retail relay sends its own.
        if (!relayUrl) {
          const me = room.roomClient;
          page.comms?.onTeam?.({ id: me.slot, key: `slot:${me.slot}`, name: room.roomName,
                                 team: me.hello.team, local: true }, me.hello.team);
        }
        // The room names the team; the deploy screen rides it.
        page.setDeployTeam(room.roomClient.hello.team === 1 ? 1 : 2, false);
        // Not over a life the server already had and the page took up
        // (`resumeServerLife`): there is no spawn to choose.
        // A relay page's deploy screen is the loading screen's to open
        // (level-load.js `onReady`, behind the server's world dump): opened
        // here it came up under the loading picture, before the server could
        // spawn anyone (the owner's fall through the carrier, 2026-10-24).
        if (!relayUrl && !page.deployActive() && !(page.soldier && !page.soldierDead)) page.openDeploy();
      };
      ws.addEventListener('message', e => {
        // Binary frames only (see above); a string would be a server that is
        // not the room server, and is ignored rather than misparsed. The
        // relay is the exception: its feed is JSON text, one v5 record per
        // frame, so text is exactly what it is supposed to send.
        if (typeof e.data === 'string' && !relayUrl) return;
        // A row the page cannot take must not pass in silence: the rest of
        // its frame is lost with it. Said once every ten seconds, on screen.
        noteSpawnGroups(e.data);
        room.serverHeardAt = performance.now();
        try { room.roomClient?.handleMessage(e.data); } catch (err) {
          console.error('relay feed row failed', err);
          const at = performance.now();
          if (!(at < (room.feedErrorAt ?? -Infinity) + 10000)) {
            room.feedErrorAt = at;
            const line = `[net] a server row failed on this page: ${err?.message ?? err}`;
            page.logToConsole(line);
            page.comms?.chatLine?.(line, 0);
          }
        }
        settleJoinWaiters();
      });
      ws.addEventListener('error', e => {
        console.warn('room socket error', e.message ?? e);
        // The close that follows the error is the one that speaks.
      });
      ws.addEventListener('close', e => {
        // The room server's own close codes ride the wire as MSG_CLOSED rows
        // (netcode.js); a bare transport close is the silent-timeout law or a
        // network drop, and the console should say which side ended it.
        console.log('room socket closed', e.code, e.reason);
        // A join that never happened must say so: a missing room server
        // otherwise leaves a silently empty map. A deliberate teardown never
        // reaches the modal (the guard below reads the teardown flag).
        const failed = roomCode && !room.roomJoined && !room.roomTornDown;
        // A relay page is online, full stop: the relay IS the connection
        // to the server, so its socket closing is the game dropping, whether
        // the join ever happened or the relay died mid-round. Without the
        // modal the page blended back into single player and the player went
        // on walking a world no server was running (the owner's report,
        // 2026-10-18). Only a deliberate leave — a teardown, or the page
        // reloading itself onto the server's level — stays silent.
        const dropped = relayUrl && !room.roomTornDown && !room.leaving;
        const wasJoined = room.roomJoined;
        // A page still waiting for the server's level keeps waiting behind
        // the modal (RETRY reloads, PLAY SOLO lets it go).
        netTeardownRoom({ dropped });
        if (failed) {
          roomIssueShow(null,
            "CAN'T REACH THE ROOM SERVER\n"
            + 'Make sure it is running, then RETRY — or play solo.');
        } else if (dropped) {
          roomIssueShow(null, wasJoined
            ? 'THE RELAY CONNECTION DROPPED\n'
              + 'The game is offline. Start the relay again, then RETRY — or play solo.'
            : "CAN'T REACH THE RELAY\n"
              + 'Start it, then RETRY — or play solo.');
        }
      });
      // What the other players in the room are drawing: the clip family each
      // replica settled on, what its rig bound, and the speed that chose it.
      window.__remotes = () => room.roomRenderer?.debugSoldiers() ?? [];
      window.__netDiag = () => ({
        readyState: ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'][ws.readyState],
        clientState: room.roomClient?.state ?? null,
        hello: room.roomClient?.hello ?? null,
        // The room's running votes as this page has them (map, kick, team kick).
        votes: [0, 1, 2].map(kind => room.host?.running(kind) ?? null),
        captured: page.captured,
        lockHeld: page.lockHeld,
        pointerLock: document.pointerLockElement === page.renderer.domElement,
      });
      // Send the join when the socket is open (or now, if it already is) —
      // `send` before the handshake throws, and a silent drop would just look
      // like a server that never answered.
      const sendJoin = () => room.roomClient?.join({
        room: roomCode,
        name: room.roomName,
        // A relay join may name a side (`?team=`, 1 Axis 2 Allied); the
        // spawn itself is the deploy screen's (spawning.js sends the side, the
        // kit and the spawn group, and the relay turns them into the
        // engine's SetTeam, ChangeKit and SpawnRequest). The room path's join
        // is unchanged: a room's team is chosen in the spawn screen.
        team: relayUrl ? Number(page.params.get('team') ?? 0) : 0,
        // Create-on-join names the level the room was made on (rooms.mjs),
        // and the layer (`?mode=`); joining an existing room ignores both.
        level: page.params.get('map') || undefined,
        mode: page.params.get('mode') || undefined,
        // The host half: CREATE GAME's settings for a room this join makes,
        // the room's password, the admin's key, this browser's id.
        ...(relayUrl ? {} : joinExtras(hostStore, roomCode)),
      });
      // Heartbeat from the handshake on: the page's own level load starves
      // its main thread for seconds at a time (GLB parses), and the server's
      // silence window (rooms.mjs HEARTBEAT_TIMEOUT_MS) must not end a
      // connection whose join is still queued behind that burst.
      const startPing = () => {
        if (room.roomPingTimer !== null) clearInterval(room.roomPingTimer);
        room.roomPingTimer = setInterval(() => room.roomClient?.ping(), 4000);
      };
      // The player's name, for a relay that waits for it before it
      // connects (`--name-from-page`, features/game-profiles): the account's
      // active profile's, else this browser's, else null. Sent once a socket.
      const client = room.roomClient;
      const sendIdentity = () => {
        if (!relayUrl || !client?.identity) return;
        Promise.resolve(page.profileIdentity?.())
          .catch(() => null)
          .then(name => {
            if (room.roomClient !== client) return;
            console.log(`[net] identity for the relay: ${name ? JSON.stringify(name) : 'none'}`);
            client.identity(name ?? null);
          });
      };
      const onOpen = async () => {
        sendIdentity();
        if (browserPlayerName) {
          const name = await browserPlayerName.resolve({ forRoom: true });
          if (room.roomClient !== client || ws.readyState !== WebSocket.OPEN) return;
          nameInUse ??= name ?? 'Player';
        }
        startPing();
        sendJoin();
      };
      if (ws.readyState === WebSocket.OPEN) onOpen();
      else ws.addEventListener('open', onOpen);
      // Leave the server only when the page really goes: `pagehide`, not
      // `beforeunload`. Crouch is left Ctrl and reload is R, so a crouched
      // reload is the browser's Ctrl+R; mid-play page-input.js answers its
      // beforeunload with the "leave site?" prompt, and a player who stays
      // had already been taken off the server by a beforeunload teardown:
      // the leave sent, the socket closed, no modal, an empty field and
      // scoreboard (the owner's BF1942-AUSTRALIA run, 2026-10-24, right
      // after a kill with the No4).
      window.addEventListener('pagehide', () => netTeardownRoom());
      // The server-authority world, for a headless check: whether the mode
      // is on, and what the server's object table has standing on the field
      // (`server-entities.js`).
      /** Where a remote's drawn gun is, in the world: what his rounds and
       *  their flash should leave from. The eye is his head, and a round
       *  drawn there came out of his throat (live, 2026-10-17). */
      window.__remoteWeaponAt = slot => {
        const v = room.roomRenderer?.weaponAt?.(slot);
        return v ? { x: +v.x.toFixed(2), y: +v.y.toFixed(2), z: +v.z.toFixed(2) } : null;
      };
      /** The page's turret against the server's, per joint, in degrees. */
      window.__seatAim = () => room.seatAimDrift?.() ?? null;
      /** Shove the page's own turret `deg` degrees off where it is, for a
       *  headless check that the correction pulls it back to the server's
       *  angle. Returns the axis angles it moved, or null when the seat has
       *  no aim rig. */
      window.__nudgeSeatAim = (deg = 30) => {
        const occ = page.occupancy;
        const rig = occ?.turret ?? occ?.rigFor?.(occ?.activeSeatId ?? occ?.seatId) ?? null;
        if (!rig?.axes?.length) return null;
        const moved = rig.axes.map(a => { a.angle += deg; return { axis: a.axisName, angle: +a.angle.toFixed(2) }; });
        rig.apply?.();
        return moved;
      };
      window.__serverWorld = () => ({
        authority: !!room.serverAuthority,
        entities: room.serverEntities?.debug?.() ?? null,
      });
      // Sampling input must not bind every vehicle or read the skeleton of
      // every remote soldier on a crowded server.
      window.__netInputTrace = () => room.netAckTrace.map(({ seq, err, dy }) => ({ seq, err, dy }));
      window.__net = () => ({
        levelChanges: room.levelChanges ?? 0,
        // The remotes' drawn hit capsules, which the page's own hand-weapon
        // round is tested on (`netcode-render.js` `capsulesOf`): how many
        // each has and their materials, for a headless check.
        remoteCapsules: (room.roomClient?.remoteSlots?.() ?? []).map(slot => {
          const caps = room.roomRenderer?.capsulesOf?.(slot) ?? null;
          return { slot, capsules: caps?.length ?? 0, materials: caps ? [...new Set(caps.map(c => c.material))].sort() : [] };
        }),
        // The `gun` rows taken and how many changed the page's own magazine.
        gunRows: room.netGunRows ?? 0, gunFixes: room.netGunFixes ?? 0,
        // The hull guns lit and rounds drawn from `shot` rows (`net-server-rounds.js`).
        serverRounds: room.serverRounds?.debug() ?? null,
        // The server's hit marks taken (`hitMark` rows).
        hitMarks: room.netHitMarks ?? 0,
        // Whether the room flies its seat guns itself (HELLO's `rounds`).
        seatRoundsFromServer: !!room.roomClient?.hello?.rounds?.seats,
        // The input index the server runs this tick at, and the page's own
        // rounds' draws (input-index.js, ledger DEV-14).
        inputIndex: room.netTickIndex?.() ?? null,
        inputDraws: room.netInputDraws.slice(),
        connected: room.roomJoined,
        // Which mouse the page got (`page-input.js` `mouseReport`, published as
        // `window.__mouseReport`): the retail client reads a raw DirectInput
        // device, and a browser only matches it with a pointer lock granted for
        // `unadjustedMovement`. `locked` false or `raw` false is a panning
        // difference no look law can fix.
        mouse: (typeof window !== 'undefined' && typeof window.__mouseReport === 'function') ? window.__mouseReport() : null,
        slot: room.roomClient?.slot ?? null,
        level: room.roomClient?.hello?.level ?? null,
        remoteSlots: room.roomJoined ? room.roomClient.remoteSlots() : [],
        // Each remote slot's player name, as the roster has it.
        remoteNames: room.roomJoined ? Object.fromEntries(room.roomClient.remoteSlots().map(s => [s, room.roomClient.nameOf(s)])) : {},
        // `at` (performance.now()) reads the pose as drawn; without it, the newest sample.
        remote: (s, at) => room.roomJoined ? room.roomClient.remotePlayer(s, at ?? null) : null,
        snapCount: room.roomJoined ? room.roomClient.snapCount() : 0,
        feed: room.roomJoined ? [...room.roomClient.feed] : [],
        sent: room.roomJoined ? [...room.roomClient.sentActions] : [],
        // The authority's own row for this body, straight off the wire: what
        // the correction law measured against.
        self: room.roomJoined ? room.roomClient.selfPlayer() : null,
        // P4's correction ledger: what the last correction measured, how many
        // have run and how many of those had to be hard-set. A healthy room
        // walks with `hardCorrections` at 0 and `error` in centimetres.
        correction: room.netLastCorrection,
        corrections: room.netCorrectionCount,
        // Times the zoom latch took the server's word (keepZoomWithServer).
        zoomFixes: room.netZoomFixes ?? 0,
        hardCorrections: room.netHardCorrectionCount,
        motionReplays: room.netReplays, recoveries: room.netRecoveries,
        jumps: room.netJumps.map(({ at, ...rest }) => rest),
        trace: room.netAckTrace.map(({ at, view, body, twist, ...rest }) => ({ ...rest, tw: rest.tw })),
        // The driven hull against the server's (correctDrivenHull).
        hull: room.netHullCorrection ?? null,
        shotRows: room.netShotRows ?? 0,
        stabRows: room.netStabRows ?? 0, stabsDrawn: room.netStabsDrawn ?? 0,
        seatAdopted: room.netSeatAdopted ?? 0,
        seatRehosted: room.netSeatRehosted ?? 0, seatOnEntity: [...entityOccupied],
        // The seat's guns as the server has them, and the times the page's
        // took them (`correctSeatAmmo`).
        selfMags: room.roomJoined ? (room.roomClient.selfMags?.() ?? null) : null,
        seatAmmoFixes: room.netSeatAmmoFixes ?? 0,
        // Lives the server already had that this page took up (`server-life.js`).
        resumes: room.netServerResumes ?? 0,
        // The join (browser.md "The join"): the server's world dump is in, and
        // how many snapshots a body waited for the hull under it.
        worldReady: room.netWorldReady(),
        deckWaits: room.netDeckWaits ?? 0,
        // Acks whose height the page took (netcode-reconcile.js `yTolerance`).
        yTaken: room.netYTaken ?? 0,
        seatLeft: room.netSeatLeft ?? 0,
        // Seats the page left because the server destroyed the hull under it.
        seatGone: room.netSeatGone ?? 0,
        seatFollowed: room.netSeatFollowed ?? 0,
        // Room vehicles a remote occupies, whose parked copies are held hidden.
        remoteHeld: [...remoteHeld],
        adoptNote: room.netAdoptNote ?? null,
        rounds: remoteRounds?.debug() ?? null,
        // A relay's remote soldiers' round rows (`handRound`): received,
        // drawn, skipped (the shooter not standing or no weapon known), still
        // waiting, and how far past the round the drawn clock was at the last.
        handRounds: { rows: room.netHandRows ?? 0, drawn: room.netHandDrawn ?? 0, skipped: room.netHandSkipped ?? 0,
                      pending: handRounds?.pending() ?? 0, late: room.netHandLate ?? null },
        hullSnaps: room.netHullSnaps ?? 0,
        hullBad: room.netHullBad ?? 0,
        pending: room.netReconciler?.pending() ?? 0,
        // The room's hulls against the page's copies: the server's word
        // (`live`, its hit points) and whether the page stands the hull
        // (`level-statics.js` `vehicleSpawnActive`); null where the page
        // finds no copy of it.
        hulls: room.roomJoined ? [...room.roomClient.vehicles.values()].map(v => {
          const hull = pageHullOf(v);
          // Where the page looked for a copy it did not find: the node
          // index, and the pad's own record (its templates), if it has one.
          const record = v.pad != null ? page.vehiclePads?.pads?.find(r => r.index === v.pad) : null;
          const why = hull ? null : { node: v.node ?? null, record: record ? [...record.nodes.keys()] : null,
                                      levelNodes: hullIndex().byLevel.size };
          return { id: v.id, template: v.template, pad: v.pad ?? null, live: !!v.live, why,
                   // Another player holds it: its copy is stood down for the replica.
                   held: remoteHeld.has(v.id),
                   hp: v.hp ?? null, owner: hull?.owner ?? null,
                   page: hull ? page.vehiclePads.vehicleSpawnActive(hull.node) : null,
                   pageHp: hull ? page.vehicleDamage?.get(hull.owner)?.hitPoints ?? null : null };
        }) : [],
        ack: room.netReconciler?.lastAck() ?? 0,
        // The seated player's own turret against the server's (`seatAimDrift`).
        seatAim: page.occupancy ? seatAimDrift() : null,
        seatAimCorrection: room.netSeatAimCorrection ?? null,
        seatAimFixes: room.netSeatAimFixes ?? 0,
        sentSeq: room.roomJoined ? room.roomClient.sentSeq() : 0,
        // The relay's queue of this page's words, and the world clock's pace.
        inputQueue: room.netInputQueue ?? null,
        // The server's buffer of this page's words at the newest ack, the
        // ticks it ran none of them (summed), and the pacer's own state
        // (`paceToServer`): the backlog it steers on and its target.
        serverQueue: room.roomClient?.inputPath?.().rows.at(-1)?.sq ?? null,
        starved: room.roomClient?.inputPath?.().starved ?? null,
        pace: room.netPace ?? null,
        timeScale: page.world?.timeScale ?? 1,
        close: netTeardownRoom,
      });
      // A room vehicle's pose as the server has it, in the page's frame.
      // `at` (performance.now()) reads the pose as drawn; without it, the newest sample.
      // One relay row handed to the client as if the socket had (a
      // headless check of what the page does with a row the lab will not
      // produce on demand, a hull's hit points under the player).
      window.__relayRow = row => { if (relayUrl && room.roomClient) room.roomClient.handleMessage(JSON.stringify(row)); };
      window.__relayPose = (id, at) => (room.roomJoined ? room.roomClient.remoteVehicle(id, at ?? null) : null);
      // And the page's own copy of it (the parked hull it is bound to).
      window.__roomHullAt = id => {
        const hull = pageHullOf(room.roomClient?.vehicles.get(id));
        if (!hull) return null;
        hull.node.updateWorldMatrix(true, false);
        const e = hull.node.matrixWorld.elements;
        return { x: e[12], y: e[13], z: e[14], owner: hull.owner, visible: hull.node.visible };
      };
      // The E-key seat toggle, exposed the way __deploy and __keys are: the
      // smoke drives this instead of a pointer-lock keypress.
      window.__seatToggle = () => {
        if (room.requestSeatToggle()) return;
        if (page.optPilot.checked && page.occupancy) page.exitSeat();
        else if (page.optOnFoot.checked && page.soldier && page.captured && page.nearEntry) page.enterVehicle(page.nearEntry);
      };
      window.__seat = () => ({
        pilot: page.optPilot.checked,
        onboard: !!page.occupancy,
        vehicle: page.occupancy?.root?.userData?.control ?? null,
        seat: page.occupancy ? page.occupancy.order.indexOf(page.occupancy.activeSeatId) : null,
      });
    } catch (err) {
      console.warn('room unavailable', err);
      room.roomClient = null;
      // A relay page has no solo to fall back into on its own: say so.
      if (relayUrl) {
        roomIssueShow(null, "CAN'T REACH THE RELAY\nStart it, then RETRY — or play solo.");
        return;
      }
      page.logToConsole('multiplayer unavailable — playing solo');
    }
  }

  if (roomCode || relayUrl) joinRoom();


  /** The hand weapon whose magazine change the room was last told of. */
  let reloadTold = null;

  /** The local soldier's magazine change, to the room once as it starts
   *  (`hand-fire.js` `startReload` sets the weapon's `reload` clock, by key or
   *  on a dry magazine), named by its weapon so the others can play its Reload
   *  slot at him (`server/room-control.mjs` `onReload`). */
  function tellReload() {
    const hw = page.handWeapon;
    const changing = !!hw && hw.reload > 0 && !page.soldierDead;
    if (changing && reloadTold !== hw) {
      reloadTold = hw;
      if (hw.name) netSendAction({ type: 'reload', weapon: hw.name });
    } else if (!changing && reloadTold === hw) {
      reloadTold = null;
    }
  }

  /** The room's wire, right on the sim core's edge, once a frame after the
   *  world has stepped: `ticks` input words owed, then the remotes drawn. */
  /** The one-shot buttons: a press is an edge the server must see, not a
   *  level it can read again next word (`netcode.js` encodeInput). Held axes
   *  and the trigger are levels and need no carrying. */
  // Only what `encodeInput` carries AS an edge: the kit press and the jump.
  // The stances are levels in the page's word (`prone`, `crouch` are the
  // stance itself, re-sent every word) and need no carrying; the reload and
  // the stab are messages of their own (`tellReload`, `tellStab`).
  // `altFire` on foot is the right button's press (page-input.js
  // `wireAltFire`): a zoom toggle spent on a frame that ran no tick must
  // still reach the server, or its soldier and the page disagree on the zoom.
  // `firePress` is a semi-auto click (local-player.js), the same story.
  const ONE_SHOT_BITS = ['jump', 'altFire', 'firePress'];
  let pendingPress = {};

  /**
   * Keep this page's words from standing in front of the server's tick.
   *
   * The page makes one word a world tick on its own clock and the server runs
   * one a tick on its own (D-3), so any backlog a word meets -- a hitch's
   * catch-up words in the relay's queue, words standing in the server's
   * buffer since the join -- stays for good, each word a tick of latency on
   * every shot and every acknowledgement. `input-pace.js` steers the world's
   * clock a few percent from the shortest wait the acks report (relay
   * `ld`), so the latest word still makes its tick by a few ms and no word
   * waits a tick more. `&inputPace=queue` is the law before 2026-10-24 (3%
   * slow while the relay's own queue held two or more); `&inputPace=off`
   * runs the clock at 1.
   */
  const paceMode = page.params.get('inputPace') || 'lead';
  const pacer = createInputPacer();
  const PACE_SLOW = 0.97;
  let paceCallAt = null;
  function paceToServer(dt) {
    const world = page.world;
    if (!world || !relayUrl) return;
    // This frame's length on the wall clock: map.html clamps `dt` to 0.1 s,
    // and a page under 10 fps owes the server the rest (input-pace.js).
    const at = performance.now();
    const wallMs = paceCallAt === null ? (dt ?? 0) * 1000 : at - paceCallAt;
    paceCallAt = at;
    const client = room.roomJoined ? room.roomClient : null;
    const q = client?.inputQueue?.();
    room.netInputQueue = Number.isInteger(q) ? q : null;
    if (paceMode === 'off' || !client) { world.timeScale = 1; world.inputFeed = null; return; }
    if (paceMode === 'queue') {
      world.inputFeed = null;
      if (!Number.isInteger(q)) world.timeScale = 1;
      else if (q >= 2) world.timeScale = PACE_SLOW;
      else if (q === 0) world.timeScale = 1;
      return;
    }
    // The next frame's feed (world.js `inputFeed`): the time the clamp cut
    // off this frame carried in, and a stall cut to what the margin covers,
    // the server having run its ticks without this page's words already.
    const path = client.inputPath?.();
    world.timeScale = pacer.update({ rows: path?.rows ?? [], now: at, frameMs: (dt ?? 0) * 1000, wallMs,
                                     hitch: !!world.lastFeed?.hitch });
    world.inputFeed = pacer.feed();
    room.netPace = pacer.state();
  }

  /** The zoom latch kept to the server's soldier. The page zooms on the
   *  right button's press and the server on that press's AltFire bit
   *  (page-input.js `wireAltFire`); a press one side refuses and the other
   *  takes (a reload, a draw) would leave them apart for good, and a server
   *  soldier zoomed or not turns by zoomFov or 1 against the page's other
   *  (ledger ZOOM-4). Each ack says whether the server's soldier is zoomed
   *  (the state bits' 0x20, net-relay.js `selfZoom`); a disagreement that
   *  outlasts a round trip with margin is the server's word. */
  const ZOOM_SETTLE_MS = 500;
  let zoomApartSince = null;
  function keepZoomWithServer(now) {
    const hw = page.handWeapon;
    const server = room.roomClient?.selfZoom?.() ?? null;
    if (!relayUrl || !hw?.data?.zoom?.toggle || server === null || page.soldierDead) { zoomApartSince = null; return; }
    if (server === (!!hw.zoomed && !(hw.rezoom > 0))) { zoomApartSince = null; return; }
    if (zoomApartSince === null) { zoomApartSince = now; return; }
    if (now - zoomApartSince < ZOOM_SETTLE_MS) return;
    hw.zoomed = server;
    hw.rezoom = 0;
    zoomApartSince = null;
    room.netZoomFixes = (room.netZoomFixes ?? 0) + 1;
  }

  /** The item in hand kept to the server's soldier, as the zoom is. The page
   *  raises an item on its own press and the server on that press's
   *  MenuSelect bit; a press one side refuses and the other takes leaves them
   *  holding different items for good. A number key pressed in the round
   *  trip after leaving a vehicle is the one that bit: the page still had
   *  him seated, the server already had him on foot and raised his
   *  grenades, and the page fired its Panzerschreck while the server threw
   *  them, the second at his own feet (Liberation of Caen, 2026-11-19, a
   *  235 ms server). The server's `item` (net-relay.js `selfItem`) is its
   *  word once it has run the page's last item press (`lastItemPressSeq`,
   *  so a switch of the page's own still on its way is never undone,
   *  whatever the server's distance) and the two have stayed apart a
   *  while after it. */
  const ITEM_SETTLE_MS = 300;
  let itemApartSince = null;
  let lastItemPressSeq = 0;

  function resetPrediction(resetPace = true) {
    room.netReconciler?.reset();
    room.netHullRoot = null;
    seatMismatchSince = 0;
    hullGuard.reset();
    hullLedger.reset();
    hullTickOfSeq.clear();
    aimLedger.reset();
    aimLedgerRig = null;
    pendingPress = {};
    lastItemPressSeq = 0;
    itemApartSince = zoomApartSince = null;
    if (resetPace) { pacer.reset(); paceCallAt = null; }
    page.snapPresentation?.();
    netTickPoses.length = 0;
  }

  // Read just the model's metadata. No additional scene, textures or animations
  // are needed to interpret counts for an item the soldier has yet to raise.
  const syncKit = createKitSync(page, async name => {
    const res = await fetchFirst(weaponUrls(page.MODELS_BASE, name, page.bust()));
    if (!res) return null;
    const doc = glbJson(await res.arrayBuffer());
    if (!doc) return null;
    const data = doc.extras?.weapon ?? doc.scenes?.[doc.scene ?? 0]?.extras?.weapon;
    return data?.magazine ?? {};
  });

  function keepItemWithServer(now) {
    const server = room.roomClient?.selfItem?.() ?? null;
    const held = page.handSlot ?? null;
    if (!relayUrl || server === null || held === null || page.soldierDead || !page.optOnFoot?.checked) { itemApartSince = null; return; }
    if (server === held) { itemApartSince = null; return; }
    if ((room.roomClient?.ackedSeq?.() ?? 0) < lastItemPressSeq) { itemApartSince = null; return; }
    if (itemApartSince === null) { itemApartSince = now; return; }
    if (now - itemApartSince < ITEM_SETTLE_MS) return;
    itemApartSince = null;
    if (page.adoptServerItem?.(server)) room.netItemFixes = (room.netItemFixes ?? 0) + 1;
  }

  // `look` is the pair the local world turned by; `wire` the device's axis
  // before the zoom factor (local-player.js `sampleInput`). A real server
  // applies the zoom to the record it receives (BFSoldier::handlePlayerInput
  // 0x08275bf2, ledger ZOOM-4), so the relay is sent `wire`: sent `look`,
  // a zoomed No4's turns reached the server at 0.4 of what the page drew. The
  // room server's world turns by the pair as the page's does, with no zoom
  // state of its own, so it keeps `look`.
  room.sendTickInputs = (ticks, input, look, dt, wire = look) => {
    if (relayUrl && Number.isFinite(wire?.x) && Number.isFinite(wire?.y)) look = wire;
    if (relayUrl && room.roomJoined) {
      if (pendingPress.altFire || input?.altFire) zoomApartSince = null;
      else keepZoomWithServer(performance.now());
      if (page.soldier && !page.soldierDead && !page.occupancy && page.optOnFoot?.checked) {
        syncKit(room.roomClient?.selfKitAmmo?.(), performance.now());
      }
      keepItemWithServer(performance.now());
      if (!page.soldierDead && !page.occupancy && typeof input?.lieLevel === 'boolean') {
        const prone = room.roomClient.selfProne?.(input.lieLevel);
        if (typeof prone === 'boolean' && input.prone !== prone) page.adoptProne?.(prone);
      }
    }
    paceToServer(dt);
    // Cheap and idempotent: the world is rebuilt at every level load, and
    // this is the one call the page makes every frame with a world up.
    if (noPredict) hookServerBodyIntoTick(page.world);
    if (awaitingServerSpawn && performance.now() - serverSpawnAskedAt > SPAWN_REASK_MS) {
      serverSpawnAskedAt = performance.now();
      if (page.reaskServerSpawn?.()) page.logToConsole?.('deploy: asking the server for a spawn again');
    }
    // The room's wire, right on the sim core's edge: one input word per tick
    // the world consumed (the engine's one-buffered-input-per-tick law — the
    // same input this page just handed the local sim; an unticked frame sends
    // nothing). A frame longer than 33 ms ran several local ticks against this
    // word (world.js `#consume`), so it owes the server that many: one word a
    // frame would leave the authority's catch-up ticks on its zeroed idle word,
    // which is a held trigger released every frame below 30 fps. Then the
    // renderer draws the server-confirmed remotes after the local world's
    // readbacks.
    if (room.roomJoined && input) {
      // A non-repetitive press rides the next word that actually goes out.
      // `frameInput` drains the page's one-shot presses every RENDERED frame
      // (local-player.js `menu: page.takeMenuPress()`), but a word only
      // reaches the wire on a frame that ran a sim tick. The world ticks at
      // 30 Hz and the page paints at the display rate, so at 60 fps half of
      // every MenuSelect, Reload, Lie, jump and Drop was consumed into a
      // frame that sent nothing -- and the page acts on its own press at
      // once, so it switched weapon and the server did not. Live, 2026-10-17:
      // the owner knifed a man and every stab came out of his main gun. The
      // headless pilot runs at 1-3 fps, where `ticks` is never 0, which is
      // why no harness run ever saw it.
      if (!ticks) {
        if (input.menu) pendingPress.menu = input.menu;
        for (const k of ONE_SHOT_BITS) if (input[k]) pendingPress[k] = true;
      } else if (pendingPress.menu || ONE_SHOT_BITS.some(k => pendingPress[k])) {
        input = { ...input };
        if (!input.menu && pendingPress.menu) input.menu = pendingPress.menu;
        for (const k of ONE_SHOT_BITS) if (pendingPress[k]) input[k] = true;
        pendingPress = {};
      }
      // The ledger's tail holds this frame's ticks (capturePresentationTick
      // pushed one triple each); each word is recorded against the pose of the
      // tick it belongs to, so the authority's `ack` lands on the right one.
      // TICK_POSE numbers a tick: the soldier's x, y, z and facing, the
      // driven hull's position and quaternion (capturePresentationTick).
      const P = room.netTickPoses;
      const owed = Math.min(ticks, Math.floor(P.length / TICK_POSE));
      const base = P.length - owed * TICK_POSE;
      for (let i = 0; i < ticks; i++) {
        const seq = room.roomClient.sendInput(input, look);
        // The word that carries an item press (keepItemWithServer).
        if (seq && input.menu) lastItemPressSeq = seq;
        // This frame's ticks are the world's last `ticks`, one word each.
        if (seq && page.world) inputIndex.noteSent(page.world.ticks - ticks + 1 + i, seq);
        // How long this word's tick had been due when its frame ran it: the
        // clock's leftover after the frame plus the ticks after it
        // (input-pace.js `noteWord`, the margin the pacer holds).
        if (seq && relayUrl && page.world?.clock) {
          const c = page.world.clock;
          pacer.noteWord(seq, (c.accumulator + (ticks - 1 - i) * c.dt) * 1000);
        }
        const at = base + i * TICK_POSE;
        if (seq && i < owed) {
          room.netReconciler?.recordTick(seq, P[at], P[at + 1], P[at + 2], P[at + 3], P[at + 11],
            Number.isFinite(P[at + 19]) ? { twist: P[at + 19], d: P[at + 20], moving: P[at + 21] === 1 } : null, P[at + 31]);
          if (Number.isFinite(P[at + 4])) {
            recordHullTick(seq, P, at + 4, at + 12);
            // This frame's ticks are the drive's last `ticks`, one each.
            const drive = page.occupancy?.drive;
            if (Number.isInteger(drive?.tickId)) {
              hullTickOfSeq.set(seq, drive.tickId - (ticks - 1 - i));
              if (hullTickOfSeq.size > 256) hullTickOfSeq.delete(hullTickOfSeq.keys().next().value);
            }
          }
          recordSeatAimTick(seq, P, at + 15);
        }
      }
    }
    // The ledger is per frame: whatever this frame's ticks produced has either
    // been recorded against a seq or belongs to a frame that sent nothing.
    if (room.netTickPoses.length) room.netTickPoses.length = 0;
    room.syncHulls();
    if (room.roomJoined) { tellReload(); tellStab(); }
    if (room.roomJoined && room.roomRenderer) {
      const drawAt = performance.now();
      room.serverEntities?.prepareDeck?.(room.roomClient, drawAt, page.soldierDead ? null : page.soldier?.body);
      room.roomRenderer.update(dt, room.roomClient, drawAt);
      room.serverEntities?.sync(room.roomClient, drawAt);
      // The deck points ride the server's ships, not the stood-down copies.
      const groups = room.serverSpawnGroups;
      if (groups?.entries && !groups.live && page.extras) groups.realign();
      if (room.serverEntities) page.followServerCarriers?.();
      room.serverRounds?.update(room.roomClient, drawAt);
    }
  };

  Object.assign(room, {
    netSeatRow,
    netSendAction,
    netTeardownRoom,
    netTickPoses,
    netVehicleIdFor,
  });
  return room;
}
