import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => ({ getOverviewReport: vi.fn() }));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: { getState: () => ({ licenseDetails: null }) }
}));

vi.mock('../reportsLocalRepository', () => ({
  reportsLocalRepository: { getOverviewReport: fixtures.getOverviewReport }
}));

import { reportsRepository } from '../reportsRepository';

describe('reportsRepository local laboratory history', () => {
  beforeEach(() => {
    fixtures.getOverviewReport.mockReset().mockResolvedValue({
      sales: [
        { id: 'lab-b-sale', status: 'closed', items: [{ laboratoryIdSnapshot: 'lab-b' }] },
        { id: 'lab-a-sale', status: 'closed', items: [{ laboratoryIdSnapshot: 'lab-a' }] },
        { id: 'unknown-sale', status: 'closed', items: [{ laboratoryIdSnapshot: null }] }
      ]
    });
  });

  it('filters all local sales by historical identity before applying offset and limit', async () => {
    const result = await reportsRepository.getSalesFinalHistory({
      laboratoryId: 'lab-a', dateFrom: '2026-11-01T00:00:00.000Z',
      dateTo: '2026-12-01T00:00:00.000Z', limit: 1, offset: 0
    });

    expect(fixtures.getOverviewReport).toHaveBeenCalledWith(expect.objectContaining({
      dateRange: { start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z' }
    }));
    expect(result.rows.map((sale) => sale.id)).toEqual(['lab-a-sale']);
    expect(result.totalCount).toBe(1);
    expect(result.hasMore).toBe(false);
  });

  it('selects only rows with no stored canonical identity for the unknown filter', async () => {
    const result = await reportsRepository.getSalesFinalHistory({
      laboratoryId: '__unknown__', limit: 1, offset: 0
    });

    expect(result.rows.map((sale) => sale.id)).toEqual(['unknown-sale']);
    expect(result.totalCount).toBe(1);
  });
});
