import { Money } from '../../utils/moneyMath';
import { getFinancialQuality, getLineCostSnapshot, getLineRevenue, getSaleFinancialSnapshot } from './financialPolicy';

export const SALE_STATUS = Object.freeze({
  OPEN: 'open',
  CLOSED: 'closed',
  CANCELLED: 'cancelled',
  REQUIRES_REVIEW: 'requires_review'
});

export const getLegacyFinancialSaleStatus = (sale) => (
  sale?.fulfillmentStatus === 'cancelled'
    ? SALE_STATUS.CANCELLED
    : SALE_STATUS.CLOSED
);

export const isFinanciallyClosedSale = (sale) => sale?.status === SALE_STATUS.CLOSED;

export async function buildProductCostMap(db, stores) {
  const productCostMap = new Map();

  await db.table(stores.MENU).each((product) => {
    productCostMap.set(product.id, product.cost ?? null);
  });

  return productCostMap;
}

export function buildDailyStatsFromSales(sales, _productCostMap = new Map(), _logger = console) {
  const dailyMap = new Map();

  (sales || []).forEach((sale) => {
    if (!isFinanciallyClosedSale(sale)) return;

    const dateKey = new Date(sale.timestamp).toISOString().split('T')[0];

    if (!dailyMap.has(dateKey)) {
      dailyMap.set(dateKey, {
        id: dateKey,
        date: dateKey,
        revenue: Money.init(0),
        validRevenue: Money.init(0),
        unconfirmedRevenue: Money.init(0),
        unreliableProfitDueToMissingCosts: Money.init(0),
        profit: Money.init(0),
        orders: 0,
        itemsSold: Money.init(0),
        hasMissingCosts: false,
        hasUnknownRevenueAttribution: false,
        unknownRevenueAttributionSales: 0,
        hasUnknownSaleRevenue: false,
        unknownSaleRevenueSales: 0
      });
    }

    const dayStat = dailyMap.get(dateKey);
    const financialSnapshot = getSaleFinancialSnapshot(sale);
    if (financialSnapshot.revenue === null) {
      dayStat.hasUnknownSaleRevenue = true;
      dayStat.unknownSaleRevenueSales += 1;
    } else {
      dayStat.revenue = Money.add(dayStat.revenue, financialSnapshot.revenue);
    }
    dayStat.orders += 1;

    if (!Array.isArray(sale.items)) return;

    const lineRevenueAllocations = financialSnapshot.revenueAllocations;
    if (lineRevenueAllocations.status === 'unknown') {
      dayStat.hasUnknownRevenueAttribution = true;
      dayStat.unknownRevenueAttributionSales += 1;
      sale.items.forEach((item) => {
        dayStat.itemsSold = Money.add(dayStat.itemsSold, item.quantity ?? item.qty ?? 0);
      });

      if (financialSnapshot.allCostsKnown && financialSnapshot.globalProfit !== null && financialSnapshot.revenue !== null) {
        dayStat.validRevenue = Money.add(dayStat.validRevenue, financialSnapshot.revenue);
        dayStat.profit = Money.add(dayStat.profit, financialSnapshot.globalProfit);
      } else if (financialSnapshot.hasMissingCosts) {
        dayStat.hasMissingCosts = true;
        if (financialSnapshot.revenue !== null) {
          dayStat.unconfirmedRevenue = Money.add(dayStat.unconfirmedRevenue, financialSnapshot.revenue);
          dayStat.unreliableProfitDueToMissingCosts = Money.add(
            dayStat.unreliableProfitDueToMissingCosts,
            financialSnapshot.revenue
          );
        }
      }
      return;
    }
    sale.items.forEach((item, index) => {
      const qty = Money.init(item.quantity ?? item.qty ?? 0);
      dayStat.itemsSold = Money.add(dayStat.itemsSold, qty);

      const lineRevenue = lineRevenueAllocations.amounts[index] ?? getLineRevenue(item);
      // A current product cost is not evidence of the cost at sale time.
      const costSnapshot = getLineCostSnapshot(item);
      const unitCost = costSnapshot.amount;

      if (!costSnapshot.isKnown) {
        dayStat.hasMissingCosts = true;
        dayStat.unconfirmedRevenue = Money.add(dayStat.unconfirmedRevenue, lineRevenue);
        dayStat.unreliableProfitDueToMissingCosts = Money.add(
          dayStat.unreliableProfitDueToMissingCosts,
          lineRevenue
        );
        return;
      }

      dayStat.validRevenue = Money.add(dayStat.validRevenue, lineRevenue);
      const lineCost = costSnapshot.isTotal ? Money.init(unitCost) : Money.multiply(unitCost, qty);
      const lineProfit = Money.subtract(lineRevenue, lineCost);
      dayStat.profit = Money.add(dayStat.profit, lineProfit);
    });
  });

  return Array.from(dailyMap.values()).map((stat) => {
    const validRevenue = Money.toNumber(stat.validRevenue);
    const unconfirmedRevenue = Money.toNumber(stat.unconfirmedRevenue);

    return {
      ...stat,
      revenue: Money.toNumber(stat.revenue),
      validRevenue,
      unconfirmedRevenue,
      unreliableProfitDueToMissingCosts: Money.toNumber(stat.unreliableProfitDueToMissingCosts),
      profit: Money.toNumber(stat.profit),
      itemsSold: Number(stat.itemsSold.round(3).toString()),
      hasUnknownRevenueAttribution: Boolean(stat.hasUnknownRevenueAttribution),
      unknownRevenueAttributionSales: stat.unknownRevenueAttributionSales || 0,
      hasUnknownSaleRevenue: Boolean(stat.hasUnknownSaleRevenue),
      unknownSaleRevenueSales: stat.unknownSaleRevenueSales || 0,
      ...getFinancialQuality(validRevenue, unconfirmedRevenue)
    };
  });
}

export async function rebuildDailyStatsCacheFromSales(db, stores, productCostMap = new Map(), logger = console) {
  const sales = await db.table(stores.SALES).toArray();
  const dailyStatsArray = buildDailyStatsFromSales(sales, productCostMap, logger);

  await db.transaction('rw', [db.table(stores.DAILY_STATS)], async () => {
    await db.table(stores.DAILY_STATS).clear();

    if (dailyStatsArray.length > 0) {
      await db.table(stores.DAILY_STATS).bulkPut(dailyStatsArray);
    }
  });

  return dailyStatsArray;
}
