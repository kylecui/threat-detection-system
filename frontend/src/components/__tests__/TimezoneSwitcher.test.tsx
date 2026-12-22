import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { TimezoneProvider } from '@/contexts/TimezoneProvider';
import DateTimeText from '../DateTimeText';
import TimezoneSwitcher from '../TimezoneSwitcher';

afterEach(() => localStorage.clear());

it('keeps an invalid custom zone inline and updates the displayed clock when a valid zone is applied', () => {
  localStorage.setItem('tds-timezone', 'UTC');
  render(<TimezoneProvider>
    <TimezoneSwitcher />
    <DateTimeText value="2026-12-21T07:00:00.123456" extraTitle="Raw device time" />
  </TimezoneProvider>);
  const original = screen.getByText('2026-12-21 07:00:00');
  expect(original).toHaveAttribute('dateTime', '2026-12-21T07:00:00.123Z');
  expect(original).toHaveAttribute('title', 'UTC: 2026-12-21 07:00:00Z\nRaw device time');
  const trigger = screen.getByRole('button', { name: 'app.timezone.switch' });
  fireEvent.click(trigger);
  const input = screen.getByRole('textbox', { name: 'app.timezone.custom' });
  const submit = screen.getByRole('button', { name: 'app.timezone.apply' });
  fireEvent.change(input, { target: { value: 'Bogus/Zone' } });
  fireEvent.click(submit);
  expect(screen.getByRole('alert')).toHaveTextContent('app.timezone.invalid');
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  expect(localStorage.getItem('tds-timezone')).toBe('UTC');
  fireEvent.change(input, { target: { value: 'Europe/Berlin' } });
  fireEvent.click(submit);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(localStorage.getItem('tds-timezone')).toBe('Europe/Berlin');
  expect(screen.getByText('2026-12-21 08:00:00')).toBe(original);
});
