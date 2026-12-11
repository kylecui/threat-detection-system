import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearReadCache, readWithCache } from '../readCache';

describe('readWithCache', () => {
  beforeEach(() => {
    clearReadCache();
    localStorage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });

  afterEach(() => vi.useRealTimers());

  it('renders the stale value immediately and coalesces background reads', async () => {
    const loader = vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('next');
    expect(await readWithCache('devices', 'customer-a', loader)).toBe('first');
    vi.setSystemTime(15_000);
    const render = vi.fn();
    const refresh = readWithCache('devices', 'customer-a', loader, { onCached: render });
    const second = readWithCache('devices', 'customer-a', loader);
    expect(render).toHaveBeenCalledWith('first');
    expect(await refresh).toBe('next');
    expect(await second).toBe('next');
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('can refresh an explicit table reload even while its cache is fresh', async () => {
    const loader = vi.fn().mockResolvedValueOnce('cached').mockResolvedValueOnce('latest');
    await readWithCache('devices', 'customer-a', loader);
    const render = vi.fn();
    expect(await readWithCache('devices', 'customer-a', loader, {
      onCached: render, revalidateFresh: true,
    })).toBe('latest');
    expect(render).toHaveBeenCalledWith('cached');
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('isolates values by active customer, tenant and login session', async () => {
    const loader = vi.fn().mockResolvedValue('data');
    localStorage.setItem('token', 'session-a');
    localStorage.setItem('scope_customer_id', 'customer-a');
    await readWithCache('alerts', { page: 0 }, loader);
    localStorage.setItem('scope_customer_id', 'customer-b');
    await readWithCache('alerts', { page: 0 }, loader);
    localStorage.setItem('scope_tenant_id', 'second-tenant');
    await readWithCache('alerts', { page: 0 }, loader);
    localStorage.setItem('token', 'session-b');
    await readWithCache('alerts', { page: 0 }, loader);
    expect(loader).toHaveBeenCalledTimes(4);
  });

  it('ignores a response that was already in flight when a mutation invalidates its cache', async () => {
    let finish!: (value: string) => void;
    const first = readWithCache('threat-list', 1, () => new Promise(resolve => { finish = resolve; }));
    clearReadCache();
    finish('old');
    await first;
    const loader = vi.fn().mockResolvedValue('new');
    expect(await readWithCache('threat-list', 1, loader)).toBe('new');
    expect(loader).toHaveBeenCalledOnce();
  });

  it('cancels the shared request only after its last consumer leaves and starts a new read on return', async () => {
    const first = new AbortController();
    const second = new AbortController();
    let requestSignal: AbortSignal | undefined;
    let finish!: (value: string) => void;
    const load = vi.fn((signal: AbortSignal) => {
      requestSignal = signal;
      return new Promise<string>(resolve => { finish = resolve; });
    });
    const a = readWithCache('devices', 'a', load, { signal: first.signal });
    const b = readWithCache('devices', 'a', load, { signal: second.signal });
    expect(load).toHaveBeenCalledOnce();
    first.abort();
    await expect(a).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestSignal?.aborted).toBe(false);
    second.abort();
    await expect(b).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestSignal?.aborted).toBe(true);

    const replacement = vi.fn().mockResolvedValue('new');
    const result = readWithCache('devices', 'a', replacement);
    finish('discarded');
    await expect(result).resolves.toBe('new');
    await expect(readWithCache('devices', 'a', replacement)).resolves.toBe('new');
    expect(replacement).toHaveBeenCalledOnce();
  });
});
