// The map behind a recorded Tank School fight. The current Matchup arena
// can be an entirely different level.
import { imageLoads, rowFor } from './level-art.js';
import { loadMods, packWithLevel } from './mods.js';
import { VIEWER_ROOT } from './viewer-root.js';

// Reuse both pending and completed reads. For large scene reports, keep
// just the minimap's URL and bounds. Failed requests can be retried.
const reads = new Map();
function read(url, select) {
  if (!reads.has(url)) {
    const result = fetch(url)
      .then(res => res.ok ? res.json() : null)
      .then(data => data && select(data, url))
      .catch(() => null);
    reads.set(url, result);
    result.then(value => { if (!value) reads.delete(url); });
  }
  return reads.get(url);
}

/** Share the level list with the arena picker. */
export function studyLevels(mod) {
  const base = mod?.paths?.maps;
  if (!base) return null;
  return read(new URL(`${base}/maps.json`, VIEWER_ROOT).href, rows => Array.isArray(rows) ? rows : null);
}

async function mapBounds({ minimap }, report) {
  const m = minimap?.worldToImage;
  if (!minimap?.image || !Array.isArray(m) || m.length !== 6 || !m.every(Number.isFinite)) return null;
  const [a, b, c, d, e, f] = m;
  if (b || d || a <= 0 || e <= 0) return null;
  const href = new URL(minimap.image, report).href;
  if (!await imageLoads(href)) return null;
  // extract_map.py's _world_to_image frames the combat area, sometimes
  // a crop of the level. In the recording +z is north, opposite glTF z,
  // so the top-left corner solves u = a*x + c = 0, v = f - e*z = 0.
  return { href, west: -c / a, north: f / e, width: 1 / a, height: 1 / e };
}

/** A loaded minimap with bounds in recording metres, or null for a plain grid. */
export async function studyTerrain(fight) {
  const level = fight.row?.level || fight.meta?.level;
  if (!level) return null;
  const mods = await loadMods();
  const modFor = id => mods.find(m => m.id === id);
  const rowsOf = id => studyLevels(modFor(id));
  const id = await packWithLevel(fight.row?.mod || fight.meta?.mod, level, rowsOf);
  const row = rowFor(await rowsOf(id), level);
  if (!row?.report) return null;
  const report = new URL(`${modFor(id).paths.maps}/${row.report}`, VIEWER_ROOT).href;
  return read(report, mapBounds);
}
