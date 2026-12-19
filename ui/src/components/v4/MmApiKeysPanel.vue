<script setup lang="ts">
import { onMounted, ref } from 'vue'
import MmBaseModal from '@/components/v4/MmBaseModal.vue'
import { parseUtc, formatLocalTooltip } from '@/utils/timeUtils'
import { apiKeysService, type ApiKeyItem, type CreatedApiKey } from '@/services/apiKeysService'
import 'primeicons/primeicons.css'

const emit = defineEmits<{ (e: 'count', count: number): void }>()

const keys = ref<ApiKeyItem[]>([])
const loading = ref(false)
const loadError = ref<string | null>(null)
const busyId = ref<string | null>(null)
const actionError = ref<string | null>(null)

// Create modal state
const showCreateModal = ref(false)
const keyName = ref('')
const expiryOption = ref<'never' | '30' | '60' | '90' | '365'>('never')
const creating = ref(false)
const createError = ref<string | null>(null)

// Reveal created key
const newlyCreatedKey = ref<CreatedApiKey | null>(null)
const copied = ref(false)

async function load() {
  loading.value = true
  loadError.value = null
  try {
    keys.value = await apiKeysService.list()
    emit('count', keys.value.length)
  } catch {
    loadError.value = 'Could not load your API keys.'
  } finally {
    loading.value = false
  }
}

function openCreateModal() {
  keyName.value = ''
  expiryOption.value = 'never'
  createError.value = null
  newlyCreatedKey.value = null
  copied.value = false
  showCreateModal.value = true
}

async function handleCreateKey() {
  if (!keyName.value.trim()) {
    createError.value = 'Please provide a name for the API key.'
    return
  }

  creating.value = true
  createError.value = null
  try {
    const expiresInDays = expiryOption.value === 'never' ? null : parseInt(expiryOption.value, 10)
    const result = await apiKeysService.create({
      name: keyName.value.trim(),
      expiresInDays,
    })
    newlyCreatedKey.value = result
    await load()
  } catch (err: any) {
    createError.value = err?.message || 'Failed to generate API key.'
  } finally {
    creating.value = false
  }
}

async function copyToClipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    copied.value = true
    setTimeout(() => { copied.value = false }, 2500)
  } catch {
    // fallback
  }
}

async function revokeKey(key: ApiKeyItem) {
  if (!confirm(`Revoke API key "${key.name}"? Any applications using this key will immediately lose access.`)) {
    return
  }
  busyId.value = key.id
  actionError.value = null
  try {
    await apiKeysService.revoke(key.id)
    await load()
  } catch {
    actionError.value = `Could not revoke API key "${key.name}".`
  } finally {
    busyId.value = null
  }
}

const formatRelative = (iso?: string | null): string => {
  if (!iso) return 'Never'
  const d = parseUtc(iso)
  if (isNaN(d.getTime())) return '-'
  const ms = Date.now() - d.getTime()
  if (ms < 60_000) return 'just now'
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`
  if (ms < 30 * 86_400_000) return `${Math.round(ms / 86_400_000)}d ago`
  return `${Math.round(ms / (30 * 86_400_000))}mo ago`
}

const formatDay = (iso?: string | null): string => {
  if (!iso) return 'No expiry'
  const d = parseUtc(iso)
  if (isNaN(d.getTime())) return '-'
  return new Intl.DateTimeFormat('default', { day: 'numeric', month: 'short', year: 'numeric' }).format(d)
}

onMounted(load)
</script>

<template>
  <section class="mm-keys">
    <header class="mm-keys__head">
      <div class="mm-keys__title-row">
        <div>
          <div class="mm-eyebrow mm-eyebrow--strong">API Keys</div>
          <p class="mm-card__hint mm-keys__lead">
            Personal API keys for scripts, tools, and background automation (such as home server backups). Keys inherit your exact account permissions.
          </p>
        </div>
        <button type="button" class="mm-btn mm-btn--accent" @click="openCreateModal">
          + Generate Key
        </button>
      </div>
    </header>

    <div v-if="actionError" class="mm-keys__error" role="alert">{{ actionError }}</div>

    <div v-if="loading && keys.length === 0" style="padding: 12px 0">
      <div v-for="i in 2" :key="i" class="mm-skeleton mm-skeleton--lg" style="margin-bottom: 10px" />
    </div>

    <div v-else-if="loadError" class="mm-empty" style="padding: 28px">{{ loadError }}</div>

    <ol v-else-if="keys.length > 0" class="mm-keys__list">
      <li v-for="k in keys" :key="k.id" class="mm-keys__row" :class="{ 'mm-keys__row--expired': k.isExpired }">
        <span class="mm-keys__icon" aria-hidden="true"><i class="pi pi-key" /></span>
        <div class="mm-keys__body">
          <div class="mm-keys__name-line">
            <span class="mm-keys__name">{{ k.name }}</span>
            <code class="mm-keys__prefix">{{ k.prefix }}…</code>
            <span v-if="k.isExpired" class="mm-chip mm-chip--danger">Expired</span>
          </div>
          <div class="mm-keys__sub">
            Created <span :title="formatLocalTooltip(k.createdAt)">{{ formatDay(k.createdAt) }}</span>
            <span class="mm-meta-row__sep">·</span>
            Expires <span :title="k.expiresAt ? formatLocalTooltip(k.expiresAt) : ''">{{ formatDay(k.expiresAt) }}</span>
            <span class="mm-meta-row__sep">·</span>
            Last used {{ formatRelative(k.lastUsedAt) }}
          </div>
        </div>
        <div class="mm-keys__actions">
          <button
            type="button"
            class="mm-btn mm-btn--inline mm-keys__revoke"
            :disabled="busyId === k.id"
            @click="revokeKey(k)"
          >{{ busyId === k.id ? 'Revoking…' : 'Revoke' }}</button>
        </div>
      </li>
    </ol>

    <div v-else class="mm-empty" style="padding: 28px">
      No API keys generated yet. Click "+ Generate Key" to create one.
    </div>

    <!-- Generate Key Modal using standard MmBaseModal -->
    <MmBaseModal
      v-model="showCreateModal"
      :title="newlyCreatedKey ? 'API Key Generated' : 'Generate Personal API Key'"
      subtitle="API Access"
      size="md"
      @close="showCreateModal = false"
    >
      <div v-if="newlyCreatedKey">
        <p class="mm-card__hint" style="margin-bottom: 12px; color: var(--mm-text);">
          Make sure to copy your new API key now. <strong>You won't be able to see it again!</strong>
        </p>

        <div class="mm-key-reveal">
          <input
            type="text"
            readonly
            :value="newlyCreatedKey.key"
            class="mm-key-reveal__input"
            @focus="($event.target as HTMLInputElement).select()"
          />
          <button
            type="button"
            class="mm-btn mm-btn--accent mm-key-reveal__copy"
            @click="copyToClipboard(newlyCreatedKey.key)"
          >
            <i class="pi" :class="copied ? 'pi-check' : 'pi-copy'" style="margin-right: 4px;" />
            {{ copied ? 'Copied' : 'Copy' }}
          </button>
        </div>
      </div>

      <form v-else id="create-api-key-form" @submit.prevent="handleCreateKey">
        <div v-if="createError" class="mm-keys__error" role="alert">{{ createError }}</div>

        <div class="mm-field">
          <label for="key-name" class="mm-field__label">Key Name / Description</label>
          <input
            id="key-name"
            v-model="keyName"
            type="text"
            placeholder="e.g. Home Server Backup, CI Automation"
            class="mm-input"
            style="width: 100%"
            required
            autofocus
          />
        </div>

        <div class="mm-field" style="margin-top: 14px;">
          <label for="key-expiry" class="mm-field__label">Expiration</label>
          <select id="key-expiry" v-model="expiryOption" class="mm-select" style="width: 100%">
            <option value="never">No expiry (Never)</option>
            <option value="30">30 days</option>
            <option value="60">60 days</option>
            <option value="90">90 days</option>
            <option value="365">1 year</option>
          </select>
        </div>
      </form>

      <template #footer>
        <div class="mm-modal__actions" style="display: flex; justify-content: flex-end; gap: 8px; width: 100%;">
          <template v-if="newlyCreatedKey">
            <button type="button" class="mm-btn mm-btn--secondary" @click="showCreateModal = false">Done</button>
          </template>
          <template v-else>
            <button type="button" class="mm-btn mm-btn--secondary" @click="showCreateModal = false">Cancel</button>
            <button type="submit" form="create-api-key-form" class="mm-btn mm-btn--accent" :disabled="creating">
              {{ creating ? 'Generating…' : 'Generate Key' }}
            </button>
          </template>
        </div>
      </template>
    </MmBaseModal>
  </section>
</template>

<style scoped>
.mm-keys__title-row {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  margin-bottom: 12px;
}
.mm-keys__lead { margin-top: 4px; max-width: 540px; }

.mm-keys__error {
  border-left: 2px solid var(--mm-danger);
  padding: 8px 12px;
  background: var(--mm-danger-dim);
  color: var(--mm-text);
  margin-bottom: 12px;
  font-size: 13px;
}

.mm-keys__list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.mm-keys__row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px;
  background: var(--mm-card-bg);
  border: 1px solid var(--mm-border);
  border-radius: var(--mm-radius-md);
}

.mm-keys__row--expired {
  opacity: 0.6;
}

.mm-keys__icon {
  font-size: 16px;
  color: var(--mm-muted);
}

.mm-keys__body {
  flex: 1;
  min-width: 0;
}

.mm-keys__name-line {
  display: flex;
  align-items: center;
  gap: 8px;
}

.mm-keys__name {
  font-weight: 600;
  color: var(--mm-text);
}

.mm-keys__prefix {
  font-size: 12px;
  color: var(--mm-muted);
  background: var(--mm-surface-dim);
  padding: 2px 6px;
  border-radius: var(--mm-radius-sm);
}

.mm-keys__sub {
  font-size: 12px;
  color: var(--mm-muted);
  margin-top: 4px;
}

.mm-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mm-field__label {
  font-size: 13px;
  font-weight: 500;
  color: var(--mm-text);
}

.mm-input, .mm-select {
  padding: 8px 12px;
  background: var(--mm-card-bg);
  border: 1px solid var(--mm-border);
  border-radius: var(--mm-radius-md);
  color: var(--mm-text);
  font-size: 14px;
}

.mm-key-reveal {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}

.mm-key-reveal__input {
  flex: 1;
  padding: 8px 12px;
  background: var(--mm-card-bg);
  border: 1px solid var(--mm-border);
  border-radius: var(--mm-radius-md);
  color: var(--mm-accent);
  font-family: monospace;
  font-size: 13px;
}
</style>
