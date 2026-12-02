<script setup lang="ts">
/**
 * The Wrapped advert (features/wrapped-advert): a Christmas-at-the-front banner for the
 * player's year in review, and a slimmer one beneath it for Server Wrapped. Shown on the
 * landing page, a player's page and a server's page during the season, and gone after it.
 *
 * On a player's page it links straight to that player's Wrapped. Anywhere else the visitor
 * is nobody in particular, so it asks for a player name and takes them to theirs.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { decodePlayerName, decodeServerName } from '@/utils/playerName'
import {
  WRAPPED_ADVERT_YEAR,
  fetchWrappedServers,
  isWrappedSeason,
  useWrappedAdvertDismissal,
  type WrappedServer,
} from '@/composables/useWrappedAdvert'
import santaLogo from '@/assets/wrapped/logo-santa.webp'
import santaLogo2x from '@/assets/wrapped/logo-santa@2x.webp'
import backdrop from '@/assets/wrapped/advert-backdrop.webp'
import backdropSmall from '@/assets/wrapped/advert-backdrop-sm.webp'

const props = defineProps<{
  context: 'landing' | 'player' | 'server'
  /** Raw (stored) player name, on a player's page. */
  playerName?: string
  /** On a server's page: its guid once known, and its raw name. */
  serverGuid?: string
  serverName?: string
}>()

const router = useRouter()
const year = WRAPPED_ADVERT_YEAR
const inSeason = isWrappedSeason()
const { dismissed, dismiss } = useWrappedAdvertDismissal()
const visible = computed(() => inSeason && !dismissed.value)

const playerWrappedTo = (name: string) => ({
  name: 'v4-player-wrapped-global',
  params: { playerName: name, year: String(year) },
})
const serverWrappedTo = (name: string) => ({
  name: 'v4-server-wrapped',
  params: { serverName: name, year: String(year) },
})

// ---- Server Wrapped: only some servers have one ----------------------------------------
const wrappedServers = ref<WrappedServer[]>([])
onMounted(async () => {
  if (!visible.value) return
  wrappedServers.value = await fetchWrappedServers()
})

/**
 * On a server's page: this server, when it has a Wrapped. Elsewhere: the featured few. An
 * all-servers crunch gives dozens of servers a Wrapped, far too many to list by name.
 */
const serverLinks = computed<WrappedServer[]>(() => {
  if (props.context !== 'server') return wrappedServers.value.filter(s => s.featured)
  return wrappedServers.value.filter(s => s.serverGuid === props.serverGuid)
})

// ---- "Find your Wrapped": a name box with suggestions ----------------------------------
interface PlayerHit {
  playerName: string
}
const query = ref('')
const hits = ref<PlayerHit[]>([])
const activeHit = ref(-1)
const open = ref(false)
let timer: ReturnType<typeof setTimeout> | null = null
let abort: AbortController | null = null

const search = async (q: string) => {
  abort?.abort()
  abort = new AbortController()
  const { signal } = abort
  try {
    const res = await fetch(`/stats/Players/search?query=${encodeURIComponent(q)}&pageSize=5`, { signal })
    const body = res.ok ? await res.json() : { items: [] }
    if (signal.aborted) return
    hits.value = body.items ?? []
    activeHit.value = -1
    open.value = hits.value.length > 0
  } catch {
    if (!signal.aborted) hits.value = []
  }
}

const onInput = () => {
  if (timer) clearTimeout(timer)
  const q = query.value.trim()
  if (q.length < 2) {
    abort?.abort()
    hits.value = []
    open.value = false
    return
  }
  timer = setTimeout(() => search(q), 180)
}

const moveHit = (step: number) => {
  if (!hits.value.length) return
  open.value = true
  activeHit.value = (activeHit.value + step + hits.value.length) % hits.value.length
}

const go = (name: string) => {
  open.value = false
  router.push(playerWrappedTo(name))
}

const submit = () => {
  const typed = query.value.trim()
  if (!typed) return
  // Names are stored case-sensitively, so prefer what the search knows over what was typed.
  const picked = hits.value[activeHit.value]
  const exact = hits.value.find(h => h.playerName.toLowerCase() === typed.toLowerCase())
  go((picked ?? exact ?? hits.value[0])?.playerName ?? typed)
}

// Let a click on a suggestion land before the list closes.
const closeSoon = () => setTimeout(() => (open.value = false), 150)

onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
  abort?.abort()
})

const bulbs = 22
</script>

<template>
  <section
    v-if="visible"
    class="mm-wrap-ad"
    :class="`mm-wrap-ad--${context}`"
    data-testid="wrapped-banner"
    :aria-label="`Wrapped ${year}`"
  >
    <!-- Player Wrapped -->
    <div class="mm-wrap-ad__main">
      <div class="mm-wrap-ad__art" aria-hidden="true">
        <picture>
          <source media="(max-width: 720px)" :srcset="backdropSmall" />
          <img :src="backdrop" alt="" class="mm-wrap-ad__backdrop" width="1600" height="512" decoding="async" />
        </picture>
        <div class="mm-wrap-ad__shade" />
        <div class="mm-wrap-ad__snow mm-wrap-ad__snow--far" />
        <div class="mm-wrap-ad__snow mm-wrap-ad__snow--near" />
        <div class="mm-wrap-ad__lights">
          <span v-for="n in bulbs" :key="n" class="mm-wrap-ad__bulb" :style="{ '--i': n }" />
        </div>
      </div>

      <img
        class="mm-wrap-ad__logo"
        :src="santaLogo"
        :srcset="`${santaLogo} 1x, ${santaLogo2x} 2x`"
        alt=""
        width="145"
        height="160"
        decoding="async"
      />

      <div class="mm-wrap-ad__copy">
        <p class="mm-wrap-ad__kicker">
          <span class="mm-wrap-ad__tag">New</span>
          Wrapped {{ year }}
          <span class="mm-wrap-ad__kicker-more"><span class="mm-wrap-ad__kicker-sep">/</span> Season's greetings from the front</span>
        </p>
        <h2 v-if="context === 'player' && playerName" class="mm-wrap-ad__title" data-testid="wrapped-banner-title">
          <span class="mm-wrap-ad__name">{{ decodePlayerName(playerName) }}</span>'s {{ year }}, unwrapped
        </h2>
        <h2 v-else class="mm-wrap-ad__title" data-testid="wrapped-banner-title">
          Your {{ year }} at the front, <span class="mm-wrap-ad__gold">unwrapped</span>
        </h2>
        <p class="mm-wrap-ad__sub">
          Kills, rivals, best rounds, favourite maps and the squad that fought alongside.
          <span v-if="context !== 'player'" class="mm-wrap-ad__sub-more">Every player who fought this year has one.</span>
        </p>
      </div>

      <div class="mm-wrap-ad__action">
        <router-link
          v-if="context === 'player' && playerName"
          :to="playerWrappedTo(playerName)"
          class="mm-wrap-ad__cta"
          data-testid="wrapped-banner-player-link"
        >
          Open the Wrapped
          <i class="pi pi-arrow-right" aria-hidden="true" />
        </router-link>

        <form v-else class="mm-wrap-ad__find" role="search" @submit.prevent="submit">
          <div class="mm-wrap-ad__field">
            <input
              v-model="query"
              class="mm-wrap-ad__input"
              type="text"
              name="wrapped-player"
              placeholder="Your player name"
              aria-label="Your player name"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              data-testid="wrapped-banner-input"
              @input="onInput"
              @focus="open = hits.length > 0"
              @blur="closeSoon"
              @keydown.down.prevent="moveHit(1)"
              @keydown.up.prevent="moveHit(-1)"
              @keydown.esc="open = false"
            />
            <ul v-if="open" class="mm-wrap-ad__hits" data-testid="wrapped-banner-hits">
              <li v-for="(hit, i) in hits" :key="hit.playerName">
                <button
                  type="button"
                  class="mm-wrap-ad__hit"
                  :class="{ 'mm-wrap-ad__hit--active': i === activeHit }"
                  @mousedown.prevent="go(hit.playerName)"
                >
                  {{ decodePlayerName(hit.playerName) }}
                </button>
              </li>
            </ul>
          </div>
          <button type="submit" class="mm-wrap-ad__cta" data-testid="wrapped-banner-submit">
            Unwrap my year
            <i class="pi pi-arrow-right" aria-hidden="true" />
          </button>
        </form>
      </div>

      <button
        type="button"
        class="mm-wrap-ad__dismiss"
        aria-label="Hide the Wrapped banners"
        title="Hide"
        data-testid="wrapped-banner-dismiss"
        @click="dismiss"
      >
        <i class="pi pi-times" aria-hidden="true" />
      </button>
    </div>

    <!-- Server Wrapped, where a server has one -->
    <div v-if="serverLinks.length" class="mm-wrap-ad__server" data-testid="wrapped-banner-server">
      <span class="mm-wrap-ad__server-mark" aria-hidden="true">
        <i class="pi pi-star-fill" />
      </span>
      <p class="mm-wrap-ad__server-copy">
        <strong class="mm-wrap-ad__server-title">Server Wrapped {{ year }}</strong>
        <span v-if="context === 'server'">
          This server's year in review: its busiest hours, the map rotation, honours, dishonours and the closest battles.
        </span>
        <span v-else>
          A year in review for the servers too: busiest hours, map rotation, honours and the closest battles.
        </span>
      </p>
      <div class="mm-wrap-ad__server-links">
        <router-link
          v-for="s in serverLinks"
          :key="s.serverGuid"
          :to="serverWrappedTo(s.serverName)"
          class="mm-wrap-ad__server-link"
          data-testid="wrapped-banner-server-link"
        >
          {{ context === 'server' ? 'Open Server Wrapped' : decodeServerName(s.serverName) }}
          <i class="pi pi-arrow-right" aria-hidden="true" />
        </router-link>
      </div>
    </div>
  </section>
</template>

<style scoped>
.mm-wrap-ad {
  --wrap-red: var(--mm-festive-red);
  --wrap-red-deep: var(--mm-festive-red-deep);
  --wrap-gold: var(--mm-festive-gold);
  --wrap-pine: var(--mm-festive-pine);
  --wrap-snow: var(--mm-festive-snow);
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0 0 18px;
  font-family: var(--mm-font-display);
}

/* ---- the main banner ------------------------------------------------------------------ */
.mm-wrap-ad__main {
  position: relative;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px 22px;
  min-height: 132px;
  padding: 22px 52px 18px 20px;
  border: 1px solid color-mix(in srgb, var(--wrap-gold) 45%, transparent);
  background: var(--mm-festive-night);
  color: var(--wrap-snow);
  box-shadow:
    0 0 0 1px color-mix(in srgb, var(--mm-festive-shadow) 60%, transparent),
    0 10px 34px -14px color-mix(in srgb, var(--wrap-red) 70%, transparent);
  animation: mm-wrap-ad-glow 5s ease-in-out infinite;
}

/* A wrapping-ribbon edge along the top. */
.mm-wrap-ad__main::before {
  content: '';
  position: absolute;
  inset: -1px -1px auto;
  height: 4px;
  z-index: 3;
  background: repeating-linear-gradient(
    -45deg,
    var(--wrap-red) 0 12px,
    var(--wrap-snow) 12px 18px,
    var(--wrap-pine) 18px 30px,
    var(--wrap-snow) 30px 36px
  );
}

.mm-wrap-ad__art {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
}

.mm-wrap-ad__backdrop {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: 78% 52%;
}

/* Keeps the copy readable on the left and lets the lit tank show on the right. */
.mm-wrap-ad__shade {
  position: absolute;
  inset: 0;
  background:
    linear-gradient(90deg, color-mix(in srgb, var(--mm-festive-night) 92%, transparent) 0%, color-mix(in srgb, var(--mm-festive-night) 78%, transparent) 38%, color-mix(in srgb, var(--mm-festive-night) 18%, transparent) 72%, color-mix(in srgb, var(--mm-festive-night) 5%, transparent) 100%),
    linear-gradient(0deg, color-mix(in srgb, var(--mm-festive-night) 55%, transparent), transparent 45%);
}

.mm-wrap-ad__snow {
  position: absolute;
  inset: -200px 0 0;
  background-repeat: repeat;
  will-change: transform;
}

.mm-wrap-ad__snow--far {
  background-image:
    radial-gradient(1.2px 1.2px at 20px 30px, color-mix(in srgb, var(--mm-festive-snow) 70%, transparent) 50%, transparent 51%),
    radial-gradient(1px 1px at 90px 120px, color-mix(in srgb, var(--mm-festive-snow) 55%, transparent) 50%, transparent 51%),
    radial-gradient(1.4px 1.4px at 150px 70px, color-mix(in srgb, var(--mm-festive-snow) 60%, transparent) 50%, transparent 51%),
    radial-gradient(1px 1px at 60px 170px, color-mix(in srgb, var(--mm-festive-snow) 50%, transparent) 50%, transparent 51%);
  background-size: 200px 200px;
  animation: mm-wrap-ad-snow 14s linear infinite;
}

.mm-wrap-ad__snow--near {
  background-image:
    radial-gradient(2.4px 2.4px at 40px 60px, color-mix(in srgb, var(--mm-festive-snow) 90%, transparent) 50%, transparent 51%),
    radial-gradient(2px 2px at 130px 20px, color-mix(in srgb, var(--mm-festive-snow) 80%, transparent) 50%, transparent 51%),
    radial-gradient(2.8px 2.8px at 100px 150px, color-mix(in srgb, var(--mm-festive-snow) 85%, transparent) 50%, transparent 51%);
  background-size: 200px 200px;
  animation: mm-wrap-ad-snow 7s linear infinite;
}

/* Fairy lights strung under the ribbon. */
.mm-wrap-ad__lights {
  position: absolute;
  inset: 4px 0 auto;
  display: flex;
  justify-content: space-around;
  height: 18px;
  border-top: 1px solid color-mix(in srgb, var(--mm-festive-shadow) 70%, transparent);
}

.mm-wrap-ad__bulb {
  --hue: var(--wrap-gold);
  width: 6px;
  height: 9px;
  margin-top: calc(2px + 3px * sin(var(--i) * 0.9rad));
  border-radius: 50% 50% 50% 50% / 40% 40% 60% 60%;
  background: var(--hue);
  box-shadow: 0 0 9px 2px color-mix(in srgb, var(--hue) 75%, transparent);
  animation: mm-wrap-ad-twinkle 2.4s ease-in-out infinite;
  animation-delay: calc(var(--i) * -0.37s);
}
.mm-wrap-ad__bulb:nth-child(3n + 1) { --hue: var(--mm-festive-bulb-red); }
.mm-wrap-ad__bulb:nth-child(3n + 2) { --hue: var(--mm-festive-bulb-green); }

.mm-wrap-ad__logo {
  position: relative;
  z-index: 1;
  width: auto;
  height: 112px;
  margin-top: 6px;
  filter: drop-shadow(0 6px 14px color-mix(in srgb, var(--mm-festive-shadow) 70%, transparent));
  animation: mm-wrap-ad-bob 4.5s ease-in-out infinite;
}

.mm-wrap-ad__copy {
  position: relative;
  z-index: 1;
  min-width: 0;
  padding-top: 8px;
}

.mm-wrap-ad__kicker {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  margin: 0 0 6px;
  font-family: var(--mm-font-mono);
  font-size: 11px;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: color-mix(in srgb, var(--wrap-snow) 78%, transparent);
}

.mm-wrap-ad__kicker-sep { color: var(--wrap-red); }

.mm-wrap-ad__tag {
  padding: 2px 7px;
  background: var(--wrap-red);
  color: var(--mm-ink);
  font-weight: 700;
  letter-spacing: 0.12em;
  animation: mm-wrap-ad-pulse 2s ease-in-out infinite;
}

.mm-wrap-ad__title {
  margin: 0;
  font-size: clamp(20px, 2.3vw, 30px);
  font-weight: 700;
  line-height: 1.12;
  letter-spacing: -0.01em;
  color: var(--mm-ink);
  text-shadow: 0 2px 12px color-mix(in srgb, var(--mm-festive-shadow) 80%, transparent);
  overflow-wrap: anywhere;
}

.mm-wrap-ad__gold,
.mm-wrap-ad__name { color: var(--wrap-gold); }

.mm-wrap-ad__sub {
  margin: 6px 0 0;
  max-width: 62ch;
  font-size: 13.5px;
  line-height: 1.45;
  color: color-mix(in srgb, var(--wrap-snow) 84%, transparent);
  text-shadow: 0 1px 6px color-mix(in srgb, var(--mm-festive-shadow) 90%, transparent);
}

.mm-wrap-ad__action {
  position: relative;
  z-index: 2;
  padding-top: 8px;
}

.mm-wrap-ad__find {
  display: flex;
  align-items: stretch;
  gap: 8px;
}

.mm-wrap-ad__field { position: relative; }

.mm-wrap-ad__input {
  width: 210px;
  height: 100%;
  min-height: 42px;
  padding: 0 12px;
  border: 1px solid color-mix(in srgb, var(--wrap-snow) 45%, transparent);
  background: color-mix(in srgb, var(--mm-festive-night) 82%, transparent);
  color: var(--mm-ink);
  font: inherit;
  font-size: 14px;
  outline: none;
}
.mm-wrap-ad__input::placeholder { color: color-mix(in srgb, var(--wrap-snow) 55%, transparent); }
.mm-wrap-ad__input:focus {
  border-color: var(--wrap-gold);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--wrap-gold) 35%, transparent);
}

.mm-wrap-ad__hits {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  z-index: 20;
  margin: 0;
  padding: 4px;
  list-style: none;
  border: 1px solid var(--mm-rule-strong);
  background: var(--mm-bg-soft);
  box-shadow: 0 12px 28px color-mix(in srgb, var(--mm-festive-shadow) 60%, transparent);
}

.mm-wrap-ad__hit {
  display: block;
  width: 100%;
  padding: 7px 9px;
  border: 0;
  background: transparent;
  color: var(--mm-ink);
  font: inherit;
  font-size: 13px;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}
.mm-wrap-ad__hit:hover,
.mm-wrap-ad__hit--active {
  background: var(--mm-bg-mute);
  color: var(--wrap-gold);
}

.mm-wrap-ad__cta {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  min-height: 42px;
  padding: 0 18px;
  border: 1px solid color-mix(in srgb, var(--wrap-gold) 70%, transparent);
  background: linear-gradient(180deg, var(--wrap-red), var(--wrap-red-deep));
  color: var(--mm-ink);
  font: inherit;
  font-size: 14px;
  font-weight: 700;
  letter-spacing: 0.02em;
  white-space: nowrap;
  text-decoration: none;
  cursor: pointer;
  box-shadow: 0 6px 18px -6px color-mix(in srgb, var(--mm-festive-red) 90%, transparent);
  transition: transform 0.15s ease, filter 0.15s ease;
}
.mm-wrap-ad__cta:hover {
  color: var(--mm-ink);
  filter: brightness(1.15);
  transform: translateY(-1px);
}
.mm-wrap-ad__cta .pi { font-size: 12px; transition: transform 0.15s ease; }
.mm-wrap-ad__cta:hover .pi { transform: translateX(3px); }

.mm-wrap-ad__dismiss {
  position: absolute;
  top: 26px;
  right: 10px;
  z-index: 3;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border: 0;
  background: color-mix(in srgb, var(--mm-festive-night) 55%, transparent);
  color: color-mix(in srgb, var(--wrap-snow) 70%, transparent);
  cursor: pointer;
}
.mm-wrap-ad__dismiss:hover { color: var(--mm-ink); background: color-mix(in srgb, var(--mm-festive-night) 90%, transparent); }
.mm-wrap-ad__dismiss .pi { font-size: 11px; }

/* ---- the Server Wrapped strip ---------------------------------------------------------- */
.mm-wrap-ad__server {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 16px;
  padding: 11px 16px;
  border: 1px solid color-mix(in srgb, var(--wrap-pine) 80%, var(--wrap-gold));
  border-left: 4px solid var(--wrap-red);
  background:
    linear-gradient(90deg, color-mix(in srgb, var(--wrap-pine) 70%, transparent), transparent 70%),
    var(--mm-bg-soft);
  color: var(--mm-ink);
}

.mm-wrap-ad__server-mark {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: 50%;
  background: var(--wrap-red);
  color: var(--wrap-gold);
  font-size: 13px;
  flex: none;
}

.mm-wrap-ad__server-copy {
  flex: 1 1 320px;
  margin: 0;
  font-size: 13px;
  line-height: 1.45;
  color: var(--mm-ink-soft);
}

.mm-wrap-ad__server-title {
  display: block;
  font-family: var(--mm-font-mono);
  font-size: 11px;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--wrap-gold);
}

.mm-wrap-ad__server-links {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.mm-wrap-ad__server-link {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
  padding: 7px 12px;
  border: 1px solid color-mix(in srgb, var(--wrap-gold) 55%, transparent);
  color: var(--wrap-snow);
  font-size: 13px;
  font-weight: 600;
  text-decoration: none;
  transition: background 0.15s ease, color 0.15s ease;
}
.mm-wrap-ad__server-link:hover {
  background: var(--wrap-gold);
  color: var(--mm-festive-gold-ink);
}
.mm-wrap-ad__server-link .pi { font-size: 11px; }

/* ---- small screens --------------------------------------------------------------------- */
@media (max-width: 900px) {
  .mm-wrap-ad__main {
    grid-template-columns: auto minmax(0, 1fr);
    padding: 26px 40px 16px 14px;
    gap: 6px 14px;
  }
  .mm-wrap-ad__logo { height: 84px; }
  .mm-wrap-ad__action { grid-column: 1 / -1; padding-top: 4px; }
  .mm-wrap-ad__find { flex-wrap: wrap; }
  .mm-wrap-ad__field { flex: 1 1 180px; }
  .mm-wrap-ad__input { width: 100%; }
  .mm-wrap-ad__shade {
    background: linear-gradient(90deg, color-mix(in srgb, var(--mm-festive-night) 90%, transparent) 0%, color-mix(in srgb, var(--mm-festive-night) 72%, transparent) 60%, color-mix(in srgb, var(--mm-festive-night) 40%, transparent) 100%);
  }
}

/* A phone gets the short version: the server table below is what the page is for. */
@media (max-width: 520px) {
  .mm-wrap-ad { margin-bottom: 14px; }
  .mm-wrap-ad__main { min-height: 0; padding: 24px 36px 14px 12px; }
  .mm-wrap-ad__logo { height: 64px; }
  .mm-wrap-ad__sub { font-size: 12.5px; }
  .mm-wrap-ad__kicker { font-size: 10px; letter-spacing: 0.1em; }
  .mm-wrap-ad__kicker-more,
  .mm-wrap-ad__sub-more,
  .mm-wrap-ad__server-mark { display: none; }
  .mm-wrap-ad__find { flex-wrap: nowrap; }
  .mm-wrap-ad__field { flex: 1 1 0; min-width: 0; }
  .mm-wrap-ad__cta { flex: none; padding: 0 12px; font-size: 13px; }
  .mm-wrap-ad--player .mm-wrap-ad__cta { width: 100%; justify-content: center; }
  .mm-wrap-ad__bulb:nth-child(2n) { display: none; }
  .mm-wrap-ad__server { padding: 9px 12px; gap: 8px; }
  .mm-wrap-ad__server-copy { flex-basis: 100%; font-size: 12.5px; }
  .mm-wrap-ad__server-link { padding: 6px 10px; font-size: 12.5px; }
}

@keyframes mm-wrap-ad-snow {
  to { transform: translate3d(0, 200px, 0); }
}
@keyframes mm-wrap-ad-twinkle {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
@keyframes mm-wrap-ad-bob {
  0%, 100% { transform: translateY(0) rotate(-2deg); }
  50% { transform: translateY(-4px) rotate(2deg); }
}
@keyframes mm-wrap-ad-pulse {
  0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--mm-festive-red) 70%, transparent); }
  50% { box-shadow: 0 0 0 6px color-mix(in srgb, var(--mm-festive-red) 0%, transparent); }
}
@keyframes mm-wrap-ad-glow {
  0%, 100% { border-color: color-mix(in srgb, var(--wrap-gold) 40%, transparent); }
  50% { border-color: color-mix(in srgb, var(--wrap-gold) 85%, transparent); }
}

@media (prefers-reduced-motion: reduce) {
  .mm-wrap-ad__main,
  .mm-wrap-ad__snow,
  .mm-wrap-ad__bulb,
  .mm-wrap-ad__logo,
  .mm-wrap-ad__tag { animation: none; }
}
</style>
