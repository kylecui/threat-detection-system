import { expect, it } from 'vitest';
import { formatTimeZoneOffset, zonedDayEndToUtcIso, zonedDayStartToUtcIso } from '../timezone';

it.each([
  ['UTC', 2026, 12, 21, '2026-12-21T00:00:00.000Z', '2026-12-21T23:59:59.999Z'],
  ['Asia/Shanghai', 2026, 12, 21, '2026-12-20T16:00:00.000Z', '2026-12-21T15:59:59.999Z'],
  ['Asia/Kathmandu', 2026, 12, 21, '2026-12-20T18:15:00.000Z', '2026-12-21T18:14:59.999Z'],
  ['America/New_York', 2026, 3, 8, '2026-03-08T05:00:00.000Z', '2026-03-09T03:59:59.999Z'],
  ['America/New_York', 2026, 11, 1, '2026-11-01T04:00:00.000Z', '2026-11-02T04:59:59.999Z'],
  ['America/Sao_Paulo', 2018, 11, 4, '2018-11-04T03:00:00.000Z', '2018-11-05T01:59:59.999Z'],
  ['Pacific/Apia', 2011, 12, 30, '2011-12-30T10:00:00.000Z', '2011-12-30T09:59:59.999Z'],
])('calculates the day bounds for %s on %i-%i-%i', (zone, year, month, day, start, end) => {
  expect(zonedDayStartToUtcIso(year, month, day, zone)).toBe(start);
  expect(zonedDayEndToUtcIso(year, month, day, zone)).toBe(end);
});

it('formats the offset that applies at the instant', () => {
  expect(formatTimeZoneOffset('UTC')).toBe('UTC');
  expect(formatTimeZoneOffset('Asia/Kathmandu')).toBe('UTC+5:45');
  expect(formatTimeZoneOffset('America/New_York', Date.parse('2026-03-08T06:59:59Z'))).toBe('UTC-5');
  expect(formatTimeZoneOffset('America/New_York', Date.parse('2026-03-08T07:00:00Z'))).toBe('UTC-4');
});
