import { createContext, useContext } from 'react';
import { getTimeZone, getTimezonePreference, setTimezonePreference } from '@/utils/timezone';

interface TimezoneContextValue {
  preference: string;
  timezone: string;
  setPreference: (preference: string) => boolean;
}

export const TimezoneContext = createContext<TimezoneContextValue | undefined>(undefined);

export function useTimezone(): TimezoneContextValue {
  const context = useContext(TimezoneContext);
  return context ?? { preference: getTimezonePreference(), timezone: getTimeZone(), setPreference: setTimezonePreference };
}
