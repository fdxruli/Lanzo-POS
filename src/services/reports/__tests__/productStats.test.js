import { describe, expect, it } from 'vitest';
import { aggregateProductStats, aggregateProductStatsWithCoverage } from '../productStats';
describe('Shared dashboard/bot product statistics', () => {
  it('uses net line revenue, preserves normal walk-in sales and excludes cancelled sales', () => {
    const sale = { status: 'closed', customerId: 'GENERIC', discountTotal: 0, items: [{ id: 'variant', parentId: 'product', name: 'Producto', price: 100, quantity: 2, lineTotal: 150, cost: 30 }] };
    const rows = aggregateProductStats([sale, { ...sale, status: 'cancelled' }]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'product', quantity: 2, revenue: 150, confirmedProfit: 90 });
  });
  it('does not assume profit for items with missing costs', () => {
    expect(aggregateProductStats([{ status: 'closed', discountTotal: 0, items: [{ id: 'a', price: 50, quantity: 1 }] }])[0]).toMatchObject({ revenue: 50, confirmedProfit: 0, missingRevenue: 50, marginPct: null });
  });

  it('attributes sale-wide discounts across products so item revenue reconciles to the sale', () => {
    const rows = aggregateProductStats([{
      status: 'closed',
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
      status: 'closed',
      discountTotal: 0,
      items: [{ id: 'product-a', quantity: 2, lineTotal: 10, cost: 3, inventoryCostTotal: 8 }]
    }]);

    expect(rows[0]).toMatchObject({ revenue: 10, confirmedRevenue: 10, confirmedProfit: 2 });
  });

  it('keeps product revenue and margin unavailable when sale-level discount evidence is absent', () => {
    const rows = aggregateProductStats([{
      status: 'closed',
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
      status: 'closed',
      discountTotal: 0,
      items: [
        { id: 'line-1', parentId: 'product-a', name: 'A', quantity: 1, lineTotal: 10, cost: 4 },
        { id: 'line-2', parentId: 'product-a', name: 'A', quantity: 2, lineTotal: 20, cost: 5 }
      ]
    }, {
      status: 'closed',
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

  it('excludes open, cancelled, refunded, and malformed product lines from commercial rotation', () => {
    const rows = aggregateProductStats([
      { status: 'closed', discountTotal: 0, items: [{ id: 'same-id', name: 'Mismo nombre', quantity: '0.125', lineTotal: '0.10' }] },
      { status: 'completed', discountTotal: 0, items: [{ id: 'same-id', name: 'Mismo nombre', quantity: '0.375', lineTotal: '0.20' }] },
      { status: 'open', discountTotal: 0, items: [{ id: 'open', name: 'Abierto', quantity: 80, lineTotal: 800 }] },
      { status: 'cancelled', discountTotal: 0, items: [{ id: 'cancelled', name: 'Cancelado', quantity: 40, lineTotal: 400 }] },
      { status: 'closed', type: 'refund', discountTotal: 0, items: [{ id: 'refund', name: 'Devolución', quantity: 30, lineTotal: 300 }] },
      { status: 'closed', discountTotal: 0, items: [{ name: 'Sin identidad', quantity: 9, lineTotal: 90 }] }
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'same-id', quantity: 0.5, revenue: 0.3 });
  });

  it('keeps distinct product IDs separate even when their historical names match', () => {
    const rows = aggregateProductStats([
      { status: 'closed', discountTotal: 0, items: [{ id: 'product-a', name: 'Producto repetido', quantity: 1, lineTotal: 10 }] },
      { status: 'closed', discountTotal: 0, items: [{ id: 'product-b', name: 'Producto repetido', quantity: 2, lineTotal: 20 }] }
    ]);

    expect(rows.map((row) => row.id).sort()).toEqual(['product-a', 'product-b']);
  });

  it('reports incomplete product amount and unit coverage without promoting an unknown line', () => {
    const { products, coverage } = aggregateProductStatsWithCoverage([
      { status: 'closed', discountTotal: 0, items: [{ id: 'known', name: 'Conocido', quantity: 1, lineTotal: 50 }] },
      { status: 'closed', total: 120, items: [{ id: 'unknown', name: 'Descuento histórico', quantity: 1, lineTotal: 120 }] },
      { status: 'closed', total: 5, discountTotal: 0, items: [{ name: 'Sin producto', quantity: 1, lineTotal: 5 }] }
    ]);

    expect(products.find((product) => product.id === 'unknown')).toMatchObject({
      revenue: null,
      hasUnknownRevenueAttribution: true
    });
    expect(coverage).toMatchObject({
      unknownRevenueSales: 1,
      unidentifiedProductLines: 1,
      completeForRevenue: false,
      completeForQuantity: false
    });
  });
});

it('keeps physical units independent from missing revenue and reconciles each sale separately', () => {
  const sale = (total, quantity, variantId = 'v') => ({ status: 'closed', total, discountTotal: 0,
    items: [{ productId: 'p', name: 'P', variantId, quantity, lineTotal: 60 }] });
  const result = aggregateProductStatsWithCoverage([
    sale(100, 0.125), sale(20, '0.375'), sale(60, '0.125'), sale(60, 0.375, 'other')
  ]);
  expect(result.coverage).toMatchObject({ completeForQuantity: true, completeForRevenue: false, unknownRevenueSales: 2 });
  expect(result.products[0]).toMatchObject({ quantityExact: '0.625', revenue: null });
  expect(result.products[1]).toMatchObject({ quantity: 0.375, revenue: 60 });
});
it.each([null, '', true, '0x10', -1, Infinity, 'abc'])('does not invent units for %s', quantity => {
  const result = aggregateProductStatsWithCoverage([{ status: 'closed', total: 10, discountTotal: 0,
    items: [{ id: 'p', name: 'P', quantity, lineTotal: 10 }] }]);
  expect(result.products[0].quantity).toBeNull();
  expect(result.coverage.completeForQuantity).toBe(false);
});
