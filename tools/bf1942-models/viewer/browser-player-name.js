const NAME_KEY = 'bf42-mesh-player-name';
const MAX_LENGTH = 24;  // server/room-rules.mjs

function roomName(value) {
  const name = value?.trim();
  if (!name || /[\x00-\x1f\x7f]/.test(name)) return null;
  return name.slice(0, MAX_LENGTH).replace(/[\ud800-\udbff]$/u, '').trimEnd() || null;
}

/** The name for browser rooms and solo play. Retail relays use profile identity. */
export function createBrowserPlayerName(params, profileSync, { rememberQuery = false } = {}) {
  let override = null;
  try { override = roomName(localStorage.getItem(NAME_KEY)); } catch { /* storage unavailable */ }

  function storeOverride(value) {
    override = roomName(value);
    try {
      if (override) localStorage.setItem(NAME_KEY, override);
      else localStorage.removeItem(NAME_KEY);
    } catch { /* keep the edit in memory */ }
  }

  const asked = roomName(params.get('name'));
  if (asked) {
    if (rememberQuery) storeOverride(asked);
    else override = asked;
  }

  return {
    set(value) {
      storeOverride(value);
      if (params.has('name')) {
        params.delete('name');
        const url = new URL(location.href);
        url.searchParams.delete('name');
        history.replaceState(history.state, '', url);
      }
    },
    current({ forRoom = false, waitForProfile = false } = {}) {
      // Leave the name out of room links while the account may still replace the cache.
      return override ?? (waitForProfile && profileSync.state === 'loading'
        ? null : roomName(profileSync.currentIdentity({ includeJoinName: forRoom })));
    },
    async resolve({ forRoom = false } = {}) {
      if (override) return override;
      const identity = await profileSync.identity({ includeJoinName: forRoom });
      return override ?? roomName(identity);
    },
  };
}
