import axios from 'axios';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  clearStoredSession,
  getJwtExpirationMs,
  getSessionCredentials,
  isAuthenticationFailure,
  redirectToLogin,
  refreshAccessToken,
  resetSessionRedirectGuardForTests,
  SESSION_UPDATED_EVENT,
  storeLoginSession,
} from '@/services/session';

const user = { id: 7, username: 'admin', roles: ['SUPER_ADMIN'] as const };
const renewedUser = { ...user, roles: [...user.roles], displayName: 'Updated' };
const renewal = { token: 'access-new', refreshToken: 'refresh-new', user: renewedUser };

describe('session service', () => {
  beforeEach(() => {
    localStorage.clear();
    document.cookie = 'tds_selected_tenant=; Max-Age=0; path=/';
    document.cookie = 'tds_selected_customer=; Max-Age=0; path=/';
    resetSessionRedirectGuardForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('clears all auth and scope state including cookies', () => {
    for (const key of [
      'token', 'refreshToken', 'user', 'customer_id', 'tenant_id',
      'scope_tenant_id', 'scope_customer_id',
    ]) {
      localStorage.setItem(key, 'value');
    }
    document.cookie = 'tds_selected_tenant=7; path=/';
    document.cookie = 'tds_selected_customer=customer-a; path=/';

    clearStoredSession();

    expect(localStorage.length).toBe(0);
    expect(document.cookie).not.toContain('tds_selected_tenant');
    expect(document.cookie).not.toContain('tds_selected_customer');
  });

  test('redirects once with an explicit expiry reason', () => {
    const replace = vi.fn();

    expect(redirectToLogin('session_expired', replace)).toBe(true);
    expect(redirectToLogin('session_expired', replace)).toBe(false);
    expect(replace).toHaveBeenCalledOnce();
    expect(replace).toHaveBeenCalledWith('/login?reason=session_expired');
  });

  test('decodes base64url JWT expiration', () => {
    const payload = btoa(JSON.stringify({ exp: 1_800_000_000 }))
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

    expect(getJwtExpirationMs(`header.${payload}.signature`)).toBe(1_800_000_000_000);
    expect(getJwtExpirationMs('malformed')).toBeUndefined();
  });

  test('distinguishes authentication expiry from ordinary authorization denial', () => {
    expect(isAuthenticationFailure(401, {})).toBe(true);
    expect(isAuthenticationFailure(403, { code: 'TOKEN_EXPIRED' })).toBe(true);
    expect(isAuthenticationFailure(403, { message: 'JWT session expired' })).toBe(true);
    expect(isAuthenticationFailure(403, { code: 'ACCESS_DENIED' })).toBe(false);
    expect(isAuthenticationFailure(403, { code: 'UNAUTHORIZED' })).toBe(false);
  });

  test('shares one refresh, stores the complete response and reuses the token for a late 401', async () => {
    storeLoginSession('access-old', 'refresh-old', renewedUser);
    const original = getSessionCredentials();
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: renewal });
    const updated = vi.fn();
    window.addEventListener(SESSION_UPDATED_EVENT, updated, { once: true });

    const first = refreshAccessToken(original);
    expect(refreshAccessToken(original)).toBe(first);
    await expect(first).resolves.toBe('access-new');
    await expect(refreshAccessToken(original)).resolves.toBe('access-new');

    expect(post).toHaveBeenCalledExactlyOnceWith('/api/v1/auth/refresh', { refreshToken: 'refresh-old' }, {
      baseURL: '/api', timeout: 12_000,
    });
    expect(localStorage.getItem('token')).toBe(renewal.token);
    expect(localStorage.getItem('refreshToken')).toBe(renewal.refreshToken);
    expect(JSON.parse(localStorage.getItem('user')!)).toEqual(renewedUser);
    expect(updated).toHaveBeenCalledOnce();
  });

  test.each([401, 403, undefined])('failed refresh (%s) clears the session and redirects once', async (status) => {
    storeLoginSession('access-old', 'expired-refresh', renewedUser);
    localStorage.setItem('scope_customer_id', 'customer-a');
    const post = vi.spyOn(axios, 'post').mockRejectedValue({ response: { status } });
    const replace = vi.fn();
    vi.stubGlobal('window', {
      location: { pathname: '/overview', replace },
      dispatchEvent: window.dispatchEvent.bind(window),
    });

    await expect(Promise.all([refreshAccessToken(), refreshAccessToken()])).resolves.toEqual([null, null]);

    expect(post).toHaveBeenCalledOnce();
    expect(localStorage.length).toBe(0);
    expect(replace).toHaveBeenCalledExactlyOnceWith('/login?reason=session_expired');
  });

  test('an old refresh cannot replace a new login, even for the same user', async () => {
    storeLoginSession('access-old', 'refresh-old', renewedUser);
    vi.spyOn(axios, 'post').mockResolvedValue({ data: renewal });
    const pending = refreshAccessToken();

    clearStoredSession();
    storeLoginSession('relogin-access', 'relogin-refresh', renewedUser);

    await expect(pending).resolves.toBeNull();
    expect(localStorage.getItem('token')).toBe('relogin-access');
    expect(localStorage.getItem('refreshToken')).toBe('relogin-refresh');
  });

  test('a failed refresh after another tab renewed the session keeps the newer credentials', async () => {
    storeLoginSession('access-old', 'refresh-old', renewedUser);
    vi.spyOn(axios, 'post').mockRejectedValue({ response: { status: 401 } });
    const pending = refreshAccessToken();
    localStorage.setItem('refreshToken', 'other-tab-refresh');
    localStorage.setItem('token', 'other-tab-access');

    await expect(pending).resolves.toBe('other-tab-access');
    expect(localStorage.getItem('refreshToken')).toBe('other-tab-refresh');
  });
});
