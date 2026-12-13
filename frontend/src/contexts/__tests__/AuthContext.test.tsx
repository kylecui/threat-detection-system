import { type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import axios from 'axios';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AuthProvider, useAuth, type AuthUser } from '@/contexts/AuthContext';
import { resetSessionRedirectGuardForTests } from '@/services/session';

function wrapper({ children }: { children: ReactNode }) {
  return <AuthProvider>{children}</AuthProvider>;
}

const hour = 3_600_000;
const start = 1_800_000_000_000;
const user: AuthUser = { id: 1, username: 'user', roles: ['CUSTOMER_USER'] };

function tokenFor(issuedAt: number) {
  const payload = btoa(JSON.stringify({ iat: issuedAt / 1000, exp: (issuedAt + hour) / 1000 }));
  return `header.${payload}.signature`;
}

function seedSession(refreshToken = 'old-refresh') {
  localStorage.setItem('token', tokenFor(start));
  localStorage.setItem('refreshToken', refreshToken);
  localStorage.setItem('user', JSON.stringify(user));
}

describe('AuthContext', () => {
  beforeEach(() => {
    localStorage.clear();
    resetSessionRedirectGuardForTests();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('login stores token and user in localStorage', () => {
    const { result } = renderHook(() => useAuth(), { wrapper });
    const user: AuthUser = {
      id: 10,
      username: 'admin',
      roles: ['SUPER_ADMIN'],
      customerId: 'cust-1',
      tenantId: 100,
    };

    act(() => {
      result.current.login('token-1', 'refresh-1', user);
    });

    expect(localStorage.getItem('token')).toBe('token-1');
    expect(localStorage.getItem('refreshToken')).toBe('refresh-1');
    expect(localStorage.getItem('user')).toBe(JSON.stringify(user));
    expect(localStorage.getItem('customer_id')).toBe('cust-1');
    expect(localStorage.getItem('tenant_id')).toBe('100');
    expect(result.current.isAuthenticated).toBe(true);
    expect(result.current.user?.username).toBe('admin');
  });

  test('logout clears localStorage auth values', () => {
    localStorage.setItem('token', 'existing-token');
    localStorage.setItem('refreshToken', 'existing-refresh');
    localStorage.setItem('user', JSON.stringify({ id: 1, username: 'u', roles: ['CUSTOMER_USER'] }));
    localStorage.setItem('customer_id', 'cust-2');
    localStorage.setItem('tenant_id', '22');
    localStorage.setItem('scope_tenant_id', '22');
    localStorage.setItem('scope_customer_id', 'cust-2');
    document.cookie = 'tds_selected_tenant=22; path=/';
    document.cookie = 'tds_selected_customer=cust-2; path=/';

    const { result } = renderHook(() => useAuth(), { wrapper });

    act(() => {
      result.current.logout();
    });

    expect(localStorage.getItem('token')).toBeNull();
    expect(localStorage.getItem('refreshToken')).toBeNull();
    expect(localStorage.getItem('user')).toBeNull();
    expect(localStorage.getItem('customer_id')).toBeNull();
    expect(localStorage.getItem('tenant_id')).toBeNull();
    expect(localStorage.getItem('scope_tenant_id')).toBeNull();
    expect(localStorage.getItem('scope_customer_id')).toBeNull();
    expect(document.cookie).not.toContain('tds_selected_tenant');
    expect(document.cookie).not.toContain('tds_selected_customer');
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.user).toBeNull();
  });

  test('throws when useAuth called outside provider', () => {
    expect(() => renderHook(() => useAuth())).toThrow('useAuth must be used within AuthProvider');
  });

  test('initial state is read from localStorage', () => {
    localStorage.setItem('token', 'bootstrap-token');
    localStorage.setItem(
      'user',
      JSON.stringify({
        id: 99,
        username: 'bootstrap-user',
        roles: ['TENANT_ADMIN'],
      }),
    );

    const { result } = renderHook(() => useAuth(), { wrapper });

    expect(result.current.token).toBe('bootstrap-token');
    expect(result.current.user?.username).toBe('bootstrap-user');
    expect(result.current.isAuthenticated).toBe(true);
  });

  test('role-based properties are computed correctly', () => {
    localStorage.setItem('token', 'token-role');
    localStorage.setItem(
      'user',
      JSON.stringify({
        id: 50,
        username: 'tenant',
        roles: ['TENANT_ADMIN', 'CUSTOMER_USER'],
      }),
    );

    const { result } = renderHook(() => useAuth(), { wrapper });

    expect(result.current.isSuperAdmin).toBe(false);
    expect(result.current.isTenantAdmin).toBe(true);
    expect(result.current.isCustomerUser).toBe(true);
    expect(result.current.hasRole('TENANT_ADMIN')).toBe(true);
    expect(result.current.hasRole('SUPER_ADMIN')).toBe(false);
  });

  test('refreshes three minutes before expiry and synchronizes the new user and token', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(start);
    seedSession();
    const lead = 3 * 60_000;
    const newToken = tokenFor(start + hour - lead);
    const newUser = { ...user, roles: ['CUSTOMER_ADMIN'], displayName: 'Updated user' };
    const post = vi.spyOn(axios, 'post').mockResolvedValue({
      data: { token: newToken, refreshToken: 'next-refresh', user: newUser },
    });
    const { result } = renderHook(() => useAuth(), { wrapper });

    await act(() => vi.advanceTimersByTimeAsync(hour - lead - 1));
    expect(post).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));

    expect(post).toHaveBeenCalledOnce();
    expect(result.current.token).toBe(newToken);
    expect(result.current.user?.displayName).toBe('Updated user');
    expect(result.current.isCustomerAdmin).toBe(true);
    expect(localStorage.getItem('refreshToken')).toBe('next-refresh');
  });

  test.each(['focus', 'visibilitychange'])('recovers after sleep beyond expiry on %s', async (event) => {
    vi.useFakeTimers();
    vi.setSystemTime(start);
    seedSession();
    const wake = start + hour + 60_000;
    const recovered = tokenFor(wake);
    const post = vi.spyOn(axios, 'post').mockResolvedValue({
      data: { token: recovered, refreshToken: 'next-refresh', user },
    });
    const { result } = renderHook(() => useAuth(), { wrapper });

    vi.setSystemTime(wake);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    await act(async () => {
      (event === 'focus' ? window : document).dispatchEvent(new Event(event));
      window.dispatchEvent(new Event('focus'));
    });

    expect(post).toHaveBeenCalledOnce();
    expect(result.current.isAuthenticated).toBe(true);
    expect(result.current.token).toBe(recovered);
  });

  test('updates from another tab and clears React state when its session ends', () => {
    seedSession();
    const { result } = renderHook(() => useAuth(), { wrapper });
    const previousUser = result.current.user;
    act(() => {
      localStorage.setItem('token', 'access-from-another-tab');
      window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage, key: 'token' }));
    });
    expect(result.current.token).toBe('access-from-another-tab');
    expect(result.current.user).toBe(previousUser);

    act(() => {
      localStorage.setItem('user', JSON.stringify({ ...user, roles: ['CUSTOMER_ADMIN'] }));
      window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage, key: 'user' }));
    });
    expect(result.current.isCustomerAdmin).toBe(true);

    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
    });
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.user).toBeNull();
  });
});
