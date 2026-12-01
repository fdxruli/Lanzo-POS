import { describe, expect, it, vi } from 'vitest';
import {
  SALE_STATUS,
  buildDailyStatsFromSales,
  getLegacyFinancialSaleStatus,
  isFinanciallyClosedSale
} from '../../sales/financialStats';

describe('financialStats', () => {
  it('preserva cancelaciones legacy al mapear status financiero', () => {
    expect(getLegacyFinancialSaleStatus({ fulfillmentStatus: 'cancelled' })).toBe(SALE_STATUS.CANCELLED);
    expect(getLegacyFinancialSaleStatus({ fulfillmentStatus: 'completed' })).toBe(SALE_STATUS.CLOSED);
    expect(getLegacyFinancialSaleStatus({})).toBe(SALE_STATUS.CLOSED);
  });

  it('conserva como desconocido el costo histórico ausente aunque el catálogo tenga costo actual', () => {
    const logger = { warn: vi.fn() };
    const stats = buildDailyStatsFromSales(
      [
        {
          id: 'sale-closed',
          status: SALE_STATUS.CLOSED,
          timestamp: '2026-03-12T12:00:00.000Z',
          total: 20,
          items: [{ id: 'prod-1', quantity: 2, price: 10 }]
        },
        {
          id: 'sale-open',
          status: SALE_STATUS.OPEN,
          timestamp: '2026-03-12T13:00:00.000Z',
          total: 50,
          items: [{ id: 'prod-1', quantity: 5, price: 10 }]
        },
        {
          id: 'sale-cancelled',
          status: SALE_STATUS.CANCELLED,
          timestamp: '2026-03-12T14:00:00.000Z',
          total: 30,
          items: [{ id: 'prod-1', quantity: 3, price: 10 }]
        }
      ],
      new Map([['prod-1', 4]]),
      logger
    );

    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({
      id: '2026-03-12',
      date: '2026-03-12',
      revenue: 20,
      validRevenue: 0,
      unconfirmedRevenue: 20,
      unreliableProfitDueToMissingCosts: 20,
      profit: 0,
      orders: 1,
      itemsSold: 2,
      hasMissingCosts: true,
      qualityStatus: 'blocked',
      shouldBlockProfitAnalysis: true
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('trata costo cero capturado como costo válido y no usa el costo actual del catálogo', () => {
    const [stats] = buildDailyStatsFromSales(
      [{
        id: 'sale-zero-cost',
        status: SALE_STATUS.CLOSED,
        timestamp: '2026-03-12T12:00:00.000Z',
        total: 20,
        items: [{ id: 'prod-1', quantity: 2, price: 10, lineTotal: 20, cost: 0, costCapturedAtSale: true }]
      }],
      new Map([['prod-1', 4]])
    );

    expect(stats).toMatchObject({
      revenue: 20,
      validRevenue: 20,
      unconfirmedRevenue: 0,
      profit: 20,
      hasMissingCosts: false,
      qualityStatus: 'ok'
    });
  });

  it('applies the recorded sale-wide discount to line margin before producing daily totals', () => {
    const [stats] = buildDailyStatsFromSales([{
      id: 'sale-wide-discount',
      status: SALE_STATUS.CLOSED,
      timestamp: '2026-03-12T12:00:00.000Z',
      total: 90,
      discountTotal: 10,
      saleDiscount: { amount: 10 },
      items: [
        { id: 'prod-1', quantity: 1, lineSubtotal: 100, lineTotal: 100, cost: 40 }
      ]
    }]);

    expect(stats).toMatchObject({ revenue: 90, validRevenue: 90, profit: 50 });
  });

  it('keeps sale-level margin reconciled while marking product allocation incomplete', () => {
    const [stats] = buildDailyStatsFromSales([{
      id: 'sale-unknown-line-allocation',
      status: SALE_STATUS.CLOSED,
      timestamp: '2026-03-12T12:00:00.000Z',
      subtotal: 100,
      discountTotal: 10,
      total: 90,
      items: [
        { id: 'line-a', productId: 'product-a', quantity: 1, lineTotal: 60, cost: 30 },
        { id: 'line-b', productId: 'product-b', quantity: 1, lineTotal: 40, cost: 10 }
      ]
    }]);

    expect(stats).toMatchObject({
      revenue: 90,
      validRevenue: 90,
      unconfirmedRevenue: 0,
      profit: 50,
      hasMissingCosts: false,
      hasUnknownRevenueAttribution: true,
      unknownRevenueAttributionSales: 1,
      qualityStatus: 'ok'
    });
  });

  it('marks the daily sale total unknown when neither the receipt nor line allocation proves it', () => {
    const [stats] = buildDailyStatsFromSales([{
      id: 'sale-missing-net-total',
      status: SALE_STATUS.CLOSED,
      timestamp: '2026-03-12T12:00:00.000Z',
      items: [
        { id: 'line-a', quantity: 1, lineTotal: 60, cost: 30 },
        { id: 'line-b', quantity: 1, lineTotal: 40, cost: 10 }
      ]
    }]);

    expect(stats).toMatchObject({
      revenue: 0,
      validRevenue: 0,
      profit: 0,
      hasMissingCosts: false,
      hasUnknownRevenueAttribution: true,
      hasUnknownSaleRevenue: true,
      unknownSaleRevenueSales: 1
    });
  });

  it('uses the captured inventory movement cost total in daily margin', () => {
    const [stats] = buildDailyStatsFromSales([{
      id: 'sale-movement-cost',
      status: SALE_STATUS.CLOSED,
      timestamp: '2026-03-12T12:00:00.000Z',
      total: 10,
      items: [{ id: 'prod-1', quantity: 2, lineTotal: 10, cost: 3, inventoryCostTotal: 8 }]
    }]);

    expect(stats).toMatchObject({ revenue: 10, validRevenue: 10, profit: 2 });
  });

  it('isFinanciallyClosedSale solo acepta closed estricto', () => {
    expect(isFinanciallyClosedSale({ status: SALE_STATUS.CLOSED })).toBe(true);
    expect(isFinanciallyClosedSale({ status: SALE_STATUS.OPEN })).toBe(false);
    expect(isFinanciallyClosedSale({ status: SALE_STATUS.CANCELLED })).toBe(false);
    expect(isFinanciallyClosedSale({})).toBe(false);
  });
});
