import { describe, expect, it } from 'vitest';
import { getLineCostSnapshot, getSaleLineRevenueAllocations, isMissingUnitCost, summarizeFinancialSales } from '../../sales/financialPolicy';

describe('financialPolicy cost snapshots', () => {
  it('requires capture evidence before treating zero cost as known', () => {
    expect(isMissingUnitCost(0)).toBe(true);
    expect(isMissingUnitCost('0.00')).toBe(true);
    expect(getLineCostSnapshot({ cost: 0 }).isKnown).toBe(false);
    expect(getLineCostSnapshot({ cost: 0, costSource: 'inventory_movement' }).isKnown).toBe(false);
    expect(getLineCostSnapshot({ cost: 0, costCapturedAtSale: true })).toMatchObject({ amount: 0, isKnown: true });
    expect(getLineCostSnapshot({ inventoryCostTotal: 0 }).isKnown).toBe(true);
  });

  it('does not replace a missing sale-time cost with the current product cost', () => {
    const result = summarizeFinancialSales([{
      id: 'sale-unknown-cost',
      status: 'closed',
      subtotal: 10,
      total: 10,
      items: [{ id: 'product-1', quantity: 1, price: 10, lineTotal: 10 }]
    }], new Map([['product-1', 4]]));

    expect(result).toMatchObject({
      totalRevenue: 10,
      confirmedRevenue: 0,
      unconfirmedRevenue: 10,
      confirmedCost: 0,
      confirmedProfit: 0,
      hasMissingCosts: true,
      shouldBlockProfitAnalysis: true
    });
  });

  it('keeps an explicit zero cost as known in historical margin', () => {
    const result = summarizeFinancialSales([{
      id: 'sale-zero-cost',
      status: 'closed',
      subtotal: 10,
      total: 10,
      items: [{ id: 'product-1', quantity: 1, price: 10, lineTotal: 10, cost: 0, costCapturedAtSale: true }]
    }]);

    expect(result).toMatchObject({
      totalRevenue: 10,
      confirmedRevenue: 10,
      unconfirmedRevenue: 0,
      confirmedCost: 0,
      confirmedProfit: 10,
      hasMissingCosts: false
    });
  });

  it('uses an inventory movement cost total as a line total and preserves unknown movement cost', () => {
    const known = summarizeFinancialSales([{
      status: 'closed',
      total: 10,
      items: [{ id: 'product-1', quantity: 2, lineTotal: 10, cost: 3, inventoryCostTotal: 8 }]
    }]);
    const unknown = summarizeFinancialSales([{
      status: 'closed',
      total: 10,
      items: [{ id: 'product-1', quantity: 2, lineTotal: 10, cost: 3, inventoryCostTotal: null }]
    }]);

    expect(known).toMatchObject({ confirmedCost: 8, confirmedProfit: 2, unconfirmedRevenue: 0 });
    expect(unknown).toMatchObject({ confirmedCost: 0, confirmedProfit: 0, unconfirmedRevenue: 10 });
  });

  it('allocates a sale-wide discount to line snapshots in cents and reconciles the sale net', () => {
    const sale = {
      id: 'sale-global-discount',
      status: 'closed',
      subtotal: 100,
      discountTotal: 10,
      total: 90,
      saleDiscount: { type: 'fixed', amount: 10 },
      items: [
        { id: 'line-b', quantity: 1, lineSubtotal: 60, lineTotal: 60, cost: 30 },
        { id: 'line-a', quantity: 1, lineSubtotal: 40, lineTotal: 40, cost: 10 }
      ]
    };

    const allocations = getSaleLineRevenueAllocations(sale);
    const summary = summarizeFinancialSales([sale]);

    expect(allocations.status).toBe('allocated');
    expect(allocations.amounts.map((amount) => Number(amount.toString()))).toEqual([54, 36]);
    expect(allocations.amounts.reduce((sum, amount) => sum + Number(amount.toString()), 0)).toBe(90);
    expect(summary).toMatchObject({
      totalRevenue: 90,
      confirmedRevenue: 90,
      confirmedProfit: 50,
      totalDiscounts: 10
    });
  });

  it('uses stable line identities to distribute residual cents', () => {
    const sale = {
      discountTotal: 0.01,
      saleDiscount: { amount: 0.01 },
      items: [
        { id: 'line-b', quantity: 1, lineTotal: 1 },
        { id: 'line-a', quantity: 1, lineTotal: 1 }
      ]
    };

    const allocations = getSaleLineRevenueAllocations(sale);
    expect(allocations.status).toBe('allocated');
    expect(allocations.amounts.map((amount) => Number(amount.toString()))).toEqual([1, 0.99]);
  });

  it('leaves per-line sale discount unknown when historical discount evidence cannot separate line and sale discounts', () => {
    const allocations = getSaleLineRevenueAllocations({
      discountTotal: 5,
      items: [{ id: 'line-1', quantity: 1, lineTotal: 20 }]
    });

    expect(allocations.status).toBe('unknown');
    expect(allocations.unallocatedDiscountCents).toBeNull();
  });
});
