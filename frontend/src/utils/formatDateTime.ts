import { getTimeZone, timeZoneOffsetAt, zonedDateParts } from './timezone';

export type DateValue = string | number | Date | null | undefined;

const isoDateTime = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?)(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/i;

export function parseUtcDate(value: DateValue): Date | null {
  let date: Date;
  if (value instanceof Date) {
    date = value;
  } else if (typeof value === 'number') {
    date = new Date(Math.abs(value) < 1e12 ? value * 1000 : value);
  } else if (typeof value === 'string') {
    const match = isoDateTime.exec(value.trim());
    if (!match) return null;
    const [, day, time = '00:00:00', fraction = '', offset = 'Z'] = match;
    const calendarDay = new Date(day + 'T00:00:00Z');
    if (Number.isNaN(calendarDay.getTime()) || calendarDay.toISOString().slice(0, 10) !== day) return null;
    if (time.startsWith('24:')) return null;
    date = new Date(day + 'T' + time + fraction.slice(0, 4) + offset);
  } else {
    return null;
  }
  return Number.isNaN(date.getTime()) ? null : date;
}

const parts = (value: DateValue, zone: string) => {
  const date = parseUtcDate(value);
  return date ? zonedDateParts(date, zone) : null;
};

export function formatDateTime(value: DateValue, zone = getTimeZone()): string {
  const p = parts(value, zone);
  return p ? [p.year, p.month, p.day].join('-') + ' ' + [p.hour, p.minute, p.second].join(':') : '-';
}

export function formatDateTimeMinute(value: DateValue, zone = getTimeZone()): string {
  const p = parts(value, zone);
  return p ? [p.year, p.month, p.day].join('-') + ' ' + [p.hour, p.minute].join(':') : '-';
}

export function formatMonthDay(value: DateValue, zone = getTimeZone()): string {
  const p = parts(value, zone);
  return p ? p.month + '-' + p.day : '-';
}

export function formatHourMinute(value: DateValue, zone = getTimeZone()): string {
  const p = parts(value, zone);
  return p ? p.hour + ':' + p.minute : '-';
}

export function formatTimeOnly(value: DateValue, zone = getTimeZone()): string {
  const p = parts(value, zone);
  return p ? [p.hour, p.minute, p.second].join(':') : '-';
}

export function formatUtcTitle(value: DateValue): string | undefined {
  const date = parseUtcDate(value);
  if (!date) return undefined;
  const iso = date.toISOString();
  return 'UTC: ' + iso.slice(0, 10) + ' ' + iso.slice(11, 19) + 'Z';
}

/** Export an unambiguous ISO timestamp with the selected zone's offset. */
export function formatZonedIso(value: DateValue, zone: string): string | undefined {
  const date = parseUtcDate(value);
  if (!date) return undefined;
  const offset = timeZoneOffsetAt(date.getTime(), zone);
  const iso = date.toISOString();
  const fraction = (typeof value === 'string' ? isoDateTime.exec(value.trim())?.[3] : undefined) ?? iso.slice(19, 23);
  if (offset === 0 || offset % 60_000 !== 0) return iso.slice(0, 19) + fraction + 'Z';
  const minutes = Math.abs(offset) / 60_000;
  const hours = String(Math.floor(minutes / 60)).padStart(2, '0');
  const rest = String(minutes % 60).padStart(2, '0');
  const wallTime = formatDateTime(date, zone).replace(' ', 'T');
  return wallTime + fraction + (offset < 0 ? '-' : '+') + hours + ':' + rest;
}
