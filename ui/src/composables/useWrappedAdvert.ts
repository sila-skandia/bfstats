import { ref } from 'vue'

/**
 * The Wrapped advert's season (features/wrapped-advert). The banners run from the start of
 * December until mid January, then stop on their own: nobody has to remember to take them down.
 */
export const WRAPPED_ADVERT_YEAR = 2026
const SEASON_FROM = Date.UTC(WRAPPED_ADVERT_YEAR, 11, 1)
const SEASON_UNTIL = Date.UTC(WRAPPED_ADVERT_YEAR + 1, 0, 16)

export const isWrappedSeason = (now = Date.now()) => now >= SEASON_FROM && now < SEASON_UNTIL

export interface WrappedServer {
  serverGuid: string
  serverName: string
  /** On the configured allowlist: the few a page advertises by name. */
  featured: boolean
}

// One request per page load, shared by every banner on it.
let serversRequest: Promise<WrappedServer[]> | null = null

export function fetchWrappedServers(): Promise<WrappedServer[]> {
  serversRequest ??= fetch('/stats/wrapped/servers')
    .then(r => (r.ok ? r.json() : []))
    .then((rows: unknown) => (Array.isArray(rows) ? (rows as WrappedServer[]) : []))
    .catch(() => {
      serversRequest = null
      return []
    })
  return serversRequest
}

const DISMISS_KEY = `bfstats.wrappedAdvert.${WRAPPED_ADVERT_YEAR}.dismissed`

const readDismissed = () => {
  try {
    return localStorage.getItem(DISMISS_KEY) === '1'
  } catch {
    return false
  }
}

// Module scope, so dismissing on one page hides it on the next without a reload.
const dismissed = ref(readDismissed())

export function useWrappedAdvertDismissal() {
  const dismiss = () => {
    dismissed.value = true
    try {
      localStorage.setItem(DISMISS_KEY, '1')
    } catch {
      // Private mode: it stays dismissed for this page load only.
    }
  }
  return { dismissed, dismiss }
}
