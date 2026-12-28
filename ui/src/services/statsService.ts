import { apiClient } from './apiClient';

interface Player {
  name: string;
  firstSeen: string;
  lastSeen: string;
  totalPlayTimeMinutes: number;
  aiBot: boolean;
  isOnline: boolean;
  lastSeenIso: string;
  currentServer: string;
  currentSessionScore?: number;
  currentSessionKills?: number;
  currentSessionDeaths?: number;
}

interface UserProfile {
  id: number;
  playerName: string;
  createdAt: string;
  player: Player;
}

interface FavoriteServer {
  id: number;
  serverGuid: string;
  serverName: string;
  createdAt: string;
}

interface Buddy {
  id: number;
  buddyPlayerName: string;
  createdAt: string;
  player: Player;
}

interface DashboardProfile {
  id: number;
  email: string;
  createdAt: string;
  lastLoggedIn: string;
  isActive: boolean;
  playerNames: UserProfile[];
  favoriteServers: FavoriteServer[];
  buddies: Buddy[];
}

export interface UserPlayerNameEntry {
  id: number;
  playerName: string;
  createdAt: string;
  player?: Player | null;
}

export interface BulkPlayerNameWarning {
  playerName: string;
  reason: string;
}

export interface BulkAddPlayerNamesResponse {
  added: UserPlayerNameEntry[];
  warnings: BulkPlayerNameWarning[];
}

/** Must match `DeleteAccountRequest.RequiredPhrase` on the API. */
export const DELETE_ACCOUNT_CONFIRM_PHRASE = 'DELETE';

export interface AccountDeletionSummary {
  aliasesRemoved: number;
  favouriteServersRemoved: number;
  buddiesRemoved: number;
  sessionsRevoked: number;
  commentsRemoved: number;
  teamRegistrationsUnlinked: number;
  tournamentsAnonymised: number;
  tournamentPostsAnonymised: number;
  recordingsRemoved?: number;
  gameProfilesRemoved?: number;
}

export interface AccountExport {
  exportedAtUtc: string;
  profile: {
    id: number;
    email: string;
    role: string | null;
    createdAt: string;
    lastLoggedIn: string;
    isActive: boolean;
  };
  linkedPlayerNames: { playerName: string; linkedAt: string }[];
  favouriteServers: { serverGuid: string; serverName: string | null; addedAt: string }[];
  buddies: { buddyPlayerName: string; addedAt: string }[];
  sessions: {
    createdAt: string;
    expiresAt: string;
    revokedAt: string | null;
    ipAddress: string | null;
    userAgent: string | null;
  }[];
  comments: {
    kind: string;
    subject: string;
    postedAsPlayerName: string;
    content: string;
    createdAtUtc: string;
    updatedAtUtc: string;
  }[];
  tournaments: { id: number; name: string; createdAtUtc: string }[];
  tournamentTeamMemberships: {
    playerName: string;
    teamName: string;
    isTeamLeader: boolean;
    joinedAtUtc: string;
  }[];
}

class StatsService {
  private baseUrl = '/stats';

  private async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const { authService } = await import('./authService');
    
    // Ensure we have a valid token
    const isValid = await authService.ensureValidToken();
    if (!isValid) {
      throw new Error('Authentication required but token is invalid');
    }
    
    const token = localStorage.getItem('authToken');
    
    const response = await fetch(`${this.baseUrl}${endpoint}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(token && { 'Authorization': `Bearer ${token}` }),
        ...options.headers,
      },
    });

    // Handle 401 errors by attempting token refresh
    if (response.status === 401) {
      console.log('Received 401 in statsService, attempting token refresh...');
      const refreshed = await authService.refreshToken();
      
      if (refreshed) {
        // Retry the request with new token
        const newToken = localStorage.getItem('authToken');
        const retryResponse = await fetch(`${this.baseUrl}${endpoint}`, {
          ...options,
          headers: {
            'Content-Type': 'application/json',
            ...(newToken && { 'Authorization': `Bearer ${newToken}` }),
            ...options.headers,
          },
        });
        
        if (!retryResponse.ok) {
          throw new Error(`HTTP error! status: ${retryResponse.status}`);
        }
        
        // Handle empty responses for retry
        const retryContentType = retryResponse.headers.get('content-type');
        const retryHasJsonContent = retryContentType && retryContentType.includes('application/json');
        
        if (!retryHasJsonContent || retryResponse.status === 204) {
          return {} as T;
        }
        
        return retryResponse.json();
      } else {
        // Refresh failed, logout user
        await authService.logout();
        throw new Error('Session expired. Please login again.');
      }
    }

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    // Handle empty responses (e.g., DELETE operations)
    const contentType = response.headers.get('content-type');
    const hasJsonContent = contentType && contentType.includes('application/json');
    
    if (!hasJsonContent || response.status === 204) {
      return {} as T;
    }

    return response.json();
  }

  async getUserProfile(): Promise<DashboardProfile> {
    return this.request<DashboardProfile>('/auth/profile');
  }

  async getPlayerNames(): Promise<UserPlayerNameEntry[]> {
    return this.request<UserPlayerNameEntry[]>('/auth/player-names');
  }

  async addPlayerName(playerName: string): Promise<void> {
    const response = await apiClient.post(`${this.baseUrl}/auth/player-names`, { playerName }, { requiresAuth: true });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(typeof data?.message === 'string' ? data.message : `HTTP error! status: ${response.status}`);
    }
  }

  async addPlayerNamesBulk(playerNames: string[], replaceExisting = false): Promise<BulkAddPlayerNamesResponse> {
    return this.request<BulkAddPlayerNamesResponse>('/auth/player-names/bulk', {
      method: 'POST',
      body: JSON.stringify({ playerNames, replaceExisting }),
    });
  }

  async removePlayerName(id: number): Promise<void> {
    await this.request(`/auth/player-names/${id}`, {
      method: 'DELETE',
    });
  }

  async removePlayerNamesBulk(ids: number[]): Promise<{ deletedCount: number }> {
    return this.request<{ deletedCount: number }>('/auth/player-names/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
  }

  async addFavoriteServer(serverGuid: string): Promise<void> {
    await this.request('/auth/favorite-servers', {
      method: 'POST',
      body: JSON.stringify({ serverGuid: serverGuid }),
    });
  }

  async removeFavoriteServer(id: number): Promise<void> {
    await this.request(`/auth/favorite-servers/${id}`, {
      method: 'DELETE',
    });
  }

  async addBuddy(buddyPlayerName: string): Promise<void> {
    await this.request('/auth/buddies', {
      method: 'POST',
      body: JSON.stringify({ buddyPlayerName: buddyPlayerName }),
    });
  }

  async removeBuddy(id: number): Promise<void> {
    await this.request(`/auth/buddies/${id}`, {
      method: 'DELETE',
    });
  }

  /**
   * Right of access / portability — everything the account holds, as JSON.
   * Public gameplay stats are not part of this: they're observed from public
   * game servers rather than supplied by the account holder.
   */
  async exportAccount(): Promise<AccountExport> {
    return this.request<AccountExport>('/auth/account/export');
  }

  /**
   * Irreversible. The backend requires the literal confirmation phrase so a
   * mis-wired client can't erase an account by accident.
   */
  async deleteAccount(): Promise<AccountDeletionSummary> {
    return this.request<AccountDeletionSummary>('/auth/account', {
      method: 'DELETE',
      body: JSON.stringify({ confirm: DELETE_ACCOUNT_CONFIRM_PHRASE }),
    });
  }
}

export const statsService = new StatsService();
