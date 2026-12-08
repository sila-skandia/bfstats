#!/usr/bin/env node
// The headless match runner. See sim/README.md for the usage and the trace
// schema.
//
//   node sim/run.mjs [--map <dir> | --synthetic] [--bots N] [--time T] [--seed S] ...
//   node sim/run.mjs --replay-summary <trace.jsonl>
//   node sim/run.mjs --why <botId> <time> --trace <trace.jsonl>

import { mkdirSync, openSync, writeSync, closeSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { viewerDir, loadViewerModules, seedMathRandom, routeConsole } from './env.mjs';
import { syntheticLevel, realLevel } from './level.mjs';
import { Match } from './match.mjs';
import { replaySummary, why } from './report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const a = { level: null, bots: 4, maxPlayers: null, time: 120, seed: 1, skill: 0.75, traceEvery: 1, sampleEvery: 1,
              vehicles: true, out: null, maps: null, models: null, viewer: null, quiet: false,
              replay: null, why: null, trace: null, step: 30, noTrace: false, doctrine: null, seats: [], holdFire: null,
              spawnSeconds: null, mode: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${k} needs a value`); return argv[++i]; };
    switch (k) {
      case '--synthetic': a.level = 'synthetic'; break;
      case '--map': a.level = next(); break;
      case '--maps': a.maps = next(); break;
      case '--mode': a.mode = next(); break;
      case '--models': a.models = next(); break;
      case '--glbs': a.glbs = next(); break;
      case '--viewer': a.viewer = next(); break;
      case '--bots': a.bots = Number(next()); break;
      case '--max-players': a.maxPlayers = parseMaxPlayers(next()); break;
      case '--time': a.time = Number(next()); break;
      case '--seed': a.seed = Number(next()); break;
      case '--skill': a.skill = Number(next()); break;
      case '--trace-every': a.traceEvery = Number(next()); break;
      case '--sample-every': a.sampleEvery = Number(next()); break;
      case '--no-vehicles': a.vehicles = false; break;
      case '--no-trace': a.noTrace = true; break;
      case '--doctrine': a.doctrine = next(); break;
      case '--spawn-time': {
        const v = next();
        if (v !== 'wave' && !(Number(v) >= 0 && Number(v) <= 30)) throw new Error('--spawn-time is 0..30 seconds, or wave');
        a.spawnSeconds = v === 'wave' ? 'wave' : Number(v);
        break;
      }
      case '--hold-fire': {
        const v = next();
        if (v !== 'on' && v !== 'off') throw new Error('--hold-fire is on or off');
        a.holdFire = v === 'on';
        break;
      }
      case '--seat': a.seats.push(parseSeat(next())); break;
      case '--out': a.out = next(); break;
      case '--quiet': a.quiet = true; break;
      case '--replay-summary': a.replay = next(); break;
      case '--step': a.step = Number(next()); break;
      case '--why': a.why = { bot: next(), time: Number(next()) }; break;
      case '--trace': a.trace = next(); break;
      case '-h': case '--help': a.help = true; break;
      default: throw new Error(`unknown argument ${k} (try --help)`);
    }
  }
  return a;
}

/** `--max-players 32`: a slot count the engine allows, 1 to 64 (round-state.js
 *  `MAX_PLAYERS_LIMIT`). Refused rather than clamped, so a round is never
 *  played on another server than the one asked for. */
function parseMaxPlayers(spec) {
  const n = Number(spec);
  if (!Number.isInteger(n) || n < 1 || n > 64) throw new Error(`--max-players ${spec}: expected a whole number from 1 to 64`);
  return n;
}

/** `--seat bot_1=AA_Allies` or `bot_1=Sherman:shermanBrowning_PCO1`. */
function parseSeat(spec) {
  const m = /^([^=]+)=([^:]+)(?::(.+))?$/.exec(spec);
  if (!m) throw new Error(`--seat ${spec}: expected <bot>=<template>[:<seat>]`);
  return { bot: m[1], template: m[2], seat: m[3] ?? null };
}

const HELP = `usage:
  node sim/run.mjs [--synthetic | --map <level dir>] [options]    run a match
  node sim/run.mjs --replay-summary <trace.jsonl> [--step 30]      print a timeline
  node sim/run.mjs --why <botId> <time> --trace <trace.jsonl>      inspect one decision

match options:
  --bots N          bots a side (default 4)
  --max-players N   the server's slot count, 1..64: the tickets and the bleed
                    are the level's times N / 16 (default: the bots, 2 x --bots)
  --time T          game seconds (default 120); a side at 0 tickets ends it early
  --seed S          the random seed (default 1); the same seed replays the same match
  --skill A         botSkill (default 0.75, the engine's)
  --trace-every K   trace every K-th 30 Hz tick (default 1)
  --sample-every S  tickets/flags sample period in seconds (default 1)
  --no-vehicles     leave the level's vehicles and fixed guns out
  --no-trace        write the summary only
  --seat B=T[:S]    seat bot B in the nearest free T (its seat S, else the
                    driver's) before the first tick; repeatable (real level)
  --doctrine D      each side's doctrine (viewer/doctrine.js): 'sai' (default,
                    the engine's SAI), 'squad', or per side 'axis=squad,allies=sai'
  --hold-fire on|off  the bots hold fire for a teammate in their line
                    (INVENTION, viewer bot-plans.js holdFireFor); default on,
                    off under the SAI on both sides (the engine-parity traces)
  --spawn-time N|wave  the bots' respawn: a flat N seconds, 0..30 (default 3,
                    single player's, the owner's choice), or 'wave', retail's
                    20 s reinforcement wave (a room's law)
  --out DIR         output directory (default sim/out/<level>-s<seed>)
  --mode NAME       the level's game type or layer, as the page's ?mode=
                    (CoOp is Instant Battle's and the campaign's; default
                    the level's own default layer)
  --maps DIR        the extracted maps tree (default <viewer>/maps)
  --models DIR      the extracted models tree (default <viewer>/models)
  --glbs DIR        the content store, for a tree extracted before
                    poses/stances.json (extract_stances.py): the soldiers' rig
                    blobs are then read from it (default <models>/../glbs).
                    With either, the bots' rounds meet the skeleton's capsules
                    and they aim at its bones, as on the page and in a room;
                    with neither, the stand-in sphere (the summary's level
                    line says which)
  --viewer DIR      the viewer to load the AI from (default ../viewer)
  --quiet           no progress on stderr`;

async function runMatch(a) {
  const viewer = viewerDir(a.viewer);
  const M = await loadViewerModules(viewer);
  routeConsole(a.quiet);
  // Seeded before anything is built: the kit draw, the strategic roulette,
  // the sense rays' jitter and every other draw come from this stream.
  seedMathRandom(a.seed);
  const levelName = a.level ?? 'synthetic';
  const level = levelName === 'synthetic'
    ? syntheticLevel(M, { vehicles: a.vehicles })
    : await realLevel(M, { maps: a.maps ?? path.join(viewer, 'maps'), models: a.models ?? path.join(viewer, 'models'), map: levelName,
                        glbs: a.glbs ?? null, mode: a.mode });
  // Re-seed after the level load so a real level's load order cannot move
  // the match's first draw.
  seedMathRandom(a.seed);
  // The doctrine names, checked before the match is built (an unknown one throws).
  const doctrine = M.parseDoctrineSpec(a.doctrine);
  const tag = doctrine[1] === 'sai' && doctrine[2] === 'sai' ? '' : `-${doctrine[1]}-${doctrine[2]}`;
  const outDir = path.resolve(a.out ?? path.join(HERE, 'out', `${level.name}-s${a.seed}${tag}`));
  mkdirSync(outDir, { recursive: true });
  const traceFile = path.join(outDir, 'trace.jsonl');
  const fd = a.noTrace ? null : openSync(traceFile, 'w');
  let buffer = [];
  const flush = () => { if (fd !== null && buffer.length) { writeSync(fd, buffer.join('\n') + '\n'); } buffer = []; };
  const sink = (line) => { if (fd === null) return; buffer.push(line); if (buffer.length >= 2000) flush(); };
  const match = new Match({ M, level, botsPerSide: a.bots, botSkill: a.skill, duration: a.time, seed: a.seed,
                            traceEvery: a.traceEvery, sampleEvery: a.sampleEvery, vehicles: a.vehicles, sink,
                            doctrine: a.doctrine, seats: a.seats, maxPlayers: a.maxPlayers, holdFire: a.holdFire,
                            spawnSeconds: a.spawnSeconds });
  const started = performance.now();
  match.setup();
  let lastReport = 0;
  while (match.step()) {
    if (!a.quiet && match.clock - lastReport >= 30) {
      lastReport = match.clock;
      process.stderr.write(`  t=${Math.round(match.clock)} s  tickets ${match.tickets[1]} / ${match.tickets[2]}  `
                           + `${Math.round(performance.now() - started)} ms\n`);
    }
  }
  const summary = match.summary(performance.now() - started);
  // The trace's last line: the summary without the wall-clock parts, so the
  // file is byte-identical for a seed.
  match.emit({ k: 'summary', ...summary, trace: undefined, runtime: undefined, level_info: undefined, doctrine: undefined });
  flush();
  if (fd !== null) closeSync(fd);
  // Bots dealt no kit fire the stand-in weapon: the level has no row in the tree's `_shared/loadouts.json`.
  // Said in summary.json and on stdout, not in the trace, so a seed's trace stays byte for byte the same.
  const bots = Object.values(summary.metrics?.perBot ?? summary.perBot ?? {});
  summary.botsWithoutKit = bots.filter(b => !b.kit).length;
  // A bot holds no weapon data when the models tree has no weapon glbs (`--models` points at a sparse tree): its
  // grenade is no thrown weapon, its aim has no deviation and its magazines are unlimited, so a round plays
  // nothing like the page's. Said beside NO KIT, in summary.json and on stdout only.
  summary.botsWithoutWeaponData = match.bots.filter(b => !Object.keys(b.weaponData ?? {}).length).length;
  // The hold-fire (viewer bot-plans.js `holdFireFor`): whether it was on, the
  // bot-ticks a round was held for a teammate in the line, and the steps aside.
  summary.holdFire = { on: match.holdFire,
                       heldTicks: match.bots.reduce((n, b) => n + (b._holdFireTicks ?? 0), 0),
                       steps: match.bots.reduce((n, b) => n + (b._holdFireSteps ?? 0), 0) };
  // The give-up on an unreachable unit (viewer bot-mount.js `UNIT_VETO`): how often it fired.
  summary.unitVetoes = match.bots.reduce((n, b) => n + (b._unitVetoes ?? 0), 0);
  writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  const m = summary.metrics;
  const lines = [
    `level ${summary.level}  seed ${summary.seed}  ${summary.botsPerSide} a side  ${summary.maxPlayers} max players  `
      + `${summary.duration} s  (${summary.runtime.wallMs} ms)`
      + `${summary.level_info?.bodies ? `  bodies ${summary.level_info.bodies}` : ''}`,
    `result: ${summary.result.reason}, tickets Axis ${summary.result.tickets[1]} / Allies ${summary.result.tickets[2]}`
      + `${summary.result.winner ? `, ${summary.result.winner === 1 ? 'Axis' : 'Allies'} ahead` : ', level'}`,
    `captures ${m.captures.total} (Axis ${m.captures[1]}, Allies ${m.captures[2]}), first ${m.timeToFirstCapture ? `${m.timeToFirstCapture.flag} at ${m.timeToFirstCapture.t} s` : 'none'}`,
    `kills Axis ${m.kills[1]} / Allies ${m.kills[2]}, deaths per capture ${m.deathsPerCapture ?? '-'}`,
    `vehicles ${m.vehicleUtilisation.vehicles}, mounts ${m.vehicleUtilisation.mounts}, mounted share ${m.vehicleUtilisation.mountedShare}`,
    `vehicle kills ${m.vehicleKills.total} (by Axis ${m.vehicleKills[1]}, by Allies ${m.vehicleKills[2]}, `
      + `unattributed ${m.vehicleKills.unattributed}), vehicle rounds ${m.vehicleFire?.rounds ?? 0}`,
    `route failures ${m.routeFailures.total}, redeploys ${m.redeploys}, strategy changes ${m.strategyChanges}`
      + `${m.botErrors ? `, BOT ERRORS ${m.botErrors} (see the bot_error events)` : ''}`,
    `doctrine Axis ${summary.doctrine.sides[1]} / Allies ${summary.doctrine.sides[2]}`,
    ...(summary.botsWithoutWeaponData ? [`NO WEAPON DATA: ${summary.botsWithoutWeaponData} of ${bots.length} bots hold no weapon data: the --models tree has no weapon glbs, so grenades are not thrown, aim has no deviation and ammunition never runs out (point --models at a full tree)`] : []),
    ...(summary.botsWithoutKit ? [`NO KIT: ${summary.botsWithoutKit} of ${bots.length} bots were dealt no kit and hold the stand-in weapon (no row for ${summary.level} in _shared/loadouts.json)`] : []),
    `out: ${outDir}`,
  ];
  process.stdout.write(lines.join('\n') + '\n');
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help) { process.stdout.write(HELP + '\n'); return; }
  if (a.replay) { await replaySummary(a.replay, { step: a.step }); return; }
  if (a.why) {
    let file = a.trace;
    if (!file) throw new Error('--why needs --trace <trace.jsonl>');
    if (existsSync(file) && !file.endsWith('.jsonl')) file = path.join(file, 'trace.jsonl');
    await why(file, a.why.bot, a.why.time);
    return;
  }
  await runMatch(a);
}

main().catch(err => { process.stderr.write(`${err.stack ?? err}\n`); process.exit(1); });
