// The replay loads its soldiers' bodies before it shows (replay-bodies.js
// `warmAt`), under node: every pose pair of every kit in the round, those of
// the men alive at the opening first, with progress. One JSON report on
// stdout, read by test_replay_body_warm.py.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installModuleHooks, viewerDir } from '../sim/env.mjs';

const viewer = viewerDir();
installModuleHooks(viewer);
const { ReplaySoldiers } = await import(pathToFileURL(path.join(viewer, 'replay-bodies.js')).href);

const loadouts = {
  kits: {
    GB_Assault: { weapons: [{ weapon: 'Bar1918' }, { weapon: 'Colt' }] },
    German_Scout: { weapons: [{ weapon: 'K98Sniper' }, { weapon: 'Luger' }] },
    GB_Medic: { weapons: [{ weapon: 'Thompson' }] },
  },
};
// A man alive from the start, one who spawns at 100 and dies at 200, one who
// spawns at 300, and a second man in a kit already listed.
const rec = {
  lives: [
    { soldier: true, tmpl: 'BritishSoldier', team: 2, created: 1, destroyed: 500, kitTemplate: 'GB_Medic' },
    { soldier: true, tmpl: 'GermanSoldier', team: 1, created: 100, destroyed: 200, kitTemplate: 'German_Scout' },
    { soldier: true, tmpl: 'BritishSoldier', team: 2, created: 300, destroyed: 600, kitTemplate: 'GB_Assault' },
    { soldier: true, tmpl: 'BritishSoldier', team: 2, created: 310, destroyed: 600, kitTemplate: 'GB_Medic' },
  ],
};

const run = async t => {
  const warmed = [];
  const kits = [];
  const progress = [];
  const self = {
    player: { rec },
    bodies: {
      warmHeld: async (soldier, team, weapon) => { warmed.push(`${soldier}|${team}|${weapon}`); },
      warmKit: async kit => { kits.push(kit); },
    },
  };
  self.kitItems = ReplaySoldiers.prototype.kitItems.bind(self);
  const done = await ReplaySoldiers.prototype.warmAt.call(self, loadouts, t, (d, n) => progress.push([d, n]));
  return { done, warmed, kits, last: progress[progress.length - 1], first: progress[0] };
};

const results = { at350: await run(350), at0: await run(0) };
// No warm to call: nothing loads, nothing throws.
results.noBodies = await ReplaySoldiers.prototype.warmAt.call({ player: { rec }, bodies: null }, loadouts, 0);

// Arnhem 93kmkqhqzc: the followed player spawns after others, holding
// item 3. His pose was loaded but his rig still had to wait for the beret
// and hip pack. Run the page's actual pose cache, dresser and body builder.
const imp = name => import(pathToFileURL(path.join(viewer, name)).href);
const [THREE, { createBotVisuals }, { createSoldierDress, wornSlots }, { bag }] = await Promise.all([
  imp('vendor/three.module.js'), imp('bot-visuals.js'), imp('soldier-dress.js'), imp('page-bag.js'),
]);
const requests = [];
const loader = { loadAsync: async url => {
  requests.push(url.split('/').pop());
  const scene = new THREE.Group();
  for (const name of ['A', 'HipPack']) {
    const bone = new THREE.Bone();
    bone.name = name;
    scene.add(bone);
  }
  return { scene, animations: [] };
} };
const template = 'GB_SpecOpsStenMk5';
const worn = [{ bone: 'A', slot: 'head', glb: 'Brit_beret.kit.glb' },
  { bone: 'HipPack', slot: 'hip', glb: 'British_hippack.kit.glb' }];
globalThis.fetch = async url => url.endsWith('/kits.json')
  ? { ok: true, json: async () => ({ kits: [{ template, worn }] }) }
  : { ok: false, status: 404 };
const soldierDress = createSoldierDress({ loader, bases: () => ['models'], bust: () => '' });
const ctx = {
  scene: new THREE.Scene(), modelsBase: 'models', bust: () => '',
  makeReplayBodies: shim => createBotVisuals(bag({
    footBodyLoader: loader, footBodyClips: async () => [], bindDynamicShading() {}, soldierDress,
  }, shim)),
};
const opening = {
  lives: [rec.lives[0], { soldier: true, tmpl: 'BritishSoldier', team: 2, pid: 5, nid: 868,
    created: 66.636, destroyed: 185, kitTemplate: template }],
  stances: new Map([[868, [{ t: 66.721, item: 3 }]]]),
};
const soldiers = new ReplaySoldiers({ rec: opening, followPid: 5, ctx });
await soldiers.warmAt({ kits: { ...loadouts.kits, [template]: {
  weapons: [{ slot: 1, weapon: 'KnifeAllies' }, { slot: 3, weapon: 'StenMK5' }],
} } }, 66.721);
const primed = requests.splice(0);
const vis = await soldiers.bodies.ensureBotVisual({
  playerId: 'replay:5', soldierTemplate: 'BritishSoldier', kit: template, kitPrimary: 'StenMK5',
});
results.opening = { primed, late: requests, worn: wornSlots(vis.rig.scene) };
console.log(JSON.stringify(results));
