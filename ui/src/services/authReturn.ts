/**
 * Return destinations for bfstats sign-in, including app consent and the
 * play.bfstats.io replay feed. The Discord round trip keeps its destination
 * in this tab's session storage.
 */

export const RETURN_URL_KEY = 'discord_auth_return_url'
export const RETURN_PATH_KEY = 'discord_auth_return_path'

/** A return address is honoured this long after the sign-in began: one left
 *  behind by an abandoned sign-in must not hijack a later one. */
const RETURN_URL_MAX_AGE_MS = 15 * 60 * 1000

const BFSTATS_HOST = /^(?:[a-z0-9-]+\.)*bfstats\.io$/i
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i

/**
 * `value` as a URL this site may send a visitor back to, or null: this origin,
 * any https bfstats.io host, or (from a local development server) another
 * local port.
 */
export function safeReturnUrl(
  value: string | null | undefined,
  here: { origin: string; hostname: string } = window.location,
): string | null {
  if (!value) return null
  let url: URL
  try {
    url = new URL(value, here.origin)
  } catch {
    return null
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null
  if (url.origin === here.origin) return url.href
  if (url.protocol === 'https:' && BFSTATS_HOST.test(url.hostname)) return url.href
  if (url.protocol === 'http:' && LOCAL_HOST.test(url.hostname) && LOCAL_HOST.test(here.hostname)) return url.href
  return null
}

export function rememberReturnUrl(url: string | null): void {
  try {
    const destination = safeReturnUrl(url)
    if (destination) sessionStorage.setItem(RETURN_URL_KEY, JSON.stringify({ url: destination, at: Date.now() }))
    else sessionStorage.removeItem(RETURN_URL_KEY)
  } catch {
    // Private mode: the visitor lands on the dashboard instead.
  }
}

/** The address a sign-in in progress will go back to, without using it up. */
export function peekReturnUrl(): string | null {
  try {
    const kept = JSON.parse(sessionStorage.getItem(RETURN_URL_KEY) ?? 'null') as { url?: string; at?: number } | null
    if (!kept?.url || !kept.at || Date.now() - kept.at > RETURN_URL_MAX_AGE_MS) return null
    return safeReturnUrl(kept.url)
  } catch {
    return null
  }
}

/**
 * The site a sign-up on its way to `returnUrl` came from (features/bfv-through-bfstats):
 * `bfv` when it is bfv.bfstats.io's Allow page (`/auth/app?client=bfv-site`), else none,
 * which the API records as bfstats.io. A note on the new account, never a permission.
 */
export function signUpViaFor(returnUrl: string | null | undefined): 'bfv' | undefined {
  if (!returnUrl) return undefined
  try {
    const url = new URL(returnUrl, window.location.origin)
    return url.pathname === '/auth/app' && url.searchParams.get('client') === 'bfv-site' ? 'bfv' : undefined
  } catch {
    return undefined
  }
}

/** The address a sign-in that just finished goes back to, once. */
export function takeReturnUrl(): string | null {
  const destination = peekReturnUrl()
  try {
    sessionStorage.removeItem(RETURN_URL_KEY)
  } catch {
    return null
  }
  return destination
}
