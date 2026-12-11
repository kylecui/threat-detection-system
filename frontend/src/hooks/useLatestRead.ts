import { useCallback, useEffect, useRef } from 'react';

export function useLatestRead() {
  const controller = useRef<AbortController>();
  const cancel = useCallback(() => {
    controller.current?.abort();
    controller.current = undefined;
  }, []);
  const start = useCallback(() => {
    cancel();
    controller.current = new AbortController();
    return controller.current.signal;
  }, [cancel]);
  useEffect(() => cancel, [cancel]);
  return { start, cancel };
}
