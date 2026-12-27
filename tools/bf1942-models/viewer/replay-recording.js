// A bf42plus round recording, read into object lives and sampled at a time:
// the part of the replay that is a pure function of the recording's text.
// Recording formats 1-4 are read; what an older format lacks (hit points and
// the player's own chat arrived in v3, every shot, the turrets, the engines
// and the seats in v4) is simply absent. bfstats
// features/round-replay-capture/README.md documents the format and how each
// mapping here was measured.

import { CHARACTER_HEIGHT, POSE_CAMERA_POS } from './soldier-pose.js';
import { EXPLOSION_AIRBORNE, PARACHUTE_AIRBORNE } from './knockback.js';
import { ROCKETEERING_AIRBORNE } from './rocket-pack.js';
import { RADIO_MESSAGES } from './radio.js';
import { lowerBase } from './remote-gait.js';
import { isMelee } from './replay-shotstyle.js';

// --- conventions --------------------------------------------------------------

// Recorded samples are written at 10 Hz, and only when an object moved: a
// longer gap between two samples means it held still until the period before
// the later one, not that it drifted across the whole gap.
const SAMPLE_PERIOD = 0.1;
// A recorder's tick is never on time: it fires on the first frame at or after
// the period, and counts the next period from there, so two samples of a
// moving object lie 0.10-0.11 s apart in a bf42plus recording and 0.10-0.14 s
// (0.12 in the middle) in one the Unreal game wrote. A gap of up to one and a
// half periods is one tick, and the object moved all through it. Read as a hold until a period before the later
// sample, an SBD at 60 m/s stood still for up to 40 ms of every tick and then
// ran a third faster: 0.0 to 3.2 m a frame at 30 frames a second where the
// straight line gives 1.8 to 2.3 (recording 7arrwz3xjp at 800 s, the Short
// njd65bxbry, 2026-12-17). gait-select.js reads a tick the same way
// (`GAP_THRESHOLD`), and so does the Unreal port (`FBf42Recording::EaseStart`).
const TICK_LIMIT = 1.5 * SAMPLE_PERIOD;

/** When a pose starts to leave the sample at `ta` for the next one, at `tb`:
 *  at once across one tick, a period before `tb` across a longer gap. */
export function easeStart(ta, tb) {
  return tb - ta <= TICK_LIMIT ? ta : tb - SAMPLE_PERIOD;
}

/** The client engine named in a recording header, as the feed's RecordingInspector reads it. */
export function recordingEngine(header) {
  return (header.game ?? 'bf1942') === 'bf1942'
    && !/^server-replay-recorder/i.test(String(header.plus ?? '').trim())
    && typeof header.engine === 'string' && header.engine.trim().toLowerCase() === 'unreal'
    ? 'unreal' : null;
}

/** The build shown on the recording date and in diagnostics. */
export function recorderStamp(rec) {
  if (rec.engine === 'unreal') return ['Unreal Engine 5', rec.recorder, rec.recorderBuild].filter(Boolean).join(' · ');
  if (!rec.recorder) return '';
  const name = rec.serverFile ? rec.recorder : `bf42plus ${rec.recorder}`;
  if (rec.recorderBuild) return `${name} build ${rec.recorderBuild}`;
  return rec.serverFile ? name : `${name} (pre-2026-10-18 build)`;
}

// `ScoreMsg`'s event ids (bf42plus gameevent.h): FLAGCAPTURE 0, ATTACK 1,
// DEFENCE 2, KILL 3, DEATH 4, DEATHNOMSG 5, TK 6, SPAWNED 7, OBJECTIVE 8,
// OBJECTIVETK 9. A KILL and a TK name the dead man in `victim`; a DEATH and a
// DEATHNOMSG name him in `pid` and leave `victim` uninitialised.
export const SCORE = Object.freeze({
  CAPTURE: 0, ATTACK: 1, DEFENCE: 2, KILL: 3, DEATH: 4, DEATH_NO_MSG: 5, TEAMKILL: 6,
  SPAWNED: 7, OBJECTIVE: 8, OBJECTIVE_TEAMKILL: 9,
});
const SCORE_TEXT = {
  0: 'captured a flag', 1: 'scored an attack', 2: 'scored a defence', 3: 'killed',
  6: 'team-killed', 8: 'completed an objective', 9: 'team-killed on an objective',
};
const CTF_SCORE_TEXT = { 0: 'captured the flag', 1: 'stole the flag', 2: 'returned the flag' };
const GAME_STATUS = { 1: 'round playing', 2: 'round over', 3: 'pre-game', 4: 'paused', 5: 'map over' };

/** HitFromPosEvent's sector (0x3C `dir`), the octant less one, clockwise
 *  from ahead: 1-3 on the hurt man's right, 5-7 on his left (ledger HFD-3). */
const HIT_SECTORS = ['ahead', 'ahead right', 'right', 'behind right', 'behind', 'behind left', 'left', 'ahead left'];

/** A map-list entry as the game's vote line names it (the scoreboard's
 *  `VoteMessageIngame`, `Vote for map "berlin" (TDM, bf1942)?`). */
export const mapEntryText = e => `"${e.map}" (${e.mode}${e.mod ? `, ${e.mod}` : ''})`;

/**
 * One vote's log line (VoteEvent 0x12), in the game's words where it has
 * them (the lexicon's VOTEFEEDBACK_MAP `Vote for map #MAPNAME#?`,
 * VOTEFEEDBACK_KICK `Vote to kick #PLAYERNAME# (#PLAYERID#)?`, VOTEMSG_*
 * `... Vote ended: non-conclusive`); who started and who voted as bf42plus's
 * `showVoteInConsole` prints them. `name(pid)` names a player at the vote.
 */
export function voteText(v, rec, name) {
  const kind = v.type === 0 ? 'map' : v.type === 2 ? 'team kick' : 'kick';
  const entry = v.type === 0 ? rec.mapList?.[v.target] : null;
  const subject = v.type === 0
    ? `Vote for map ${entry ? mapEntryText(entry) : `#${v.target}`}?`
    : `Vote to kick ${name(v.target)} (${v.target})?`;
  const count = Number.isFinite(v.yes) && Number.isFinite(v.required) ? ` ${v.yes} of ${v.required} votes` : '';
  const Kind = kind === 'map' ? 'Map' : kind === 'kick' ? 'Kick' : 'Team-Kick';
  switch (v.action) {
    case 0: return `${name(v.pid)} started a ${kind} vote: ${subject}${count}`;
    case 3: return `${name(v.pid)} voted: ${subject}${count}`;
    case 2: return `${Kind} Vote passed: ${subject.replace(/^Vote (for|to) /, '').replace(/\?$/, '')}`;
    case 1: return `${Kind} Vote ended: non-conclusive`;
    default: return `${Kind} vote (${v.action}): ${subject}${count}`;
  }
}

// How far past a root's network id its seats' ids can reach. The server hands
// a template's nested PlayerControlObjects the ids straight after the root's
// (a Sherman at 532 has its hull gun at 533, the Shokaku at 534 its four AA
// batteries at 535..538, measured in replay_20260927-001120), and the most a
// vanilla hull carries is an M3A1's seven.
const MAX_SEATS = 12;

// A kill the score event names no weapon for (`weapon` -1: a bot's fake
// fire, AI-134; a crew lost with its hull; a crash) is given the one its
// killer most likely used, as `inferredWeapon`, never as `weapon`: the
// kill log's own word for what he fired last, a seated man's hull and a man
// on foot his hand weapon (chat-log.js `killStamp`). Measured on the kills
// that do name one, in 12 client and 8 server recordings
// (features/round-replay-fidelity, "Kills that name no weapon"): his last
// round no more than KILL_ROUND_WINDOW before the kill, or KILL_ROUND_LEAD
// after it (a client is sent the kill before the shot that made it), else
// the hull he held within KILL_SEAT_WINDOW of it.
const KILL_ROUND_WINDOW = 5;
const KILL_ROUND_LEAD = 0.1;
const KILL_SEAT_WINDOW = 0.5;

// A client writes -1 for a control point it has not been sent a side for,
// and is sent every point's side (0 for neutral) 0.30 to 0.86 s after first
// sight in every client recording so far (features/round-replay-fidelity,
// "Neutral points in a client file"). A point still -1 past CP_JOIN_SETTLE
// was never sent one, and was neutral: its first side is a capture.
const CP_JOIN_SETTLE = 2;

export const teamName = team => (team === 1 ? 'Axis' : team === 2 ? 'Allies' : 'no team');
export const fmtHp = v => (Number.isInteger(v) ? String(v) : v.toFixed(1));

/** The speaker of a line as the chat box prints it: `Name: text`, or `Name
 *  [allies]: text` on his side's channel. null for a line with no speaker
 *  (the server's own, `*Welcome...`, come from pid -1 and have none). */
export function speakerOf(line) {
  const at = String(line ?? '').indexOf(': ');
  if (at <= 0) return null;
  const name = line.slice(0, at).replace(/ \[(allies|axis)\]$/i, '');
  return name.trim() ? name : null;
}

/**
 * A chat-box line as the game draws it. MoonGamers' server lines separate
 * their words with byte 0x80 (`*Do\u0080not\u0080steal\u0080...` throughout
 * replay_20260927-203459), which the recorder writes as the byte came. The
 * game draws nothing for it, so the line reads as one word,
 * `*Donotsteal/destroyequipment...` (the owner, 2026-09-28). The byte is
 * dropped, not left for a browser font to draw as a box.
 */
export const chatText = text => String(text ?? '').replace(/\u0080/g, '');

/** A radio message's words for the replay log, from the lexicon key the
 *  game prints it with (radio.js `RADIO_MESSAGES`): `RADIO_ARMOR_SPOTTED` is
 *  "armor spotted". The message log itself prints the game's own string. */
export function radioWords(id) {
  const msg = RADIO_MESSAGES[id];
  if (!msg) return `radio message ${id}`;
  if (msg.cp != null) return `control point ${msg.cp + 1}`;
  return msg.key.replace(/^RADIO_(LOCAL_)?/, '').replace(/_/g, ' ').toLowerCase();
}

/** Each player the chat names, `pid -> { name, team }`: the name most of his
 *  lines carry, and the side of his last. Only the `chat` records are read. */
function chatSpeakers(lines) {
  const heard = new Map();
  for (const line of lines) {
    if (!line.includes('"k":"chat"')) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    const name = r.k === 'chat' && r.pid >= 0 ? speakerOf(chatText(r.text)) : null;
    if (!name) continue;
    if (!heard.has(r.pid)) heard.set(r.pid, { counts: new Map(), team: 0 });
    const entry = heard.get(r.pid);
    entry.counts.set(name, (entry.counts.get(name) ?? 0) + 1);
    entry.team = r.team ?? entry.team;
  }
  const out = new Map();
  for (const [pid, { counts, team }] of heard) {
    const [name] = [...counts].sort((a, b) => b[1] - a[1])[0];
    out.set(pid, { name, team });
  }
  return out;
}

/**
 * The round a file was recorded for, out of every round it holds: `{ pregame,
 * start, end }` (seconds; `pregame` null where the file joined a round in
 * play, `end` Infinity where it never ended), or null for a file that names
 * no round state at all.
 *
 * A server recording opens a new file only when the level unloads or
 * changes, so a server that plays one level on repeat writes every round
 * into one file: q8uwcxrjcg (owlserver, Berlin, 79 minutes) holds two empty
 * rounds, a round heph waited out alone, and the 1v1 he and Black Mamba
 * played, which began when the second player joined and the server reset
 * the round (PREGAME at 3148 with no end before it, PLAYING at 3168). Taken
 * as the first round, the file "ended" at 1220 s and every kill after it
 * was dropped. The round taken is the one with the most score events in
 * play; with none anywhere, the first, as before.
 *
 * A status the server only repeated (it sends it again at every join) is
 * no change. A PREGAME after PLAYING is a new round whether or not an end
 * came between: a reset for the player minimum sends none.
 */
export function playedRound(lines) {
  const rounds = [];
  let cur = null;
  let last = null;
  for (const line of lines) {
    const status = line.includes('"gameStatus"');
    if (!status && !(cur && line.includes('"e":"score"'))) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r?.k !== 'e') continue;
    const t = typeof r.t === 'number' ? r.t : 0;
    if (r.e === 'score') {
      if (cur && cur.end === Infinity && cur.start !== null) cur.activity++;
      continue;
    }
    if (r.e !== 'gameStatus' || r.status === last) continue;
    last = r.status;
    if (r.status === 3) {
      if (cur && cur.end === Infinity && cur.start !== null) cur.end = t;
      if (!cur || cur.end !== Infinity) {
        cur = { pregame: t, start: null, end: Infinity, activity: 0 };
        rounds.push(cur);
      }
    } else if (r.status === 1) {
      if (!cur || cur.end !== Infinity) {
        cur = { pregame: null, start: t, end: Infinity, activity: 0 };
        rounds.push(cur);
      } else if (cur.start === null) {
        cur.start = t;
      }
    } else if (r.status === 2 || r.status === 5) {
      if (cur && cur.end === Infinity) cur.end = t;
    }
  }
  if (!rounds.length) return null;
  let best = rounds[0];
  for (const round of rounds) if (round.activity > best.activity) best = round;
  return { pregame: best.pregame, start: best.start, end: best.end, rounds: rounds.length };
}

/** Dead air longer than this before the recorded round is skipped. */
const DEAD_AIR = 60;
/** Seconds either side of the round start to frame its opening. */
const OPENING_WINDOW = 3;

/** A client's camera before deployment has no player model to follow.
 * Start on the first sample of the recorder's opening life, even when the
 * round started a while before he deployed (Caen c8z2nt8m7u). Never jump
 * over a ride, an earlier life or a change of control to find a later one. */
function clientOpening(rec, pid) {
  const start = rec.roundStarted ?? 0;
  const controls = rec.playerNids?.get(pid) ?? [];
  for (let i = 0; i < controls.length; i++) {
    const { t, nid } = controls[i];
    const until = controls[i + 1]?.t ?? rec.duration;
    if (until <= start) continue;
    const at = Math.max(start, t);
    const life = rootOf(rec, nid, at, pid)?.life;
    if (!life || life.camera) continue;
    if (!life.soldier || !life.keys.length) return null;
    const first = Math.max(at, sampleTime(life.keys, 0));
    if (first >= Math.min(until, life.destroyed, rec.roundEnded, rec.duration)
        || !hasFollowPosition(life, first)) return null;
    return first;
  }
  return null;
}

/** A client opens on its recorder. Server recordings have no local player,
 * so keep the round's lead-in unless its first player spawns as play begins. */
export function playFromOf(rec, followPid = null) {
  if (!rec.serverFile && followPid !== null) {
    const first = clientOpening(rec, followPid);
    if (first !== null) return first;
  }
  const start = rec.roundStarted;
  if (!Number.isFinite(start) || start <= DEAD_AIR) return 0;
  if (followPid !== null) {
    for (const life of soldierLivesOf(rec, followPid)) {
      if (!life.keys.length || life.created < start) continue;
      const t = sampleTime(life.keys, 0);
      if (t >= start && t <= start + OPENING_WINDOW && t < rec.duration && t < life.destroyed
          && controlledAt(rec, followPid, t) === life.nid && isReplicated(life, t)) return t;
    }
  }
  return Math.max(0, Math.min(start - OPENING_WINDOW, rec.duration));
}

function qmul(a, b) {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/** An object-creation event's rotation, degrees (yaw, pitch, roll), as the
 *  quaternion the recorder writes for the same object: yaw about +Y, then pitch
 *  about X. Checked against recorded quaternions for a Defgun (yaw -170.9) and
 *  a parked SBD (yaw -24.0, pitch -11.4). Roll last is assumed; every roll in
 *  the recordings so far is zero. */
function eulerToQuaternion(deg) {
  const half = d => (d * Math.PI) / 360;
  const yaw = [0, Math.sin(half(deg[0])), 0, Math.cos(half(deg[0]))];
  const pitch = [Math.sin(half(deg[1])), 0, 0, Math.cos(half(deg[1]))];
  const roll = [0, 0, Math.sin(half(deg[2])), Math.cos(half(deg[2]))];
  return qmul(qmul(yaw, pitch), roll);
}

// --- the client recording -------------------------------------------------------

function hexBytes(hex) {
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function cString(bytes, offset, length) {
  let s = '';
  for (let i = offset; i < offset + length && i < bytes.length && bytes[i]; i++) {
    s += String.fromCharCode(bytes[i]);
  }
  return s;
}

/** Seconds past which a record's time is not a round's: the longest round a
 *  server runs is a few hours. A garbled time beyond it would stretch the
 *  whole replay to it. */
export const LONGEST_RECORDING = 12 * 3600;

/** A rotation the viewer can turn by: four numbers, not all nothing. */
function rotationOk(x, y, z, w) {
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && Number.isFinite(w)
    && x * x + y * y + z * z + w * w > 1e-12;
}

/** An `s` entry, `[id, x, y, z, qx, qy, qz, qw]`, that is a place and a
 *  rotation. */
function sampleOk(o) {
  return Array.isArray(o) && Number.isFinite(o[0])
    && Number.isFinite(o[1]) && Number.isFinite(o[2]) && Number.isFinite(o[3])
    && rotationOk(o[4], o[5], o[6], o[7]);
}

/** Three numbers, or null. */
function vec3(v) {
  return Array.isArray(v) && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]) ? v : null;
}

/** What a template name says the object is. Kits are recognised by what
 *  picked them up (0x23), not by name, so they are marked later. A round is
 *  whatever a projectile pool made (0x05, `projPool`), whatever its name:
 *  the PT boats' `FloatingMineLauncher` pools `FloatingMine`, which no
 *  `...Projectile` suffix names, and read as a hull it asked for a
 *  `FloatingMine.glb` no tree has. */
function classify(life) {
  const tmpl = life.tmpl || '';
  life.soldier = /soldier/i.test(tmpl);
  life.camera = /camera/i.test(tmpl);
  life.projectile = Boolean(life.pooled) || /projectile$/i.test(tmpl);
}

/**
 * Mark as a round (`life.projectile`) every other life whose template
 * `isRound(tmpl)` names one, and return how many it marked.
 *
 * A pool made before the recording began is never announced, so its rounds
 * are met only as objects of their template: the parser marks them from the
 * pools it did see, and replay.js from the level's own projectile table
 * (`_shared/damage.json`, which names every Projectile the game declares).
 */
export function markRounds(rec, isRound) {
  let marked = 0;
  for (const life of rec.lives) {
    if (life.projectile || !life.tmpl || life.soldier || life.camera || life.kit || life.controlPoint) continue;
    if (!isRound(life.tmpl)) continue;
    life.projectile = true;
    marked += 1;
  }
  return marked;
}

/**
 * Mark as a kit (`life.kit`) every other life whose template `isKit(tmpl)`
 * names one (the level's own kit table, `loadouts.json` `kits`), and return
 * how many it marked.
 *
 * The parser marks a kit only from a pickup (0x23) or a join, so a kit
 * nobody takes all round stays unmarked: FHSW's cola vending machines
 * (`FH_cola_m1`) keep three `Us_ColaBottleFighter*` kits standing from the
 * first tick, and the page read them as hulls, 404'd `models/<kit>.glb` in
 * every tree and drew nothing (the replay-404 audit, 2026-10-19). Marked, it
 * is drawn as any dropped kit is: its pickup mesh, where it stands
 * (replay-props.js). The guards are the parse-time marking's: a man, his
 * camera, a control point and anything with hit points is never a kit, nor
 * is anything of their templates.
 */
export function markKits(rec, isKit) {
  const notKitLife = life => life.soldier || life.camera || life.controlPoint || life.maxhp > 0;
  const notKitTemplates = new Set(rec.lives.filter(l => l.tmpl && notKitLife(l)).map(l => l.tmpl.toLowerCase()));
  let marked = 0;
  for (const life of rec.lives) {
    if (life.kit || life.projectile || !life.tmpl || notKitLife(life)) continue;
    if (notKitTemplates.has(life.tmpl.toLowerCase()) || !isKit(life.tmpl)) continue;
    life.kit = true;
    marked += 1;
  }
  return marked;
}

// --- a life's samples ---------------------------------------------------------------
//
// A 45-minute round has half a million position samples (495,154 in
// replay_20260928-161948). As `{ t, p: [x, y, z], q: [qx, qy, qz, qw] }`
// objects they took 107 MB of the page, 216 bytes each; a track keeps them as
// eight numbers each in one Float64Array per life, 64 bytes, the very numbers
// the file wrote, and a moving part's rotations as five (`t` and the
// quaternion). It reads like the array it replaces wherever the replay takes
// a life's samples whole (`length`, `at`, the array's readers, iteration),
// each read a `{ t, p, q }` (a part's `{ t, q }`) made on the spot, so
// changing one changes nothing recorded. The lookups by time read the numbers where they
// lie (`sampleAt`, `positionAt`, `sampleInto`).

const POSE_STRIDE = 8;
const TURN_STRIDE = 5;

export class SampleTrack {
  /** `stride` numbers a sample: 8 for a life (`t, x, y, z, qx, qy, qz, qw`),
   *  5 for a moving part (`t, qx, qy, qz, qw`). */
  constructor(stride = POSE_STRIDE) {
    this.stride = stride;
    this.length = 0;
    this.data = new Float64Array(stride * 4);
  }

  /** One sample more: its time, then the stride's numbers. */
  add(t, a, b, c, d, e, f, g) {
    const n = this.stride;
    const o = this.length * n;
    if (o + n > this.data.length) {
      const grown = new Float64Array(this.data.length * 2);
      grown.set(this.data);
      this.data = grown;
    }
    const x = this.data;
    x[o] = t; x[o + 1] = a; x[o + 2] = b; x[o + 3] = c; x[o + 4] = d;
    if (n === POSE_STRIDE) { x[o + 5] = e; x[o + 6] = f; x[o + 7] = g; }
    this.length += 1;
  }

  /** Sample `i`'s time. */
  time(i) {
    return this.data[i * this.stride];
  }

  /** Sample `i` as the array had it, counting back from the end for a
   *  negative `i` (`Array.prototype.at`); undefined past either end. */
  at(i) {
    let n = Math.trunc(i) || 0;
    if (n < 0) n += this.length;
    return n >= 0 && n < this.length ? this.sample(n) : undefined;
  }

  /** Sample `i`, made now: `{ t, p, q }`, a part's `{ t, q }`. */
  sample(i) {
    const x = this.data;
    const o = i * this.stride;
    if (this.stride === POSE_STRIDE) return { t: x[o], p: [x[o + 1], x[o + 2], x[o + 3]], q: [x[o + 4], x[o + 5], x[o + 6], x[o + 7]] };
    return { t: x[o], q: [x[o + 1], x[o + 2], x[o + 3], x[o + 4]] };
  }

  // The array's own readers, each sample made as it is read.
  some(fn) {
    for (let i = 0; i < this.length; i++) if (fn(this.sample(i), i, this)) return true;
    return false;
  }

  every(fn) {
    for (let i = 0; i < this.length; i++) if (!fn(this.sample(i), i, this)) return false;
    return true;
  }

  find(fn) {
    for (let i = 0; i < this.length; i++) {
      const sample = this.sample(i);
      if (fn(sample, i, this)) return sample;
    }
    return undefined;
  }

  filter(fn) {
    const out = [];
    for (let i = 0; i < this.length; i++) {
      const sample = this.sample(i);
      if (fn(sample, i, this)) out.push(sample);
    }
    return out;
  }

  forEach(fn) {
    for (let i = 0; i < this.length; i++) fn(this.sample(i), i, this);
  }

  map(fn) {
    const out = new Array(this.length);
    for (let i = 0; i < this.length; i++) out[i] = fn(this.sample(i), i, this);
    return out;
  }

  * [Symbol.iterator]() {
    for (let i = 0; i < this.length; i++) yield this.sample(i);
  }

  /** In time order, as the array's `sort` by time put it: a stable sort. */
  sortByTime() {
    const n = this.stride;
    const order = Array.from({ length: this.length }, (_, i) => i).sort((a, b) => this.time(a) - this.time(b));
    const copy = this.data.slice(0, this.length * n);
    order.forEach((from, to) => this.data.set(copy.subarray(from * n, from * n + n), to * n));
  }

  /** Let go of the room grown for samples that never came. */
  trim() {
    if (this.data.length > this.length * this.stride) this.data = this.data.slice(0, this.length * this.stride);
  }
}

/** Sample `i`'s time, of a track or of a plain array of samples. */
export const sampleTime = (keys, i) => (keys instanceof SampleTrack ? keys.time(i) : keys[i].t);

/**
 * A soldier's samples, stood on his feet. The sampler writes where the engine
 * holds a soldier, his origin, which the template's `setCharacterHeight -1.00`
 * puts a metre over the ground he stands on (soldier-pose.js
 * `CHARACTER_HEIGHT`); the body renderer, the plain fallback and the camera
 * stand a man on his feet. Measured in replay_20260927-075756: the recording
 * player's live samples lie 1.00 m (median) over Wake's terrain and 25 bots'
 * the same, and his shots leave his camera 0.65, 0.12 and -0.70 m over his
 * sample standing, crouched and prone, the template's `setPoseCameraPos`. A
 * creation event is the spawn point, on the ground already, and keeps its
 * height.
 */
function standOnFeet(life) {
  const keys = life.keys;
  if (keys instanceof SampleTrack) {
    for (let i = 0; i < keys.length; i++) keys.data[i * POSE_STRIDE + 2] -= CHARACTER_HEIGHT;
    return;
  }
  for (const key of keys) key.p[1] -= CHARACTER_HEIGHT;
}

/**
 * A recording as lives: one per object lifetime, from its creation (event 0x07,
 * or first sight in recordings that started mid-round) to its destruction
 * (event 0x06). A respawned vehicle is a new life with a new network id.
 *
 * Beside the lives, who was where: every player's controlled object over time
 * (`controlledAt`), which a seat id resolves to the hull it belongs to
 * (`rootOf`), each soldier's player, kit and moment of death, and every shot.
 */
export function parseRecording(text) {
  const rec = {
    version: 1,
    start: '',
    duration: 0,
    level: '',
    modeFile: '',
    mod: '',              // the server's mod (ServerInfoEvent 0x1A): 'bf1942', 'XPack1', ...
    server: '',
    lives: [],
    // pid -> his latest session. A session is one player's time under a
    // pid: `{ pid, name, team, ai, joinT, leftT?, local?, joinNid, joinKitNid,
    // camNid, teams: [{ t, team }] }`, `team` his side at the end of it.
    players: new Map(),
    // pid -> every session, in join order: a public server hands a leaver's
    // id to the next player to join (pid 11 is Omen at 496.8 s and Niconan
    // at 850.8 s of replay_20260927-203459), so who a pid is, and his side,
    // are answered at a time (`playerAt`, `nameAt`, `teamAt`).
    sessions: new Map(),
    control: [],          // { t, pid, team, nid } from player records
    chat: [],             // { t, pid, team, text, body }
    events: [],           // feed rows
    clocks: [],           // { t, seconds, exact }
    matchable: [],        // { t, kind, text } for aligning a server log
    fires: [],            // { t, pid, kind, weapon, pos, dir, nid? } one per shot (v4) or per trigger press (v3)
    deaths: [],           // { t, pid } a player's death, as the score stream reports it
    joints: new Map(),    // v5: root nid -> Map<part id, { name, since, pos, keys: [{ t, q }] }>
    keyedParts: new Map(),// v4: root nid -> [{ t, parts: [q...], before }], keyed 0 (replay-aim.js)
    engines: new Map(),   // v4: root nid -> Map<engine nid, [{ t, revs, throttle, running, disabled, gear }]>
    stances: new Map(),   // v4: soldier nid -> [{ t, lower, upper, pitch, twist, item, bits }]
    kitHeat: new Map(),   // bf42plus `kh`: soldier nid -> [{ t, heat, state }], his jet pack's
    animStates: [],       // v4: index -> { name, flags }, the engine's animation state table
    animStatesSkipped: null, // the recorder refused the table: { count, limit }
    recorder: null,       // the recorder's `plus` version string
    engine: null,         // the client's explicit engine marker, when known
    recorderBuild: null,  // its build stamp, absent before 2026-10-18
    seats: new Map(),     // v4: pid -> [{ t, nid, root, seat }]
    exits: [],            // { t, pid } a player getting out of a vehicle (ExitVehicle, flag 0)
    roundStats: new Map(),// pid -> { destroyed, fired, hit: [{ tid, tmpl, n }] } (0x30..0x32)
    hitsTaken: [],        // { t, dir, strength } the recording player's own hits (0x3C)
    // The server's own count of a player's rounds that did damage, one per
    // credit (a server recording's `hg`: BFPlayer::addBulletsGivingDamage,
    // IMP-11), { t, pid, tid, tmpl }
    hitsGiven: [],
    // A server recording's projectile collisions (`i`, where game.drawDebug
    // keeps its lines, IMP-9): { t, pid, tid, tmpl, origin, point, obj, dmg }
    impacts: [],
    // A server recording's projectile flights (`pn` names one, `pj` places
    // it each sample, `pd` ends it; core.c `sample_projectile`), one per
    // flight, a pooled key flying many: `{ key, tmpl, t0, t1, track }`, the
    // recorded places on a SampleTrack (view frame not applied). Linked
    // (`linkFlights`) to the shot that fired it (`shot`, and the shot's
    // `flight`) and the collision that ended it (`impact`); `keys`,
    // `created` and `destroyed` are the path as drawn, barrel to impact, so
    // a flight reads as a life does (`positionAt`).
    flights: [],
    sampleHz: null,       // the header's `hz`: a server file's samples a second
    // A client recording's own player's crosshair hit marks as the server
    // raised them (`hm`, XHIT-6): pid -> [the hit's time]
    hitMarks: new Map(),
    serverFile: false,    // written by the server recorder, not a client
    tickets: [],          // { t, v: [team1, team2] } both sides' tickets as they moved (tk)
    // Every ScoreMsg (0x2a) as the server sent it, { t, pid, kind, victim }:
    // what the board's score is paid from (replay-chapters.js `scoresAt`).
    scores: [],
    // The round's points as the server's ScoreManager holds them (a server
    // recording's `scoreTable`), { kill, death, tk, capture, attack,
    // defence, objective, objectivetk }; null unrecorded.
    scoreTable: null,
    // pid -> [{ t, score, kills, deaths, ping, medals: [g, s, b] }], the
    // board's counters as the server held them (a server recording's `ps`,
    // on change)
    playerStats: new Map(),
    // The round's result as the server's ScoreManager held it at the end
    // (a server recording's gameStatus 2 or 5): { t, winner, victory }
    roundResult: null,
    // { t, kind, killer, victim, weapon, killerTeam, victimTeam } one per
    // line the kill log printed, both sides as they stood when it was scored;
    // a kill that names no weapon may carry `inferredWeapon` and
    // `inferredFrom` ('round' or 'seat'), the viewer's guess, not the server's
    kills: [],
    // pid -> [{ t, lod }] a bot's AI LOD as the server set it (a server
    // recording's `lod`, AI-136): 0 with a human near, 2 far from every one
    lods: new Map(),
    radio: [],            // { t, pid, msg, global } radio messages the recording player heard (0x3A)
    unseenDestroys: [],   // { t, nid } an object removed (0x06) that no life of the recording holds
    refills: [],          // { t } the recording player's ammo refilled at a depot (0x27, type 0)
    // The server's welcome lines (WelcomeMsgEvent 0x17), { t, id, text }, in
    // their order: what the client prints as it joins.
    welcome: [],
    // The server's map rotation (MapEvent 0x13, one entry an event),
    // { map, mode, mod }, in the server's order: a map vote's `target` is an
    // index into it. A rejoin sends it again; the newest list stands.
    mapList: [],
    // Every vote the server ran (VoteEvent 0x12): { t, action, type, pid,
    // target, yes, required }. `action` 0 start, 1 failed, 2 passed, 3 a
    // vote cast; `type` 0 map, 1 kick, 2 team kick (bf42plus gameevent.h).
    votes: [],
    // The connection ids the server gave (SessionIdEvent 0x37,
    // `_ClientID_<connection>`), { t, id }: a client file's own, one per join.
    sessionIds: [],
    // A server recording's heals and repairs, one a visit (core.c `heal`,
    // sweep entry 13): { t, t1, kind: 'medpack'|'repair'|'depot', pid (the
    // medic or engineer, null for a depot), to (the patient's pid, null for a
    // hull), obj (the target's net id), depot (the depot's net id) }; t1 is
    // the last heal, Infinity while the file never ended it.
    heals: [],
    // Who took or let go a flag in CTF (FlagHolderEvent 0x1E, sweep entry 15):
    // { t, pid, flag } -- flag 1 taken, 0 let go.
    flagHolds: [],
    // A server recording's held-weapon magazines (`am`, sweep entry 11): soldier
    // net id -> [{ t, mag, reserve, spares, item }] on change, reserve and spares
    // -1 for unlimited magazines.
    ammo: new Map(),
    captures: [],         // { t, id, name, team, from } a control point taken during play
    controlPoints: new Map(), // cp id -> { id, name, tmpl, pos, changes: [{ t, team }] }
    timeLimit: 0,         // the round's time limit, seconds (0x29); 0 is none
    roundStarted: null,   // the first round-playing status, or null for a join mid-round
    roundEnded: Infinity, // the first round-over status: the teardown after it is not play
    // The server's `serverCrossHairCenterPoint` (GameRulesEvent 0x16's last
    // byte), whether the crosshair has its centre dot; null unannounced.
    crosshairCentrePoint: null,
    // `serverAllowNoseCam` (GameRulesEvent 0x16's second byte): whether an
    // aircraft's nose cam was open to its pilot; null unannounced.
    noseCam: null,
    // `serverExternalViews` (GameRulesEvent 0x16's first byte): whether the
    // outside views (chase, front chase, fly-by) were open; null unannounced.
    extViews: null,
    // A merged file's sources (replay-merge.js): `[{ file, start, offset, drift, local }]`,
    // `local` each file's recording player. null for one client's file.
    merged: null,
    // Lines and entries left out as damaged: not JSON, not what their kind
    // says, a time no round has, a sample that is not all numbers.
    skipped: 0,
  };
  const current = new Map();
  const openFlights = new Map(); // projectile key -> its flight between `pn` and `pd`
  const newFlight = (key, tmpl, t) => {
    const flight = { key, tmpl: String(tmpl ?? ''), t0: t, t1: Infinity, track: new SampleTrack() };
    openFlights.set(key, flight);
    rec.flights.push(flight);
    return flight;
  };
  const tidNames = new Map();
  const cpTemplates = new Set();
  const cpState = new Map();
  const deferred = [];
  const kitMarks = [];          // { t, nid } every kit id a pickup named, with or without a player
  const kitPickups = [];        // { t, pid, nid }
  // A server recording (features/server-replay-recorder, header `plus`
  // `server-replay-recorder...`) ends no life by event: its soak rounds carry
  // no createObject or destroyObject at all, and later ones only while a
  // client is connected. Its `d` is the object leaving the server's
  // registered map, which a soldier boarding a vehicle also does, so it ends
  // nothing either. What tells two objects on one id apart is the registry
  // key every `o` carries (`gid`): another key is another object. Without
  // that, a later object on a reused id was folded into the first life on
  // it, under the first one's template (kit 789, German_AT_Desert at 731 s
  // of replay_1791103311, went into soldier 789's life of 21.7 s).
  let serverFile = false;
  const gidOf = new Map();      // life -> the registry key its `o` named (server files only)
  const nidEvents = [];         // { t, pid, nid } every report of what a player controls
  const plainDeaths = [];       // { t, victim } score DEATH (4): "is no more", unless a team kill wrote it
  const killRows = new Map();   // a kill -> its feed row
  let joined = -Infinity;
  let sawPregame = false;
  let lastStatus = null;
  let beganAfterJoin = false;
  const lastRefill = new Map(); // pid (null for a client file's own) -> his last refill
  let lastMapList = -Infinity;
  /** The open heal visits, by `kind|pid|to|obj|depot`. */
  const openHeals = new Map();
  /** CTF drop rows a capture in the same call may still take back. */
  const flagDrops = [];
  const healKey = r => `${r.kind}|${r.pid ?? ''}|${r.to ?? ''}|${r.obj ?? ''}|${r.depot ?? ''}`;

  const lines = text.split('\n');
  // Who the chat box names, for players nothing else introduces (see the
  // roster below): read first, so the feed's rows carry the names too.
  const spoken = chatSpeakers(lines);
  // The round the file is about, of every round it holds (`playedRound`):
  // its start and end are the recording's, and the rounds either side of it
  // are dead air before and teardown after.
  const played = playedRound(lines);
  if (played) {
    rec.roundEnded = played.end;
    rec.roundStarted = played.pregame !== null ? played.start : null;
    rec.rounds = played.rounds;
  }

  const row = (t, kind, text) => {
    const entry = { t, kind, text, source: 'client' };
    rec.events.push(entry);
    return entry;
  };
  const playerName = (pid, t) => playerAt(rec, pid, t)?.name ?? spoken.get(pid)?.name ?? `player ${pid}`;
  /** `pid`'s side now, in the file's own order: a kill is scored against
   *  the sides as they stand at that line (pid 11 switched from Axis to
   *  Allies in the same tick Rut's bazooka killed him, 599.74 s). */
  const teamNow = pid => rec.players.get(pid)?.team ?? 0;

  /** A new session for `pid` from `t`, ending any he has open: the server
   *  gives a leaver's id to the next player to join. */
  const startSession = (pid, t, fields) => {
    const open = rec.players.get(pid);
    if (open && open.leftT === undefined && t > open.joinT) open.leftT = t;
    const session = { pid, ...fields, joinT: t, teams: [] };
    if (fields.team === 1 || fields.team === 2) session.teams.push({ t, team: fields.team });
    if (!rec.sessions.has(pid)) rec.sessions.set(pid, []);
    rec.sessions.get(pid).push(session);
    rec.players.set(pid, session);
    return session;
  };
  /** `pid`'s side from `t`: a team switch (0x39), or a player record's team,
   *  which the server sends with his every change of state. */
  const noteTeam = (pid, t, team) => {
    const session = rec.players.get(pid);
    if (!session) return;
    const last = session.teams[session.teams.length - 1];
    if (last?.team !== team) session.teams.push({ t, team });
    session.team = team;
  };

  /** HitFromPosEvent (0x3C), sent to the damaged player's client alone: the
   *  sector the damage came from (45 degrees each, clockwise from ahead:
   *  1-3 his right, 5-7 his left, ledger HFD-3, the engine's `r >= 0`
   *  test) and its strength, 255 x the damage over his maximum hit points
   *  (lnxded `GameServer::_giveDamage` 0x0814b870). The game's hit
   *  indicator. A server file has every player's, each with his `pid`. */
  const hitTaken = (t, dir, strength, pid) => {
    // A merged file names whose hit it was (one per recording player).
    rec.hitsTaken.push(pid === undefined ? { t, dir, strength } : { t, dir, strength, pid });
    const from = HIT_SECTORS[dir] ?? `sector ${dir}`;
    const who = pid === undefined ? '' : `${playerName(pid, t)} `;
    row(t, 'damage', `${who}hit from ${from}, ${Math.round(strength / 2.55)}% of full health`);
  };

  const lifeFor = (nid, t) => {
    let life = current.get(nid);
    if (!life || life.destroyed !== Infinity) {
      life = {
        nid, tmpl: '', tid: 0, team: 0, created: t, destroyed: Infinity, pose: null,
        keys: new SampleTrack(), replicated: [], hp: [], maxhp: 0, crit: 0, spawnedLate: false,
      };
      current.set(nid, life);
      rec.lives.push(life);
    }
    return life;
  };
  const jointOf = (root, nid) => {
    if (!rec.joints.has(root)) rec.joints.set(root, new Map());
    const parts = rec.joints.get(root);
    if (!parts.has(nid)) parts.set(nid, { name: '', keys: new SampleTrack(TURN_STRIDE) });
    return parts.get(nid);
  };
  const closeReplicated = (life, t) => {
    const last = life.replicated[life.replicated.length - 1];
    if (last && last[1] === Infinity) last[1] = t;
  };
  /** A server file's life on `nid`, for an object named at `t` by an `o`,
   *  a createObject or a pool: the open life, unless that is another object
   *  -- another registry key (`gid`), or another template (`tmpl`; one object
   *  never changes its template in any of the 21 server files so far) -- which
   *  then ends at `t`, where the new one begins. The server never says when
   *  the old one went, only that something else holds its id now. */
  const serverLifeFor = (nid, t, { gid, tmpl } = {}) => {
    const open = current.get(nid);
    if (open && open.destroyed === Infinity && open.created < t) {
      const known = gidOf.get(open);
      const otherKey = gid !== undefined && known !== undefined && known !== gid;
      const otherTemplate = Boolean(tmpl) && Boolean(open.tmpl) && open.tmpl !== tmpl;
      if (otherKey || otherTemplate) {
        open.destroyed = t;
        closeReplicated(open, t);
      }
    }
    const life = lifeFor(nid, t);
    if (gid !== undefined && !gidOf.has(life)) gidOf.set(life, gid);
    return life;
  };
  // A v4 recorder keyed every part 0 and wrote a part only when it differed
  // from the last part it wrote, whichever hull's that was (bf42plus 4fc0352
  // `sampleParts`). Its walk is the object manager's registry, so a record
  // lists each hull's parts together and in the same order every time; each
  // hull's run is kept with the entry written just before it, which is what
  // a part left out of the run's head was equal to (replay-aim.js
  // `decodeKeyedParts`).
  let lastKeyed = null;
  const keyedRuns = (t, entries) => {
    let run = null;
    for (const [root, , qx, qy, qz, qw] of entries) {
      if (!rotationOk(qx, qy, qz, qw)) continue;
      const q = [qx, qy, qz, qw];
      if (run?.root !== root) {
        run = { root, t, parts: [], before: lastKeyed };
        if (!rec.keyedParts.has(root)) rec.keyedParts.set(root, []);
        rec.keyedParts.get(root).push(run);
      }
      run.parts.push(q);
      lastKeyed = q;
    }
  };

  /** A pool of rounds a kit carries, `count` objects from `first`. */
  function projectilePool(t, tid, first, count, tmpl) {
    for (let i = 0; i < Math.max(0, Math.min(count, 64)); i++) {
      const life = serverFile ? serverLifeFor(first + i, t, { tmpl }) : lifeFor(first + i, t);
      life.tid = tid;
      if (tmpl) life.tmpl = tmpl;
      life.created = Math.min(life.created, t);
      life.pooled = true;
    }
  }

  /** A flag taken (1) or let go (0) by `pid` (CTF, FlagHolderEvent 0x1E).
   *  A take is the score row's (every pick-up pays Attack, CTF-3, CTF-4,
   *  which a CTF round words as a theft, as the client does, CTF-7); a living
   *  carrier's drop is his capture, which its score row names, so a drop is
   *  a row of its own only when no capture of his comes with it. */
  function flagHeld(t, pid, flag) {
    if (!Number.isInteger(pid)) return;
    const taken = Boolean(flag);
    rec.flagHolds.push({ t, pid, flag: taken ? 1 : 0 });
    if (taken) return;
    if (rec.scores.some(s => s.kind === SCORE.CAPTURE && s.pid === pid && Math.abs(s.t - t) <= 0.5)) return;
    flagDrops.push({ t, pid, entry: row(t, 'ctf', `${playerName(pid, t)} dropped the flag`) });
  }
  /** A capture: the drop row of the same call, written before it, goes. */
  function flagCaptured(t, pid) {
    const i = flagDrops.findIndex(d => d.pid === pid && Math.abs(d.t - t) <= 0.5);
    if (i < 0) return;
    const at = rec.events.indexOf(flagDrops[i].entry);
    if (at >= 0) rec.events.splice(at, 1);
    flagDrops.splice(i, 1);
  }

  /** One player's round-end tally of one kind, by template. */
  function roundStat(t, stat, pid, rows) {
    if (!rec.roundStats.has(pid)) rec.roundStats.set(pid, { t, destroyed: [], fired: [], hit: [] });
    const entry = rec.roundStats.get(pid);
    for (const row of rows) entry[stat].push({ tid: row.tid, tmpl: row.tmpl ?? null, n: row.n });
  }

  function parseRaw(r, t) {
    const b = hexBytes(r.raw || '');
    const view = new DataView(b.buffer);
    const u16 = offset => (offset + 2 <= b.length ? view.getUint16(offset, true) : 0);
    switch (r.type) {
      case 0x07: {
        // Object created: u32 template, u16 network id, u8, vec3 position,
        // vec3 rotation in degrees. Announced for every object, including
        // those beyond the relevance radius that are never replicated.
        if (b.length < 31) return;
        const life = lifeFor(u16(4), t);
        life.tid = view.getUint32(0, true);
        if (r.tmpl) life.tmpl = r.tmpl;
        const p = [view.getFloat32(7, true), view.getFloat32(11, true), view.getFloat32(15, true)];
        const rot = [view.getFloat32(19, true), view.getFloat32(23, true), view.getFloat32(27, true)];
        // Damaged bytes read as floats that are not numbers: no spawn point.
        if (vec3(p) && vec3(rot)) life.pose = { p, q: eulerToQuaternion(rot) };
        life.created = Math.min(life.created, t);
        life.announced = true;
        return;
      }
      case 0x06: {
        const life = current.get(u16(0));
        if (life && life.destroyed === Infinity) {
          life.destroyed = t;
          closeReplicated(life, t);
        }
        return;
      }
      case 0x09:
        nidEvents.push({ t, pid: b[0], nid: u16(1) });
        return;
      case 0x0a:
        deferred.push({ t, type: 'enter', pid: b[0], nid: u16(1) });
        nidEvents.push({ t, pid: b[0], nid: u16(1) });
        rec.matchable.push({ t, kind: 'enterVehicle' });
        return;
      case 0x0b:
        // Flag 1 is the round-end teardown, not a player getting out.
        if (b[1]) return;
        deferred.push({ t, type: 'exit', pid: b[0] });
        rec.exits.push({ t, pid: b[0] });
        rec.matchable.push({ t, kind: 'exitVehicle' });
        return;
      case 0x23:
        kitMarks.push({ t, nid: u16(1) });
        kitPickups.push({ t, pid: b[0], nid: u16(1) });
        rec.matchable.push({ t, kind: 'pickupKit' });
        return;
      case 0x36:
        rec.level = cString(b, 0, 64).split('/').filter(Boolean).pop() || rec.level;
        rec.modeFile = cString(b, 64, 64) || rec.modeFile;
        return;
      case 0x13:
        if (!rec.level) rec.level = cString(b, 4, 64);
        return;
      case 0x1b:
        rec.server = cString(b, 0, 32);
        return;
      case 0x1a:
        // ServerInfoEvent: 3 x { char[16], u8 length }: map id, mod, game id.
        rec.mod = cString(b, 17, 16) || rec.mod;
        return;
      case 0x04:
        // SimulationEvent: u8 running, f32 the server's world time, sent once
        // as this client's database completes.
        if (b.length >= 5 && Number.isFinite(view.getFloat32(1, true))) {
          rec.clocks.push({ t, seconds: view.getFloat32(1, true), exact: true });
        }
        return;
      case 0x29:
        // TimerSyncEvent, every 10 s: u32 time limit (0 none), u32 world time
        // rounded to the second.
        if (b.length >= 8) {
          rec.clocks.push({ t, seconds: view.getUint32(4, true), exact: false, limit: view.getUint32(0, true) });
          rec.timeLimit = view.getUint32(0, true);
        }
        return;
      case 0x3c:
        if (b.length >= 2) hitTaken(t, b[0], b[1]);
        return;
      case 0x1e:
        // FlagHolderEvent: bool taken (1) or let go (0), u8 player id.
        if (b.length >= 2) flagHeld(t, b[1], b[0]);
        return;
      case 0x05:
        // CreateMultipleObjectsEvent: u32 template, u16 first network id, i32
        // count -- a kit's projectile pool (grenades, mines, charges), made at
        // its spawn, disabled until thrown.
        if (b.length >= 10) projectilePool(t, view.getUint32(0, true), u16(4), view.getInt32(6, true), r.tmpl);
        return;
      case 0x30:
      case 0x31:
      case 0x32: {
        // StatsKills/Shots/HitsEvent at the round's end: u8 rows-1, u8 player,
        // u32[10] template ids, u16[10] counts; only the first rows are real.
        if (b.length < 62) return;
        const n = b[0] + 1;
        const rows = [];
        for (let i = 0; i < Math.min(n, 10); i++) {
          rows.push({ tid: view.getUint32(2 + 4 * i, true), n: view.getUint16(42 + 2 * i, true) });
        }
        roundStat(t, ['destroyed', 'fired', 'hit'][r.type - 0x30], b[1], rows);
        return;
      }
      default:
        return;
    }
  }

  function parseEvent(r, t) {
    switch (r.e) {
      case 'createPlayer':
        startSession(r.pid, t, {
          name: r.name, team: r.team, ai: Boolean(r.ai),
          joinNid: r.vehNetId ?? null, joinKitNid: r.kitNetId ?? null, camNid: r.camNetId ?? null,
        });
        if (r.vehNetId) nidEvents.push({ t, pid: r.pid, nid: r.vehNetId });
        // One held from before the file began is a player already in the round.
        if (r.ago === undefined) row(t, 'player', `${r.name} joined ${teamName(r.team)}`);
        return;
      case 'destroyPlayer': {
        row(t, 'player', `${playerName(r.pid, t)} left`);
        const player = rec.players.get(r.pid);
        if (player && player.leftT === undefined) player.leftT = t;
        return;
      }
      case 'setTeam': {
        noteTeam(r.pid, t, r.team);
        row(t, 'player', `${playerName(r.pid, t)} switched to ${teamName(r.team)}`);
        rec.matchable.push({ t, kind: 'setTeam' });
        return;
      }
      case 'score': {
        if (Number.isInteger(r.kind) && r.pid !== undefined) {
          rec.scores.push({ t, pid: r.pid, kind: r.kind, victim: r.victim ?? null });
          if (r.kind === SCORE.CAPTURE && flagDrops.length) flagCaptured(t, r.pid);
        }
        let kill = null;
        if (t < rec.roundEnded) {
          if (r.kind === SCORE.KILL || r.kind === SCORE.TEAMKILL) {
            rec.deaths.push({ t, pid: r.victim, killer: r.pid, weapon: r.weaponName ?? null });
            // The kill log's line (chat-log.js `deathLines`): a kill names its
            // killer and his weapon, a team kill only the killer. The kind is
            // the server's word for it, and the sides are as they stood.
            kill = { t, kind: r.kind === SCORE.TEAMKILL ? 'teamkill' : 'kill',
                     killer: r.pid, victim: r.victim, weapon: r.weaponName ?? null,
                     killerTeam: teamNow(r.pid), victimTeam: teamNow(r.victim) };
            rec.kills.push(kill);
          } else if (r.kind === SCORE.DEATH || r.kind === SCORE.DEATH_NO_MSG) {
            rec.deaths.push({ t, pid: r.pid, killer: null, weapon: null });
            if (r.kind === SCORE.DEATH) plainDeaths.push({ t, victim: r.pid, victimTeam: teamNow(r.pid) });
          }
        }
        if (r.kind === SCORE.SPAWNED) {
          row(t, 'spawn', `${playerName(r.pid, t)} spawned`);
        } else if (r.kind === SCORE.KILL || r.kind === SCORE.TEAMKILL) {
          const how = r.weaponName ? ` with ${r.weaponName}` : '';
          const line = row(t, 'kill', `${playerName(r.pid, t)} ${SCORE_TEXT[r.kind]} ${playerName(r.victim, t)}${how}`);
          if (kill) killRows.set(kill, line);
        } else if (SCORE_TEXT[r.kind]) {
          // Deaths (4, 5) are skipped: a kill row carries them, and the rest
          // are the round-end teardown.
          // In CTF the three are the flag's (CTF-2..CTF-4): a capture, a
          // theft at the base (Attack) and a return (Defence).
          const ctf = /^ctf(\.con)?$/i.test(rec.modeFile || '') && CTF_SCORE_TEXT[r.kind];
          row(t, ctf ? 'ctf' : 'score', `${playerName(r.pid, t)} ${ctf || SCORE_TEXT[r.kind]}`);
        }
        return;
      }
      case 'radio':
        // RadioMessageEvent (0x3A): `msg` the engine's message id (radio.js
        // `RADIO_MESSAGES`), `global` 1 for team radio and 0 for a shout. The
        // server sends team radio to the speaker's side and a shout to anyone
        // within 70 m, so the file holds what its player heard; a merged file
        // names which of its recording players heard it (`to`).
        rec.radio.push({ t, pid: r.pid, msg: r.msg, global: Boolean(r.global), ...(r.to ? { to: r.to } : {}) });
        row(t, 'radio', `${playerName(r.pid, t)}: ${radioWords(r.msg)}`);
        return;
      case 'special':
        // SpecialGameEvent (0x27). Type 0 is a refill: the server's
        // `GameServer::triggerSpecialGameEvent` (lnxded 0x081591a0) sends it
        // to the client of a player a depot is resupplying, whose soldier
        // plays `SoldierRefillAmmo.ssc` (`BFSoldier::triggerRefillAmmoSound`
        // 0x0827ebc0, sound trigger 0x1a). So a file holds its own player's,
        // one every half second he stands at a depot; one row a visit. A
        // server file has every player's, each with his `pid`.
        if (r.action === 0) {
          rec.refills.push(r.pid === undefined ? { t } : { t, pid: r.pid });
          const who = r.pid ?? null;
          if (!(t - (lastRefill.get(who) ?? -Infinity) <= 2)) {
            row(t, 'supply', who === null ? 'ammo refilled at a depot' : `${playerName(who, t)}: ammo refilled at a depot`);
          }
          lastRefill.set(who, t);
        }
        return;
      case 'welcome': {
        // WelcomeMsgEvent (0x17): one of the server's welcome lines, sent to
        // a client as it joins, which its chat prints. The text is cut at
        // its first NUL (the recorder writes the event's whole length).
        const text = String(r.text ?? '').replace(/\u0000[\s\S]*$/, '').trimEnd();
        rec.welcome.push({ t, id: r.id ?? rec.welcome.length, text });
        if (text) row(t, 'welcome', text).welcome = true;
        return;
      }
      case 'mapList':
        // MapEvent (0x13): one entry of the rotation, the whole list sent
        // to a client as it joins (GameServer::sendMapList 0x08134360). A
        // list sent again (a rejoin, a level change) replaces the last.
        if (t - lastMapList > 1) rec.mapList = [];
        lastMapList = t;
        if (r.add !== 0) rec.mapList.push({ map: String(r.map ?? ''), mode: String(r.mode ?? ''), mod: String(r.mod ?? '') });
        return;
      case 'vote': {
        // VoteEvent (0x12): a vote started, cast, passed or failed
        // (`updateVoteSystem`), to every client.
        const vote = { t, action: r.action, type: r.type, pid: r.pid, target: r.target, yes: r.yes, required: r.required };
        rec.votes.push(vote);
        row(t, 'vote', voteText(vote, rec, pid => playerName(pid, t)));
        return;
      }
      case 'sessionId':
        rec.sessionIds.push({ t, id: String(r.id ?? '').replace(/\u0000[\s\S]*$/, '') });
        return;
      case 'chat':
        // From v3 the chat box itself is recorded, which also has the
        // player's own lines; the fragments are only needed before that.
        if (rec.version < 3) {
          const line = row(t, 'chat', `${playerName(r.pid, t)}: ${chatText(r.text)}`);
          // A long line arrives in pieces. Only the first announces a new message.
          line.playerLine = r.pid >= 0 && !r.server && r.first !== 0;
        }
        return;
      case 'gameRules':
        // The rules as the server announced them (at the join, each
        // pre-game and each change): the crosshair's centre dot is drawn
        // from them (replay-hud.js), and the nose cam is reached only where
        // the server allowed it (replay-camera.js).
        if (r.crosshair !== undefined) rec.crosshairCentrePoint = Boolean(r.crosshair);
        if (r.noseCam !== undefined) rec.noseCam = Boolean(r.noseCam);
        if (r.extViews !== undefined) rec.extViews = Boolean(r.extViews);
        // Its time limit too, the round's end on the game clock (0 none):
        // a change takes the ticket bar's clock from here (`timeLimitAt`).
        if (Number.isFinite(r.timeLimit)) (rec.limits ??= []).push({ t, limit: r.timeLimit });
        return;
      case 'scoreTable': {
        // The server's ScoreManager points (core.c `sample_points`), under
        // round-state.js's `SCORE_DEFAULTS` keys.
        const table = {};
        for (const [from, to] of [['kill', 'kill'], ['death', 'death'], ['tk', 'tk'], ['capture', 'capture'],
          ['attack', 'attack'], ['defence', 'defence'], ['objective', 'objective'], ['objectiveTk', 'objectivetk']]) {
          if (Number.isFinite(r[from])) table[to] = r[from];
        }
        if (Object.keys(table).length) rec.scoreTable = { ...(rec.scoreTable ?? {}), ...table };
        return;
      }
      case 'gameStatus':
        if (!played && (r.status === 2 || r.status === 5) && rec.roundEnded === Infinity) rec.roundEnded = t;
        // A server recording names the result at the end: the ScoreManager's
        // winner and victory type (ROUND-5, ROUND-6). The played round's
        // first end's stands.
        if ((r.status === 2 || r.status === 5) && Number.isInteger(r.winner) && !rec.roundResult
            && (!played || t >= rec.roundEnded)) {
          rec.roundResult = { t, winner: r.winner, victory: Number.isInteger(r.victory) ? r.victory : null };
        }
        // The round began inside the recording only when PREGAME (3) came
        // first: a join mid-round is sent PLAYING straight away
        // (replay_20260927-001120 joined 277 s into its round).
        if (r.status === 3) sawPregame = true;
        if (!played && r.status === 1 && rec.roundStarted === null && sawPregame) rec.roundStarted = t;
        // The server sends every client the status again whenever someone
        // joins (ten "round playing" in replay_20260927-203459, each a
        // millisecond after a createPlayer): a row is a change. A file begun
        // after the join has missed the status the join was sent, and
        // PLAYING then is only the first repeat.
        if (r.status !== lastStatus && !(lastStatus === null && beganAfterJoin && r.status === 1)) {
          row(t, 'round', GAME_STATUS[r.status] ?? `game status ${r.status}`);
        }
        lastStatus = r.status;
        return;
      case 'dbComplete':
        joined = t;
        return;
      case 'createObject': {
        if (r.netId) {
          const life = serverFile ? serverLifeFor(r.netId, t, { tmpl: r.tmpl }) : lifeFor(r.netId, t);
          if (r.tmpl) life.tmpl = r.tmpl;
          if (r.tid) {
            life.tid = r.tid;
            if (r.tmpl) tidNames.set(r.tid, r.tmpl);
          }
          // A spawn point that is not all numbers is none: the camera and
          // the body are placed from it.
          if (vec3(r.pos) && vec3(r.rot)) life.pose = { p: r.pos, q: eulerToQuaternion(r.rot) };
          life.created = Math.min(life.created, t);
          life.announced = true;
        }
        return;
      }
      case 'destroyObject': {
        if (r.netId) {
          const life = current.get(r.netId);
          if (life && life.destroyed === Infinity) {
            life.destroyed = t;
            closeReplicated(life, t);
          } else {
            // An object the recording never saw made or sampled: one the join
            // made before the file began, out of range (replay-standins.js).
            rec.unseenDestroys.push({ t, nid: r.netId });
          }
        }
        return;
      }
      case 'control':
        // `PlayerControlObject`: the object a player now controls -- his
        // soldier on spawning, his free camera when he dies.
        if (r.pid !== undefined && r.netId) nidEvents.push({ t, pid: r.pid, nid: r.netId });
        return;
      case 'enterVehicle':
        if (r.pid !== undefined && r.netId) {
          deferred.push({ t, type: 'enter', pid: r.pid, nid: r.netId });
          nidEvents.push({ t, pid: r.pid, nid: r.netId });
          rec.matchable.push({ t, kind: 'enterVehicle' });
        }
        return;
      case 'exitVehicle':
        // Flag 1 is the round-end teardown, as in the binary file's 0x0b.
        if (r.flag) return;
        if (r.pid !== undefined) {
          deferred.push({ t, type: 'exit', pid: r.pid });
          rec.exits.push({ t, pid: r.pid });
          rec.matchable.push({ t, kind: 'exitVehicle' });
        }
        return;
      case 'pickupKit':
        rec.matchable.push({ t, kind: 'pickupKit' });
        if (r.netId) kitMarks.push({ t, nid: r.netId });
        if (r.pid !== undefined && r.netId) kitPickups.push({ t, pid: r.pid, nid: r.netId });
        return;
      case 'setLevel':
        rec.level = String(r.level || '').split('/').filter(Boolean).pop() || rec.level;
        rec.modeFile = r.mode || rec.modeFile;
        // The server's nametag caps, near and scope (SetLevel's settings,
        // HUD-16; the relay writes them): kept only where written.
        if (Array.isArray(r.nameTags) && r.nameTags.length === 2) rec.nameTags = { near: r.nameTags[0], scope: r.nameTags[1] };
        return;
      case 'simStart':
        if (Number.isFinite(r.worldTime)) rec.clocks.push({ t, seconds: r.worldTime, exact: true });
        return;
      case 'clock':
        if (Number.isFinite(r.worldTime)) {
          rec.clocks.push({ t, seconds: r.worldTime, exact: false,
            ...(Number.isFinite(r.timeLimit) ? { limit: r.timeLimit } : {}) });
        }
        rec.timeLimit = r.timeLimit ?? rec.timeLimit;
        return;
      case 'serverName':
        rec.server = r.name ?? rec.server;
        return;
      case 'serverInfo':
        // The current campaign entry is a fallback for missing active mod metadata.
        if ((!rec.mod || r.modSource !== 'campaignEntry') && r.mod) rec.mod = r.mod;
        return;
      case 'projPool':
        projectilePool(t, r.tid, r.netId, r.count, r.tmpl);
        return;
      case 'roundStats':
        roundStat(t, r.stat, r.pid, r.rows ?? []);
        return;
      case 'hitFrom':
        hitTaken(t, r.dir, r.strength, r.pid);
        return;
      case 'heal': {
        // A visit of a medic, an engineer or a depot (core.c `heal_heard`):
        // one record as it starts, one with `end` once a second passed with no
        // heal, `last` the last heal's stamp. One log row a visit.
        if (!['medpack', 'repair', 'depot'].includes(r.kind)) return;
        const key = healKey(r);
        if (r.end) {
          const open = openHeals.get(key);
          if (open) {
            open.t1 = Number.isFinite(r.last) ? r.last : t;
            openHeals.delete(key);
          }
          return;
        }
        const visit = {
          t, t1: Infinity, kind: r.kind,
          pid: Number.isInteger(r.pid) && r.pid >= 0 ? r.pid : null,
          to: Number.isInteger(r.to) && r.to >= 0 ? r.to : null,
          obj: Number.isInteger(r.obj) ? r.obj : null,
          depot: Number.isInteger(r.depot) ? r.depot : null,
        };
        rec.heals.push(visit);
        openHeals.set(key, visit);
        if (visit.kind === 'medpack') {
          row(t, 'supply', visit.to === visit.pid
            ? `${playerName(visit.pid, t)} healed themselves`
            : `${playerName(visit.pid, t)} healed ${visit.to !== null ? playerName(visit.to, t) : 'a soldier'}`);
        } else if (visit.kind === 'repair') {
          row(t, 'supply', `${playerName(visit.pid, t)} repaired a vehicle`);
        } else {
          row(t, 'supply', visit.to !== null ? `${playerName(visit.to, t)} healed at a depot` : 'a vehicle repaired at a depot');
        }
        return;
      }
      case 'flagHolder':
        flagHeld(t, r.pid, r.flag);
        return;
      case 'fire':
        // v3's shot: the recording player's own trigger press, from his input
        // (so one per press, not per round, and nobody else's). `weapon` is
        // the template of the object he controlled -- his soldier on foot --
        // and `pos`/`dir` that object's origin and forward axis.
        rec.fires.push({ t, pid: r.pid, kind: r.kind, weapon: r.weapon, pos: r.pos, dir: r.dir, press: true });
        return;
      case 'raw':
        parseRaw(r, t);
        return;
      case 'spawnPick':
        // The spawn screen's choice, a server recording's. Kept as data only:
        // a replay never shows the spawn screen.
        (rec.spawnPicks ??= []).push({ t, pid: r.pid, group: r.group, kit: r.kit });
        return;
      default:
        return;
    }
  }

  for (const line of lines) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      rec.skipped += 1;
      continue;   // a crash can cut the last line short
    }
    // A record the recorder cannot have written (not an object, a time before
    // the file or beyond any round) is left out: one garbled time stretched
    // the round to it, and everything that walks the round walked that far.
    const t = typeof r?.t === 'number' ? r.t : 0;
    if (!r || typeof r !== 'object' || !(t >= 0 && t <= LONGEST_RECORDING)) {
      rec.skipped += 1;
      continue;
    }
    if (t > rec.duration) rec.duration = t;
    // A record that is not what its kind says (a list that is not one, a
    // field of the wrong type) is left out with whatever it held, not the
    // whole recording with it.
    try {
      switch (r.k) {
        case 'h':
          rec.version = r.v ?? 1;
          rec.start = r.start ?? '';
          rec.merged = Array.isArray(r.merged) ? r.merged : null;
          // Different builds can share one recorder version.
          rec.recorder = String(r.plus ?? '') || null;
          rec.engine = recordingEngine(r);
          rec.recorderBuild = r.build ? String(r.build) : null;
          serverFile = /^server-replay-recorder/.test(String(r.plus ?? ''));
          rec.serverFile = serverFile;
          rec.sampleHz = Number.isFinite(r.hz) && r.hz > 0 ? r.hz : null;
          break;
        case 'e':
          // An event with `ago` arrived before the file began and heads it (a
          // file begun after the join, bf42plus ea600c1 and later): the join's
          // own, and the objects, pools, kits and players it made. What it made
          // was there at the file's start, not spawned during it.
          if (r.ago !== undefined) joined = Math.max(joined, t);
          parseEvent(r, t);
          break;
        case 'o': {
          if (!Number.isFinite(r.id)) break;
          const life = serverFile ? serverLifeFor(r.id, t, { gid: r.gid, tmpl: r.tmpl }) : lifeFor(r.id, t);
          if (!life.tmpl) life.tmpl = r.tmpl || '';
          if (!life.tid) life.tid = r.tid || 0;
          life.team = r.team ?? life.team;
          if (r.maxhp) {
            life.maxhp = r.maxhp;
            life.crit = r.crit ?? 0;
          }
          if (r.tmpl && r.tid) tidNames.set(r.tid, r.tmpl);
          closeReplicated(life, t);
          life.replicated.push([t, Infinity]);
          break;
        }
        case 's':
          for (const o of r.o) {
            // A sample that is not a place and a rotation is left out: drawn,
            // it put the camera over it, and every voice near it, at no
            // position.
            if (!sampleOk(o)) {
              rec.skipped += 1;
              continue;
            }
            lifeFor(o[0], t).keys.add(t, o[1], o[2], o[3], o[4], o[5], o[6], o[7]);
          }
          break;
        case 'd': {
          const life = current.get(r.id);
          if (life) closeReplicated(life, t);
          break;
        }
        case 'p':
          // [pid, team, vehicle] from v1; v4 appends [root, seat]: the hull the
          // controlled object belongs to and the seat's place among its nested
          // PlayerControlObjects, 0 for the root seat itself.
          for (const entry of r.p) {
            if (!Array.isArray(entry) || !Number.isFinite(entry[0]) || !Number.isFinite(entry[2])) continue;
            const [pid, team, nid] = entry;
            rec.control.push({ t, pid, team, nid });
            if (team === 1 || team === 2) noteTeam(pid, t, team);
            nidEvents.push({ t, pid, nid });
            if (entry.length >= 5 && entry[3] >= 0) {
              if (!rec.seats.has(pid)) rec.seats.set(pid, []);
              rec.seats.get(pid).push({ t, nid, root: entry[3], seat: entry[4] });
            }
          }
          break;
        case 'a':
          for (const [nid, hp] of r.a) {
            if (!Number.isFinite(nid) || !Number.isFinite(hp)) continue;
            const life = lifeFor(nid, t);
            const last = life.hp[life.hp.length - 1];
            if (!last || last.hp !== hp) life.hp.push({ t, hp });
          }
          break;
        case 'cp': {
          if (r.tmpl) cpTemplates.add(r.tmpl);
          const before = cpState.get(r.id);
          const name = r.name ?? before?.name ?? `control point ${r.id}`;
          // The first team a point reports (-1 until the server sets it) is
          // where the round opened it; a change after that is play. A capture
          // goes through neutral: 2, then 0 as the flag comes down, then 1 as
          // the attackers raise theirs (Landing_Beach at 185.5 and 195.5 s in
          // replay_20260927-075756), so a point turning to a side from neutral
          // is taken as well as one turning from the other side. A client's
          // -1 that outlasts the join (CP_JOIN_SETTLE) was a neutral point it
          // was never sent a side for, and the side it then turns to is taken
          // from neutral; one that arrives within it is how the round stood.
          const seen = before?.seen ?? t;
          const fromNeutral = Boolean(before) && !before.opened && r.team > 0 && t - seen > CP_JOIN_SETTLE;
          const opened = Boolean(before?.opened) || r.team >= 0;
          cpState.set(r.id, { name, team: r.team, opened, seen });
          if (!rec.controlPoints.has(r.id)) {
            rec.controlPoints.set(r.id, { id: r.id, name, tmpl: r.tmpl ?? '', pos: r.pos ?? null, changes: [] });
          }
          const point = rec.controlPoints.get(r.id);
          point.name = name;
          if (r.team >= 0 && point.changes[point.changes.length - 1]?.team !== r.team) point.changes.push({ t, team: r.team });
          if ((before?.opened && r.team > 0 && before.team !== r.team) || fromNeutral) {
            rec.captures.push({ t, id: r.id, name, team: r.team, from: fromNeutral ? 0 : before.team });
            row(t, 'flag', `${name} taken by ${teamName(r.team)}`);
          }
          break;
        }
        case 'cpt': {
          // A point's capture law as the server ran it (server recorder, from
          // 2026-11-01): the state at ControlPoint+0x17c, the getting team
          // +0x170, the get and lose timers +0x16c / +0x168, and on a file's
          // first row of a point the template's full times (AI-100, NET-16).
          // No client is sent these, so only a server file has them
          // (replay-capture.js reads them; features/capture-progress-rings).
          const point = rec.controlPoints.get(r.id);
          if (!point || !Number.isFinite(r.state) || !Number.isFinite(r.get) || !Number.isFinite(r.lose)) {
            rec.skipped += 1;
            break;
          }
          if (Number.isFinite(r.timeToGet)) point.timeToGet = r.timeToGet;
          if (Number.isFinite(r.timeToLose)) point.timeToLose = r.timeToLose;
          (point.timers ??= []).push({ t, state: r.state, by: Number.isFinite(r.by) ? r.by : 0, get: r.get, lose: r.lose });
          rec.cpTimers = true;
          break;
        }
        case 'chat':
          rec.chat.push({ t, pid: r.pid, team: r.team, text: chatText(r.text) });
          break;
        case 'f':
          // v4: one round leaving a weapon, any weapon the client simulates.
          // `id` the root object it hangs under, `w` the weapon's template,
          // `p`/`d` the muzzle and the round's direction.
          // A server recording marks a bot's fake round (`fake`, AI-134):
          // the shot ran, no projectile was made, the AI rolled the hit.
          rec.fires.push({ t, pid: r.pid ?? null, nid: r.id ?? null, kind: r.alt ? 2 : 1,
                           weapon: r.w ?? '', pos: vec3(r.p), dir: vec3(r.d), press: false,
                           local: Boolean(r.local), ...(r.fake ? { fake: true } : {}) });
          break;
        case 'hg':
          // The server credited a round of `pid`'s with damage (IMP-11).
          if (Number.isFinite(r.pid)) rec.hitsGiven.push({ t, pid: r.pid, tid: r.tid ?? null, tmpl: r.tmpl ?? null });
          break;
        case 'i':
          // A projectile collision on the server, barrel to contact (IMP-9).
          rec.impacts.push({ t, pid: Number.isFinite(r.pid) ? r.pid : -1, tid: r.tid ?? null, tmpl: r.tmpl ?? null,
                             origin: vec3(r.o), point: vec3(r.p), obj: Number.isFinite(r.obj) ? r.obj : -1, dmg: Boolean(r.dmg) });
          break;
        case 'pn':
          // A projectile root enabled: a flight begins. A key is the map's
          // own (a projectile has no net id), reused by its pool.
          for (const entry of r.o ?? []) {
            if (!Array.isArray(entry) || !Number.isFinite(entry[0])) continue;
            const open = openFlights.get(entry[0]);
            if (open) open.t1 = t;
            newFlight(entry[0], entry[1], t);
          }
          break;
        case 'pj':
          for (const e of r.o ?? []) {
            if (!Array.isArray(e) || e.length < 4 || !(Number.isFinite(e[0]) && Number.isFinite(e[1])
                && Number.isFinite(e[2]) && Number.isFinite(e[3]))) {
              rec.skipped += 1;
              continue;
            }
            // A place with no `pn` before it (a file cut and rejoined) is a
            // flight of no named template.
            const flight = openFlights.get(e[0]) ?? newFlight(e[0], '', t);
            flight.track.add(t, e[1], e[2], e[3], 0, 0, 0, 1);
          }
          break;
        case 'pd':
          for (const key of r.o ?? []) {
            const flight = openFlights.get(key);
            if (!flight) continue;
            flight.t1 = t;
            openFlights.delete(key);
          }
          break;
        case 'hm':
          // The recording player's crosshair hit mark went up: `at` is when.
          if (Number.isFinite(r.pid)) {
            if (!rec.hitMarks.has(r.pid)) rec.hitMarks.set(r.pid, []);
            rec.hitMarks.get(r.pid).push(Number.isFinite(r.at) ? r.at : t);
          }
          break;
        case 'lod':
          // A server recording's bots' AI LOD, `[pid, lod]` on change
          // (AI-136; features/server-replay-recorder). A client has none.
          for (const [pid, lod] of r.o ?? []) {
            if (!Number.isFinite(pid) || !Number.isFinite(lod)) continue;
            if (!rec.lods.has(pid)) rec.lods.set(pid, []);
            const list = rec.lods.get(pid);
            if (list[list.length - 1]?.lod !== lod) list.push({ t, lod });
          }
          break;
        case 'jn':
          // A moving part's name, on first sight: `[root, part, template]`, and
          // from v5 where it sits in its root's frame, `x, y, z` (BF1942's; the
          // viewer's has z negated). A v4 recorder keyed every part 0 -- a child
          // networkable has no id of its own -- so a v4 file's parts cannot be
          // told apart by key and are not put on nodes; its `j` runs are kept
          // per hull instead (`keyedParts`).
          if (rec.version === 4) break;
          for (const [root, nid, name, x, y, z] of r.o) {
            const part = jointOf(root, nid);
            part.name = name;
            part.since = t;
            if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) part.pos = [x, y, -z];
          }
          break;
        case 'j':
          // A moving part's rotation relative to its root object (a turret's
          // traverse, a gun's elevation), `[root, part, qx, qy, qz, qw]`.
          if (rec.version === 4) {
            keyedRuns(t, r.o ?? []);
            break;
          }
          for (const [root, nid, qx, qy, qz, qw] of r.o) {
            if (!rotationOk(qx, qy, qz, qw)) continue;
            jointOf(root, nid).keys.add(t, qx, qy, qz, qw);
          }
          break;
        case 'g':
          // v4: an engine, `[root, revs, throttle servo, flags, gear, engine]`:
          // flags 1 running, 2 disabled by damage.
          for (const [root, revs, throttle, flags, gear, nid] of r.o) {
            if (!Number.isFinite(revs)) continue;
            if (!rec.engines.has(root)) rec.engines.set(root, new Map());
            const engines = rec.engines.get(root);
            const key = nid ?? root;
            if (!engines.has(key)) engines.set(key, []);
            engines.get(key).push({ t, revs, throttle, running: Boolean(flags & 1), disabled: Boolean(flags & 2), gear });
          }
          break;
        case 'st':
          // v4: a soldier's body, `[soldier, lower state, upper state, aim
          // pitch, torso twist, held item, state bits]`.
          for (const [nid, lower, upper, pitch, twist, item, bits] of r.o) {
            if (!rec.stances.has(nid)) rec.stances.set(nid, []);
            // An aim that is not a number is his aim level: the view is laid
            // on it.
            rec.stances.get(nid).push({
              t, lower, upper,
              pitch: Number.isFinite(pitch) ? pitch : 0,
              twist: Number.isFinite(twist) ? twist : 0,
              item, bits,
            });
          }
          break;
        case 'kh':
          // A jet pack's heat and state (bf42plus `kh`), as the game's HUD
          // reads them (menu::Soldier::update): [soldier nid, heat 0 cool to
          // 1 overheated, state 0 burning, 1 idling, 2 overheated, 3 off,
          // 4 waiting on its activater]. On change.
          for (const entry of r.o ?? []) {
            if (!Array.isArray(entry) || entry.length < 3 || !entry.slice(0, 3).every(Number.isFinite)) continue;
            const [nid, heat, state] = entry;
            if (!rec.kitHeat.has(nid)) rec.kitHeat.set(nid, []);
            rec.kitHeat.get(nid).push({ t, heat, state });
          }
          break;
        case 'am':
          // A server recording's held-weapon magazines, on change (core.c
          // `held_ammo`): [soldier nid, loaded, reserve, spares, item],
          // FireArms::mags() of the weapon in his hands (FA-8, FA-12).
          for (const entry of r.o) {
            if (!Array.isArray(entry) || entry.length < 5 || !entry.slice(0, 5).every(Number.isFinite)) continue;
            const [nid, mag, reserve, spares, item] = entry;
            if (!rec.ammo.has(nid)) rec.ammo.set(nid, []);
            rec.ammo.get(nid).push({ t, mag, reserve, spares, item });
          }
          break;
        case 'ps':
          // A server recording's board counters, on change: [pid, score, kills,
          // deaths, ping, gold, silver, bronze] (core.c, BFPlayer +0xc0, +0xa4,
          // +0xa0, +0x94, +0xe8..+0xf0; ledger MEME-25, ROUND-9).
          for (const entry of r.ps) {
            if (!Array.isArray(entry) || entry.length < 5 || !entry.slice(0, 5).every(Number.isFinite)) continue;
            const [pid, score, kills, deaths, ping] = entry;
            const medals = entry.length >= 8 && entry.slice(5, 8).every(Number.isFinite) ? entry.slice(5, 8) : null;
            if (!rec.playerStats.has(pid)) rec.playerStats.set(pid, []);
            rec.playerStats.get(pid).push({ t, score, kills, deaths, ping, medals });
          }
          break;
        case 'tk':
          // Both sides' tickets, the client's ScoreManager's (from bf42plus
          // e692f14), written whenever either moves. Joined mid-round, it reads
          // 0 a side until the server's first count (replay_20260928-133433:
          // 0 and 0 at 13.0 s, 348 and 211 at 13.8 s), and a count before any
          // real one is no count: the round's first shows from its start.
          if (Array.isArray(r.v) && r.v.length >= 2 && (rec.tickets.length || r.v[0] || r.v[1])) {
            rec.tickets.push({ t, v: [r.v[0], r.v[1]] });
          }
          break;
        case 'anim':
          // v4: the engine's animation state table, once: `[index, name, flags]`.
          // A recorder that refused the table says so here instead of writing
          // nothing (`skipped` states against `limit`), so the file explains
          // itself rather than merely lacking a row.
          if (r.skipped) rec.animStatesSkipped = { count: r.skipped, limit: r.limit ?? null };
          for (const [index, name, flags] of r.states ?? []) rec.animStates[index] = { name, flags };
          break;
        case 'roster':
          // Who was playing when a file begun after the join began (bf42plus
          // ea600c1): `[pid, team, ai, name, local]`, local the recording
          // player. Their createPlayer events all went by before the file.
          beganAfterJoin = true;
          for (const [pid, team, ai, name, local] of r.p ?? []) {
            // A player the file already knows from his held createPlayer (a
            // recorder after ea600c1) joined on the side he had then: the
            // roster has the side he is on as the file begins.
            const known = rec.players.get(pid);
            if (known) {
              if (team === 1 || team === 2) noteTeam(pid, t, team);
              if (local) known.local = true;
              continue;
            }
            startSession(pid, t, {
              name, team, ai: Boolean(ai), joinNid: null, joinKitNid: null, camNid: null, local: Boolean(local),
            });
          }
          break;
        default:
          break;
      }
    } catch {
      rec.skipped += 1;
    }
  }

  // Every list a time is looked up in is searched by halves, which takes it
  // in time order. The recorder writes in order; a file that is not (joined
  // by hand, or by a recorder whose clock went back) is put in order here
  // rather than answered wrongly: two samples out of order divided by
  // nothing and placed a man at no position.
  const byTime = (a, b) => a.t - b.t;
  const ordered = list => {
    if (list instanceof SampleTrack) {
      list.trim();
      for (let i = 1; i < list.length; i++) {
        if (list.time(i) < list.time(i - 1)) {
          list.sortByTime();
          return;
        }
      }
      return;
    }
    for (let i = 1; i < list.length; i++) {
      if (list[i].t < list[i - 1].t) {
        list.sort(byTime);
        return;
      }
    }
  };
  for (const life of rec.lives) {
    ordered(life.keys);
    ordered(life.hp);
  }
  for (const list of rec.stances.values()) ordered(list);

  // A file whose `st` rows name states that no `anim` row explains. The
  // recorder writes the table once per round and skipped it whenever the mod's
  // was bigger than its own sanity bound (bf42plus `MAX_ANIM_STATES`, 4,096
  // until 2026-10-18): vanilla's table is 1,395 states and cleared it, every
  // FHSW-family one is ~58,000 and did not, so those rounds carry thousands of
  // stance records and nothing to read them with. `bodyAt` then resolves a null
  // state for everyone and falls back to standing, so nobody crouches or goes
  // prone, nothing fires or reloads, the first-person weapon is unreadable, and
  // a man crawling below `gait-select.js`'s walk band draws the idle clip while
  // he translates -- he slides. None of it is recoverable here, because the
  // names were never written; this says so once instead of drawing a round of
  // sliding soldiers in silence.
  if (rec.stances.size && !rec.animStates.some(Boolean)) {
    const skipped = rec.animStatesSkipped;
    const why = skipped
      ? `the recorder refused it: ${skipped.count} states against its ${skipped.limit ?? '?'} limit`
      : 'the recorder wrote no table at all, and no reason (it predates saying so)';
    const who = recorderStamp(rec) || 'an unknown recorder';
    console.warn(
      `replay: ${rec.stances.size} soldiers carry recorded animation states, but this file has no `
      + `"anim" state table -- ${why}. Stance, firing, reloading and the first-person weapon cannot `
      + 'be read, and movement slower than the walk band draws as a slide. Written by '
      + `${who}; re-record with a build that clears the mod's table to capture it.`);
  }

  for (const list of rec.seats.values()) ordered(list);
  for (const list of rec.lods.values()) ordered(list);
  for (const parts of rec.joints.values()) for (const part of parts.values()) ordered(part.keys);
  for (const engines of rec.engines.values()) for (const list of engines.values()) ordered(list);
  for (const list of rec.kitHeat.values()) ordered(list);

  // Everyone else the recording shows playing. A file begun after the join
  // (recording switched on mid-round) by a recorder that wrote no roster has
  // no createPlayer for anyone already in the round: the chat names whoever
  // talked, and his player records carry every player's side.
  const sides = new Map();
  for (const { pid, team } of rec.control) sides.set(pid, team);
  for (const pid of new Set([...spoken.keys(), ...sides.keys()])) {
    if (rec.players.has(pid)) continue;
    const said = spoken.get(pid);
    const session = startSession(pid, 0, {
      name: said?.name, team: sides.get(pid) ?? said?.team ?? 0,
      // Bots do not talk; of a silent player the recording cannot say.
      ai: said ? false : null,
      joinNid: null, joinKitNid: null, camNid: null,
    });
    // His sides as his player records had them.
    session.teams = [];
    for (const c of rec.control) {
      if (c.pid !== pid || (c.team !== 1 && c.team !== 2)) continue;
      if (session.teams[session.teams.length - 1]?.team !== c.team) session.teams.push({ t: c.t, team: c.team });
    }
  }

  // Names for lives announced only by template id (before v3), from any object
  // of the same template the client did replicate.
  for (const life of rec.lives) {
    if (!life.tmpl && life.tid) life.tmpl = tidNames.get(life.tid) || '';
    classify(life);
    if (life.soldier) standOnFeet(life);
    life.kit = false;   // marked below, by time
    life.controlPoint = cpTemplates.has(life.tmpl);
    // DataBaseComplete arrives after the join-time burst of creations, so
    // whether an object spawned during play can only be decided here.
    life.spawnedLate = Boolean(life.announced) && life.created > joined + 1;
  }
  // A kit is the life a pickup (0x23, a server file's pickupKit) names at the
  // pickup's time, as each soldier's kit is bound below, and whatever a
  // player carried at the join, before any pickup; and anything else of a
  // template a kit was: a kit dropped by a dead man lies on the ground as the
  // same template until somebody takes it. A server file reuses ids within
  // the window (soldier 789 at 21.7 s, kit 789 at 731 s of replay_1791103311),
  // and a mark by id alone landed on the soldier's life; the template spread
  // then made every BritishSoldier a kit. A man, his camera, a control point
  // and anything with hit points (`maxhp`: every soldier and hull has an
  // Armor component, no kit has one) is never a kit, nor is anything of
  // their templates, whatever id a pickup named.
  const notKitLife = life => life.soldier || life.camera || life.controlPoint || life.maxhp > 0;
  const notKitTemplates = new Set(rec.lives.filter(l => l.tmpl && notKitLife(l)).map(l => l.tmpl.toLowerCase()));
  const mayBeKit = life => !notKitLife(life) && !(life.tmpl && notKitTemplates.has(life.tmpl.toLowerCase()));
  for (const { t, nid } of kitMarks) {
    const kit = lifeAtIn(rec.lives, nid, t + 0.5);
    if (kit && mayBeKit(kit)) kit.kit = true;
  }
  const allSessions = [...rec.sessions.values()].flat();
  for (const player of allSessions) {
    const kit = player.joinKitNid ? lifeAtIn(rec.lives, player.joinKitNid, player.joinT) : null;
    if (kit && mayBeKit(kit)) kit.kit = true;
  }
  const kitTemplates = new Set(rec.lives.filter(l => l.kit && l.tmpl).map(l => l.tmpl.toLowerCase()));
  for (const life of rec.lives) {
    if (!life.kit && life.tmpl && kitTemplates.has(life.tmpl.toLowerCase()) && mayBeKit(life)) life.kit = true;
  }
  // A round is anything else of a template a pool made: the boats at the
  // join laid mines from pools the recording never saw made.
  const poolTemplates = new Set(rec.lives.filter(l => l.pooled && l.tmpl).map(l => l.tmpl.toLowerCase()));
  markRounds(rec, tmpl => poolTemplates.has(tmpl.toLowerCase()));

  // The round-end tallies, named where the recording knows the template, one
  // feed row a player.
  for (const [pid, entry] of rec.roundStats) {
    const words = [];
    for (const stat of ['destroyed', 'fired', 'hit']) {
      for (const row of entry[stat]) row.tmpl = row.tmpl || tidNames.get(row.tid) || `template ${row.tid}`;
      if (entry[stat].length) words.push(`${stat} ${entry[stat].map(x => `${x.tmpl} x${x.n}`).join(', ')}`);
    }
    if (words.length) row(entry.t, 'stats', `${playerName(pid, entry.t)}: ${words.join('; ')}`);
  }

  // Who controlled what, per player, as a list of changes in time order.
  rec.playerNids = new Map();
  nidEvents.sort((a, b) => a.t - b.t);
  for (const { t, pid, nid } of nidEvents) {
    if (!rec.playerNids.has(pid)) rec.playerNids.set(pid, []);
    const list = rec.playerNids.get(pid);
    const last = list[list.length - 1];
    if (last && last.nid === nid) continue;
    list.push({ t, nid });
  }

  // Each soldier's player: a soldier object is made for one spawn of one
  // player, and whoever controls it is its owner for its whole life.
  const livesOf = new Map();
  for (const life of rec.lives) {
    if (!livesOf.has(life.nid)) livesOf.set(life.nid, []);
    livesOf.get(life.nid).push(life);
  }
  for (const [pid, list] of rec.playerNids) {
    for (const { t, nid } of list) {
      const life = lifeAtIn(rec.lives, nid, t);
      if (life?.soldier && life.pid === undefined) life.pid = pid;
    }
  }
  // The control can come before the recording first sees the soldier: a man
  // who spawned out of range, or one alive when a file begun mid-round
  // opened (soldiers 806, 814 and 740 of replay_20260927-203459 are held
  // from 0.0 s and first seen at 8.5 s). His is then the life of that id his
  // hold on it overlaps; without it the man had no death, corpse or kit.
  for (const [pid, list] of rec.playerNids) {
    list.forEach(({ t, nid }, i) => {
      const until = list[i + 1]?.t ?? Infinity;
      for (const life of livesOf.get(nid) ?? []) {
        if (life.soldier && life.pid === undefined && life.created < until && life.destroyed > t) life.pid = pid;
      }
    });
  }

  // Each soldier's kits: what his player picked up at the spawn (0x23), or
  // carried at the join (CreatePlayer's kit id), then every kit he swapped
  // for off the ground in that life, in time order (`life.kits`, read with
  // `kitAt`); `kitTemplate` is the first, the one he spawned in. Never another
  // player's, and never a life that is no kit (a pickup naming a hull's id).
  // One kit a life, the last pickup's, drew BF6 of 8t224pppqe with the
  // German_Scout rifle he took off a corpse at 179.6 s from his spawn at 21 s,
  // while he spawned a medic and fired the Mp40 at 59 s.
  const soldierOf = (pid, t) => {
    let best = null;
    for (const life of soldierLivesOf(rec, pid)) {
      if (life.created > t + 0.5 || t >= life.destroyed) continue;
      if (!best || life.created > best.created) best = life;
    }
    if (best) return best;
    // A soldier the recording first sees after the pickup: the one he holds.
    const held = controlledAt(rec, pid, t + 0.5);
    return (livesOf.get(held) ?? [])
      .filter(l => l.soldier && l.pid === pid && l.destroyed > t)
      .sort((a, b) => a.created - b.created)[0] ?? null;
  };
  // Each kit object he was given or picked up, with the items it was made
  // with (`life.kitItems`, read with `rolledItem`): a rolled bundle's variant
  // is named only there (`kitItemsOf`).
  for (const { t, pid, nid } of [...kitPickups].sort((a, b) => a.t - b.t)) {
    const soldier = soldierOf(pid, t);
    const kit = lifeAtIn(rec.lives, nid, t + 0.5);
    if (!soldier || !kit?.kit || !kit.tmpl) continue;
    soldier.kits ??= [];
    if (soldier.kits[soldier.kits.length - 1]?.tmpl !== kit.tmpl) soldier.kits.push({ t, tmpl: kit.tmpl });
    (soldier.kitItems ??= []).push({ t, items: kitItemsOf(rec, kit) });
  }
  for (const player of allSessions) {
    const soldier = player.joinNid ? lifeAtIn(rec.lives, player.joinNid, player.joinT) : null;
    if (!soldier?.soldier || soldier.kits?.length) continue;
    if (soldier.pid === undefined) soldier.pid = player.pid;
    const kit = player.joinKitNid ? lifeAtIn(rec.lives, player.joinKitNid, player.joinT) : null;
    if (kit?.kit && kit.tmpl) {
      soldier.kits = [{ t: player.joinT, tmpl: kit.tmpl }];
      soldier.kitItems = [{ t: player.joinT, items: kitItemsOf(rec, kit) }];
    }
  }
  for (const life of rec.lives) if (life.kits?.length) life.kitTemplate = life.kits[0].tmpl;
  // A rolled item a man used names itself in his rounds (`f`'s weapon). The file sends a kit's item objects to the recording player
  // alone (qmdbfsw5se: kit 4063's items never came, its owner's four smoke grenades did, each `RandomSmokeItem4Type113`), so every
  // round is also an item of the kit object he held when he fired it (`kitItems`, `rolledItem`).
  for (const f of rec.fires) {
    if (f.nid == null || !f.weapon) continue;
    const life = (livesByNid(rec.lives).byNid.get(f.nid) ?? []).find(l => l.soldier && l.created <= f.t + 0.5 && f.t < l.destroyed);
    if (!life) continue;
    life.kitItems ??= [{ t: life.created, items: [] }];
    let made = life.kitItems[0];
    for (const m of life.kitItems) { if (m.t > f.t) break; made = m; }
    if (!made.items.includes(f.weapon)) made.items.push(f.weapon);
  }

  // Each soldier's death: the score stream's death for his player, else the
  // moment his player stopped controlling him while the body stayed (to his
  // free camera). The body lies until the server removes it (0x06). A death
  // row on the very instant his soldier was made is the life before's: a
  // join's world dump sends the death, the camera and the next soldier in
  // one burst (pid 195 died at 25.226 and was made 7815 at 25.226 in
  // relay-2026-10-24-11-45-43, and 7815 died at 25.941), and taken as
  // 7815's it left his real death with no body.
  for (const life of rec.lives) {
    if (!life.soldier || life.pid === undefined) continue;
    const end = Math.min(life.destroyed, rec.roundEnded);
    const death = rec.deaths.find(d => d.pid === life.pid && d.t > life.created && d.t < end + 0.05);
    if (death) {
      life.diedAt = death.t;
      life.killer = death.killer;
      continue;
    }
    const list = rec.playerNids.get(life.pid) || [];
    const handover = list.find(c => c.t > life.created && c.t < end
      && lifeAtIn(rec.lives, c.nid, c.t)?.camera);
    if (handover) life.diedAt = handover.t;
  }

  // A v4 recording has every round (`f`), the recording player's included;
  // its presses (the input edge v3 recorded) then stay in the feed and fire
  // nothing, or his rounds would fire twice.
  if (rec.fires.some(f => !f.press)) {
    for (const f of rec.fires) if (f.press) f.feedOnly = true;
  }

  // v3's press records name the controlled object's template, which on foot
  // is the soldier. The viewer wants what was in his hands.
  for (const f of rec.fires) {
    if (!f.press || f.pid === undefined || f.pid === null) continue;
    const nid = controlledAt(rec, f.pid, f.t);
    const life = nid !== null ? lifeAtIn(rec.lives, nid, f.t) : null;
    f.soldier = Boolean(life?.soldier);
    if (life?.soldier) f.kitTemplate = kitAt(life, f.t);
  }
  rec.fires.sort((a, b) => a.t - b.t);
  numberBarrels(rec.fires);
  // The server's flights, each to the shot that fired it and the collision
  // that ended it. One the file closed on ends with the file.
  for (const flight of openFlights.values()) flight.t1 = Math.max(flight.t0, rec.duration);
  rec.flights = rec.flights.filter(flight => {
    ordered(flight.track);
    return flight.track.length > 0;
  });
  rec.flights.sort((a, b) => a.t0 - b.t0);
  ordered(rec.impacts);
  linkFlights(rec);
  // One row per trigger press (v3); a v4 recording's every round is too many
  // for the feed. A soldier's weapon is named once the loadouts are known
  // (replay.js), his kit until then.
  for (const f of rec.fires) {
    if (!f.press) continue;
    f.shooter = playerName(f.pid, f.t);
    f.row = row(f.t, 'fire', `${f.shooter} fired ${f.soldier ? (f.kitTemplate ?? 'a weapon') : (f.weapon || 'a weapon')}`);
  }

  const lifeAt = (nid, t) => livesByNid(rec.lives).byNid.get(nid)?.find(l => l.created <= t + 0.5 && t < l.destroyed);

  for (const d of deferred) {
    if (d.type === 'enter') {
      const root = rootOf(rec, d.nid, d.t);
      const what = root?.life.tmpl || lifeAt(d.nid, d.t)?.tmpl || `object ${d.nid}`;
      row(d.t, 'vehicle', `${playerName(d.pid, d.t)} got into ${what}${root?.seat ? ` (seat ${root.seat + 1})` : ''}`);
    } else {
      row(d.t, 'vehicle', `${playerName(d.pid, d.t)} got out`);
    }
  }

  for (const life of rec.lives) {
    if (life.kit || life.controlPoint || life.camera || life.projectile || !life.tmpl) continue;
    for (let i = 1; i < life.hp.length; i++) {
      const before = life.hp[i - 1].hp;
      const after = life.hp[i].hp;
      const t = life.hp[i].t;
      // Below critical damage hit points drain a little every sample; only a
      // real hit, the fire starting and the kill are worth a row.
      if (after <= 0 && before > 0) {
        if (!life.soldier) {
          life.killedAt = t;
          row(t, 'destroyed', `${life.tmpl} destroyed`);
        }
      } else if (after < before - 0.5) {
        if (!life.soldier) row(t, 'damage', `${life.tmpl} hit: ${fmtHp(before)} → ${fmtHp(after)} of ${fmtHp(life.maxhp)}`);
      } else if (life.crit > 0 && before > life.crit && after <= life.crit) {
        row(t, 'damage', `${life.tmpl} on fire`);
      }
    }
    if (life.killedAt !== undefined && life.destroyed !== Infinity) {
      row(life.destroyed, 'removed', `${life.tmpl} wreck removed`);
    }
    if (life.spawnedLate && !life.soldier) row(life.created, 'spawn', `${life.tmpl} spawned`);
    if (life.soldier && life.spawnedLate) rec.matchable.push({ t: life.created, kind: 'spawn' });
  }

  for (const c of rec.chat) {
    // The server's own lines (pid -1, `*Welcome...`) have no speaker.
    const name = c.pid < 0 ? null : playerName(c.pid, c.t);
    const at = c.text.indexOf(': ');
    c.body = name !== null && at > 0 && speakerOf(c.text) === name ? c.text.slice(at + 2) : c.text;
    row(c.t, 'chat', name === null ? c.text : `${name}: ${c.body}`);
    rec.matchable.push({ t: c.t, kind: 'chat', text: c.body.trim() });
  }

  // A death with its own message (4) is `is no more`: a suicide, a fall, a
  // crewman lost with a hull nobody was credited for. A team kill sends one
  // for its victim right after its own line (6, then 4), and the kill log
  // prints both from the one death, so that one is the team kill's.
  for (const d of plainDeaths) {
    const own = rec.kills.some(k => k.victim === d.victim && k.kind === 'teamkill' && Math.abs(k.t - d.t) < 0.25);
    if (!own) rec.kills.push({ t: d.t, kind: 'death', killer: null, victim: d.victim, weapon: null, victimTeam: d.victimTeam });
  }
  rec.kills.sort((a, b) => a.t - b.t);

  // A kill that names no weapon, given the one its killer most likely used
  // (`inferKillWeapon`), beside the server's empty one; its feed row says so.
  const rounds = roundsByPlayer(rec);
  for (const k of rec.kills) {
    if (k.kind !== 'kill' || k.weapon || k.killer === null || k.killer === undefined || k.killer === k.victim) continue;
    const guess = inferKillWeapon(rec, k.killer, k.t, rounds);
    if (!guess) continue;
    k.inferredWeapon = guess.weapon;
    k.inferredFrom = guess.from;
    const line = killRows.get(k);
    if (line) line.text += ` with ${guess.weapon} (inferred)`;
  }

  // The welcome lines head the log, as they head the client's chat: the
  // join's, printed before anything of the round (their own times stay in
  // `rec.welcome`).
  const welcomeRows = rec.events.filter(e => e.welcome);
  if (welcomeRows.length) {
    const first = rec.events.reduce((m, e) => Math.min(m, e.t), Infinity);
    for (const e of welcomeRows) e.t = Math.min(e.t, first);
    rec.events = [...welcomeRows, ...rec.events.filter(e => !e.welcome)];
  }
  rec.events.sort((a, b) => a.t - b.t);
  rec.clocks.sort((a, b) => a.t - b.t);
  rec.limits?.sort((a, b) => a.t - b.t);
  // Players were still being put to their soldiers while the lives were
  // looked up above: whoever asks next indexes them as they now stand.
  lifeIndexes.delete(rec.lives);
  return rec;
}

// --- finding a life -------------------------------------------------------------
//
// A 45-minute public round has thousands of lives (8,290 in
// replay_20260928-161948), and the replay asks which one a network id is at
// a time for every player, hull and prop of every frame. Walking the whole
// list for each question cost most of a frame and seconds of the round's
// reading, so the lives are indexed by id, and by player for his soldiers,
// in the list's own order: every answer is the one a walk of the list gives.
// An index is built on first use and again whenever lives are added
// (replay-standins.js pushes its stand-ins); a life's id and its player are
// set once the recording is read and never change after.

// --- the server's projectile flights -----------------------------------------------

/** Seconds a server sample spans when the header names no rate: the
 *  recorder's own 30 Hz. */
const SERVER_PERIOD = 1 / 30;
/** A shot fires its flight's round inside the tick of the flight's first
 *  sample (`f` is stamped about 2 ms before `pn` in
 *  20261101-104230-elalamein-coop-lod0-rec): it is looked for this many
 *  samples back, and a hair forward. */
const SHOT_BACK = 2;
const SHOT_AHEAD = 0.25;
/** The first sample is a tick out of the barrel (3.3 m for a 100 m/s tank
 *  shell): within this many ticks of the flight's own speed, plus slack (the
 *  Defgun's `f` is 13.9 m behind its round's first place, a long barrel), and
 *  ahead of the muzzle once it is far enough out to say: along the shot's
 *  direction, or at most LATERAL_MAX to its side (a dive bomber's two bombs
 *  leave 3.5 m either side of the rack's one point, 20261013-205342-wake). */
const FIRST_LEG_TICKS = 2.5;
const FIRST_LEG_SLACK = 15;
const FIRST_LEG_GUESS = 150;
const ALONG_FROM = 2;
const ALONG_DOT = 0.9;
const LATERAL_MAX = 6;
/** A collision ends the flight between its last sample and its `pd`: its
 *  point lies within the last leg's travel of the last sample, plus slack;
 *  its fire origin (`i.o`, HFD-4) lies on the linked shot's line, at most
 *  ORIGIN_MATCH off it and ORIGIN_ALONG along it. The origin is where the
 *  round was made, the barrel's matrix that `f` records moved by the
 *  FireArms' `projectilePosition`: 0/0/3 on the Pak40Gun (Liberation of
 *  Caen's own template, which Strasbourg places too), flak38_gun_fire and
 *  the AA barrels, 0/0/9.7 on the Defgun, 0/0/16 and 0/0/-14 on the
 *  battleships' cannons (features/pak40-shell-impacts). */
const IMPACT_SLACK = 3;
const ORIGIN_MATCH = 2;
const ORIGIN_ALONG = 20;

/** Whether fire origin `o` lies on shot `f`'s line: within ORIGIN_MATCH of
 *  it, and no more than ORIGIN_ALONG along it either way. */
function originOnShot(o, f) {
  const vx = o[0] - f.pos[0];
  const vy = o[1] - f.pos[1];
  const vz = o[2] - f.pos[2];
  const dist = Math.hypot(vx, vy, vz);
  if (dist <= ORIGIN_MATCH) return true;
  const dn = f.dir ? Math.hypot(f.dir[0], f.dir[1], f.dir[2]) : 0;
  if (!(dn > 1e-6)) return false;
  const along = (vx * f.dir[0] + vy * f.dir[1] + vz * f.dir[2]) / dn;
  if (Math.abs(along) > ORIGIN_ALONG) return false;
  return Math.sqrt(Math.max(0, dist * dist - along * along)) <= ORIGIN_MATCH;
}

/** `obj[name] = value`, kept out of JSON and spreads: a shot and its flight
 *  point at each other. */
const link = (obj, name, value) => Object.defineProperty(obj, name, { value, writable: true, configurable: true, enumerable: false });

/** The index of the first of `list` (in time order) later than `t`. */
function firstAfter(list, t) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].t > t) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Speed along `track` from sample `i` to `j`, metres a second, or null. */
function legSpeed(track, i, j) {
  if (i < 0 || j >= track.length || j <= i) return null;
  const x = track.data;
  const a = i * POSE_STRIDE;
  const b = j * POSE_STRIDE;
  const dt = x[b] - x[a];
  if (!(dt > 1e-6)) return null;
  return Math.hypot(x[b + 1] - x[a + 1], x[b + 2] - x[a + 2], x[b + 3] - x[a + 3]) / dt;
}

/**
 * Each of `rec.flights` (in time order) to the `f` that fired it and the
 * `i` that ended it (features/replay-feature-sweep-2026-11-01, entry 2).
 * Neither record carries the projectile's key, so the match is by time and
 * place:
 *
 * - the shot is the nearest real `f` (not a bot's fake round, which makes no
 *   projectile) within SHOT_BACK samples before the flight's first, whose
 *   muzzle lies a tick or two of the flight's speed behind that first sample,
 *   along the shot's direction. One shot fires one flight: the server writes
 *   one `f` per barrel.
 * - the impact is the nearest `i` from the last sample to a sample past the
 *   `pd`, whose point lies within the last leg's travel of the last sample
 *   and, when the flight has a shot, whose fire origin lies on that shot's
 *   line (`originOnShot`: the gun's `projectilePosition` puts it up to
 *   16 m down the barrel).
 *
 * Then each flight's drawn path (`drawnPath`). Returns `{ shots, impacts }`,
 * how many flights were linked to each.
 */
export function linkFlights(rec) {
  const period = rec.sampleHz > 0 ? 1 / rec.sampleHz : SERVER_PERIOD;
  const fires = rec.fires ?? [];
  const impacts = rec.impacts ?? [];
  const used = new Set();
  const usedImpacts = new Set();
  let shots = 0;
  let ended = 0;
  for (const flight of rec.flights ?? []) {
    const track = flight.track;
    flight.shot = null;
    flight.impact = null;
    if (!track.length) continue;
    const x = track.data;
    const t0 = x[0];
    const speed0 = legSpeed(track, 0, 1) ?? FIRST_LEG_GUESS;
    const reach = speed0 * FIRST_LEG_TICKS * period + FIRST_LEG_SLACK;
    let best = null;
    for (let i = firstAfter(fires, t0 - SHOT_BACK * period - 1e-6); i < fires.length; i++) {
      const f = fires[i];
      if (f.t > t0 + SHOT_AHEAD * period) break;
      if (f.fake || f.press || used.has(f) || !f.pos || !f.dir) continue;
      const vx = x[1] - f.pos[0];
      const vy = x[2] - f.pos[1];
      const vz = x[3] - f.pos[2];
      const dist = Math.hypot(vx, vy, vz);
      if (dist > reach) continue;
      let off = 0;
      if (dist > ALONG_FROM) {
        const dn = Math.hypot(f.dir[0], f.dir[1], f.dir[2]);
        const dot = dn > 1e-6 ? (vx * f.dir[0] + vy * f.dir[1] + vz * f.dir[2]) / (dist * dn) : 1;
        off = dist * Math.sqrt(Math.max(0, 1 - dot * dot));
        if (dot < ALONG_DOT && !(dot > 0 && off <= LATERAL_MAX)) continue;
      }
      const score = Math.abs(t0 - f.t) / period + off;
      if (!best || score < best.score) best = { f, score };
    }
    if (best) {
      used.add(best.f);
      flight.shot = best.f;
      link(best.f, 'flight', flight);
      shots += 1;
    }
    const last = (track.length - 1) * POSE_STRIDE;
    const tl = x[last];
    const speedEnd = legSpeed(track, track.length - 2, track.length - 1) ?? speed0;
    const until = (Number.isFinite(flight.t1) ? flight.t1 : tl + period) + period;
    let hit = null;
    for (let i = firstAfter(impacts, tl - 1e-3); i < impacts.length; i++) {
      const im = impacts[i];
      if (im.t > until) break;
      if (usedImpacts.has(im) || !im.point) continue;
      const d = Math.hypot(im.point[0] - x[last + 1], im.point[1] - x[last + 2], im.point[2] - x[last + 3]);
      if (d > speedEnd * (im.t - tl + period) + IMPACT_SLACK) continue;
      if (flight.shot?.pos && im.origin && !originOnShot(im.origin, flight.shot)) continue;
      if (!hit || d < hit.d) hit = { im, d };
    }
    if (hit) {
      usedImpacts.add(hit.im);
      flight.impact = hit.im;
      link(hit.im, 'flight', flight);
      ended += 1;
    }
    drawnPath(flight, period);
  }
  return { shots, impacts: ended };
}

/**
 * A flight's path as drawn, read as a life's samples are (`positionAt`,
 * `isReplicated`): `keys` the shot's muzzle a sample before the first place
 * (the first `pj` is a tick out of the barrel), the places, and the impact
 * point at the impact's time; `created` and `destroyed` its span. A flight
 * with neither draws its own samples, and one with no collision ends at its
 * last sample (it was gone by its `pd`).
 */
function drawnPath(flight, period) {
  const track = flight.track;
  const x = track.data;
  const n = track.length;
  const tl = x[(n - 1) * POSE_STRIDE];
  const f = flight.shot;
  const im = flight.impact;
  let keys = track;
  if (f || (im && im.t > tl)) {
    keys = new SampleTrack();
    if (f) keys.add(Math.min(f.t, x[0] - period), f.pos[0], f.pos[1], f.pos[2], 0, 0, 0, 1);
    for (let i = 0; i < n; i++) {
      const o = i * POSE_STRIDE;
      keys.add(x[o], x[o + 1], x[o + 2], x[o + 3], 0, 0, 0, 1);
    }
    if (im && im.t > tl) keys.add(im.t, im.point[0], im.point[1], im.point[2], 0, 0, 0, 1);
    keys.trim();
  }
  flight.keys = keys;
  flight.created = keys.time(0);
  flight.destroyed = keys.time(keys.length - 1);
  flight.replicated = [[flight.created, flight.destroyed + 1e-6]];
}

const lifeIndexes = new WeakMap();

/** `lives` by network id, `Map<nid, life[]>` in list order. */
function livesByNid(lives) {
  let index = lifeIndexes.get(lives);
  if (!index || index.count !== lives.length) {
    const byNid = new Map();
    // Whether every id is a whole number, as the recorder writes them: the
    // seat search below steps through ids one at a time.
    let whole = true;
    for (const life of lives) {
      const list = byNid.get(life.nid);
      if (list) list.push(life);
      else byNid.set(life.nid, [life]);
      if (!Number.isInteger(life.nid)) whole = false;
    }
    index = { count: lives.length, byNid, whole, soldiers: null };
    lifeIndexes.set(lives, index);
  }
  return index;
}

/** Every soldier life of `pid` (`life.pid === pid`), in list order. */
export function soldierLivesOf(rec, pid) {
  const index = livesByNid(rec.lives);
  if (!index.soldiers) {
    index.soldiers = new Map();
    for (const life of rec.lives) {
      if (!life.soldier) continue;
      const list = index.soldiers.get(life.pid);
      if (list) list.push(life);
      else index.soldiers.set(life.pid, [life]);
    }
  }
  return Number.isNaN(pid) ? [] : index.soldiers.get(pid) ?? [];
}

/** The life of `nid` at `t`: the one created by then (half a second of
 *  slack, since a creation and its first use share a packet) and not yet
 *  destroyed. */
function lifeAtIn(lives, nid, t) {
  let best = null;
  // No id equals NaN, though a Map would find the lives filed under it.
  if (Number.isNaN(nid)) return null;
  for (const l of livesByNid(lives).byNid.get(nid) ?? []) {
    if (l.created > t + 0.5 || t >= l.destroyed) continue;
    if (!best || l.created > best.created) best = l;
  }
  return best;
}

export function lifeAt(rec, nid, t) {
  return lifeAtIn(rec.lives, nid, t);
}

/**
 * Who `pid` was at recording time `t`: the session he had joined by then
 * (the last to join at or before `t`), else his first; without `t`, his
 * latest. A public server gives a leaver's pid to the next player to join,
 * so a name or a side read without a time is only the id's last holder:
 * Rut's bazooka kill of Omen at 599.7 s of replay_20260927-203459 printed
 * "Rut killed a teammate / Niconan is no more", Niconan being who held pid
 * 11 at the end of the round, and on Rut's side.
 */
export function playerAt(rec, pid, t) {
  const list = rec.sessions?.get(pid);
  if (!list?.length) return rec.players?.get(pid) ?? null;
  if (t === undefined || t === null) return list[list.length - 1];
  let hit = list[0];
  for (const session of list) {
    if (session.joinT > t) break;
    hit = session;
  }
  return hit;
}

/** `pid`'s name at `t` (`playerAt`), or `player <pid>`. */
export const nameAt = (rec, pid, t) => playerAt(rec, pid, t)?.name ?? `player ${pid}`;

/** `pid`'s side at `t`: his session's last change of side by then (a team
 *  switch, or a player record's team), 0 for none. */
export function teamAt(rec, pid, t) {
  const session = playerAt(rec, pid, t);
  if (!session) return 0;
  if (t === undefined || t === null || !session.teams?.length) return session.team ?? 0;
  let team = session.teams[0].team;
  for (const change of session.teams) {
    if (change.t > t) break;
    team = change.team;
  }
  return team;
}

/** The network id `pid` controlled at `t`: his soldier, a seat, his free
 *  camera, or null before anything was reported. */
export function controlledAt(rec, pid, t) {
  const list = rec.playerNids?.get(pid);
  if (!list?.length) return null;
  let lo = 0;
  let hi = list.length - 1;
  if (t < list[0].t) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (list[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  return list[lo].nid;
}

/** `BFSoldierTemplate::latency` (`collisionLatency`, 0.1 s, no vanilla `.con`
 *  sets it) and the 0.2 s the shooter's ping is capped at, in
 *  `BFSoldier::getLatencyPosition` (lnxded `0x08271c00`). */
export const COLLISION_LATENCY = 0.1;
export const LATENCY_PING_CAP = 0.2;

/**
 * Seconds behind recording time `t` that `pid`'s client drew a soldier on
 * foot, which is where the server judged his rounds against one: the server
 * rewinds the target by `min(ping, 0.2 s) + collisionLatency`
 * (`getLatencyPosition`, features/battle-schools/infantry.md A6), so an `i`
 * on a running man lies where the shooter saw him, not where the `s` rows
 * have him. One sample more: the pose rows are written after the tick has
 * moved him, the rewind's ring before. Measured on q8uwcxrjcg (Berlin,
 * 2026-11-25): 162 hits on a moving soldier, impacts on his path 150 to 160
 * ms back at pings of 22 and 34 ms; the median impact lay 0.68 m off the
 * man's axis at the server's time and lies 0.12 m off it, inside his body,
 * at this lag. 0 for a pid with no ping on the board (a bot, which no client
 * drew for, or an older file).
 */
export function shooterViewLag(rec, pid, t) {
  if (pid === null || pid === undefined) return 0;
  const list = rec.playerStats?.get(pid);
  if (!list?.length || t < list[0].t) return 0;
  let lo = 0;
  let hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (list[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  const ping = list[lo].ping;
  if (!(ping > 0)) return 0;
  const period = rec.sampleHz > 0 ? 1 / rec.sampleHz : SERVER_PERIOD;
  return Math.min(ping / 1000, LATENCY_PING_CAP) + COLLISION_LATENCY + period;
}

/**
 * The hull a controlled network id belongs to, as `{ life, seat }`: the life
 * itself with seat 0 when it is a root object, else the root whose id the
 * seat's follows (a hull's nested PlayerControlObjects take the ids after its
 * own), with the seat's place among them. A v4 recording names the root
 * itself (`seats`), which wins for the object that snapshot names.
 */
export function rootOf(rec, nid, t, pid = null) {
  if (nid === null || nid === undefined) return null;
  if (pid !== null) {
    const hit = latestAt(rec.seats?.get(pid), t);
    // Control changes can precede the next seat snapshot. The previous
    // seat belongs to a different object, often the free camera at spawn.
    if (hit && hit.nid === nid && hit.root >= 0) {
      const life = lifeAtIn(rec.lives, hit.root, t);
      if (life) return { life, seat: hit.seat };
    }
  }
  const own = lifeAtIn(rec.lives, nid, t);
  if (own && !own.kit && !own.projectile) return { life: own, seat: 0 };
  // The nearest root below it within a hull's seats: the highest id first,
  // and of one id the first life in the list.
  const { byNid, whole } = livesByNid(rec.lives);
  const isRoot = l => !(l.created > t + 0.5 || t >= l.destroyed)
    && !(l.soldier || l.kit || l.camera || l.controlPoint || l.projectile);
  if (!whole || !Number.isInteger(nid)) {
    // A damaged file's id that is not a whole number: every life is looked at.
    let best = null;
    for (const l of rec.lives) {
      if (l.nid >= nid || nid - l.nid > MAX_SEATS || !isRoot(l)) continue;
      if (!best || l.nid > best.nid) best = l;
    }
    return best ? { life: best, seat: nid - best.nid } : null;
  }
  for (let root = nid - 1; root >= nid - MAX_SEATS; root--) {
    for (const l of byNid.get(root) ?? []) {
      if (isRoot(l)) return { life: l, seat: nid - l.nid };
    }
  }
  return null;
}

/** Everyone aboard `life` at `t`, as `[{ pid, seat }]`. */
export function crewOf(rec, life, t) {
  const crew = [];
  for (const pid of rec.playerNids?.keys() ?? []) {
    const nid = controlledAt(rec, pid, t);
    if (nid === null) continue;
    if (nid !== life.nid && (nid < life.nid || nid - life.nid > MAX_SEATS)) continue;
    const root = rootOf(rec, nid, t, pid);
    if (root?.life === life) crew.push({ pid, seat: root.seat });
  }
  return crew;
}

// --- a kill that names no weapon ----------------------------------------------

/** Every round (`f`, not a v3 trigger press) by its shooter, `Map<pid, [fire]>`
 *  in time order. */
export function roundsByPlayer(rec) {
  const out = new Map();
  for (const f of rec.fires) {
    if (f.press || f.pid === null || f.pid === undefined) continue;
    if (!out.has(f.pid)) out.set(f.pid, []);
    out.get(f.pid).push(f);
  }
  for (const list of out.values()) if (list.some((f, i) => i && f.t < list[i - 1].t)) list.sort((a, b) => a.t - b.t);
  return out;
}

/** A life a seated man's hull can be: anything but a man or his camera. A
 *  life's kit mark is not asked. Until 2026-10-05 it went by network id
 *  whatever the time, so a hull given a kit's old id carried it (Sherman
 *  1097 of the soak round replay_1791103311); the guess was measured
 *  without it, and a round never hangs under a kit. */
const hullLike = life => Boolean(life?.tmpl) && !life.soldier && !life.camera;

/** The kill log's word for what a round came from: the hull it hangs under
 *  for a seated man (his tank, his plane, the gun emplacement he mans), else
 *  the hand weapon that fired it. */
function roundWeapon(rec, f) {
  const life = f.nid !== null && f.nid !== undefined ? lifeAtIn(rec.lives, f.nid, f.t) : null;
  return hullLike(life) ? life.tmpl : f.weapon || null;
}

/** The hull `pid` held last in the KILL_SEAT_WINDOW up to `t`, or null. */
function seatWeapon(rec, pid, t) {
  const list = rec.playerNids?.get(pid);
  if (!list?.length) return null;
  let i = latestIndex(list, t);
  for (; i >= 0; i--) {
    const to = list[i + 1]?.t ?? Infinity;
    if (to < t - KILL_SEAT_WINDOW) break;
    // Inside the hold, and late enough in it for its seat record to be in.
    const at = Math.max(list[i].t, Math.min(t, to - 0.001));
    const life = rootOf(rec, list[i].nid, at, pid)?.life;
    if (hullLike(life)) return life.tmpl;
  }
  return null;
}

/**
 * The weapon a kill at `t` by `pid` most likely came from, for a kill whose
 * score event names none: `{ weapon, from }`, `from` 'round' for his last
 * round within KILL_ROUND_WINDOW before the kill (or KILL_ROUND_LEAD after
 * it), 'seat' for the hull he held within KILL_SEAT_WINDOW of it; null for
 * neither. The name is the kill log's own (`roundWeapon`). `rounds` is
 * `roundsByPlayer(rec)`.
 */
export function inferKillWeapon(rec, pid, t, rounds = roundsByPlayer(rec)) {
  const list = rounds.get(pid);
  const i = latestIndex(list, t + KILL_ROUND_LEAD);
  if (i >= 0 && list[i].t >= t - KILL_ROUND_WINDOW) {
    const weapon = roundWeapon(rec, list[i]);
    if (weapon) return { weapon, from: 'round' };
  }
  const weapon = seatWeapon(rec, pid, t);
  return weapon ? { weapon, from: 'seat' } : null;
}

/** A kill line's weapon to show: the server's, else the viewer's guess
 *  (`inferredWeapon`); `inferred` says which. */
export function shownWeapon(kill) {
  if (kill?.weapon) return { weapon: kill.weapon, inferred: false };
  if (kill?.inferredWeapon) return { weapon: kill.inferredWeapon, inferred: true };
  return { weapon: null, inferred: false };
}

// --- a bot's AI LOD -----------------------------------------------------------------

/**
 * Bot `pid`'s AI LOD at `t` (a server recording's `lod`, AI-136): 0 with a
 * human near, 1 farther, 2 far from every human, where the server runs him
 * in less detail. null for a file without it (every client recording), a
 * human, or a time before his first.
 */
export function lodAt(rec, pid, t) {
  const entry = latestAt(rec.lods?.get(pid), t);
  if (!entry) return null;
  if (playerAt(rec, pid, t)?.ai === false) return null;
  return entry.lod;
}

/**
 * Whether bot `pid`'s recorded lower state `lower` at `t` is the one the server
 * left him in rather than his gait: a resting state (`Lb_Stand`,
 * `Lb_StandRelax`, `Lb_Crouch`, `Lb_Lie`) while he is at AI LOD 1 or 2. The
 * server runs such a bot in less detail and does not move his lower machine
 * off its resting state while his body travels (AI-136). On 8t224pppqe, on
 * foot and moving over 2 m/s: at LOD 0, 558 s in a moving lower state and 2 s
 * in `Lb_Stand*`; at LOD 1, 5 s against 224 s; at LOD 2, 2 s against 335 s.
 * Drawing that state played the standing idle under a body running at 5 m/s,
 * so a caller drops it and lets the speed bands, with the recorded stance,
 * pick the gait. A state that moves, a transition, a jump or a blast's
 * knockback is the engine's own at any LOD and is kept.
 */
export function lowerHeldByLod(rec, pid, lower, t) {
  if (typeof lower !== 'string' || !RESTING_LOWER.test(lowerBase(lower) ?? lower)) return false;
  return (lodAt(rec, pid, t) ?? 0) >= 1;
}

const RESTING_LOWER = /^lb_(stand|standrelax|crouch|lie)$/i;

/** Seconds into the round at recording time `t`: the exact 0x04 clock where
 *  there is one, else the 10-second 0x29 ticks, restarting when they reset. */
export function roundClock(rec, t) {
  let ref = null;
  for (const c of rec.clocks) {
    if (c.t > t) break;
    if (!ref || c.exact) {
      ref = c;
      continue;
    }
    const predicted = ref.seconds + (c.t - ref.t);
    if (!ref.exact || Math.abs(c.seconds - predicted) > 10.5) ref = c;
  }
  return ref ? ref.seconds + (t - ref.t) : null;
}

/**
 * The round's time limit at `t`: the end of the round on the server's game
 * clock, seconds (`TimerSyncEvent` 0x29 and the server recorder's `clock`
 * rows carry it every 10 s, `gameRules` on each change; 0 is none). The
 * client draws `limit - game time` in the ticket bar's middle cell while it
 * is above 0 (BF1942.exe 0x006aec81, ledger HUD-31). A file can hold rounds
 * with different limits (wxprh7ze6n: 1800, then 2700).
 */
export function timeLimitAt(rec, t) {
  let limit = null;
  let at = -Infinity;
  for (const c of rec.clocks) {
    if (c.t > t) break;
    if (c.limit !== undefined) { limit = c.limit; at = c.t; }
  }
  for (const l of rec.limits ?? []) {
    if (l.t > t) break;
    if (l.t >= at) { limit = l.limit; at = l.t; }
  }
  return limit ?? rec.timeLimit ?? 0;
}

/** The round's seconds left at `t` (`timeLimitAt` against `roundClock`), or
 *  null where the round has no limit or no clock. */
export function roundTimeLeft(rec, t) {
  const limit = timeLimitAt(rec, t);
  const clock = roundClock(rec, t);
  return limit > 0 && clock !== null ? limit - clock : null;
}

/** The ticket bar's clock at `t` (ticket-feed.js `roundTimeText`): `{ left }`
 *  where the round has a time limit, `{ elapsed }`, the server's round clock,
 *  where it has none, or null with no clock. */
export function roundTimeAt(rec, t) {
  const clock = roundClock(rec, t);
  if (clock === null) return null;
  const limit = timeLimitAt(rec, t);
  return limit > 0 ? { left: limit - clock } : { elapsed: clock };
}

// --- sampling a life at a time --------------------------------------------------

const _span = { i: -1, j: -1, k: 0 };

/** Where `t` falls among a track's samples, as `sampleAt` weighs them, into
 *  `out`: `i` the sample it holds or leaves (-1 before the first), `j` the
 *  one it eases into over the sample period (-1 for none), `k` how far. */
function spanIn(track, t, out) {
  out.i = -1;
  out.j = -1;
  out.k = 0;
  const n = track.length;
  if (!n || t < track.time(0)) return out;
  let hi = n - 1;
  if (t >= track.time(hi)) {
    out.i = hi;
    return out;
  }
  let lo = 0;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (track.time(mid) <= t) lo = mid;
    else hi = mid;
  }
  out.i = lo;
  const ta = track.time(lo);
  const tb = track.time(hi);
  const start = easeStart(ta, tb);
  if (t <= start) return out;
  out.j = hi;
  out.k = (t - start) / (tb - start);
  return out;
}

/** Sample `i` of `track` into `into` (a `{ t, p, q }` the caller keeps). */
function fillSample(track, i, into) {
  const x = track.data;
  const o = i * track.stride;
  into.t = x[o];
  if (track.stride === POSE_STRIDE) {
    into.p[0] = x[o + 1]; into.p[1] = x[o + 2]; into.p[2] = x[o + 3];
    into.q[0] = x[o + 4]; into.q[1] = x[o + 5]; into.q[2] = x[o + 6]; into.q[3] = x[o + 7];
  } else {
    into.q[0] = x[o + 1]; into.q[1] = x[o + 2]; into.q[2] = x[o + 3]; into.q[3] = x[o + 4];
  }
  return into;
}

/** Room for `sampleInto`'s answers, made once by each caller. */
export const sampleRoom = () => ({
  a: { t: 0, p: [0, 0, 0], q: [0, 0, 0, 1] }, b: null, k: 0,
  spare: { t: 0, p: [0, 0, 0], q: [0, 0, 0, 1] },
});

/**
 * `sampleAt`'s answer written into `room` (`sampleRoom`) rather than made:
 * for what every frame asks of every hull, man and moving part. It is `room`
 * itself, written over by the next call, so it is read at once and never
 * kept; before a life's first sample, and for a life without a track (a
 * stand-in, a test's array), it is `sampleAt`'s own.
 */
export function sampleInto(life, t, room) {
  const keys = life.keys;
  if (!(keys instanceof SampleTrack)) return sampleAt(life, t);
  const s = spanIn(keys, t, _span);
  if (s.i < 0) return sampleAt(life, t);
  fillSample(keys, s.i, room.a);
  room.b = s.j < 0 ? null : fillSample(keys, s.j, room.spare);
  room.k = s.k;
  return room;
}

export function sampleAt(life, t) {
  const keys = life.keys;
  if (keys instanceof SampleTrack) {
    const s = spanIn(keys, t, _span);
    if (s.i < 0) {
      if (life.pose) return { a: life.pose, b: null, k: 0 };
      return keys.length ? { a: keys.sample(0), b: null, k: 0 } : null;
    }
    return { a: keys.sample(s.i), b: s.j < 0 ? null : keys.sample(s.j), k: s.k };
  }
  if (!keys.length || t < keys[0].t) {
    if (life.pose) return { a: life.pose, b: null, k: 0 };
    return keys.length ? { a: keys[0], b: null, k: 0 } : null;
  }
  let hi = keys.length - 1;
  if (t >= keys[hi].t) return { a: keys[hi], b: null, k: 0 };
  let lo = 0;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = keys[lo];
  const b = keys[hi];
  const start = easeStart(a.t, b.t);
  if (t <= start) return { a, b: null, k: 0 };
  return { a, b, k: (t - start) / (b.t - start) };
}

// --- the viewer's frame -----------------------------------------------------
//
// The viewer's frame is BF1942's with z negated. A recorded rotation quaternion
// (x, y, z, w) is (-x, -y, z, w) there: measured against the vehicles baked into
// maps/wake/scene.glb at eight different headings, |dot| >= 0.998 for every one,
// where a pitched SBD rules out the alternatives. Every reader of a recording
// turns its places and rotations with these (`replay-actors.js` for the replay,
// `dogfight-recorded.js` for the dogfight school).

/** A recorded place in the viewer's frame, into `out`. */
export function viewPosition(p, out = [0, 0, 0]) {
  out[0] = p[0]; out[1] = p[1]; out[2] = -p[2];
  return out;
}

/** A recorded rotation (x, y, z, w) in the viewer's frame, into `out`. */
export function viewRotation(q, out = [0, 0, 0, 1]) {
  out[0] = -q[0]; out[1] = -q[1]; out[2] = q[2]; out[3] = q[3];
  return out;
}

// --- a flown path ------------------------------------------------------------
//
// `sampleAt` holds a pose until the next sample is due, which keeps a parked
// hull still between "on change" samples. A plane far from the recording
// player is updated every second or three, and held then moved it stood still
// and jumped 126 m in a tenth of a second (an Avenger on Battle of Makin). A
// flown path is read in a straight line between its samples instead, and says
// how far apart those samples are (`flownGapAt`), so a reader can tell a live
// stretch from a guess (dogfight-detect.js).

function flownSpan(life, t) {
  const keys = life.keys;
  const n = keys?.length ?? 0;
  if (!n) return null;
  const time = i => sampleTime(keys, i);
  const at = i => (keys instanceof SampleTrack ? keys.sample(i) : keys[i]);
  if (t <= time(0)) return { a: at(0), b: null, k: 0, gap: 0 };
  if (t >= time(n - 1)) return { a: at(n - 1), b: null, k: 0, gap: t - time(n - 1) };
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (time(mid) <= t) lo = mid; else hi = mid;
  }
  const ta = time(lo), tb = time(hi);
  return { a: at(lo), b: at(hi), k: tb > ta ? (t - ta) / (tb - ta) : 0, gap: tb - ta };
}

/** A flown life's place at `t` (recorded frame), straight between its
 *  samples; null before it exists. */
export function flownPositionAt(life, t) {
  if (t < life.created - 1e-6) return null;
  const s = flownSpan(life, t);
  if (!s) return null;
  const a = s.a.p;
  if (!s.b) return [a[0], a[1], a[2]];
  const b = s.b.p, k = s.k;
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

/** A flown life's rotation at `t` (recorded frame), normalised. */
export function flownRotationAt(life, t) {
  const s = flownSpan(life, t);
  if (!s) return [0, 0, 0, 1];
  const a = s.a.q;
  if (!s.b) return [...a];
  let b = s.b.q;
  if (a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0) b = b.map(v => -v);
  const k = s.k;
  const q = [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k, a[3] + (b[3] - a[3]) * k];
  const len = Math.hypot(...q) || 1;
  return q.map(v => v / len);
}

/** Seconds between the samples either side of `t` (how far a flown place
 *  there is a guess), or Infinity for a life with none. */
export function flownGapAt(life, t) {
  return flownSpan(life, t)?.gap ?? Infinity;
}

/** The recorded position at `t`, interpolated as `sampleAt` does, into `out`
 *  (a plain array); null when the life has no pose at all. */
export function positionAt(life, t, out = [0, 0, 0]) {
  const keys = life.keys;
  if (keys instanceof SampleTrack) {
    const s = spanIn(keys, t, _span);
    if (s.i >= 0) {
      const x = keys.data;
      const a = s.i * POSE_STRIDE;
      if (s.j < 0) {
        out[0] = x[a + 1]; out[1] = x[a + 2]; out[2] = x[a + 3];
        return out;
      }
      const b = s.j * POSE_STRIDE;
      out[0] = x[a + 1] + (x[b + 1] - x[a + 1]) * s.k;
      out[1] = x[a + 2] + (x[b + 2] - x[a + 2]) * s.k;
      out[2] = x[a + 3] + (x[b + 3] - x[a + 3]) * s.k;
      return out;
    }
  }
  const s = sampleAt(life, t);
  if (!s) return null;
  const a = s.a.p;
  if (!s.b) {
    out[0] = a[0]; out[1] = a[1]; out[2] = a[2];
    return out;
  }
  const b = s.b.p;
  out[0] = a[0] + (b[0] - a[0]) * s.k;
  out[1] = a[1] + (b[1] - a[1]) * s.k;
  out[2] = a[2] + (b[2] - a[2]) * s.k;
  return out;
}

export function hpAt(life, t) {
  // In time order (`parseRecording`): the last at or before `t`, by halves.
  // A time that is no number is before nothing, so the last as a walk has it.
  if (Number.isNaN(t)) return life.hp.length ? life.hp[life.hp.length - 1].hp : null;
  const i = latestIndex(life.hp, t);
  return i < 0 ? null : life.hp[i].hp;
}

export const isReplicated = (life, t) => life.replicated.some(([from, to]) => t >= from && t < to);

/** A camera needs a position from the current stretch in view. A soldier's
 * creation pose can be a distant spawn, and the last sample before leaving
 * range can be minutes old. A stationary vehicle may only have its pose. */
export function hasFollowPosition(life, t) {
  if (!life.keys.length) return !life.soldier && !!life.pose && isReplicated(life, t);
  const i = latestIndex(life.keys, t);
  if (i < 0) return false;
  const sample = sampleTime(life.keys, i);
  return life.replicated.some(([from, to]) => from <= sample && t < to);
}

/** A soldier back in the replicated set is where the recording has him only
 *  after the last jump of more than REJOIN_JUMP metres over the ground from
 *  one of his samples to the next in the first REJOIN_SETTLE seconds
 *  (`settledTime`). */
const REJOIN_JUMP = 10;
const REJOIN_SETTLE = 1;

// A soldier back from a vehicle.
//
// A man who gets into a vehicle leaves the recording's replicated set, and
// getting out brings his soldier back: a new `[from, to)` span in
// `life.replicated`. The recorder's first sample of that span is the last
// transform the client had for his soldier, as a rule where he got in, and
// the client's next few can run on past where he is, along the jump, until
// the server's correction snaps him back. Only then, 0.1 to 0.64 s after
// the span began, does the recording have him where he is.
//
// Measured on the owner's three public rounds: of the men getting out of a
// vehicle, 48 of 111 in replay_20260928-133433, 6 of 58 in
// replay_20260927-203459 and 110 of 517 in replay_20260928-161948 began 10.6
// to 1368 m from their next sample (149 m the median), and in 25 of them the
// samples after it ran on past him; every one was where he is within 0.64 s.
// The only other span to start that way is a body thrown out of a wreck, and
// none of the 1,018 that began at a spawn or with a man walking into range.
// A man thrown out of a moving vehicle covers up to 7 m from one sample to
// the next (out of a Mustang), and a living man more than 10 m only across
// a gap of 0.3 s or more in his samples. Placed at his first sample,
// RuppoPeaGame, shot 0.07 s out of his Kubelwagen at 52.2 s of
// replay_20260928-133433, stood where he had got in, and >>XenaWarrior<<'s
// Sg44 kill from 6 m was a 459 m long shot.
//
// So a soldier's span is his from the sample after its last jump of more
// than REJOIN_JUMP metres in its first REJOIN_SETTLE seconds, and until then
// he is placed where that sample has him (`settledTime`): he is in range and
// alive, and a fraction of a second on, the recording has him where he is.
// The analysis (replay-battles.js `whereIs`) and the view (replay-bodies.js,
// replay-camera.js) both read him so: drawn from his first sample, the man
// streaked 500 m across the level in the tenth of a second after he got out. A
// span without one, three in four of those after a vehicle, is his from its
// start. Held back as a man out of range instead, the Auto camera cut away
// from >>XenaWarrior<< as he got out, 1.5 s before that kill, and a lone
// wolf's 14 s in replay_20260928-161948 broke in two. What the rule leaves,
// a last correction under 10 m for a tenth of a second, is finer than
// anything here tells apart. A hull is not held back: a plane covers more
// than 10 m between samples, and none of the 887 hull spans of the three
// rounds with a second sample starts away from its hull.

/** Each soldier's spans' settled times, by span index (`settledAt`). */
const settles = new WeakMap();

/** When the recording has soldier `life` where he is in his replicated span
 *  `i`: the sample after the last jump of the span's first REJOIN_SETTLE
 *  seconds, else the span's start. */
function settledAt(life, i) {
  let known = settles.get(life);
  if (!known) settles.set(life, (known = []));
  if (known[i] !== undefined) return known[i];
  const [from, to] = life.replicated[i];
  const keys = life.keys;
  // The span's first sample: the one the recorder wrote with it, at its
  // start, else the first after.
  let j = latestIndex(keys, from);
  if (j < 0 || sampleTime(keys, j) < from) j += 1;
  let at = from;
  let prev = j < keys.length ? keys.at(j) : null;
  for (j += 1; prev && j < keys.length; j++) {
    const next = keys.at(j);
    if (next.t >= to || next.t - from > REJOIN_SETTLE) break;
    if (Math.hypot(next.p[0] - prev.p[0], next.p[2] - prev.p[2]) > REJOIN_JUMP) at = next.t;
    prev = next;
  }
  known[i] = at;
  return at;
}

/** The time of the sample that places `life` at `t`, a time it is
 *  replicated: `t` itself, but for a soldier just back from a vehicle whose
 *  samples are not yet his, the first that is (`settledAt`). */
export function settledTime(life, t) {
  if (!life.soldier) return t;
  const spans = life.replicated;
  for (let i = 0; i < spans.length; i++) {
    if (t >= spans[i][0] && t < spans[i][1]) return Math.max(t, settledAt(life, i));
  }
  return t;
}

/** Metres a second under which a hull the recording loses sight of was
 *  standing still. */
const AT_REST = 0.5;

/** Seconds after a player's change of control at which his seat is read: the
 *  player record that names the hull follows EnterVehicle by up to a sample. */
const SEAT_SETTLE = 0.25;

/** When somebody held each hull's root seat, the one that drives it, as
 *  `Map(life -> [[from, to]])`, from every player's controlled object. A
 *  gunner moves nothing but his gun: the Wake lab round's bots manned the
 *  Shokaku's AA seats while it lay at anchor. Built on first use, once the
 *  stand-ins are in. */
function driverSpans(rec) {
  if (rec.driverSpans) return rec.driverSpans;
  const spans = new Map();
  for (const [pid, list] of rec.playerNids ?? []) {
    list.forEach(({ t, nid }, i) => {
      const to = list[i + 1]?.t ?? Infinity;
      const root = rootOf(rec, nid, t + Math.min(SEAT_SETTLE, (to - t) / 2), pid);
      if (!root || root.seat !== 0 || root.life.soldier || root.life.camera) return;
      if (!spans.has(root.life)) spans.set(root.life, []);
      spans.get(root.life).push([t, to]);
    });
  }
  rec.driverSpans = spans;
  return spans;
}

/** Whether `life` stood still at `t` by its own samples. They are written only
 *  when it moved, a gap being a hold and then the step over the last period,
 *  so none in the last few periods is standing still. */
function stillAt(life, t) {
  const keys = life.keys;
  if (!keys.length || t < sampleTime(keys, 0)) return true;
  let lo = 0;
  let hi = keys.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (sampleTime(keys, mid) <= t) lo = mid;
    else hi = mid - 1;
  }
  const last = keys.at(lo);
  const before = lo > 0 ? keys.at(lo - 1) : undefined;
  if (!before || t - last.t > 3 * SAMPLE_PERIOD) return true;
  const step = Math.hypot(last.p[0] - before.p[0], last.p[1] - before.p[1], last.p[2] - before.p[2]);
  return step / (last.t - easeStart(before.t, last.t)) < AT_REST;
}

/**
 * Whether the pose the recording last had for `life` still holds at `t`, the
 * server no longer sending it: nobody has held its root seat since, and it was
 * standing still then. Getting in and out of a vehicle reaches every client
 * whatever the distance, and a teammate's hull is sent wherever it is, so a
 * hull nobody has driven since the recording lost sight of it is where it
 * was: a parked jeep, a plane on the runway, a ship at anchor. One somebody
 * has driven is somewhere the recording cannot say. Hit points are not sent
 * either: one wrecked out of range stays whole until the server removes it.
 */
export function poseHeld(rec, life, t) {
  let since = life.created;
  for (const [from, to] of life.replicated) {
    if (from <= t) since = Math.max(since, Math.min(to, t));
  }
  if (!stillAt(life, since)) return false;
  for (const [from, to] of driverSpans(rec).get(life) ?? []) {
    if (from <= t && to > since) return false;
  }
  return true;
}

/** The last v4 record in a time-ordered list at or before `t`, or null. */
export function latestAt(list, t) {
  const i = latestIndex(list, t);
  return i < 0 ? null : list instanceof SampleTrack ? list.sample(i) : list[i];
}

/** The index of `latestAt`'s entry, or -1. */
export function latestIndex(list, t) {
  if (!list?.length || t < sampleTime(list, 0)) return -1;
  let lo = 0;
  let hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (sampleTime(list, mid) <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// The kit rows' primaries, for a maps tree with no `_shared/loadouts.json`
// entry for the kit: vanilla's own per nation, in the spawn screen's row order
// (scout, assault, anti-tank, medic, engineer), from the same
// `Objects/Items/<Nation>Kit/*/Objects.con` the extractor reads -- the table
// kit-loadout.js keeps as FALLBACK_PRIMARIES. The file wins whenever it knows
// the kit.
const NATION_PRIMARIES = {
  us: ['No4Sniper', 'Bar1918', 'Bazooka', 'Thompson', 'M1Garand'],
  brit: ['No4Sniper', 'Bar1918', 'Bazooka', 'Thompson', 'No4'],
  rus: ['No4Sniper', 'DP', 'Bazooka', 'Mp18', 'No4'],
  ger: ['K98Sniper', 'Sg44', 'Panzershreck', 'Mp40', 'K98'],
  jp: ['K98Sniper', 'Type99', 'Panzershreck', 'Mp18', 'Type5'],
};
const KIT_ROWS = ['scout', 'assault', 'at', 'medic', 'engineer'];

/** A vanilla kit template's nation and row, from its name: `UsMarine_Assault`
 *  is the US assault kit, `Jap_AT` the Japanese anti-tank. Exact suffixes
 *  only: nothing is read into a name that does not end in a row. */
function kitRow(tmpl) {
  const m = /^([a-z]+)[a-z]*_(scout|assault|at|medic|engineer)$/i.exec(tmpl || '');
  if (!m) return null;
  const prefix = m[1].toLowerCase();
  const nation = prefix.startsWith('jap') ? 'jp' : prefix.startsWith('ger') ? 'ger'
    : prefix.startsWith('brit') || prefix.startsWith('canadian') ? 'brit'
    : prefix.startsWith('rus') ? 'rus'
    : prefix.startsWith('us') ? 'us' : null;
  return nation ? { nation, row: KIT_ROWS.indexOf(m[2].toLowerCase()) } : null;
}

/**
 * The kit soldier `life` carries at `t`: the last he picked up by then
 * (`life.kits`), the one he spawned in before his first, else the single
 * `kitTemplate` a life built by hand carries, else null. A pickup off the
 * ground swaps every item (`BFSoldier::pickupKit` 0x08279390), so from the
 * pickup on he holds the new kit's weapons.
 */
/**
 * The item objects a kit object was made with, by template. The engine makes
 * each child of a kit right after it (`BundleTemplate::addBundleChilds`,
 * lnxded 0x081a8300), so the file numbers them on from the kit's id
 * (qmdbfsw5se: kit 851, its Nambu 853, its `RandomSmokeItem4Type113` 854 and
 * three signal flares, then the next man 858): every object made within a
 * second of the kit, up to the next man or kit, past a gap of two ids at most
 * (an item the file never sent).
 */
function kitItemsOf(rec, kit) {
  const out = [];
  const byNid = livesByNid(rec.lives).byNid;
  for (let nid = kit.nid + 1, gap = 0; gap <= 2 && nid <= kit.nid + 64; nid++) {
    const item = (byNid.get(nid) ?? []).find(l => Math.abs(l.created - kit.created) <= 1);
    if (!item) { gap++; continue; }
    if (item.soldier || item.kit) break;
    gap = 0;
    if (item.tmpl) out.push(item.tmpl);
  }
  return out;
}

/**
 * What `name`, an item of `row` (his kit's `loadouts.json` row), is in his
 * hands at `t`. A rolled bundle (`row.random`, FHSW's `RandomSmokeItem4Type11`)
 * is never an object (ledger KIT-1): it is the variant his kit object was made
 * with (`life.kitItems`), else the first the row declares (a man the file saw
 * no kit object of: the counter's first hand-out). Anything else is itself.
 */
export function rolledItem(life, row, t, name) {
  if (!name) return name;
  const entry = (row?.random ?? []).find(r => String(r?.template ?? '').toLowerCase() === String(name).toLowerCase());
  if (!entry) return name;
  const variants = (entry.variants ?? []).filter(Boolean);
  const made = life?.kitItems ?? [];
  let items = made[0]?.items ?? [];
  for (const m of made) { if (t === undefined || m.t > t) break; items = m.items; }
  const have = new Set(items.map(i => String(i).toLowerCase()));
  return variants.find(v => have.has(v.toLowerCase())) ?? variants[0] ?? name;
}

export function kitAt(life, t) {
  const kits = life?.kits;
  if (!kits?.length) return life?.kitTemplate ?? null;
  let kit = kits[0].tmpl;
  for (const k of kits) {
    if (k.t > t) break;
    kit = k.tmpl;
  }
  return kit;
}

/**
 * The kit of each soldier life the file never saw take one, inferred from his
 * own recorded states: `life.kitTemplate`, with `life.kitInferred` set.
 *
 * A soldier already alive when the recording began has no spawn pickup (0x23)
 * and no join kit, so `kitAt` had nothing and his body held the placeholder
 * Colt all life: on ku8gdc58b6 (Omaha) 36 of 281 soldier lives, Kerem (pid 30)
 * among them, whose jump with the Thompson, two grenade throws and the draw
 * back were all drawn as the run (audit_replay_states.mjs). His states still
 * say what he holds: each `st` row carries the kit's 1-based `item` slot, and
 * its upper state ends in the weapon's name (`Ub_RunForwardThompson` at item
 * 3, `Ub_FireGrenadeAllies` at item 4). The kit is the one of his side
 * (`loadouts.json` `team`) whose `weapons[].slot` agree with those pairs,
 * with no more than 5 % against (a row written mid-swap), else the other
 * side's that agrees (a kit he picked up before the file began); a tie goes to the
 * kit other lives of his soldier template carry, then by name. A life with no
 * weapon-named state keeps no kit. A life the file saw pick a kit up only after
 * it came into view held another before it: his states up to that pickup name
 * it, and it goes ahead of the pickup in `life.kits` (`inferred`). Returns how
 * many lives it gave one.
 */
export function inferKits(rec, loadouts) {
  const kits = Object.entries(loadouts?.kits ?? {}).filter(([, k]) => k?.weapons?.length);
  if (!kits.length || !rec?.stances?.size) return 0;
  const names = [...new Set(kits.flatMap(([, k]) => k.weapons.map(w => String(w.weapon ?? '').toLowerCase())))]
    .filter(Boolean).sort((a, b) => b.length - a.length);
  // The full name first (`Mp40`, `WalterP38`), then without a trailing
  // number for the knife's random swings (`Ub_FireKnifeAllies5`).
  const weaponOf = upper => {
    const s = String(upper ?? '').toLowerCase();
    if (!s.startsWith('ub_')) return null;
    const bare = s.replace(/\d+$/, '');
    return names.find(n => s.endsWith(n)) ?? names.find(n => bare.endsWith(n)) ?? null;
  };
  // The kits each soldier template is seen carrying, for the tie.
  const byTemplate = new Map();
  for (const life of rec.lives) {
    if (!life.soldier || !life.tmpl) continue;
    for (const k of life.kits ?? []) {
      const key = `${life.tmpl.toLowerCase()}|${k.tmpl.toLowerCase()}`;
      byTemplate.set(key, (byTemplate.get(key) ?? 0) + 1);
    }
  }
  // The kit whose slots agree with `evidence` (`${item}|${weapon}` -> rows): his own side's kits first, then the other side's: a
  // kit picked up off an enemy before the file began is still his (Raid on Agheila 4dbzkzc6sv: pid 8's British commando runs and
  // jumps with a German Elite kit's Mp40 from the first tick).
  const bestKit = (life, evidence) => {
    const team = life.team || (life.pid !== undefined ? teamAt(rec, life.pid, life.created) : 0) || 0;
    let best = null;
    for (const ownSide of team ? [true, false] : [false]) {
      for (const [name, kit] of kits) {
        if (ownSide && kit.team && kit.team !== team) continue;
        let agree = 0;
        let against = 0;
        for (const [key, n] of evidence) {
          const [item, weapon] = key.split('|');
          const slot = kit.weapons.find(w => w.slot === Number(item))?.weapon;
          if (slot && slot.toLowerCase() === weapon) agree += n;
          else against += n;
        }
        if (!agree || against > 0.05 * (agree + against)) continue;
        const seen = byTemplate.get(`${String(life.tmpl ?? '').toLowerCase()}|${name.toLowerCase()}`) ?? 0;
        const score = [agree - against, seen];
        if (!best || score[0] > best.score[0] || (score[0] === best.score[0]
            && (score[1] > best.score[1] || (score[1] === best.score[1] && name < best.name)))) {
          best = { name, score };
        }
      }
      if (best) break;
    }
    return best?.name ?? null;
  };
  let given = 0;
  for (const life of rec.lives) {
    if (!life.soldier || (!life.kits?.length && life.kitTemplate)) continue;
    // A life the file saw take a kit only later (a pickup off the ground) held another before it, which `kitAt` would give
    // the first pickup's: Cassino qya2pg7ubh pid 27, a French medic in view from 5.5 s with the Sten, the Colt and the Allied
    // grenade, drawn with the German medic kit he picked up at 88.6 s. Only his states before that pickup are his first kit's.
    const before = life.kits?.length ? life.kits[0].t : Infinity;
    if (!(before > life.created)) continue;
    const entries = rec.stances.get(life.nid);
    if (!entries?.length) continue;
    const evidence = new Map();     // `${item}|${weapon}` -> rows
    for (let i = 0; i < entries.length; i++) {
      const e = entries instanceof SampleTrack ? entries.sample(i) : entries[i];
      if (e.t >= before) break;
      const weapon = weaponOf(rec.animStates?.[e.upper]?.name);
      if (!weapon || !Number.isFinite(e.item)) continue;
      const key = `${e.item}|${weapon}`;
      evidence.set(key, (evidence.get(key) ?? 0) + 1);
    }
    if (!evidence.size) continue;
    const name = bestKit(life, evidence);
    if (!name) continue;
    if (life.kits?.length) {
      if (name.toLowerCase() === life.kits[0].tmpl.toLowerCase()) continue;
      life.kits.unshift({ t: life.created, tmpl: name, inferred: true });
      life.kitTemplate = name;
    } else {
      life.kitTemplate = name;
      life.kitInferred = true;
    }
    given += 1;
  }
  // A press on foot by such a soldier names his kit now (`f.kitTemplate`).
  if (given) {
    for (const f of rec.fires ?? []) {
      if (!f.press || !f.soldier || f.kitTemplate || f.pid === undefined || f.pid === null) continue;
      const nid = controlledAt(rec, f.pid, f.t);
      const life = nid !== null ? lifeAtIn(rec.lives, nid, f.t) : null;
      if (life?.kitInferred) f.kitTemplate = life.kitTemplate;
      else if (life?.kits?.[0]?.inferred) f.kitTemplate = kitAt(life, f.t);
    }
  }
  return given;
}

/**
 * The weapon a soldier life holds: his kit's primary (`itemIndex 3`, the slot
 * the engine selects on spawn) out of `_shared/loadouts.json`, else the
 * vanilla primary for the kit's nation and row, else null. Only ever his own
 * kit: the kit is the one his player picked up (`parseRecording`), at `t`
 * when given (`kitAt`), else the one he spawned in.
 */
export function primaryWeaponFor(life, loadouts = null, t = undefined) {
  const kit = t === undefined ? life?.kitTemplate : kitAt(life, t);
  if (!kit) return null;
  const kits = loadouts?.kits;
  if (kits) {
    const entry = kits[kit] ?? Object.entries(kits).find(([name]) => name.toLowerCase() === kit.toLowerCase())?.[1];
    // A primary that is a rolled bundle (FHSW's tank commanders' `RandomGerTankcommander`) is never a weapon; the variant is.
    if (entry?.primary) return rolledItem(life, entry, t, entry.primary);
  }
  const at = kitRow(kit);
  return at ? NATION_PRIMARIES[at.nation][at.row] : null;
}

/** The pose pair's weapon for a soldier life: his kit's primary, else the
 *  pistol every soldier's pose tree carries. */
export function placeholderWeaponFor(life, loadouts = null) {
  return primaryWeaponFor(life, loadouts) ?? 'Colt';
}

/** The animation state flags the engine's movement code reads
 *  (`getCurrentStateFlags` 0x00613440, its caller at 0x005013DB): 0x20
 *  crouching, 0x40 lying, 0x08 swimming, 0x10 climbing, 0x80 jumping. */
export const ANIM_FLAGS = Object.freeze({ SWIMMING: 0x08, CLIMBING: 0x10, CROUCHING: 0x20, LYING: 0x40, JUMPING: 0x80 });

/** The soldier's state bit `0x10`, the chute carrying him: set and cleared by
 *  `BFSoldier::setIsParachuting` (lnxded `0x08276f90`, its `+0x3e6`; the
 *  client's `+0x416` is what `st` records). replay_20260927-140921's bail-out
 *  has it up from `Lb_ParachuteOpen` (72.76 s) through `Lb_ParachuteIdle`
 *  (84.36 s) and down from `Lb_ParachuteHitGround` (84.46 s). */
export const CHUTE_OPEN_BIT = 0x10;

/** The soldier's state bit `0x20`, his weapon zoomed in. The server sends it
 *  for every soldier, not only the recording client's own: it flipped on all
 *  52 of the recording player's zoom presses (his `fire` input edges of kind
 *  2) in replay_20260928-133433, and over four recordings everyone else has
 *  it only with a weapon that zooms (a sniper rifle 23-25% of the time, never
 *  a grenade, knife, wrench, medic pack, mine or detonator), and 119 of 227
 *  sniper rounds left zoomed, 3 of them still zoomed 1.5 s later (the bolt's
 *  `unZoomBetweenFire`). `0x80` rises while the zoom changes. */
export const ZOOM_BIT = 0x20;

/** How far back a state's entry is looked for (`stateEntries`): past every
 *  one-shot body state's length, so a state held longer reads as "long in". */
export const STATE_ENTRY_LOOKBACK = 3;

/**
 * When a soldier's recorded lower and upper states at `t` were entered,
 * `{ lower, upper }` in recording seconds, or null before his first record.
 * A body row is written when any of its fields changes (the aim moves every
 * tick), so a state's entry is the first row of the run of rows that carry
 * it. The walk back stops `STATE_ENTRY_LOOKBACK` seconds before `t`; a state
 * held longer gives that bound, which every caller reads as "long past its
 * start". The replay starts a body that loaded late part-way into the state
 * the recording is in (8t224pppqe pid 1: the knife's draw at 27.00 lasts
 * 0.33 s, and a cold cache loads the knife body after it).
 */
export function stateEntries(rec, nid, t) {
  const list = rec.stances?.get(nid);
  const i = latestIndex(list, t);
  if (i < 0) return null;
  const now = list[i];
  const out = { lower: now.t, upper: now.t };
  const open = { lower: true, upper: true };
  for (let j = i - 1; j >= 0 && (open.lower || open.upper); j--) {
    const row = list[j];
    for (const half of ['lower', 'upper']) {
      if (!open[half]) continue;
      if (row[half] !== now[half]) open[half] = false;
      else out[half] = row.t;
    }
    if (row.t < t - STATE_ENTRY_LOOKBACK) break;
  }
  return out;
}

/** The upper state soldier `nid` was in before the one he is in at `t`, and
 *  when the recording entered it: `{ upper, at }` (its name; the earliest
 *  record of its run, looking back `STATE_ENTRY_LOOKBACK` at most), or null.
 *  A fresh fire state reads it to tell a fire the recording went back into
 *  from the one before (`SoldierActions.firePlays`). */
export function upperBefore(rec, nid, t) {
  const list = rec.stances?.get(nid);
  const i = latestIndex(list, t);
  if (i < 0) return null;
  const now = list[i].upper;
  let prev = null, at = null;
  for (let j = i - 1; j >= 0; j--) {
    const row = list[j];
    if (prev === null) {
      if (row.upper !== now) { prev = row.upper; at = row.t; }
    } else if (row.upper === prev) at = row.t;
    else break;
    if (row.t < t - STATE_ENTRY_LOOKBACK) break;
  }
  return prev === null ? null : { upper: rec.animStates?.[prev]?.name ?? null, at };
}

/** How far `upperRun` looks either way for the ends of a run. */
export const UPPER_RUN_LOOK = 12;

/** The run of one upper state soldier `nid` is in at `t`: `{ start, end }`,
 *  its first record and the first record after it in another state (its
 *  last record's time where none follows), each looked for `UPPER_RUN_LOOK`
 *  at most. A row is written when a state changes, so these are the times
 *  the engine entered and left it. A reload run twice is one run
 *  (`SoldierActions.reloadAgain`). Null before his first record. */
export function upperRun(rec, nid, t) {
  const list = rec.stances?.get(nid);
  const i = latestIndex(list, t);
  if (i < 0) return null;
  const now = list[i].upper;
  let first = i;
  for (let j = i - 1; j >= 0 && list[j].upper === now && list[j].t >= t - UPPER_RUN_LOOK; j--) first = j;
  let last = i;
  for (let j = i + 1; j < list.length && list[j].upper === now && list[j].t <= t + UPPER_RUN_LOOK; j++) last = j;
  return { start: list[first].t, end: last + 1 < list.length ? list[last + 1].t : list[last].t };
}

/** A soldier's recorded body at `t` (v4 `st`), read through the state table:
 *  `{ stance, lower, upper, firing, stabbing, reloading, pitch, item }` and whether
 *  his chute is open (`chuteOpen`) and his weapon zoomed (`zoomed`), or
 *  null. */
/** Soldier `nid`'s jet pack at `t` as the recorder read it (`kh`): `{ heat,
 *  state }`, the last at or before `t`, or null when the file has none of
 *  his (an older file, the server's, or no pack). */
export function kitHeatAt(rec, nid, t) {
  const entry = latestAt(rec.kitHeat?.get(nid), t);
  return entry ? { heat: entry.heat, state: entry.state } : null;
}

export function bodyAt(rec, nid, t) {
  const entry = latestAt(rec.stances?.get(nid), t);
  if (!entry) return null;
  const lower = rec.animStates?.[entry.lower] ?? null;
  const upper = rec.animStates?.[entry.upper] ?? null;
  const flags = lower?.flags ?? 0;
  const stance = flags & ANIM_FLAGS.LYING ? 'prone' : flags & ANIM_FLAGS.CROUCHING ? 'crouch' : 'stand';
  const upperName = upper?.name ?? '';
  return {
    stance,
    swimming: Boolean(flags & ANIM_FLAGS.SWIMMING),
    chuteOpen: Boolean((entry.bits ?? 0) & CHUTE_OPEN_BIT),
    zoomed: Boolean((entry.bits ?? 0) & ZOOM_BIT),
    lower: lower?.name ?? null,
    upper: upperName || null,
    // The alternate fire's torso state (`Ub_AltFire<W>`, `Ub_LieAltFire<W>`):
    // a stab, not a round, and its own clip.
    stabbing: /^ub_(lie)?altfire/i.test(upperName),
    firing: /fire/i.test(upperName) && !/end$/i.test(upperName) && !/^ub_(lie)?altfire/i.test(upperName),
    reloading: /reload/i.test(upperName),
    pitch: entry.pitch,
    item: entry.item,
  };
}

/**
 * How much of the view's own turn a soldier's recorded aim is, as degrees of
 * view per recorded degree: the aim pitch is 0.4 of it (capture README
 * section 16) and the torso twist a third. Measured on the hand-weapon rounds
 * of three recordings (replay_20260927-140921, _20260928-133433,
 * _20260929-063300), each against his sample and body record within 50 ms: a
 * round leaves along the camera, and its pitch is 2.50 times the recorded
 * pitch at the median (1,165 rounds), its yaw off his sample's by -2.93 times
 * the twist (135 rounds with a twist over a degree). With 3, a round's yaw is
 * 0.16 degrees from the view's at the median and 3.1 at the 90th percentile;
 * without the twist, 0.27 and 6.0.
 *
 * Both are turns in his body's own frame, which lying down is the slope he
 * lies on, not the world's level (replay-camera.js `eyeAim`). Over 1,804
 * rounds fired prone in seven recordings, a round's pitch off his recorded
 * body's is 2.50 times the aim pitch and its yaw -3.00 times the twist; the
 * view built on the body is 0.22 degrees from them at the median and 1.2 at
 * the 90th percentile, the world's level 3.7 and 12.5.
 */
export const AIM_PITCH_SCALE = 2.5;
export const AIM_TWIST_SCALE = 3;

/**
 * A soldier's recorded aim at `t`, `{ pitch, twist }` in recorded degrees
 * (scale them by `AIM_PITCH_SCALE` and `AIM_TWIST_SCALE`), eased into each
 * next record over the sample period as `sampleAt` eases a pose, so a view
 * turns through it rather than stepping ten times a second. null before his
 * first record.
 */
export function aimAt(rec, nid, t) {
  const list = rec.stances?.get(nid);
  const i = latestIndex(list, t);
  if (i < 0) return null;
  const a = list[i];
  const b = list[i + 1];
  if (!b) return { pitch: a.pitch ?? 0, twist: a.twist ?? 0 };
  const start = easeStart(a.t, b.t);
  const k = t <= start ? 0 : (t - start) / (b.t - start);
  const mix = (x = 0, y = 0) => x + (y - x) * k;
  return { pitch: mix(a.pitch, b.pitch), twist: mix(a.twist, b.twist) };
}

/** The stance a body record's lower state declares: 'stand', 'crouch' or
 *  'prone' (`bodyAt`'s). */
function stanceOf(rec, entry) {
  const flags = rec.animStates?.[entry.lower]?.flags ?? 0;
  return flags & ANIM_FLAGS.LYING ? 'prone' : flags & ANIM_FLAGS.CROUCHING ? 'crouch' : 'stand';
}

/** The template's `setPoseCameraPos` per stance, metres over his origin
 *  (soldier-pose.js `POSE_CAMERA_POS`). */
const EYE_LIFT = { stand: POSE_CAMERA_POS[0], crouch: POSE_CAMERA_POS[1], prone: POSE_CAMERA_POS[2] };

/** The engine's simulation tick, seconds: the client steps its soldiers at
 *  `g_simulationFps` 30 (DEV-5, GL-1). */
const EYE_TICK = 1 / 30;

/** How far back a change of stance can still move the eye: 18 ticks, after
 *  which half-a-tick easing has left under four millionths of the travel. */
const EYE_SETTLE = 18 * EYE_TICK;

/**
 * Where a soldier's eye is at `t`, metres from his origin along his body's
 * own up (a camera offset, `setPoseCameraPos`): 0.65 standing, 0.12
 * crouched, -0.7 lying. A change of stance moves it the engine's way
 * (VIEW-14, VIEW-15): `BFSoldier::handleUpdate` (lnxded `0x08271e30`,
 * client `0x004fccf0`) eases the camera half the way toward the pose's
 * `setPoseCameraPos` every simulation tick, with no dt, and the pose is the
 * lower state's crouch and lie flags (`getPose`, BODY-4), which a running
 * dive's `Lb_RunStandToLie` sets on its first tick. So the eye is 87% of the
 * way down three ticks (0.1 s) into a 0.714 s dive whose body is still in
 * the air, as the player's own view was; the halving is spread over the tick
 * here so the view moves every frame. Lying on a slope his up is not the
 * world's: over 1,098 rounds fired lying on more than 5 degrees of slope in
 * seven recordings, a round leaves 7 mm (median) from his origin plus -0.7 m
 * along his recorded body's up, and 12 cm from 0.7 m straight down.
 * Standing, with no record yet, the standing eye.
 */
export function eyeLiftAt(rec, nid, t) {
  const list = rec.stances?.get(nid);
  const i = latestIndex(list, t);
  if (i < 0) return EYE_LIFT.stand;
  // The records that changed his stance in the last `EYE_SETTLE`, oldest
  // first, and the stance the eye had settled at before them.
  let j = i;
  while (j > 0 && list[j].t > t - EYE_SETTLE) j -= 1;
  let target = EYE_LIFT[stanceOf(rec, list[j])];
  let eye = target;
  let since = list[j].t;
  for (let k = j + 1; k <= i; k++) {
    const next = EYE_LIFT[stanceOf(rec, list[k])];
    if (next === target) continue;
    eye = target + (eye - target) * 0.5 ** ((list[k].t - since) / EYE_TICK);
    target = next;
    since = list[k].t;
  }
  return target + (eye - target) * 0.5 ** (Math.max(0, t - since) / EYE_TICK);
}

/** How far a body's recorded die state may lead or trail the score stream's
 *  death, seconds: the body's record follows the kill by 0.05 to 0.14 s in
 *  replay_20260927-140921, the sampler's tick. */
const DIE_LEAD = 0.2;
const DIE_LAG = 0.6;

/** A rise to his feet this close before the die state is the death's own,
 *  not his stance: seconds. */
const LATE_RISE = 0.25;

/** The getting-up transitions, by the stance each rises out of. */
const RISES = /^Lb_(Crouch|Lie)To(Stand|Crouch)$/;

/**
 * The stance a soldier died in, as the recording drew him before his die
 * state: `'stand' | 'crouch' | 'prone'`, or null with no body record. A rise
 * the server's machine began within `LATE_RISE` of the die state does not
 * count: the stance it rose out of does. The server drops a dying man's
 * crouch and prone a tick or two before `handleDamage` picks the death
 * (q8uwcxrjcg: 761 crouched until `Lb_CrouchToStand` 0.07 s before its
 * `Lb_DieChestStand`, 689 likewise into `Lb_DieHead`), so on the page a
 * crouching man stood up and died standing (the 2026-11-27 report).
 */
export function deathStance(rec, nid, diedAt) {
  const late = lateRise(rec, nid, diedAt);
  if (!late) return null;
  if (late.from) return late.from;
  const flags = rec.animStates?.[late.entry.lower]?.flags ?? 0;
  return flags & ANIM_FLAGS.LYING ? 'prone' : flags & ANIM_FLAGS.CROUCHING ? 'crouch' : 'stand';
}

/**
 * When the server's late rise before a death began (`deathStance`): the
 * time to draw his body as it was just before, so a crouched man is not seen
 * standing up for the tick or two before he falls. Null where his death
 * follows no late rise.
 */
export function lateRiseAt(rec, nid, diedAt) {
  const late = lateRise(rec, nid, diedAt);
  return late?.from ? late.start : null;
}

/** The record before a death's die state, and the late rise it is in:
 *  `{ entry, from, start }` (`from` the stance it rose out of and `start`
 *  where it began, null for no late rise), or null with no record. */
function lateRise(rec, nid, diedAt) {
  const list = rec.stances?.get(nid);
  if (!list?.length || !Number.isFinite(diedAt)) return null;
  const name = entry => rec.animStates?.[entry.lower]?.name ?? '';
  let dieAt = diedAt;
  for (const entry of list) {
    if (entry.t < diedAt - DIE_LEAD) continue;
    if (entry.t > diedAt + DIE_LAG) break;
    if (/^Lb_Die/.test(name(entry))) { dieAt = entry.t; break; }
  }
  let i = latestIndex(list, dieAt - 1e-4);
  if (i < 0) return null;
  while (i > 0 && /^Lb_Die/.test(name(list[i]))) i--;
  const rise = RISES.exec(name(list[i]));
  if (rise) {
    let start = i;
    while (start > 0 && list[start - 1].lower === list[i].lower) start--;
    if (list[start].t >= dieAt - LATE_RISE) {
      return { entry: list[i], from: rise[1] === 'Lie' ? 'prone' : 'crouch', start: list[start].t };
    }
  }
  return { entry: list[i], from: null, start: null };
}

/**
 * The die state a soldier's body entered at his death (v4 `st`), the one the
 * engine chose (`BFSoldier::handleDamage`, soldier-death.js): the first lower
 * state named `Lb_Die...` or `Lb_ParachuteDie` recorded around `diedAt`, or
 * null. A man blown off his feet can go straight into the explosion states,
 * which name no death.
 */
export function recordedDeath(rec, nid, diedAt) {
  const list = rec.stances?.get(nid);
  if (!list?.length || !Number.isFinite(diedAt)) return null;
  for (const entry of list) {
    if (entry.t < diedAt - DIE_LEAD) continue;
    if (entry.t > diedAt + DIE_LAG) break;
    const lower = rec.animStates?.[entry.lower]?.name ?? '';
    if (/^Lb_(Die|ParachuteDie)/.test(lower)) return lower;
  }
  return null;
}

/** A lower state in which the body is in the air: a blast's flight or
 *  bounce, the parachute's fall, opening, glide and death, or a flight on the
 *  rocket pack. */
const inTheAir = lower => EXPLOSION_AIRBORNE.has(lower) || PARACHUTE_AIRBORNE.has(lower)
  || ROCKETEERING_AIRBORNE.has(lower);

/**
 * Where a dead man's body went after his death, when it was in the air (v4
 * `st`): thrown by a blast (`knockback.js` -- the engine throws a dead body
 * too, and a blast is what kills most men it throws), or riding his canopy
 * down in `Lb_ParachuteDie`. From the record current at his death, or the
 * first within `DIE_LAG` after it, while his lower state is one of those, to
 * the first record after that is not: `{ until, landing }`, the moment the
 * body came to rest and the lower state it came to rest in
 * (`Lb_ExplosionLandFront`, `Lb_ParachuteDeadHitGround`, ...), `until`
 * Infinity when the recording never lands him. Null when his body was not
 * in the air, or went straight into a death of `handleDamage`'s.
 *
 * In replay_20260927-140921 all eight bodies a blast threw were dead men,
 * killed from 0.2 s before the flight to 1.9 s into it, each coming to rest
 * 0.02 to 3.1 s after his death.
 */
export function recordedFlight(rec, nid, diedAt) {
  const list = rec.stances?.get(nid);
  if (!list?.length || !Number.isFinite(diedAt)) return null;
  const name = entry => rec.animStates?.[entry.lower]?.name ?? '';
  const current = latestAt(list, diedAt);
  let i = current ? list.indexOf(current) : 0;
  while (i < list.length && list[i].t <= diedAt + DIE_LAG) {
    const lower = name(list[i]);
    if (inTheAir(lower)) break;
    if (/^Lb_Die/.test(lower) && list[i].t >= diedAt - DIE_LEAD) return null;
    i++;
  }
  if (i >= list.length || list[i].t > diedAt + DIE_LAG) return null;
  for (let j = i + 1; j < list.length; j++) {
    if (!inTheAir(name(list[j]))) return { until: list[j].t, landing: name(list[j]) };
  }
  return { until: Infinity, landing: null };
}

/** A hull's recorded engines at `t` (v4 `g`), folded into one:
 *  `{ revs, running, disabled }` (the loudest engine's revs), or null. */
export function engineAt(rec, nid, t, from = -Infinity, to = Infinity) {
  const engines = rec.engines?.get(nid);
  if (!engines?.size) return null;
  // Only the engines of the object that holds the root id at `t`. A root id
  // a respawn or a round's reset reuses brings new engine ids, and the old
  // ones write no last row: the T34 a driver sat in when Berlin reset
  // (q8uwcxrjcg, 3148 s) left its engine on "running" for ever, and the
  // empty tank droned for the rest of the round. An object's engines are
  // first written together in the sample it is first seen, so the newest
  // start at or before `t` is that object's.
  const lists = [...engines.values()].filter(list => list.length
    && list[list.length - 1].t >= from && list[0].t < to && list[0].t <= t);
  const born = Math.max(-Infinity, ...lists.map(list => list[0].t));
  let revs = 0;
  let running = false;
  let disabled = false;
  let any = false;
  for (const list of lists) {
    if (list[0].t < born - ENGINE_GENERATION) continue;
    const e = latestAt(list, t);
    if (!e) continue;
    any = true;
    revs = Math.max(revs, Math.abs(e.revs));
    running = running || e.running;
    disabled = disabled || e.disabled;
  }
  return any ? { revs, running, disabled } : null;
}

/** How far apart an object's engines may be first written and still be one
 *  object's (`engineAt`): the same sample, give or take a tick. */
const ENGINE_GENERATION = 0.5;

/** How far ahead a recorded engine's next record may be and still be eased
 *  into, seconds. The recorder writes a record when a value changes, so a
 *  gap this short is a ramp the 10 Hz stream stepped, and a longer one is a
 *  value that held. */
const ENGINE_EASE = 0.35;

/**
 * A hull's recorded engines at `t` one by one (v4 `g`), in the recorder's own
 * numbering, which is the order the object manager walks them -- the order the
 * template's `Engine`s are made in. Each is `{ id, revs, servo, running,
 * disabled }`: the PhysicsEngine's signed revs (eased into the next record
 * when it follows within a sample or two), the throttle servo angle in the
 * template's own units, and the two flags. `from` and `to` are the life's
 * window: a root id a respawn reuses can carry another template's engines in
 * the same table, and an engine with no record inside the window is not this
 * life's. Null where the recording has no engine for the hull.
 */
export function enginesAt(rec, nid, t, from = -Infinity, to = Infinity) {
  const engines = rec.engines?.get(nid);
  if (!engines?.size) return null;
  const out = [];
  for (const [id, list] of engines) {
    if (!list.length) continue;
    if (list[list.length - 1].t < from || list[0].t >= to) continue;
    const i = latestIndex(list, t);
    const e = i < 0 ? null : list[i];
    if (!e) {
      out.push({ id, revs: 0, servo: 0, running: false, disabled: false });
      continue;
    }
    let revs = e.revs;
    const next = list[i + 1];
    if (next && next.t - e.t <= ENGINE_EASE && next.t > e.t) {
      revs += (next.revs - e.revs) * Math.min(1, Math.max(0, (t - e.t) / (next.t - e.t)));
    }
    out.push({ id, revs, servo: e.throttle, running: e.running, disabled: e.disabled });
  }
  if (!out.length) return null;
  return out.sort((a, b) => a.id - b.id);
}

/**
 * The recorded round object a shot threw, when the server flies it (a
 * grenade or a thrown knife: replay-props.js): the round life whose first
 * pose away from the origin comes within 1.5 s of the shot and 6 m of its
 * muzzle. null when the recording has none (out of range, or a round the
 * page flies).
 */
export function thrownLifeOf(rec, f) {
  if (!Array.isArray(f?.pos)) return null;
  let best = null;
  for (const life of rec?.lives ?? []) {
    if (!life.projectile || life.created > f.t + 1.5 || life.destroyed < f.t) continue;
    const key = life.keys?.find(k => k.t >= f.t - 0.2 && Math.hypot(k.p[0], k.p[1], k.p[2]) > 1);
    if (!key || key.t > f.t + 1.5) continue;
    const d = Math.hypot(key.p[0] - f.pos[0], key.p[1] - f.pos[1], key.p[2] - f.pos[2]);
    if (d < 6 && (!best || d < best.d)) best = { life, d, from: key.t };
  }
  return best;
}

/**
 * Number each round of a pull: a server writes one `f` a barrel, all at the
 * pull's tick (the Secret Weapons shotgun's five rows at 599.125 s, the same
 * muzzle and axis), so a row's `barrel` is its place in the run of its
 * shooter's rows of one weapon at one time, from 0. `fires` is in time order.
 */
export function numberBarrels(fires) {
  const run = new Map();
  let t0 = -Infinity;
  for (const f of fires) {
    if (f.press) continue;
    if (f.t - t0 > 1e-4) {
      run.clear();
      t0 = f.t;
    }
    const key = `${f.nid ?? f.pid}|${f.weapon}|${f.kind}`;
    const n = run.get(key) ?? 0;
    f.barrel = n;
    run.set(key, n + 1);
  }
}

const knifeThrows = new WeakMap();

/**
 * The recorded knife a knife's shot `f` threw (`thrownLifeOf`), or null for
 * a swing or a stab, or a throw the recording did not see. Secret Weapons'
 * `CommandoKnife` and `EliteKnife` throw on fire (`<Knife>ThrowProjectile`,
 * `networkableInfo ProjectileInfo`, so the recorder samples it like a
 * grenade) and stab on alt fire (the `<Knife>Stab` FireArms, whose round is
 * not networked); a vanilla or FH knife only swings. So whether a knife's
 * shot flew is whether a recorded round left its hand, whatever its name:
 * on recording 5txd9vj8ap (Hellendoorn) every one of the 19 throws finds its
 * knife within 1.8 m of the muzzle, and none of the 6 stabs finds one.
 */
export function knifeThrowOf(rec, f) {
  if (!f || !isMelee(f.weapon)) return null;
  if (knifeThrows.has(f)) return knifeThrows.get(f);
  const found = thrownLifeOf(rec, f);
  knifeThrows.set(f, found);
  return found;
}

/** Whether shot `f` is a knife's that nothing flew from: a swing or a stab,
 *  shot as the melee orbit. */
export const meleeShot = (rec, f) => isMelee(f?.weapon) && !knifeThrowOf(rec, f);
