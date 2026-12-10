// The round cam (features/replay-creator-view): the camera riding behind a
// round in flight, from the muzzle to whatever it hits, the way Sniper
// Elite's kill cam does -- in slow motion, set by the round's own speed, so a
// rifle bullet and a bazooka rocket cross the screen at about the same pace.
//
// What is chased is the page's own round: a recorded shot goes through the
// page's guns (replay.js `fireShot`), which fly it, test it against the
// level, the hulls and the bodies, and end it where it strikes. The round is
// found as it appears, by its muzzle and its direction against the recorded
// shot's (`claim`), so it flies, hits and stops where the drawn round does.
// A round the server flies (a grenade, recorded as an object of its own,
// replay-props.js) is chased along the recording instead.
//
// Armed with a recorded shot before it is fired (the dossier's bullet cam,
// the Next round key), the camera waits over the shooter's shoulder looking
// down the line he is about to fire along, and the clock slows as the trigger
// comes: the replay knows the future.
//
// A rig of replay-camera.js (`setRig`): it places the camera while it has
// something to chase, and hands back when it is done. It owns the replay's
// speed while it runs and gives it back as it found it.
//
// Where the camera stands is the shot style's (replay-shotstyle.js): behind
// the round (chase), in front of it swinging round (Chase 360), alongside it,
// beside the man it kills looking back, or a camera the creator placed. A
// knife's swing has nothing in flight: it is shot as a slow orbit round the
// two men, whatever the style, unless the creator placed the camera. A knife
// thrown (Secret Weapons' commando and elite knives) flies, and the
// recording carries it as an object of its own, so it is ridden like a
// grenade (`knifeThrowOf`).

import * as THREE from 'three';
import {
  controlledAt, isReplicated, knifeThrowOf, lifeAt, meleeShot, positionAt, rootOf, thrownLifeOf,
} from './replay-recording.js';

export { knifeThrowOf, meleeShot, thrownLifeOf };
import { hullRadius } from './replay-camera.js';
import { whereIs } from './replay-battles.js';
import { CHARACTER_HEIGHT } from './soldier-pose.js';
import { holdYaw, isMelee, orbitYaw, styleOf } from './replay-shotstyle.js';
import { flightAt, flightHeading } from './replay-flights.js';
import { weaponSpeedOf } from './replay-weapon-speed.js';

/** Where a drawn server flight (replay-flights.js) is at `t`, and its
 *  heading, into `pos` and `dir` (THREE vectors); false when there is none. */
function flightPose(flight, t, pos, dir) {
  if (!flight?.drawn) return false;
  const p = flightAt(flight, Math.min(Math.max(t, flight.created), flight.destroyed));
  if (!p) return false;
  pos.set(p[0], p[1], p[2]);
  if (dir && !flightHeading(flight, Math.min(t, flight.destroyed - 1e-3), dir)) dir.set(0, 0, -1);
  return true;
}

/**
 * Bullet time. A round whose target is known (the man it killed) takes
 * `flight` seconds of real time to reach him, however far and fast: a sniper's
 * round over 340 m at the game's 2,000 m/s and a sub-machine gun's over 20 m
 * both land in about that long. One with no known end crosses the screen at
 * `pace` metres a second instead. Off, the clock is left alone.
 */
export const BULLET_TIME = Object.freeze({
  off: null,
  subtle: Object.freeze({ pace: 90, flight: 1 }),
  strong: Object.freeze({ pace: 40, flight: 2.5 }),
  extreme: Object.freeze({ pace: 16, flight: 5 }),
});
const SLOW_MIN = 0.004;
/** Real seconds a chase with no known end runs at most before it lets go. */
const CHASE_MAX_REAL = 7;
/** Seconds of recording before an armed shot over which the clock slows, and
 *  the over-the-shoulder shot starts this long before it. */
const RAMP_LEAD = 0.45;
const SETUP_LEAD = 2.5;
/** Real seconds: the clock's easing toward its target, and the camera's
 *  glide from one shot into the next. */
const CLOCK_EASE = 0.12;
const GLIDE = 0.22;
/** A new round is the armed shot's when it leaves within MATCH_DIST metres of
 *  the recorded muzzle (a first person's leaves his eye) along a direction
 *  within about 5.7 degrees of the recorded one. */
const MATCH_DOT = 0.995;
const MATCH_DIST = 4;
/** Seconds of recording after an armed shot with no round of its own: it was
 *  never drawn (its shooter out of the recording's range), and the camera
 *  stops waiting. */
const GIVE_UP = 0.6;
/** The hold on the impact: real seconds at least, the clock's pace through it,
 *  and how long past a known kill it lasts, seconds of recording, so the man
 *  is seen to fall. */
const HOLD_REAL = 1.4;
const HOLD_SPEED = 0.35;
const HOLD_PAST_KILL = 0.9;
const HOLD_MAX_REAL = 4;
/** The hold draws back this far behind the hit and this far up, over this
 *  many real seconds. */
const PULL_DIST = 4.5;
/** The hold on a hull, in its bounding radii, and the real seconds it takes
 *  to draw back: from 4.5 m a Stuka's fireball and wreck filled the frame for
 *  a second and a half and the kill could not be seen (2026-11-03). */
const HULL_PULL = Object.freeze({ back: 2.6, up: 0.8, time: 0.45 });
/** The hold on a hull runs longer and faster than on a man, so the wreck is
 *  seen going down (the owner, 2026-11-03: "a vehicle on vehicle kill should
 *  show the wreckage fall"): at least `real` seconds, at most `max`, the clock
 *  at `speed`. It follows the hull as drawn, not the point the round struck:
 *  a Stuka flies on after it is killed. */
const HULL_HOLD = Object.freeze({ real: 3.5, max: 5, speed: 0.6 });

/**
 * A kill shot's round lands on its victim as he dies (the owner, 2026-11-04:
 * men "die prior to the bullet cam arriving", hulls explode "too early, or
 * too late", and a close round "goes past their tail"). The recorded shot is
 * 0-0.3 s before the death while its round needs 0.1-0.7 s to get there, and
 * its recorded line passes 2-5 m off him as often as not. So the shot is held
 * back from the replay's own firing (`holdShot`) and fired at the death less
 * its flight (`fireAt`), and its round is aimed, every frame, at where he is
 * at the death, its drop allowed for, arriving at it (`landAt`). Only rounds
 * the page flies (a tracer or a shell); not more than LANDING.shift seconds
 * either way, and a server's flown shell, a rocket or a grenade never.
 *
 * A bomb (2026-11-09) is released where and when the recording has it, out
 * of the plane, and steered in its fall to land at the death: it is not held
 * back (`fireAt` is absent), only its arrival is set. Left to the page's
 * physics it struck 0.1 s of the round early with bullet time and up to
 * 0.4 s late when the replay's clock was put forward under it, which at 1/4
 * moved the explosion on a creator's beat by over a second of video.
 */
export const LANDING = Object.freeze({ shift: 1.5, least: 0.01, gravity: 9.81 });
/** Seconds of the round a dropped bomb may take to fall and still be steered
 *  onto its death: shorter is a drop the page cannot have seen leave. */
export const BOMB_FALL = Object.freeze({ least: 0.2, most: 8 });

/** When `kill`'s round should leave and land: `{ fireAt, landAt }`, or null
 *  for a shot it is not done for. `flight` is the round's seconds to him at
 *  its speed. */
export function landingOf(f, kill, flight) {
  if (!f || !kill || !Number.isFinite(f.t) || !Number.isFinite(kill.t) || !(flight >= 0)) return null;
  if (f.flight?.drawn || isMelee(f.weapon)) return null;
  const kind = kindOfWeapon(f.weapon);
  if (kind === 'bomb') {
    const fall = kill.t - f.t;
    return fall >= BOMB_FALL.least && fall <= BOMB_FALL.most ? { landAt: kill.t } : null;
  }
  if (kind !== 'tracer' && kind !== 'shell') return null;
  const landAt = kill.t;
  const fireAt = landAt - flight;
  if (Math.abs(fireAt - f.t) > LANDING.shift) return null;
  return { fireAt, landAt };
}

/** The velocity that carries a round at `from` to `to` in `left` seconds
 *  under `gy` m/s^2 of drop, into `out`. */
export function landingVelocity(from, to, left, gy, out) {
  out.copy(to).sub(from).divideScalar(left);
  out.y += 0.5 * gy * left;
  return out;
}

/** The hull `kill`'s victim was in just before it: its life, or null for a
 *  man on foot. */
export function victimHullLife(rec, kill) {
  if (!kill || kill.victim === null || kill.victim === undefined) return null;
  const t = kill.t - 0.2;
  const life = rootOf(rec, controlledAt(rec, kill.victim, t), t, kill.victim)?.life;
  return life && !life.soldier && !life.camera ? life : null;
}
const PULL_UP = 1.3;
const PULL_BACK = 0.9;
/** A round that kills nobody (their next round, a thrown knife into a bank)
 *  has no man to frame, and a thrown knife is gone as it strikes: its hold
 *  draws back this many times further, so where it landed is seen rather
 *  than the patch of ground it hit. */
const MISS_PULL = 2;
/** A bomb is seen falling onto what it kills (the owner, 2026-11-04, on
 *  skandia's 109 on Battleaxe: "way too tight on the victim, so it doesn't
 *  capture the epic bomb sent by the pilot. We need to zoom out"; the chase
 *  rode it 5 m behind into the blast, and the hold drew back 9 m into the
 *  fireball). The chase follows it until it is `stand` metres from the man it
 *  kills; there the camera stands, at least `stand` from him and `up` over
 *  him, and turns over `turn` real seconds to look `look` of the way from the
 *  bomb to him, so both are in the frame as it falls away. The hold stays
 *  there, looking at the wreck. */
const DROP = Object.freeze({ stand: 40, up: 15, look: 0.6, turn: 0.5 });
/** Estimated speeds, metres a second, before a round exists to measure. */
const SPEED_GUESS = [
  [/bazooka|panzers?c?hreck|piat|rocket/i, 50],
  [/grenade/i, 18],
  // A thrown knife leaves at 30 m/s (`CommandoKnife`, `EliteKnife`: their
  // `velocity 30`). A swing never flies, so it never asks (`heavyRound`).
  [/knife/i, 30],
  [/bomb/i, 60],
  [/barrel|cannon|howitzer|mortar|artillery/i, 320],
];
const BULLET_GUESS = 650;

/** How the camera sits behind each kind of round: back along its path, up
 *  and to the side, metres, and how far ahead of it the camera looks. */
/** Metres the camera keeps above ground and water: less than the orbit's. */
const CLEARANCE = 0.15;
/** A seat is within SEAT_REACH hull radii (at least SEAT_REACH_MIN m) of the
 *  hull's origin; farther is a bad box, not a seat (`seatPointOf`). */
const SEAT_REACH = 1.5;
const SEAT_REACH_MIN = 2;
const _meshBox = new THREE.Box3();

/** The box round what `root` draws, into `box`: its visible meshes alone.
 *  `Box3.setFromObject` takes every geometry whatever its visibility, and a
 *  FHSW tank carries its gun's pooled rounds 19 m under it and its bullet
 *  catchers 40 m under, hidden; their box put a tank's driver 20 m under
 *  the tank (Manchuria, 2026-11-10). Empty when nothing is drawn. */
function drawnBox(root, box) {
  box.makeEmpty();
  root.traverse(obj => {
    if (!obj.isMesh || !obj.geometry || !obj.visible) return;
    if (!obj.geometry.boundingBox) obj.geometry.computeBoundingBox();
    _meshBox.copy(obj.geometry.boundingBox).applyMatrix4(obj.matrixWorld);
    box.union(_meshBox);
  });
  return box;
}
/** A soldier's round leaves his eye (ledger XHIT-18), inside his drawn body,
 *  and a hull gun's need not leave its barrel as drawn (Bocage's MG 42 nest:
 *  0.36 m off it, its gunner's camera 2.3 m back); the bullet the round cam
 *  draws leaves the drawn muzzle and joins the round's own line over its
 *  first MUZZLE_BLEND metres (half the way to the man it kills when that is
 *  nearer), so where it strikes does not move. A muzzle further than MUZZLE_MAX from where the
 *  round started is not that gun's. */
const MUZZLE_BLEND = 20;
const MUZZLE_MAX = 3;
/** The shot before the trigger: over his right shoulder, looking down the
 *  line he fires along. */
const SHOULDER = { back: 2.4, up: 0.45, side: 0.6, ahead: 40 };
const RIGS = {
  tracer: { back: 0.55, up: 0.085, side: 0.07, ahead: 8, near: 0.1 },
  rocket: { back: 2.6, up: 0.55, side: 0.35, ahead: 14 },
  shell: { back: 2.2, up: 0.45, side: 0.3, ahead: 14 },
  bomb: { back: 5, up: 1.4, side: 0.8, ahead: 18 },
  thrown: { back: 1.8, up: 0.5, side: 0.3, ahead: 6 },
};
/** Side-on: abreast of the round, a little behind it, looking just ahead of
 *  it; and abreast of the shooter before he fires. */
const SIDE_RIGS = {
  tracer: { back: 0.15, up: 0.05, side: 0.7, ahead: 0.25, near: 0.1 },
  rocket: { back: 0.6, up: 0.4, side: 3, ahead: 1.2 },
  shell: { back: 0.6, up: 0.4, side: 3, ahead: 1.2 },
  bomb: { back: 1.5, up: 1, side: 7, ahead: 3 },
  thrown: { back: 0.4, up: 0.4, side: 2.4, ahead: 0.8 },
};
const SIDE_SHOULDER = { back: 0.3, up: 0.25, side: 3.2, ahead: 1.5 };
/** The same two shots of a man in a hull, in its bounding radii and round
 *  the hull as drawn: a soldier's 2.4 m back from a Sherman's muzzle is
 *  inside its mantlet, and the shot before the trigger was a wall of armour
 *  (2026-11-02). Behind and above it, the gun's line ahead; beside it. */
const HULL_SHOULDER = { back: 1.7, up: 0.6, side: 0.2, ahead: 10 };
const HULL_SIDE_SHOULDER = { back: 0.2, up: 0.45, side: 1.9, ahead: 0.5 };
/** From the victim: beyond him along the round's line, to his side, a little
 *  up, metres. */
const REVERSE = { back: 2.2, side: 0.9, up: 0.35 };
/** The orbit holds (Chase 360 and a knife's kill): real seconds the half
 *  turn takes, and how far from what it circles, metres. */
const ORBIT_HOLD = 2.2;
const ORBIT_DIST = 4.5;
const MELEE_DIST = 3.2;
/** The clock through a knife's swing under bullet time. */
const MELEE_SPEED = 0.35;
/** Real seconds a placed camera's turn toward what it follows takes. */
const AIM_EASE = 0.1;

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _vb = new THREE.Vector3();
const _vo = new THREE.Vector3();
const _vp = new THREE.Vector3();
const _vl = new THREE.Vector3();
const _vn = new THREE.Vector3();
const _vc = new THREE.Vector3();
const _qs = new THREE.Quaternion();
const _vs = new THREE.Vector3();
const _vs2 = new THREE.Vector3();
const _box = new THREE.Box3();
const _vh = new THREE.Vector3();
const _vd = new THREE.Vector3();
/** A kill round's aim point stays this far over the water, metres. */
const WATER_CLEAR = 0.5;
const FORWARD = new THREE.Vector3(0, 0, -1);

const scaleRig = (rig, r) => ({ back: rig.back * r, up: rig.up * r, side: rig.side * r, ahead: rig.ahead * r });
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smooth = (a, b, x) => {
  const k = clamp((x - a) / (b - a), 0, 1);
  return k * k * (3 - 2 * k);
};

/** A recorded shot's muzzle and direction in the view's frame (BF1942's with
 *  z negated), into `pos` and `dir` (unit); false for a shot with no
 *  direction. */
/** Metres a second under which a hull is standing still: its heading says
 *  nothing, and the camera waits on the line of fire. */
export const HEADING_MIN_SPEED = 2;

/**
 * Which way a camera waiting on a shooter in a hull faces at `t`, into `out`:
 * the hull's own heading (`heading`, unit, or null standing still) until
 * SETUP_LEAD before the shot at `shotT`, eased onto the line of fire
 * (`shot`, unit) as the shot comes. The line of fire alone is right for a man
 * on foot, who faces it; a plane flies its own way for the seconds before a
 * bomb leaves, and "behind it on the line of fire" stood the camera in front
 * of the Mustang on Bocage for half a minute (2026-11-09: "it frames the
 * Mustang using chase front").
 */
export function waitingDir(shot, heading, t, shotT, out) {
  if (!heading) return out.copy(shot);
  const k = smooth(shotT - SETUP_LEAD, shotT, t);
  out.copy(heading).lerp(shot, k);
  if (out.lengthSq() < 1e-6) return out.copy(shot);
  return out.normalize();
}

export function shotRay(f, pos, dir) {
  if (!Array.isArray(f?.pos) || !Array.isArray(f?.dir)) return false;
  pos.set(f.pos[0], f.pos[1], -f.pos[2]);
  dir.set(f.dir[0], f.dir[1], -f.dir[2]);
  const n = dir.length();
  if (!(n > 1e-6) || !Number.isFinite(n)) return false;
  dir.divideScalar(n);
  return Number.isFinite(pos.x + pos.y + pos.z);
}

/** Where the chased bullet is drawn, into `out`: the round at `pos`, moved
 *  by the muzzle's `offset` from where the round started (`start`), the
 *  move closing to nothing over the first MUZZLE_BLEND metres (or half of
 *  `victimDist`). */
export function drawnRoundAt(pos, start, offset, victimDist, out) {
  out.copy(pos);
  if (!offset) return out;
  const blend = victimDist > 0 ? Math.min(MUZZLE_BLEND, victimDist * 0.5) : MUZZLE_BLEND;
  const k = 1 - smooth(0, blend, pos.distanceTo(start));
  return k > 0 ? out.addScaledVector(offset, k) : out;
}

/** The clock's own numbers, for a model of it that lays a clip out in the
 *  seconds it plays (replay-clipclock.js). */
export const BULLET_CLOCK = Object.freeze({
  rampLead: RAMP_LEAD, holdReal: HOLD_REAL, holdSpeed: HOLD_SPEED, holdPastKill: HOLD_PAST_KILL,
  hullHoldReal: HULL_HOLD.real, hullHoldMax: HULL_HOLD.max, hullHoldSpeed: HULL_HOLD.speed,
  holdMaxReal: HOLD_MAX_REAL, orbitHold: ORBIT_HOLD, meleeSpeed: MELEE_SPEED, clockEase: CLOCK_EASE, slowMin: SLOW_MIN,
});

/** Where a take's bullet time slows the clip, seconds of the round: from
 *  RAMP_LEAD before shot `f` until HOLD_PAST_KILL after its kill (or the
 *  shot), the stretch the clip strip's speed lane draws as automatic. */
export function bulletTimeSpan(f, kill = null) {
  if (!Number.isFinite(f?.t)) return null;
  const end = Number.isFinite(kill?.t) ? Math.max(kill.t, f.t) : f.t;
  return { t0: f.t - RAMP_LEAD, t1: end + HOLD_PAST_KILL };
}

/** A round's speed guessed from its weapon's name, metres a second. */
export function guessSpeed(weapon) {
  const name = String(weapon ?? '');
  for (const [re, speed] of SPEED_GUESS) if (re.test(name)) return speed;
  // A name nothing above knows, but the tree's weapon table does as a gun
  // whose round bursts: the Natter's rockets (replay-weapon-speed.js).
  return weaponSpeedOf(name) ?? BULLET_GUESS;
}

/** The replay's clock for a round at `speed` m/s under bullet time `preset`
 *  (BULLET_TIME): its `flight` over `distance` metres when the distance is
 *  known, else its `pace`; 1 when bullet time is off. */
export function slowFor(speed, preset, distance = null) {
  if (!preset || !(speed > 0)) return 1;
  const k = distance > 0 && preset.flight > 0 ? distance / speed / preset.flight : preset.pace / speed;
  return clamp(k, SLOW_MIN, 1);
}

/** Index of the first of `fires` (time order) at or after `t`. */
export function firstFireAt(fires, t) {
  let lo = 0;
  let hi = fires.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (fires[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** `pid`'s next round from `t` on (a round the page flies or the recording
 *  carries, not a v3 press), or null; `pid` null takes anybody's. */
export function nextShotOf(rec, pid, t, { heavy = false } = {}) {
  const fires = rec.fires ?? [];
  for (let i = firstFireAt(fires, t); i < fires.length; i++) {
    const f = fires[i];
    if (pid !== null && pid !== undefined && f.pid !== pid) continue;
    if (f.press || f.feedOnly || !Array.isArray(f.dir)) continue;
    if (heavy && !heavyRound(f.weapon) && !knifeThrowOf(rec, f)) continue;
    return f;
  }
  return null;
}

/**
 * Whether a weapon sends one round at a time, slow enough to watch: a
 * bazooka, a tank's gun, a bomb, a grenade -- whatever SPEED_GUESS knows by
 * name. A machine gun's rounds are not: they leave in bursts along one line
 * and most of them hit nothing, so riding one at random shows nothing. The
 * round cam's own slow motion is set the same way, from the round's speed.
 */
export function heavyRound(weapon) {
  return !isMelee(weapon) && guessSpeed(weapon) < BULLET_GUESS;
}

/** When a thrown round's recorded flight (`thrownLifeOf`) ends, seconds of
 *  the round: the end of the stretch the server sent it for, from the throw
 *  (a pooled round is replicated only while it flies, and goes when it
 *  strikes: `dieAfterColl`). */
export function thrownEnd(thrown) {
  const life = thrown?.life;
  if (!life) return null;
  const span = (life.replicated ?? []).find(([from, to]) => thrown.from >= from - 1e-3 && thrown.from < to);
  return Math.min(span ? span[1] : life.destroyed, life.destroyed);
}

/** What kind of round a weapon sends, by its name, for a round laid out
 *  without the page's own (`modelAt`). */
export function kindOfWeapon(weapon) {
  const name = String(weapon ?? '');
  if (/bazooka|panzers?c?hreck|piat|rocket/i.test(name)) return 'rocket';
  if (/grenade/i.test(name)) return 'thrown';
  if (/bomb/i.test(name)) return 'bomb';
  if (/barrel|cannon|howitzer|mortar|artillery/i.test(name)) return 'shell';
  // An explosive gun the name does not give away (`weaponSpeedOf`): a slow
  // one is a rocket, a fast one a shell.
  const known = weaponSpeedOf(name);
  if (known) return known <= 250 ? 'rocket' : 'shell';
  return 'tracer';
}

/** What kind of round a live object of the page's guns is, for the rig. */
function kindOfLive(obj, inTracers) {
  if (inTracers) return 'tracer';
  if (obj.body || obj.fuse) return 'thrown';
  // The bazooka's round flies as a shell (a 50 m/s one): its template says
  // it is a rocket.
  const tmpl = obj.group?.stats?.projectile?.template ?? obj.group?.name ?? '';
  if (obj.kind === 'rocket' || /bazooka|panzers?c?hreck|piat|rocket/i.test(tmpl)) return 'rocket';
  if (/bomb/i.test(tmpl)) return 'bomb';
  return 'shell';
}

/**
 * The round cam. `hooks` are the creator's: `follow(pid)` hands the view to
 * a man after the hit, `free(pos, quat)` leaves a free camera where the chase
 * ended, and `changed()` says the state moved (the plate over the view).
 */
export class RoundCam {
  constructor(player, hooks = {}) {
    this.player = player;
    this.hooks = hooks;
    // The tree's weapon table is fetched on first ask; its explosive guns
    // teach `guessSpeed` (replay-weapon-speed.js).
    player.hud?.weaponTable?.();
    this.state = 'idle';           // idle | armed | flying | impact
    this.bulletTime = BULLET_TIME.strong;
    this.afterHit = 'victim';      // victim | shooter | stay
    // The hold on the hit, over the module's defaults: { real, speed, max,
    // pastKill, hullReal, hullMax, hullSpeed } (any of them). The Shorts
    // runner holds shorter and less slowed (the owner, 2026-11-09: "we're
    // slowing down too much in the slow mo"); the studio keeps the defaults.
    this.hold = null;
    // Seconds before an armed shot from which the camera is placed on it
    // (SETUP_LEAD when null): the take on its own waits on the orbit until
    // then. The Shorts runner places a Short's from its first frame.
    this.setupLead = null;
    this.style = 'chase';          // replay-shotstyle.js SHOT_STYLES
    this.angle = null;             // the placed camera: { pos, look, aim } (replay-shotstyle.js `angleOf`)
    this.target = null;            // { f, pid, kill, victim, weapon, obj, list, kind, life, label }
    this.born = new WeakMap();     // a live round -> the recording time it was first seen at
    this.lastT = null;
    this.savedSpeed = null;
    this.orbit = { yaw: 0, pitch: 0, dist: 1 };
    this.pos = new THREE.Vector3();
    this.drawPos = new THREE.Vector3();   // where the chased bullet is drawn (`drawn`)
    this.dir = new THREE.Vector3(0, 0, -1);
    this.speed = 0;
    this.shotPos = new THREE.Vector3();
    this.shotDir = new THREE.Vector3(0, 0, -1);
    this.camPos = new THREE.Vector3();
    this.camLook = new THREE.Vector3();
    this.from = { pos: new THREE.Vector3(), look: new THREE.Vector3(), w: 0 };
    this.impact = null;            // { at, cam, cams, real, t }
    this.hero = null;
    // A shot on the clip strip places the camera in its own style for a frame
    // (`placeAs`, replay-camtrack.js CutRig); the take's own style still sets
    // the hold's length. Where each style last had the camera in flight, so
    // its hold draws back from there.
    this.styleNow = null;
    this.flyCam = {};
    this.holdTurns = null;
  }

  get active() {
    return this.state !== 'idle';
  }

  get guns() {
    return this.player.ctx.guns ?? null;
  }

  // --- starting and stopping -------------------------------------------------------

  /** Chase the round of recorded shot `f`, fired or yet to be. `kill` is the
   *  kill it made, when it made one: the hold waits for the man to fall. */
  arm(f, { kill = null, again = false } = {}) {
    this.player.hud?.weaponTable?.();
    if (!shotRay(f, this.shotPos, this.shotDir)) return false;
    // Armed `again` (the clip looping round to its start): the swing of the
    // camera the creator dragged in is kept, and there is no glide in from
    // wherever the last take left the camera.
    const orbit = again ? { ...this.orbit } : null;
    this.begin({
      f, pid: f.pid, kill, victim: kill?.victim ?? null, weapon: f.weapon, obj: null, list: null,
      kind: null, life: null, thrown: null, victimAt: null, victimDist: null, melee: meleeShot(this.player.rec, f),
    }, 'armed');
    if (orbit) {
      this.orbit = orbit;
      this.from.w = 0;
    }
    this.aimVictim();
    this.planLanding();
    this.primeSeen();
    return true;
  }

  /** The armed kill shot's landing (`landingOf`): its shot held back from the
   *  replay's own firing, to be fired at `fireAt`. */
  planLanding() {
    const target = this.target;
    if (!target?.kill || !target.victimAt || !this.player.holdShot) return;
    const plan = landingOf(target.f, target.kill, target.victimDist / guessSpeed(target.weapon));
    if (!plan) return;
    target.landAt = plan.landAt;
    // A bomb leaves as recorded: only its landing is set.
    if (plan.fireAt === undefined) return;
    target.fireAt = plan.fireAt;
    target.fired = false;
    this.player.holdShot(target.f);
  }

  /** The armed shot's time of leaving: its landing's, else the recorded. */
  leaves(target = this.target) {
    return target?.fireAt ?? target?.f?.t;
  }

  /** Chase a round already in flight: `obj` of the page's `guns.tracers` or
   *  `guns.projectiles` (a click on it), fired by recorded shot `f` when that
   *  is known, which killed `kill` when it did. */
  chaseObject(obj, f = null, { kill = null } = {}) {
    const guns = this.guns;
    if (!guns || !obj) return false;
    const list = guns.tracers.includes(obj) ? guns.tracers : guns.projectiles.includes(obj) ? guns.projectiles : null;
    if (!list) return false;
    const known = Boolean(f) && shotRay(f, this.shotPos, this.shotDir);
    if (!known && obj.origin) this.shotPos.fromArray(obj.origin);
    this.begin({
      f, pid: f?.pid ?? null, kill: known ? kill : null, victim: known ? kill?.victim ?? null : null, weapon: f?.weapon ?? null,
      obj, list, kind: kindOfLive(obj, list === guns.tracers), life: null, thrown: null, victimAt: null, victimDist: null,
    }, 'flying');
    if (known) this.aimVictim();
    if (known) this.target.muzzleOff = this.muzzleOffset(this.target);
    this.readLive();
    return true;
  }

  /** Chase a round the recording carries as an object of its own, already in
   *  the air: a server flight drawn by replay-flights.js (a Natter's rocket, a
   *  flak shell), or a grenade, rifle grenade or thrown knife the server flies
   *  (`life` of `rec.lives`). `f` is the shot that fired it when known, which
   *  killed `kill` when it did. The clicked round has no page object, so this
   *  is the recorded path ridden to where it ended, as a kill shot's is. */
  chaseLife(life, f = null, { kill = null, flight = false } = {}) {
    if (!life) return false;
    const t = this.player.time;
    const known = Boolean(f) && shotRay(f, this.shotPos, this.shotDir);
    if (!known) {
      const from = positionAt(life, Math.max(life.created, t - 0.5));
      if (!from) return false;
      this.shotPos.set(from[0], from[1], -from[2]);
    }
    const weapon = f?.weapon ?? null;
    const kind = flight ? (kindOfWeapon(weapon) === 'tracer' ? 'shell' : kindOfWeapon(weapon)) : 'thrown';
    this.begin({
      f, pid: f?.pid ?? null, kill: known ? kill : null, victim: known ? kill?.victim ?? null : null, weapon,
      obj: null, list: null, kind, life, flight, thrown: null, victimAt: null, victimDist: null,
    }, 'flying');
    if (known) this.aimVictim();
    if (!this.readLive(t)) {
      // Already spent at this instant: nothing to ride.
      this.stop(false);
      return false;
    }
    this.hooks.changed?.();
    return true;
  }

  /** The drawn muzzle's offset from where the target's round started (the
   *  page's round's own origin, else the recorded eye), for a bullet the
   *  round cam draws itself (a rocket or shell is the page's own body on the
   *  round's line), or null. Keeps that start as `target.launchAt`. */
  muzzleOffset(target) {
    const f = target?.f;
    if (!f || target.kind !== 'tracer') return null;
    const m = this.player.shotMuzzles?.get(f);
    if (!m) return null;
    const o = target.obj?.origin;
    const start = Array.isArray(o) && o.every(Number.isFinite) ? new THREE.Vector3(o[0], o[1], o[2]) : this.shotPos.clone();
    const off = new THREE.Vector3(m[0] - start.x, m[1] - start.y, m[2] - start.z);
    if (!(off.length() <= MUZZLE_MAX)) return null;
    target.launchAt = start;
    return off;
  }

  /** Where the chased round is drawn now: on its line, out of the muzzle. */
  drawn() {
    const target = this.target;
    return drawnRoundAt(this.pos, target?.launchAt ?? this.shotPos, target?.muzzleOff ?? null, target?.victimDist ?? null, this.drawPos);
  }

  begin(target, state) {
    this.releaseTarget();
    const cam = this.player.ctx.camera;
    this.from.pos.copy(cam.position);
    this.from.look.set(0, 0, -20).applyQuaternion(cam.quaternion).add(cam.position);
    this.from.w = 1;
    if (this.savedSpeed === null) this.savedSpeed = this.player.speed;
    this.target = target;
    this.state = state;
    this.impact = null;
    this.flyCam = {};
    this.drop = null;
    this.orbit = { yaw: 0, pitch: 0, dist: 1 };
    this.aimAt = null;
    this.lastT = this.player.time;
    this.player.camera.setRig(this);
    this.hooks.changed?.();
  }

  /**
   * Where the man the shot killed was when it killed him, a little over his
   * origin, and how far that is from the muzzle: the chase ends there. The
   * page flies its own round, which need not strike his drawn body (a sniper's
   * over 340 m flew on past him); the recording says it killed him.
   */
  aimVictim() {
    const target = this.target;
    const kill = target.kill;
    if (!kill || kill.victim === null || kill.victim === undefined) return;
    const w = whereIs(this.player.rec, kill.victim, kill.t - 0.05, this.player.kills ?? this.player.rec.kills);
    if (!w.pos) return;
    // A man on foot is placed at his feet; the rounds point 0.3 m over his
    // origin, a metre up (replay-dossier.js `aimPointOf`). A man in a hull,
    // at his seat (`seatPointOf`).
    const lift = (w.state === 'foot' ? CHARACTER_HEIGHT : 0) + 0.3;
    target.victimAt = new THREE.Vector3(w.pos[0], w.pos[1] + lift, w.pos[2]);
    if (w.state === 'vehicle') this.seatPointOf(w, target.victimAt);
    // Never under the water: steered at a point below the surface the round
    // meets it first and stops short (a 428 m K98 kill of a PT boat's driver
    // on Midway, 2026-11-09: the Elco's origin is 1.9 m under the water, and
    // the round fell in 20 m short of the boat).
    const water = this.player.ctx?.waterLevel?.();
    if (Number.isFinite(water) && target.victimAt.y < water + WATER_CLEAR) target.victimAt.y = water + WATER_CLEAR;
    target.victimDist = target.victimAt.distanceTo(this.shotPos);
  }

  /**
   * Where a man in a hull sits, at the hull's recorded place `w.pos` (in
   * `out`): his seat's node as the drawn hull carries it, or, for the seat
   * that is the hull itself (a driver's, whose node is the hull's origin,
   * at a boat's waterline), the middle of the drawn hull. Offsets are taken
   * from the hull as drawn now and moved to where the recording has it at the
   * kill. Unchanged when the hull is not drawn.
   */
  seatPointOf(w, out) {
    const hull = w.life ? this.player.hulls?.get(w.life) : null;
    const root = hull?.root;
    if (!root) return out;
    root.updateWorldMatrix(true, true);
    const origin = root.getWorldPosition(_vs);
    if (!Number.isFinite(origin.x)) return out;
    const occ = hull.occupancy;
    const id = occ?.order?.[w.seat ?? 0];
    const node = id && id !== occ.rootId ? occ.survey?.seats?.get(id)?.node : null;
    const at = node ? node.getWorldPosition(_vs2) : drawnBox(root, _box).getCenter(_vs2);
    if (!Number.isFinite(at.x)) return out;
    const off = at.sub(origin);
    // A seat farther from the hull's origin than the hull is big is not his
    // seat: the middle of a drawn FHSW tank's box came out 12-19 m under the
    // hull (Manchuria, 2026-11-10, a Ho-I and a Ho-Chi), and every shell
    // steered at it ran under the ground for its last 100 m, the camera on
    // its tail. Then he sits over the origin, a little up.
    const r = hullRadius(hull);
    if (!(off.length() <= Math.max(r, SEAT_REACH_MIN) * SEAT_REACH)) off.set(0, Math.min(r, 3) * 0.4, 0);
    return out.set(w.pos[0], w.pos[1], w.pos[2]).add(off);
  }

  /** Every round flying now is older than the one awaited. */
  primeSeen() {
    const guns = this.guns;
    if (!guns) return;
    for (const list of [guns.tracers, guns.projectiles]) {
      for (const obj of list) if (!this.born.has(obj)) this.born.set(obj, -Infinity);
    }
  }

  /** Stop chasing, the clock given back; `handBack` false leaves the camera
   *  where the mode puts it. */
  stop(handBack = true) {
    if (this.state === 'idle') return;
    const target = this.target;
    const endedAt = this.state;
    if (target?.fireAt !== undefined && !target.fired) this.player.releaseShot?.(target.f);
    this.releaseTarget();
    this.state = 'idle';
    this.target = null;
    this.impact = null;
    if (this.player.camera.rig === this) this.player.camera.setRig(null);
    if (this.savedSpeed !== null) this.player.speed = this.savedSpeed;
    this.savedSpeed = null;
    if (this.hero) this.hero.visible = false;
    if (handBack && target && (endedAt === 'impact' || endedAt === 'flying')) this.handBack(target);
    this.hooks.changed?.();
  }

  /** The chased tracer's streak back as it was (hidden while chased: its
   *  50 m would run through the camera). */
  releaseTarget() {
    const t = this.target;
    if (t?.obj && t.hidMesh && t.list?.includes(t.obj)) t.obj.mesh.visible = true;
    if (t) t.hidMesh = false;
  }

  /** After the hit: the man it killed, its shooter, or a free camera left
   *  where the chase ended. */
  handBack(target) {
    const cam = this.player.ctx.camera;
    // A camera the creator placed stays where he put it.
    if (this.shotStyle() === 'fixed') {
      this.hooks.free?.(cam.position, cam.quaternion);
      return;
    }
    const pid = this.afterHit === 'victim' ? target.victim ?? target.pid
      : this.afterHit === 'shooter' ? target.pid : null;
    if (pid !== null && pid !== undefined) this.hooks.follow?.(pid, cam.position);
    else this.hooks.free?.(cam.position, cam.quaternion);
  }

  // --- per frame -----------------------------------------------------------------------

  /**
   * Before the camera is placed (the creator's `lead`): a seek, the round
   * awaited found as it appears, the one chased followed or ended, the clock.
   * `dt` is the page's real frame time.
   */
  step(t, dt) {
    if (this.state === 'idle') return;
    const jumped = this.lastT !== null && (t < this.lastT - 1e-6 || t - this.lastT > 1.2);
    if (jumped && this.state !== 'armed') {
      // A seek clears every round in the air: nothing is left to chase.
      this.stop(false);
      return;
    }
    const prev = jumped ? t : this.lastT ?? t;
    this.lastT = t;
    this.from.w *= Math.exp(-Math.max(0, dt) / GLIDE);
    const target = this.target;
    if (this.state === 'armed') {
      const f = target.f;
      if (jumped && t > f.t) {
        // Taken past the shot by hand: nothing to wait for, nothing missed.
        this.stop(false);
        return;
      }
      if (t > Math.max(f.t, this.leaves()) + GIVE_UP) {
        this.stop(false);
        this.hooks.missed?.(target);
        return;
      }
      if (target.melee) {
        // Nothing flies: the swing lands at the shot, and the hold is the
        // shot of it. The page's own knife round is never claimed (it would
        // be drawn as a bullet).
        if (t >= f.t) this.startMelee(t);
        else {
          const k = smooth(f.t - RAMP_LEAD, f.t, t);
          this.easeClock(this.savedSpeed + (Math.min(this.savedSpeed, MELEE_SPEED) - this.savedSpeed) * k, dt);
          return;
        }
      } else {
        this.tagBorn(prev);
        if (target.fireAt !== undefined && !target.fired && t >= target.fireAt) {
          // The held shot, fired now: its round is born at the landing's time.
          target.fired = true;
          this.player.fireHeld?.(target.f);
          this.tagBorn(target.fireAt);
        }
        if (t >= this.leaves() - 0.02) this.claim(t);
      }
      if (this.state === 'armed') {
        const slow = slowFor(guessSpeed(target.weapon), this.bulletTime, target.victimDist);
        const leaves = this.leaves();
        const k = smooth(leaves - RAMP_LEAD, leaves, t);
        this.easeClock(this.savedSpeed + (Math.min(this.savedSpeed, slow) - this.savedSpeed) * k, dt);
        return;
      }
    }
    if (this.state === 'flying') {
      target.real = (target.real ?? 0) + Math.max(0, dt);
      const alive = this.readLive(t);
      // How far along its flight: Chase 360 turns by it.
      target.progress = target.victimDist > 0
        ? clamp(this.pos.distanceTo(this.shotPos) / target.victimDist, 0, 1)
        : clamp(target.real / (this.bulletTime?.flight ?? 2.5), 0, 1);
      if (alive && target.landAt !== undefined && target.obj) {
        const left = target.landAt - t;
        if (left <= LANDING.least) {
          // Landed on him as he dies.
          target.obj.throughGround = false;
          this.pos.copy(target.victimAt);
          this.startImpact(t);
        } else {
          const obj = target.obj;
          // Through a rise its recorded flight cleared: a straight line from
          // a tank's barrel 2 m up skims the ground (a 245 m Cruiser shell
          // struck a dune 107 m out, projectile-flight.js `throughGround`).
          obj.throughGround = true;
          // It lives until it lands: a 245 m Cruiser shell ran out of its
          // `timeToLive` 107 m out, and the hold fell on empty desert.
          if (Number.isFinite(obj.ttl) && Number.isFinite(obj.age)) obj.ttl = Math.max(obj.ttl, obj.age + left + 0.5);
          const reach = (obj.travelled ?? 0) + this.pos.distanceTo(target.victimAt) + 20;
          // A tracer has its own range; a shell its gun's, unless it has one.
          const range = obj.maxRange ?? obj.group?.maxRange;
          if (!(range >= reach)) obj.maxRange = reach;
          const gy = LANDING.gravity * (obj.gravity ?? 0) * (obj.gravityScale ?? 1);
          landingVelocity(_v2.copy(obj.mesh.position).addScaledVector(this.dir, obj.lead ?? 0), target.victimAt, left, gy, obj.velocity);
          this.easeClock(Math.min(this.savedSpeed, slowFor(this.speed, this.bulletTime, target.victimDist)), dt);
          return;
        }
      } else if (alive && !target.flight && target.victimAt && this.pos.distanceTo(this.shotPos) >= target.victimDist - 0.2) {
        // Reached the man it killed.
        this.pos.copy(target.victimAt);
        this.startImpact(t);
      } else if (!alive || (!target.victimAt && target.real > CHASE_MAX_REAL)) {
        this.startImpact(t);
      } else {
        this.easeClock(Math.min(this.savedSpeed, slowFor(this.speed, this.bulletTime, target.victimDist)), dt);
        return;
      }
    }
    if (this.state === 'impact') {
      const im = this.impact;
      im.real += Math.max(0, dt);
      const H = this.hold ?? {};
      const fell = !target.kill || t >= target.kill.t + (H.pastKill ?? HOLD_PAST_KILL);
      // An orbit hold runs its half turn out.
      // The clip's cameras say whether the camera on the hit turns round
      // him (`holdTurns`); the take on its own, its style.
      const hull = im.reach > 0 && !target.melee;
      const least = hull ? H.hullReal ?? HULL_HOLD.real : (this.holdTurns ?? this.orbitHold()) ? ORBIT_HOLD : H.real ?? HOLD_REAL;
      const most = hull ? H.hullMax ?? HULL_HOLD.max : H.max ?? HOLD_MAX_REAL;
      if ((im.real >= least && fell) || im.real >= Math.max(least, most) || !this.player.playing && im.real >= least) {
        this.stop(true);
        return;
      }
      this.easeClock(Math.min(this.savedSpeed, target.melee ? MELEE_SPEED : hull ? H.hullSpeed ?? HULL_HOLD.speed : H.speed ?? HOLD_SPEED), dt);
    }
  }

  /** The replay's clock toward `speed`, over CLOCK_EASE of real time. */
  easeClock(speed, dt) {
    // A clip with slow motion of its own runs its own clock (the creator's
    // `clockOwned`): what the speed lane shows is what plays.
    if (!this.bulletTime || this.hooks.clockOwned?.()) return;
    const player = this.player;
    if (!(speed > 0)) return;
    const k = 1 - Math.exp(-Math.max(0, dt) / CLOCK_EASE);
    player.speed += (speed - player.speed) * k;
    if (!(player.speed > 0)) player.speed = speed;
  }

  /** Every round of the page's guns not seen before was fired at or after
   *  `t` (the last frame's clock: its rounds were fired in that frame). */
  tagBorn(t) {
    const guns = this.guns;
    if (!guns) return;
    for (const list of [guns.tracers, guns.projectiles]) {
      for (const obj of list) if (!this.born.has(obj)) this.born.set(obj, t);
    }
    // The impacts too, newest first: a round that struck in the frame it was
    // fired is never in the lists above (`claim`).
    for (const record of guns.hits ?? []) {
      if (this.born.has(record)) break;
      this.born.set(record, t);
    }
  }

  /** The armed shot's round, if it has appeared: the round of the page's guns
   *  born with it, leaving from its muzzle along its line; or, for a round the
   *  server flies, its recorded object. */
  claim(t) {
    const target = this.target;
    const f = target.f;
    const guns = this.guns;
    let best = null;
    if (guns) {
      for (const [list, tracer] of [[guns.tracers, true], [guns.projectiles, false]]) {
        for (const obj of list) {
          const born = this.born.get(obj);
          if (!(born >= this.leaves() - 1e-3)) continue;
          // The round's launch aim when it carries one (round-launch.js
          // `aimDir`), else its velocity: a slow round fired from a moving
          // hull flies off its aim by the hull's speed, and 11 of the 13
          // rockets the Flettners fired on Agheila (4dbzkzc6sv) left 5.7-13.8
          // degrees off theirs and were never claimed (T-0014.3).
          const v = obj.aimDir ?? obj.velocity;
          const n = v?.length?.() ?? 0;
          if (!(n > 1e-3)) continue;
          const dot = (v.x * this.shotDir.x + v.y * this.shotDir.y + v.z * this.shotDir.z) / n;
          if (dot < MATCH_DOT) continue;
          const o = obj.origin ?? [obj.mesh.position.x, obj.mesh.position.y, obj.mesh.position.z];
          const d = Math.hypot(o[0] - this.shotPos.x, o[1] - this.shotPos.y, o[2] - this.shotPos.z);
          if (d > MATCH_DIST) continue;
          const score = (born - this.leaves()) * 10 + d * 0.05 + (1 - dot) * 20;
          if (!best || score < best.score) best = { obj, list, tracer, score };
        }
      }
    }
    if (best) {
      Object.assign(target, { obj: best.obj, list: best.list, kind: kindOfLive(best.obj, best.tracer) });
      target.muzzleOff = this.muzzleOffset(target);
      this.state = 'flying';
      this.readLive(t);
      this.hooks.changed?.();
      return;
    }
    // A shell, rocket or bomb of a server recording: the page fired none,
    // and the server's flight is drawn (replay-flights.js).
    const flown = f.flight;
    if (flown?.drawn && t >= flown.created) {
      Object.assign(target, { life: flown, flight: true, kind: kindOfWeapon(f.weapon) === 'tracer' ? 'shell' : kindOfWeapon(f.weapon) });
      this.state = 'flying';
      this.readLive(t);
      this.hooks.changed?.();
      return;
    }
    // A grenade or a thrown knife: the server flies it, and the recording
    // carries it.
    target.thrown ??= /grenade/i.test(target.weapon ?? '') ? thrownLifeOf(this.player.rec, f) ?? false
      : knifeThrowOf(this.player.rec, f) ?? false;
    if (target.thrown && t >= target.thrown.from) {
      Object.assign(target, { life: target.thrown.life, kind: 'thrown' });
      this.state = 'flying';
      this.readLive(t);
      this.hooks.changed?.();
      return;
    }
    if (!target.thrown && !flown?.drawn) this.claimStruck(t);
  }

  /** The armed shot's round when it struck something in the frame the page
   *  fired it (a pistol shot into the hull beside him): it is gone from the
   *  guns' lists before the next step, and only its impact (`guns.hits`)
   *  says it flew. Without this the camera waited GIVE_UP seconds of the
   *  recording under bullet time (ten seconds of the video at 0.06x) and then
   *  let go, or took the man's next shot for it. The hold goes on the hit. */
  claimStruck(t) {
    const hits = this.guns?.hits;
    if (!hits?.length) return false;
    const leaves = this.leaves();
    for (const record of hits) {
      const born = this.born.get(record);
      if (!(born >= leaves - 1e-3)) break;
      const o = record.origin;
      if (!record.firerGroup?.replay || !Array.isArray(record.point) || !Array.isArray(o)) continue;
      if (Math.hypot(o[0] - this.shotPos.x, o[1] - this.shotPos.y, o[2] - this.shotPos.z) > MATCH_DIST) continue;
      _v.set(record.point[0] - o[0], record.point[1] - o[1], record.point[2] - o[2]);
      const n = _v.length();
      if (n > 0.5 && _v.dot(this.shotDir) / n < MATCH_DOT) continue;
      if (n > 1e-3) this.dir.copy(_v).divideScalar(n);
      else this.dir.copy(this.shotDir);
      this.pos.fromArray(record.point);
      this.target.progress = 1;
      this.state = 'flying';
      this.startImpact(t);
      return true;
    }
    return false;
  }

  /** The chased round's place, heading and speed now; false once it is gone
   *  (struck, spent, or out of the recording). */
  readLive(t = this.player.time) {
    const target = this.target;
    if (target.life) {
      const life = target.life;
      if (t >= life.destroyed || !isReplicated(life, t)) {
        // A flight ends on the server's collision: the hold is there.
        if (target.flight) {
          const end = positionAt(life, life.destroyed);
          if (end) this.pos.set(end[0], end[1], -end[2]);
        }
        // A thrown round's hold is where it struck, not where its mesh was
        // drawn (below).
        if (target.drawnOff) {
          const end = positionAt(life, (thrownEnd(target.thrown) ?? life.destroyed) - 0.02);
          if (end && Math.hypot(end[0], end[1], end[2]) >= 1) this.pos.set(end[0], end[1], -end[2]);
        }
        return false;
      }
      const p = positionAt(life, t);
      if (!p || Math.hypot(p[0], p[1], p[2]) < 1) return false;
      const q = positionAt(life, Math.max(life.created, t - 0.06));
      this.pos.set(p[0], p[1], -p[2]);
      if (q) {
        _v.set(p[0] - q[0], p[1] - q[1], -(p[2] - q[2]));
        const n = _v.length();
        const span = Math.min(0.06, t - life.created);
        if (n > 1e-4 && span > 0) {
          this.dir.copy(_v).divideScalar(n);
          this.speed = n / span;
        }
      }
      // A round drawn by its trail bundle (a thrown knife) is chased where
      // its mesh is drawn, 1.5 m behind its point (replay-props.js `drawnAt`).
      target.drawnOff = Boolean(target.thrown) && Boolean(this.player.props?.drawnAt?.(life, t, this.pos));
      return true;
    }
    const obj = target.obj;
    if (!obj || !target.list?.includes(obj)) {
      // Struck or spent this frame: its mesh still stands where it stopped
      // (the pool keeps it until the next round is fired).
      if (obj?.mesh) this.pos.copy(obj.mesh.position).addScaledVector(this.dir, obj.lead ?? 0);
      return false;
    }
    const v = obj.velocity;
    const n = v.length();
    if (n > 1e-4) {
      this.dir.copy(v).divideScalar(n);
      this.speed = n;
    }
    this.pos.copy(obj.mesh.position).addScaledVector(this.dir, obj.lead ?? 0);
    if (target.kind === 'tracer' && obj.mesh.visible) {
      obj.mesh.visible = false;
      target.hidMesh = true;
    }
    return true;
  }

  startImpact(t) {
    this.state = 'impact';
    // The hull it killed dies on the round, its explosion with the hit: the
    // recording has it dead 0.01-0.19 s after the kill line (Rush to Baghdad,
    // 94 hulls), and the page's own round need not strike its collider.
    const hull = this.target?.kill && !this.target.melee ? victimHullLife(this.player.rec, this.target.kill) : null;
    if (hull) this.player.strikeHull?.(hull, t);
    const cams = {};
    for (const [style, at] of Object.entries(this.flyCam)) cams[style] = at.clone();
    this.flyCam = {};
    this.impact = { at: this.pos.clone(), cam: this.camPos.clone(), cams, dir: this.dir.clone(), real: 0, t, ...this.victimHold(),
      miss: !this.target?.kill && !this.target?.melee,
      drop: this.drop?.pos.clone() ?? null };
    this.drop = null;
    if (this.hero) this.hero.visible = false;
    this.hooks.changed?.();
  }

  /** A knife's swing landing: the hold, circling the two men, from where the
   *  shoulder shot had the camera. */
  startMelee(t) {
    const target = this.target;
    const victim = target.victimAt ?? _v.copy(this.shotPos).addScaledVector(this.shotDir, 1.5);
    const shooter = this.shoulderAnchor(t, _v2);
    this.pos.copy(victim);
    this.dir.copy(this.shotDir);
    this.state = 'impact';
    this.impact = {
      at: victim.clone(), centre: _v3.copy(shooter).lerp(victim, 0.5).clone(),
      cam: this.camPos.clone(), dir: this.shotDir.clone(), real: 0, t,
    };
    this.hooks.changed?.();
  }

  /** The style the camera is placed by now: a placed camera with no angle
   *  kept is the chase, and a knife's kill is its orbit unless the camera
   *  was placed. */
  shotStyle() {
    const style = styleOf(this.styleNow ?? this.style);
    if (style === 'fixed' && !this.angle) return 'chase';
    if (this.target?.melee && style !== 'fixed') return 'melee';
    return style;
  }

  /** Whether the hold is a turn round the man (Chase 360, a knife's kill). */
  orbitHold() {
    const style = this.shotStyle();
    return style === 'orbit' || style === 'melee';
  }

  // --- the rig ---------------------------------------------------------------------------

  /** The camera, for replay-camera.js: over the shooter's shoulder while the
   *  shot is coming, behind the round in flight, held on the impact. False
   *  while there is nothing to place it by (a shot still seconds off: the
   *  orbit on the shooter until then). */
  place(cam, dt, t) {
    this.placing = false;
    if (this.state === 'idle') return false;
    // A shot of the clip's own style (`placeAs`) films from its first frame;
    // the take on its own waits on the orbit until the shot is near.
    if (this.state === 'armed' && !this.styleNow && t < this.target.f.t - (this.setupLead ?? SETUP_LEAD)) return false;
    const style = this.shotStyle();
    if (style === 'fixed') return this.placeFixed(cam, dt, t);
    if (style === 'reverse' && this.target.victimAt) return this.placeReverse(cam, dt, t);
    if (this.state === 'impact' && this.orbitHold()) return this.placeOrbitHold(cam);
    if (this.state === 'impact') {
      // The hold: the camera draws back and up off the round's path, so the
      // man it hit is seen whole as he falls.
      const im = this.impact;
      const r = im.reach ?? 0;
      const k = smooth(0, r > 0 ? HULL_PULL.time : PULL_BACK, im.real);
      const start = this.holdFrom(style);
      const centre = this.holdCentre(im, _vc);
      // A bomb's hold stays where the camera stood to watch it fall (DROP):
      // back along -dir would be straight up over the fireball.
      const pull = im.miss ? MISS_PULL : 1;
      const back = im.drop
        ? _vo.copy(im.drop)
        : _vo.copy(centre).addScaledVector(im.dir, -Math.max(PULL_DIST * pull, r * HULL_PULL.back))
          .add(_vn.set(0, Math.max(PULL_UP * pull, r * HULL_PULL.up), 0));
      cam.position.copy(start).lerp(back, k);
      this.keepAbove(cam.position);
      cam.lookAt(r > 0 ? _v.copy(centre) : _v.copy(im.at));
      this.camPos.copy(cam.position);
      this.placing = true;
      return true;
    }
    const pos = _vp;
    const look = _vl;
    if (this.state === 'armed') {
      const hull = this.shooterHull(t, _v3);
      if (hull) {
        const dir = waitingDir(this.shotDir, this.hullHeading(hull.life, t, _vh), t, this.target.f.t, _vd);
        this.rigPose(style, _v3, dir, null, pos, look, 0, hull.radius);
      } else this.rigPose(style, this.shoulderAnchor(t, _v3), this.shotDir, null, pos, look);
    }
    else if (this.target.kind === 'bomb' && this.target.victimAt && style !== 'reverse') this.placeDrop(style, pos, look);
    else this.rigPose(style, this.drawn(), this.dir, this.target.kind ?? 'tracer', pos, look, this.target.progress ?? 0);
    const w = this.from.w;
    if (w > 1e-3) {
      pos.lerp(this.from.pos, w);
      look.lerp(this.from.look, w);
    }
    this.keepAbove(pos);
    cam.position.copy(pos);
    cam.lookAt(look);
    this.camPos.copy(pos);
    this.camLook.copy(look);
    if (this.state === 'flying') (this.flyCam[style] ??= new THREE.Vector3()).copy(pos);
    this.placeHero(dt);
    this.placing = true;
    return true;
  }

  /**
   * Where `style` stands round `anchor` heading `dir`, into `pos` and `look`:
   * over the shooter's shoulder before the shot (`kind` null: the shoulder
   * rigs), behind, beside or swinging round the round in flight (a `kind` of
   * round). Chase 360 starts in front, looking back at the shooter and then
   * the round, and swings round behind it as it lands (`progress`). The
   * drag's swing is on top.
   */
  rigPose(style, anchor, dir, kind, pos, look, progress = 0, hullR = 0) {
    let rig;
    let turn = 0;
    if (kind === null) {
      rig = hullR > 0
        ? scaleRig(style === 'side' ? HULL_SIDE_SHOULDER : HULL_SHOULDER, hullR)
        : style === 'side' ? SIDE_SHOULDER : SHOULDER;
      if (style === 'orbit') turn = Math.PI;
    } else {
      rig = style === 'side' ? SIDE_RIGS[kind] ?? SIDE_RIGS.tracer : RIGS[kind] ?? RIGS.tracer;
      if (style === 'orbit') turn = orbitYaw(progress);
    }
    // The round's frame: its heading, its right, its up.
    const side = _v.crossVectors(dir, UP);
    if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
    side.normalize();
    const up = _v2.crossVectors(side, dir).normalize();
    _m.makeBasis(side, up, _vb.copy(dir).negate());
    const { pitch, dist } = this.orbit;
    const yaw = this.orbit.yaw + turn;
    const offset = _vo.set(rig.side, rig.up, rig.back).multiplyScalar(dist)
      .applyEuler(_e.set(pitch, yaw, 0, 'YXZ')).applyMatrix4(_m);
    pos.copy(anchor).add(offset);
    // Looking down its path, or at it as the drag swings round it.
    const ahead = rig.ahead * Math.max(0, Math.cos(yaw) * Math.cos(pitch));
    look.copy(anchor).addScaledVector(dir, ahead);
  }

  /** A bomb in flight (DROP): behind it as `style` places it until it is
   *  DROP.stand metres from the man it kills, then standing there and
   *  turning to watch it fall onto him. Into `pos` and `look`. */
  placeDrop(style, pos, look) {
    const bomb = this.drawn();
    const v = this.target.victimAt;
    if (!this.drop) {
      this.rigPose(style, bomb, this.dir, 'bomb', pos, look, this.target.progress ?? 0);
      if (bomb.distanceTo(v) > DROP.stand) return;
      const stand = pos.clone();
      const away = _v3.copy(stand).sub(v);
      if (away.lengthSq() < 1e-4) away.set(0, 1, 0);
      if (away.length() < DROP.stand) stand.copy(v).addScaledVector(away.normalize(), DROP.stand);
      stand.y = Math.max(stand.y, v.y + DROP.up);
      this.drop = { pos: stand, look: look.clone(), real: this.target.real ?? 0 };
    }
    pos.copy(this.drop.pos);
    const k = smooth(0, DROP.turn, (this.target.real ?? 0) - this.drop.real);
    look.copy(this.drop.look).lerp(_v3.copy(bomb).lerp(v, DROP.look), k);
  }

  /** Where the hold of `style` draws back from: where that style had the
   *  camera as the round landed, else where it would have had it. */
  holdFrom(style) {
    const im = this.impact;
    if (style === 'melee' || im.centre) return im.cam;
    if (im.cams?.[style]) return im.cams[style];
    if (!im.cams) return im.cam;
    const pos = new THREE.Vector3();
    this.rigPose(style, im.at, im.dir, this.target?.kind ?? 'tracer', pos, _vl, 1);
    this.keepAbove(pos);
    im.cams[style] = pos;
    return pos;
  }

  /** The camera placed as shot style `style` this once, the take's own style
   *  left alone (a shot on the clip strip, replay-camtrack.js CutRig). */
  placeAs(cam, dt, t, style) {
    this.styleNow = style;
    try {
      return this.place(cam, dt, t);
    } finally {
      this.styleNow = null;
    }
  }

  /** The near plane `style` needs now (`nearPlane`). */
  nearPlaneAs(style) {
    this.styleNow = style;
    try {
      return this.nearPlane();
    } finally {
      this.styleNow = null;
    }
  }

  /**
   * This round cam as the take would have it at `t`, with no page round to
   * ride: the strip's picture of a shot while the clip is paused or scrubbed
   * (features/replay-creator-view, "Shots on the strip"). A stand-in that is
   * never armed: the round is laid on the line from the muzzle to the man it
   * kills, landing `hit` (seconds of the round) after the shot; `real` is the
   * real seconds of the hold gone by at `t`. `armed` keeps it waiting on the
   * shooter whatever `t` is (over the shoulder, facing him). False for a shot
   * with no line.
   */
  modelAt(t, f, kill, { hit = null, real = 0, armed = false } = {}) {
    if (!f) return false;
    let target = this.target;
    if (!target || target.f !== f || target.kill !== kill) {
      if (!shotRay(f, this.shotPos, this.shotDir)) return false;
      const rec = this.player.rec;
      const thrown = (/grenade/i.test(f.weapon ?? '') ? thrownLifeOf(rec, f) : knifeThrowOf(rec, f)) ?? false;
      target = this.target = {
        f, pid: f.pid, kill, victim: kill?.victim ?? null, weapon: f.weapon, obj: null, list: null,
        kind: thrown ? 'thrown' : kindOfWeapon(f.weapon), life: null, thrown, victimAt: null, victimDist: null,
        melee: meleeShot(rec, f),
      };
      this.aimVictim();
      target.muzzleOff = this.muzzleOffset(target);
      target.end = target.victimAt?.clone() ?? this.shotPos.clone().addScaledVector(this.shotDir, 30);
      // A thrown round with no man to land on stops where its recorded
      // flight did.
      const stop = !target.victimAt && thrown ? positionAt(thrown.life, thrownEnd(thrown) - 0.02) : null;
      if (stop && Math.hypot(stop[0], stop[1], stop[2]) >= 1) target.end.set(stop[0], stop[1], -stop[2]);
      target.line = target.end.clone().sub(this.shotPos);
      if (target.line.lengthSq() < 1e-6) target.line.copy(this.shotDir);
      target.line.normalize();
    }
    this.from.w = 0;
    const land = Number.isFinite(hit) ? Math.max(f.t, hit) : f.t;
    if (armed || t < f.t) {
      this.state = 'armed';
      this.impact = null;
      return true;
    }
    if (!target.melee && t < land) {
      const p = (t - f.t) / Math.max(1e-6, land - f.t);
      this.state = 'flying';
      // On the server's recorded flight when it drew one (replay-flights.js),
      // or the thrown round's recorded arc, else on the line to the man it
      // kills.
      if (!flightPose(f.flight, t, this.pos, this.dir) && !this.thrownPose(target.thrown, t)) {
        this.pos.copy(this.shotPos).lerp(target.end, p);
        this.dir.copy(target.line);
      }
      target.progress = p;
      this.impact = null;
      return true;
    }
    this.state = 'impact';
    if (target.melee) {
      // Copies: `rigPose` works in the same scratch vectors, and a stab that
      // killed nobody held round a point near the level's origin.
      const victim = (target.victimAt ?? _v.copy(this.shotPos).addScaledVector(this.shotDir, 1.5)).clone();
      const shooter = this.shoulderAnchor(f.t, _v2).clone();
      const shoulder = new THREE.Vector3();
      this.rigPose('chase', shooter, this.shotDir, null, shoulder, _vl);
      this.impact = { at: victim.clone(), centre: shooter.clone().lerp(victim, 0.5), cam: shoulder, dir: this.shotDir.clone(), real, t: f.t };
      this.pos.copy(victim);
      return true;
    }
    if (f.flight?.drawn && flightPose(f.flight, f.flight.destroyed, target.end, _v)) target.line.copy(_v);
    this.pos.copy(target.end);
    this.dir.copy(target.line);
    target.progress = 1;
    this.impact = { at: target.end.clone(), cam: target.end.clone(), cams: {}, dir: target.line.clone(), real, t: land, miss: !kill };
    return true;
  }

  /** Where a thrown round's recorded flight is at `t`, and its heading, into
   *  `pos` and `dir`; false before it leaves the hand or once it is gone. */
  thrownPose(thrown, t) {
    const life = thrown?.life;
    if (!life || t < thrown.from || !isReplicated(life, t)) return false;
    const p = positionAt(life, t);
    if (!p || Math.hypot(p[0], p[1], p[2]) < 1) return false;
    const q = positionAt(life, Math.max(thrown.from, t - 0.06), [0, 0, 0]);
    this.pos.set(p[0], p[1], -p[2]);
    _v.set(p[0] - q[0], p[1] - q[1], -(p[2] - q[2]));
    if (_v.lengthSq() > 1e-8) this.dir.copy(_v.normalize());
    else this.dir.copy(this.shotDir);
    // Where its mesh is drawn, as the live chase has it (`readLive`).
    this.player.props?.drawnAt?.(life, t, this.pos);
    return true;
  }

  /** The bullet this round cam draws, put away. */
  hideHero() {
    if (this.hero) this.hero.visible = false;
  }

  /** What the camera looks at now: the shooter's muzzle before the shot, the
   *  round in flight, the man it hit (a knife's: the two men) after. */
  subjectNow(t, out) {
    if (this.state === 'armed') return this.shoulderAnchor(t, out);
    if (this.state === 'impact') return out.copy(this.impact.centre ?? this.impact.at);
    return out.copy(this.drawn());
  }

  /** The camera as placed, then the glide in and the ground. */
  finish(cam, pos, look, dt) {
    const w = this.from.w;
    if (w > 1e-3) {
      pos.lerp(this.from.pos, w);
      look.lerp(this.from.look, w);
    }
    this.keepAbove(pos);
    cam.position.copy(pos);
    cam.lookAt(look);
    this.camPos.copy(pos);
    this.camLook.copy(look);
    this.placeHero(dt);
    this.placing = true;
    return true;
  }

  /** The hold as a half turn round the man it killed (Chase 360, the rest of
   *  its full turn) or round the two men of a knife's kill, from where the
   *  camera was at the hit. */
  placeOrbitHold(cam) {
    const im = this.impact;
    const centre = im.centre ?? im.at;
    const melee = Boolean(im.centre);
    const start = melee ? im.cam : this.holdFrom('orbit');
    const k = clamp(im.real / ORBIT_HOLD, 0, 1);
    im.bearing ??= Math.atan2(start.x - centre.x, start.z - centre.z);
    im.from ??= Math.hypot(start.x - centre.x, start.z - centre.z);
    const radius = Math.max((melee ? MELEE_DIST : ORBIT_DIST) * this.orbit.dist, (im.reach ?? 0) * HULL_PULL.back);
    const r = im.from + (radius - im.from) * smooth(0, 0.35, k);
    const a = im.bearing + holdYaw(k) + this.orbit.yaw;
    const height = (melee ? 0.9 : PULL_UP) + this.orbit.pitch * 2;
    const pos = _vp.set(centre.x + Math.sin(a) * r, centre.y + height, centre.z + Math.cos(a) * r);
    pos.y = start.y + (pos.y - start.y) * smooth(0, 0.35, k);
    this.from.w = 0;
    return this.finish(cam, pos, _vl.copy(centre), 0);
  }

  /** From the victim: beside him, beyond him along the round's line, looking
   *  back at the shooter, then the round coming, then down on him. A drag
   *  swings the camera round him. */
  placeReverse(cam, dt, t) {
    const target = this.target;
    const v = target.victimAt;
    const side = _v.crossVectors(this.shotDir, UP);
    if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
    side.normalize();
    const d = this.orbit.dist;
    const offset = _vo.copy(this.shotDir).multiplyScalar(REVERSE.back * d).addScaledVector(side, REVERSE.side * d)
      .add(_vn.set(0, REVERSE.up * d, 0)).applyAxisAngle(UP, this.orbit.yaw);
    offset.y += this.orbit.pitch * 2;
    const pos = _vp.copy(v).add(offset);
    const look = this.state === 'impact' ? _vl.copy(v) : this.subjectNow(t, _vl);
    return this.finish(cam, pos, look, dt);
  }

  /** The camera the creator placed: still where he put it, looking where he
   *  had it look (`lock`), or turning to keep the shooter, the round and the
   *  man it hits in the middle of the frame (`track`). */
  placeFixed(cam, dt, t) {
    const a = this.angle;
    const pos = _vp.fromArray(a.pos);
    const want = a.aim === 'lock' ? _v.fromArray(a.look) : this.subjectNow(t, _v);
    this.aimAt ??= new THREE.Vector3().copy(want);
    if (a.aim === 'lock') this.aimAt.copy(want);
    else this.aimAt.lerp(want, 1 - Math.exp(-Math.max(0, dt) / AIM_EASE));
    // A placed camera is the cut, not a glide.
    this.from.w = 0;
    return this.finish(cam, pos, _vl.copy(this.aimAt), dt);
  }

  /** Where the shot will leave from, carried along with the shooter until it
   *  does: his place now plus the muzzle's offset from his place at the shot. */
  shoulderAnchor(t, out) {
    const target = this.target;
    const f = target.f;
    out.copy(this.shotPos);
    const rec = this.player.rec;
    const kills = this.player.kills ?? rec.kills;
    target.thenPos ??= whereIs(rec, f.pid, f.t, kills).pos ?? false;
    if (!target.thenPos || t >= f.t) return out;
    const now = whereIs(rec, f.pid, t, kills).pos;
    if (now) out.add(_vn.set(now[0] - target.thenPos[0], now[1] - target.thenPos[1], now[2] - target.thenPos[2]));
    return out;
  }

  /** The hull the shooter fires from, when he is in one: `{ life, radius }`
   *  (its bounding radius, measured once on its model), its root as drawn
   *  at `t` into `out`. Null on foot, or where the hull is not drawn. */
  shooterHull(t, out) {
    const target = this.target;
    const f = target.f;
    const rec = this.player.rec;
    if (target.hullLife === undefined) {
      target.hullLife = null;
      if (f.nid !== null && f.nid !== undefined) {
        const life = lifeAt(rec, f.nid, f.t);
        if (life && !life.soldier && !life.camera && !life.kit && !life.projectile) target.hullLife = life;
      } else if (f.pid !== null && f.pid !== undefined) {
        const found = rootOf(rec, controlledAt(rec, f.pid, f.t), f.t, f.pid);
        if (found && !found.life.soldier && !found.life.camera) target.hullLife = found.life;
      }
    }
    const life = target.hullLife;
    if (!life) return null;
    const hull = this.player.hulls?.get(life);
    if (!hull?.root) return null;
    hull.root.getWorldPosition(out);
    if (!Number.isFinite(out.x)) return null;
    target.hullRadius ??= hullRadius(hull);
    return { life, radius: target.hullRadius };
  }

  /** Which way the shooter's hull is travelling at `t`, from its recorded
   *  track over a fifth of a second, into `out` (unit, the view's axes); null
   *  standing still or with no track there. */
  hullHeading(life, t, out) {
    if (!life?.keys) return null;
    const a = positionAt(life, t - 0.1);
    const b = positionAt(life, t + 0.1);
    if (!a || !b) return null;
    out.set(b[0] - a[0], b[1] - a[1], -(b[2] - a[2]));
    const n = out.length();
    if (!(n > HEADING_MIN_SPEED * 0.2) || !Number.isFinite(n)) return null;
    return out.divideScalar(n);
  }

  /** The hull the kill's victim was in, as drawn, and its bounding radius
   *  (`reach`, how far the hold draws back): 0 for a man on foot, 4 for a hull
   *  not drawn. */
  victimHold() {
    const life = victimHullLife(this.player.rec, this.target?.kill);
    const hull = life ? this.player.hulls?.get(life) : null;
    return hull?.root ? { hull, reach: hullRadius(hull) } : { hull: null, reach: life ? 4 : 0 };
  }

  /** Where the hold looks: the victim's hull as drawn, else the point the
   *  round struck. */
  holdCentre(im, out) {
    if (im.hull?.root) {
      im.hull.root.getWorldPosition(out);
      if (Number.isFinite(out.x)) return out;
    }
    return out.copy(im.at);
  }

  /** Above the ground and the water, closer than the orbit keeps: a bullet
   *  skims the grass. */
  keepAbove(p) {
    const ctx = this.player.ctx;
    let floor = -Infinity;
    const ground = ctx.groundHeight?.(p.x, p.z);
    if (Number.isFinite(ground)) floor = ground;
    const water = ctx.waterLevel?.();
    if (Number.isFinite(water)) floor = Math.max(floor, water);
    if (p.y < floor + CLEARANCE) p.y = floor + CLEARANCE;
  }

  /** A drag swings the camera round the round (or the shoulder shot), paused
   *  or not: time frozen round a bullet. Only while this rig is placing. */
  drag(dx, dy) {
    if (!this.placing) return false;
    // A placed camera stays put; the drag is swallowed rather than turning
    // the view under it.
    if (this.shotStyle() === 'fixed') return true;
    this.orbit.yaw -= dx * 0.005;
    this.orbit.pitch = clamp(this.orbit.pitch + dy * 0.004, -1.35, 1.35);
    return true;
  }

  wheel(steps) {
    if (!this.placing) return false;
    if (this.shotStyle() === 'fixed') return true;
    this.orbit.dist = clamp(this.orbit.dist * Math.exp(steps * 0.15), 0.35, 14);
    return true;
  }

  /** The near plane the chase needs, metres, or null for the page's own: a
   *  bullet is chased from half a metre, inside the page's 0.5 m. */
  nearPlane() {
    if (this.state !== 'flying') return null;
    const style = this.shotStyle();
    if (style === 'side') return SIDE_RIGS[this.target?.kind]?.near ?? null;
    if (style !== 'chase' && style !== 'orbit') return null;
    return RIGS[this.target?.kind]?.near ?? null;
  }

  // --- the round a bullet is drawn as -------------------------------------------------

  /** A rifle round is not drawn by the game (`invisible 1`), and its tracer
   *  streak is 50 m long: the chased bullet is drawn here, a jacketed round
   *  2.2 times its size turning on its rifling, with a faint wake. */
  placeHero(dt) {
    const show = this.state === 'flying' && this.target?.kind === 'tracer';
    if (!show) {
      if (this.hero) this.hero.visible = false;
      return;
    }
    const hero = this.hero ?? this.makeHero();
    hero.visible = true;
    hero.position.copy(this.drawn());
    // Close behind it the round is drawn at 2.2 times its size; from a camera
    // further off it grows with the distance, or it is a pixel.
    hero.scale.setScalar(Math.max(2.2, this.camPos.distanceTo(hero.position) * 0.6));
    this.spin = ((this.spin ?? 0) + Math.max(0, dt) * 9) % (Math.PI * 2);
    hero.quaternion.setFromUnitVectors(FORWARD, this.dir).multiply(_qs.setFromAxisAngle(FORWARD, this.spin));
    hero.updateMatrixWorld(true);
  }

  makeHero() {
    const group = new THREE.Group();
    group.name = 'creator round';
    const metal = new THREE.MeshStandardMaterial({ color: 0xc08a4a, metalness: 0.85, roughness: 0.3, emissive: 0x2e1504 });
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.0041, 0.0041, 0.02, 14), metal);
    body.rotation.x = Math.PI / 2;
    body.position.z = 0.01;
    const tip = new THREE.Mesh(new THREE.ConeGeometry(0.0041, 0.013, 14), metal);
    tip.rotation.x = -Math.PI / 2;
    tip.position.z = -0.0065;
    const wake = new THREE.Mesh(
      new THREE.CylinderGeometry(0.0004, 0.0032, 0.5, 12, 1, true),
      new THREE.MeshBasicMaterial({ color: 0xffe6bd, transparent: true, opacity: 0.14, depthWrite: false, blending: THREE.AdditiveBlending }),
    );
    wake.rotation.x = Math.PI / 2;
    wake.position.z = 0.27;
    group.add(body, tip, wake);
    group.scale.setScalar(2.2);
    for (const mesh of [body, tip, wake]) mesh.frustumCulled = false;
    this.player.ctx.scene.add(group);
    this.hero = group;
    return group;
  }

  // --- what the plate says --------------------------------------------------------------

  /** `{ phase, text }` for the creator's plate over the view, or null. */
  describe(name = pid => `player ${pid}`, display = s => s) {
    const target = this.target;
    if (this.state === 'idle' || !target) return null;
    const weapon = target.weapon ? display(target.weapon) : 'round';
    const who = target.pid !== null && target.pid !== undefined ? name(target.pid) : null;
    const whose = who ? `${who}'s ${weapon}` : weapon;
    if (this.state === 'armed') {
      const wait = target.f.t - this.player.time;
      return { phase: 'armed', text: wait > 0.05 ? `${whose} in ${wait.toFixed(1)} s` : whose };
    }
    if (this.state === 'flying') {
      const metres = this.speed > 0 ? ` · ${Math.round(this.speed)} m/s` : '';
      return { phase: 'flying', text: `${whose}${metres}` };
    }
    return { phase: 'impact', text: target.victim !== null && target.victim !== undefined ? name(target.victim) : whose };
  }

  dispose() {
    this.stop(false);
    if (this.hero) {
      this.hero.removeFromParent();
      this.hero.traverse(o => {
        o.geometry?.dispose();
        o.material?.dispose();
      });
      this.hero = null;
    }
  }
}
