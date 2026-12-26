import { apiClient } from './apiClient'

// "Sign in with bfstats.io" from BF1942 Remastered (features/game-sign-in): the site's
// half of the device-code flow, signed in with the site's own Bearer token.

export interface GameLinkInfo {
  userCode: string
  device: string
  /** UTC, ISO-8601 with a Z. */
  expiresAt: string
}

export interface ConnectedGame {
  id: string
  device: string
  scope: string
  createdAt: string
  lastUsedAt: string
}

const BASE = '/stats/game'

export class GameLinkError extends Error {
  constructor(public status: number, public code: string | null, message: string) {
    super(message)
  }
}

async function check(response: Response): Promise<Response> {
  if (response.ok) return response
  let message = response.status === 429 ? 'Too many attempts. Wait a few minutes and try again.' : `Request failed (${response.status})`
  let code: string | null = null
  try {
    const body = await response.json()
    if (body?.message) message = body.message
    if (body?.error) code = body.error
  } catch { /* no JSON body: keep the status */ }
  throw new GameLinkError(response.status, code, message)
}

export const gameLinkService = {
  async info(userCode: string): Promise<GameLinkInfo> {
    const response = await check(await apiClient.get(`${BASE}/link/${encodeURIComponent(userCode)}`, { requiresAuth: true }))
    return response.json()
  },

  async approve(userCode: string): Promise<GameLinkInfo> {
    const response = await check(await apiClient.post(`${BASE}/link/approve`, { userCode, consentVersion: 1 }, { requiresAuth: true }))
    return response.json()
  },

  async deny(userCode: string): Promise<void> {
    await check(await apiClient.post(`${BASE}/link/deny`, { userCode }, { requiresAuth: true }))
  },

  async connections(): Promise<ConnectedGame[]> {
    const response = await check(await apiClient.get(`${BASE}/connections`, { requiresAuth: true }))
    return response.json()
  },

  async disconnect(id: string): Promise<void> {
    await check(await apiClient.delete(`${BASE}/connections/${encodeURIComponent(id)}`, { requiresAuth: true }))
  },
}
