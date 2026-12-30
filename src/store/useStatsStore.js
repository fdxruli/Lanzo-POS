// src/store/useStatsStore.js
import { create } from 'zustand';
import { loadData, saveData, deleteData, STORES, initDB } from '../services/db/index';
import StatsWorker from '../workers/stats.worker.js?worker';
import Logger from '../services/Logger';
import { Money } from '../utils/moneyMath';
import {
  buildDailyStatsFromSales,
  isFinanciallyClosedSale,
  rebuildDailyStatsCacheFromSales
} from '../services/sales/financialStats';
import { getFinancialQuality } from '../services/sales/financialPolicy';
import {
  LOCAL_TENANT_STATUS,
  canAccessTenantOwnedRuntimeCache,
  localTenantAccessController
} from '../services/tenant/localTenantPolicy';
import {
  captureActiveTenantWorkerContext,
  isActiveTenantWorkerContext
} from '../services/tenant/tenantWorkerContext';

const createEmptyStats = () => ({
  totalRevenue: 0,
  totalItemsSold: 0,
  totalNetProfit: 0,
  totalOrders: 0,
  inventoryValue: null,
  hasMissingCosts: false,
  hasUnknownRevenueAttribution: false,
  hasUnknownSaleRevenue: false
});

const activeStatsWorkers = new Set();

async function getInventoryValueOptimized(db) {
  const cached = await loadData(STORES.STATS, 'inventory_summary');

  if (cached && typeof cached.value === 'number') {
    return { value: cached.value };
  }

  Logger.log('Calculando valor de inventario desde cero...');

  let calculatedValue = Money.init(0);

  await db.transaction('r', [db.table(STORES.PRODUCT_BATCHES), db.table(STORES.MENU)], async () => {
    await db.table(STORES.PRODUCT_BATCHES)
      .filter(batch => batch.isActive && batch.stock > 0)
      .each((batch) => {
        const batchValue = Money.multiply(batch.cost, batch.stock);
        calculatedValue = Money.add(calculatedValue, batchValue);
      });

    await db.table(STORES.MENU).each((product) => {
      if (!product.batchManagement?.enabled && product.trackStock && product.stock > 0) {
        const productValue = Money.multiply(product.cost || 0, product.stock);
        calculatedValue = Money.add(calculatedValue, productValue);
      }
    });
  });

  const finalValueNum = calculatedValue.round(2).toNumber();
  await saveData(STORES.STATS, { id: 'inventory_summary', value: finalValueNum });
  return { value: finalValueNum };
}

async function persistDailyStatsForSale(sale) {
  const [saleDayStat] = buildDailyStatsFromSales([sale], undefined, Logger);

  if (!saleDayStat) {
    return null;
  }

  const existingDay = await loadData(STORES.DAILY_STATS, saleDayStat.id);
  if (!existingDay) {
    await saveData(STORES.DAILY_STATS, saleDayStat);
    return saleDayStat;
  }

  const mergedDay = {
    ...existingDay,
    id: saleDayStat.id,
    date: saleDayStat.date,
    revenue: Money.toNumber(Money.add(existingDay.revenue || 0, saleDayStat.revenue || 0)),
    validRevenue: Money.toNumber(Money.add(existingDay.validRevenue || 0, saleDayStat.validRevenue || 0)),
    unconfirmedRevenue: Money.toNumber(Money.add(existingDay.unconfirmedRevenue || 0, saleDayStat.unconfirmedRevenue || 0)),
    unreliableProfitDueToMissingCosts: Money.toNumber(Money.add(
      existingDay.unreliableProfitDueToMissingCosts || 0,
      saleDayStat.unreliableProfitDueToMissingCosts || 0
    )),
    profit: Money.toNumber(Money.add(existingDay.profit || 0, saleDayStat.profit || 0)),
    orders: (existingDay.orders || 0) + (saleDayStat.orders || 0),
    itemsSold: Number(Money.add(existingDay.itemsSold || 0, saleDayStat.itemsSold || 0).round(3).toString()),
    hasMissingCosts: Boolean(existingDay.hasMissingCosts || saleDayStat.hasMissingCosts),
    hasUnknownRevenueAttribution: Boolean(
      existingDay.hasUnknownRevenueAttribution || saleDayStat.hasUnknownRevenueAttribution
    ),
    unknownRevenueAttributionSales: (existingDay.unknownRevenueAttributionSales || 0)
      + (saleDayStat.unknownRevenueAttributionSales || 0),
    hasUnknownSaleRevenue: Boolean(existingDay.hasUnknownSaleRevenue || saleDayStat.hasUnknownSaleRevenue),
    unknownSaleRevenueSales: (existingDay.unknownSaleRevenueSales || 0)
      + (saleDayStat.unknownSaleRevenueSales || 0)
  };
  Object.assign(mergedDay, getFinancialQuality(mergedDay.validRevenue || 0, mergedDay.unconfirmedRevenue || 0));

  await saveData(STORES.DAILY_STATS, mergedDay);
  return saleDayStat;
}

export const useStatsStore = create((unsafeSet, get) => {
  const set = (...args) => {
    if (!canAccessTenantOwnedRuntimeCache()) return;
    unsafeSet(...args);
  };

  return ({
  stats: createEmptyStats(),
  isLoading: false,

  forceRecalculate: async () => {
    await deleteData(STORES.STATS, 'inventory_summary');
    await get().loadStats(true);
  },

  rebuildFinancialStats: async () => {
    try {
      const db = await initDB();
      const dailyStats = await rebuildDailyStatsCacheFromSales(db, STORES, undefined, Logger);
      let totalRevenue = Money.init(0);
      let totalNetProfit = Money.init(0);
      let totalItemsSold = Money.init(0);
      let totalOrders = 0;
      let hasMissingCosts = false;
      let hasUnknownRevenueAttribution = false;
      let hasUnknownSaleRevenue = false;

      dailyStats.forEach((day) => {
        totalRevenue = Money.add(totalRevenue, day.revenue || 0);
        totalNetProfit = Money.add(totalNetProfit, day.profit || 0);
        totalItemsSold = Money.add(totalItemsSold, day.itemsSold || 0);
        totalOrders += day.orders || 0;
        hasMissingCosts = hasMissingCosts || Boolean(day.hasMissingCosts);
        hasUnknownRevenueAttribution = hasUnknownRevenueAttribution || Boolean(day.hasUnknownRevenueAttribution);
        hasUnknownSaleRevenue = hasUnknownSaleRevenue || Boolean(day.hasUnknownSaleRevenue);
      });

      set((state) => ({
        stats: {
          ...state.stats,
          totalRevenue: totalRevenue.round(2).toNumber(),
          totalNetProfit: totalNetProfit.round(2).toNumber(),
          totalOrders,
          totalItemsSold: Number(totalItemsSold.round(3).toString()),
          hasMissingCosts,
          hasUnknownRevenueAttribution,
          hasUnknownSaleRevenue
        }
      }));
    } catch (error) {
      Logger.error('Error reconstruyendo metricas financieras:', error);
      throw error;
    }
  },

  loadStats: async (forceRebuild = false) => {
    const tenantState = localTenantAccessController.getState();
    if (tenantState.status !== LOCAL_TENANT_STATUS.GRANTED) return;
    let workerContext;
    try {
      workerContext = captureActiveTenantWorkerContext();
    } catch (error) {
      Logger.warn('Se omitieron estadisticas del worker sin un runtime tenant activo.', error);
      return;
    }
    set({ isLoading: true });

    try {
      const workerPromise = new Promise((resolve) => {
        const worker = new StatsWorker();
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          activeStatsWorkers.delete(cancel);
          worker.terminate();
          resolve(value);
        };
        const cancel = () => finish(null);
        activeStatsWorkers.add(cancel);

        worker.onmessage = (event) => {
          const { success, type, payload, error } = event.data;
          if (success && type === 'STATS_RESULT') {
            finish(isActiveTenantWorkerContext(workerContext) ? payload.inventoryValue : null);
            return;
          }

          Logger.error('Worker reporto un error:', error);
          finish(null);
        };

        worker.onerror = (error) => {
          Logger.error('Worker fallo al iniciar:', error);
          finish(null);
        };

        worker.postMessage({ type: 'CALCULATE_STATS', context: workerContext });
      });

      const db = await initDB();
      let dailyStats = await loadData(STORES.DAILY_STATS);
      const hasDailyStats = Array.isArray(dailyStats) && dailyStats.length > 0;

      if (forceRebuild || !hasDailyStats) {
        await getInventoryValueOptimized(db);
        dailyStats = await rebuildDailyStatsCacheFromSales(db, STORES, undefined, Logger);
      }

      let totalRevenue = Money.init(0);
      let totalNetProfit = Money.init(0);
      let totalItemsSold = Money.init(0);
      let totalOrders = 0;
      let hasMissingCosts = false;
      let hasUnknownRevenueAttribution = false;
      let hasUnknownSaleRevenue = false;

      (dailyStats || []).forEach((day) => {
        totalRevenue = Money.add(totalRevenue, day.revenue || 0);
        totalNetProfit = Money.add(totalNetProfit, day.profit || 0);
        totalItemsSold = Money.add(totalItemsSold, day.itemsSold || 0);
        totalOrders += (day.orders || 0);
        hasMissingCosts = hasMissingCosts || Boolean(day.hasMissingCosts);
        hasUnknownRevenueAttribution = hasUnknownRevenueAttribution || Boolean(day.hasUnknownRevenueAttribution);
        hasUnknownSaleRevenue = hasUnknownSaleRevenue || Boolean(day.hasUnknownSaleRevenue);
      });

      const inventoryValue = await workerPromise;

      set({
        stats: {
          totalRevenue: totalRevenue.round(2).toNumber(),
          totalNetProfit: totalNetProfit.round(2).toNumber(),
          totalOrders,
          totalItemsSold: totalItemsSold.round(3).toNumber(),
          inventoryValue,
          hasMissingCosts,
          hasUnknownRevenueAttribution,
          hasUnknownSaleRevenue
        },
        isLoading: false
      });
    } catch (error) {
      Logger.error('Error cargando estadisticas completas:', error);
      set({ isLoading: false });
    }
  },

  adjustInventoryValue: async (costDelta, { reportResult = false } = {}) => {
    if (costDelta === 0) return reportResult ? { status: 'skipped', reason: 'zero_delta' } : undefined;

    try {
      const currentStats = get().stats;

      if (currentStats.inventoryValue === null) {
        Logger.warn('Se omitio el ajuste de inventario porque el valor base es desconocido.');
        return reportResult ? { status: 'skipped', reason: 'unknown_base' } : undefined;
      }

      let newValue = Money.add(currentStats.inventoryValue, costDelta);
      if (newValue.lt(0)) newValue = Money.init(0);

      const finalValueNum = newValue.round(2).toNumber();
      const saved = await saveData(STORES.STATS, { id: 'inventory_summary', value: finalValueNum });
      if (reportResult && saved?.success !== true) {
        Logger.error('Error adjusting inventory: no se confirmó la escritura.');
        return { status: 'failed' };
      }
      set({ stats: { ...currentStats, inventoryValue: finalValueNum } });
      return reportResult ? { status: 'applied' } : undefined;
    } catch (error) {
      Logger.error('Error adjusting inventory:', error);
      return reportResult ? { status: 'failed' } : undefined;
    }
  },

  updateStatsForNewSale: async (sale, costOfGoodsSold) => {
    if (!isFinanciallyClosedSale(sale)) {
      return;
    }

    try {
      const saleDayStat = await persistDailyStatsForSale(sale);

      if (!saleDayStat) {
        return;
      }

      const currentStats = get().stats;
      let newInventoryValue = null;

      if (currentStats.inventoryValue !== null) {
        newInventoryValue = Money.subtract(currentStats.inventoryValue, costOfGoodsSold);
        if (newInventoryValue.lt(0)) newInventoryValue = Money.init(0);
        newInventoryValue = Money.toNumber(newInventoryValue);
      }

      const newStats = {
        totalRevenue: Money.toNumber(Money.add(currentStats.totalRevenue, saleDayStat.revenue)),
        totalNetProfit: Money.toNumber(Money.add(currentStats.totalNetProfit, saleDayStat.profit)),
        totalOrders: currentStats.totalOrders + (saleDayStat.orders || 0),
        totalItemsSold: Number(Money.add(currentStats.totalItemsSold, saleDayStat.itemsSold).round(3).toString()),
        inventoryValue: newInventoryValue,
        hasMissingCosts: Boolean(currentStats.hasMissingCosts || saleDayStat.hasMissingCosts),
        hasUnknownRevenueAttribution: Boolean(
          currentStats.hasUnknownRevenueAttribution || saleDayStat.hasUnknownRevenueAttribution
        ),
        hasUnknownSaleRevenue: Boolean(currentStats.hasUnknownSaleRevenue || saleDayStat.hasUnknownSaleRevenue)
      };

      set({ stats: newStats });

      if (newInventoryValue !== null) {
        await saveData(STORES.STATS, { id: 'inventory_summary', value: newStats.inventoryValue });
      }
    } catch (error) {
      Logger.error('Error updating stats:', error);
    }
  }
  });
});

const setStatsStateUnsafe = useStatsStore.setState;
useStatsStore.setState = (...args) => {
  if (!canAccessTenantOwnedRuntimeCache()) return;
  return setStatsStateUnsafe(...args);
};

localTenantAccessController.subscribe((tenantState) => {
  if (!tenantState.enabled || tenantState.status === LOCAL_TENANT_STATUS.GRANTED) return;
  for (const cancel of [...activeStatsWorkers]) cancel();
  setStatsStateUnsafe({ stats: createEmptyStats(), isLoading: false });
});
