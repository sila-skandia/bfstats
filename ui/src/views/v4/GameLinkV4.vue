<script setup lang="ts">
// /link: BF1942 Remastered asks to connect to the visitor's account
// (features/game-sign-in). The game shows a code and opens this page with it
// (?code=BCDF-GHJK); a player can also type it. Signed out, the visitor goes
// through the normal sign-in and comes back. Nothing is connected without the
// click on Connect; the game then picks its token up by itself.
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAuth } from '@/composables/useAuth'
import { GameLinkError, gameLinkService, type GameLinkInfo } from '@/services/gameLinkService'
import { normalizeUserCode } from '@/utils/gameLink'
import { decodePlayerName } from '@/utils/playerName'
import '@/styles/modern-minimal.css'

const route = useRoute()
const router = useRouter()
const { isAuthenticated, user } = useAuth()

const typed = ref(typeof route.query.code === 'string' ? route.query.code : '')
const code = computed(() => normalizeUserCode(typed.value))

const info = ref<GameLinkInfo | null>(null)
const loading = ref(false)
const busy = ref(false)
const error = ref<string | null>(null)
const done = ref<'connected' | 'declined' | null>(null)

const accountName = computed(() => (user.value?.name ? decodePlayerName(user.value.name) : 'your account'))

function toSignIn() {
  router.replace({ path: '/auth/login', query: { returnTo: route.fullPath } })
}

/** apiClient's own errors, or a 401: the site's sign-in lapsed. */
function lapsed(e: unknown): boolean {
  return e instanceof GameLinkError ? e.status === 401
    : e instanceof Error && /Authentication required|Session expired/.test(e.message)
}

async function look() {
  info.value = null
  error.value = null
  if (!code.value) return
  loading.value = true
  try {
    info.value = await gameLinkService.info(code.value)
  } catch (e) {
    if (lapsed(e)) return toSignIn()
    error.value = e instanceof Error ? e.message : 'Could not find that code.'
  } finally {
    loading.value = false
  }
}

async function decide(approve: boolean) {
  if (!info.value || busy.value) return
  busy.value = true
  error.value = null
  try {
    if (approve) await gameLinkService.approve(info.value.userCode)
    else await gameLinkService.deny(info.value.userCode)
    done.value = approve ? 'connected' : 'declined'
  } catch (e) {
    if (lapsed(e)) return toSignIn()
    error.value = e instanceof Error ? e.message : 'Could not connect the game.'
  } finally {
    busy.value = false
  }
}

function submitTyped() {
  if (!code.value) {
    error.value = 'That is not a code from the game. It looks like BCDF-GHJK.'
    return
  }
  router.replace({ path: '/link', query: { code: code.value } })
  look()
}

onMounted(() => {
  if (!isAuthenticated.value) return toSignIn()
  if (code.value) look()
})

watch(isAuthenticated, (now) => { if (!now) toSignIn() })
</script>

<template>
  <div class="mm mm-gamelink">
    <main class="mm-gamelink__panel" data-testid="game-link">
      <div class="mm-eyebrow mm-eyebrow--strong">Connect a game</div>

      <template v-if="!isAuthenticated">
        <p class="mm-gamelink__note">Taking you to sign in…</p>
      </template>

      <template v-else-if="done">
        <h1 class="mm-gamelink__title">
          {{ done === 'connected' ? 'Connected' : 'Not connected' }}
        </h1>
        <p class="mm-gamelink__note" role="status" data-testid="game-link-done">
          {{ done === 'connected'
            ? `BF1942 Remastered on ${info?.device} is now signed in as ${accountName}. Go back to the game: it finishes by itself. You can close this tab.`
            : 'The game was told. You can close this tab.' }}
        </p>
        <RouterLink to="/v4/dashboard?tab=apps" class="mm-btn">See connected games</RouterLink>
      </template>

      <template v-else-if="info">
        <h1 class="mm-gamelink__title">
          Connect <span class="mm-gamelink__app">BF1942 Remastered</span>
          on <span class="mm-gamelink__device" data-testid="game-link-device">{{ info.device }}</span>
          to your account?
        </h1>
        <p class="mm-gamelink__as">Signed in as <strong>{{ accountName }}</strong></p>

        <div class="mm-gamelink__code" aria-label="The code the game shows" data-testid="game-link-code">{{ info.userCode }}</div>
        <p class="mm-gamelink__note">Check that the game shows this same code. If it does not, or you did not start this, choose Cancel.</p>

        <section class="mm-gamelink__grants" aria-label="What the game can do">
          <div class="mm-gamelink__label">The game will be able to</div>
          <ul>
            <li>share recordings to the replay feed when you choose</li>
            <li>see your account's public name</li>
            <li>read your linked player names</li>
            <li>link player names you create in the game to your account</li>
            <li>automatically send multiplayer recordings for stats extraction</li>
          </ul>
        </section>
        <p class="mm-gamelink__note">
          Stats uploads do not publish your recording. The server keeps extracted gameplay data, not the recording file.
        </p>
        <p class="mm-gamelink__note">
          Derived player and round statistics are public. Recording files and uploader identity are not exposed.
        </p>
        <p class="mm-gamelink__note">
          It cannot see your email or password or change anything else. It stays connected until you
          sign out in the game or remove it here under Dashboard, Signed-in apps.
        </p>

        <p v-if="error" class="mm-gamelink__reason" role="alert">{{ error }}</p>

        <div class="mm-gamelink__actions">
          <button type="button" class="mm-btn" :disabled="busy" data-testid="game-link-deny" @click="decide(false)">Cancel</button>
          <button type="button" class="mm-btn mm-btn--accent" :disabled="busy" data-testid="game-link-approve" @click="decide(true)">
            {{ busy ? 'Connecting…' : 'Connect' }}
          </button>
        </div>
      </template>

      <template v-else>
        <h1 class="mm-gamelink__title">Enter the code the game shows</h1>
        <form class="mm-gamelink__form" @submit.prevent="submitTyped">
          <input
            v-model="typed"
            class="mm-gamelink__input"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            maxlength="12"
            placeholder="BCDF-GHJK"
            aria-label="Code"
            data-testid="game-link-input"
          >
          <button type="submit" class="mm-btn mm-btn--accent" :disabled="loading">{{ loading ? 'Checking…' : 'Continue' }}</button>
        </form>
        <p v-if="error" class="mm-gamelink__reason" role="alert" data-testid="game-link-error">{{ error }}</p>
        <p class="mm-gamelink__note">In BF1942 Remastered, choose SIGN IN in the menu. It shows a code and opens this page.</p>
      </template>
    </main>
  </div>
</template>

<style scoped>
.mm-gamelink {
  min-height: 100vh;
  background: var(--mm-bg);
  display: grid;
  place-items: center;
  padding: 32px 16px;
}
.mm-gamelink__panel {
  max-width: 460px;
  width: 100%;
  border: 1px solid var(--mm-rule);
  border-top: 2px solid var(--mm-accent);
  border-radius: 2px;
  padding: 32px;
  background: var(--mm-bg-soft);
  display: flex;
  flex-direction: column;
  gap: 16px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.35);
}
.mm-gamelink__title {
  margin: 0;
  font-family: var(--mm-font-display);
  font-size: 22px;
  font-weight: 500;
  line-height: 1.35;
  color: var(--mm-ink);
  overflow-wrap: anywhere;
}
.mm-gamelink__app { color: var(--mm-accent-soft); }
.mm-gamelink__device {
  font-family: var(--mm-font-mono);
  font-size: 0.85em;
  color: var(--mm-ink);
  background: var(--mm-bg);
  border: 1px solid var(--mm-rule-strong);
  border-radius: 2px;
  padding: 1px 6px;
}
.mm-gamelink__as { margin: 0; font-size: 13px; color: var(--mm-ink-muted); }
.mm-gamelink__as strong { color: var(--mm-ink); font-weight: 500; }
.mm-gamelink__code {
  font-family: var(--mm-font-mono);
  font-size: 30px;
  letter-spacing: 0.18em;
  text-align: center;
  color: var(--mm-ink);
  background: var(--mm-bg);
  border: 1px solid var(--mm-rule-strong);
  border-radius: 2px;
  padding: 12px;
}
.mm-gamelink__grants {
  border: 1px solid var(--mm-rule);
  border-left: 2px solid var(--mm-accent);
  background: var(--mm-bg);
  border-radius: 2px;
  padding: 12px 14px;
}
.mm-gamelink__label {
  font-family: var(--mm-font-mono);
  font-size: 10.5px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--mm-ink-soft);
  margin-bottom: 6px;
}
.mm-gamelink__grants ul { margin: 0; padding-left: 18px; color: var(--mm-ink); font-size: 14px; line-height: 1.7; }
.mm-gamelink__note { margin: 0; font-size: 13px; line-height: 1.55; color: var(--mm-ink-muted); }
.mm-gamelink__reason {
  margin: 0;
  border-left: 2px solid var(--mm-danger);
  background: var(--mm-bg-mute);
  color: var(--mm-danger);
  padding: 8px 12px;
  font-size: 13px;
}
.mm-gamelink__form { display: flex; gap: 10px; }
.mm-gamelink__input {
  flex: 1;
  min-width: 0;
  font-family: var(--mm-font-mono);
  font-size: 18px;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--mm-ink);
  background: var(--mm-bg);
  border: 1px solid var(--mm-rule-strong);
  border-radius: 2px;
  padding: 8px 10px;
}
.mm-gamelink__actions { display: flex; justify-content: flex-end; gap: 12px; margin-top: 4px; }
.mm-gamelink__actions .mm-btn:disabled { opacity: 0.5; cursor: default; }
.mm-gamelink__panel > .mm-btn { align-self: flex-start; }

@media (max-width: 480px) {
  .mm-gamelink { padding: 16px; place-items: start center; }
  .mm-gamelink__panel { padding: 24px 18px; }
  .mm-gamelink__actions { flex-direction: column-reverse; }
  .mm-gamelink__actions .mm-btn { width: 100%; text-align: center; }
  .mm-gamelink__form { flex-direction: column; }
}
</style>
