import assert from 'node:assert/strict';
import { installModuleHooks, viewerDir } from '../sim/env.mjs';

installModuleHooks(viewerDir());
const { createRelayState } = await import('../viewer/net-relay.js');
const { KitAmmo } = await import('../viewer/kit-ammo.js');
const { createKitSync, decodeAmmo } = await import('../viewer/relay-kit-ammo.js');

const mags = { A: { size: 30, magazines: 5 }, B: { size: 7, magazines: 3 }, Tool: { size: -1 } };
assert.deepEqual(decodeAmmo(10, 3 + 4 * 13 + 128 * 4, mags.A), { rounds: 12, mags: 3 });
assert.equal(decodeAmmo(9, 3, mags.A), null);
assert.equal(decodeAmmo(5, 2 + 7 * 4, mags.A), null);
assert.equal(decodeAmmo(7, -1, mags.A), null);
assert.deepEqual(decodeAmmo(7, 1, mags.A), {});

const state = createRelayState();
const event = (e, row) => state.ingest({ k: 'e', e, ...row });
const ammo = (...o) => state.ingest({ k: 'ka', o });
const kit = netId => event('createObject', { netId, tmpl: 'kit', cls: 'KitNetworkable' });
state.ingest({ k: 'me', pid: 2 });
event('createPlayer', { pid: 2 });
event('pickupKit', { pid: 2, netId: 20 });
ammo([21, 10, 3 + 4 * 13 + 128 * 4], [22, 6, 1 + 4 * 4]);
assert.equal(state.selfKitAmmo(), null);
kit(20);
const store = new KitAmmo();
const page = { kitAmmo: store, kitLife: {}, currentKit: () => 'Kit', handWeapon: { name: 'A' },
  loadouts: { kits: { Kit: { items: ['A', 'Tool', 'B'], weapons: [{ weapon: 'Tool' }, { weapon: 'B' }, { weapon: 'A' }] } } },
  equipKit() { this.kitLife = {}; store.reset(); return true; } };
const sync = createKitSync(page, async name => mags[name]);
const step = async now => {
  sync(state.selfKitAmmo(), now);
  await new Promise(resolve => setImmediate(resolve));
  sync(state.selfKitAmmo(), now);
};
await step(0);
const a = store.peek('A');
assert.deepEqual([a.rounds, a.mags, store.peek('B').rounds], [12, 2, 3]);
a.rounds = 11;
page.handWeapon.lastShotAt = 10;
ammo([21, 7, 1 + 4 * 11], [22, 5, 2 + 4]);
await step(100);
assert.equal(a.rounds, 11);
assert.equal(store.peek('B').rounds, 0);
ammo([21, 5, 2 + 4 * 6]);
await step(2100);
assert.deepEqual([a.rounds, a.mags], [11, 4]);
a.mags--;
await step(2200);
assert.equal(a.mags, 3);
kit(30);
ammo([31, 7, 1 + 4 * 2]);
event('pickupKit', { pid: 2, netId: 30 });
await step(2400);
assert.equal(store.peek('A').rounds, 1);
assert.equal(store.peek('B'), null);
event('destroyObject', { netId: 30 });
kit(30);
assert.equal(state.selfKitAmmo()?.rows.has(31) ?? false, false);
event('pickupKit', { pid: 2, netId: 30 });
event('score', { pid: 2, kind: 4 });
assert.equal(state.selfKitAmmo(), null);
