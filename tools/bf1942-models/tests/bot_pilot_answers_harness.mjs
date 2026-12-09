// Headless checks of the owner's grounded-pilot rules (B77; not the engine's): viewer/bot.js `_holdForNegative` for a
// pilot on the ground, and bot-mount.js `pilotAnswersHuman` (a seat request or a heard "Bail out!" gets a grounded pilot
// out at once). On Kursk the Yak-9's pilot rolled on with the player at its door: its take-off MoveTo scored in the
// hundreds, far above the Change a request raises. Prints one JSON object; `tests/test_bot_pilot_answers.py` reads it.

import { RM } from '../viewer/bot-radio.js';
import { BotController } from '../viewer/bot.js';
import { pilotAnswersHuman, SEAT_REQUEST_SECONDS } from '../viewer/bot-mount.js';

const out = { requestSeconds: SEAT_REQUEST_SECONDS };

// --- Negative on a pilot ---------------------------------------------------------------------------------------
{
  const hold = (bot, now = 5) => BotController.prototype._holdForNegative.call(bot, now);
  const stick = { power: 1, throttle: 1, rudder: 0.4, roll: -0.3, pitch: 0.2 };
  // `revs` is the throttle engine's signed revs (aircraft.js `rotorEngine.revs`: ahead +, astern -); null: no engine.
  const plane = (speed, revs) => ({ kind: 'air', drives: true,
    drive: { state: { velocity: { x: 0, y: 0, z: speed } }, ...(revs === null ? {} : { rotorEngine: { revs } }) } });
  const run = (speed, revs, extra = {}, now = 5) => {
    const b = { holdUntil: 6.5, moveForward: 0, moveStrafe: 0, jumpRequest: false, _airInput: { ...stick },
                vehicle: plane(speed, revs), _vehicleForward: () => [0, 1], _airborne: false, ...extra };
    hold(b, now);
    return b._airInput;
  };
  out.hold = {
    rolling: run(12, 0.5),
    astern: run(-3, -0.3),
    tracking: run(8, -0.4),
    backsOff: run(2, -0.4),
    nearIdle: run(0.5, 0.02),
    noEngine: run(4, null),
    airborne: run(60, 0.9, { _airborne: true }),
    notHeld: run(12, 0.5, {}, 7),
    gunner: run(12, 0.5, { vehicle: { kind: 'air', drives: false } }),
  };
  // The hold is renewed while the plane rolls or its engine pulls, up to 10 s after the shout (`holdFrom`).
  const until = (speed, revs, holdFrom, now) => {
    const b = { holdUntil: 6.5, holdFrom, _airInput: { ...stick }, _vehicleForward: () => [0, 1], _airborne: false,
                vehicle: plane(speed, revs) };
    hold(b, now);
    return b.holdUntil;
  };
  out.renew = {
    rolling: until(8, 0, 5, 6), spinning: until(0.5, 0.3, 5, 6), stopped: until(0.5, 0.01, 5, 6),
    pastTen: until(8, 0, -4.5, 6), noShoutTime: until(8, 0, undefined, 6),
  };
}

// --- a grounded pilot answers a human --------------------------------------------------------------------------
{
  const pilot = (extra = {}, strengths = {}) => ({
    playerId: 'b1', holdUntil: -Infinity, exitRequest: false, _airborne: false,
    vehicle: { kind: 'air', drives: true, id: 'yak:root', vehicleId: 'yak' },
    seatRequest: null, position: [10, 3, 10], navGrid: null, vehicleCandidates: [],
    radio: { strength: (id, msg) => (id === 'b1' ? strengths[msg] ?? 0 : 0) },
    world: { collider: { surfaceHeight: () => 0 } },
    ...extra,
  });
  const ask = (bot, now = 5) => ({ asked: pilotAnswersHuman(bot, now), exit: bot.exitRequest });
  out.answer = {
    request: ask(pilot({ seatRequest: { id: 'yak:root', at: 4.9 } })),
    requestAgeZero: ask(pilot({ seatRequest: { id: 'yak:root', at: 5 } })),
    requestStale: ask(pilot({ seatRequest: { id: 'yak:root', at: 5 - SEAT_REQUEST_SECONDS } })),
    requestOtherSeat: ask(pilot({ seatRequest: { id: 'other:root', at: 4.9 } })),
    bailOut: ask(pilot({}, { [RM.BailOut]: 0.4 })),
    getIn: ask(pilot({}, { [RM.GetIn]: 0.8 })),
    nothing: ask(pilot()),
    airborne: ask(pilot({ _airborne: true, seatRequest: { id: 'yak:root', at: 4.9 } })),
    high: ask(pilot({ position: [10, 6, 10], seatRequest: { id: 'yak:root', at: 4.9 } })),
    belowSix: ask(pilot({ position: [10, 5.99, 10], seatRequest: { id: 'yak:root', at: 4.9 } })),
    noGround: ask(pilot({ world: { collider: {} }, seatRequest: { id: 'yak:root', at: 4.9 } })),
    negativeHeld: ask(pilot({ holdUntil: 6.5, seatRequest: { id: 'yak:root', at: 4.9 } })),
    gunner: ask(pilot({ vehicle: { kind: 'air', drives: false, id: 'b17:s2', vehicleId: 'b17' }, seatRequest: { id: 'b17:s2', at: 4.9 } })),
    tank: ask(pilot({ vehicle: { kind: 'tank', drives: true, id: 't:root', vehicleId: 't' }, seatRequest: { id: 't:root', at: 4.9 } })),
    onFoot: ask(pilot({ vehicle: null })),
  };
}

process.stdout.write(JSON.stringify(out));
