import { ref, computed, onMounted, onUnmounted, getCurrentInstance } from 'vue';
import { useRouter } from 'vue-router';
import { authService, type AuthState } from '@/services/authService';
import { ROLE_ADMIN, ROLE_SUPPORT } from '@/constants/roles';

const authState = ref<AuthState>(authService.getStoredAuthState());

export function useAuth() {
  const router = useRouter();
  const isAuthenticated = computed(() => authState.value.isAuthenticated);
  const token = computed(() => authState.value.token);
  const user = computed(() => authState.value.user);
  const roles = computed(() => user.value?.roles ?? []);
  // The API puts Admin in the JWT for the configured admin email (Auth:AdminEmail).
  const isAdmin = computed(() => roles.value.includes(ROLE_ADMIN));
  const isSupport = computed(() => roles.value.includes(ROLE_SUPPORT) || isAdmin.value);

  const handleAuthSuccess = (event: CustomEvent) => {
    authState.value = event.detail;
    authService.setupAutoRefresh();
    // DiscordCallback owns the post-OAuth destination (return path, play.bfstats.io).
    // Pushing the dashboard from here leaves /auth/discord/callback?code= in
    // history; Back re-POSTs the spent Discord code and pages Seq.
    const path = router.currentRoute.value.path;
    if (path === '/auth/discord/callback' || path === '/auth/discord/start') return;
    router.replace('/v4/dashboard');
  };

  const handleAuthError = (_event: CustomEvent) => {
    authState.value = {
      isAuthenticated: false,
      token: null,
      user: null,
    };
  };

  const devLogin = async (): Promise<void> => {
    await authService.devLogin();
  };

  if (typeof window !== 'undefined') {
    (window as unknown as { __DEV_ADMIN_LOGIN__?: () => Promise<void> }).__DEV_ADMIN_LOGIN__ = devLogin;
  }

  const loginWithDiscord = async (): Promise<void> => {
    await authService.initiateDiscordLogin();
  };

  const logout = (): void => {
    const currentRoute = router.currentRoute.value.path;
    authService.logout();
    authState.value = {
      isAuthenticated: false,
      token: null,
      user: null,
    };
    // Redirect to home if currently on dashboard
    if (currentRoute === '/dashboard') {
      router.push('/');
    }
  };

  const loadStoredAuth = async (): Promise<void> => {
    const stored = authService.getStoredAuthState();

    if (stored.isAuthenticated && stored.token) {
      // Check if token is expired and try to refresh if needed
      try {
        const isValid = await authService.ensureValidToken();
        if (!isValid) {
          // Token refresh failed, clear auth state
          authState.value = {
            isAuthenticated: false,
            token: null,
            user: null,
          };
          return;
        }
        // Reload auth state after potential refresh
        authState.value = authService.getStoredAuthState();
        // Setup auto-refresh for future expirations
        authService.setupAutoRefresh();
      } catch (error) {
        // Clear auth state on error
        authState.value = {
          isAuthenticated: false,
          token: null,
          user: null,
        };
      }
    } else {
      authState.value = stored;
    }
  };

  // Initialize auth state immediately
  loadStoredAuth();
  
  const handleTokenRefreshed = () => {
    authState.value = authService.getStoredAuthState();
  };

  // Initialize auth state listeners if called within a component lifecycle
  if (getCurrentInstance()) {
    onMounted(() => {
      window.addEventListener('discord-auth-success', handleAuthSuccess as EventListener);
      window.addEventListener('discord-auth-error', handleAuthError as EventListener);
      window.addEventListener('auth-token-refreshed', handleTokenRefreshed);
    });

    onUnmounted(() => {
      window.removeEventListener('discord-auth-success', handleAuthSuccess as EventListener);
      window.removeEventListener('discord-auth-error', handleAuthError as EventListener);
      window.removeEventListener('auth-token-refreshed', handleTokenRefreshed);
    });
  }

  const ensureValidToken = async (): Promise<boolean> => {
    return await authService.ensureValidToken();
  };

  return {
    isAuthenticated,
    token,
    user,
    roles,
    isAdmin,
    isSupport,
    loginWithDiscord,
    devLogin,
    logout,
    loadStoredAuth,
    ensureValidToken,
  };
}