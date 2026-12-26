import { useAppStore } from '../../store/useAppStore';
import {
  getLicenseKeyFromDetails,
  getPlanFeaturesFromLicenseDetails,
  isCloudCashSyncEnabled,
  isCloudCustomerCreditSyncEnabled,
  isCloudProductsSyncEnabled,
  isCloudSalesReportsFinalEnabled,
  isFeatureEnabled
} from '../sync/syncConstants';
const callCloudReport = async (method, args) => {
  const { reportsCloudRepository } = await import('./reportsCloudRepository');
  return reportsCloudRepository[method](args);
};
import { reportsLocalRepository } from './reportsLocalRepository';
import { reportsMapper } from './reportsMapper';
import { reportsCacheService } from './reportsCacheService';
import { REPORT_SOURCE_MODES, buildReportSource } from './reportSourceBadges';
import { getLineCostSnapshot, getLineRevenue, getSaleLineRevenueAllocations } from '../sales/financialPolicy';
import { Money } from '../../utils/moneyMath';

export const REPORT_SYNC_UPDATED_EVENT = 'lanzo:reports-sync-updated';

const REPORT_TYPES = Object.freeze({
  OVERVIEW: 'overview',
  SALES_FINAL_OVERVIEW: 'sales_final_overview',
  SALES_FINAL_HISTORY: 'sales_final_history',
  SALES_FINAL_BUSINESS_INSIGHTS: 'sales_final_business_insights',
  SALES_PROFIT: 'sales_profit',
  CASH: 'cash',
  CUSTOMER_CREDIT: 'customer_credit',
  PRODUCT_CATALOG: 'product_catalog',
  TIMESERIES: 'timeseries'
});

const CLOUD_TIMESERIES_METRICS = new Set([
  'cash_entries',
  'cash_exits',
  'customer_payments',
  'customer_debt',
  'cash_difference',
  'gross_sales',
  'cancelled_sales',
  'net_sales',
  'cogs',
  'gross_profit',
  'items_sold'
]);

const FINAL_SALES_EXPORT_TYPES = new Set([
  'sales',
  'sale_items',
  'sale_payments',
  'sale_cancellations',
  'cash_movements',
  'inventory_movements',
  'customer_ledger',
  'profit',
  'audit'
]);

const DEFAULT_CACHE_WARNING = 'Sin conexion o servicio no disponible. Mostrando el ultimo reporte cloud guardado en este dispositivo.';
const DEFAULT_OFFLINE_LOCAL_WARNING = 'Sin conexion y sin snapshot cloud previo. Se muestran datos locales de este dispositivo.';
const DEFAULT_CLOUD_ERROR_CACHE_WARNING = 'No se pudo cargar el reporte cloud. Mostrando el ultimo snapshot guardado.';
const DEFAULT_CLOUD_ERROR_LOCAL_WARNING = 'No se pudo cargar el reporte cloud y no hay snapshot previo. Se muestran datos locales de este dispositivo.';

const isOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;

const hasExplicitReportFailure = (payload) => {
  let data = payload;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return false;
    }
  }
  return data?.success === false || data?.raw?.success === false || data?.data?.success === false;
};

const isCloudReportsSyncEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'cloud_pos_sync') && isFeatureEnabled(features, 'cloud_reports_sync');
};

const getMode = (licenseDetailsOverride = undefined) => {
  const state = useAppStore.getState();
  const licenseDetails = licenseDetailsOverride === undefined
    ? (state?.licenseDetails || null)
    : (licenseDetailsOverride || null);
  const licenseKey = getLicenseKeyFromDetails(licenseDetails);

  return {
    licenseDetails,
    licenseKey,
    cloudReports: Boolean(licenseKey && isCloudReportsSyncEnabled(licenseDetails)),
    cloudCash: Boolean(licenseKey && isCloudCashSyncEnabled(licenseDetails)),
    cloudCredit: Boolean(licenseKey && isCloudCustomerCreditSyncEnabled(licenseDetails)),
    cloudProducts: Boolean(licenseKey && isCloudProductsSyncEnabled(licenseDetails)),
    cloudSalesFinal: Boolean(licenseKey && isCloudSalesReportsFinalEnabled(licenseDetails)),
    online: isOnline()
  };
};

const uniqueWarnings = (...warningGroups) => Array.from(new Set(
  warningGroups.flat().filter(Boolean).map((warning) => String(warning))
));

const applySourceState = (report, {
  sourceMode = REPORT_SOURCE_MODES.LOCAL,
  stale = false,
  warnings = []
} = {}) => {
  const source = report?.source || buildReportSource({ mode: sourceMode });
  return {
    ...report,
    source: {
      ...source,
      mode: sourceMode,
      stale: Boolean(stale),
      warnings: uniqueWarnings(warnings, source.warnings || [], report?.warnings || [])
    }
  };
};

const normalizeCachedPayload = ({ cached, mapper, cacheWarning = DEFAULT_CACHE_WARNING }) => {
  if (hasExplicitReportFailure(cached?.payload)) {
    throw new Error('CACHED_REPORT_EXPLICITLY_FAILED');
  }
  const mapped = mapper(cached.payload, { mode: REPORT_SOURCE_MODES.CACHE, stale: true });
  if (mapped?.success === false) throw new Error('CACHED_REPORT_EXPLICITLY_FAILED');
  return applySourceState(mapped, {
    sourceMode: REPORT_SOURCE_MODES.CACHE,
    stale: true,
    warnings: [cacheWarning, ...(mapped.source?.warnings || [])]
  });
};

export const withCacheFallback = async ({
  reportType,
  filters = {},
  cacheContext = null,
  cacheEnabled = true,
  allowLocalFallback = true,
  reportMode,
  loader,
  mapper,
  localFallback,
  offlineWarning = DEFAULT_OFFLINE_LOCAL_WARNING,
  cacheWarning = DEFAULT_CACHE_WARNING,
  cloudErrorCacheWarning = DEFAULT_CLOUD_ERROR_CACHE_WARNING,
  cloudErrorLocalWarning = DEFAULT_CLOUD_ERROR_LOCAL_WARNING
}) => {
  if (!reportMode?.online) {
    const cached = cacheEnabled
      ? await reportsCacheService.getSnapshot(reportType, filters, cacheContext)
      : null;
    if (cached?.payload && !hasExplicitReportFailure(cached.payload)) {
      try {
        return normalizeCachedPayload({ cached, mapper, cacheWarning });
      } catch {
        // Ignore a malformed or explicitly unsuccessful snapshot.
      }
    }

    if (!allowLocalFallback) throw new Error('REPORT_CACHE_UNAVAILABLE');

    const local = await localFallback();
    return applySourceState(local, {
      sourceMode: REPORT_SOURCE_MODES.LOCAL,
      stale: false,
      warnings: [offlineWarning]
    });
  }

  try {
    const payload = await loader();
    const mapped = mapper(payload, { mode: REPORT_SOURCE_MODES.CLOUD, stale: false });
    if (hasExplicitReportFailure(payload) || mapped?.success === false) {
      const code = payload?.code || payload?.error?.code;
      throw new Error(typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'REPORT_RPC_EXPLICITLY_FAILED');
    }
    if (cacheEnabled) {
      await reportsCacheService.saveSnapshot(reportType, filters, mapped, mapped.source, cacheContext);
    }
    return mapped;
  } catch (error) {
    const cached = cacheEnabled
      ? await reportsCacheService.getSnapshot(reportType, filters, cacheContext)
      : null;
    if (cached?.payload && !hasExplicitReportFailure(cached.payload)) {
      try {
        return normalizeCachedPayload({
          cached,
          mapper,
          cacheWarning: cloudErrorCacheWarning || cacheWarning
        });
      } catch {
        // Ignore a malformed or explicitly unsuccessful snapshot.
      }
    }

    if (!allowLocalFallback) throw error;

    const local = await localFallback();
    return applySourceState(local, {
      sourceMode: REPORT_SOURCE_MODES.MIXED,
      stale: false,
      warnings: [cloudErrorLocalWarning, error?.message || 'Error desconocido']
    });
  }
};

const normalizeOverviewFilters = (filters = {}) => ({
  dateFrom: filters.dateFrom || null,
  dateTo: filters.dateTo || null,
  scope: filters.scope || 'mine',
  staffUserId: filters.staffUserId || filters.staff_user_id || null,
  deviceId: filters.deviceId || filters.device_id || null,
  cashSessionId: filters.cashSessionId || filters.cash_session_id || null,
  customerId: filters.customerId || filters.customer_id || null,
  productId: filters.productId || filters.product_id || null,
  categoryId: filters.categoryId || filters.category_id || null
});

const normalizeSalesFinalHistoryFilters = (filters = {}) => ({
  ...normalizeOverviewFilters(filters),
  status: filters.status === 'all' ? null : (filters.status || null),
  paymentMethod: filters.paymentMethod === 'all' ? null : (filters.paymentMethod || filters.payment_method || null),
  laboratoryId: filters.laboratoryId || filters.laboratory_id || null,
  search: filters.search || filters.query || null,
  limit: Math.max(Number(filters.limit) || 50, 1),
  offset: Math.max(Number(filters.offset) || 0, 0)
});

const normalizeSalesProfitFilters = (filters = {}) => ({
  dateFrom: filters.dateFrom || null,
  dateTo: filters.dateTo || null,
  scope: filters.scope || 'mine',
  staffUserId: filters.staffUserId || filters.staff_user_id || null,
  productId: filters.productId || filters.product_id || null,
  categoryId: filters.categoryId || filters.category_id || null,
  limit: Math.max(Number(filters.limit) || 100, 1),
  offset: Math.max(Number(filters.offset) || 0, 0)
});

const normalizeBusinessInsightsFilters = (filters = {}) => ({
  ...normalizeOverviewFilters(filters),
  previousDateFrom: filters.previousDateFrom || filters.previous_date_from || null,
  previousDateTo: filters.previousDateTo || filters.previous_date_to || null
});

const normalizeCashFilters = (filters = {}) => ({
  dateFrom: filters.dateFrom || null,
  dateTo: filters.dateTo || null,
  staffUserId: filters.staffUserId || filters.staff_user_id || null,
  status: filters.status || null,
  limit: filters.limit || 100,
  offset: filters.offset || 0,
  scope: filters.scope || 'mine'
});

const normalizeCustomerCreditFilters = (filters = {}) => ({
  dateFrom: filters.dateFrom || null,
  dateTo: filters.dateTo || null,
  customerId: filters.customerId || filters.customer_id || null,
  limit: filters.limit || 100,
  offset: filters.offset || 0,
  scope: filters.scope || 'mine'
});

const normalizeProductCatalogFilters = (filters = {}) => ({
  dateFrom: filters.dateFrom || null,
  dateTo: filters.dateTo || null,
  limit: filters.limit || 100,
  offset: filters.offset || 0,
  scope: filters.scope || 'mine'
});

const normalizeTimeseriesFilters = (filters = {}) => ({
  metric: filters.metric || 'cash_entries',
  granularity: filters.granularity || 'day',
  dateFrom: filters.dateFrom || null,
  dateTo: filters.dateTo || null,
  scope: filters.scope || 'mine'
});

const mapCloudReport = (payload, options = {}) => reportsMapper.normalizeReportPayload(payload, {
  mode: options.mode || REPORT_SOURCE_MODES.CLOUD,
  stale: Boolean(options.stale)
});

const mapCloudFinalReport = (payload, options = {}) => reportsMapper.normalizeReportPayload(payload, {
  mode: options.stale ? REPORT_SOURCE_MODES.CACHE : REPORT_SOURCE_MODES.CLOUD_FINAL,
  stale: Boolean(options.stale)
});

const mapCloudFinalHistoryReport = (payload, options = {}) => reportsMapper.normalizeSalesFinalHistoryPayload(payload, {
  mode: options.stale ? REPORT_SOURCE_MODES.CACHE : REPORT_SOURCE_MODES.CLOUD_FINAL,
  stale: Boolean(options.stale)
});

const buildLocalSalesHistoryFallback = async (filters = {}, warnings = []) => {
  const dateRange = filters.dateRange || ((filters.dateFrom || filters.dateTo) ? {
    start: filters.dateFrom || null,
    end: filters.dateTo || null
  } : null);
  const localReport = await reportsLocalRepository.getOverviewReport({
    ...filters,
    ...(dateRange ? { dateRange } : {})
  });
  const sales = Array.isArray(localReport.sales) ? localReport.sales : [];
  const laboratoryId = filters.laboratoryId ? String(filters.laboratoryId) : null;
  const allSales = laboratoryId
    ? sales.filter((sale) => (Array.isArray(sale.items) ? sale.items : []).some((item) => {
      const id = item.laboratoryIdSnapshot ?? item.laboratory_id_snapshot
        ?? item.laboratoryId ?? item.laboratory_id ?? null;
      return laboratoryId === '__unknown__' ? !id : String(id || '') === laboratoryId;
    }))
    : sales;
  const offset = Math.max(Number(filters.offset) || 0, 0);
  const limit = Math.max(Number(filters.limit) || 50, 1);
  const rows = allSales.slice(offset, offset + limit);

  return reportsMapper.normalizeSalesFinalHistoryPayload({
    success: true,
    generated_at: new Date().toISOString(),
    rows,
    total_count: allSales.length,
    limit,
    offset,
    has_more: offset + rows.length < allSales.length,
    warnings,
    source: {
      mode: REPORT_SOURCE_MODES.LOCAL,
      official: [],
      local: ['sales'],
      warnings
    }
  }, { mode: REPORT_SOURCE_MODES.LOCAL });
};

const numberOrNull = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(String(value).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(numeric) ? numeric : null;
};

const buildLocalSalesProfitFallback = async (filters = {}, warnings = []) => {
  const localReport = await reportsLocalRepository.getOverviewReport(filters);
  const allSales = Array.isArray(localReport.sales) ? localReport.sales : [];
  const productFilter = filters.productId ? String(filters.productId) : null;
  const categoryFilter = filters.categoryId ? String(filters.categoryId) : null;
  const allRows = [];
  let hasUnknownDiscountAllocation = false;

  allSales.forEach((sale = {}) => {
    const saleId = sale.id ?? sale.sale_id ?? sale.cloudSaleId ?? sale.cloud_sale_id ?? null;
    const soldAt = sale.soldAt ?? sale.sold_at ?? sale.timestamp ?? sale.created_at ?? null;
    const items = Array.isArray(sale.items)
      ? sale.items
      : (Array.isArray(sale.sale_items) ? sale.sale_items : []);
    const lineRevenueAllocations = getSaleLineRevenueAllocations({ ...sale, items });
    const lineRevenueAttributionKnown = lineRevenueAllocations.status !== 'unknown';

    items.forEach((item = {}, index) => {
      const productId = item.productId ?? item.product_id ?? item.id ?? null;
      const categoryId = item.categoryId ?? item.category_id ?? null;
      if (productFilter && String(productId ?? '') !== productFilter) return;
      if (categoryFilter && String(categoryId ?? '') !== categoryFilter) return;

      const quantity = numberOrNull(item.quantity ?? item.qty) ?? 0;
      if (quantity <= 0) return;
      if (!lineRevenueAttributionKnown) hasUnknownDiscountAllocation = true;
      const recordedLineTotal = numberOrNull(item.total ?? item.line_total ?? item.lineTotal ?? item.net_total);
      const attributedLineTotal = lineRevenueAttributionKnown
        ? numberOrNull(lineRevenueAllocations.amounts[index]?.round(2).toString())
        : null;
      const saleDiscountAllocated = attributedLineTotal === null
        ? null
        : Math.max(0, Money.toNumber(Money.subtract(getLineRevenue(item), attributedLineTotal)));
      const costSnapshot = getLineCostSnapshot(item);
      const unitCost = costSnapshot.amount;
      const costKnown = costSnapshot.isKnown;
      const cogs = costKnown ? (costSnapshot.isTotal ? unitCost : unitCost * quantity) : null;
      const grossProfit = costKnown && attributedLineTotal !== null ? attributedLineTotal - cogs : null;

      allRows.push({
        sale_id: saleId,
        sale_item_id: item.saleItemId ?? item.sale_item_id ?? item.lineId ?? item.line_id ?? null,
        sold_at: soldAt,
        product_id: productId,
        product_name: item.name ?? item.product_name ?? item.productName ?? item.description ?? 'Producto',
        quantity,
        line_total: recordedLineTotal,
        attributed_line_total: attributedLineTotal,
        sale_discount_allocated: saleDiscountAllocated,
        unit_cost: costKnown ? cogs / quantity : null,
        movement_cost: null,
        cogs,
        gross_profit: grossProfit,
        gross_margin_percent: costKnown && attributedLineTotal !== null && attributedLineTotal > 0 ? (grossProfit / attributedLineTotal) * 100 : null,
        cost_source: costKnown ? 'sale_item_snapshot' : 'missing',
        profit_status: costKnown && attributedLineTotal !== null ? 'estimated' : 'incomplete',
        discount_allocation_status: lineRevenueAllocations.status
      });
    });
  });

  const offset = Math.max(Number(filters.offset) || 0, 0);
  const limit = Math.max(Number(filters.limit) || 100, 1);
  const rows = allRows.slice(offset, offset + limit);
  return reportsMapper.normalizeReportPayload({
    success: true,
    generated_at: new Date().toISOString(),
    rows,
    total_count: allRows.length,
    limit,
    offset,
    has_more: offset + rows.length < allRows.length,
    warnings: hasUnknownDiscountAllocation
      ? [...warnings, 'Hay ventas con descuentos globales sin desglose suficiente; su rentabilidad por producto se muestra como incompleta.']
      : warnings,
    source: {
      mode: REPORT_SOURCE_MODES.LOCAL,
      official: [],
      local: ['sales'],
      warnings
    }
  }, { mode: REPORT_SOURCE_MODES.LOCAL });
};

const rowsToCsv = (rows = []) => {
  const list = Array.isArray(rows) ? rows : [];
  const columns = Array.from(list.reduce((set, row) => {
    Object.keys(row || {}).forEach((key) => set.add(key));
    return set;
  }, new Set()));

  const escape = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
  return [columns, ...list.map((row) => columns.map((column) => row?.[column]))]
    .map((row) => row.map(escape).join(','))
    .join('\n');
};

export const reportsRepository = {
  getReportMode(licenseDetails = undefined) {
    const mode = getMode(licenseDetails);
    if (!mode.cloudReports) return { mode: REPORT_SOURCE_MODES.LOCAL, ...mode };
    if (!mode.online) return { mode: REPORT_SOURCE_MODES.CACHE, ...mode };
    if (mode.cloudSalesFinal) return { mode: REPORT_SOURCE_MODES.CLOUD_FINAL, ...mode };
    return { mode: REPORT_SOURCE_MODES.MIXED, ...mode };
  },

  async getOverviewReport(filters = {}, { cacheContextKey = null, strictOfficial = false } = {}) {
    const mode = getMode();
    if (strictOfficial && (!mode.cloudSalesFinal || !cacheContextKey)) {
      throw new Error('REPORT_OFFICIAL_CONTEXT_REQUIRED');
    }
    const cloudFilters = normalizeOverviewFilters(filters);
    const cacheContext = cacheContextKey
      ? { licenseKey: mode.licenseKey, actorContext: cacheContextKey }
      : null;

    if (mode.cloudSalesFinal) {
      return withCacheFallback({
        reportType: REPORT_TYPES.SALES_FINAL_OVERVIEW,
        filters: cloudFilters,
        cacheContext,
        // Statistics never substitute a persisted snapshot or Local for a failed official read.
        cacheEnabled: !strictOfficial,
        allowLocalFallback: !strictOfficial,
        reportMode: mode,
        loader: () => callCloudReport('getSalesFinalOverview', { licenseKey: mode.licenseKey, ...cloudFilters,
          ...(cacheContextKey ? { requestContextKey: cacheContextKey } : {}) }),
        mapper: mapCloudFinalReport,
        localFallback: () => reportsLocalRepository.getOverviewReport(filters),
        offlineWarning: 'Sin conexion y sin snapshot cloud final previo. Se muestran datos locales no oficiales de este dispositivo.',
        cacheWarning: 'Mostrando el ultimo reporte cloud final guardado. Puede estar desactualizado.',
        cloudErrorCacheWarning: 'No se pudo cargar el reporte cloud final. Mostrando el ultimo snapshot guardado.',
        cloudErrorLocalWarning: 'No se pudo cargar el reporte cloud final y no hay snapshot previo. Se muestran datos locales no oficiales.'
      });
    }

    if (!mode.cloudReports || !mode.cloudCash || !mode.cloudCredit || !mode.cloudProducts) {
      return reportsLocalRepository.getOverviewReport(filters);
    }

    return withCacheFallback({
      reportType: REPORT_TYPES.OVERVIEW,
      filters: cloudFilters,
      cacheContext,
      reportMode: mode,
      loader: () => callCloudReport('getOverviewReport', { licenseKey: mode.licenseKey, ...cloudFilters }),
      mapper: (payload, options = {}) => reportsMapper.normalizeCloudOverviewAsMixed(payload, { stale: Boolean(options.stale) }),
      localFallback: () => reportsLocalRepository.getOverviewReport(filters),
      offlineWarning: DEFAULT_OFFLINE_LOCAL_WARNING,
      cacheWarning: DEFAULT_CACHE_WARNING,
      cloudErrorCacheWarning: DEFAULT_CLOUD_ERROR_CACHE_WARNING,
      cloudErrorLocalWarning: 'No se pudo cargar el reporte cloud y no hay snapshot previo. Se mantienen ventas y datos locales de este dispositivo.'
    });
  },

  async getSalesFinalHistory(filters = {}, { cacheContextKey = null, strictOfficial = false, discardCachedResponse = false } = {}) {
    const mode = getMode();
    if (strictOfficial && (!mode.cloudSalesFinal || !cacheContextKey)) {
      throw new Error('REPORT_OFFICIAL_CONTEXT_REQUIRED');
    }
    const cloudFilters = normalizeSalesFinalHistoryFilters(filters);
    const localHistoryWarning = 'Historial local no oficial de este dispositivo.';

    if (!mode.cloudSalesFinal) {
      return buildLocalSalesHistoryFallback(cloudFilters, [localHistoryWarning]);
    }

    return withCacheFallback({
      reportType: REPORT_TYPES.SALES_FINAL_HISTORY,
      filters: cloudFilters,
      cacheContext: cacheContextKey
        ? { licenseKey: mode.licenseKey, actorContext: cacheContextKey }
        : null,
      cacheEnabled: Boolean(cacheContextKey) && !strictOfficial,
      allowLocalFallback: false,
      reportMode: mode,
      loader: () => callCloudReport('getSalesFinalHistory', { licenseKey: mode.licenseKey, ...cloudFilters, discardCachedResponse,
        ...(cacheContextKey ? { requestContextKey: cacheContextKey } : {}) }),
      mapper: mapCloudFinalHistoryReport,
      localFallback: () => buildLocalSalesHistoryFallback(cloudFilters, [localHistoryWarning]),
      offlineWarning: 'Sin conexión y sin snapshot cloud final previo. Se muestra historial local no oficial de este dispositivo.',
      cacheWarning: 'Último snapshot cloud final de historial. Puede estar desactualizado.',
      cloudErrorCacheWarning: 'No se pudo cargar historial cloud final. Mostrando el último snapshot guardado.',
      cloudErrorLocalWarning: 'No se pudo cargar historial cloud final y no hay snapshot previo. Se muestra historial local no oficial de este dispositivo.'
    });
  },

  async getSalesFinalBusinessInsights(filters = {}, { cacheContextKey = null } = {}) {
    const mode = getMode();
    if (!mode.cloudSalesFinal || !cacheContextKey) {
      throw new Error('REPORT_OFFICIAL_CONTEXT_REQUIRED');
    }
    const cloudFilters = normalizeBusinessInsightsFilters(filters);
    return withCacheFallback({
      reportType: REPORT_TYPES.SALES_FINAL_BUSINESS_INSIGHTS,
      filters: cloudFilters,
      cacheContext: { licenseKey: mode.licenseKey, actorContext: cacheContextKey },
      // Rankings and comparisons require one complete, current, actor-bound
      // PostgreSQL aggregation. Never substitute a local or paged history.
      cacheEnabled: false,
      allowLocalFallback: false,
      reportMode: mode,
      loader: () => callCloudReport('getSalesFinalBusinessInsights', {
        licenseKey: mode.licenseKey,
        ...cloudFilters,
        requestContextKey: cacheContextKey
      }),
      mapper: mapCloudFinalReport,
      localFallback: async () => { throw new Error('REPORT_OFFICIAL_CONTEXT_REQUIRED'); }
    });
  },

  async getSalesProfitReport(filters = {}) {
    const mode = getMode();
    const cloudFilters = normalizeSalesProfitFilters(filters);
    const localProfitWarning = 'Rentabilidad local estimada desde artículos guardados en este dispositivo.';

    if (!mode.cloudSalesFinal) {
      return buildLocalSalesProfitFallback(cloudFilters, [localProfitWarning]);
    }

    return withCacheFallback({
      reportType: REPORT_TYPES.SALES_PROFIT,
      filters: cloudFilters,
      reportMode: mode,
      loader: () => callCloudReport('getSalesProfitReport', { licenseKey: mode.licenseKey, ...cloudFilters }),
      mapper: mapCloudFinalReport,
      localFallback: () => buildLocalSalesProfitFallback(cloudFilters, [localProfitWarning]),
      offlineWarning: 'Sin conexión y sin snapshot cloud de utilidad previo. Se muestra detalle local estimado y no oficial.',
      cacheWarning: 'Último snapshot cloud de utilidad. Puede estar desactualizado.',
      cloudErrorCacheWarning: 'No se pudo cargar el detalle cloud de utilidad. Mostrando el último snapshot guardado.',
      cloudErrorLocalWarning: 'No se pudo cargar el detalle cloud de utilidad y no hay snapshot previo. Se muestra detalle local estimado y no oficial.'
    });
  },

  async getCashReport(filters = {}) {
    const mode = getMode();
    if (!mode.cloudReports || !mode.cloudCash) return reportsLocalRepository.getCashReport(filters);

    const cloudFilters = normalizeCashFilters(filters);

    return withCacheFallback({
      reportType: REPORT_TYPES.CASH,
      filters: cloudFilters,
      reportMode: mode,
      loader: () => callCloudReport('getCashReport', { licenseKey: mode.licenseKey, ...cloudFilters }),
      mapper: mapCloudReport,
      localFallback: () => reportsLocalRepository.getCashReport(filters),
      offlineWarning: 'Sin conexion y sin snapshot cloud de caja previo. Se muestra caja local de este dispositivo.',
      cacheWarning: 'Mostrando el ultimo snapshot cloud guardado de caja. Puede estar desactualizado.',
      cloudErrorCacheWarning: 'No se pudo cargar caja cloud. Mostrando el ultimo snapshot guardado.',
      cloudErrorLocalWarning: 'No se pudo cargar caja cloud y no hay snapshot previo. Se muestra caja local de este dispositivo.'
    });
  },

  async getCustomerCreditReport(filters = {}) {
    const mode = getMode();
    if (!mode.cloudReports || !mode.cloudCredit) return reportsLocalRepository.getCustomerCreditReport(filters);

    const cloudFilters = normalizeCustomerCreditFilters(filters);

    return withCacheFallback({
      reportType: REPORT_TYPES.CUSTOMER_CREDIT,
      filters: cloudFilters,
      reportMode: mode,
      loader: () => callCloudReport('getCustomerCreditReport', { licenseKey: mode.licenseKey, ...cloudFilters }),
      mapper: mapCloudReport,
      localFallback: () => reportsLocalRepository.getCustomerCreditReport(filters),
      offlineWarning: 'Sin conexion y sin snapshot cloud de credito previo. Se muestra credito local de este dispositivo.',
      cacheWarning: 'Mostrando el ultimo snapshot cloud guardado de credito/abonos. Puede estar desactualizado.',
      cloudErrorCacheWarning: 'No se pudo cargar credito/abonos cloud. Mostrando el ultimo snapshot guardado.',
      cloudErrorLocalWarning: 'No se pudo cargar credito/abonos cloud y no hay snapshot previo. Se muestra credito local de este dispositivo.'
    });
  },

  async getProductCatalogReport(filters = {}) {
    const mode = getMode();
    if (!mode.cloudReports || !mode.cloudProducts) return reportsLocalRepository.getProductCatalogReport(filters);

    const cloudFilters = normalizeProductCatalogFilters(filters);

    return withCacheFallback({
      reportType: REPORT_TYPES.PRODUCT_CATALOG,
      filters: cloudFilters,
      reportMode: mode,
      loader: () => callCloudReport('getProductCatalogReport', { licenseKey: mode.licenseKey, ...cloudFilters }),
      mapper: mapCloudReport,
      localFallback: () => reportsLocalRepository.getProductCatalogReport(filters),
      offlineWarning: 'Sin conexion y sin snapshot cloud de catalogo previo. Se muestra catalogo local de este dispositivo.',
      cacheWarning: 'Mostrando el ultimo snapshot cloud guardado de catalogo. Puede estar desactualizado.',
      cloudErrorCacheWarning: 'No se pudo cargar catalogo cloud. Mostrando el ultimo snapshot guardado.',
      cloudErrorLocalWarning: 'No se pudo cargar catalogo cloud y no hay snapshot previo. Se muestra catalogo local de este dispositivo.'
    });
  },

  async getTimeseriesReport(filters = {}) {
    const mode = getMode();
    const cloudFilters = normalizeTimeseriesFilters(filters);
    const metric = String(cloudFilters.metric || '').toLowerCase();

    if (!mode.cloudReports) return reportsLocalRepository.getTimeseriesReport(filters);

    if (mode.cloudSalesFinal && ['gross_sales', 'cancelled_sales', 'net_sales', 'cogs', 'gross_profit', 'items_sold'].includes(metric)) {
      return withCacheFallback({
        reportType: REPORT_TYPES.TIMESERIES,
        filters: cloudFilters,
        reportMode: mode,
        loader: () => callCloudReport('getSalesFinalTimeseries', { licenseKey: mode.licenseKey, ...cloudFilters }),
        mapper: mapCloudFinalReport,
        localFallback: () => reportsLocalRepository.getTimeseriesReport(filters),
        offlineWarning: 'Sin conexion y sin snapshot cloud final de series previo. Se muestran series locales no oficiales.',
        cacheWarning: 'Mostrando el ultimo snapshot cloud final guardado de series. Puede estar desactualizado.'
      });
    }

    if (!CLOUD_TIMESERIES_METRICS.has(metric)) {
      const local = await reportsLocalRepository.getTimeseriesReport(filters);
      return applySourceState(local, {
        sourceMode: REPORT_SOURCE_MODES.LOCAL,
        stale: false,
        warnings: [
          `La metrica "${cloudFilters.metric}" todavia no tiene fuente cloud. Se usa reporte local de este dispositivo.`,
          'No se mezclan ventas locales con ventas cloud oficiales.'
        ]
      });
    }

    return withCacheFallback({
      reportType: REPORT_TYPES.TIMESERIES,
      filters: cloudFilters,
      reportMode: mode,
      loader: () => callCloudReport('getTimeseriesReport', { licenseKey: mode.licenseKey, ...cloudFilters }),
      mapper: mapCloudReport,
      localFallback: () => reportsLocalRepository.getTimeseriesReport(filters),
      offlineWarning: 'Sin conexion y sin snapshot cloud de series previo. Se muestran series locales disponibles de este dispositivo.',
      cacheWarning: 'Mostrando el ultimo snapshot cloud guardado de series. Puede estar desactualizado.',
      cloudErrorCacheWarning: 'No se pudo cargar series cloud. Mostrando el ultimo snapshot guardado.',
      cloudErrorLocalWarning: 'No se pudo cargar series cloud y no hay snapshot previo. Se muestran series locales disponibles de este dispositivo.'
    });
  },

  async exportReportCsv(reportType, filters = {}) {
    const mode = getMode();
    let payload;

    if (mode.cloudSalesFinal && mode.online && FINAL_SALES_EXPORT_TYPES.has(reportType)) {
      payload = await callCloudReport('exportSalesFinal', { licenseKey: mode.licenseKey, dataset: reportType, ...filters });
    } else if (mode.cloudReports && mode.online) {
      payload = await callCloudReport('exportReportData', { licenseKey: mode.licenseKey, reportType, ...filters });
    } else if (reportType === 'product_inventory') {
      payload = await reportsLocalRepository.getProductCatalogReport(filters);
      payload.rows = payload.inventory || [];
    } else if (reportType === 'customer_debts') {
      payload = await reportsLocalRepository.getCustomerCreditReport(filters);
      payload.rows = payload.top_debtors || [];
    } else {
      payload = await reportsLocalRepository.getOverviewReport(filters);
      payload.rows = payload.sales || [];
    }

    return {
      success: true,
      filename: `${reportType}-${new Date().toISOString().slice(0, 10)}.csv`,
      csv: rowsToCsv(payload.rows || []),
      rows: payload.rows || []
    };
  }
};

export default reportsRepository;
