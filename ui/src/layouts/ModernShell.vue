<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import MmHeaderAuth from '@/components/v4/MmHeaderAuth.vue'
import MmSiteNoticeBanner from '@/components/v4/MmSiteNoticeBanner.vue'
import MmOmnisearchModal from '@/components/v4/MmOmnisearchModal.vue'
import { useAuth } from '@/composables/useAuth'
import { isNavigating } from '@/composables/useNavProgress'
import '../styles/modern-minimal.css'
import remasterMark from '@/assets/bf1942-mark.webp'
import arcadeHudIcon from '@/assets/arcade-hud-icon.webp'

const MmRadioCommoRose = defineAsyncComponent(() => import('@/components/v4/MmRadioCommoRose.vue'))

interface NavItem { label: string; to: string; key: string; admin?: boolean; notice?: boolean }
const baseNavItems: NavItem[] = [
  { label: 'Servers', to: '/v4/servers/bf1942', key: 'servers' },
  { label: 'Players', to: '/v4/players', key: 'players' },
  { label: 'Leaderboard', to: '/v4/leaderboard', key: 'leaderboard', notice: true },
  { label: 'Trivia', to: '/v4/arcade', key: 'arcade' },
  // Rounds is deliberately not a top-level destination — the round report is only
  // meaningful when you arrive at a specific round from a player's session list or
  // achievement. The /v4/rounds routes and every inbound link to them still work.
]

const { isSupport } = useAuth()
const navItems = computed<NavItem[]>(() => {
  const items = [...baseNavItems]
  if (isSupport.value) {
    items.push({ label: 'Admin', to: '/v4/admin/data', key: 'admin', admin: true })
  }
  return items
})

const NAV_NOTICE_KEY = 'bfstats:seen-nav-leaderboard'

const readLeaderboardNotice = () => {
  try {
    return localStorage.getItem(NAV_NOTICE_KEY) !== '1'
  } catch {
    return true
  }
}

const showLeaderboardNotice = ref(readLeaderboardNotice())

const dismissLeaderboardNotice = () => {
  if (!showLeaderboardNotice.value) return
  showLeaderboardNotice.value = false
  try {
    localStorage.setItem(NAV_NOTICE_KEY, '1')
  } catch {
    /* private mode */
  }
}

const route = useRoute()
const activeKey = computed(() => {
  const path = route.path
  if (path.startsWith('/admin') || path.startsWith('/v4/admin')) return 'admin'
  if (path.startsWith('/v4/servers')) return 'servers'
  if (path.startsWith('/v4/players')) return 'players'
  if (path.startsWith('/v4/leaderboard')) return 'leaderboard'
  if (path.startsWith('/v4/arcade')) return 'arcade'
  if (path.startsWith('/v4/rounds')) return 'rounds'
  if (path.startsWith('/battleview')) return 'battleview'
  return ''
})

watch(activeKey, (key) => {
  if (key === 'leaderboard') dismissLeaderboardNotice()
}, { immediate: true })

interface Crumb { label: string; to: string | null }

// Path segments that are URL structure but not meaningful breadcrumb steps.
// e.g. /v4/servers/detail/:name → drop "detail"; /v4/rounds/:id/report → drop "report"
const STRUCTURAL_SEGMENTS = new Set(['detail', 'report'])

// Map a cumulative segment path back to a clickable V4 destination. Returns
// null when the prefix has no landing of its own (just a path artefact).
const resolveCrumbTarget = (segs: string[]): string | null => {
  const path = '/v4/' + segs.join('/')
  // Section landings — the first segment alone
  if (segs.length === 1) {
    if (segs[0] === 'servers') return '/v4/servers/bf1942'
    if (segs[0] === 'players') return '/v4/players'
    if (segs[0] === 'leaderboard') return '/v4/leaderboard'
    if (segs[0] === 'arcade') return '/v4/arcade'
    if (segs[0] === 'rounds') return '/v4/rounds'
    // system-stats / map-popularity / communities are terminal-only; no
    // section landing exists, so the segment isn't linkable on its own.
    return null
  }
  // /v4/players/:name → player profile
  if (segs[0] === 'players' && segs.length === 2) return path
  // /v4/servers/detail/:name → server detail page
  if (segs[0] === 'servers' && segs[1] === 'detail' && segs.length === 3) return path
  return null
}

const crumbs = computed<Crumb[]>(() => {
  const raw = route.path.split('/').filter(Boolean)
  if (raw[0] === 'v4') raw.shift()
  if (raw.length === 0) return []

  // Build crumb candidates with each one's cumulative segment path. Skip
  // structural-only segments so we don't surface "detail" / "report" as
  // visible (non-clickable) noise in the breadcrumb.
  const candidates: { segs: string[]; label: string }[] = []
  const accum: string[] = []
  for (const seg of raw) {
    accum.push(seg)
    if (STRUCTURAL_SEGMENTS.has(seg)) continue
    let label = seg
    try { label = decodeURIComponent(seg) } catch { /* keep raw */ }
    if (label === 'arcade') label = 'trivia'
    // Humanise dashed section names ("map-popularity" → "map popularity").
    if (/^[a-z-]+$/.test(label) && label.includes('-')) {
      label = label.replace(/-/g, ' ')
    }
    candidates.push({ segs: [...accum], label })
  }

  // Last crumb is the current page — never a link.
  return candidates.map((c, idx) => ({
    label: c.label,
    to: idx === candidates.length - 1 ? null : resolveCrumbTarget(c.segs),
  }))
})

const clock = ref('00:00:00')
let timer: number | undefined
const updateClock = () => {
  const d = new Date()
  const h = String(d.getUTCHours()).padStart(2, '0')
  const m = String(d.getUTCMinutes()).padStart(2, '0')
  const s = String(d.getUTCSeconds()).padStart(2, '0')
  clock.value = `${h}:${m}:${s}`
}
onMounted(() => {
  updateClock()
  timer = window.setInterval(updateClock, 1000)
})
onUnmounted(() => {
  if (timer) window.clearInterval(timer)
})

const showOmnisearch = ref(false)
const showRadio = ref(false)

const openOmnisearch = () => {
  showOmnisearch.value = true
}

// Global ⌘K / Ctrl+K opens omnisearch, and 'r'/'R' or 'F8'/'F7' toggles BF1942 Radio Commo-Rose.
const onGlobalKeydown = (e: KeyboardEvent) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    showOmnisearch.value = true
    return
  }

  const target = e.target as HTMLElement | null
  const isInput = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  if (!isInput && (e.key === 'r' || e.key === 'R' || e.key === 'F8' || e.key === 'F7') && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault()
    showRadio.value = !showRadio.value
  }
}

onMounted(() => window.addEventListener('keydown', onGlobalKeydown))
onUnmounted(() => window.removeEventListener('keydown', onGlobalKeydown))
</script>

<template>
  <div class="mm mm-shell">
    <div class="mm-nav-progress" :class="{ 'mm-nav-progress--active': isNavigating }" aria-hidden="true" />
    <MmSiteNoticeBanner />
    <header class="mm-topbar">
      <router-link to="/v4/servers/bf1942" class="mm-brand">
        <img
          src="@/assets/clippy_my_boi.webp"
          alt="bfstats.io"
          class="mm-brand__sigil"
        />
        <span class="mm-brand__mark">
          <span class="mm-brand__name">bfstats.io</span>
          <span class="mm-brand__sub">Battlefield 1942 stats</span>
        </span>
      </router-link>

      <nav class="mm-nav" aria-label="Primary">
        <router-link
          v-for="item in navItems"
          :key="item.key"
          :to="item.to"
          class="mm-nav__link"
          :class="{
            'mm-nav__link--active': activeKey === item.key,
            'mm-nav__link--admin': item.admin,
            'mm-nav__link--new': item.notice && showLeaderboardNotice,
            'mm-nav__link--arcade': item.key === 'arcade',
          }"
          :aria-label="item.key === 'arcade' ? item.label : (item.notice && showLeaderboardNotice ? `${item.label}, new` : undefined)"
          :title="item.key === 'arcade' ? item.label : undefined"
        >
          <img
            v-if="item.key === 'arcade'"
            :src="arcadeHudIcon"
            alt="Trivia"
            class="mm-nav__arcade-icon"
            width="56"
            height="20"
            draggable="false"
          >
          <template v-else>
            {{ item.label }}
          </template>
          <span
            v-if="item.notice && showLeaderboardNotice"
            class="mm-nav__pip"
            aria-hidden="true"
          />
        </router-link>
      </nav>

      <router-link
        to="/battleview"
        class="mm-bv-cta mm-bv-cta--top"
        :class="{ 'mm-bv-cta--active': activeKey === 'battleview' }"
        title="Try BattleView, the 1942 3D recorder"
      >
        <span class="mm-bv-cta__dot" aria-hidden="true" />
        <span class="mm-bv-cta__label">Try BattleView</span>
        <span class="mm-bv-cta__sub">1942 3D recorder</span>
      </router-link>

      <button
        type="button"
        class="mm-search mm-search--trigger"
        title="Search players, servers, and pages (⌘K)"
        aria-label="Search players and servers"
        @click="openOmnisearch"
      >
        <svg class="mm-search__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <span class="mm-search__placeholder">Search players, servers…</span>
        <span class="mm-search__hint">⌘K</span>
      </button>

      <button
        type="button"
        class="mm-mobile-search-btn"
        title="Search players and servers"
        aria-label="Search"
        @click="openOmnisearch"
      >
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
      </button>

      <a class="mm-remaster-link" href="https://bf42remastered.com/" aria-label="BF42 Remastered">
        <img class="mm-remaster-link__tank" :src="remasterMark" width="36" height="36" alt="" />
        <span class="mm-remaster-link__title">
          BF42
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5">
            <path d="M2 10 10 2M3 2h7v7" />
          </svg>
          <span class="mm-remaster-link__sub">Remastered</span>
        </span>
      </a>

      <MmHeaderAuth />
    </header>

    <div class="mm-substrip">
      <div class="mm-crumbs" aria-label="Breadcrumb">
        <router-link to="/v4/servers/bf1942">overview</router-link>
        <template v-for="(c, i) in crumbs" :key="i">
          <span class="mm-crumbs__sep">/</span>
          <router-link v-if="c.to" :to="c.to">{{ c.label }}</router-link>
          <span v-else class="mm-crumbs__here">{{ c.label }}</span>
        </template>
      </div>
      <router-link
        to="/battleview"
        class="mm-bv-cta mm-bv-cta--strip"
        :class="{ 'mm-bv-cta--active': activeKey === 'battleview' }"
      >
        <span class="mm-bv-cta__dot" aria-hidden="true" />
        <span class="mm-bv-cta__label">Try BattleView</span>
        <span class="mm-bv-cta__sub">1942 3D recorder</span>
      </router-link>
      <div class="mm-clock">
        <span class="mm-clock__time">{{ clock }}</span>
        <span>UTC</span>
      </div>
    </div>

    <main>
      <router-view />
    </main>

    <footer class="mm-foot">
      <span>bfstats.io · Battlefield 1942 stats</span>
      <router-link to="/bf1942-servers" title="Battlefield 1942 servers people play on">
        BF1942 servers
      </router-link>
      <span>·</span>
      <router-link to="/system-stats" title="System Statistics">
        System Stats
      </router-link>
      <span>·</span>
      <button
        type="button"
        class="mm-foot__link-btn"
        title="BF1942 Radio Comms"
        @click="showRadio = true"
      >
        Radio (R / F8)
      </button>
      <span>·</span>
      <router-link to="/terms">Terms</router-link>
      <span>·</span>
      <router-link to="/privacy">Privacy</router-link>
    </footer>

    <MmOmnisearchModal v-model="showOmnisearch" />
    <MmRadioCommoRose v-model="showRadio" />
  </div>
</template>

<style scoped>
/* Try BattleView: the recorder install page, linked from every page. The top
   bar only has room for it from 1200px (narrower, it squeezes the nav until the
   Trivia icon collapses, and under 880px the nav wraps to its own scrolling
   row), so narrower screens get it in the breadcrumb strip in place of the
   clock. */
@media (min-width: 1200px) {
  .mm-topbar { grid-template-columns: auto 1fr auto auto auto auto; }
}

.mm-bv-cta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 11px;
  border: 1px solid color-mix(in srgb, var(--mm-accent) 55%, transparent);
  background: color-mix(in srgb, var(--mm-accent) 12%, transparent);
  border-radius: 999px;
  color: var(--mm-ink);
  white-space: nowrap;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.mm-bv-cta:hover,
.mm-bv-cta--active {
  color: var(--mm-ink);
  background: color-mix(in srgb, var(--mm-accent) 26%, transparent);
  border-color: var(--mm-accent-soft);
}

.mm-bv-cta__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--mm-danger);
  flex-shrink: 0;
  animation: mm-bv-rec 1.8s ease-in-out infinite;
}
@keyframes mm-bv-rec {
  0%, 100% { opacity: 1; box-shadow: 0 0 0 0 color-mix(in srgb, var(--mm-danger) 60%, transparent); }
  50% { opacity: 0.45; box-shadow: 0 0 0 3px transparent; }
}
@media (prefers-reduced-motion: reduce) {
  .mm-bv-cta__dot { animation: none; }
}

.mm-bv-cta__label {
  font-family: var(--mm-font-display);
  font-size: 12.5px;
  font-weight: 500;
}
.mm-bv-cta__sub {
  font-family: var(--mm-font-mono);
  font-size: 9.5px;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--mm-ink-muted);
}

.mm-bv-cta--strip { display: none; }

@media (max-width: 1339px) {
  .mm-bv-cta--top .mm-bv-cta__sub { display: none; }
}

@media (max-width: 1199px) {
  .mm-bv-cta--top { display: none; }
  .mm-bv-cta--strip {
    display: inline-flex;
    padding: 3px 9px;
    flex-shrink: 0;
  }
  .mm-substrip .mm-clock { display: none; }
  .mm-substrip { gap: 12px; }
  /* A long player name in the crumbs gives way to the link, not the page width. */
  .mm-crumbs {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
  }
}

@media (max-width: 420px) {
  .mm-bv-cta--strip .mm-bv-cta__sub { display: none; }
}

.mm-nav__link--arcade {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}

.mm-nav__arcade-icon {
  display: block;
  height: 18px;
  width: auto;
  image-rendering: pixelated;
  border-radius: 3px;
  pointer-events: none;
  opacity: 0.88;
  transition: opacity 0.12s ease, filter 0.12s ease;
}

.mm-nav__link--arcade:hover .mm-nav__arcade-icon,
.mm-nav__link--arcade.mm-nav__link--active .mm-nav__arcade-icon {
  opacity: 1;
  filter: brightness(1.12);
}

/* Tank mark and Gazala artwork from the BF42 Remastered site. */
.mm-remaster-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 9px 0 4px;
  background: linear-gradient(110deg, #47482e, #1e2119 58%);
  border: 1px solid #78744e;
  border-radius: 4px;
  color: #fff8e6;
  transition: border-color 0.15s ease, filter 0.15s ease;
}

.mm-remaster-link__tank {
  flex: none;
  filter: brightness(1.3) drop-shadow(0 2px 2px #0009);
}

.mm-remaster-link__title {
  white-space: nowrap;
  font: 800 16px/1 var(--mm-font-display);
  letter-spacing: 0.035em;
}

.mm-remaster-link__title svg { display: inline-block; color: #ddd7a3; }

.mm-remaster-link__sub {
  display: block;
  margin-top: 3px;
  font: 600 9px/1 var(--mm-font-mono);
  text-transform: uppercase;
  letter-spacing: 0.12em;
  color: #e4db9e;
}

.mm-remaster-link:hover,
.mm-remaster-link:focus-visible {
  border-color: #eee0a0;
  filter: brightness(1.18);
}

@media (min-width: 1440px) {
  .mm-remaster-link {
    padding-right: 71px;
    background: linear-gradient(95deg, #47482e, #1e2119 35%, #1e2119 56%, transparent 76%),
                url('@/assets/remaster-gazala.webp') right center / 87px auto no-repeat;
  }
}

.mm-foot__link-btn {
  background: transparent;
  border: none;
  color: var(--mm-ink-muted);
  font-family: var(--mm-font-mono);
  font-size: 11px;
  cursor: pointer;
  padding: 0;
  text-decoration: underline;
  text-underline-offset: 3px;
}

.mm-foot__link-btn:hover {
  color: var(--mm-ink);
}

@media (min-width: 881px) and (max-width: 1024px) {
  .mm-topbar { column-gap: 12px; }
  .mm-nav { gap: 20px; }
  .mm-topbar .mm-search { min-width: 130px; max-width: clamp(130px, 100vw - 730px, 222px); }
}

@media (max-width: 460px) {
  .mm-topbar { column-gap: 8px; }
  .mm-remaster-link {
    gap: 3px;
    padding-inline: 2px 4px;
  }
  .mm-remaster-link__tank { width: 25px; height: 30px; object-fit: contain; }
  .mm-remaster-link__title { font-size: 13px; }
  .mm-remaster-link__sub { font-size: 8px; letter-spacing: 0.04em; }
}

@media (min-width: 881px) and (max-width: 1080px), (max-width: 389px) {
  .mm-brand__sub { display: none; }
}

@media (max-width: 374px) {
  .mm-brand__mark { display: none; }
}
</style>
