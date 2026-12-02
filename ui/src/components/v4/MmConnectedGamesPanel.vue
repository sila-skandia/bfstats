<script setup lang="ts">
// BF1942 Remastered signed in with this account by a code (features/game-sign-in):
// one row per computer, with Remove, which signs that game out.
import { onMounted, ref } from 'vue'
import { parseUtc, formatLocalTooltip } from '@/utils/timeUtils'
import 'primeicons/primeicons.css'
import { gameLinkService, type ConnectedGame } from '@/services/gameLinkService'

const games = ref<ConnectedGame[]>([])
const loading = ref(false)
const loadError = ref<string | null>(null)
const busyId = ref<string | null>(null)
const actionError = ref<string | null>(null)

async function load() {
  loading.value = true
  loadError.value = null
  try {
    games.value = await gameLinkService.connections()
  } catch {
    loadError.value = 'Could not load your connected games.'
  } finally {
    loading.value = false
  }
}

async function remove(game: ConnectedGame) {
  busyId.value = game.id
  actionError.value = null
  try {
    await gameLinkService.disconnect(game.id)
    await load()
  } catch {
    actionError.value = `Could not remove the game on ${game.device}.`
  } finally {
    busyId.value = null
  }
}

const formatRelative = (iso: string): string => {
  const d = parseUtc(iso)
  if (isNaN(d.getTime())) return '-'
  const ms = Date.now() - d.getTime()
  if (ms < 10 * 60_000) return 'just now'
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`
  if (ms < 30 * 86_400_000) return `${Math.round(ms / 86_400_000)}d ago`
  return `${Math.round(ms / (30 * 86_400_000))}mo ago`
}

const formatDay = (iso: string): string => {
  const d = parseUtc(iso)
  if (isNaN(d.getTime())) return '-'
  return new Intl.DateTimeFormat('default', { day: 'numeric', month: 'short', year: 'numeric' }).format(d)
}

onMounted(load)
</script>

<template>
  <section class="mm-games">
    <header class="mm-games__head">
      <div class="mm-eyebrow mm-eyebrow--strong">Connected games</div>
      <p class="mm-card__hint mm-games__lead">
        BF1942 Remastered on these computers can upload your recordings as you. Remove one to sign it out.
      </p>
    </header>

    <div v-if="actionError" class="mm-games__error" role="alert">{{ actionError }}</div>

    <div v-if="loading && games.length === 0" style="padding: 12px 0">
      <div class="mm-skeleton mm-skeleton--lg" />
    </div>

    <div v-else-if="loadError" class="mm-empty" style="padding: 28px">{{ loadError }}</div>

    <ol v-else-if="games.length > 0" class="mm-games__list" data-testid="connected-games-list">
      <li v-for="game in games" :key="game.id" class="mm-games__row" :data-game="game.id">
        <span class="mm-games__icon" aria-hidden="true"><i class="pi pi-desktop" /></span>
        <div class="mm-games__body">
          <div class="mm-games__name-line">
            <span class="mm-games__device">{{ game.device }}</span>
            <span class="mm-chip">BF1942 Remastered</span>
          </div>
          <div class="mm-games__sub">
            Connected <span :title="formatLocalTooltip(game.createdAt)">{{ formatDay(game.createdAt) }}</span>
            <span class="mm-meta-row__sep">·</span>
            Last used <span :title="formatLocalTooltip(game.lastUsedAt)">{{ formatRelative(game.lastUsedAt) }}</span>
          </div>
        </div>
        <div class="mm-games__actions">
          <button
            type="button"
            class="mm-btn mm-btn--inline mm-games__remove"
            :disabled="busyId === game.id"
            :aria-label="`Remove BF1942 Remastered on ${game.device}`"
            @click="remove(game)"
          >{{ busyId === game.id ? 'Removing…' : 'Remove' }}</button>
        </div>
      </li>
    </ol>

    <div v-else class="mm-empty" style="padding: 28px" data-testid="connected-games-empty">
      No games are connected. In BF1942 Remastered, choose SIGN IN in the menu.
    </div>
  </section>
</template>

<style scoped>
.mm-games__head { margin-bottom: 12px; }
.mm-games__lead { margin-top: 4px; max-width: 540px; }
.mm-games__error {
  border-left: 2px solid var(--mm-danger);
  background: var(--mm-bg-mute);
  color: var(--mm-danger);
  padding: 8px 12px;
  margin-bottom: 12px;
  font-size: 12.5px;
}
.mm-games__list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.mm-games__row {
  display: grid;
  grid-template-columns: 44px 1fr auto;
  gap: 16px;
  align-items: center;
  padding: 12px 0;
  border-bottom: 1px solid var(--mm-rule);
}
.mm-games__row:last-child { border-bottom: 0; }
.mm-games__icon {
  width: 44px;
  height: 44px;
  border-radius: 4px;
  background: var(--mm-bg-soft);
  border: 1px solid var(--mm-rule-strong);
  color: var(--mm-accent-soft);
  display: grid;
  place-items: center;
  font-size: 18px;
}
.mm-games__body { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.mm-games__name-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.mm-games__device {
  font-family: var(--mm-font-display);
  font-size: 16px;
  font-weight: 500;
  color: var(--mm-ink);
  overflow-wrap: anywhere;
}
.mm-games__sub {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 6px;
  font-family: var(--mm-font-mono);
  font-size: 10.5px;
  letter-spacing: 0.04em;
  color: var(--mm-ink-muted);
}
.mm-games__actions { display: flex; align-items: center; gap: 10px; }
.mm-games__actions .mm-btn:disabled { opacity: 0.45; cursor: default; }
.mm-games__remove:hover:not(:disabled) { color: var(--mm-danger); }

@media (max-width: 720px) {
  .mm-games__row { grid-template-columns: 44px 1fr; row-gap: 8px; }
  .mm-games__actions { grid-column: 2; }
}
</style>
