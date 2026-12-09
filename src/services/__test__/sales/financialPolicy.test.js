import { describe, expect, it } from 'vitest';
import { getLineCostSnapshot, getSaleLineRevenueAllocations, isMissingUnitCost, summarizeFinancialSales } from '../../sales/financialPolicy';

describe('financialPolicy cost snapshots', () => {
  it('calculates pharmacy gross profit only with complete historical quantity and cost coverage', () => {
    const report = (item) => summarizeFinancialSales([{ status: 'closed', total: 200, subtotal: 200,
      items: [{ id: 'synthetic', quantity: 2, price: 100, lineTotal: 200, ...item }] }]);
    const positive = { batchId: 'paid', quantity: 2, cost: 40, costSource: 'lot_at_sale' };
    const free = { batchId: 'free', quantity: 2, cost: 0, costSource: 'far_cost_zero_confirmed' };
    expect(report({ inventoryCostTotal: 80, batchesUsed: [positive] })).toMatchObject({
      totalRevenue: 200, totalCost: 80, grossProfit: 120, hasMissingCosts: false
    });
    expect(report({ inventoryCostTotal: 0, batchesUsed: [free] })).toMatchObject({
      totalRevenue: 200, totalCost: 0, grossProfit: 200, hasMissingCosts: false
    });
    for (const item of [
      { inventoryCostTotal: null, batchesUsed: [{ ...free, cost: null, costSource: null }] },
      { inventoryCostTotal: 0, batchesUsed: [{ ...free, costSource: 'lot_at_sale' }] },
      { inventoryCostTotal: 40, batchesUsed: [{ ...positive, quantity: 1 }] },
      { inventoryCostTotal: 70, batchesUsed: [positive] }
    ]) expect(report(item)).toMatchObject({ totalRevenue: 200, grossProfit: null, hasMissingCosts: true });
    expect(report({ inventoryCostTotal: 40, batchesUsed: [
      { ...positive, quantity: 1 }, { ...free, quantity: 1 }
    ] })).toMatchObject({ totalRevenue: 200, totalCost: 40, grossProfit: 160, hasMissingCosts: false });
  });

  it('preserves verified pharmacy COGS independently of incomplete revenue allocation', () => {
    const sale = {
      status: 'closed', total: 375,
      items: [
        { id: 'unknown', quantity: 10, lineTotal: 250, automaticPharmacyBatch: true,
          inventoryCostTotal: null, batchesUsed: [{ batchId: 'unknown-lot', quantity: 10, cost: null }] },
        { id: 'positive', quantity: 5, lineTotal: 125, automaticPharmacyBatch: true,
          inventoryCostTotal: 70, batchesUsed: [{ batchId: 'paid-lot', quantity: 5, cost: 14, costSource: 'lot_at_sale' }] }
      ]
    };
    expect(getSaleLineRevenueAllocations(sale).status).toBe('unknown');
    expect(summarizeFinancialSales([sale])).toMatchObject({
      totalRevenue: 375, totalCost: 70, confirmedCost: 70,
      grossProfit: null, confirmedRevenue: 0, confirmedProfit: 0,
      unconfirmedRevenue: 375, missingCostItems: 10,
      hasMissingCosts: true, hasUnknownRevenueAttribution: true
    });
    expect(summarizeFinancialSales([{ ...sale, status: 'cancelled' }])).toMatchObject({
      totalRevenue: 0, totalCost: 0, grossProfit: 0
    });
  });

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

  it('treats an explicitly recorded zero sale discount as no global allocation', () => {
    const allocation = getSaleLineRevenueAllocations({
      discountTotal: 0,
      items: [{ id: 'line-1', lineTotal: 12.34, quantity: 1 }]
    });
    expect(allocation).toMatchObject({ status: 'none', unallocatedDiscountCents: 0 });
    expect(allocation.amounts.map((amount) => Number(amount.toString()))).toEqual([12.34]);
  });

  it('does not infer no discount from missing historical discount evidence', () => {
    const allocation = getSaleLineRevenueAllocations({
      total: 90,
      items: [{ id: 'line-1', lineTotal: 90, quantity: 1 }]
    });
    expect(allocation).toMatchObject({ status: 'unknown', unallocatedDiscountCents: null });
    expect(allocation.amounts).toEqual([null]);
  });

  it('keeps global profit confirmed when the sale total and all captured costs are known but line allocation is not', () => {
    const summary = summarizeFinancialSales([{
      id: 'sale-unknown-allocation-known-cost',
      status: 'closed',
      subtotal: 100,
      discountTotal: 10,
      total: 90,
      items: [
        { id: 'line-a', quantity: 1, lineTotal: 60, cost: 30 },
        { id: 'line-b', quantity: 1, lineTotal: 40, cost: 10 }
      ]
    }]);

    expect(summary).toMatchObject({
      totalRevenue: 90,
      totalDiscounts: 10,
      hasUnknownSaleDiscountEvidence: false,
      totalCost: 40,
      grossProfit: 50,
      confirmedRevenue: 90,
      confirmedCost: 40,
      confirmedProfit: 50,
      unconfirmedRevenue: 0,
      missingCostItems: 0,
      hasMissingCosts: false,
      hasUnknownRevenueAttribution: true,
      unknownRevenueAttributionSales: 1
    });
  });

  it('keeps cost uncertainty independent from a known discount allocation', () => {
    const summary = summarizeFinancialSales([{
      status: 'closed',
      subtotal: 100,
      discountTotal: 5,
      lineDiscountTotal: 0,
      saleDiscount: { amount: 5 },
      total: 95,
      items: [{ id: 'line-a', quantity: 1, lineSubtotal: 100, lineTotal: 100, cost: null }]
    }]);

    expect(summary).toMatchObject({
      totalRevenue: 95,
      unconfirmedRevenue: 95,
      missingCostItems: 1,
      hasMissingCosts: true,
      hasUnknownRevenueAttribution: false
    });
  });

  it('records the known sale total and actual missing-cost quantity when both evidence dimensions are incomplete', () => {
    const summary = summarizeFinancialSales([{
      status: 'closed',
      total: 90,
      discountTotal: 10,
      items: [
        { id: 'line-a', quantity: 1, lineTotal: 60, cost: 30 },
        { id: 'line-b', quantity: 2, lineTotal: 40, cost: null }
      ]
    }]);

    expect(summary).toMatchObject({
      totalRevenue: 90,
      unconfirmedRevenue: 90,
      missingCostItems: 2,
      hasMissingCosts: true,
      hasUnknownRevenueAttribution: true,
      unknownRevenueAttributionSales: 1
    });
  });

  it('keeps a missing recorded sale total unknown while retaining independently known costs', () => {
    const summary = summarizeFinancialSales([
      {
        status: 'closed',
        items: [
          { id: 'legacy-a', quantity: 1, lineTotal: 60, cost: 30 },
          { id: 'legacy-b', quantity: 1, lineTotal: 40, cost: 10 }
        ]
      },
      {
        status: 'closed',
        total: 25,
        discountTotal: 0,
        items: [{ id: 'known-line', quantity: 1, lineTotal: 25, cost: 5 }]
      }
    ]);

    expect(summary).toMatchObject({
      totalRevenue: 25,
      totalCost: 45,
      confirmedCost: 45,
      confirmedRevenue: 25,
      confirmedProfit: 20,
      hasMissingCosts: false,
      hasUnknownRevenueAttribution: true,
      unknownRevenueAttributionSales: 1,
      hasUnknownSaleRevenue: true,
      unknownSaleRevenueSales: 1,
      grossProfit: null,
      confirmedMarginPct: null,
      hasUnknownSaleDiscountEvidence: true,
      unknownSaleDiscountSales: 1,
      totalDiscounts: null,
      knownDiscountTotal: 0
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
