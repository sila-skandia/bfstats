// The collision companion table a level's bodies read: the level's own share
// of its tree's `_shared/collision-meshes.json` where its `maps.json` row
// names one (`collision`, `extract_level_collision.py`), else the tree's
// whole file (features/replay-performance, "A phone's memory").
//
// The shared file holds every vehicle and emplacement the mod declares:
// FHSW Europe's is 108 MB, 107 of it the collision layers of 4,746 meshes,
// which a page fetched, held as text and parsed for every level, on a phone
// whose page iOS ends somewhere past 1.5 to 3 GB. A level's own file holds the
// meshes the templates it places and spawns reach, the small tables whole,
// and `meshIndex`, the name of every mesh the shared file has. A body that
// needs a mesh in the index and not in the file (a hull a server seats a
// player in that the level never places) has the shared file read in, merged into the
// table in place, so every holder of the table has it: `ensure` before the
// bodies are built (the level's scene, with what its load parks in it),
// `cover` as each one is. Either file is held with its collision layers'
// lists as typed arrays (`compact`): parsed, Sector 318's own 11.6 MiB held
// 74 MB of WebKit's page, and FHSW Europe's whole file 239 MB; as typed
// arrays, 3 and 72.

/** The tables a collision file carries, each keyed by a lower-case name. */
const TABLES = ['meshes', 'geometries', 'headerBoxes', 'scales', 'groups', 'mobility',
  'rootRadius', 'staticCoarse'];

/** What a node's lookups key a mesh by (`vehicle-bodies.js` `meshEntryFor`). */
const GEOMETRY_KEYS = ['sourceGeometry', 'geometry'];

const meshCount = n => `${n} ${n === 1 ? 'mesh' : 'meshes'}`;

/** A layer's vertex lists (positions, normals) and index lists (faces, the
 *  vertices' and faces' materials). */
const FLOAT_LISTS = ['v', 'n'];
const INDEX_LISTS = ['f', 'vm', 'fm'];

/** `list` as a Uint32Array when every entry is one, else as it is. */
function indexList(list) {
  for (const value of list) if (!(Number.isInteger(value) && value >= 0 && value <= 0xffffffff)) return list;
  return Uint32Array.from(list);
}

/**
 * A layer's lists as typed arrays, in place. Each reader copies them into
 * typed arrays of its own anyway (`vehicle-bodies.js` `shapeFromMeshEntry`:
 * Float32Array positions and normals; `coarse-layer.js`), so no reader sees
 * another value; held parsed, a list of numbers costs WebKit's page several
 * times its text: Sector 318's own file, 11.6 MiB of it, held 74 MB.
 */
function compactLayer(layer) {
  if (!layer || typeof layer !== 'object') return;
  for (const key of FLOAT_LISTS) if (Array.isArray(layer[key])) layer[key] = Float32Array.from(layer[key]);
  for (const key of INDEX_LISTS) if (Array.isArray(layer[key])) layer[key] = indexList(layer[key]);
}

/** Every collision layer of `doc` (`meshes`, `staticCoarse`) compacted. */
function compact(doc) {
  for (const entry of Object.values(doc?.meshes ?? {})) {
    for (const layer of entry?.layers ?? []) compactLayer(layer);
  }
  for (const layer of Object.values(doc?.staticCoarse ?? {})) compactLayer(layer);
  return doc;
}

/** Each object under each of `nodes`, the nodes too: a three.js `traverse`
 *  where there is one, else the `children` arrays. */
function eachObject(nodes, visit) {
  for (const node of nodes ?? []) {
    if (!node) continue;
    if (typeof node.traverse === 'function') { node.traverse(visit); continue; }
    const stack = [node];
    while (stack.length) {
      const object = stack.pop();
      visit(object);
      for (const child of object.children ?? []) stack.push(child);
    }
  }
}

/**
 * `fetchJson(url)` resolves to the parsed file or null; `bust()` is added to
 * an address as it is fetched, never to the address a table is known by.
 * Returns `{ load, missing, cover, ensure, widen, table, source, widening,
 * partial }`: `load({ levelUrl, sharedUrl })` the table for a level (the
 * level's own file when `levelUrl` is given and can be read, else the shared
 * one; the same table again for the same address); `missing(nodes)` the mesh
 * files the bodies of `nodes` would read from the shared file and the table
 * lacks; `ensure(nodes)` reads the shared file in when there are any and
 * resolves once the table has them; `cover(node)` asks for the same and
 * answers whether the table has them now.
 */
export function createCollisionTable({ fetchJson, bust = () => '', warn = () => {} } = {}) {
  let source = null;     // the address the table was read from
  let shared = null;     // the tree's shared file, for `widen`
  let table = null;
  let index = null;      // the shared file's mesh files, while the table is a level's share
  let pending = null;    // { key, promise } of the load in flight
  let widening = null;   // the shared file's load into a level's own table

  async function read(levelUrl, sharedUrl) {
    if (levelUrl) {
      const own = await fetchJson(`${levelUrl}${bust()}`);
      if (own && typeof own === 'object') return { doc: own, from: levelUrl };
      warn(`no level collision file at ${levelUrl}: the tree's whole file instead`);
    }
    return { doc: sharedUrl ? await fetchJson(`${sharedUrl}${bust()}`) : null, from: sharedUrl };
  }

  function adopt({ doc, from }, sharedUrl) {
    source = from;
    shared = sharedUrl;
    widening = null;
    table = doc && typeof doc === 'object' ? doc : null;
    index = table && Array.isArray(table.meshIndex) && from !== sharedUrl
      ? new Set(table.meshIndex.map(name => String(name).toLowerCase()))
      : null;
    // Out of every walk over the table: what the level's file says of
    // itself (`roots`, the templates it was cut for; `from`, the shared
    // file's identity, for the publisher) and the index, which is `index`.
    if (table) {
      delete table.roots;
      delete table.from;
      delete table.meshIndex;
      compact(table);
    }
    return table;
  }

  function load({ levelUrl = null, sharedUrl = null } = {}) {
    const key = `${levelUrl ?? ''}|${sharedUrl ?? ''}`;
    if (pending?.key === key) return pending.promise;
    const promise = read(levelUrl, sharedUrl)
      .catch(() => ({ doc: null, from: null }))
      .then(result => (pending?.key === key ? adopt(result, sharedUrl) : table));
    pending = { key, promise };
    return promise;
  }

  /** The mesh files the bodies of `nodes` read that the shared file has and
   *  the table does not: none once the table is the whole file. */
  function missing(nodes) {
    const out = new Set();
    if (!table || !index) return out;
    const meshes = table.meshes ?? {};
    const aliases = table.geometries ?? {};
    eachObject(nodes, object => {
      const data = object?.userData ?? object?.extras;
      if (!data) return;
      for (const field of GEOMETRY_KEYS) {
        const name = data[field];
        if (typeof name !== 'string' || !name) continue;
        const key = name.toLowerCase();
        const file = aliases[key] ?? key;
        if (index.has(file) && !(file in meshes)) out.add(file);
      }
    });
    return out;
  }

  /** The shared file merged into a level's own table, once. Resolves to
   *  the table. */
  function widen() {
    if (!index || !table || !shared) return Promise.resolve(table);
    if (widening) return widening;
    const into = table;
    const url = shared;
    widening = Promise.resolve(fetchJson(`${url}${bust()}`)).catch(() => null).then(whole => {
      if (into !== table) return table;
      if (!whole || typeof whole !== 'object') {
        warn(`the tree's collision file could not be read (${url})`);
        return table;
      }
      compact(whole);
      for (const name of TABLES) {
        if (!whole[name]) continue;
        into[name] = Object.assign(into[name] ?? {}, whole[name]);
      }
      index = null;
      return table;
    });
    return widening;
  }

  /** The shared file read in if the bodies of `nodes` need any of it;
   *  resolves to the table once it is in (or could not be). */
  function ensure(nodes) {
    const need = missing(nodes);
    if (!need.size) return Promise.resolve(table);
    if (!widening) {
      warn(`${meshCount(need.size)} outside this level's collision file (${[...need][0]}): reading the tree's`);
    }
    return widen();
  }

  /** A body is about to be made for `node`: whether the table has what it
   *  reads now. When it does not, the shared file is on its way (`widen`). */
  function cover(node) {
    const need = missing([node]);
    if (!need.size) return true;
    if (!widening) {
      const name = node?.userData?.control ?? node?.name ?? 'a vehicle';
      warn(`${name} reads ${meshCount(need.size)} outside this level's collision file: reading the tree's`);
      widen();
    }
    return false;
  }

  return {
    load,
    missing,
    cover,
    ensure,
    widen,
    get table() { return table; },
    get source() { return source; },
    get widening() { return widening; },
    /** Whether the table is a level's own share rather than the whole file. */
    get partial() { return !!index; },
  };
}
