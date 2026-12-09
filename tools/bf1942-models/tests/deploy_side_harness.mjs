// The page's own player keeps his side when the flag he committed changes
// hands (features/bugs.md B78). `viewer/spawning.js` driven in node over a
// stub page, with the real `spawn-flags.js` flags (a capture runs the group
// hand-over) and `world-players.js` `addPlayer` / `spawnPlayer`, the code
// that gave a player the side of the flag he stood on.
//
// Eagle's Nest, offline: an Allied player took a flag, spawned there, died;
// the wave held his commit while the Axis took the flag back, and the wave
// stood him on it as a German. Retail's server refuses a group of another
// side (`GameServer::spawnPlayer` 0x0814cb3e), and a neutral point's group
// is no side's.
//
// Run by `tests/test_deploy_side.py`; prints one JSON object.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { viewerDir, installModuleHooks } = await import(path.join(HERE, '..', 'sim', 'env.mjs'));
const viewer = viewerDir(path.join(HERE, '..', 'viewer'));
installModuleHooks(viewer);
const { createSpawning } = await import(path.join(viewer, 'spawning.js'));
const { spawnFlags } = await import(path.join(viewer, 'spawn-flags.js'));
const { addPlayer, spawnPlayer } = await import(path.join(viewer, 'world-players.js'));

globalThis.document ??= { activeElement: null, body: null, createElement: () => ({}) };
globalThis.fetch = () => Promise.reject(new Error('no network'));

const listener = () => ({ listeners: {}, addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
  setAttribute() {}, blur() {}, style: {}, dataset: {}, classList: { add() {}, remove() {} } });
/** A <select>: its value is the selected option's, '' when none is. */
function fakeSelect() {
  return {
    options: [], selectedIndex: -1, hidden: false,
    get value() { return this.selectedIndex >= 0 ? this.options[this.selectedIndex].value : ''; },
    set value(v) { this.selectedIndex = this.options.findIndex(o => o.value === String(v)); },
    set innerHTML(_) { this.options = []; this.selectedIndex = -1; },
    appendChild(o) { this.options.push(o); if (this.selectedIndex < 0) this.selectedIndex = 0; },
  };
}

const point = (name, team, group, x, fixed = false) => ({ name, team, spawnGroupId: group, unableToChangeTeam: fixed,
  position: [x, 0, 0], radius: 20 });
const spawn = (name, group, team, x) => ({ name, group, team, position: [x, 0, 5], rotation: [0, 0, 0] });

/** A level: each side's base, and a bridge either side can take. `allied: false` leaves the Allies no base. */
function level({ allied = true } = {}) {
  const controlPoints = [point('Axis_Base', 1, 1, 0, true), point('Bridge', 0, 3, 500)];
  const soldierSpawns = [spawn('axis1', 1, 1, 0), spawn('axis2', 1, 1, 10), spawn('bridge1', 3, 0, 500), spawn('bridge2', 3, 0, 510)];
  if (allied) {
    controlPoints.push(point('Allied_Base', 2, 2, 1000, true));
    soldierSpawns.push(spawn('allied1', 2, 2, 1000), spawn('allied2', 2, 2, 1010));
  }
  return { controlPoints, soldierSpawns };
}

/** A fresh page on `extras`, the deploy flow of `spawning.js` over it. */
function makePage(extras) {
  const flags = spawnFlags(extras);
  const round = { clock: 0, status: 'playing', restarts: 0 };
  const players = new Map();
  const state = { soldier: null, dead: false, mapOpen: false };
  let stoodOn = null;
  const world = {
    players, flags, extras, collider: null, hullAround: null, combatArea: null, groundHeight: null,
    player: id => players.get(id) ?? null,
    addPlayer: (id, o) => addPlayer(world, id, o),
    removePlayer: id => players.delete(id),
    setSpawnIndex: (id, i) => { const p = players.get(id); if (p) p.spawnIndex = i; },
    setPlayerArmor() {}, setPlayerSupply() {},
    spawnPlayer: (id, o) => {
      const res = spawnPlayer(world, id, o);
      if (res) stoodOn = res.flag.name;
      return res;
    },
  };
  const page = {
    params: new URLSearchParams(''),
    get soldier() { return state.soldier; },
    get soldierDead() { return state.dead; },
    flags, world,
    get round() { return round; },
    LOCAL_PLAYER: 'player',
    spawnDraw: () => 0,
    spawnFlagSelect: fakeSelect(),
    deployTabs: [listener(), listener()],
    deployKitHits: [],
    deploySuicideBtn: listener(), deployScoreBtn: listener(), deployResumeBtn: listener(),
    fullmapCanvas: listener(), fullmapBox: listener(),
    spawnLayout: { data: null },
    worldReady: true, roomJoined: false,
    serverOwnsSpawn: () => false, watchingRound: () => false,
    refreshFlags() {}, rebaseDeckSpawns() {}, shipFlagInactive: () => false, leavePilot() {},
    // local-player.js `setOnFoot(true)`, as far as the deploy flow reads it.
    setOnFoot: on => {
      if (!on) { players.delete('player'); state.soldier = null; return; }
      const player = world.addPlayer('player', { team: spawning.deployTeamId });
      state.soldier = player.soldier;
      state.dead = false;
      if (!spawning.buildSpawnFlags() || !spawning.spawnAtFlag()) { players.delete('player'); state.soldier = null; }
    },
    markOnFoot() {}, discardSoldier: () => { state.soldier = null; state.dead = false; },
    disposeHandWeapon() {}, placeCamera() {}, capture() {}, revive: () => { state.dead = false; },
    ensureHandWeapon() {}, drawWeapon() {}, snapPresentation() {},
    supplyTarget: { refillAmmo: null }, soldierMaxHp: () => 100, currentKit: () => null, loadouts: null,
    toggleFullMap: on => { state.mapOpen = !!on; },
    layoutDeploy() {}, paintDeployChrome() {}, paintDeploySoon() {}, drawFullMap() {},
    deployActive: () => state.mapOpen,
    setScoreboard() {}, logToConsole() {},
    projectToOpenMap: () => null,
    kitRowLabelFor: () => '', kitRowLayoutText: () => '',
  };
  const spawning = createSpawning(page);
  const index = name => flags.findIndex(f => f.name === name);
  const snap = ret => ({
    ret: ret ?? null,
    tab: spawning.deployTeamId,
    soldier: state.soldier ? (state.dead ? 'dead' : 'alive') : 'none',
    playerTeam: players.get('player')?.team ?? null,
    stoodOn: state.soldier && !state.dead ? stoodOn : null,
    screenOpen: state.mapOpen,
    offered: spawning.deployFlagIndices().map(i => flags[i].name),
  });
  return {
    flags, round, spawning,
    open: () => snap(spawning.openDeploy()),
    select: name => snap(spawning.selectDeployFlag(index(name))),
    commit: () => snap(spawning.deploySpawn()),
    die: t => { round.clock = t; state.dead = true; spawning.noteDeath(); return snap(); },
    tick: t => { round.clock = t; return snap(spawning.waveTick()); },
    flagTeam: (name, team) => { flags[index(name)].team = team; return snap(); },
  };
}

/** The report's steps: the bridge his, a life there, a death, the commit held for the wave, the bridge going to `lostTo`. */
function lostWhileDead(lostTo) {
  const p = makePage(level());
  const out = {};
  p.flagTeam('Bridge', 2);
  p.open();
  p.select('Bridge');
  out.first = p.commit();
  p.die(50);
  p.open();
  out.held = p.commit();
  p.flagTeam('Bridge', lostTo);
  out.wave = p.tick(76);
  out.selectLost = p.select('Bridge');
  out.selectEnemyBase = p.select('Axis_Base');
  out.selectOwnBase = p.select('Allied_Base');
  out.respawn = p.commit();
  return out;
}

const out = {};
out.taken = lostWhileDead(1);
out.neutral = lostWhileDead(0);
// Before the first spawn the flag still picks the side: a number key on the
// other side's flag moves the tab, as it always has.
{
  const p = makePage(level());
  out.join = { open: p.open(), select: p.select('Axis_Base'), commit: p.commit() };
}
// A live player whose flag is lost under him, redeploying with R (no magazine): no spawn there.
{
  const p = makePage(level());
  p.flagTeam('Bridge', 2);
  p.open();
  p.select('Bridge');
  p.commit();
  p.flagTeam('Bridge', 1);
  out.advance = { ret: p.spawning.spawnAtFlag(true) };
}
// A side with no flag of its own (a one-sided extract) still spawns, on a neutral flag, as the world's own fallback
// does for bots; never on the other side's.
{
  const p = makePage(level({ allied: false }));
  p.open();
  p.spawning.chooseTeam(2);
  const select = p.select('Bridge');
  out.noOwnFlag = { select, commit: p.commit() };
}
// The world's own rule, whoever asks (a dead bot's last flag, a stuck bot's redeploy with `advance`): a soldier with a side
// is never stood on the other side's flag, and keeps his side; a neutral flag and his own still take him.
{
  const extras = level();
  const flags = spawnFlags(extras);
  const players = new Map();
  const world = { players, flags, extras, collider: null, hullAround: null, combatArea: null, groundHeight: null,
                  player: id => players.get(id) ?? null };
  world.spawnPlayer = (id, o) => spawnPlayer(world, id, o);
  const byName = name => flags.find(f => f.name === name);
  addPlayer(world, 'bot', { team: 2, flag: byName('Allied_Base') });
  const before = players.get('bot').spawnIndex;
  byName('Bridge').team = 1;
  const enemy = spawnPlayer(world, 'bot', { flag: byName('Bridge'), advance: true });
  const enemyBase = spawnPlayer(world, 'bot', { flag: byName('Axis_Base') });
  out.world = { enemy: enemy?.flag?.name ?? null, enemyBase: enemyBase?.flag?.name ?? null, team: players.get('bot').team,
                walked: players.get('bot').spawnIndex !== before };
  byName('Bridge').team = 0;
  out.world.neutral = spawnPlayer(world, 'bot', { flag: byName('Bridge') })?.flag?.name ?? null;
  out.world.own = spawnPlayer(world, 'bot', { flag: byName('Allied_Base') })?.flag?.name ?? null;
  out.world.teamAfter = players.get('bot').team;
}
process.stdout.write(JSON.stringify(out));
