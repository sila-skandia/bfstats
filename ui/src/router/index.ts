import { createRouter, createWebHistory, type RouteRecordRaw, type RouteLocationNormalized } from 'vue-router'
import { useAuth } from '../composables/useAuth'
import { telemetryService } from '../services/telemetryService'
import { isNavigating } from '../composables/useNavProgress'
import { decodePlayerName } from '../utils/playerName'
import { HUB, communityBySlug, communityJsonLd, hubJsonLd } from '../seo/featuredServers'

// Legacy routes have been migrated to V4 — only views that are kept (Discord
// callback, tournaments, admin) are still imported here. All public stats
// pages live under /v4/* now.
const DiscordCallback = () => import('../views/DiscordCallback.vue')
const DiscordStart = () => import('../views/DiscordStart.vue')
const AuthSignInV4 = () => import('../views/v4/AuthSignInV4.vue')
const TournamentDetails = () => import('../views/TournamentDetails.vue')
// Public tournament pages route through a gate that renders the legacy layout
// (LayoutVersion 1) or the V2 league layout (LayoutVersion 2) per tournament.
const PublicTournamentGate = () => import('../views/tournament-v2/PublicTournamentGate.vue')
const AdminDataManagementV4 = () => import('../views/v4/AdminDataManagementV4.vue')
const AdminTournamentsV4 = () => import('../views/v4/AdminTournamentsV4.vue')

// v4 — modern-minimal theme (parallel preview, accessible at /v4/*)
const ModernShell = () => import('../layouts/ModernShell.vue')
const LandingPageV4 = () => import('../views/v4/LandingPageV4.vue')
const PlayerDetailsV4 = () => import('../views/v4/PlayerDetailsV4.vue')
const ServerDetailsV4 = () => import('../views/v4/ServerDetailsV4.vue')
const PlayersV4 = () => import('../views/v4/PlayersV4.vue')
const ServersV4 = () => import('../views/v4/ServersV4.vue')
const PlayerAllAchievementsV4 = () => import('../views/v4/PlayerAllAchievementsV4.vue')
const PlayerSessionsV4 = () => import('../views/v4/PlayerSessionsV4.vue')
const PlayerNetworkV4 = () => import('../views/v4/PlayerNetworkV4.vue')
const RoundReportV4 = () => import('../views/v4/RoundReportV4.vue')
const RoundsIndexV4 = () => import('../views/v4/RoundsIndexV4.vue')
const SystemStatsV4 = () => import('../views/v4/SystemStatsV4.vue')
const MapPopularityV4 = () => import('../views/v4/MapPopularityV4.vue')
const ServerSessionsV4 = () => import('../views/v4/ServerSessionsV4.vue')
const CommunityDetailV4 = () => import('../views/v4/CommunityDetailV4.vue')
const Bf1942ServersV4 = () => import('../views/v4/Bf1942ServersV4.vue')
const PlayerMapDetailV4 = () => import('../views/v4/PlayerMapDetailV4.vue')
const PlayerComparisonV4 = () => import('../views/v4/PlayerComparisonV4.vue')
const DashboardV4 = () => import('../views/v4/DashboardV4.vue')
const LeaderboardV4 = () => import('../views/v4/LeaderboardV4.vue')
const ArcadeV4 = () => import('../views/v4/ArcadeV4.vue')
const ServerWrappedV4 = () => import('../views/v4/ServerWrappedV4.vue')
const PlayerWrappedV4 = () => import('../views/v4/PlayerWrappedV4.vue')
const TermsV4 = () => import('../views/v4/TermsV4.vue')
const PrivacyV4 = () => import('../views/v4/PrivacyV4.vue')
const BattleViewV4 = () => import('../views/v4/BattleViewV4.vue')
const BattleViewThanksV4 = () => import('../views/v4/BattleViewThanksV4.vue')
const SidecarV4 = () => import('../views/v4/SidecarV4.vue')
const BlogIndexV4 = () => import('../views/v4/BlogIndexV4.vue')
const BlogPostV4 = () => import('../views/v4/BlogPostV4.vue')

// Wrapped URLs carry the year as a path segment (`.../wrapped/2026`). The
// year-less form redirects here so `/wrapped` always resolves to "this year".
export const currentWrappedYear = () => new Date().getFullYear()

const routes: RouteRecordRaw[] = [
    // -------- Root + V3 → V4 redirects --------
    // Every public stats URL the legacy site used now redirects to its
    // V4 equivalent so existing bookmarks / links still land somewhere
    // sensible. Tournaments and admin keep their legacy URLs.
    {
      path: '/',
      name: 'home',
      redirect: () => {
        const storedToken = localStorage.getItem('auth_token')
        if (storedToken) {
          const { isAuthenticated } = useAuth()
          if (isAuthenticated.value) return '/v4/dashboard'
        }
        return '/v4/servers/bf1942'
      },
    },
    { path: '/landing', redirect: '/v4/servers/bf1942' },
    { path: '/dashboard', redirect: '/v4/dashboard' },
    { path: '/servers', redirect: '/v4/servers/bf1942' },
    { path: '/servers/bf1942', redirect: '/v4/servers/bf1942' },
    { path: '/servers/fh2', redirect: '/v4/servers/bf1942' },
    { path: '/servers/bfv', redirect: '/v4/servers/bf1942' },
    { path: '/servers/bf1942/v3', redirect: '/v4/servers/bf1942' },
    { path: '/servers/fh2/v3', redirect: '/v4/servers/bf1942' },
    { path: '/servers/bfv/v3', redirect: '/v4/servers/bf1942' },
    {
      path: '/servers/:serverName',
      redirect: to => `/v4/servers/detail/${encodeURIComponent(String(to.params.serverName))}`,
    },
    {
      path: '/servers/:serverName/sessions',
      redirect: to => `/v4/servers/${encodeURIComponent(String(to.params.serverName))}/sessions`,
    },
    { path: '/players', redirect: '/v4/players' },
    { path: '/leaderboard', redirect: '/v4/leaderboard' },
    {
      path: '/maps/:mapName',
      redirect: to => ({
        path: `/v4/maps/${encodeURIComponent(String(to.params.mapName))}`,
        query: to.query,
      }),
    },
    { path: '/arcade', redirect: '/v4/arcade' },
    { path: '/trivia', redirect: '/v4/arcade' },
    { path: '/players/compare', redirect: to => ({ path: '/v4/players/compare', query: to.query }) },
    // Legacy wrapped URLs — now live under the player route as
    // /v4/players/:playerName/wrapped/:year
    {
      path: '/wrapped/player/:playerName',
      redirect: to => `/v4/players/${encodeURIComponent(String(to.params.playerName))}/wrapped`,
    },
    {
      // The per-server player wrapped is gone; old bookmarks land on the player's global
      // wrapped rather than 404, since that is the same story across every server.
      path: '/wrapped/player/:playerName/:serverGuid',
      redirect: to => `/v4/players/${encodeURIComponent(String(to.params.playerName))}/wrapped/${currentWrappedYear()}`,
    },
    {
      path: '/players/:playerName',
      redirect: to => `/v4/players/${encodeURIComponent(String(to.params.playerName))}`,
    },
    {
      path: '/players/:playerName/sessions',
      redirect: to => `/v4/players/${encodeURIComponent(String(to.params.playerName))}/sessions`,
    },
    {
      path: '/players/:playerName/achievements',
      redirect: to => `/v4/players/${encodeURIComponent(String(to.params.playerName))}/achievements`,
    },
    {
      path: '/players/:playerName/network',
      redirect: to => `/v4/players/${encodeURIComponent(String(to.params.playerName))}/network`,
    },
    { path: '/explore', redirect: '/v4/servers/bf1942' },
    { path: '/explore/servers', redirect: '/v4/servers/bf1942' },
    { path: '/explore/servers/:serverGuid', redirect: '/v4/servers/bf1942' },
    { path: '/explore/servers/:serverGuid/maps/:mapName', redirect: '/v4/servers/bf1942' },
    { path: '/explore/maps', redirect: '/v4/servers/bf1942' },
    {
      path: '/explore/maps/:mapName',
      redirect: to => ({
        path: `/v4/maps/${encodeURIComponent(String(to.params.mapName))}`,
        query: to.query,
      }),
    },
    { path: '/explore/players', redirect: '/v4/players' },
    {
      path: '/explore/players/:playerName',
      redirect: to => `/v4/players/${encodeURIComponent(String(to.params.playerName))}`,
    },
    {
      path: '/rounds/:roundId/report',
      redirect: to => ({
        path: `/v4/rounds/${encodeURIComponent(String(to.params.roundId))}/report`,
        query: to.query,
      }),
    },
    { path: '/system-stats', redirect: '/v4/system-stats' },
    {
      path: '/communities/:id',
      redirect: to => `/v4/communities/${encodeURIComponent(String(to.params.id))}`,
    },
    {
      path: '/map-popularity/:serverGuid',
      redirect: to => `/v4/map-popularity/${encodeURIComponent(String(to.params.serverGuid))}`,
    },
    {
      path: '/t/:id',
      name: 'public-tournament',
      component: PublicTournamentGate,
      props: { section: 'overview' },
      meta: {
        title: (route: RouteLocationNormalized) => `Tournament ${route.params.id} - BF Stats`,
        description: 'View tournament schedule, matches, and results for Battlefield competitions.'
      }
    },
    {
      path: '/t/:id/rankings',
      name: 'public-tournament-rankings',
      component: PublicTournamentGate,
      props: { section: 'rankings' },
      meta: {
        title: (route: RouteLocationNormalized) => `Rankings - Tournament ${route.params.id} - BF Stats`,
        description: 'Tournament team rankings and leaderboard.'
      }
    },
    {
      path: '/t/:id/rules',
      name: 'public-tournament-rules',
      component: PublicTournamentGate,
      props: { section: 'rules' },
      meta: {
        title: (route: RouteLocationNormalized) => `Tournament Rules - ${route.params.id} - BF Stats`,
        description: 'Tournament rules and guidelines.'
      }
    },
    {
      path: '/t/:id/teams',
      name: 'public-tournament-teams',
      component: PublicTournamentGate,
      props: { section: 'teams' },
      meta: {
        title: (route: RouteLocationNormalized) => `Teams - Tournament ${route.params.id} - BF Stats`,
        description: 'Registered teams and rosters.'
      }
    },
    {
      path: '/t/:id/matches',
      name: 'public-tournament-matches',
      component: PublicTournamentGate,
      props: { section: 'matches' },
      meta: {
        title: (route: RouteLocationNormalized) => `Matches - Tournament ${route.params.id} - BF Stats`,
        description: 'Tournament matches and results.'
      }
    },
    {
      path: '/t/:id/stats',
      name: 'public-tournament-stats',
      component: PublicTournamentGate,
      props: { section: 'stats' },
      meta: {
        title: (route: RouteLocationNormalized) => `Player Stats - Tournament ${route.params.id} - BF Stats`,
        description: 'Player statistics for the tournament.'
      }
    },
    {
      path: '/t/:id/files',
      name: 'public-tournament-files',
      component: PublicTournamentGate,
      props: { section: 'files' },
      meta: {
        title: (route: RouteLocationNormalized) => `Files - Tournament ${route.params.id} - BF Stats`,
        description: 'Tournament files, maps, and resources.'
      }
    },
    // Legacy & alternative route redirects for backwards compatibility
    { path: '/tournaments', redirect: '/v4/manage/tournaments' },
    { path: '/admin/tournaments', redirect: '/v4/manage/tournaments' },
    { path: '/manage/tournaments', redirect: '/v4/manage/tournaments' },
    { path: '/manage/tournament', redirect: '/v4/manage/tournaments' },
    {
      path: '/tournaments/:id',
      redirect: to => `/t/${to.params.id}`
    },
    {
      path: '/tournaments/:id/:subpage',
      redirect: to => `/t/${to.params.id}/${to.params.subpage}`
    },
    {
      path: '/admin/tournaments/:id',
      redirect: to => `/v4/manage/tournaments/${to.params.id}/matches`
    },
    {
      path: '/admin/tournaments/:id/:tab',
      redirect: to => `/v4/manage/tournaments/${to.params.id}/${to.params.tab}`
    },
    {
      path: '/manage/tournaments/:id',
      redirect: to => `/v4/manage/tournaments/${to.params.id}/matches`
    },
    {
      path: '/manage/tournaments/:id/:tab',
      redirect: to => `/v4/manage/tournaments/${to.params.id}/${to.params.tab}`
    },
    {
      path: '/manage/tournament/:id',
      redirect: to => `/v4/manage/tournaments/${to.params.id}/matches`
    },
    {
      path: '/manage/tournament/:id/:tab',
      redirect: to => `/v4/manage/tournaments/${to.params.id}/${to.params.tab}`
    },
    { path: '/admin/data', redirect: '/v4/admin/data' },
    {
      path: '/auth/discord/callback',
      name: 'discord-callback',
      component: DiscordCallback,
      meta: {
        title: 'Discord Authentication · bfstats.io',
        description: 'Completing Discord authentication.'
      }
    },
    {
      // Sign-in for another bfstats site: ?returnTo=<its page> (services/authReturn.ts).
      path: '/auth/discord/start',
      name: 'discord-start',
      component: DiscordStart,
      meta: {
        title: 'Discord Authentication · bfstats.io',
        description: 'Signing in with Discord.'
      }
    },
    {
      path: '/auth/login',
      name: 'auth-login',
      component: AuthSignInV4,
      meta: {
        title: 'Sign in · bfstats.io',
        description: 'Sign in with a username and password, or with Discord.'
      }
    },
    {
      // BF1942 Remastered asks to connect: the player approves its code (features/game-sign-in).
      path: '/link',
      name: 'game-link',
      component: () => import('../views/v4/GameLinkV4.vue'),
      meta: {
        title: 'Connect BF1942 Remastered · bfstats.io',
        description: 'Connect BF1942 Remastered on your computer to your bfstats.io account.'
      }
    },
    {
      // An app on this computer signing in through the browser (features/app-sign-in).
      path: '/auth/app',
      name: 'auth-app',
      component: () => import('../views/v4/AppSignInV4.vue'),
      meta: {
        title: 'Sign in an app · bfstats.io',
        description: 'Allow an app on this computer to use your bfstats.io account.'
      }
    },
    {
      // The emailed password reset link (features/password-reset).
      path: '/auth/reset-password',
      name: 'auth-reset-password',
      component: AuthSignInV4,
      meta: {
        title: 'Reset password · bfstats.io',
        description: 'Choose a new bfstats.io password.'
      }
    },
    {
      path: '/auth/register',
      name: 'auth-register',
      component: AuthSignInV4,
      meta: {
        title: 'Create account · bfstats.io',
        description: 'Create a bfstats.io account with a username and password.'
      }
    },
    {
      path: '/v4',
      component: ModernShell,
      meta: {
        title: 'Battlefield 1942 player and server stats',
        description: 'Live Battlefield 1942 server and player statistics.'
      },
      children: [
        { path: '', redirect: '/v4/servers/bf1942' },
        { path: 'servers', redirect: '/v4/servers/bf1942' },
        // Old FH2/BFV deeplinks redirect to BF1942 — those games are no longer tracked here.
        { path: 'servers/fh2', redirect: '/v4/servers/bf1942' },
        { path: 'servers/bfv', redirect: '/v4/servers/bf1942' },
        { path: 'servers/bfvietnam', redirect: '/v4/servers/bf1942' },
        {
          path: 'servers/:game(bf1942)',
          name: 'v4-servers',
          component: LandingPageV4,
          props: true,
          meta: {
            title: 'BF1942 servers and player stats · Battlefield 1942 · bfstats.io',
            description: 'Live Battlefield 1942 server list: who is playing on SiMPLE, MoonGamers, CHASABA, ECHO and FHSW servers now, with player stats and rankings.'
          }
        },
        {
          path: 'players/:playerName',
          name: 'v4-player-details',
          component: PlayerDetailsV4,
          props: true,
          meta: {
            title: (route: RouteLocationNormalized) => `${decodePlayerName(String(route.params.playerName))} · bfstats.io`,
            description: 'Player profile, stats, achievements, and recent sessions.'
          }
        },
        {
          path: 'players/:playerName/achievements',
          name: 'v4-player-achievements',
          component: PlayerAllAchievementsV4,
          props: true,
          meta: {
            title: (route: RouteLocationNormalized) => `${decodePlayerName(String(route.params.playerName))} · Achievements · bfstats.io`,
            description: 'All achievements earned by this player.'
          }
        },
        {
          path: 'players/:playerName/sessions',
          name: 'v4-player-sessions',
          component: PlayerSessionsV4,
          props: true,
          meta: {
            title: (route: RouteLocationNormalized) => `${decodePlayerName(String(route.params.playerName))} · Sessions · bfstats.io`,
            description: 'Session history for this player.'
          }
        },
        {
          path: 'players/:playerName/network',
          name: 'v4-player-network',
          component: PlayerNetworkV4,
          props: true,
          meta: {
            title: (route: RouteLocationNormalized) => `${decodePlayerName(String(route.params.playerName))} · Network · bfstats.io`,
            description: 'Player co-play network and proximity.'
          }
        },
        {
          path: 'players/:playerName/maps/:mapName',
          name: 'v4-player-map-detail',
          component: PlayerMapDetailV4,
          props: true,
          meta: {
            title: (route: RouteLocationNormalized) => `${route.params.mapName} · ${decodePlayerName(String(route.params.playerName))} · bfstats.io`,
            description: 'Rankings on a single map for this player.'
          }
        },
        {
          path: 'maps/:mapName',
          name: 'v4-map-detail',
          component: PlayerMapDetailV4,
          props: true,
          meta: {
            title: (route: RouteLocationNormalized) => `${route.params.mapName} · Leaderboard · bfstats.io`,
            description: 'Global leaderboard and tactical intel for this combat sector.'
          }
        },
        {
          path: 'servers/search',
          name: 'v4-servers-search',
          component: ServersV4,
          meta: {
            title: 'Search servers · bfstats.io',
            description: 'Search every tracked Battlefield 1942 server by name.'
          }
        },
        {
          path: 'servers/detail/:serverName',
          name: 'v4-server-details',
          component: ServerDetailsV4,
          props: true,
          meta: {
            title: (route: RouteLocationNormalized) => `${decodePlayerName(String(route.params.serverName))} · Battlefield 1942 server · bfstats.io`,
            description: (route: RouteLocationNormalized) =>
              `${decodePlayerName(String(route.params.serverName))}: Battlefield 1942 server stats. Who is playing now, the current map, player rankings, busiest hours and round history.`
          }
        },
        // Wrapped lives under the subject it belongs to, with the year as a
        // path segment. The year-less form redirects to the current year.
        {
          path: 'servers/detail/:serverName/wrapped',
          redirect: to => `/v4/servers/detail/${encodeURIComponent(String(to.params.serverName))}/wrapped/${currentWrappedYear()}`,
        },
        {
          path: 'servers/detail/:serverName/wrapped/:year(\\d{4})',
          name: 'v4-server-wrapped',
          component: ServerWrappedV4,
          props: true,
          meta: {
            title: (route: RouteLocationNormalized) => `${decodePlayerName(String(route.params.serverName))} Wrapped ${route.params.year} · bfstats.io`,
            description: 'Year in Review Wrapped stories for this server.'
          }
        },
        {
          path: 'players/:playerName/wrapped',
          redirect: to => `/v4/players/${encodeURIComponent(String(to.params.playerName))}/wrapped/${currentWrappedYear()}`,
        },
        {
          path: 'players/:playerName/wrapped/:year(\\d{4})',
          name: 'v4-player-wrapped-global',
          component: PlayerWrappedV4,
          props: true,
          meta: {
            title: (route: RouteLocationNormalized) => `${decodePlayerName(String(route.params.playerName))} Wrapped ${route.params.year} · bfstats.io`,
            description: 'Year in Review Wrapped stories for this player.'
          }
        },
        {
          // Nothing linked to the per-server variant and it doubled the crunch, so the year-only
          // (global) route is the whole player wrapped now. A stray /:serverGuid URL falls
          // through to the global route above via the legacy redirect.
          path: 'players/:playerName/wrapped/:year(\\d{4})/:serverGuid',
          redirect: to => `/v4/players/${encodeURIComponent(String(to.params.playerName))}/wrapped/${to.params.year}`,
        },
        {
          path: 'wrapped/profile/:userId',
          redirect: to => `/v4/wrapped/profile/${encodeURIComponent(String(to.params.userId))}/${currentWrappedYear()}`,
        },
        {
          path: 'wrapped/profile/:userId/:year(\\d{4})',
          name: 'v4-profile-wrapped',
          component: PlayerWrappedV4,
          props: true,
          meta: {
            title: (route: RouteLocationNormalized) => `Your ${route.params.year} Year in Review · bfstats.io`,
            description: 'Your Year in Review across all your registered aliases.'
          }
        },
        // Old wrapped URL shape (/v4/wrapped/player/...) → new player-scoped shape
        {
          path: 'wrapped/player/:playerName',
          redirect: to => `/v4/players/${encodeURIComponent(String(to.params.playerName))}/wrapped`,
        },
        {
          // Per-server player wrapped is gone; land on the player's global wrapped.
          path: 'wrapped/player/:playerName/:serverGuid',
          redirect: to => `/v4/players/${encodeURIComponent(String(to.params.playerName))}/wrapped/${currentWrappedYear()}`,
        },
        {
          path: 'rounds/:roundId/report',
          name: 'v4-round-report',
          component: RoundReportV4,
          props: route => ({
            roundId: route.params.roundId,
            players: route.query.players,
          }),
          meta: {
            title: (route: RouteLocationNormalized) => `Round ${route.params.roundId} · bfstats.io`,
            noindex: true,
            description: 'Round playback, scoreboard, and battle highlights.'
          }
        },
        {
          path: 'players',
          name: 'v4-players',
          component: PlayersV4,
          meta: {
            title: 'Players · bfstats.io',
            description: 'Player registry and leaderboards.'
          }
        },
        {
          path: 'leaderboard',
          name: 'v4-leaderboard',
          component: LeaderboardV4,
          meta: {
            title: 'Leaderboard · bfstats.io',
            description: 'Global Battlefield 1942 player leaderboard and raw statistics explorer.'
          }
        },
        {
          path: 'arcade',
          name: 'v4-arcade',
          component: ArcadeV4,
          meta: {
            title: 'Trivia · bfstats.io',
            description: 'Battlefield 1942 minigames, trivia, and stat showdowns.'
          }
        },
        {
          path: 'players/compare',
          name: 'v4-player-comparison',
          component: PlayerComparisonV4,
          meta: {
            title: 'Compare players · bfstats.io',
            description: 'Side-by-side comparison of two players.'
          }
        },
        {
          path: 'dashboard',
          name: 'v4-dashboard',
          component: DashboardV4,
          meta: {
            title: 'Dashboard · bfstats.io',
            description: 'Your buddies, favourite servers, and tournament shortcuts.'
          }
        },
        {
          path: 'rounds',
          name: 'v4-rounds-index',
          component: RoundsIndexV4,
          meta: {
            title: 'Rounds · bfstats.io',
            description: 'Recent rounds across all tracked servers.'
          }
        },
        {
          path: 'system-stats',
          name: 'v4-system-stats',
          component: SystemStatsV4,
          meta: {
            title: 'System · bfstats.io',
            description: 'Servers and players tracked, plus credits.'
          }
        },
        {
          path: 'map-popularity/:serverGuid',
          name: 'v4-map-popularity',
          component: MapPopularityV4,
          props: true,
          meta: {
            title: 'Map popularity · bfstats.io',
            description: 'Map rotation popularity and time-of-day heatmap.'
          }
        },
        {
          path: 'servers/:serverName/sessions',
          name: 'v4-server-sessions',
          component: ServerSessionsV4,
          props: true,
          meta: {
            title: (route: RouteLocationNormalized) => `${decodePlayerName(String(route.params.serverName))} · Sessions · bfstats.io`,
            description: 'Recent rounds played on this server.'
          }
        },
        {
          path: 'communities/:id',
          name: 'v4-community-detail',
          component: CommunityDetailV4,
          props: true,
          meta: {
            title: 'Community · bfstats.io',
            description: 'Detected play-group, members, and primary servers.'
          }
        },
        {
          path: 'admin/data',
          name: 'v4-admin-data',
          component: AdminDataManagementV4,
          meta: {
            title: 'Admin · Data intel · bfstats.io',
            description: 'Investigate and delete suspicious player sessions.'
          },
          beforeEnter: (_to, _from, next) => {
            const { isAuthenticated, isSupport } = useAuth()
            if (!isAuthenticated.value || !isSupport.value) {
              next('/v4/servers/bf1942')
            } else {
              next()
            }
          }
        },
        {
          path: 'manage/tournaments',
          name: 'v4-manage-tournaments',
          component: AdminTournamentsV4,
          meta: {
            title: 'Manage Tournaments · bfstats.io',
            description: 'Create and manage Battlefield tournaments, matches, brackets, and team rosters.'
          },
          beforeEnter: (_to, _from, next) => {
            const { isAuthenticated } = useAuth()
            if (!isAuthenticated.value) {
              next('/v4/servers/bf1942')
            } else {
              next()
            }
          }
        },
        {
          path: 'manage/tournaments/:id',
          name: 'v4-manage-tournament-details',
          redirect: to => `/v4/manage/tournaments/${to.params.id}/matches`
        },
        {
          path: 'manage/tournaments/:id/:tab',
          name: 'v4-manage-tournament-details-tab',
          component: TournamentDetails,
          props: true,
          meta: {
            title: (route: RouteLocationNormalized) => `Tournament ${route.params.id} · Manage · bfstats.io`,
            description: 'Manage your Battlefield tournament rounds, track results, and view the overall winner.'
          },
          beforeEnter: (to, _from, next) => {
            const { isAuthenticated } = useAuth()
            if (!isAuthenticated.value) {
              next('/v4/servers/bf1942')
            } else {
              const validTabs = ['matches', 'teams', 'weeks', 'files', 'posts', 'settings']
              const tab = to.params.tab as string
              if (!validTabs.includes(tab)) {
                next(`/v4/manage/tournaments/${to.params.id}/matches`)
              } else {
                next()
              }
            }
          }
        },
        {
          path: 'manage/tournament',
          redirect: '/v4/manage/tournaments'
        },
        {
          path: 'manage/tournament/:id',
          redirect: to => `/v4/manage/tournaments/${to.params.id}/matches`
        },
        {
          path: 'manage/tournament/:id/:tab',
          redirect: to => `/v4/manage/tournaments/${to.params.id}/${to.params.tab}`
        },
        {
          path: 'admin/tournaments',
          redirect: '/v4/manage/tournaments'
        },
        {
          path: 'admin/tournaments/:id',
          redirect: to => `/v4/manage/tournaments/${to.params.id}/matches`
        },
        {
          path: 'admin/tournaments/:id/:tab',
          redirect: to => `/v4/manage/tournaments/${to.params.id}/${to.params.tab}`
        },
        // Legal pages keep short, stable, top-level URLs (absolute child paths)
        // because they get pasted into third-party consoles — Discord's
        // developer portal wants a Terms and a Privacy URL — and those
        // registrations outlive any internal route reshuffle.
        {
          path: '/terms',
          name: 'terms',
          component: TermsV4,
          meta: {
            title: 'Terms of Service · bfstats.io',
            description: 'The terms that apply to using bfstats.io.'
          }
        },
        {
          path: '/privacy',
          name: 'privacy',
          component: PrivacyV4,
          meta: {
            title: 'Privacy Policy · bfstats.io',
            description: 'What data bfstats.io holds, why, and how to export or delete it.'
          }
        },
        // The recorder install page keeps a short top-level URL too: it is the
        // link people paste into Discord and server MOTDs.
        {
          path: '/battleview',
          name: 'battleview',
          component: BattleViewV4,
          meta: {
            title: 'BattleView, the BF1942 3D recorder · bfstats.io',
            description: 'Record Battlefield 1942 rounds with BF42++ or the server recorder, and watch them back in 3D.'
          }
        },
        // The people who helped make the replay system (features/battleview-install-page).
        {
          path: '/battleview/thanks',
          name: 'battleview-thanks',
          component: BattleViewThanksV4,
          meta: {
            title: 'Thank you · BattleView · bfstats.io',
            description: 'The people who helped make the BattleView replay system.'
          }
        },
        // bfstats Sidecar early access (features/early-access-sidecar): Early Adopters
        // and admins only, shared by link. Not linked from the site, not in the
        // sitemap, and noindex.
        {
          path: '/sidecar',
          name: 'sidecar',
          component: SidecarV4,
          meta: {
            title: 'bfstats sidecar · Early access · bfstats.io',
            description: 'Early access to bfstats sidecar.',
            noindex: true
          }
        },
        // Posts are markdown under src/content/blog/ (features/blog/README.md).
        {
          path: '/blog',
          name: 'blog',
          component: BlogIndexV4,
          meta: {
            title: 'Blog · bfstats.io',
            description: 'How bfstats.io and the BattleView recorder were built.'
          }
        },
        {
          path: '/blog/:slug',
          name: 'blog-post',
          component: BlogPostV4,
          meta: {
            title: 'Blog · bfstats.io',
            description: 'How bfstats.io and the BattleView recorder were built.'
          }
        },
        // Name-first pages for the server communities people search for.
        // Prerendered to static HTML by build/seoPrerender.js.
        // features/seo-featured-servers/README.md
        {
          path: HUB.path,
          name: 'bf1942-servers',
          component: Bf1942ServersV4,
          meta: {
            title: HUB.title,
            description: HUB.description,
            jsonLd: () => hubJsonLd()
          }
        },
        {
          path: `${HUB.path}/:slug`,
          name: 'bf1942-servers-community',
          component: Bf1942ServersV4,
          meta: {
            title: (route: RouteLocationNormalized) =>
              communityBySlug(String(route.params.slug))?.title ?? HUB.title,
            description: (route: RouteLocationNormalized) =>
              communityBySlug(String(route.params.slug))?.description ?? HUB.description,
            jsonLd: (route: RouteLocationNormalized) => {
              const c = communityBySlug(String(route.params.slug))
              return c ? communityJsonLd(c) : null
            },
            noindex: (route: RouteLocationNormalized) => !communityBySlug(String(route.params.slug))
          }
        }
      ]
    }
]

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes,
  // Landing position on every navigation:
  //  - browser back/forward → restore the prior scroll position
  //  - in-route hash target → smooth scroll to the anchor
  //  - query-only change (e.g. ?tab=maps → ?tab=ranks) → leave scroll alone;
  //    these are in-page state syncs, not page changes. Without this guard,
  //    every tab click was yanking the page to the top.
  //  - everything else (different path) → top of page
  scrollBehavior(to, from, savedPosition) {
    if (savedPosition) return savedPosition
    if (to.hash) return { el: to.hash, behavior: 'smooth' as const }
    if (to.path === from.path) return false
    return { top: 0, behavior: 'auto' as const }
  },
})

// Navigation progress indicator
router.beforeEach(() => { isNavigating.value = true })
router.afterEach(() => { isNavigating.value = false })

// Page-view telemetry beacon — one event per resolved navigation, tied to canonical route name.
router.afterEach((to) => {
  telemetryService.recordPageView(to)
})

// SEO meta tag handler
router.afterEach((to) => {
  const meta = to.meta
  let title = 'BF Stats - Battlefield Server Statistics'
  let description = 'Real-time Battlefield 1942 server monitoring and player statistics.'

  if (meta?.title) {
    title = typeof meta.title === 'function' ? meta.title(to) : meta.title
    document.title = title

    // Update notification service's stored original title
    import('../services/notificationService').then(({ notificationService }) => {
      notificationService.updateOriginalTitle()
    })
  }

  if (meta?.description) {
    description = typeof meta.description === 'function' ? meta.description(to) : meta.description
  }

  // Helper function to update or create meta tags
  const updateMetaTag = (selector: string, attribute: string, content: string) => {
    let tag = document.querySelector(selector)
    if (!tag) {
      tag = document.createElement('meta')
      tag.setAttribute(attribute.includes('property') ? 'property' : 'name', attribute.replace('property=', '').replace('name=', ''))
      document.head.appendChild(tag)
    }
    tag.setAttribute('content', content)
  }

  // index.html ships one canonical, the homepage. Left alone it tells search
  // engines every page is a copy of the homepage, so point it at this page.
  // Always the production host, so a page opened from a dev server or a
  // preview names the live one.
  const canonical = document.querySelector('link[rel="canonical"]')
  if (canonical) canonical.setAttribute('href', `https://bfstats.io${to.path === '/' ? '' : to.path}`)

  // Standard meta tags
  updateMetaTag('meta[name="description"]', 'name=description', description)

  // Structured data. The prerendered pages ship their JSON-LD in the HTML
  // (build/seoPrerender.js); this keeps it right after in-app navigation and
  // drops it on pages that have none.
  const jsonLd = typeof meta?.jsonLd === 'function' ? meta.jsonLd(to) : null
  let ldTag = document.getElementById('seo-jsonld')
  if (jsonLd) {
    if (!ldTag) {
      ldTag = document.createElement('script')
      ldTag.id = 'seo-jsonld'
      ldTag.setAttribute('type', 'application/ld+json')
      document.head.appendChild(ldTag)
    }
    ldTag.textContent = JSON.stringify(jsonLd)
  } else {
    ldTag?.remove()
  }

  const noindex = typeof meta?.noindex === 'function' ? meta.noindex(to) : Boolean(meta?.noindex)
  updateMetaTag('meta[name="robots"]', 'name=robots', noindex
    ? 'noindex, follow'
    : 'index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1')

  // Open Graph tags for social media
  updateMetaTag('meta[property="og:title"]', 'property=og:title', title)
  updateMetaTag('meta[property="og:description"]', 'property=og:description', description)
  updateMetaTag('meta[property="og:type"]', 'property=og:type', 'website')
  updateMetaTag('meta[property="og:url"]', 'property=og:url', window.location.href)
  updateMetaTag('meta[property="og:site_name"]', 'property=og:site_name', 'BF Stats')

  // Twitter Card tags
  updateMetaTag('meta[name="twitter:card"]', 'name=twitter:card', 'summary_large_image')
  updateMetaTag('meta[name="twitter:title"]', 'name=twitter:title', title)
  updateMetaTag('meta[name="twitter:description"]', 'name=twitter:description', description)
})

// Recover from stale dynamic chunk imports following a new deployment
router.onError((error: any, to: RouteLocationNormalized) => {
  const message = error?.message || ''
  const isChunkLoadFailed =
    message.includes('Failed to fetch dynamically imported module') ||
    message.includes('Importing a module script failed') ||
    error?.name === 'ChunkLoadError'

  if (isChunkLoadFailed && to?.fullPath) {
    window.location.href = to.fullPath
  }
})

export default router
