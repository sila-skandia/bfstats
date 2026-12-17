// Exercise the map's actual contact hooks with one live bot and a tiny world.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadViewerModules, viewerDir, seedMathRandom } from '../sim/env.mjs';

const M = await loadViewerModules(viewerDir());
seedMathRandom(9);
const html = readFileSync(new URL('../viewer/map.html', import.meta.url), 'utf8');
const hook = name => html.match(new RegExp('^  ' + name + ': [\\s\\S]*?^  },', 'm'))[0];
const impact = html.match(/^guns\.onImpact = [\s\S]*?^};/m)[0];
const helpers = html.match(/^function proving(?:Incoming|LocalRound)\([\s\S]*?^}/gm).join('\n');
const contacts = await import('../viewer/proving-incoming.js');

const hull = {}, collider = new M.WorldCollider();
const guns = { collider };
const incoming = [], billed = [], school = [];
const localPlayer = { occupancy: null, applyDamageToPlayer: amount => billed.push(amount) };
const page = {
  ...contacts, LOCAL_PLAYER: 'local', guns, localPlayer,
  soldierKit: {}, vehicles: { firerOf: () => null },
  wrecks: { damageVisuals: new Map([[0, { node: { parent: hull } }], [1, { node: {} }]]) },
  provingPage: { noteIncoming: record => incoming.push(record), noteImpact: record => school.push(record) },
  vehicleHits: { applyVehicleHit: record => billed.push(record.damage) },
  passingRounds: { fly() {} }, comms: { noteAttack() {} }, botSpeaker() {},
};
const wire = new Function(...Object.keys(page), 'PROVING',
  `${helpers}\n${impact}\nreturn { ${hook('onRound')} ${hook('damageTarget')} };`);
const hooks = wire(...Object.values(page), true);

// A contact's point is the actual bone origin, not the closest point on
// the ray. A later ray reuses the referee's scratch arrays.
const players = new Map([['local', { team: 1, soldier: { x: 0, y: 0, z: 8 } }], ['bot', { team: 2 }]]);
const world = { players, player: id => players.get(id), armorOf: () => null, collider };
const cap = { bone: 'Bip01 L Forearm', a: [0, 1, 8], b: [0.1, 1, 8], origin: [0.1, 1, 8], distSq: 0.01, material: 42 };
let capsules = [cap];
const ref = M.createBotReferee({
  ...hooks, world: () => world, roundDamage: () => 12, capsulesOf: () => capsules,
});
const bot = new M.BotController({ playerId: 'bot', world, weapons: [{ name: 'test', weaponFire: 'PIFire' }] });
bot.setWeaponData('test', { round: { material: 42 }, reach: 16, roundOfFire: 1 });
bot.getPosition = () => [0, 0, 0];
bot.aimRay = () => ({ origin: [0, 1, 0], dir: [0, 0, 1] });
bot.aimDeviation = 0;
ref.bots.push(bot);
function fire() {
  bot.isFiring = true;
  bot._fireCooldown = 0;
  ref.fireTick(1 / 30);
}
fire();
assert.equal(ref.lastRound.dist, 8);
assert.equal(incoming.length, 1, 'one notification for the player hit by a bot ray');
assert.equal(incoming[0].bone, cap.bone);
assert.deepEqual(incoming[0].point, cap.origin);
assert.equal(incoming[0].damage, 0);
ref.lastRound.origin[1] = 100;
assert.deepEqual(incoming[0].origin, [0, 1, 0]);
capsules = null;
fire();
assert.equal(incoming.length, 2);
assert.equal(incoming.pop().bone, null, 'a stand-in body reports no invented region');
capsules = [cap];

// An intervening object occludes the body. The player's own hull reports
// the nearer contact once, even if the referee also resolved a body.
let owner = 1, distance = 4;
collider.dynamicCast = () => ({ t: distance, owner, x: 0, y: 1, z: distance, nx: 0, ny: 0, nz: -1, material: 51 });
localPlayer.occupancy = { root: hull };
fire();
assert.equal(incoming.length, 1);
owner = 0;
fire();
assert.equal(incoming.length, 2);
assert.equal(incoming[1].owner, 0);
assert.equal(incoming[1].material, 51);
assert.deepEqual(incoming[1].point, [0, 1, 4]);
players.get('local').soldier = null;
fire();
assert.equal(incoming.length, 3);
distance = 20;
fire();
assert.equal(incoming.length, 3, 'no notification beyond the ray reach');

// Flown rounds have already found the first contact. The firing stamp
// survives a seat change and the Range's school hook still sees impacts.
const record = { kind: 'object', owner: 0, point: [1, 2, 3], material: 51, damage: 13,
                 firerGroup: { firer: 'local' }, stamp: { firer: 'bot' } };
guns.onImpact(record, { dx: 0, dy: -0.6, dz: 0.8 });
assert.equal(incoming.length, 4);
assert.equal(incoming.at(-1).damage, 0);
assert.deepEqual(incoming.at(-1).travel, [0, -0.6, 0.8]);
assert.equal(record.damage, 13);
assert.equal(school.length, 1);
guns.onImpact({ ...record, owner: 1 });
guns.onImpact({ ...record, stamp: null, firerGroup: {} });
guns.onImpact({ ...record, kind: 'endOfLife', owner: -1 });
guns.onImpact({ ...record, firerGroup: { replay: true } });
localPlayer.occupancy = null;
guns.onImpact(record);
guns.onImpact({ ...record, kind: 'soldier', target: 'bot', owner: -1 });
assert.equal(incoming.length, 4);
guns.onImpact({ ...record, kind: 'soldier', target: 'local', owner: -1, bone: cap.bone,
                firerGroup: { firer: 'bot' }, stamp: null });
assert.equal(incoming.length, 5);
assert.equal(incoming.at(-1).bone, cap.bone);
assert.deepEqual(billed, []);
guns.onImpact({ ...record, stamp: { firer: 'local' } });
assert.deepEqual(billed, [13]);
const ordinary = wire(...Object.values(page), false);
ordinary.damageTarget({ targetId: 'local', damage: 5 }, bot);
guns.onImpact(record);
assert.deepEqual(billed, [13, 5, 13]);
assert.equal(incoming.length, 5);
