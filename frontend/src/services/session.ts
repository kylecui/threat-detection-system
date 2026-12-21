import Cookies from 'js-cookie';
import axios from 'axios';
import type { AuthUser } from '@/contexts/AuthContext';

export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '/api';

const AUTH_REFRESH_PATH = '/api/v1/auth/refresh';
const AUTH_LOGOUT_PATH = '/api/v1/auth/logout';
const DEFAULT_IDLE_MS = 1_800_000;
const ACTIVITY_WRITE_INTERVAL_MS = 10_000;
export const LAST_ACTIVITY_KEY = 'tds_last_activity_at';
const IDLE_TIMEOUT_KEY = 'tds_idle_timeout_ms';
const ABSOLUTE_EXPIRY_KEY = 'tds_session_absolute_exp_at';
export type SessionEndReason = 'session_expired' | 'idle_timeout';
const SESSION_ID_KEY = 'tds_session_id';
export const AUTH_STORAGE_KEYS = [
  'token', 'refreshToken', 'user', SESSION_ID_KEY, LAST_ACTIVITY_KEY, IDLE_TIMEOUT_KEY, ABSOLUTE_EXPIRY_KEY,
] as const;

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

export interface SessionTimeouts {
  idleTimeoutSeconds?: number;
  absoluteTimeoutSeconds?: number;
}

interface RefreshedSession extends SessionTimeouts {
  token: string;
  refreshToken: string;
  user: AuthUser;
}

let redirectInProgress = false;
let observedActivity: { session: string; at: number } | undefined;
let serverTouch: { session: string; at: number } | undefined;
let tokenStored: { token: string; at: number } | undefined;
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

function storedNumber(key: string): number | undefined {
  const value = Number(localStorage.getItem(key));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function sessionKey({ id, token }: SessionIdentity): string | null {
  return id ?? token;
}

export function getIdleTimeoutMs(): number {
  return storedNumber(IDLE_TIMEOUT_KEY) ?? DEFAULT_IDLE_MS;
}

export function getLastActivityAt(now = Date.now()): number {
  const credentials = getSessionCredentials();
  const persisted = storedNumber(LAST_ACTIVITY_KEY)
    ?? (credentials.token ? getJwtTiming(credentials.token).iat : undefined) ?? now;
  return observedActivity && observedActivity.session === sessionKey(credentials)
    ? Math.max(persisted, observedActivity.at) : persisted;
}

export function isStoredSessionIdleExpired(now = Date.now()): boolean {
  return Boolean(getSessionCredentials().token) && now - getLastActivityAt(now) >= getIdleTimeoutMs();
}

export function getSessionEndReason(now = Date.now()): SessionEndReason | undefined {
  if (isStoredSessionIdleExpired(now)) return 'idle_timeout';
  const absoluteExpiry = storedNumber(ABSOLUTE_EXPIRY_KEY);
  if (absoluteExpiry !== undefined && now >= absoluteExpiry) return 'session_expired';
  return undefined;
}

export function ensureActiveSession(now = Date.now()): boolean {
  const reason = getSessionEndReason(now);
  if (!reason) return true;
  terminateSession(reason);
  return false;
}

export function recordUserActivity(now = Date.now()): boolean {
  const credentials = getSessionCredentials();
  if (!credentials.token || !ensureActiveSession(now)) return false;
  observedActivity = { session: credentials.id ?? credentials.token, at: now };
  const persisted = storedNumber(LAST_ACTIVITY_KEY);
  if (persisted === undefined || now - persisted >= ACTIVITY_WRITE_INTERVAL_MS) {
    localStorage.setItem(LAST_ACTIVITY_KEY, String(now));
  }
  return true;
}

export function getLastServerTouchAt(): number {
  const key = sessionKey(getSessionCredentials());
  return serverTouch && serverTouch.session === key ? serverTouch.at : 0;
}

export function noteServerTouch(identity: SessionIdentity, at = Date.now()): void {
  const current = getSessionCredentials();
  const key = sessionKey(current);
  if (key && current.token && current.id === identity.id && current.token === identity.token) {
    serverTouch = { session: key, at: Math.max(at, getLastServerTouchAt()) };
  }
}

export function hasActivitySinceTokenIssued(token: string): boolean {
  const issuedAt = tokenStored?.token === token ? tokenStored.at : getJwtTiming(token).iat;
  return issuedAt !== undefined && getLastActivityAt() > issuedAt;
}

export function getAbsoluteSessionExpiry(): number | undefined {
  return storedNumber(ABSOLUTE_EXPIRY_KEY);
}

function applyIdleTimeout(seconds?: number): void {
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 60) {
    localStorage.setItem(IDLE_TIMEOUT_KEY, String(seconds * 1000));
  }
}

function storeSession({ token, refreshToken, user, idleTimeoutSeconds }: RefreshedSession): void {
  applyIdleTimeout(idleTimeoutSeconds);
  tokenStored = { token, at: Date.now() };
  localStorage.setItem('refreshToken', refreshToken);
  localStorage.setItem('user', JSON.stringify(user));
  if (user.customerId) localStorage.setItem('customer_id', user.customerId);
  else localStorage.removeItem('customer_id');
  if (user.tenantId) localStorage.setItem('tenant_id', String(user.tenantId));
  else localStorage.removeItem('tenant_id');
  localStorage.setItem('token', token);
  window.dispatchEvent(new CustomEvent(SESSION_UPDATED_EVENT));
}

export function storeLoginSession(token: string, refreshToken: string, user: AuthUser, timeouts: SessionTimeouts = {}): void {
  const now = Date.now();
  const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
  localStorage.setItem(SESSION_ID_KEY, id);
  localStorage.setItem(LAST_ACTIVITY_KEY, String(now));
  localStorage.removeItem(IDLE_TIMEOUT_KEY);
  localStorage.removeItem(ABSOLUTE_EXPIRY_KEY);
  const absolute = timeouts.absoluteTimeoutSeconds;
  if (typeof absolute === 'number' && Number.isFinite(absolute) && absolute >= 60) {
    localStorage.setItem(ABSOLUTE_EXPIRY_KEY, String((getJwtTiming(token).iat ?? now) + absolute * 1000));
  }
  observedActivity = undefined;
  serverTouch = { session: id, at: now };
  storeSession({ token, refreshToken, user, ...timeouts });
}

export function clearStoredSession(): void {
  observedActivity = undefined;
  serverTouch = undefined;
  tokenStored = undefined;
  SESSION_STORAGE_KEYS.forEach((key) => localStorage.removeItem(key));
  SCOPE_COOKIE_KEYS.forEach((key) => {
    Cookies.remove(key);
    Cookies.remove(key, { path: '/' });
  });

  window.dispatchEvent(new CustomEvent(SESSION_CLEARED_EVENT));
}

export function redirectToLogin(
  reason?: SessionEndReason,
  replace: (url: string) => void = (url) => window.location.replace(url),
): boolean {
  if (redirectInProgress || window.location.pathname === '/login') {
    return false;
  }

  redirectInProgress = true;
  const target = reason ? `/login?reason=${reason}` : '/login';
  replace(target);
  return true;
}

export function terminateSession(reason?: SessionEndReason): void {
  const { token, refreshToken } = getSessionCredentials();
  if (token || refreshToken) {
    // Capture the credentials before clearing them, without delaying navigation.
    try {
      const url = axios.getUri({ baseURL: API_BASE_URL, url: AUTH_LOGOUT_PATH });
      void fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ refreshToken }),
        keepalive: true,
      }).catch(() => {});
    } catch {
      // Sign out locally even if sending the request fails.
    }
  }
  clearStoredSession();
  redirectToLogin(reason);
}

export function expireCurrentSession({ id, token }: SessionIdentity, reason: SessionEndReason = 'session_expired'): void {
  const current = getSessionCredentials();
  if (token && current.token && current.id === id
      && (current.token === token || (id !== null && reason === 'idle_timeout'))) {
    terminateSession(reason);
  }
}

async function refreshSession(credentials: SessionCredentials): Promise<string | null> {
  let data: Partial<RefreshedSession> | undefined;
  let idleExpired = false;
  try {
    // Use Axios without the application interceptors and do not send a Bearer token.
    ({ data } = await axios.post<RefreshedSession>(AUTH_REFRESH_PATH, {
      refreshToken: credentials.refreshToken,
    }, { baseURL: API_BASE_URL, timeout: 12_000 }));
  } catch (error) {
    idleExpired = axios.isAxiosError(error) && isIdleSessionFailure(error.response?.data);
  }

  const current = getSessionCredentials();
  if (!sameCredentials(current, credentials)) {
    return current.id === credentials.id ? current.token : null;
  }
  if (!ensureActiveSession()) return null;
  if (!data || typeof data.token !== 'string' || !data.token.trim()
      || typeof data.refreshToken !== 'string' || !data.refreshToken.trim()
      || typeof data.user?.username !== 'string' || !Array.isArray(data.user.roles)) {
    expireCurrentSession(credentials, idleExpired ? 'idle_timeout' : 'session_expired');
    return null;
  }
  storeSession({
    token: data.token, refreshToken: data.refreshToken, user: data.user, idleTimeoutSeconds: data.idleTimeoutSeconds,
  });
  return data.token;
}

export function refreshAccessToken(request: SessionIdentity = getSessionCredentials()): Promise<string | null> {
  const current = getSessionCredentials();
  if (!current.token || current.id !== request.id || !ensureActiveSession()) return Promise.resolve(null);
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

export function isIdleSessionFailure(data: unknown): boolean {
  return Boolean(data && typeof data === 'object'
    && 'code' in data && data.code === 'SESSION_IDLE_EXPIRED');
}

export function isAuthenticationFailure(status: number | undefined, data: unknown): boolean {
  if (status === 401) return true;
  if (status !== 403 || !data || typeof data !== 'object') return false;

  const response = data as { code?: unknown; message?: unknown; error?: unknown };
  const code = typeof response.code === 'string' ? response.code.toUpperCase() : '';
  if (code === 'TOKEN_EXPIRED' || code === 'SESSION_EXPIRED' || code === 'SESSION_IDLE_EXPIRED') return true;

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
