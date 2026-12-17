import { act, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { MlDataReadiness } from '@/types';
import MlDetection from '..';

const { scope, getDataReadiness } = vi.hoisted(() => ({
  scope: { initialized: true, effectiveCustomerId: 'customer-a', tenantId: 1 },
  getDataReadiness: vi.fn(),
}));

vi.mock('@/contexts/ScopeContext', () => ({ useScope: () => scope }));

vi.mock('@/services/ml', () => ({
  default: {
    getHealth: vi.fn().mockResolvedValue(null),
    getModels: vi.fn().mockResolvedValue([]),
    getBufferStats: vi.fn().mockResolvedValue(null),
    getDriftStatus: vi.fn().mockResolvedValue(null),
    getShadowStats: vi.fn().mockResolvedValue(null),
    getTrainingStatus: vi.fn().mockResolvedValue(null),
    getDataReadiness,
  },
}));

it('drops a previous customer response when the selected customer changes', async () => {
  let resolvePrevious!: (value: MlDataReadiness) => void;
  getDataReadiness
    .mockImplementationOnce(() => new Promise<MlDataReadiness>((resolve) => {
      resolvePrevious = resolve;
    }))
    .mockResolvedValueOnce({ ready: true, sampleCounts: { 1: 97 } });

  const screenView = render(<MlDetection />);
  await waitFor(() => expect(getDataReadiness).toHaveBeenCalledWith('customer-a', 1, expect.any(AbortSignal)));
  const previousSignal = getDataReadiness.mock.calls[0][2] as AbortSignal;

  scope.effectiveCustomerId = 'customer-b';
  screenView.rerender(<MlDetection />);
  expect(await screen.findByText('97', { exact: true })).toBeInTheDocument();
  expect(getDataReadiness).toHaveBeenLastCalledWith('customer-b', 1, expect.any(AbortSignal));
  expect(previousSignal.aborted).toBe(true);

  await act(async () => resolvePrevious({ ready: true, sampleCounts: { 1: 41 } }));
  expect(screen.queryByText('41', { exact: true })).not.toBeInTheDocument();
  expect(screen.getByText('97', { exact: true })).toBeInTheDocument();
});
