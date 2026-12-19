<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { BfGameLoader } from '@/components/common'
import { useRoute, useRouter } from 'vue-router'
import { useAuth } from '@/composables/useAuth'
import { fetchDashboardData, type DashboardResponse, type OnlineBuddy, type FavoriteServer } from '@/services/dashboardService'
import { statsService, DELETE_ACCOUNT_CONFIRM_PHRASE, type UserPlayerNameEntry } from '@/services/statsService'
import { adminTournamentService, type TournamentListItem, type CopyTournamentRequest } from '@/services/adminTournamentService'
import { kdClass, loadClass } from './mmTokens'
import { decodePlayerName } from '@/utils/playerName'
import { parseUtc, formatLocalTooltip } from '@/utils/timeUtils'
import MmAddBuddyModal from '@/components/v4/MmAddBuddyModal.vue'
import MmAddServerModal from '@/components/v4/MmAddServerModal.vue'
import MmAddAliasModal from '@/components/v4/MmAddAliasModal.vue'
import MmBaseModal from '@/components/v4/MmBaseModal.vue'
import MmGameProfilesPanel from '@/components/v4/MmGameProfilesPanel.vue'
import MmSignedInAppsPanel from '@/components/v4/MmSignedInAppsPanel.vue'
import MmConnectedGamesPanel from '@/components/v4/MmConnectedGamesPanel.vue'
import MmApiKeysPanel from '@/components/v4/MmApiKeysPanel.vue'

const router = useRouter()
const route = useRoute()
const { user, isAuthenticated, logout } = useAuth()

type Tab = 'squad' | 'aliases' | 'servers' | 'profiles' | 'apps' | 'keys' | 'tournaments'
const tabs: { id: Tab; label: string }[] = [
  { id: 'squad', label: 'Squad' },
  { id: 'aliases', label: 'Aliases' },
  { id: 'servers', label: 'Servers' },
  { id: 'profiles', label: 'Game profiles' },
  { id: 'apps', label: 'Signed-in apps' },
  { id: 'keys', label: 'API keys' },
  { id: 'tournaments', label: 'Tournaments' },
]
// `?tab=profiles` opens a tab directly (the viewer links to the game profiles).
const activeTab = ref<Tab>(tabs.find(t => t.id === route.query.tab)?.id ?? 'squad')
/** Known once the profiles tab has loaded its list. */
const gameProfileCount = ref<number | null>(null)
/** Known once the signed-in apps tab has loaded its list. */
const signedInAppCount = ref<number | null>(null)
/** Known once the api keys tab has loaded its list. */
const apiKeyCount = ref<number | null>(null)

const data = ref<DashboardResponse | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)
const showAddBuddy = ref(false)
const showAddServer = ref(false)
const showAddAlias = ref(false)

const aliases = ref<UserPlayerNameEntry[]>([])
const aliasesLoading = ref(false)
const selectedAliasIds = ref<Set<number>>(new Set())
const deletingAliases = ref(false)

const load = async () => {
  if (!isAuthenticated.value) return
  loading.value = true
  error.value = null
  try {
    data.value = await fetchDashboardData()
  } catch (e) {
    error.value = 'Dashboard feed unavailable.'
  } finally {
    loading.value = false
  }
}

const loadAliases = async () => {
  if (!isAuthenticated.value) return
  aliasesLoading.value = true
  try {
    aliases.value = await statsService.getPlayerNames()
  } catch (e) {
    console.error('Failed to load aliases', e)
  } finally {
    aliasesLoading.value = false
  }
}

const userTournaments = ref<TournamentListItem[]>([])
const tournamentsLoading = ref(false)

const loadTournaments = async () => {
  if (!isAuthenticated.value) return
  tournamentsLoading.value = true
  try {
    userTournaments.value = await adminTournamentService.getAllTournaments()
  } catch (e) {
    console.error('Failed to load tournaments', e)
  } finally {
    tournamentsLoading.value = false
  }
}

const gameLabel = (game: TournamentListItem['game']) => {
  switch (game) {
    case 'bf1942': return 'BF1942'
    default: return game
  }
}

// Copy tournament (the copy endpoint authorizes the tournament's own creator)
const showCopyModal = ref(false)
const copySourceTournament = ref<TournamentListItem | null>(null)
const submittingCopy = ref(false)
const copyError = ref<string | null>(null)
const copyForm = ref<{ name: string; copyTeams: boolean; copyWeeks: boolean; copyMatches: boolean }>({
  name: '',
  copyTeams: false,
  copyWeeks: false,
  copyMatches: false
})

const promptCopy = (t: TournamentListItem) => {
  copySourceTournament.value = t
  copyForm.value = { name: `${t.name} (Copy)`, copyTeams: false, copyWeeks: false, copyMatches: false }
  copyError.value = null
  showCopyModal.value = true
}

// Matches depend on teams; keep the two checkboxes consistent
const onCopyMatchesChange = () => {
  if (copyForm.value.copyMatches) copyForm.value.copyTeams = true
}
const onCopyTeamsChange = () => {
  if (!copyForm.value.copyTeams) copyForm.value.copyMatches = false
}

const handleCopySubmit = async () => {
  if (!copySourceTournament.value) return
  if (!copyForm.value.name.trim()) {
    copyError.value = 'Tournament name is required.'
    return
  }

  submittingCopy.value = true
  copyError.value = null
  try {
    const requestData: CopyTournamentRequest = {
      name: copyForm.value.name.trim(),
      copyTeams: copyForm.value.copyTeams,
      copyWeeks: copyForm.value.copyWeeks,
      copyMatches: copyForm.value.copyMatches
    }
    const newTournament = await adminTournamentService.copyTournament(copySourceTournament.value.id, requestData)
    showCopyModal.value = false
    await loadTournaments()
    void router.push(`/v4/manage/tournaments/${newTournament.id}/settings`)
  } catch (err) {
    console.error('Error copying tournament:', err)
    copyError.value = err instanceof Error ? err.message : 'Failed to copy tournament.'
  } finally {
    submittingCopy.value = false
  }
}

onMounted(() => {
  void load()
  void loadAliases()
  void loadTournaments()
})

const onlineBuddies = computed<OnlineBuddy[]>(() => data.value?.onlineBuddies ?? [])
const favouriteServers = computed<FavoriteServer[]>(() => data.value?.favoriteServers ?? [])
const offlineBuddies = computed(() => data.value?.offlineBuddies ?? [])
const totalSquad = computed(() => onlineBuddies.value.length + offlineBuddies.value.length)

const displayName = computed(() => user.value?.name ? decodePlayerName(user.value.name) : 'recruit')

const kdValue = (b: OnlineBuddy): number => {
  if (b.currentDeaths === 0) return b.currentKills
  return b.currentKills / b.currentDeaths
}

const monogram = (name: string): string => {
  const decoded = decodePlayerName(name)
  return decoded.charAt(0).toUpperCase() || '?'
}

const formatHours = (mins: number): string => {
  if (!mins) return '0h'
  const h = mins / 60
  if (h < 24) return `${Math.round(h)}h`
  const d = Math.floor(h / 24)
  return `${d}d ${Math.round(h % 24)}h`
}

const formatRelative = (iso: string): string => {
  const d = parseUtc(iso)
  if (isNaN(d.getTime())) return '—'
  const ms = Date.now() - d.getTime()
  if (ms < 60_000) return 'just now'
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`
  if (ms < 30 * 86_400_000) return `${Math.round(ms / 86_400_000)}d ago`
  return `${Math.round(ms / (30 * 86_400_000))}mo ago`
}

const goPlayer = (name: string) => router.push(`/v4/players/${encodeURIComponent(name)}`)
const goServer = (name: string) => router.push(`/v4/servers/detail/${encodeURIComponent(name)}`)

const joinServer = (joinLink: string) => {
  if (!joinLink) return
  // Battlefield join URLs are bf2:// or similar — let the OS handle the protocol.
  window.location.href = joinLink
}

const removeFavourite = async (id: number) => {
  try {
    await statsService.removeFavoriteServer(id)
    await load()
  } catch (e) {
    console.error('Failed to remove favourite server', e)
  }
}

const onBuddyAdded = async () => {
  showAddBuddy.value = false
  await load()
}
const onServerAdded = async () => {
  showAddServer.value = false
  await load()
}
const onAliasAdded = async () => {
  await loadAliases()
}
const removeAlias = async (id: number) => {
  try {
    await statsService.removePlayerName(id)
    await loadAliases()
  } catch (e) {
    console.error('Failed to remove alias', e)
  }
}

const invalidAliases = computed(() => aliases.value.filter(a => !a.player))

const toggleAliasSelect = (id: number) => {
  const next = new Set(selectedAliasIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selectedAliasIds.value = next
}

const clearAliasSelection = () => {
  selectedAliasIds.value = new Set()
}

const deleteAliasIds = async (ids: number[]) => {
  if (ids.length === 0) return
  deletingAliases.value = true
  try {
    await statsService.removePlayerNamesBulk(ids)
    clearAliasSelection()
    await loadAliases()
  } catch (e) {
    console.error('Failed to bulk remove aliases', e)
  } finally {
    deletingAliases.value = false
  }
}

const deleteSelectedAliases = async () => {
  const ids = [...selectedAliasIds.value]
  if (ids.length === 0) return
  if (!window.confirm(`Remove ${ids.length} selected alias${ids.length === 1 ? '' : 'es'}?`)) return
  await deleteAliasIds(ids)
}

const deleteInvalidAliases = async () => {
  const ids = invalidAliases.value.map(a => a.id)
  if (ids.length === 0) return
  if (!window.confirm(`Remove ${ids.length} alias${ids.length === 1 ? '' : 'es'} with no matching player?`)) return
  await deleteAliasIds(ids)
}

const handleSignOut = () => {
  logout()
  router.push('/v4/servers/bf1942')
}

// ---- Account data: export + erasure -------------------------------------
// Both are self-service by design: the Privacy Policy promises you don't have
// to ask a human to get your data out or to delete it.

const exporting = ref(false)
const exportError = ref<string | null>(null)

const handleExportData = async () => {
  exporting.value = true
  exportError.value = null
  try {
    const payload = await statsService.exportAccount()
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `bfstats-account-export-${new Date().toISOString().slice(0, 10)}.json`
    document.body.appendChild(anchor)
    anchor.click()
    document.body.removeChild(anchor)
    URL.revokeObjectURL(url)
  } catch {
    exportError.value = 'Could not export your data. Try again, or ask in Discord.'
  } finally {
    exporting.value = false
  }
}

const showDeleteAccount = ref(false)
const deleteConfirmText = ref('')
const deleting = ref(false)
const deleteError = ref<string | null>(null)

const canConfirmDelete = computed(() => deleteConfirmText.value.trim() === DELETE_ACCOUNT_CONFIRM_PHRASE)

const openDeleteAccount = () => {
  deleteConfirmText.value = ''
  deleteError.value = null
  showDeleteAccount.value = true
}

const handleDeleteAccount = async () => {
  if (!canConfirmDelete.value || deleting.value) return
  deleting.value = true
  deleteError.value = null
  try {
    await statsService.deleteAccount()
    // The API has already dropped every refresh token and cleared the cookie;
    // this clears the client-side copy and sends them somewhere that doesn't
    // require an account.
    showDeleteAccount.value = false
    logout()
    router.push('/v4/servers/bf1942')
  } catch {
    deleteError.value = 'Could not delete your account. Try again, or ask in Discord.'
    deleting.value = false
  }
}
</script>

<template>
  <div class="mm-container mm-section">
    <!-- Welcome -->
    <div class="mm-eyebrow mm-eyebrow--strong" style="margin-bottom: 8px">Welcome back</div>
    <h1 class="mm-display">
      Hello, <span class="mm-dash__name">{{ displayName }}</span>
    </h1>
    <p class="mm-display" style="font-size: clamp(14px, 1.4vw, 18px); margin-top: 6px; color: var(--mm-ink-soft)">
      <template v-if="onlineBuddies.length > 0">
        {{ onlineBuddies.length }} of your squad {{ onlineBuddies.length === 1 ? 'is' : 'are' }} deployed right now.
      </template>
      <template v-else-if="totalSquad > 0">
        No squad members in combat right now.
      </template>
      <template v-else>
        Add buddies to track when they go online.
      </template>
    </p>

    <hr class="mm-rule" style="margin-top: 24px" />

    <!-- Loading / error -->
    <div v-if="loading" style="padding: 24px 0">
      <BfGameLoader status-text="Loading your dashboard" />
    </div>
    <div v-else-if="error" class="mm-empty">{{ error }}</div>

    <template v-else>
      <!-- Tabs: squad (default) / servers — same pattern as the
           server-detail and player-detail tab rails. -->
      <div class="mm-tabs" style="margin-top: 24px">
        <button
          v-for="t in tabs"
          :key="t.id"
          type="button"
          class="mm-tab"
          :class="{ 'mm-tab--active': activeTab === t.id }"
          @click="activeTab = t.id"
        >
          {{ t.label }}
          <span v-if="t.id === 'squad'" class="mm-tab__badge">{{ onlineBuddies.length }}</span>
          <span v-else-if="t.id === 'aliases'" class="mm-tab__badge">{{ aliases.length }}</span>
          <span v-else-if="t.id === 'servers'" class="mm-tab__badge">{{ favouriteServers.length }}</span>
          <span v-else-if="t.id === 'profiles' && gameProfileCount !== null" class="mm-tab__badge">{{ gameProfileCount }}</span>
          <span v-else-if="t.id === 'apps' && signedInAppCount !== null" class="mm-tab__badge">{{ signedInAppCount }}</span>
        </button>
      </div>

      <!-- Squad tab -->
      <section v-if="activeTab === 'squad'" style="margin-top: 24px">
        <header class="mm-dash__section-head">
          <div class="mm-eyebrow mm-eyebrow--strong">Squad · in combat</div>
          <div class="mm-dash__section-meta">
            <span><span class="mm-meta-row__strong">{{ onlineBuddies.length }}</span> online · {{ totalSquad }} total</span>
            <button type="button" class="mm-btn mm-btn--inline" @click="showAddBuddy = true">+ Add</button>
          </div>
        </header>

        <ol v-if="onlineBuddies.length > 0" class="mm-dash__squad">
          <li
            v-for="buddy in onlineBuddies"
            :key="`${buddy.playerName}-${buddy.serverGuid}`"
            class="mm-dash__squad-row"
          >
            <span class="mm-dash__monogram">{{ monogram(buddy.playerName) }}</span>
            <div class="mm-dash__squad-body">
              <button
                type="button"
                class="mm-dash__squad-name"
                @click="goPlayer(buddy.playerName)"
              >{{ $pn(buddy.playerName) }}</button>
              <div class="mm-dash__squad-sub">
                <button
                  type="button"
                  class="mm-dash__squad-server"
                  @click="goServer(buddy.serverName)"
                >{{ $pn(buddy.serverName) }}</button>
                <span class="mm-meta-row__sep">·</span>
                <span>{{ buddy.currentMap || '—' }}</span>
              </div>
              <div class="mm-dash__squad-stats">
                <span>K <span class="mm-num--kill">{{ buddy.currentKills }}</span></span>
                <span class="mm-meta-row__sep">·</span>
                <span>D <span class="mm-num--death">{{ buddy.currentDeaths }}</span></span>
                <span class="mm-meta-row__sep">·</span>
                <span :class="kdClass(kdValue(buddy))">{{ kdValue(buddy).toFixed(2) }} K/D</span>
              </div>
            </div>
            <button
              v-if="buddy.joinLink"
              type="button"
              class="mm-btn mm-btn--inline mm-dash__join"
              @click="joinServer(buddy.joinLink)"
            >Join</button>
          </li>
        </ol>

        <div v-else-if="totalSquad === 0" class="mm-empty" style="padding: 28px">
          No squad yet — add some buddies to see when they're playing.
        </div>

        <!-- Offline buddies — always shown so the user sees their full
             squad, not just whoever happens to be online right now. -->
        <div v-if="offlineBuddies.length > 0" class="mm-dash__offline">
          <div class="mm-eyebrow" style="margin-bottom: 10px">
            Offline · {{ offlineBuddies.length }}
          </div>
          <ol class="mm-dash__offline-list">
            <li
              v-for="b in offlineBuddies"
              :key="b.playerName"
              class="mm-dash__offline-row"
              @click="goPlayer(b.playerName)"
            >
              <span class="mm-dash__monogram mm-dash__monogram--muted">{{ monogram(b.playerName) }}</span>
              <div class="mm-dash__offline-body">
                <span class="mm-dash__offline-name">{{ $pn(b.playerName) }}</span>
                <span class="mm-dash__offline-sub">
                  Last seen <span :title="formatLocalTooltip(b.lastSeen)">{{ formatRelative(b.lastSeen) }}</span> ·
                  {{ formatHours(b.totalPlayTimeMinutes) }} total
                </span>
              </div>
            </li>
          </ol>
        </div>
      </section>

      <!-- Aliases tab -->
      <section v-if="activeTab === 'aliases'" style="margin-top: 24px">
        <header class="mm-dash__section-head">
          <div class="mm-eyebrow mm-eyebrow--strong">Aliases · your accounts</div>
          <div class="mm-dash__section-meta">
            <template v-if="selectedAliasIds.size > 0">
              <span><span class="mm-meta-row__strong">{{ selectedAliasIds.size }}</span> selected</span>
              <button type="button" class="mm-btn mm-btn--inline" @click="clearAliasSelection">Cancel</button>
              <button
                type="button"
                class="mm-btn mm-btn--inline mm-dash__delete-selected"
                :disabled="deletingAliases"
                @click="deleteSelectedAliases"
              >Delete selected</button>
            </template>
            <template v-else>
              <span><span class="mm-meta-row__strong">{{ aliases.length }}</span> linked</span>
              <button
                v-if="invalidAliases.length > 0"
                type="button"
                class="mm-dash__quick-delete"
                :disabled="deletingAliases"
                @click="deleteInvalidAliases"
              >Remove {{ invalidAliases.length }} not found</button>
              <button type="button" class="mm-btn mm-btn--inline" @click="showAddAlias = true">+ Add</button>
            </template>
          </div>
        </header>

        <div v-if="aliasesLoading" style="padding: 12px 0">
          <div v-for="i in 3" :key="i" class="mm-skeleton mm-skeleton--lg" style="margin-bottom: 10px" />
        </div>

        <ol v-else-if="aliases.length > 0" class="mm-dash__alias-list">
          <li
            v-for="alias in aliases"
            :key="alias.id"
            class="mm-dash__alias-row"
            :class="{ 'mm-dash__alias-row--selected': selectedAliasIds.has(alias.id) }"
          >
            <button
              type="button"
              class="mm-dash__monogram mm-dash__monogram--check"
              :class="{ 'mm-dash__monogram--selected': selectedAliasIds.has(alias.id) }"
              :aria-pressed="selectedAliasIds.has(alias.id)"
              :title="selectedAliasIds.has(alias.id) ? 'Deselect alias' : 'Select alias'"
              @click="toggleAliasSelect(alias.id)"
            >
              <span v-if="selectedAliasIds.has(alias.id)" class="mm-dash__monogram-tick">✓</span>
              <span v-else>{{ monogram(alias.playerName) }}</span>
            </button>
            <div class="mm-dash__alias-body">
              <button
                type="button"
                class="mm-dash__squad-name"
                @click="goPlayer(alias.playerName)"
              >{{ $pn(alias.playerName) }}</button>
              <span class="mm-dash__offline-sub">
                <template v-if="!alias.player">Not found · </template>Linked <span :title="formatLocalTooltip(alias.createdAt)">{{ formatRelative(alias.createdAt) }}</span>
              </span>
            </div>
            <button
              type="button"
              class="mm-btn mm-btn--inline mm-dash__remove"
              @click="removeAlias(alias.id)"
              title="Remove alias"
            >×</button>
          </li>
        </ol>

        <div v-else class="mm-empty" style="padding: 28px">
          No aliases linked yet — add your in-game names so we know it's you.
        </div>
      </section>

      <!-- Servers tab -->
      <section v-if="activeTab === 'servers'" style="margin-top: 24px">
        <header class="mm-dash__section-head">
          <div class="mm-eyebrow mm-eyebrow--strong">Favourite servers</div>
          <div class="mm-dash__section-meta">
            <span><span class="mm-meta-row__strong">{{ favouriteServers.filter(s => s.currentPlayers > 0).length }}</span> active</span>
            <button type="button" class="mm-btn mm-btn--inline" @click="showAddServer = true">+ Add</button>
          </div>
        </header>

        <div v-if="favouriteServers.length > 0" class="mm-dash__servers">
          <article
            v-for="srv in favouriteServers"
            :key="srv.id"
            class="mm-dash__server"
            @click="goServer(srv.serverName)"
          >
            <header class="mm-dash__server-head">
              <span class="mm-dash__server-name">{{ $pn(srv.serverName) }}</span>
              <span class="mm-chip" :class="{ 'mm-chip--off': srv.currentPlayers === 0 }">
                <span class="mm-chip__dot" />
                {{ srv.currentPlayers > 0 ? 'Online' : 'Quiet' }}
              </span>
            </header>
            <div class="mm-dash__server-map">{{ srv.currentMap || '—' }}</div>
            <div class="mm-dash__server-load">
              <span>
                <span :class="loadClass(srv.maxPlayers ? srv.currentPlayers / srv.maxPlayers : 0)">{{ srv.currentPlayers }}</span>
                <span style="color: var(--mm-ink-faint)"> / {{ srv.maxPlayers }}</span>
              </span>
              <div class="mm-list__bar" style="flex: 1; margin: 0 0 0 12px">
                <div
                  class="mm-list__bar-fill"
                  :class="{ 'mm-list__bar-fill--accent': srv.maxPlayers && srv.currentPlayers / srv.maxPlayers >= 0.66 }"
                  :style="{ width: (srv.maxPlayers ? Math.min(100, (srv.currentPlayers / srv.maxPlayers) * 100) : 0) + '%' }"
                />
              </div>
            </div>
            <div class="mm-dash__server-actions">
              <button
                v-if="srv.joinLink"
                type="button"
                class="mm-btn mm-btn--inline"
                @click.stop="joinServer(srv.joinLink)"
              >Join</button>
              <button
                type="button"
                class="mm-btn mm-btn--inline mm-dash__remove"
                @click.stop="removeFavourite(srv.id)"
                title="Remove from favourites"
              >×</button>
            </div>
          </article>
        </div>
        <div v-else class="mm-empty" style="padding: 28px">
          No favourite servers yet — pin servers to keep an eye on their status.
        </div>
      </section>

      <!-- Game profiles tab (features/game-profiles) -->
      <MmGameProfilesPanel
        v-if="activeTab === 'profiles'"
        style="margin-top: 24px"
        @count="gameProfileCount = $event"
      />

      <!-- Signed-in apps tab (features/app-sign-in) -->
      <MmSignedInAppsPanel
        v-if="activeTab === 'apps'"
        style="margin-top: 24px"
        @count="signedInAppCount = $event"
      />
      <!-- Connected games: BF1942 Remastered signed in with a code (features/game-sign-in) -->
      <MmConnectedGamesPanel v-if="activeTab === 'apps'" style="margin-top: 32px" />

      <!-- API Keys tab (features/user-api-keys) -->
      <MmApiKeysPanel
        v-if="activeTab === 'keys'"
        style="margin-top: 24px"
        @count="apiKeyCount = $event"
      />

      <!-- Tournaments tab -->
      <section v-if="activeTab === 'tournaments'" style="margin-top: 24px">
        <header class="mm-dash__section-head">
          <div>
            <div class="mm-eyebrow mm-eyebrow--strong">Tournaments</div>
            <p class="mm-card__hint" style="margin-top: 4px; max-width: 540px">
              Manage competitive brackets, match schedules, and team rosters.
            </p>
          </div>
          <router-link to="/v4/manage/tournaments" class="mm-btn mm-btn--accent">Manage all tournaments →</router-link>
        </header>

        <div v-if="tournamentsLoading" class="mm-empty" style="padding: 28px">
          Loading tournaments...
        </div>

        <div v-else-if="userTournaments.length > 0" class="mm-dash__servers mm-dash__tournaments">
          <article v-for="t in userTournaments" :key="t.id" class="mm-dash__server mm-dash__server--static">
            <header class="mm-dash__server-head">
              <span class="mm-chip">{{ gameLabel(t.game) }}</span>
              <span class="mm-dash__tournament-counts">
                {{ t.matchCount }} {{ t.matchCount === 1 ? 'match' : 'matches' }} · {{ t.teamCount }} {{ t.teamCount === 1 ? 'team' : 'teams' }}
              </span>
            </header>
            <div class="mm-dash__server-name" :title="t.name">{{ t.name }}</div>
            <div class="mm-dash__server-map">By {{ t.organizer }}</div>
            <div class="mm-dash__server-actions mm-dash__server-actions--footer">
              <router-link :to="`/v4/manage/tournaments/${t.id}/matches`" class="mm-btn mm-btn--inline mm-btn--accent">Manage</router-link>
              <button type="button" class="mm-btn mm-btn--inline" @click="promptCopy(t)">Copy</button>
              <router-link :to="`/t/${t.slug || t.id}`" class="mm-btn mm-btn--inline">View Public ↗</router-link>
            </div>
          </article>
        </div>

        <div v-else class="mm-empty" style="padding: 28px; margin-top: 16px">
          <p>No tournaments created yet.</p>
          <router-link to="/v4/manage/tournaments" class="mm-btn mm-btn--accent" style="margin-top: 12px; display: inline-block">
            + Create your first tournament
          </router-link>
        </div>
      </section>

      <!-- Account footer (sign out, data export, erasure) -->
      <section class="mm-dash__account">
        <div class="mm-eyebrow mm-eyebrow--strong" style="margin-bottom: 10px">Account</div>
        <div class="mm-dash__account-row">
          <div class="mm-dash__account-info">
            <div class="mm-dash__account-name">{{ user?.name ?? '—' }}</div>
            <div class="mm-dash__account-email">{{ user?.email ?? '' }}</div>
          </div>
          <button type="button" class="mm-btn" @click="handleSignOut">Sign out →</button>
        </div>

        <div class="mm-dash__data-rights">
          <div class="mm-dash__data-rights-row">
            <div class="mm-dash__data-rights-copy">
              <div class="mm-dash__data-rights-title">Download your data</div>
              <p>
                Everything this account holds, as a JSON file. Public gameplay
                statistics aren't included — they're collected from public game
                servers, not from your account.
              </p>
            </div>
            <button
              type="button"
              class="mm-btn"
              :disabled="exporting"
              @click="handleExportData"
            >{{ exporting ? 'Preparing…' : 'Export' }}</button>
          </div>
          <div v-if="exportError" class="mm-dash__data-rights-error">{{ exportError }}</div>

          <div class="mm-dash__data-rights-row">
            <div class="mm-dash__data-rights-copy">
              <div class="mm-dash__data-rights-title">Delete your account</div>
              <p>
                Permanently erases your email address, linked aliases, buddies,
                favourite servers, game profiles, sessions and comments. This can't be undone.
                <router-link to="/privacy#deleting">What deletion removes</router-link>
              </p>
            </div>
            <button
              type="button"
              class="mm-btn mm-dash__danger-btn"
              @click="openDeleteAccount"
            >Delete account</button>
          </div>
        </div>
      </section>
    </template>

    <!-- Erasure confirmation. Typing the phrase is deliberate friction: this is
         the one control on the site with no undo. -->
    <MmBaseModal
      v-model="showDeleteAccount"
      title="Delete your account"
      subtitle="This cannot be undone"
      size="md"
      @close="showDeleteAccount = false"
    >
      <div class="mm-dash__delete-body">
        <div v-if="deleteError" class="mm-dash__delete-error">{{ deleteError }}</div>

        <p class="mm-dash__delete-lead">Deleting <strong>{{ user?.email ?? 'this account' }}</strong> permanently removes:</p>
        <ul class="mm-dash__delete-list">
          <li>Your email address and any moderator role</li>
          <li>Your linked player names, buddies, favourite servers and game profiles</li>
          <li>Every sign-in session, including stored IP addresses</li>
          <li>Every comment you've posted</li>
        </ul>

        <p class="mm-dash__delete-lead">What stays:</p>
        <ul class="mm-dash__delete-list">
          <li>
            Public gameplay statistics for any in-game name — these come from
            public game servers, not your account, and other players' match
            histories reference the same rounds
          </li>
          <li>
            Tournaments you created and rosters you appear on, so other players
            keep their results. Your email is erased from them
          </li>
        </ul>

        <label class="mm-dash__delete-label" for="delete-confirm">
          Type <strong>{{ DELETE_ACCOUNT_CONFIRM_PHRASE }}</strong> to confirm
        </label>
        <input
          id="delete-confirm"
          v-model="deleteConfirmText"
          type="text"
          class="mm-dash__delete-input"
          autocomplete="off"
          spellcheck="false"
          :placeholder="DELETE_ACCOUNT_CONFIRM_PHRASE"
          @keyup.enter="handleDeleteAccount"
        />
      </div>

      <template #footer>
        <button type="button" class="mm-btn" @click="showDeleteAccount = false">Cancel</button>
        <button
          type="button"
          class="mm-btn mm-dash__danger-btn mm-btn--strong"
          :disabled="!canConfirmDelete || deleting"
          @click="handleDeleteAccount"
        >{{ deleting ? 'Deleting…' : 'Delete permanently' }}</button>
      </template>
    </MmBaseModal>

    <MmAddBuddyModal v-if="showAddBuddy" @close="showAddBuddy = false" @added="onBuddyAdded" />
    <MmAddServerModal v-if="showAddServer" @close="showAddServer = false" @added="onServerAdded" />
    <MmAddAliasModal v-if="showAddAlias" @close="showAddAlias = false" @added="onAliasAdded" />

    <!-- Copy Tournament Modal -->
    <MmBaseModal
      v-model="showCopyModal"
      title="Copy Tournament"
      subtitle="Your Tournaments"
      size="md"
      @close="showCopyModal = false"
    >
      <form id="dash-copy-tournament-form" class="mm-admin-modal-grid" @submit.prevent="handleCopySubmit">
        <div v-if="copyError" class="mm-admin-alert mm-admin-alert--err mm-admin-modal-field--full">
          {{ copyError }}
        </div>

        <div class="mm-admin-modal-field--full">
          <label class="mm-admin-label">New Tournament Name *</label>
          <input
            v-model="copyForm.name"
            type="text"
            class="mm-admin-input"
            placeholder="e.g. BF1942 Summer Cup 2026 (Copy)"
            required
          />
        </div>

        <div class="mm-admin-modal-field--full" style="display: flex; flex-direction: column; gap: 10px; margin-top: 4px;">
          <label class="mm-admin-label">Additional Elements to Copy</label>

          <label style="display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--mm-ink); cursor: pointer;">
            <input v-model="copyForm.copyTeams" type="checkbox" @change="onCopyTeamsChange" />
            <span>Copy Teams &amp; Rosters</span>
          </label>

          <label style="display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--mm-ink); cursor: pointer;">
            <input v-model="copyForm.copyWeeks" type="checkbox" />
            <span>Copy Week Date Ranges</span>
          </label>

          <label style="display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--mm-ink); cursor: pointer;">
            <input v-model="copyForm.copyMatches" type="checkbox" @change="onCopyMatchesChange" />
            <span>Copy Match Schedule &amp; Maps (excluding match results)</span>
          </label>
        </div>

        <p class="mm-admin-modal-field--full" style="font-size: 12px; color: var(--mm-ink-muted); line-height: 1.4; margin: 0;">
          <em>Note: Tournament settings, theme, images (hero &amp; logo), rules, links, and uploaded files will always be copied by default.</em>
        </p>
      </form>

      <template #footer>
        <button type="button" class="mm-admin-btn mm-admin-btn--ghost" @click="showCopyModal = false">
          Cancel
        </button>
        <button
          type="submit"
          form="dash-copy-tournament-form"
          class="mm-admin-btn mm-admin-btn--primary"
          :disabled="submittingCopy"
        >
          {{ submittingCopy ? 'Copying...' : 'Copy Tournament' }}
        </button>
      </template>
    </MmBaseModal>
  </div>
</template>

<style scoped>
.mm-dash__name {
  font-style: italic;
  color: var(--mm-accent);
}

.mm-dash__section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}

.mm-dash__section-meta {
  display: flex;
  align-items: center;
  gap: 14px;
  font-family: var(--mm-font-mono);
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--mm-ink-muted);
}

.mm-dash__squad {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}

.mm-dash__squad-row {
  display: grid;
  grid-template-columns: 48px 1fr auto;
  gap: 16px;
  align-items: center;
  padding: 14px 0;
  border-bottom: 1px solid var(--mm-rule);
}
.mm-dash__squad-row:last-child { border-bottom: 0; }

.mm-dash__monogram {
  width: 44px;
  height: 44px;
  border-radius: 4px;
  background: var(--mm-bg-soft);
  border: 1px solid var(--mm-rule-strong);
  color: var(--mm-ink);
  font-family: var(--mm-font-mono);
  font-weight: 600;
  font-size: 18px;
  display: grid;
  place-items: center;
}

.mm-dash__monogram--check {
  padding: 0;
  cursor: pointer;
  transition: border-color 0.12s ease, background 0.12s ease;
}
.mm-dash__monogram--check:hover { border-color: var(--mm-accent); }
.mm-dash__monogram--selected {
  background: var(--mm-accent);
  border-color: var(--mm-accent);
  color: var(--mm-bg);
}
.mm-dash__monogram-tick { font-size: 18px; font-weight: 700; }

.mm-dash__alias-row--selected { background: var(--mm-bg-soft); border-radius: 4px; }

.mm-dash__quick-delete {
  background: transparent;
  border: 0;
  padding: 0;
  cursor: pointer;
  font: inherit;
  letter-spacing: inherit;
  text-transform: inherit;
  color: var(--mm-kill);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.mm-dash__quick-delete:hover { color: var(--mm-accent); }
.mm-dash__quick-delete:disabled { opacity: 0.5; cursor: default; }

.mm-dash__delete-selected { color: var(--mm-kill); }
.mm-dash__delete-selected:hover { color: var(--mm-bg); background: var(--mm-kill); }
.mm-dash__delete-selected:disabled { opacity: 0.5; cursor: default; }

.mm-dash__squad-body { min-width: 0; display: flex; flex-direction: column; gap: 2px; }

.mm-dash__squad-name {
  background: transparent;
  border: 0;
  padding: 0;
  text-align: left;
  cursor: pointer;
  font-family: var(--mm-font-display);
  font-size: 16px;
  font-weight: 500;
  color: var(--mm-ink);
}
.mm-dash__squad-name:hover { color: var(--mm-accent); }

.mm-dash__squad-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-family: var(--mm-font-mono);
  font-size: 10.5px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--mm-ink-muted);
}

.mm-dash__squad-server {
  background: transparent;
  border: 0;
  padding: 0;
  cursor: pointer;
  color: var(--mm-success);
  font: inherit;
  text-transform: uppercase;
  letter-spacing: inherit;
}
.mm-dash__squad-server:hover { color: var(--mm-accent); }

.mm-dash__squad-stats {
  display: flex;
  align-items: center;
  gap: 6px;
  font-family: var(--mm-font-mono);
  font-size: 12px;
  color: var(--mm-ink-soft);
  margin-top: 2px;
}

.mm-dash__join { flex-shrink: 0; }

.mm-dash__servers {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 14px;
}

.mm-dash__server {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 14px;
  border: 1px solid var(--mm-rule);
  border-radius: 2px;
  cursor: pointer;
  transition: border-color 0.12s ease, background-color 0.12s ease;
}
.mm-dash__server:hover { border-color: var(--mm-ink); background: var(--mm-bg-soft); }

.mm-dash__server-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.mm-dash__server-name {
  font-family: var(--mm-font-display);
  font-size: 15px;
  font-weight: 500;
  color: var(--mm-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.mm-dash__server-map {
  font-family: var(--mm-font-mono);
  font-size: 10.5px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--mm-ink-muted);
}

.mm-dash__server-load {
  display: flex;
  align-items: center;
  font-family: var(--mm-font-mono);
  font-size: 14px;
  margin-top: 4px;
}

.mm-dash__server-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}

/* Tournament cards reuse the server-card shell but aren't click-through. */
.mm-dash__tournaments { margin-top: 16px; }

.mm-dash__server--static { cursor: default; }
.mm-dash__server--static:hover {
  border-color: var(--mm-rule-strong);
  background: transparent;
}

.mm-dash__tournament-counts {
  font-family: var(--mm-font-mono);
  font-size: 9.5px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--mm-ink-muted);
  white-space: nowrap;
}

.mm-dash__server-actions--footer {
  flex-wrap: wrap;
  margin-top: auto;
  padding-top: 12px;
}

.mm-dash__remove {
  margin-left: auto;
  font-family: var(--mm-font-mono);
  font-size: 14px;
  color: var(--mm-ink-muted);
}
.mm-dash__remove:hover { color: var(--mm-kill); }

.mm-dash__account {
  margin-top: 48px;
  padding-top: 24px;
  border-top: 1px solid var(--mm-rule);
}

.mm-dash__account-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.mm-dash__account-info { min-width: 0; }
.mm-dash__account-name {
  font-family: var(--mm-font-display);
  font-size: 16px;
  color: var(--mm-ink);
}
.mm-dash__account-email {
  font-family: var(--mm-font-mono);
  font-size: 11px;
  color: var(--mm-ink-muted);
}

.mm-dash__offline {
  margin-top: 24px;
  padding-top: 18px;
  border-top: 1px dashed var(--mm-rule);
}

.mm-dash__alias-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}

.mm-dash__alias-row {
  display: grid;
  grid-template-columns: 44px 1fr auto;
  gap: 16px;
  align-items: center;
  padding: 12px 0;
  border-bottom: 1px solid var(--mm-rule);
}
.mm-dash__alias-row:last-child { border-bottom: 0; }

.mm-dash__alias-body { min-width: 0; display: flex; flex-direction: column; gap: 2px; }

/* ---- Data rights (export / erasure) ---- */

.mm-dash__data-rights {
  margin-top: 20px;
  border-top: 1px solid var(--mm-rule);
}

.mm-dash__data-rights-row {
  display: flex;
  gap: 20px;
  align-items: flex-start;
  justify-content: space-between;
  padding: 16px 0;
  border-bottom: 1px solid var(--mm-rule);
}
.mm-dash__data-rights-row:last-child { border-bottom: 0; }

.mm-dash__data-rights-copy { min-width: 0; max-width: 62ch; }

.mm-dash__data-rights-title {
  font-family: var(--mm-font-display);
  font-size: 14px;
  color: var(--mm-ink);
  margin-bottom: 4px;
}

.mm-dash__data-rights-copy p {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--mm-ink-muted);
}
.mm-dash__data-rights-copy a {
  color: var(--mm-accent-soft);
  text-decoration: underline;
  text-underline-offset: 2px;
  text-decoration-color: var(--mm-rule-strong);
  white-space: nowrap;
}
.mm-dash__data-rights-copy a:hover { text-decoration-color: var(--mm-accent-soft); }

.mm-dash__data-rights-error {
  font-size: 12.5px;
  color: var(--mm-danger);
  padding-bottom: 12px;
}

/* Destructive actions carry the danger tint only on hover/intent, so the
   dashboard doesn't sit there permanently shouting red at the reader. */
.mm-dash__danger-btn {
  border-color: var(--mm-rule-strong);
  color: var(--mm-ink-soft);
}
.mm-dash__danger-btn:hover:not(:disabled) {
  border-color: var(--mm-danger);
  color: var(--mm-danger);
}
.mm-dash__danger-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

@media (max-width: 720px) {
  .mm-dash__data-rights-row {
    flex-direction: column;
    gap: 12px;
  }
  .mm-dash__data-rights-row > button { align-self: flex-start; }
}

/* ---- Erasure confirmation modal ---- */

.mm-dash__delete-body {
  font-size: 13.5px;
  line-height: 1.65;
  color: var(--mm-ink-soft);
}

.mm-dash__delete-error {
  border-left: 2px solid var(--mm-danger);
  background: var(--mm-bg-mute);
  color: var(--mm-danger);
  padding: 10px 12px;
  margin-bottom: 16px;
  font-size: 12.5px;
}

.mm-dash__delete-lead {
  margin: 0 0 8px;
  color: var(--mm-ink);
}
.mm-dash__delete-lead strong {
  font-weight: 500;
  font-family: var(--mm-font-mono);
  font-size: 12.5px;
  word-break: break-all;
}

.mm-dash__delete-list {
  margin: 0 0 20px;
  padding-left: 18px;
  color: var(--mm-ink-muted);
  font-size: 13px;
}
.mm-dash__delete-list li { margin-bottom: 5px; }
.mm-dash__delete-list li::marker { color: var(--mm-ink-faint); }

.mm-dash__delete-label {
  display: block;
  margin-top: 4px;
  margin-bottom: 8px;
  font-family: var(--mm-font-mono);
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--mm-ink-muted);
}
.mm-dash__delete-label strong { color: var(--mm-danger); font-weight: 400; }

.mm-dash__delete-input {
  width: 100%;
  background: var(--mm-bg);
  border: 1px solid var(--mm-rule-strong);
  border-radius: 2px;
  padding: 9px 12px;
  font-family: var(--mm-font-mono);
  font-size: 13px;
  letter-spacing: 0.08em;
  color: var(--mm-ink);
}
.mm-dash__delete-input::placeholder { color: var(--mm-ink-faint); }
.mm-dash__delete-input:focus {
  outline: none;
  border-color: var(--mm-accent);
}

.mm-dash__offline-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}

.mm-dash__offline-row {
  display: grid;
  grid-template-columns: 40px 1fr;
  gap: 14px;
  align-items: center;
  padding: 10px 0;
  cursor: pointer;
  border-bottom: 1px solid var(--mm-rule);
}
.mm-dash__offline-row:last-child { border-bottom: 0; }
.mm-dash__offline-row:hover .mm-dash__offline-name { color: var(--mm-accent); }

.mm-dash__monogram--muted {
  width: 36px;
  height: 36px;
  font-size: 15px;
  color: var(--mm-ink-muted);
  background: transparent;
  border-color: var(--mm-rule);
}

.mm-dash__offline-body { min-width: 0; display: flex; flex-direction: column; gap: 2px; }

.mm-dash__offline-name {
  font-family: var(--mm-font-display);
  font-size: 14px;
  color: var(--mm-ink-soft);
  transition: color 0.12s ease;
}

.mm-dash__offline-sub {
  font-family: var(--mm-font-mono);
  font-size: 10.5px;
  letter-spacing: 0.04em;
  color: var(--mm-ink-muted);
}

.mm-tab__badge {
  display: inline-block;
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 8px;
  background: var(--mm-bg-soft);
  color: var(--mm-ink-soft);
  font-family: var(--mm-font-mono);
  font-size: 10px;
  font-weight: 500;
  letter-spacing: 0.04em;
}
.mm-tab--active .mm-tab__badge {
  background: var(--mm-accent);
  color: var(--mm-highlight-ink);
}

.mm-dash__account-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
</style>
