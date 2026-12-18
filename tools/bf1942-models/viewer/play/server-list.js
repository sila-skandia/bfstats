// The internet servers, as the MULTIPLAY screen lists them.
//
// The game fills `Join/Internet/InternetServerList` from the GameSpy master
// and each server's own reply. That master is long gone; the stats site
// keeps the same list (BFList, polled every 30 s) and its landing page reads
// it from `GET /stats/liveservers/bf1942/servers`. This reads the same
// endpoint and turns each server into the fields the engine's row builder
// reads off a GameSpy reply (`features/multiplay-front-end/README.md`, "The
// server rows").
//
// Where the API is (`statsBase`): deployed, it is this origin (HAProxy
// sends the play host's /stats to the API). Served from this PC, it is the
// stats site's dev server, `npm run dev` in ui/ on :5173, which proxies
// /stats to the local API; the API allows any origin when
// `Cors:AllowedOrigins` is unset, as it is locally. `?api=<origin>` points
// it anywhere else.

import { isLocalHost } from '../recordings-api.js';

export const LIVE_STATS = 'https://bfstats.io';
export const LOCAL_STATS = 'http://localhost:5173';

/** The origin `/stats` is read from: `?api=`, else this origin
 *  (proxied by serve_viewer locally, or HAProxy in production). */
export function statsBase(page = globalThis.location) {
  const asked = new URLSearchParams(page?.search || '').get('api');
  if (asked) {
    if (asked === 'local') return LOCAL_STATS;
    if (asked === 'live') return LIVE_STATS;
    return asked.replace(/\/+$/, '');
  }
  return '';
}

/** The API's own edge cache holds the list for 30 s, so reading it more
 *  often would only read the same answer. */
export const POLL_MS = 30000;

/** One server off the API, as a row. Names are kept as the API sends them:
 *  the game draws a server's raw bytes in its Latin face, which is what the
 *  API's string already is (`$pn` decoding is the stats site's, for its own
 *  type, not the game's). The ping is the client's own round trip to the
 *  server, which a browser cannot take; the column shows where the server
 *  is instead (`country`, `region`, the stats API's geo lookup). */
export function serverRow(s) {
  return {
    kind: 'server',
    name: String(s.name ?? ''),
    players: Number(s.numPlayers) || 0,
    max: Number(s.maxPlayers) || 0,
    reserved: Number(s.reservedSlots) || 0,
    ping: null,
    country: String(s.country || '').toUpperCase(),
    region: String(s.region || ''),
    gameType: asciiUpper(s.gameType),
    map: asciiUpper(s.mapName),
    address: s.ip ? `${s.ip}:${s.port}` : '',
    gameId: String(s.gameId || s.mapId || ''),
    password: !!s.password,
    dedicated: Number(s.dedicated) || 0,
    status: Number(s.status) || 0,
    pure: !!s.contentCheck,
    punkbuster: !!s.anticheat,
    joinLink: s.joinLink || (s.ip ? `bf1942://${s.ip}:${s.port}` : ''),
    playersList: Array.isArray(s.players) ? s.players : [],
    teams: Array.isArray(s.teams) ? s.teams : [],
    tickets1: typeof s.tickets1 === 'number' ? s.tickets1 : -1,
    tickets2: typeof s.tickets2 === 'number' ? s.tickets2 : -1,
    roundTimeRemain: typeof s.roundTimeRemain === 'number' ? s.roundTimeRemain : -1,
  };
}

/** The game uppercases a reply's `mapname` and `gametype` as it reads them
 *  (0x00401a80, with the C library's `toupper`, so ASCII letters only). */
export function asciiUpper(text) {
  return String(text ?? '').replace(/[a-z]/g, c => c.toUpperCase());
}

/**
 * @param {object} [options]
 * @param {number} [options.pollMs]
 * @param {string} [options.base]  the origin `/stats` is read from
 * @param {() => void} [options.onPolled]  after every read, answered or not
 */
export function createServerList({
  pollMs = POLL_MS,
  base = statsBase(),
  onPolled = () => {},
} = {}) {
  let servers = [];
  let lastError = null;
  let polled = false;
  let timer = null;

  async function poll() {
    try {
      const res = await fetch(`${base}/stats/liveservers/bf1942/servers`, {
        cache: 'no-cache',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(String(res.status));
      const body = await res.json();
      const list = Array.isArray(body) ? body : body?.servers;
      servers = Array.isArray(list) ? list.map(serverRow) : [];
      lastError = null;
    } catch (error) {
      // Said on the canvas, where the rows would be, as the screen says the
      // room server's being down.
      lastError = error;
      servers = [];
    }
    polled = true;
    onPolled();
  }

  function start() { if (timer === null) { poll(); timer = setInterval(poll, pollMs); } }
  function stop() {
    if (timer !== null) clearInterval(timer);
    timer = null;
  }

  return {
    poll,
    start,
    stop,
    get polled() { return polled; },
    get servers() { return servers; },
    get lastError() { return lastError; },
  };
}
