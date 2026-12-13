import axios from 'axios';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { deviceControl } from '@/services/deviceControl';
import { storeLoginSession } from '@/services/session';
import type { AuthUser } from '@/contexts/AuthContext';

const user: AuthUser = { id: 1, username: 'user', roles: ['CUSTOMER_USER'] };
const renewal = { token: 'new-access', refreshToken: 'new-refresh', user };

describe('device control event stream authentication', () => {
  beforeEach(() => {
    localStorage.clear();
    storeLoginSession('old-access', 'old-refresh', user);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test.each([401, 403])('refreshes on an authentication failure (%s) and reconnects once', async status => {
    const denied = status === 401 ? new Response(null, { status }) : new Response(
      JSON.stringify({ code: 'TOKEN_EXPIRED' }), { status, headers: { 'Content-Type': 'application/json' } },
    );
    const fetch = vi.fn().mockResolvedValueOnce(denied).mockResolvedValueOnce(new Response(
      'event: control-event\ndata: {}\n\n', { headers: { 'Content-Type': 'text/event-stream' } },
    ));
    vi.stubGlobal('fetch', fetch);
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: renewal });
    const notification = vi.fn();

    await deviceControl.subscribeEvents('customer', 'serial', notification, new AbortController().signal);

    expect(post).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][0]).toMatch(/\/events\/stream$/);
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer old-access');
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe('Bearer new-access');
    expect(notification).toHaveBeenCalledOnce();
  });

  test('defers to polling when the stream rejects the renewed token', async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetch);
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: renewal });

    await expect(deviceControl.subscribeEvents('customer', 'serial', vi.fn(), new AbortController().signal))
      .rejects.toThrow('Event stream unavailable');

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledOnce();
    expect(localStorage.getItem('token')).toBe('new-access');
  });
});
