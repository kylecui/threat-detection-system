import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider, useTheme } from '@/contexts/ThemeContext';
import Overview from '..';

const { line } = vi.hoisted(() => ({ line: vi.fn(() => null) }));
// Vitest's jsdom runner resolves the chart package to its CommonJS entry.
vi.mock('@ant-design/charts/lib/index.js', () => ({ Line: line, Pie: () => null }));
vi.mock('react-i18next', async (importOriginal) => {
  const t = (key: string) => key;
  return { ...await importOriginal<typeof import('react-i18next')>(), useTranslation: () => ({ t }) };
});
vi.mock('@/contexts/ScopeContext', () => ({
  useScope: () => ({ effectiveCustomerId: 'demo', tenantId: 1, initialized: true }),
}));
vi.mock('@/services/threat', () => ({
  default: {
    getOverviewSnapshot: vi.fn().mockResolvedValue({
      statistics: { totalCount: 0 },
      trend: [{ timestamp: '2026-12-21T00:00:00Z', count: 0 }],
    }),
  },
}));

function ThemeToggle() {
  const { toggleTheme } = useTheme();
  return <button onClick={toggleTheme}>Toggle theme</button>;
}

afterEach(() => {
  document.querySelector('#trend-test-colors')?.remove();
  document.documentElement.removeAttribute('data-theme');
  localStorage.removeItem('tds-theme');
  line.mockClear();
});

it('passes computed theme colors to both Canvas axes and updates them after a theme switch', async () => {
  localStorage.setItem('tds-theme', 'light');
  const style = document.createElement('style');
  style.id = 'trend-test-colors';
  style.textContent = `
    :root[data-theme="light"] { --chart-axis: #506172; --line-color: #d0deea; }
    :root[data-theme="dark"] { --chart-axis: rgba(220, 230, 240, 0.7); --line-color: #304050; }
  `;
  document.head.append(style);
  render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <ThemeProvider>
        <ThemeToggle />
        <Overview />
      </ThemeProvider>
    </MemoryRouter>,
  );

  const expectAxis = (color: string | RegExp, stroke: string) => {
    const labelFill = typeof color === 'string' ? color : expect.stringMatching(color);
    expect(line).toHaveBeenLastCalledWith(expect.objectContaining({
      axis: {
        x: expect.objectContaining({ labelFill, lineStroke: stroke }),
        y: expect.objectContaining({ labelFill, gridStroke: stroke }),
      },
    }), expect.anything());
  };

  await waitFor(() => expectAxis('#506172', '#d0deea'), { timeout: 5000 });
  fireEvent.click(screen.getByRole('button', { name: 'Toggle theme' }));
  await waitFor(() => expectAxis(/^rgba\(220,\s*230,\s*240,\s*0\.7\)$/, '#304050'));
});
