// `viewer/collision-table.js` under node: which collision file a level's
// bodies read, and the tree's whole file read in when a body needs a mesh the
// level's own file does not carry. Prints one JSON object for
// test_collision_table.py.
import { createCollisionTable } from '../viewer/collision-table.js';

const SHARED = '/maps/mods/m/_shared/collision-meshes.json';
const LEVEL = '/maps/mods/m/lvl/collision-meshes.json';
const OTHER = '/maps/mods/m/other/collision-meshes.json';

const INDEX = ['sherman_hull', 'tiger_hull', 'willy_hull'];
const shared = () => ({
  meshes: {
    tiger_hull: { bbox: [[0, 0, 0], [1, 1, 1]], layers: [] },
    sherman_hull: { bbox: [], layers: [] },
    willy_hull: { bbox: [], layers: [] },
  },
  geometries: { tiger_hull_m1: 'tiger_hull', sherman_hull_m1: 'sherman_hull' },
  mobility: { tiger: 1, sherman: 1 },
  staticCoarse: { house_m1: { v: [] }, bunker_m1: { v: [] } },
});
// A level's share: its own meshes and coarse layers, the small tables whole,
// and the shared file's index.
const own = () => ({
  from: { sha256: 'ab', bytes: 2 },
  roots: ['tiger', 'ammobox'],
  meshIndex: INDEX,
  meshes: { tiger_hull: { bbox: [[0, 0, 0], [1, 1, 1]], layers: [
    { v: [0.1, -2, 3.25], vm: [4], f: [0, 0, 0], fm: [70000], n: [0, 1, 0] },
    { v: [], vm: [], f: [], fm: [], n: [] },
  ] } },
  geometries: { tiger_hull_m1: 'tiger_hull', sherman_hull_m1: 'sherman_hull' },
  mobility: { tiger: 1, sherman: 1 },
  // A list with an entry no Uint32Array holds is left as it was.
  staticCoarse: { house_m1: { v: [1, 2, 3], f: [0, 0, 0], fm: [-1] } },
});
const other = () => ({ roots: ['willy'], meshIndex: INDEX, meshes: { willy_hull: { bbox: [], layers: [] } },
  geometries: { tiger_hull_m1: 'tiger_hull', sherman_hull_m1: 'sherman_hull' } });

/** A fetch stand-in: the files by address, each request recorded; a
 *  request for a missing file answers null, as a 404 does. */
function server(files) {
  const asked = [];
  const gates = new Map();
  return {
    asked,
    hold(url) { let open; gates.set(url, new Promise(resolve => { open = resolve; })); return () => open(); },
    fetchJson: async url => {
      asked.push(url);
      const bare = url.split('?')[0];
      if (gates.has(bare)) await gates.get(bare);
      const make = files[bare];
      return make ? make() : null;
    },
  };
}
const reads = (srv, url) => srv.asked.filter(u => u.split('?')[0] === url).length;

// Scene nodes the way a glb's are: `userData` on each, children below.
const node = (name, userData = {}, children = []) => ({ name, userData, children });
const tiger = () => node('Tiger', { control: 'Tiger' }, [
  node('hull', { sourceGeometry: 'TIGER_HULL_M1' }),
  node('lod', {}, [node('wreck', { geometry: 'Tiger_Wreck_M1' })]),
]);
const sherman = () => node('Sherman', { control: 'Sherman' }, [node('hull', { sourceGeometry: 'Sherman_Hull_M1' })]);
// A mesh file named by its own geometry, no alias (the index has it).
const willy = () => node('Willy', {}, [node('hull', { geometry: 'Willy_Hull' })]);
const house = () => node('House', { geometry: 'house_m1' });
// A three.js object: walked with its own `traverse`.
const traversable = inner => ({
  name: 'scene',
  traverse(visit) {
    const stack = [inner];
    while (stack.length) {
      const object = stack.pop();
      visit(object);
      stack.push(...(object.children ?? []));
    }
  },
});

const out = {};
let t = 0;
const bust = () => `?t=${++t}`;

// --- a level whose row names its own file
{
  const srv = server({ [SHARED]: shared, [LEVEL]: own, [OTHER]: other });
  const warnings = [];
  const table = createCollisionTable({ fetchJson: srv.fetchJson, bust, warn: w => warnings.push(w) });
  const first = await table.load({ levelUrl: LEVEL, sharedUrl: SHARED });
  const again = await table.load({ levelUrl: LEVEL, sharedUrl: SHARED });
  const level = node('scene', {}, [tiger(), house(), node('empty')]);
  const ensured = await table.ensure([level]);
  const layer = first.meshes.tiger_hull.layers[0];
  const kinds = l => Object.fromEntries(['v', 'vm', 'f', 'fm', 'n'].filter(k => k in l).map(k => [k, l[k].constructor.name]));
  out.compact = {
    layer: kinds(layer),
    empty: kinds(first.meshes.tiger_hull.layers[1]),
    values: { v: [...layer.v], vm: [...layer.vm], f: [...layer.f], fm: [...layer.fm], n: [...layer.n] },
    float32: Math.fround(0.1) === layer.v[0],
    coarse: kinds(first.staticCoarse.house_m1),
    bbox: Array.isArray(first.meshes.tiger_hull.bbox),
  };
  out.own = {
    asked: srv.asked.map(u => u.split('?')[0]),
    busted: srv.asked.every(u => u.includes('?t=')),
    same: first === again,
    meshes: Object.keys(first.meshes),
    kept: ['roots', 'from', 'meshIndex'].filter(key => key in first),
    partial: table.partial,
    source: table.source,
    // Its own vehicles and statics: nothing to read, in any case, by alias,
    // under a three.js `traverse` too.
    missingLevel: [...table.missing([level])],
    missingTraversed: [...table.missing([traversable(tiger())])],
    ensuredSame: ensured === first,
    sharedReads: reads(srv, SHARED),
    covers: [table.cover(tiger()), table.cover(house()), table.cover(null)],
    missingSherman: [...table.missing([node('scene', {}, [tiger(), sherman()])])],
    missingWilly: [...table.missing([willy()])],
    warned: warnings.length,
  };

  // The level's scene holds a vehicle the cut does not carry: the shared
  // file is read in before any body is built, into the same table, once
  // however many ask.
  const scene = node('scene', {}, [tiger(), node('pool', {}, [sherman()])]);
  const [a, b] = await Promise.all([table.ensure([scene]), table.ensure([scene])]);
  out.ensure = {
    widenedKinds: Object.values(first.staticCoarse).map(l => l.v?.constructor?.name ?? null),
    sharedReads: reads(srv, SHARED),
    same: a === first && b === first,
    meshes: Object.keys(first.meshes).sort(),
    geometries: Object.keys(first.geometries).sort(),
    mobility: first.mobility,
    coarse: Object.keys(first.staticCoarse).sort(),
    partial: table.partial,
    missing: [...table.missing([scene, willy()])],
    cover: table.cover(sherman()),
    // Said once, not once a caller.
    warned: warnings.length,
    said: warnings[0] ?? null,
  };

  // Another level of the same tree: its own file, read afresh.
  const next = await table.load({ levelUrl: OTHER, sharedUrl: SHARED });
  out.next = {
    meshes: Object.keys(next.meshes),
    different: next !== first,
    partial: table.partial,
    missing: [[...table.missing([willy()])], [...table.missing([tiger()])]],
    widening: table.widening,
  };
}

// --- a body built after the load that needs a mesh the cut lacks: asked
// for, the shared file read in for the next one
{
  const srv = server({ [SHARED]: shared, [LEVEL]: own });
  const warnings = [];
  const table = createCollisionTable({ fetchJson: srv.fetchJson, warn: w => warnings.push(w) });
  const got = await table.load({ levelUrl: LEVEL, sharedUrl: SHARED });
  const now = table.cover(sherman());
  const coverAgain = table.cover(sherman());
  const widened = await table.widening;
  out.cover = {
    now,
    coverAgain,
    sharedReads: reads(srv, SHARED),
    same: widened === got,
    after: table.cover(sherman()),
    partial: table.partial,
    warned: warnings.length,
    said: warnings[0] ?? null,
  };
}

// --- a level whose own file cannot be read: the tree's whole file
{
  const srv = server({ [SHARED]: shared });
  const warnings = [];
  const table = createCollisionTable({ fetchJson: srv.fetchJson, warn: w => warnings.push(w) });
  const got = await table.load({ levelUrl: LEVEL, sharedUrl: SHARED });
  out.unread = {
    asked: srv.asked,
    meshes: Object.keys(got.meshes).sort(),
    partial: table.partial,
    missing: [...table.missing([sherman(), tiger()])],
    cover: table.cover(sherman()),
    widening: table.widening,
    warned: warnings.length,
  };
}

// --- no row key: the tree's whole file, as before
{
  const srv = server({ [SHARED]: shared });
  const table = createCollisionTable({ fetchJson: srv.fetchJson });
  const got = await table.load({ levelUrl: null, sharedUrl: SHARED });
  await table.ensure([sherman()]);
  out.whole = { asked: srv.asked, meshes: Object.keys(got.meshes).length, partial: table.partial,
    cover: table.cover(sherman()) };
}

// --- a level left before its file landed: the later level's table stands
{
  const srv = server({ [SHARED]: shared, [LEVEL]: own, [OTHER]: other });
  const open = srv.hold(LEVEL);
  const table = createCollisionTable({ fetchJson: srv.fetchJson });
  const slow = table.load({ levelUrl: LEVEL, sharedUrl: SHARED });
  const fast = await table.load({ levelUrl: OTHER, sharedUrl: SHARED });
  open();
  const late = await slow;
  out.race = { fast: Object.keys(fast.meshes), late: Object.keys(late.meshes), table: Object.keys(table.table.meshes) };
}

// --- a level left while the shared file was being read in: neither table
// takes it
{
  const srv = server({ [SHARED]: shared, [LEVEL]: own, [OTHER]: other });
  const open = srv.hold(SHARED);
  const table = createCollisionTable({ fetchJson: srv.fetchJson });
  const first = await table.load({ levelUrl: LEVEL, sharedUrl: SHARED });
  const widening = table.ensure([sherman()]);
  const next = await table.load({ levelUrl: OTHER, sharedUrl: SHARED });
  open();
  const landed = await widening;
  out.leftWhileWidening = {
    first: Object.keys(first.meshes),
    next: Object.keys(next.meshes),
    landed: landed === next,
    partial: table.partial,
  };
}

// --- the shared file cannot be read while widening: the level's own table
// stays, and the read is not asked again
{
  const srv = server({ [LEVEL]: own });
  const warnings = [];
  const table = createCollisionTable({ fetchJson: srv.fetchJson, warn: w => warnings.push(w) });
  const got = await table.load({ levelUrl: LEVEL, sharedUrl: SHARED });
  const ensured = await table.ensure([sherman()]);
  await table.ensure([sherman()]);
  table.cover(sherman());
  await table.widening;
  out.widenFails = { meshes: Object.keys(got.meshes), same: ensured === got, partial: table.partial,
    sharedReads: reads(srv, SHARED), warned: warnings.length };
}

console.log(JSON.stringify(out));
