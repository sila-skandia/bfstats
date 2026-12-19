import { apiClient } from './apiClient'

export interface ApiKeyItem {
  id: string
  name: string
  prefix: string
  createdAt: string
  lastUsedAt?: string | null
  expiresAt?: string | null
  isExpired: boolean
}

export interface CreatedApiKey {
  id: string
  name: string
  prefix: string
  key: string
  createdAt: string
  expiresAt?: string | null
}

export interface CreateApiKeyRequest {
  name: string
  expiresInDays?: number | null
}

const BASE = '/stats/auth/api-keys'

export const apiKeysService = {
  async list(): Promise<ApiKeyItem[]> {
    const res = await apiClient.get(BASE, { requiresAuth: true })
    if (!res.ok) throw new Error('Failed to load API keys')
    return res.json()
  },

  async create(req: CreateApiKeyRequest): Promise<CreatedApiKey> {
    const res = await apiClient.post(BASE, req, { requiresAuth: true })
    if (!res.ok) throw new Error('Failed to create API key')
    return res.json()
  },

  async revoke(id: string): Promise<void> {
    const res = await apiClient.delete(`${BASE}/${encodeURIComponent(id)}`, { requiresAuth: true })
    if (!res.ok && res.status !== 204) throw new Error('Failed to revoke API key')
  },
}
