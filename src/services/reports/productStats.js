import { getLineCostSnapshot, getLineRevenue, getSaleLineRevenueAllocations, normalizeFinancialNumber } from '../sales/financialPolicy';

const isCancelledSale = (sale = {}) => {
  const status = String(sale.status || '').toLowerCase();
  const fulfillmentStatus = String(sale.fulfillmentStatus || '').toLowerCase();
  return status === 'cancelled' || fulfillmentStatus === 'cancelled';
};

// Shared by the dashboard and Lanzó Bot; monetary rules remain in financialPolicy.
export const accumulateProductStats = (sales, productMap) => {

    sales.forEach(sale => {
      if (isCancelledSale(sale) || !Array.isArray(sale.items)) return;

      const lineRevenueAllocations = getSaleLineRevenueAllocations(sale);
      sale.items.forEach((item, index) => {
        const id = item.parentId || item.id;
        const quantity = normalizeFinancialNumber(item.quantity || 0);
        const allocationKnown = lineRevenueAllocations.status !== 'unknown';
        const lineRevenue = allocationKnown
          ? Number((lineRevenueAllocations.amounts[index] ?? getLineRevenue(item)).round(2).toString())
          : null;
        const costSnapshot = getLineCostSnapshot(item);
        const hasMissingCost = !costSnapshot.isKnown;
        const unitCost = costSnapshot.amount;
        const existing = productMap.get(id) || {
          id,
          name: item.name,
          quantity: 0,
          revenue: 0,
          confirmedRevenue: 0,
          confirmedProfit: 0,
          missingRevenue: 0,
          missingCostItems: 0,
          unattributedLines: 0,
          hasUnknownRevenueAttribution: false,
          image: item.image
        };

        existing.quantity += quantity;
        if (!allocationKnown) {
          existing.unattributedLines += 1;
          existing.hasUnknownRevenueAttribution = true;
          existing.revenue = null;
          existing.confirmedRevenue = null;
          existing.confirmedProfit = null;
          existing.missingRevenue = null;
          if (hasMissingCost) existing.missingCostItems += quantity;
          productMap.set(id, existing);
          return;
        }

        if (existing.hasUnknownRevenueAttribution) {
          if (hasMissingCost) existing.missingCostItems += quantity;
          productMap.set(id, existing);
          return;
        }

        existing.revenue += lineRevenue;

        if (hasMissingCost) {
          existing.missingRevenue += lineRevenue;
          existing.missingCostItems += quantity;
        } else {
          existing.confirmedRevenue += lineRevenue;
          existing.confirmedProfit += lineRevenue - (costSnapshot.isTotal ? unitCost : unitCost * quantity);
        }

        productMap.set(id, existing);
      });
    });

};

export const aggregateProductStats = (sales = []) => {
    const productMap = new Map();
    accumulateProductStats(sales, productMap);
    return Array.from(productMap.values()).map(product => ({
      ...product,
      revenueAttributionStatus: product.hasUnknownRevenueAttribution ? 'incomplete' : 'complete',
      marginPct: product.confirmedRevenue > 0 && !product.hasUnknownRevenueAttribution
        ? (product.confirmedProfit / product.confirmedRevenue) * 100
        : null
    }));
};
