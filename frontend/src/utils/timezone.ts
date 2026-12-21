export const TIMEZONE_STORAGE_KEY = 'tds-timezone';

let memoryPreference = 'auto';
let useMemoryPreference = false;
const listeners = new Set<() => void>();
const validZones = new Set<string>();

export function isValidTimeZone(zone: string): boolean {
  if (!zone || /^[+-]/.test(zone)) return false;
  if (validZones.has(zone)) return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    validZones.add(zone);
    return true;
  } catch {
    return false;
  }
}

export function getBrowserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function getTimezonePreference(): string {
  if (useMemoryPreference) return memoryPreference;
  try {
    const stored = window.localStorage.getItem(TIMEZONE_STORAGE_KEY);
    return stored && isValidTimeZone(stored) ? stored : 'auto';
  } catch {
    return memoryPreference;
  }
}

export function getTimeZone(preference = getTimezonePreference()): string {
  return preference === 'auto' ? getBrowserTimeZone() : preference;
}

export function setTimezonePreference(preference: string): boolean {
  if (preference !== 'auto' && !isValidTimeZone(preference)) return false;
  memoryPreference = preference;
  try {
    window.localStorage.setItem(TIMEZONE_STORAGE_KEY, preference);
    useMemoryPreference = false;
  } catch {
    // Keep the preference for this tab when browser storage is unavailable.
    useMemoryPreference = true;
  }
  listeners.forEach(listener => listener());
  return true;
}

export function onTimezoneChange(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    if (event.key === TIMEZONE_STORAGE_KEY || event.key === null) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

const DAY = 86_400_000;
const SIX_HOURS = DAY / 4;
const datePartsFormatters = new Map<string, Intl.DateTimeFormat>();

export function zonedDateParts(value: Date | number, zone: string) {
  let formatter = datePartsFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    datePartsFormatters.set(zone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(value).map(({ type, value: part }) => [type, part]));
  return {
    year: parts.year.padStart(4, '0'), month: parts.month, day: parts.day,
    hour: parts.hour, minute: parts.minute, second: parts.second,
  };
}

export function timeZoneOffsetAt(time: number, zone: string): number {
  const parts = zonedDateParts(time, zone);
  const wallTime = Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`);
  return wallTime - Math.floor(time / 1000) * 1000;
}

export function formatTimeZoneOffset(zone: string, now = Date.now()): string {
  const offset = timeZoneOffsetAt(now, zone);
  if (offset === 0) return 'UTC';
  const minutes = Math.abs(Math.trunc(offset / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `UTC${offset < 0 ? '-' : '+'}${hours}${rest ? `:${String(rest).padStart(2, '0')}` : ''}`;
}

function dayWindow(year: number, month: number, day: number, zone: string): [number, number] {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  const wallStart = date.getTime();
  const wallEnd = wallStart + DAY;
  if (zone === 'UTC') return [wallStart, wallEnd];

  // Intersect the civil day with each constant-offset interval around it.
  // A missing midnight or entirely skipped day has no fictitious instant.
  const searchEnd = wallEnd + DAY;
  let intervalStart = wallStart - DAY;
  let offset = timeZoneOffsetAt(intervalStart, zone);
  let first = Infinity;
  let last = -Infinity;
  let nextDay = Infinity;
  const include = (end: number) => {
    const startInDay = Math.max(intervalStart, wallStart - offset);
    const endInDay = Math.min(end, wallEnd - offset);
    if (startInDay < endInDay) {
      first = Math.min(first, startInDay);
      last = Math.max(last, endInDay);
    }
    const startAfterDay = Math.max(intervalStart, wallEnd - offset);
    if (startAfterDay < end) nextDay = Math.min(nextDay, startAfterDay);
  };
  for (let sample = intervalStart + SIX_HOURS; sample <= searchEnd; sample += SIX_HOURS) {
    const nextOffset = timeZoneOffsetAt(sample, zone);
    if (nextOffset === offset) continue;
    let low = sample - SIX_HOURS;
    let high = sample;
    while (high - low > 1) {
      const mid = low + Math.floor((high - low) / 2);
      if (timeZoneOffsetAt(mid, zone) === offset) low = mid;
      else high = mid;
    }
    include(high);
    intervalStart = high;
    offset = nextOffset;
  }
  include(searchEnd);
  return Number.isFinite(first) ? [first, last] : [nextDay, nextDay];
}

export function zonedDayStartToUtcIso(year: number, month: number, day: number, zone: string): string {
  return new Date(dayWindow(year, month, day, zone)[0]).toISOString();
}

export function zonedDayEndToUtcIso(year: number, month: number, day: number, zone: string): string {
  return new Date(dayWindow(year, month, day, zone)[1] - 1).toISOString();
}
