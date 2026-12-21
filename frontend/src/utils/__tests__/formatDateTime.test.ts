import { describe, expect, it } from 'vitest';
import {
  formatDateTime, formatDateTimeMinute, formatHourMinute, formatMonthDay,
  formatTimeOnly, formatUtcTitle, formatZonedIso, parseUtcDate,
} from '../formatDateTime';

describe('UTC time parsing and display', () => {
  it.each([
    '2026-12-21T07:00:00Z', '2026-12-21T15:00:00+08:00', '2026-12-21T02:00:00-0500',
    '2026-12-21T07:00:00', '2026-12-21 07:00:00', new Date('2026-12-21T07:00:00Z'),
    Date.parse('2026-12-21T07:00:00Z'), Date.parse('2026-12-21T07:00:00Z') / 1000,
  ])('parses %s as the same instant', (value) => {
    expect(parseUtcDate(value)?.toISOString()).toBe('2026-12-21T07:00:00.000Z');
  });

  it('retains subsecond precision up to milliseconds and rejects invalid calendar dates', () => {
    expect(parseUtcDate('2026-12-21T07:00:00.123456')?.toISOString()).toBe('2026-12-21T07:00:00.123Z');
    expect(parseUtcDate('2026-12-21')?.toISOString()).toBe('2026-12-21T00:00:00.000Z');
    expect(parseUtcDate('2026-02-30T09:00:00')).toBeNull();
    expect(parseUtcDate('2026-12-21T25:00:00')).toBeNull();
    expect(parseUtcDate('not a date')).toBeNull();
    expect(formatDateTime(undefined, 'UTC')).toBe('-');
  });

  it.each([
    ['UTC', '2026-12-21 07:00:00'],
    ['Asia/Shanghai', '2026-12-21 15:00:00'],
    ['America/New_York', '2026-12-21 02:00:00'],
  ])('displays one instant in %s', (zone, expected) => {
    expect(formatDateTime('2026-12-21T07:00:00', zone)).toBe(expected);
  });

  it('renders midnight as 00 and handles the spring/fall switches', () => {
    expect(formatDateTime('2026-12-20T16:00:00Z', 'Asia/Shanghai')).toBe('2026-12-21 00:00:00');
    expect(formatDateTime('2026-03-08T06:59:59Z', 'America/New_York')).toBe('2026-03-08 01:59:59');
    expect(formatDateTime('2026-03-08T07:00:00Z', 'America/New_York')).toBe('2026-03-08 03:00:00');
    expect(formatDateTime('2026-11-01T06:00:00Z', 'America/New_York')).toBe('2026-11-01 01:00:00');
  });

  it('provides consistent short labels, UTC tooltips and explicit export offsets', () => {
    const time = '2026-12-21T02:00:00.543Z';
    expect(formatDateTimeMinute(time, 'America/New_York')).toBe('2026-12-20 21:00');
    expect(formatMonthDay(time, 'America/New_York')).toBe('12-20');
    expect(formatHourMinute(time, 'America/New_York')).toBe('21:00');
    expect(formatTimeOnly(time, 'America/New_York')).toBe('21:00:00');
    expect(formatUtcTitle(time)).toBe('UTC: 2026-12-21 02:00:00Z');
    expect(formatZonedIso(time, 'America/New_York')).toBe('2026-12-20T21:00:00.543-05:00');
  });
});
