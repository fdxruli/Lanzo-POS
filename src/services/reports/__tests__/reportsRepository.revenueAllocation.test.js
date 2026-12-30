import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => ({ getOverviewReport: vi.fn() }));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: { getState: () => ({ licenseDetails: null }) }
}));

vi.mock('../reportsLocalRepository', () => ({
  reportsLocalRepository: { getOverviewReport: fixtures.getOverviewReport }
}));

import { reportsRepository } from '../reportsRepository';

describe('reportsRepository local profitability fallback', () => {
  beforeEach(() => {
    fixtures.getOverviewReport.mockReset().mockResolvedValue({
      success: true,
      sales: [
        {
          id: 'known-discount-sale',
          total: 90,
          discountTotal: 10,
          saleDiscount: { amount: 10 },
          items: [
            { id: 'line-a', quantity: 1, lineSubtotal: 60, lineTotal: 60, cost: 30 },
            { id: 'line-b', quantity: 1, lineSubtotal: 40, lineTotal: 40, cost: 10 }
          ]
        },
        {
          id: 'unknown-discount-sale',
          total: 90,
          items: [
            { id: 'line-c', quantity: 1, lineSubtotal: 60, lineTotal: 60, cost: 30 },
            { id: 'line-d', quantity: 1, lineSubtotal: 40, lineTotal: 40, cost: 10 },
            { id: 'line-e', quantity: 1, subtotal: 25, cost: 4 }
          ]
        }
      ]
    });
  });

  it('preserves recorded line totals and exposes allocated amounts separately', async () => {
    const result = await reportsRepository.getSalesProfitReport();
    const knownRows = result.rows.filter((row) => row.sale_id === 'known-discount-sale');
    const unknownRows = result.rows.filter((row) => row.sale_id === 'unknown-discount-sale');

    expect(knownRows.map((row) => [row.line_total, row.attributed_line_total, row.sale_discount_allocated])).toEqual([
      [60, 54, 6],
      [40, 36, 4]
    ]);
    expect(unknownRows.map((row) => [row.line_total, row.attributed_line_total, row.gross_profit, row.discount_allocation_status])).toEqual([
      [60, null, null, 'unknown'],
      [40, null, null, 'unknown'],
      [null, null, null, 'unknown']
    ]);
  });
});
