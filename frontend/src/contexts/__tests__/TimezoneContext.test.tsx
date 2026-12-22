import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { clearStoredSession } from '@/services/session';
import { getBrowserTimeZone, onTimezoneChange, TIMEZONE_STORAGE_KEY } from '@/utils/timezone';
import { useTimezone } from '../TimezoneContext';
import { TimezoneProvider } from '../TimezoneProvider';

afterEach(() => localStorage.clear());

it('falls back to auto for invalid storage and keeps the preference across logout', () => {
  localStorage.setItem(TIMEZONE_STORAGE_KEY, 'Invalid/Zone');
  const { result } = renderHook(() => useTimezone(), { wrapper: TimezoneProvider });
  expect(result.current.preference).toBe('auto');
  expect(result.current.timezone).toBe(getBrowserTimeZone());
  const listener = vi.fn();
  const unsubscribe = onTimezoneChange(listener);
  act(() => { expect(result.current.setPreference('Asia/Shanghai')).toBe(true); });
  expect(listener).toHaveBeenCalledOnce();
  unsubscribe();
  expect(result.current.timezone).toBe('Asia/Shanghai');
  act(() => { expect(result.current.setPreference('Invalid/Zone')).toBe(false); });
  localStorage.setItem('token', 'fixture');
  clearStoredSession();
  expect(localStorage.getItem('token')).toBeNull();
  expect(localStorage.getItem(TIMEZONE_STORAGE_KEY)).toBe('Asia/Shanghai');
});

it('synchronizes valid, invalid and cleared preferences from other tabs', () => {
  const { result } = renderHook(() => useTimezone(), { wrapper: TimezoneProvider });
  function otherTab(value: string | null) {
    act(() => {
      if (value === null) localStorage.removeItem(TIMEZONE_STORAGE_KEY);
      else localStorage.setItem(TIMEZONE_STORAGE_KEY, value);
      window.dispatchEvent(new StorageEvent('storage', { key: TIMEZONE_STORAGE_KEY, newValue: value, storageArea: localStorage }));
    });
  }
  otherTab('Europe/Berlin');
  expect(result.current.timezone).toBe('Europe/Berlin');
  otherTab('Invalid/Zone');
  expect(result.current.preference).toBe('auto');
  otherTab('UTC');
  otherTab(null);
  expect(result.current.preference).toBe('auto');
});
