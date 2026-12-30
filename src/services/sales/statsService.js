import {
    loadData,
    STORES,
    initDB
} from '../database';
import { roundCurrency } from '../utils';
import { buildDailyStatsFromSales } from './financialStats';
import { getFinancialQuality } from './financialPolicy';

export const updateDailyStats = async (sale) => {
    const [saleDayStat] = buildDailyStatsFromSales([sale]);
    if (!saleDayStat) return;

    const dateKey = saleDayStat.id;
    const db = await initDB();

    await db.transaction('rw', STORES.DAILY_STATS, async () => {
        const existing = await db.table(STORES.DAILY_STATS).get(dateKey);

        if (existing) {
            await db.table(STORES.DAILY_STATS).where('id').equals(dateKey).modify(stat => {
                stat.revenue = roundCurrency(stat.revenue + saleDayStat.revenue);
                stat.profit = roundCurrency(stat.profit + saleDayStat.profit);
                stat.validRevenue = roundCurrency((stat.validRevenue || 0) + saleDayStat.validRevenue);
                stat.unconfirmedRevenue = roundCurrency((stat.unconfirmedRevenue || 0) + saleDayStat.unconfirmedRevenue);
                stat.unreliableProfitDueToMissingCosts = roundCurrency(
                    (stat.unreliableProfitDueToMissingCosts || 0) + saleDayStat.unreliableProfitDueToMissingCosts
                );
                stat.orders += 1;
                stat.itemsSold = Number((stat.itemsSold + saleDayStat.itemsSold).toFixed(3));
                stat.hasMissingCosts = Boolean(stat.hasMissingCosts || saleDayStat.hasMissingCosts);
                stat.hasUnknownRevenueAttribution = Boolean(
                    stat.hasUnknownRevenueAttribution || saleDayStat.hasUnknownRevenueAttribution
                );
                stat.unknownRevenueAttributionSales = (stat.unknownRevenueAttributionSales || 0)
                    + saleDayStat.unknownRevenueAttributionSales;
                stat.hasUnknownSaleRevenue = Boolean(stat.hasUnknownSaleRevenue || saleDayStat.hasUnknownSaleRevenue);
                stat.unknownSaleRevenueSales = (stat.unknownSaleRevenueSales || 0)
                    + saleDayStat.unknownSaleRevenueSales;
                Object.assign(stat, getFinancialQuality(stat.validRevenue || 0, stat.unconfirmedRevenue || 0));
            });
        } else {
            await db.table(STORES.DAILY_STATS).add({
                id: dateKey,
                date: dateKey,
                ...saleDayStat,
                ...getFinancialQuality(saleDayStat.validRevenue, saleDayStat.unconfirmedRevenue)
            });
        }
    });
};

export const getFastDashboardStats = async () => {
    const allDays = await loadData(STORES.DAILY_STATS);

    return allDays.reduce((acc, day) => ({
        totalRevenue: acc.totalRevenue + day.revenue,
        totalNetProfit: acc.totalNetProfit + day.profit,
        totalValidRevenue: acc.totalValidRevenue + (day.validRevenue !== undefined ? day.validRevenue : day.revenue),
        totalUnconfirmedRevenue: acc.totalUnconfirmedRevenue + (day.unconfirmedRevenue || 0),
        totalUnreliableProfitDueToMissingCosts:
            acc.totalUnreliableProfitDueToMissingCosts + (day.unreliableProfitDueToMissingCosts || 0),
        totalOrders: acc.totalOrders + day.orders,
        totalItemsSold: acc.totalItemsSold + day.itemsSold,
        hasMissingCosts: acc.hasMissingCosts || day.hasMissingCosts,
        hasUnknownRevenueAttribution: acc.hasUnknownRevenueAttribution || day.hasUnknownRevenueAttribution,
        hasUnknownSaleRevenue: acc.hasUnknownSaleRevenue || day.hasUnknownSaleRevenue
    }), {
        totalRevenue: 0,
        totalNetProfit: 0,
        totalValidRevenue: 0,
        totalUnconfirmedRevenue: 0,
        totalUnreliableProfitDueToMissingCosts: 0,
        totalOrders: 0,
        totalItemsSold: 0,
        hasMissingCosts: false,
        hasUnknownRevenueAttribution: false,
        hasUnknownSaleRevenue: false
    });
};
