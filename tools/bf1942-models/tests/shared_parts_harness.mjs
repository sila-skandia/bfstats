// The page's reader of a packed vehicle sound table (vehicle-audio.js
// `unpackSharedTable`) under node: the table at argv[2] put back, printed as
// `{ doc, sameLayers, sameRelease }` for test_shared_parts.py. `sameLayers`
// says whether the first two vehicles' first guns hold one layer list (one
// object, the way the file writes it once), `sameRelease` the same of their
// `release` patches.
import fs from 'node:fs';
import { unpackSharedTable } from '../viewer/vehicle-audio.js';

const doc = unpackSharedTable(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')));
const [a, b] = doc?.vehicles ?? [];
console.log(JSON.stringify({
  doc,
  sameLayers: Boolean(a && b) && a.weapons[0].layers === b.weapons[0].layers,
  sameRelease: Boolean(a && b) && a.weapons[0].release === b.weapons[0].release,
}));
