// Headless checks of the owner's "Negative" hold (not the engine's: retail's
// AI subscribes nothing to RADIO_LOCAL_NEGATIVE): viewer/bot-radio.js
// `negativeTargets` / `negativeHolds`, bot-referee.js `radioMessage` and
// `vehicleTick`, bot.js `_holdForNegative`, bot-mount.js `exec*Vehicle`.
// Prints one JSON object; `tests/test_bot_negative.py` reads it.

import { RM, NEGATIVE_HOLD_SECONDS, AI_RADIO_RANGE, negativeHolds, negativeTargets, createAIRadio }
  from '../viewer/bot-radio.js';
import { createBotReferee } from '../viewer/bot-referee.js';
import { BotController } from '../viewer/bot.js';
import { execEnterVehicle, execExitVehicle, execSwitchSeat } from '../viewer/bot-mount.js';

const out = { constants: { id: RM.LocalNegative, seconds: NEGATIVE_HOLD_SECONDS, range: AI_RADIO_RANGE } };

// --- who is held ---------------------------------------------------------------------
{
  const mk = (playerId, team, position, dead = false) => ({ playerId, team, position, dead });
  const bots = [
    mk('at70', 1, [70, 0, 0]), mk('at70_01', 1, [70.01, 0, 0]), mk('near', 1, [3, 0, 4]), mk('high', 1, [0, 70, 0]),
    mk('enemy', 2, [10, 0, 0]), mk('dead', 1, [10, 0, 0], true), mk('speaker', 1, [0, 0, 0]), mk('nowhere', 1, null),
  ];
  const ids = o => negativeTargets(bots, o).map(b => b.playerId);
  out.targets = {
    held: ids({ team: 1, speakerId: 'speaker', at: [0, 0, 0] }),
    noSpeakerId: ids({ team: 1, at: [0, 0, 0] }),
    otherSide: ids({ team: 2, speakerId: 'human', at: [0, 0, 0] }),
    noPosition: ids({ team: 1, speakerId: 'speaker' }),
    // Measured to the speaker's `at`, not to the origin.
    shifted: ids({ team: 1, speakerId: 'speaker', at: [140, 0, 0] }),
  };
  const bot = { holdUntil: 10 };
  out.holds = { before: negativeHolds(bot, 9.99), at: negativeHolds(bot, 10), after: negativeHolds(bot, 10.01),
                never: negativeHolds({}, 0), none: negativeHolds(null, 0) };
}

// --- the referee stamps the hold -------------------------------------------------------
{
  const dead = new Set(['d']);
  const referee = createBotReferee({ world: () => ({ armorOf: id => ({ destroyed: dead.has(id) }) }) });
  const mk = (playerId, team, position) => ({ playerId, team, position, getPosition: () => position, holdUntil: -Infinity });
  referee.bots = [mk('a', 1, [10, 0, 0]), mk('far', 1, [80, 0, 0]), mk('enemy', 2, [10, 0, 0]), mk('d', 1, [10, 0, 0]),
                  mk('speaker', 1, [0, 0, 0])];
  const holds = () => Object.fromEntries(referee.bots.map(b => [b.playerId, b.holdUntil]));
  referee.clock = 10;
  referee.radioMessage(RM.LocalNegative, { team: 1, speakerId: 'speaker', at: [0, 0, 0] });
  out.referee = { first: holds() };
  // A repeat restarts the 1.5 s from the new time.
  referee.clock = 11;
  referee.radioMessage(RM.LocalNegative, { team: 1, speakerId: 'speaker', at: [0, 0, 0] });
  out.referee.repeat = holds();
  // A repeat inside the hold is `now + 1.5`, not the old end plus 1.5.
  referee.clock = 11.4;
  referee.radioMessage(RM.LocalNegative, { team: 1, speakerId: 'speaker', at: [0, 0, 0] });
  out.referee.repeatInside = holds().a;
  // Team radio's Negative (id 2) and a team broadcast of 32 hold nobody.
  for (const b of referee.bots) b.holdUntil = -Infinity;
  referee.radioMessage(2, { team: 1, speakerId: 'speaker', at: [0, 0, 0], broadcast: true });
  referee.radioMessage(2, { team: 1, speakerId: 'speaker', at: [0, 0, 0] });
  referee.radioMessage(RM.LocalNegative, { team: 1, speakerId: 'speaker', at: [0, 0, 0], broadcast: true });
  out.referee.notHeld = holds();
  // Not in the AIRadio store, whatever subscribed.
  out.referee.stored = referee.radio.strength('a', RM.LocalNegative);
  out.referee.subscribed = referee.radio.subscriptions.has(RM.LocalNegative);
  out.referee.otherMessage = (() => {
    for (const b of referee.bots) b.holdUntil = -Infinity;
    referee.radioMessage(RM.BailOut, { team: 1, speakerId: 'speaker', at: [0, 0, 0] });
    return holds().a;
  })();
  // A standalone store ignores it too.
  const radio = createAIRadio();
  radio.send(RM.LocalNegative, { team: 1, at: [0, 0, 0], bots: [{ playerId: 'a', team: 1, position: [1, 0, 0] }] });
  out.referee.storeAlone = radio.strength('a', RM.LocalNegative);
}

// --- what the held body does ------------------------------------------------------------
{
  const hold = (bot, now = 5) => BotController.prototype._holdForNegative.call(bot, now);
  const body = (vehicle, extra = {}) => ({
    holdUntil: 6.5, moveForward: 1, moveStrafe: -1, jumpRequest: true, vehicle,
    _vehicleForward: () => [0, 1], ...extra,
  });
  const drive = (vx, vz) => ({ state: { velocity: { x: vx, y: 0, z: vz } } });
  const res = b => ({ forward: b.moveForward, strafe: b.moveStrafe, jump: b.jumpRequest });
  const run = (vehicle, now, extra) => { const b = body(vehicle, extra); hold(b, now); return res(b); };
  out.body = {
    foot: run(null, 5),
    notHeld: run(null, 6.5),
    groundFast: run({ kind: 'tank', drives: true, drive: drive(0, 6) }, 5),
    groundBack: run({ kind: 'ground', drives: true, drive: drive(0, -6) }, 5),
    groundSlow: run({ kind: 'ground', drives: true, drive: drive(0, 0.5) }, 5),
    groundAt1: run({ kind: 'ground', drives: true, drive: drive(0, 1) }, 5),
    boat: run({ kind: 'ship', drives: true, drive: drive(0, 4) }, 5),
    noState: run({ kind: 'ground', drives: true, drive: {} }, 5),
    gunner: run({ kind: 'ground', drives: false, drive: drive(0, 6) }, 5),
    shipGun: run({ kind: 'ship', drives: false }, 5),
    air: run({ kind: 'air', drives: true, drive: drive(0, 50) }, 5, { _airborne: true }),
    airGunner: run({ kind: 'air', drives: false }, 5),
    heldVehicleNotHeld: run({ kind: 'ground', drives: true, drive: drive(0, 6) }, 7),
  };
}

// --- no Use while held ------------------------------------------------------------------
{
  const cand = { id: 'v:s', vehicleId: 'v', seatId: 's', pos: [1, 0, 0], seatPos: [1, 0, 0], noPathfinding: false };
  const foot = (now, holdUntil) => ({ _now: now, holdUntil, vehicle: null, position: [0, 0, 0], vehicleCandidates: [cand],
                                      enterRequest: null, _changeChase: null });
  const seated = (now, holdUntil) => ({ _now: now, holdUntil, vehicle: { seatId: 'a' }, exitRequest: false, switchRequest: null });
  const enter = (now, holdUntil) => { const b = foot(now, holdUntil); const done = execEnterVehicle(b, { vehicleId: 'v:s', seatId: 's' }); return { done, request: b.enterRequest }; };
  const exit = (now, holdUntil) => { const b = seated(now, holdUntil); const done = execExitVehicle(b); return { done, request: b.exitRequest }; };
  const swap = (now, holdUntil) => { const b = seated(now, holdUntil); const done = execSwitchSeat(b, { vehicleId: 'v', seatId: 'b' }); return { done, request: b.switchRequest }; };
  out.use = {
    enterHeld: enter(5, 6.5), enterFree: enter(7, 6.5),
    exitHeld: exit(5, 6.5), exitFree: exit(7, 6.5),
    swapHeld: swap(5, 6.5), swapFree: swap(7, 6.5),
  };
  // The referee's own pass over a request already made: it waits for the hold's end.
  const mkRef = () => {
    const entered = [], left = [];
    const u = { tick() {}, candidates: () => [{ id: 'v:s', vehicleId: 'v', seatId: 's' }], destroyed: () => false };
    const referee = createBotReferee({ world: () => ({}), units: u });
    referee.enterVehicle = (bot, c) => { entered.push(bot.playerId); return true; };
    referee.leaveVehicle = bot => { left.push(bot.playerId); };
    return { referee, entered, left };
  };
  {
    const { referee, entered } = mkRef();
    const bot = { playerId: 'a', vehicle: null, enterRequest: { vehicleId: 'v:s' }, holdUntil: 6.5 };
    referee.bots = [bot];
    referee.clock = 5;
    referee.vehicleTick();
    const during = [entered.length, !!bot.enterRequest];
    referee.clock = 7;
    referee.vehicleTick();
    out.use.refereeEnter = { during, after: [entered.length, !!bot.enterRequest] };
  }
  {
    const { referee, left } = mkRef();
    const bot = { playerId: 'a', vehicle: { vehicleId: 'v' }, exitRequest: true, holdUntil: 6.5 };
    referee.bots = [bot];
    referee.clock = 5;
    referee.vehicleTick();
    const during = [left.length, bot.exitRequest];
    referee.clock = 7;
    referee.vehicleTick();
    out.use.refereeExit = { during, after: [left.length, bot.exitRequest] };
  }
}

process.stdout.write(JSON.stringify(out));
