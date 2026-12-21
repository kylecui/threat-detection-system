import type { ReactNode } from 'react';
import { useTimezone } from '@/contexts/TimezoneContext';
import { formatDateTime, formatDateTimeMinute, formatTimeOnly, formatUtcTitle, parseUtcDate, type DateValue } from '@/utils/formatDateTime';

const formatters = { second: formatDateTime, minute: formatDateTimeMinute, time: formatTimeOnly };

export default function DateTimeText({ value, precision = 'second', className, extraTitle, children }: {
  value: DateValue;
  precision?: keyof typeof formatters;
  className?: string;
  extraTitle?: string;
  children?: (formatted: string) => ReactNode;
}) {
  const { timezone } = useTimezone();
  const date = parseUtcDate(value);
  const title = [formatUtcTitle(date), extraTitle].filter(Boolean).join('\n') || undefined;
  if (!date) return extraTitle ? <span title={title}>-</span> : '-';
  const display = formatters[precision](date, timezone);
  return <time dateTime={date.toISOString()} title={title} className={className}>
    {children ? children(display) : display}
  </time>;
}
