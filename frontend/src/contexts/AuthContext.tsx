import { createContext, useContext, useState, useCallback, useEffect, useRef, type ReactNode } from 'react';
import {
  AUTH_STORAGE_KEYS,
  ensureActiveSession,
  getAbsoluteSessionExpiry,
  getIdleTimeoutMs,
  getJwtExpirationMs,
  getJwtRefreshAtMs,
  getLastActivityAt,
  getLastServerTouchAt,
  getSessionCredentials,
  getSessionEndReason,
  hasActivitySinceTokenIssued,
  LAST_ACTIVITY_KEY,
  recordUserActivity,
  refreshAccessToken,
  SESSION_CLEARED_EVENT,
  SESSION_UPDATED_EVENT,
  storeLoginSession,
  terminateSession,
  type SessionTimeouts,
} from '@/services/session';

import api from '@/services/api';

export type AppRole = 'SUPER_ADMIN' | 'TENANT_ADMIN' | 'CUSTOMER_ADMIN' | 'CUSTOMER_USER';

export interface AuthUser {
  id: number;
  username: string;
  displayName?: string;
  email?: string;
  roles: AppRole[];
  customerId?: string;
  tenantId?: number;
}

interface AuthState {
  user: AuthUser | null;
  token: string | null;
  isAuthenticated: boolean;
}

interface AuthContextValue extends AuthState {
  login: (token: string, refreshToken: string, user: AuthUser, timeouts?: SessionTimeouts) => void;
  logout: () => void;
  hasRole: (role: AppRole) => boolean;
  isSuperAdmin: boolean;
  isTenantAdmin: boolean;
  isCustomerAdmin: boolean;
  isCustomerUser: boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function parseStoredUser(): AuthUser | null {
  try {
    const raw = localStorage.getItem('user');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return {
      id: parsed.id ?? 0,
      username: parsed.username ?? '',
      displayName: parsed.displayName,
      email: parsed.email,
      roles: Array.isArray(parsed.roles) ? parsed.roles as AppRole[] : [],
      customerId: parsed.customerId || undefined,
      tenantId: parsed.tenantId || undefined,
    };
  } catch {
    return null;
  }
}

function sameUser(current: AuthUser | null, next: AuthUser | null): boolean {
  if (!current || !next) return current === next;
  return current.id === next.id && current.username === next.username
    && current.displayName === next.displayName && current.email === next.email
    && current.customerId === next.customerId && current.tenantId === next.tenantId
    && current.roles.length === next.roles.length && current.roles.every(role => next.roles.includes(role));
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState<string | null>(() => getSessionEndReason() ? null : getSessionCredentials().token);
  const [user, setUser] = useState<AuthUser | null>(() => token ? parseStoredUser() : null);
  const keepaliveAttempt = useRef<{ session: string; at: number }>();

  const isAuthenticated = !!token && !!user;

  const login = useCallback((newToken: string, refreshToken: string, newUser: AuthUser, timeouts?: SessionTimeouts) => {
    storeLoginSession(newToken, refreshToken, newUser, timeouts);
  }, []);

  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
    terminateSession();
  }, []);

  const hasRole = useCallback((role: AppRole) => {
    return user?.roles.includes(role) ?? false;
  }, [user]);

  const isSuperAdmin = user?.roles.includes('SUPER_ADMIN') ?? false;
  const isTenantAdmin = user?.roles.includes('TENANT_ADMIN') ?? false;
  const isCustomerAdmin = user?.roles.includes('CUSTOMER_ADMIN') ?? false;
  const isCustomerUser = user?.roles.includes('CUSTOMER_USER') ?? false;

  useEffect(() => {
    const syncSession = () => {
      const currentToken = ensureActiveSession() ? getSessionCredentials().token : null;
      const currentUser = currentToken ? parseStoredUser() : null;
      setToken(currentToken);
      // Scope initialization depends on user identity, so token renewal alone must not restart it.
      setUser(previous => sameUser(previous, currentUser) ? previous : currentUser);
    };
    const handleStorageChange = ({ key, storageArea }: StorageEvent) => {
      if (storageArea && storageArea !== localStorage) return;
      if (key === null || AUTH_STORAGE_KEYS.some(authKey => authKey === key)) syncSession();
    };
    window.addEventListener('storage', handleStorageChange);
    window.addEventListener(SESSION_CLEARED_EVENT, syncSession);
    window.addEventListener(SESSION_UPDATED_EVENT, syncSession);
    recordUserActivity();
    syncSession();
    return () => {
      window.removeEventListener('storage', handleStorageChange);
      window.removeEventListener(SESSION_CLEARED_EVENT, syncSession);
      window.removeEventListener(SESSION_UPDATED_EVENT, syncSession);
    };
  }, []);

  useEffect(() => {
    if (!token) return undefined;

    const expiresAt = getJwtExpirationMs(token);
    const refreshAt = getJwtRefreshAtMs(token);
    const activityEvents = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll', 'mousemove'] as const;
    let timer: number | undefined;
    let lastMouseMove = -Infinity;
    let stopped = false;

    const schedule = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      const credentials = getSessionCredentials();
      const now = Date.now();
      if (stopped || credentials.token !== token || !ensureActiveSession(now)) return;

      const lastActivity = getLastActivityAt(now);
      const idleMs = getIdleTimeoutMs();
      let nextCheck = Math.min(lastActivity + idleMs, getAbsoluteSessionExpiry() ?? Infinity);
      const renewal = credentials.refreshToken ? refreshAt : expiresAt;
      if (renewal !== undefined && hasActivitySinceTokenIssued(token)) {
        if (renewal <= now) {
          void refreshAccessToken(credentials);
          timer = window.setTimeout(schedule, Math.min(nextCheck - now, 2_147_000_000));
          return;
        }
        nextCheck = Math.min(nextCheck, renewal);
      }

      const session = credentials.id ?? token;
      if (keepaliveAttempt.current?.session !== session) keepaliveAttempt.current = { session, at: now };
      const lastTouch = getLastServerTouchAt();
      if (lastActivity > lastTouch) {
        // Short test or deployment policies still need a chance to send a keepalive before expiry.
        const interval = Math.min(120_000, idleMs / 2);
        const due = Math.max(lastTouch, keepaliveAttempt.current.at) + interval;
        if (due <= now) {
          keepaliveAttempt.current.at = now;
          void api.post('/api/v1/auth/keepalive', undefined, { suppressGlobalError: true }).catch(() => {});
          nextCheck = Math.min(nextCheck, now + interval);
        } else {
          nextCheck = Math.min(nextCheck, due);
        }
      }

      timer = window.setTimeout(schedule, Math.min(nextCheck - now, 2_147_000_000));
    };

    const onActivity = (event: Event) => {
      if (!event.isTrusted || document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (event.type === 'mousemove') {
        if (now - lastMouseMove < 30_000) return;
        lastMouseMove = now;
      }
      if (recordUserActivity(now)) schedule();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') schedule();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === LAST_ACTIVITY_KEY) schedule();
    };

    schedule();
    for (const event of activityEvents) window.addEventListener(event, onActivity, { capture: true, passive: true });
    window.addEventListener('focus', schedule);
    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
      for (const event of activityEvents) window.removeEventListener(event, onActivity, true);
      window.removeEventListener('focus', schedule);
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [token]);

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        isAuthenticated,
        login,
        logout,
        hasRole,
        isSuperAdmin,
        isTenantAdmin,
        isCustomerAdmin,
        isCustomerUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
