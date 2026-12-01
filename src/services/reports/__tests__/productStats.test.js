import { describe, expect, it } from 'vitest';
import { aggregateProductStats } from '../productStats';
describe('Shared dashboard/bot product statistics', () => {
  it('uses net line revenue, preserves normal walk-in sales and excludes cancelled sales', () => {
    const sale = { customerId: 'GENERIC', items: [{ id: 'variant', parentId: 'product', name: 'Producto', price: 100, quantity: 2, lineTotal: 150, cost: 30 }] };
    const rows = aggregateProductStats([sale, { ...sale, status: 'cancelled' }]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'product', quantity: 2, revenue: 150, confirmedProfit: 90 });
  });
  it('does not assume profit for items with missing costs', () => {
    expect(aggregateProductStats([{ items: [{ id: 'a', price: 50, quantity: 1 }] }])[0]).toMatchObject({ revenue: 50, confirmedProfit: 0, missingRevenue: 50, marginPct: null });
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
      items: [{ id: 'product-a', quantity: 2, lineTotal: 10, cost: 3, inventoryCostTotal: 8 }]
    }]);

    expect(rows[0]).toMatchObject({ revenue: 10, confirmedRevenue: 10, confirmedProfit: 2 });
  });
});
