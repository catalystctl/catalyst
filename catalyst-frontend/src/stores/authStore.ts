import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { StateCreator } from 'zustand/vanilla';
import { authApi } from '../services/api/auth';
import { reportSystemError } from '../services/api/systemErrors';
import { describeError } from '../utils/errors';
import { getLocalizedErrorMessage, getLocalizedFieldErrors } from '../i18n/api-errors';
import i18n from '../i18n';
import type { User } from '../types/user';
import type { LoginSchema, RegisterSchema } from '../validators/auth';

interface AuthState {
  user: User | null;
  token: string | null;
  rememberMe: boolean;
  isAuthenticated: boolean;
  isLoading: boolean;
  /**
   * "The session question is answered." Auth gating (`App`, `ProtectedRoute`,
   * `LoginPage`) keys off this, so only an actual answer may set it: the boot
   * probe (`init`), the flows that establish or end a session
   * (`login`/`register`/2FA/logout), and the global 401 handler for a
   * protected call. Background refreshes must never flip it before the probe
   * settles.
   */
  isReady: boolean;
  isRefreshing: boolean;
  /** The boot probe never settled: render a retry screen instead of /login. */
  sessionCheckFailed: boolean;
  error: string | null;
  login: (values: LoginSchema) => Promise<void>;
  register: (values: RegisterSchema) => Promise<void>;
  refresh: () => Promise<void>;
  init: () => Promise<void>;
  setUser: (user: User | null) => void;
  setSession: (payload: { user: User }) => void;
  verifyTwoFactor: (payload: { code: string; trustDevice?: boolean }) => Promise<void>;
  /** `stay` keeps the current route (public pages like the invite flow). */
  logout: (opts?: { stay?: boolean }) => Promise<void>;
}

type AuthSet = (
  partial: AuthState | Partial<AuthState> | ((state: AuthState) => AuthState | Partial<AuthState>),
  replace?: boolean | undefined,
) => void;
type AuthGet = () => AuthState;

// Cross-tab plumbing and the in-flight sign-out controller are runtime refs, not
// store state: mutating them must never notify subscribers (F16).
let pendingLogoutController: AbortController | null = null;
let broadcastChannel: BroadcastChannel | null = null;

const ALLOWED_IMAGE_PROTOCOLS = ['data:', 'https:'];
const ALLOWED_IMAGE_MIME = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
function sanitizeImageUrl(url?: string | null): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (!ALLOWED_IMAGE_PROTOCOLS.includes(parsed.protocol)) return undefined;
    if (parsed.protocol === 'data:' && !ALLOWED_IMAGE_MIME.some(m => parsed.pathname.startsWith(m))) {
      return undefined;
    }
    return url;
  } catch { return undefined; }
}

const createAuthState: StateCreator<AuthState, [['zustand/persist', unknown]], [], AuthState> = (set, get) => {
  // Session probes in flight. `refresh()` also runs for background callers
  // (SSE handlers, profile mutations, the profile poll), so only the last one
  // may clear `isRefreshing`; `isReady` is left to `init()`.
  let refreshesInFlight = 0;
  return {
    user: null,
    token: null, // No longer using localStorage tokens
    rememberMe: false,
    isAuthenticated: false,
    isReady: false,
    isLoading: false,
    isRefreshing: false,
    sessionCheckFailed: false,
    error: null,
    login: async (values) => {
      // Abort any in-flight server sign-out from a previous logout — otherwise
      // it can destroy the new session cookie we're about to create.
      pendingLogoutController?.abort();
      // Suppress the 401 interceptor while login is in flight so that a stale
      // sign-out (or any transient 401) doesn't wipe isAuthenticated before
      // we've finished setting it.
      const { loginGuard } = await import('../services/api/client');
      loginGuard.enter();
      (set as AuthSet)({ isLoading: true, error: null });
      try {
        let { user } = await authApi.login(values);
        // If login returned an empty permission set, await a refresh before
        // resolving so ProtectedRoute / Sidebar see real grants immediately
        // (avoids the empty-permissions race on first navigation).
        if (!user.permissions || user.permissions.length === 0) {
          try {
            const hydrated = await authApi.refresh();
            if (hydrated.user.permissions && hydrated.user.permissions.length > 0) {
              user = hydrated.user;
            }
          } catch {
            // Best-effort — keep the login user object as-is.
          }
        }
        // Cookie-based authentication - tokens stored in HttpOnly cookies
        (set as AuthSet)({
          user: { ...user, image: sanitizeImageUrl(user.image) },
          token: null, // No longer storing token in memory
          rememberMe: Boolean(values.rememberMe),
          isAuthenticated: true,
          isLoading: false,
          isReady: true,
          sessionCheckFailed: false,
          error: null,
        });
        // Keep the login-in-progress flag true briefly so transient 401s from
        // a stale sign-out don't bounce the user after navigation.
        setTimeout(() => { loginGuard.exit(); }, 3_000);
      } catch (err: unknown) {
        const error = err as { code?: string; response?: { data?: { error?: unknown } }; message?: string };
        if (error.code === 'TWO_FACTOR_REQUIRED' || error.code === 'PASSKEY_REQUIRED') {
          (set as AuthSet)({ isLoading: false, error: null, token: null, rememberMe: Boolean(values.rememberMe) });
          // Release guard so subsequent 2FA / passkey flows aren't blocked, but
          // keep a short grace window for any in-flight cookie handoff.
          setTimeout(() => { loginGuard.exit(); }, 3_000);
          reportSystemError({
            level: 'error',
            component: 'AuthStore:login',
            message: describeError(err),
            stack: err instanceof Error ? err.stack : undefined,
          });
          throw err;
        }
        // Translated through the backend error code, so the sign-in banner
        // follows the panel language; the raw message stays the fallback.
        const message = getLocalizedErrorMessage(err);
        (set as AuthSet)({ isLoading: false, error: message });
        loginGuard.exit();
        reportSystemError({
          level: 'error',
          component: 'AuthStore:login',
          message: describeError(err),
          stack: err instanceof Error ? err.stack : undefined,
        });
        throw err;
      }
    },
    register: async (values) => {
      const { loginGuard } = await import('../services/api/client');
      loginGuard.enter();
      (set as AuthSet)({ isLoading: true, error: null });
      try {
        const { user } = await authApi.register(values);
        // Cookie-based authentication - tokens stored in HttpOnly cookies
        (set as AuthSet)({ user: { ...user, image: sanitizeImageUrl(user.image) }, token: null, isAuthenticated: true, isLoading: false, isReady: true, sessionCheckFailed: false, error: null });
      } catch (err: unknown) {
        // Field-level failures carry a rule code each, so they can be shown in
        // the panel language; otherwise the error's own code drives the banner.
        const fieldErrors = getLocalizedFieldErrors(err);
        const message = fieldErrors.length
          ? fieldErrors.map((detail) => (detail.field ? `${detail.field}: ${detail.message}` : detail.message)).join(', ')
          : getLocalizedErrorMessage(err);
        (set as AuthSet)({ isLoading: false, error: message });
        loginGuard.exit();
        reportSystemError({
          level: 'error',
          component: 'AuthStore:register',
          message: describeError(err),
          stack: err instanceof Error ? err.stack : undefined,
        });
        throw err;
      } finally {
        setTimeout(() => { loginGuard.exit(); }, 3_000);
      }
    },
    refresh: async () => {
      // With cookie-based auth, always try to refresh - cookies are sent automatically.
      // Deliberately never touches `isReady`: this runs on mount, on SSE events and
      // after profile mutations, so announcing "auth decided" here is what made the
      // router remount (and paint /login) while the session was still unknown.
      const previousState = (get as AuthGet)();
      const wasReady = previousState.isReady;
      const hadAuthenticatedSession = Boolean(previousState.user || previousState.isAuthenticated);
      refreshesInFlight += 1;
      (set as AuthSet)({ isRefreshing: true, error: null });
      try {
        const { user } = await authApi.refresh();
        (set as AuthSet)({
          token: null,
          user: { ...user, image: sanitizeImageUrl(user.image) },
          isAuthenticated: true,
          sessionCheckFailed: false,
          error: null,
        });
      } catch (error: unknown) {
        const { loginGuard } = await import('../services/api/client');
        if (loginGuard.active) {
          // A login / 2FA handshake owns the session right now. Leave it alone:
          // login() sets isAuthenticated and isReady when it completes.
          return;
        }
        const e = error as { status?: number; response?: { status?: number }; retryAfterMs?: number; message?: string };
        const status = e.status ?? e.response?.status;
        const isTransient = status === 429 || status === 408 || (typeof status === 'number' && status >= 500) || status === undefined;
        const isCooldown = e.message === 'Refresh cooldown active';
        if (isTransient || isCooldown) {
          // Keep the session: a 429/408/5xx/network blip is not a sign-out.
          // Record the failure so the caller can explain the state. When this is
          // the boot probe there is no session to keep yet, so App must show its
          // retry screen rather than a bare /login — and a retry that fails the
          // same way must not make that screen disappear.
          (set as AuthSet)(
            wasReady
              ? { error: i18n.t('sessionCheck.failed') }
              : { error: i18n.t('sessionCheck.failed'), sessionCheckFailed: true },
          );
          reportSystemError({
            level: 'warn',
            component: 'AuthStore:refresh',
            message: describeError(error),
            stack: error instanceof Error ? error.stack : undefined,
          });
          throw error;
        }
        localStorage.removeItem('catalyst-auth-token');
        localStorage.removeItem('catalyst-session-token');
        sessionStorage.removeItem('catalyst-auth-token');
        sessionStorage.removeItem('catalyst-session-token');
        (set as AuthSet)({
          token: null,
          user: null,
          isAuthenticated: false,
          sessionCheckFailed: false,
          error: null,
          rememberMe: false,
        });
        // Only the initial anonymous boot probe may preserve the public query
        // cache: protected routes have not rendered yet, and 401 is its expected
        // signed-out answer. Every later 401 keeps the old cleanup and reporting
        // behavior, even if another path already cleared the auth store.
        const isFirstAnonymousProbe = !wasReady && !hadAuthenticatedSession && status === 401;
        if (!isFirstAnonymousProbe) {
          try {
            const { queryClient } = await import('../lib/queryClient');
            queryClient.clear();
          } catch {
            // queryClient may not be available in rare bootstrap failures
          }
          reportSystemError({
            level: 'error',
            component: 'AuthStore:refresh',
            message: describeError(error),
            stack: error instanceof Error ? error.stack : undefined,
          });
        }
        throw error;
      } finally {
        refreshesInFlight = Math.max(0, refreshesInFlight - 1);
        // Overlapping probes (cross-tab init, SSE-triggered refresh) share this
        // flag: the last one to settle owns the transition back to idle.
        if (refreshesInFlight === 0) {
          (set as AuthSet)({ isRefreshing: false });
        }
      }
    },
    init: async () => {
      // The boot probe, and the only path allowed to answer the "is there a
      // session?" question for routing. `refresh()` settles the store first;
      // isReady flips afterwards so no guard sees an unresolved session.
      // Guard: if login is in-flight (loginGuard.active), skip the refresh
      // entirely — login() will set isAuthenticated once it completes, and
      // we must not overwrite that with a stale 401 from the old session.
      const { loginGuard } = await import('../services/api/client');
      if (loginGuard.active) {
        return;
      }
      try {
        await (get as AuthGet)().refresh();
      } finally {
        // `refresh()` already recorded the outcome (including whether the check
        // failed), so this only flips the gate. Clearing the failure flag here
        // would make a failed retry dismiss the retry screen.
        (set as AuthSet)({ isReady: true });
      }
    },
    logout: async (opts?: { stay?: boolean }) => {
      localStorage.removeItem('catalyst-auth');
      (set as AuthSet)({ user: null, token: null, isAuthenticated: false, isReady: true, sessionCheckFailed: false, error: null, rememberMe: false });
      // Drop privileged React Query cache so admin/server data cannot flash
      // if the user signs back in as a different principal.
      try {
        const { queryClient } = await import('../lib/queryClient');
        queryClient.clear();
      } catch {
        // queryClient may not be available in rare bootstrap failures
      }
      if (broadcastChannel) broadcastChannel.postMessage({ type: 'logout' });
      // Fire-and-forget server sign-out, but abort it if the user logs back in
      // before it completes — otherwise the delayed sign-out response destroys
      // the brand-new session cookie, causing an immediate redirect to /login.
      const controller = new AbortController();
      pendingLogoutController = controller;
      try {
        await authApi.logout({ signal: controller.signal });
      } catch {
        // Network/sign-out failure after local clear: do NOT reload (that can
        // rehydrate a still-valid cookie and bounce the user back in). Navigate
        // to login instead.
      } finally {
        // Public flows (e.g. the invite page) re-render into their signed-out
        // branch right where they are — no hard navigation needed.
        if (!opts?.stay && typeof window !== 'undefined' && !window.location.pathname.startsWith('/login')) {
          window.location.assign('/login');
        }
      }
    },
    setUser: (user) => (set as AuthSet)({ user, isAuthenticated: Boolean(user) }),
    setSession: ({ user }) => {
      const current = get as AuthGet;
      (set as AuthSet)({
        user,
        token: current().token,
        rememberMe: current().rememberMe,
        isAuthenticated: true,
        isLoading: false,
        isReady: true,
        sessionCheckFailed: false,
        error: null,
      });
    },
    verifyTwoFactor: async (payload) => {
      const { loginGuard } = await import('../services/api/client');
      loginGuard.enter();
      (set as AuthSet)({ isLoading: true, error: null });
      try {
        const { user } = await authApi.verifyTwoFactor(payload);
        // Cookie-based authentication - tokens stored in HttpOnly cookies
        (set as AuthSet)({
          user: { ...user, image: sanitizeImageUrl(user.image) },
          token: null,
          isAuthenticated: true,
          isLoading: false,
          isReady: true,
          sessionCheckFailed: false,
          error: null,
        });
      } catch (err: unknown) {
        const message = getLocalizedErrorMessage(err);
        (set as AuthSet)({ isLoading: false, error: message });
        loginGuard.exit();
        reportSystemError({
          level: 'error',
          component: 'AuthStore:verify2FA',
          message: describeError(err),
          stack: err instanceof Error ? err.stack : undefined,
        });
        throw err;
      } finally {
        setTimeout(() => { loginGuard.exit(); }, 3_000);
      }
    },
  };
};

export const useAuthStore = create<AuthState>()(
  persist(createAuthState, {
    name: 'catalyst-auth',
    partialize: (state: AuthState) => ({
      rememberMe: state.rememberMe,
    }),
  }),
);

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === 'catalyst-auth') {
      useAuthStore.getState().init().catch(() => {});
    }
  });

  const channel = new BroadcastChannel('catalyst-auth');
  channel.onmessage = (event) => {
    if (event.data?.type === 'logout') {
      useAuthStore.setState({
        user: null, token: null, isAuthenticated: false, isReady: true, sessionCheckFailed: false, rememberMe: false,
      });
      // Best-effort cache clear so other tabs don't flash privileged data.
      import('../lib/queryClient')
        .then(({ queryClient }) => queryClient.clear())
        .catch(() => {});
      window.location.href = '/login';
    }
  };
  broadcastChannel = channel;
}
