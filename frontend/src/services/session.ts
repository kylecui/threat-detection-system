import Cookies from 'js-cookie';
import axios from 'axios';
import type { AuthUser } from '@/contexts/AuthContext';

export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '/api';

const AUTH_REFRESH_PATH = '/api/v1/auth/refresh';
const SESSION_ID_KEY = 'tds_session_id';
export const AUTH_STORAGE_KEYS = ['token', 'refreshToken', 'user', SESSION_ID_KEY] as const;

const SESSION_STORAGE_KEYS = [
  ...AUTH_STORAGE_KEYS,
  'customer_id',
  'tenant_id',
  'scope_tenant_id',
  'scope_customer_id',
] as const;

const SCOPE_COOKIE_KEYS = [
  'tds_selected_tenant',
  'tds_selected_customer',
] as const;

export const SESSION_CLEARED_EVENT = 'tds:session-cleared';
export const SESSION_UPDATED_EVENT = 'tds:session-updated';

interface SessionIdentity {
  id: string | null;
  token: string | null;
}

interface SessionCredentials extends SessionIdentity {
  refreshToken: string | null;
}

interface RefreshedSession {
  token: string;
  refreshToken: string;
  user: AuthUser;
}

let redirectInProgress = false;
let inFlight: { credentials: SessionCredentials; promise: Promise<string | null> } | undefined;

export function getSessionCredentials(): SessionCredentials {
  return {
    id: localStorage.getItem(SESSION_ID_KEY),
    token: localStorage.getItem('token'),
    refreshToken: localStorage.getItem('refreshToken'),
  };
}

function sameCredentials(a: SessionCredentials, b: SessionCredentials): boolean {
  return a.id === b.id && a.token === b.token && a.refreshToken === b.refreshToken;
}

function storeSession({ token, refreshToken, user }: RefreshedSession): void {
  localStorage.setItem('refreshToken', refreshToken);
  localStorage.setItem('user', JSON.stringify(user));
  if (user.customerId) localStorage.setItem('customer_id', user.customerId);
  else localStorage.removeItem('customer_id');
  if (user.tenantId) localStorage.setItem('tenant_id', String(user.tenantId));
  else localStorage.removeItem('tenant_id');
  localStorage.setItem('token', token);
  window.dispatchEvent(new CustomEvent(SESSION_UPDATED_EVENT));
}

export function storeLoginSession(token: string, refreshToken: string, user: AuthUser): void {
  const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
  localStorage.setItem(SESSION_ID_KEY, id);
  storeSession({ token, refreshToken, user });
}

export function clearStoredSession(): void {
  SESSION_STORAGE_KEYS.forEach((key) => localStorage.removeItem(key));
  SCOPE_COOKIE_KEYS.forEach((key) => {
    Cookies.remove(key);
    Cookies.remove(key, { path: '/' });
  });

  window.dispatchEvent(new CustomEvent(SESSION_CLEARED_EVENT));
}

export function redirectToLogin(
  reason?: 'session_expired',
  replace: (url: string) => void = (url) => window.location.replace(url),
): boolean {
  if (redirectInProgress || window.location.pathname === '/login') {
    return false;
  }

  redirectInProgress = true;
  const target = reason === 'session_expired'
    ? '/login?reason=session_expired'
    : '/login';
  replace(target);
  return true;
}

export function terminateSession(reason?: 'session_expired'): void {
  clearStoredSession();
  redirectToLogin(reason);
}

export function expireCurrentSession({ id, token }: SessionIdentity): void {
  const current = getSessionCredentials();
  if (token && current.id === id && current.token === token) {
    terminateSession('session_expired');
  }
}

async function refreshSession(credentials: SessionCredentials): Promise<string | null> {
  let data: Partial<RefreshedSession> | undefined;
  try {
    // Use Axios without the application interceptors and do not send a Bearer token.
    ({ data } = await axios.post<RefreshedSession>(AUTH_REFRESH_PATH, {
      refreshToken: credentials.refreshToken,
    }, { baseURL: API_BASE_URL, timeout: 12_000 }));
  } catch {
    // A failed refresh belongs to the credentials that initiated it.
  }

  const current = getSessionCredentials();
  if (!sameCredentials(current, credentials)) {
    return current.id === credentials.id ? current.token : null;
  }
  if (!data || typeof data.token !== 'string' || !data.token.trim()
      || typeof data.refreshToken !== 'string' || !data.refreshToken.trim()
      || typeof data.user?.username !== 'string' || !Array.isArray(data.user.roles)) {
    expireCurrentSession(credentials);
    return null;
  }
  storeSession({ token: data.token, refreshToken: data.refreshToken, user: data.user });
  return data.token;
}

export function refreshAccessToken(request: SessionIdentity = getSessionCredentials()): Promise<string | null> {
  const current = getSessionCredentials();
  if (!current.token || current.id !== request.id) return Promise.resolve(null);
  if (current.token !== request.token) return Promise.resolve(current.token);
  if (inFlight && sameCredentials(inFlight.credentials, current)) return inFlight.promise;
  if (!current.refreshToken) {
    expireCurrentSession(current);
    return Promise.resolve(null);
  }

  const promise = refreshSession(current).finally(() => {
    if (inFlight?.promise === promise) inFlight = undefined;
  });
  inFlight = { credentials: current, promise };
  return promise;
}

function getJwtTiming(token: string): { exp?: number; iat?: number } {
  try {
    const payload = token.split('.')[1];
    if (!payload) return {};

    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const decoded = JSON.parse(window.atob(padded)) as { exp?: unknown; iat?: unknown };
    const asMillis = (value: unknown) => typeof value === 'number' && Number.isFinite(value * 1000)
      ? value * 1000
      : undefined;
    return { exp: asMillis(decoded.exp), iat: asMillis(decoded.iat) };
  } catch {
    return {};
  }
}

export function getJwtExpirationMs(token: string): number | undefined {
  return getJwtTiming(token).exp;
}

export function getJwtRefreshAtMs(token: string): number | undefined {
  const { exp, iat } = getJwtTiming(token);
  if (exp === undefined) return undefined;
  const leadMs = 3 * 60_000;
  return exp - (iat !== undefined && iat < exp ? Math.min(leadMs, (exp - iat) / 2) : leadMs);
}

export function isAuthenticationFailure(status: number | undefined, data: unknown): boolean {
  if (status === 401) return true;
  if (status !== 403 || !data || typeof data !== 'object') return false;

  const response = data as { code?: unknown; message?: unknown; error?: unknown };
  const code = typeof response.code === 'string' ? response.code.toUpperCase() : '';
  if (code === 'TOKEN_EXPIRED' || code === 'SESSION_EXPIRED') return true;

  const details = [response.message, response.error]
    .filter((value): value is string => typeof value === 'string')
    .join(' ');
  return /(?:token|jwt|session|会话|登录|认证).*(?:expired|过期)/i.test(details)
    || /(?:expired|过期).*(?:token|jwt|session|会话|登录|认证)/i.test(details);
}

// Only used by isolated unit tests; production navigation remains one-shot.
export function resetSessionRedirectGuardForTests(): void {
  redirectInProgress = false;
}
