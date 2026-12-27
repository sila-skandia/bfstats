<template>
  <section class="mm-admin-card">
    <div class="mm-admin-card__head">
      <h3 class="mm-admin-card__title mm-admin-card__title--strong">
        Cron
      </h3>
      <p class="mm-admin-card__desc">
        Trigger background jobs on demand. After deleting a round, run
        <strong>Daily Aggregate Refresh</strong> to recalc kills/deaths for
        affected periods.
      </p>
    </div>

    <div class="mm-admin-cron__body">
      <div v-if="jobError" class="mm-admin-alert mm-admin-alert--err">{{ jobError }}</div>
      <div v-if="jobSuccess" class="mm-admin-alert mm-admin-alert--ok">{{ jobSuccess }}</div>

      <ul class="mm-admin-cron__list">
        <li class="mm-admin-cron__item">
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Recording stats backfill</span>
            <span class="mm-admin-cron__desc">
              Extract stats from public stored BF1942 recordings. Original files unchanged. Safe to rerun.
            </span>
            <div
              v-if="recordingStatus"
              role="status"
              class="mm-admin-cron__desc"
            >
              {{ recordingError ? 'Last confirmed: ' : '' }}{{ recordingStateLabel }} · {{ recordingStatus.replace ? 'Replace existing' : 'Skip existing' }}
              · Scanned {{ recordingStatus.scanned }}
              · Imported {{ recordingStatus.imported }} · Replaced {{ recordingStatus.replaced }}
              · Already present {{ recordingStatus.alreadyPresent }}
              · Missing {{ recordingStatus.missing }} · Rejected {{ recordingStatus.rejected }}
              · Unmatched {{ recordingStatus.unmatched }} · Ineligible {{ recordingStatus.ineligible }}
              · Changed {{ recordingStatus.changed }} · Busy skipped {{ recordingStatus.busySkipped }}
              <span v-if="recordingStatus.stopReason"> · {{ recordingStatus.stopReason }}</span>
            </div>
            <div
              v-if="recordingError"
              role="alert"
              class="mm-admin-alert mm-admin-alert--err"
            >
              {{ recordingError }}
            </div>
            <label class="mm-admin-cron__desc">
              <input
                v-model="recordingReplace"
                type="checkbox"
                :disabled="recordingChecking || recordingStarting || recordingActive || !!recordingError"
              >
              Replace existing
            </label>
            <span class="mm-admin-cron__desc">Rebuild stats for stored recordings. Other imports stay unchanged.</span>
          </div>
          <button
            type="button"
            class="mm-admin-btn mm-admin-btn--ghost mm-admin-btn--sm"
            :disabled="recordingChecking || recordingStarting || recordingActive || !!recordingError"
            @click="startRecordingBackfill()"
          >
            {{ recordingStarting ? 'Starting…' : recordingChecking ? 'Checking…' : recordingActive ? (recordingError ? 'Status unavailable' : 'Running…') : 'Start' }}
          </button>
          <button
            v-if="recordingStatus?.state === 'limited' && recordingStatus.hasMore"
            type="button"
            class="mm-admin-btn mm-admin-btn--ghost mm-admin-btn--sm"
            :disabled="recordingChecking || recordingStarting || !!recordingError"
            @click="startRecordingBackfill(true)"
          >
            Continue
          </button>
          <button
            v-if="recordingError"
            type="button"
            class="mm-admin-btn mm-admin-btn--ghost mm-admin-btn--sm"
            :disabled="recordingChecking || recordingStarting"
            @click="checkRecordingStatus"
          >
            Retry status
          </button>
        </li>

        <li class="mm-admin-cron__item mm-admin-cron__item--priority">
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Daily Aggregate Refresh</span>
            <span class="mm-admin-cron__desc">
              ServerHourlyPatterns, HourlyPlayerPredictions, MapGlobalAverages.
              Run after round delete.
            </span>
          </div>
          <button
            type="button"
            class="mm-admin-btn mm-admin-btn--primary mm-admin-btn--sm"
            :disabled="jobRunning !== null"
            @click="runJob('daily-aggregate-refresh', true)"
          >
            {{ jobRunning === 'daily-aggregate-refresh' ? 'Running…' : 'Run' }}
          </button>
        </li>

        <li class="mm-admin-cron__item">
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Weekly Cleanup</span>
            <span class="mm-admin-cron__desc">
              Stale this_week best scores, prune ServerOnlineCounts.
            </span>
          </div>
          <button
            type="button"
            class="mm-admin-btn mm-admin-btn--ghost mm-admin-btn--sm"
            :disabled="jobRunning !== null"
            @click="runJob('weekly-cleanup', true)"
          >
            {{ jobRunning === 'weekly-cleanup' ? 'Running…' : 'Run' }}
          </button>
        </li>

        <li class="mm-admin-cron__item">
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Aggregate Backfill (tier)</span>
            <span class="mm-admin-cron__desc">
              Tier 1–4 by recency. Fire-and-forget; check logs.
            </span>
          </div>
          <div class="mm-admin-cron__actions">
            <select v-model.number="aggregateBackfillTier" class="mm-admin-select mm-admin-cron__select">
              <option :value="1">1</option>
              <option :value="2">2</option>
              <option :value="3">3</option>
              <option :value="4">4</option>
            </select>
            <button
              type="button"
              class="mm-admin-btn mm-admin-btn--ghost mm-admin-btn--sm"
              :disabled="jobRunning !== null"
              @click="runJob('aggregate-backfill-tier', false)"
            >
              Start tier {{ aggregateBackfillTier }}
            </button>
          </div>
        </li>

        <li class="mm-admin-cron__item">
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Aggregate Backfill (full)</span>
            <span class="mm-admin-cron__desc">All tiers. Fire-and-forget.</span>
          </div>
          <button
            type="button"
            class="mm-admin-btn mm-admin-btn--ghost mm-admin-btn--sm"
            :disabled="jobRunning !== null"
            @click="runJob('aggregate-backfill', false)"
          >
            Start
          </button>
        </li>

        <li class="mm-admin-cron__item">
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Server Map Stats Backfill</span>
            <span class="mm-admin-cron__desc">Full from Rounds; daily only ~2 months.</span>
          </div>
          <button
            type="button"
            class="mm-admin-btn mm-admin-btn--ghost mm-admin-btn--sm"
            :disabled="jobRunning !== null"
            @click="runJob('server-map-stats-backfill', false)"
          >
            Start
          </button>
        </li>

        <li class="mm-admin-cron__item">
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Map Hourly Patterns Backfill</span>
            <span class="mm-admin-cron__desc">Full from Rounds; daily ~60 days.</span>
          </div>
          <button
            type="button"
            class="mm-admin-btn mm-admin-btn--ghost mm-admin-btn--sm"
            :disabled="jobRunning !== null"
            @click="runJob('map-hourly-patterns-backfill', false)"
          >
            Start
          </button>
        </li>

        <li class="mm-admin-cron__item">
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Run All</span>
            <span class="mm-admin-cron__desc">Daily refresh + weekly cleanup. Fire-and-forget.</span>
          </div>
          <button
            type="button"
            class="mm-admin-btn mm-admin-btn--ghost mm-admin-btn--sm"
            :disabled="jobRunning !== null"
            @click="runJob('run-all', false)"
          >
            Run all
          </button>
        </li>

        <li class="mm-admin-cron__item">
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Crunch Server Wrapped</span>
            <span class="mm-admin-cron__desc">
              {{
                serverWrappedAllServers
                  ? 'Pre-computes and caches 2026 statistics for every server with real 2026 activity, busiest first. Each one gets a Server Wrapped link on its own page.'
                  : 'Pre-computes and caches 2026 statistics for the allowlisted servers.'
              }}
              Fire-and-forget; progress is logged per server.
            </span>
          </div>
          <div class="mm-admin-cron__actions">
            <select v-model="serverWrappedAllServers" class="mm-admin-select mm-admin-cron__select">
              <option :value="false">Allowlist</option>
              <option :value="true">All servers</option>
            </select>
            <button
              type="button"
              class="mm-admin-btn mm-admin-btn--ghost mm-admin-btn--sm"
              :disabled="jobRunning !== null"
              @click="runJob('server-wrapped-crunch', false)"
            >
              Start
            </button>
          </div>
        </li>

        <li class="mm-admin-cron__item">
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Crunch Player Wrapped</span>
            <span class="mm-admin-cron__desc">
              {{
                playerWrappedTopPlayers === ALL_PLAYERS
                  ? 'Pre-computes and caches 2026 statistics for every player with 2026 activity, busiest first. A long run: expect hours.'
                  : playerWrappedTopPlayers > 0
                  ? `Pre-computes and caches 2026 statistics for the ${playerWrappedTopPlayers.toLocaleString()} busiest players by playtime, on their most-played server.`
                  : 'Pre-computes and caches 2026 statistics for whitelisted players on allowed servers.'
              }}
              Fire-and-forget; progress and ms/player are logged as it runs.
            </span>
          </div>
          <div class="mm-admin-cron__actions">
            <select v-model.number="playerWrappedTopPlayers" class="mm-admin-select mm-admin-cron__select">
              <option :value="0">Allowlist</option>
              <option :value="50">Top 50</option>
              <option :value="250">Top 250</option>
              <option :value="1000">Top 1,000</option>
              <option :value="5000">Top 5,000</option>
              <option :value="ALL_PLAYERS">All players</option>
            </select>
            <button
              type="button"
              class="mm-admin-btn mm-admin-btn--ghost mm-admin-btn--sm"
              :disabled="jobRunning !== null"
              @click="runJob('player-wrapped-crunch', false)"
            >
              Start
            </button>
          </div>
        </li>

        <li class="mm-admin-cron__item">
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Crunch Profile Wrapped</span>
            <span class="mm-admin-cron__desc">Pre-computes and caches 2026 statistics for every registered alias, so "Your Year in Review" reads are served from cache.</span>
          </div>
          <button
            type="button"
            class="mm-admin-btn mm-admin-btn--ghost mm-admin-btn--sm"
            :disabled="jobRunning !== null"
            @click="runJob('profile-wrapped-crunch', false)"
          >
            Start
          </button>
        </li>

        <li
          v-if="neo4jEnabled"
          class="mm-admin-cron__item mm-admin-cron__item--neo4j"
        >
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Neo4j Sync (Player Relationships)</span>
            <span class="mm-admin-cron__desc">
              Syncs completed rounds/sessions never synced to Neo4j — never resets the watermark, only
              picks up whatever's still pending, so it's always safe to resume with. Leave the date
              blank to sweep everything pending; set it to resume just that range (e.g. after a
              backfill got interrupted) without re-touching rounds already synced from other dates.
              <span v-if="neo4jStatus" class="mm-admin-cron__neo4j-status">
                Schema: {{ neo4jStatus.isUpToDate ? '✓ up-to-date' : `⚠ ${neo4jStatus.pendingCount} pending` }}
              </span>
            </span>
          </div>
          <div class="mm-admin-cron__actions">
            <input
              v-model="neo4jSyncFromDate"
              type="date"
              class="mm-admin-select mm-admin-cron__select"
            />
            <button
              type="button"
              class="mm-admin-btn mm-admin-btn--primary mm-admin-btn--sm"
              :disabled="jobRunning !== null"
              @click="runJob('neo4j-sync', false)"
            >
              {{ jobRunning === 'neo4j-sync' ? 'Starting…' : 'Sync pending' }}
            </button>
          </div>
        </li>

        <li
          v-if="neo4jEnabled"
          class="mm-admin-cron__item mm-admin-cron__item--neo4j"
        >
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Neo4j Relationships Backfill/Repair</span>
            <span class="mm-admin-cron__desc">
              Resets the sync watermark from a date and rebuilds PLAYED_WITH/PLAYS_ON from scratch.
              Only run this right after Neo4j's player-relationship data has been wiped — it's
              additive, so running it against data that hasn't been cleared will double-count.
            </span>
          </div>
          <div class="mm-admin-cron__actions">
            <input
              v-model="neo4jBackfillFromDate"
              type="date"
              class="mm-admin-select mm-admin-cron__select"
            />
            <button
              type="button"
              class="mm-admin-btn mm-admin-btn--ghost mm-admin-btn--sm"
              :disabled="jobRunning !== null"
              @click="runJob('neo4j-relationships-backfill', false)"
            >
              Start
            </button>
          </div>
        </li>

        <li
          v-if="!neo4jEnabled && neo4jChecked"
          class="mm-admin-cron__item mm-admin-cron__item--disabled"
        >
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Neo4j Sync</span>
            <span class="mm-admin-cron__desc">Neo4j is not enabled in API configuration.</span>
          </div>
        </li>

        <li
          v-if="neo4jEnabled"
          class="mm-admin-cron__item mm-admin-cron__item--neo4j"
        >
          <div class="mm-admin-cron__body-text">
            <span class="mm-admin-cron__name">Detect Player Communities</span>
            <span class="mm-admin-cron__desc">
              Run community detection algorithms to identify player squads
              and social networks. Uses Louvain algorithm for clustering.
            </span>
          </div>
          <button
            type="button"
            class="mm-admin-btn mm-admin-btn--primary mm-admin-btn--sm"
            :disabled="jobRunning !== null"
            @click="runJob('community-detection', true)"
          >
            {{ jobRunning === 'community-detection' ? 'Detecting…' : 'Detect' }}
          </button>
        </li>
      </ul>
    </div>
  </section>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import * as adminJobsService from '@/services/adminJobsService'

const recordingStatus = ref<adminJobsService.RecordingStatsBackfillStatus | null>(null)
const recordingChecking = ref(true)
const recordingStarting = ref(false)
const recordingReplace = ref(false)
const recordingError = ref<string | null>(null)
const recordingActive = computed(() => ['queued', 'running'].includes(recordingStatus.value?.state ?? ''))
const recordingStateLabel = computed(() => {
  const state = recordingStatus.value?.state ?? 'idle'
  return state.charAt(0).toUpperCase() + state.slice(1)
})
let recordingPollTimer: ReturnType<typeof setTimeout> | undefined
let recordingDisposed = false

onUnmounted(() => {
  recordingDisposed = true
  clearTimeout(recordingPollTimer)
})

function scheduleRecordingPoll() {
  clearTimeout(recordingPollTimer)
  if (!recordingDisposed && recordingActive.value) recordingPollTimer = setTimeout(checkRecordingStatus, 2000)
}

async function checkRecordingStatus() {
  if (recordingDisposed) return
  clearTimeout(recordingPollTimer)
  recordingChecking.value = true
  try {
    const status = await adminJobsService.getRecordingStatsBackfillStatus()
    if (recordingDisposed) return
    recordingStatus.value = status
    recordingError.value = null
    scheduleRecordingPoll()
  } catch (error) {
    if (recordingDisposed) return
    recordingError.value = error instanceof Error ? error.message : 'Could not check recording stats backfill.'
  } finally {
    if (!recordingDisposed) recordingChecking.value = false
  }
}

async function startRecordingBackfill(continueRun = false) {
  if (recordingChecking.value || recordingStarting.value || recordingActive.value || recordingError.value) return
  const replace = continueRun ? recordingStatus.value?.replace ?? false : recordingReplace.value
  const afterId = continueRun ? recordingStatus.value?.lastRecordingId ?? 0 : 0
  if (replace && !window.confirm('Replace stats derived from eligible stored recordings? Original files unchanged. Other imports stay unchanged.')) return
  recordingStarting.value = true
  try {
    const status = await adminJobsService.triggerRecordingStatsBackfill(replace, afterId)
    if (recordingDisposed) return
    recordingStatus.value = status
    await checkRecordingStatus()
  } catch (error) {
    if (recordingDisposed) return
    recordingError.value = error instanceof Error ? error.message : 'Could not start recording stats backfill.'
  } finally {
    if (!recordingDisposed) recordingStarting.value = false
  }
}

onMounted(checkRecordingStatus)

const jobRunning = ref<string | null>(null)
const jobError = ref<string | null>(null)
const jobSuccess = ref<string | null>(null)
const aggregateBackfillTier = ref(1)
// 0 keeps the original behaviour (the configured allowlist); anything higher crunches that many
// of the year's busiest players instead, and ALL_PLAYERS crunches everyone.
const ALL_PLAYERS = -1
// false keeps the original behaviour (the configured allowlist).
const serverWrappedAllServers = ref(false)
const playerWrappedTopPlayers = ref(0)
const neo4jSyncFromDate = ref('')
const neo4jBackfillFromDate = ref('2026-01-01')
const neo4jEnabled = ref(false)
const neo4jChecked = ref(false)
const neo4jStatus = ref<{
  appliedCount: number
  pendingCount: number
  isUpToDate: boolean
  appliedMigrations: string[]
  pendingMigrations: string[]
} | null>(null)

onMounted(async () => {
  try {
    neo4jStatus.value = await adminJobsService.getNeo4jMigrationStatus()
    neo4jEnabled.value = true
  } catch {
    neo4jEnabled.value = false
  } finally {
    neo4jChecked.value = true
  }
})

async function runJob(jobKey: string, _isBlocking: boolean) {
  jobError.value = null
  jobSuccess.value = null
  jobRunning.value = jobKey

  let fn: () => Promise<{ message?: string; error?: string }>
  switch (jobKey) {
    case 'neo4j-sync':
      fn = () => adminJobsService.triggerNeo4jSync(neo4jSyncFromDate.value || undefined)
      break
    case 'daily-aggregate-refresh':
      fn = adminJobsService.triggerDailyAggregateRefresh
      break
    case 'weekly-cleanup':
      fn = adminJobsService.triggerWeeklyCleanup
      break
    case 'aggregate-backfill-tier':
      fn = () => adminJobsService.triggerAggregateBackfillTier(aggregateBackfillTier.value)
      break
    case 'aggregate-backfill':
      fn = adminJobsService.triggerAggregateBackfill
      break
    case 'server-map-stats-backfill':
      fn = adminJobsService.triggerServerMapStatsBackfill
      break
    case 'map-hourly-patterns-backfill':
      fn = adminJobsService.triggerMapHourlyPatternsBackfill
      break
    case 'run-all':
      fn = adminJobsService.triggerRunAll
      break
    case 'server-wrapped-crunch':
      fn = () => adminJobsService.triggerServerWrappedCrunch(serverWrappedAllServers.value)
      break
    case 'player-wrapped-crunch':
      fn = () => adminJobsService.triggerPlayerWrappedCrunch(
        playerWrappedTopPlayers.value,
        playerWrappedTopPlayers.value === ALL_PLAYERS,
      )
      break
    case 'profile-wrapped-crunch':
      fn = adminJobsService.triggerProfileWrappedCrunch
      break
    case 'community-detection':
      fn = adminJobsService.triggerCommunityDetection
      break
    case 'neo4j-relationships-backfill':
      fn = () => adminJobsService.triggerNeo4jRelationshipsBackfill(neo4jBackfillFromDate.value)
      break
    default:
      jobRunning.value = null
      return
  }
  try {
    const res = await fn()
    jobSuccess.value = res.message ?? (_isBlocking ? 'Done.' : 'Started. Check logs.')
  } catch (e) {
    jobError.value = e instanceof Error ? e.message : 'Job failed'
  } finally {
    jobRunning.value = null
  }
}
</script>

<style scoped>
.mm-admin-cron__body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 18px 18px;
}

.mm-admin-cron__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}

.mm-admin-cron__item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 0;
  border-bottom: 1px solid var(--mm-rule);
}

.mm-admin-cron__item:last-child {
  border-bottom: 0;
}

.mm-admin-cron__item--priority {
  background: rgba(125, 136, 73, 0.08);
  margin: 0 -18px;
  padding: 12px 18px;
}

.mm-admin-cron__item--neo4j {
  border-left: 2px solid var(--mm-accent);
  padding-left: 12px;
  margin-left: -14px;
}

.mm-admin-cron__item--disabled {
  opacity: 0.55;
}

.mm-admin-cron__item--disabled .mm-admin-cron__name {
  text-decoration: line-through;
}

.mm-admin-cron__body-text {
  flex: 1 1 16rem;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.mm-admin-cron__name {
  font-family: var(--mm-font-display);
  font-size: 13px;
  font-weight: 500;
  color: var(--mm-ink);
}

.mm-admin-cron__desc {
  font-size: 12px;
  color: var(--mm-ink-muted);
  line-height: 1.5;
}

.mm-admin-cron__desc strong {
  color: var(--mm-ink);
  font-weight: 500;
}

.mm-admin-cron__neo4j-status {
  font-family: var(--mm-font-mono);
  font-size: 10.5px;
  color: var(--mm-ink-faint);
  margin-left: 8px;
}

.mm-admin-cron__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.mm-admin-cron__select {
  padding: 5px 24px 5px 10px;
  font-size: 12px;
  background-position: calc(100% - 14px) 50%, calc(100% - 9px) 50%;
  width: auto;
}
</style>
