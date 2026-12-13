import { createContext, useContext, useState, useCallback, useEffect, type ReactNode } from 'react';
import {
  AUTH_STORAGE_KEYS,
  getJwtExpirationMs,
  getJwtRefreshAtMs,
  getSessionCredentials,
  refreshAccessToken,
  SESSION_CLEARED_EVENT,
  SESSION_UPDATED_EVENT,
  storeLoginSession,
  terminateSession,
} from '@/services/session';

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
  login: (token: string, refreshToken: string, user: AuthUser) => void;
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
  const [user, setUser] = useState<AuthUser | null>(() => parseStoredUser());
  const [token, setToken] = useState<string | null>(() => localStorage.getItem('token'));

  const isAuthenticated = !!token && !!user;

  const login = useCallback((newToken: string, refreshToken: string, newUser: AuthUser) => {
    storeLoginSession(newToken, refreshToken, newUser);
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
      const currentToken = localStorage.getItem('token');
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
    if (expiresAt === undefined || refreshAt === undefined) return undefined;

    let timer: number | undefined;
    const scheduleRefresh = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      const credentials = getSessionCredentials();
      if (credentials.token !== token) return;
      const remaining = (credentials.refreshToken ? refreshAt : expiresAt) - Date.now();
      if (remaining <= 0) {
        void refreshAccessToken(credentials);
        return;
      }
      // Browsers clamp longer timers; reschedule when that boundary is reached.
      timer = window.setTimeout(scheduleRefresh, Math.min(remaining, 2_147_000_000));
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') scheduleRefresh();
    };

    scheduleRefresh();
    window.addEventListener('focus', scheduleRefresh);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener('focus', scheduleRefresh);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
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
