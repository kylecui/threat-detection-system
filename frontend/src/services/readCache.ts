const FRESH_MS = 3_000;
const MAX_AGE_MS = 45_000;
const MAX_ENTRIES = 100;

interface Entry {
  savedAt: number;
  value?: unknown;
  pending?: PendingRead;
}

interface PendingRead {
  controller: AbortController;
  promise: Promise<unknown>;
  consumers: number;
}

interface ReadOptions<T> {
  onCached?: (value: T) => void;
  revalidateFresh?: boolean;
  signal?: AbortSignal;
}

const cache = new Map<string, Entry>();
let lastToken: string | null = null;

export function clearReadCache() {
  cache.clear();
}

function scope() {
  const token = localStorage.getItem('token');
  if (token !== lastToken) {
    clearReadCache();
    lastToken = token;
  }
  return [
    localStorage.getItem('scope_customer_id') ?? localStorage.getItem('customer_id'),
    localStorage.getItem('scope_tenant_id') ?? localStorage.getItem('tenant_id'),
  ];
}

export async function readWithCache<T>(
  resource: string,
  params: unknown,
  load: (signal: AbortSignal) => Promise<T>,
  { onCached, revalidateFresh = false, signal }: ReadOptions<T> = {},
): Promise<T> {
  signal?.throwIfAborted();
  const key = JSON.stringify([resource, ...scope(), params]);
  const entry = cache.get(key) ?? { savedAt: 0 };
  const age = Date.now() - entry.savedAt;
  if (age <= MAX_AGE_MS && entry.value !== undefined) {
    const cached = entry.value as T;
    onCached?.(cached);
    if (!revalidateFresh && age < FRESH_MS) return cached;
  }
  if (entry.pending && !entry.pending.controller.signal.aborted) {
    return consume<T>(entry.pending, signal);
  }

  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }

  const controller = new AbortController();
  const promise = load(controller.signal).then((value) => {
    controller.signal.throwIfAborted();
    entry.value = value;
    entry.savedAt = Date.now();
    return value;
  }).finally(() => {
    if (entry.pending === pending) entry.pending = undefined;
  });
  const pending = { controller, promise, consumers: 0 };
  entry.pending = pending;
  return consume<T>(pending, signal);
}

function consume<T>(pending: PendingRead, signal?: AbortSignal): Promise<T> {
  pending.consumers += 1;
  return new Promise<T>((resolve, reject) => {
    let finished = false;
    const detach = () => {
      if (finished) return false;
      finished = true;
      pending.consumers -= 1;
      signal?.removeEventListener('abort', abort);
      return true;
    };
    const abort = () => {
      if (!detach()) return;
      if (pending.consumers === 0) pending.controller.abort();
      reject(signal?.reason);
    };
    pending.promise.then(
      value => { if (detach()) resolve(value as T); },
      error => { if (detach()) reject(error); },
    );
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
