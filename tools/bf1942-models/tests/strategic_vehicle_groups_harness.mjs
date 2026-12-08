// Drives `viewer/strategic-ai.js` over an inline copy of Midway's areas and
// vehicle groups (exporter frame, z negated): a unit is ordered only into
// an area its vehicle group is routed to (ledger AI-201).
//
// Run by `tests/test_strategic_vehicle_groups.py`. One JSON object on stdout.

import { StrategicLayer, StrategicAI, StrategicCommand } from './strategic.js';

const area = (name, min, max, radius, neighbours, flags, allowed, side, orderPositions) =>
  ({ name, min, max, radius, neighbours, flags, orderPositions, allowedVehicleGroups: allowed, side, takeable: {},
     landingZones: [], landingZoneUnits: [], expelledUnits: [] });
const AI = (groups) => ({
  vehicleGroups: groups,
  strategicAreas: [
    area('Base', [2044.5, -2142], [2076, -2099], 120, ['EastSide', 'NorthSea', 'SouthSea'], ['Base', 'ControlPoint'], ['land', 'any'], 2,
      { Boat: [0, 0], Infantery: [2109, -2138] }),
    area('EastSide', [2120, -2020], [2150, -1925], 40, ['Base', 'NorthSea'], ['Close', 'ControlPoint'], ['land', 'any'], 2,
      { Boat: [0, 0], Infantery: [2146, -1943] }),
    area('NorthSea', [1833, -1568], [1992, -1504], 10, ['SouthSea'], ['ControlPoint', 'Route', 'Flank'], ['any', 'sea'], 0,
      { Boat: [2050, -3052], Infantery: [0, 0] }),
    area('SouthSea', [1800, -2506], [1980, -2415], 10, ['NorthSea'], ['ControlPoint', 'Route', 'Flank'], ['any', 'sea'], 0,
      { Boat: [2076, -1004], Infantery: [0, 0] }),
  ],
  conditions: [
    { name: 'c', kind: 'Constant', fuzzy: 'Crisp', op: 'EqualGreater', subject: 'Enemy', object: 'Front', value: 0, strength: ['Required'], abort: false },
  ],
  prerequisites: [{ name: 'p', conditions: [{ name: 'c', weight: 1 }] }],
  strategies: [{ name: 'push', aggression: 1.0, attacks: 4, defences: 0, timeLimit: 400, prerequisite: 'p', modifiers: [] }],
  sideStrategies: { 1: ['push'], 2: ['push'] },
});
const FLAGS = () => [
  { name: 'Base', position: [2060, 0, -2120], team: 2 },
  { name: 'Close', position: [2135, 0, -1970], team: 2 },
  { name: 'North', position: [1912, 0, -1536], team: 0 },
  { name: 'South', position: [1890, 0, -2460], team: 0 },
];
const rng = (s) => () => { s = (s * 1103515245 + 12345) >>> 0; return (s >>> 8) / 16777216; };

function run(groups) {
  const layer = new StrategicLayer(AI(groups), FLAGS());
  const units = {
    // A soldier on the beach (`setVehicle 3 Infantery`), the Shokaku's helm (`2 Boat`),
    // a ship's gunner (`9 BoatFixed`) and a plane (`1 Plane`).
    s: { type: 'Infantery', typeIndex: 3, radius: 1, isWalkable: () => true, mounted: false },
    b: { type: 'Boat', typeIndex: 2, radius: 10, isWalkable: () => true, mounted: true },
    g: { type: 'Boat', typeIndex: 9, radius: 10, isWalkable: () => true, mounted: true },
  };
  // Four more helms on the same water: with every area allowed the pool
  // spreads over the targets, so some are sent to the land.
  for (const id of ['b2', 'b3', 'b4', 'b5']) units[id] = units.b;
  const sai = new StrategicAI(layer, { random: rng(5), isWalkable: () => true, unitOf: id => units[id] });
  const cmd = new StrategicCommand(sai, { random: rng(6), isWalkable: () => true, unitOf: id => units[id], candidatesOf: () => [], actuators: {} });
  const pos = { s: [2090, 0, -2000], b: [1900, 0, -1530], g: [1900, 0, -1530],
    b2: [1900, 0, -1530], b3: [1900, 0, -1530], b4: [1900, 0, -1530], b5: [1900, 0, -1530] };
  const ids = Object.keys(pos);
  for (const id of ids) cmd.addBot(id, 1);
  const seen = Object.fromEntries(ids.map(id => [id, new Set()]));
  const alive = () => new Map(Object.entries(pos));
  for (let k = 0; k < 30 * 120; k++) {
    cmd.update(1 / 30, alive());
    for (const id of ids) { const w = cmd.waypointsOf(id); if (w?.area) seen[id].add(w.area.name); }
  }
  const at = n => layer.byName.get(n.toLowerCase());
  const reach = {};
  for (const id of ids) {
    const b = sai.bots.get(id);
    b.area = layer.areaAt(pos[id][0], pos[id][2]);
    reach[id] = Object.fromEntries(['Base', 'EastSide', 'NorthSea', 'SouthSea'].map(n => [n, sai._canReach(b, at(n))]));
  }
  return { seen: Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, [...v].sort()])), reach };
}

const out = {};
out.grouped = run({ land: ['0', '3', '5', '6', '14'], any: ['1', '4', '7', '8', '10', '11', '13'], sea: ['2', '9', '12'] });
out.ungrouped = run({});
console.log(JSON.stringify(out));
