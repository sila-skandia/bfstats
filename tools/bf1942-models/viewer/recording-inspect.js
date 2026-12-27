// What a recording says about itself, read in the browser before it is shared
// to the REPLAY feed (features/replay-feed): its level, game type, mod,
// server, length, players and recording player. The API reads the file too,
// and its own reading wins; this is what fills in what a file does not say.
// A recording begun mid-round names no level: it is recognised by its flags,
// as Open recording recognises one (replay-level.js), and failing that the
// share dialog asks.

import { parseRecording } from './replay-recording.js';
import { recorderName } from './replay-chapters.js';
import { recogniseLevel } from './replay-level.js';
import { loadMods, servable, trees as treeMods, VANILLA } from './mods.js';
import { VIEWER_ROOT } from './viewer-root.js';

const ROOT = VIEWER_ROOT;
const VANILLA_PACKS = ['bf1942', 'xpack1', 'xpack2'];

/** A file whose first line is a bf42plus header, `{"k":"h",...}`. */
export async function isRecording(file) {
  try {
    const head = await file.slice(0, 4096).text();
    return JSON.parse(head.split('\n', 1)[0])?.k === 'h';
  } catch {
    return false;
  }
}

/** The recording among what was picked or dropped, and its server log. */
export async function sortRecordingFiles(files) {
  const logs = files.filter(f => /\.xml$/i.test(f.name));
  for (const file of files) {
    if (!logs.includes(file) && await isRecording(file)) return { recording: file, log: logs[0] ?? null };
  }
  const named = files.find(f => /\.ndjson$/i.test(f.name));
  if (named) throw new Error(`${named.name} is not a bf42plus recording.`);
  if (logs.length) throw new Error(`${logs[0].name} is a server log. Choose it together with its recording, a replay_*.ndjson.`);
  throw new Error('That is not a bf42plus recording. Choose a replay_*.ndjson file.');
}

/** The same mod IDs the recordings API will store. */
export function uploadModId(value) {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[a-z0-9_-]{1,64}$/.test(id) ? id : '';
}

/** A BF1942 server file without an actual mod needs an explicit choice. A
 *  tree used to recognise the map or preview a replay does not supply it. */
export function needsUploadMod(rec) {
  return /^server-replay-recorder(?!-bfv)/i.test(rec.recorder?.trim() ?? '') && !uploadModId(rec.mod);
}

/** Allow any mod ID, including mods whose assets are not in the registry. */
export function uploadModField(field, listId, inputClass = '') {
  const caption = document.createElement('span');
  caption.textContent = 'Mod ID';
  caption.id = `${listId}-label`;
  const input = document.createElement('input');
  input.className = inputClass;
  input.placeholder = 'Choose or enter the mod played';
  input.maxLength = 64;
  input.spellcheck = false;
  input.setAttribute('list', listId);
  input.setAttribute('aria-labelledby', caption.id);
  const list = document.createElement('datalist');
  list.id = listId;
  loadMods().then(mods => {
    for (const mod of treeMods(mods)) list.append(new Option(mod.name, mod.id));
  });
  field.append(caption, input, list);
  return input;
}

const manifests = new Map();

/** A mod's maps.json, or null when it could not be read. */
export function levelsOf(mod) {
  if (!manifests.has(mod.id)) {
    const read = fetch(new URL(`${mod.paths.maps}/maps.json`, ROOT), { cache: 'no-cache' })
      .then(response => (response.ok ? response.json() : null))
      .then(list => (Array.isArray(list) ? list : null))
      .catch(() => null);
    manifests.set(mod.id, read);
    read.then(list => { if (!list) manifests.delete(mod.id); });
  }
  return manifests.get(mod.id);
}

async function sceneOf(mod, entry) {
  const report = entry.report ?? String(entry.glb ?? '').replace(/\.glb$/i, '.json');
  if (!report) return null;
  const response = await fetch(new URL(`${mod.paths.maps}/${report}`, ROOT));
  return response.ok ? response.json() : null;
}

/** The mods with maps here, `first` first, as level lists: where a recording
 *  that names no level is looked for, and what the share dialog offers. */
export async function levelTrees(first, also = () => true) {
  // A view's levels are already in its tree's list.
  const mods = treeMods(servable(await loadMods(), 'maps'));
  const own = first?.tree ? mods.find(mod => mod.id === first.tree) ?? first : first;
  const trees = [];
  for (const mod of [own, ...mods.filter(also)]) {
    if (!mod || trees.some(tree => tree.mod.id === mod.id)) continue;
    const levels = await levelsOf(mod);
    if (levels?.length) trees.push({ mod, levels });
  }
  return trees;
}

/**
 * A recording's text, read: `{ rec, mod, level, meta }`. `mod` is the viewer's
 * mod it was made in (its server's, else `fallbackMod`), null for a mod with
 * no maps here yet; `level` the level it names or was recognised as by its
 * flags, '' when neither; `meta` the details the share sends
 * (recordings-api.js `upload`). A mod or level the viewer has not extracted
 * is still shared (features/replay-feed, "Levels not in the viewer yet"): the
 * feed keeps it until it can play.
 */
export async function describeRecording(text, { fallbackMod = VANILLA.id, onStage = () => {} } = {}) {
  onStage('Reading the recording');
  const rec = parseRecording(text);
  const mods = servable(await loadMods(), 'maps');
  const named = String(rec.mod || '').toLowerCase();
  let mod = named ? mods.find(m => m.id === named) ?? null : mods.find(m => m.id === fallbackMod) ?? VANILLA;
  let level = String(rec.level || '').toLowerCase();
  // Only a mod with levels here can be searched or chosen from.
  if (!level && !mod) {
    throw new Error(`It was recorded in ${rec.mod}, which has no maps in the viewer yet, and it does not say which level it was on.`);
  }
  if (!level) {
    onStage('Finding the level by its flags');
    const found = await recogniseLevel(rec, await levelTrees(mod, m => VANILLA_PACKS.includes(m.id)), sceneOf)
      .catch(error => { console.warn('recording-inspect: the level search failed', error); return null; });
    // The level is in the tree it was found in: a Secret Weapons level found
    // from vanilla is xpack2's, and goes up as xpack2's, or the feed looks for
    // it in vanilla's tree and says it is not extracted (gb8ft8napv, Hellendoorn,
    // 2026-11-07).
    if (found) {
      level = String(found.entry.name).toLowerCase();
      mod = found.mod;
    }
  }
  const players = [...new Set([...rec.players.values()].map(p => String(p.name ?? '').trim()).filter(Boolean))];
  return {
    rec,
    mod,
    level,
    meta: {
      level,
      mod: mod?.id ?? named,
      gameMode: String(rec.modeFile || '').replace(/\.con$/i, '').toLowerCase(),
      serverName: rec.server || '',
      recordedBy: recorderName(rec),
      start: rec.start || '',
      durationSeconds: rec.duration || 0,
      players: players.slice(0, 128),
    },
  };
}
