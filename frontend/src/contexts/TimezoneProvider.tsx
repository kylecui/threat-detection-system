import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { getTimeZone, getTimezonePreference, onTimezoneChange, setTimezonePreference } from '@/utils/timezone';
import { TimezoneContext } from './TimezoneContext';

const initialPreference = () => 'auto';

function subscribe(listener: () => void) {
  const unsubscribe = onTimezoneChange(listener);
  window.addEventListener('focus', listener);
  return () => {
    window.removeEventListener('focus', listener);
    unsubscribe();
  };
}

export function TimezoneProvider({ children }: { children: ReactNode }) {
  const preference = useSyncExternalStore(onTimezoneChange, getTimezonePreference, initialPreference);
  const timezone = useSyncExternalStore(subscribe, getTimeZone, () => 'UTC');
  const value = useMemo(() => ({ preference, timezone, setPreference: setTimezonePreference }), [preference, timezone]);
  return <TimezoneContext.Provider value={value}>{children}</TimezoneContext.Provider>;
}
