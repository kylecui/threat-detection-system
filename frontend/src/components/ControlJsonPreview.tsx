import type { CSSProperties } from 'react';
import DateTimeText from './DateTimeText';
import { parseUtcDate } from '@/utils/formatDateTime';

const timestampToken = /("(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}[^"\n]*)")(?!\s*:)/g;

export default function ControlJsonPreview({ value, style }: { value: unknown; style?: CSSProperties }) {
  const parts = (JSON.stringify(value, null, 2) ?? '').split(timestampToken);
  return <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', ...style }}>
    {parts.map((part, index) => {
      if (index % 2 === 0) return part;
      const timestamp = part.slice(1, -1);
      return parseUtcDate(timestamp)
        ? <span key={index}>"<DateTimeText value={timestamp} />"</span>
        : part;
    })}
  </pre>;
}
