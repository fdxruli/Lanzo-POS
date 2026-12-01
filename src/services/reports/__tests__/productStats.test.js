import { describe, expect, it } from 'vitest';
import { aggregateProductStats } from '../productStats';
describe('Shared dashboard/bot product statistics', () => {
  it('uses net line revenue, preserves normal walk-in sales and excludes cancelled sales', () => {
    const sale = { customerId: 'GENERIC', discountTotal: 0, items: [{ id: 'variant', parentId: 'product', name: 'Producto', price: 100, quantity: 2, lineTotal: 150, cost: 30 }] };
    const rows = aggregateProductStats([sale, { ...sale, status: 'cancelled' }]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'product', quantity: 2, revenue: 150, confirmedProfit: 90 });
  });
  it('does not assume profit for items with missing costs', () => {
    expect(aggregateProductStats([{ discountTotal: 0, items: [{ id: 'a', price: 50, quantity: 1 }] }])[0]).toMatchObject({ revenue: 50, confirmedProfit: 0, missingRevenue: 50, marginPct: null });
  });

  it('attributes sale-wide discounts across products so item revenue reconciles to the sale', () => {
    const rows = aggregateProductStats([{
      total: 90,
      discountTotal: 10,
      saleDiscount: { amount: 10 },
      items: [
        { id: 'product-a', name: 'A', quantity: 1, lineSubtotal: 60, lineTotal: 60, cost: 30 },
        { id: 'product-b', name: 'B', quantity: 1, lineSubtotal: 40, lineTotal: 40, cost: 10 }
      ]
    }]);

    expect(rows.map(({ id, revenue }) => [id, revenue])).toEqual([
      ['product-a', 54],
      ['product-b', 36]
    ]);
    expect(rows.reduce((sum, row) => sum + row.revenue, 0)).toBe(90);
  });

  it('uses a recorded inventory cost total rather than multiplying it by quantity', () => {
    const rows = aggregateProductStats([{
      discountTotal: 0,
      items: [{ id: 'product-a', quantity: 2, lineTotal: 10, cost: 3, inventoryCostTotal: 8 }]
    }]);

    expect(rows[0]).toMatchObject({ revenue: 10, confirmedRevenue: 10, confirmedProfit: 2 });
  });

  it('keeps product revenue and margin unavailable when sale-level discount evidence is absent', () => {
    const rows = aggregateProductStats([{
      total: 90,
      items: [
        { id: 'product-a', name: 'A', quantity: 1, lineTotal: 60, cost: 30 },
        { id: 'product-b', name: 'B', quantity: 1, lineTotal: 40, cost: 10 }
      ]
    }]);

    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.revenue === null && row.confirmedRevenue === null && row.confirmedProfit === null)).toBe(true);
    expect(rows.every((row) => row.hasUnknownRevenueAttribution && row.marginPct === null)).toBe(true);
    expect(rows.every((row) => row.missingCostItems === 0)).toBe(true);
  });

  it('aggregates multiple sale lines for one product and keeps an incomplete attribution visible', () => {
    const rows = aggregateProductStats([{
      discountTotal: 0,
      items: [
        { id: 'line-1', parentId: 'product-a', name: 'A', quantity: 1, lineTotal: 10, cost: 4 },
        { id: 'line-2', parentId: 'product-a', name: 'A', quantity: 2, lineTotal: 20, cost: 5 }
      ]
    }, {
      total: 27,
      items: [{ id: 'line-3', parentId: 'product-a', name: 'A', quantity: 1, lineTotal: 30, cost: 6 }]
    }]);

    expect(rows[0]).toMatchObject({
      quantity: 4,
      revenue: null,
      confirmedRevenue: null,
      confirmedProfit: null,
      hasUnknownRevenueAttribution: true,
      revenueAttributionStatus: 'incomplete',
      marginPct: null
    });
  });
});
