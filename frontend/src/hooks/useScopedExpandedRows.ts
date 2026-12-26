import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';

type RowState<T> =
  | { status: 'loading' }
  | { status: 'ready'; value: T }
  | { status: 'error'; page: number };

export function useScopedExpandedRows<T>(
  scope: string,
  fetchRows: (key: string, signal: AbortSignal, page: number) => Promise<T>,
) {
  const scopeToken = useMemo(() => ({ scope }), [scope]);
  const active = useRef<typeof scopeToken>();
  const requests = useRef(new Map<string, AbortController>());
  const [state, setState] = useState<{
    scope: typeof scopeToken;
    keys: string[];
    rows: Record<string, RowState<T>>;
  }>(() => ({ scope: scopeToken, keys: [], rows: {} }));
  const current = state.scope === scopeToken ? state : undefined;

  useLayoutEffect(() => {
    active.current = scopeToken;
    setState({ scope: scopeToken, keys: [], rows: {} });
    const pending = requests.current;
    return () => {
      active.current = undefined;
      pending.forEach(controller => controller.abort());
      pending.clear();
    };
  }, [scopeToken]);

  const isCurrent = useCallback(() => active.current === scopeToken, [scopeToken]);

  const load = async (key: string, reload = false, page = 0) => {
    if (!isCurrent()) return;
    const pending = requests.current.get(key);
    if (!reload && (pending || current?.rows[key]?.status === 'ready')) return;

    pending?.abort();
    const controller = new AbortController();
    requests.current.set(key, controller);
    const setRow = (row: RowState<T>) => {
      if (controller.signal.aborted || !isCurrent()) return;
      setState(previous => previous.scope === scopeToken
        ? { ...previous, rows: { ...previous.rows, [key]: row } }
        : previous);
    };
    setRow({ status: 'loading' });
    try {
      setRow({ status: 'ready', value: await fetchRows(key, controller.signal, page) });
    } catch {
      setRow({ status: 'error', page });
    } finally {
      if (requests.current.get(key) === controller) requests.current.delete(key);
    }
  };

  const expand = (expanded: boolean, key: string) => {
    if (!isCurrent()) return;
    setState(previous => previous.scope === scopeToken ? {
      ...previous,
      keys: expanded ? [...new Set([...previous.keys, key])] : previous.keys.filter(value => value !== key),
    } : previous);
    if (expanded) void load(key);
  };

  const invalidate = (key: string) => {
    if (!isCurrent()) return;
    requests.current.get(key)?.abort();
    requests.current.delete(key);
    setState(previous => {
      if (previous.scope !== scopeToken) return previous;
      const rows = { ...previous.rows };
      delete rows[key];
      return { ...previous, rows };
    });
  };

  return { expandedKeys: current?.keys ?? [], rows: current?.rows ?? {}, expand, load, invalidate, isCurrent };
}
