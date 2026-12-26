import { projectCloudPharmacyCostAuthority } from '../inventory/pharmacyCostAuthority';
import {
  CLOUD_FINAL_OFFICIAL_MODULES,
  CLOUD_OFFICIAL_MODULES,
  DEFAULT_CLOUD_FINAL_WARNINGS,
  DEFAULT_MIXED_WARNINGS,
  LOCAL_ONLY_MODULES,
  REPORT_SOURCE_MODES,
  buildReportSource
} from './reportSourceBadges';
import { normalizeSaleTraceability } from '../sales/saleReference';

const parsePayload = (payload) => {
  if (typeof payload === 'string') {
    try {
      return JSON.parse(payload);
    } catch {
      return {};
    }
  }
  return payload || {};
};

const normalizeWarnings = (warnings = []) => (
  Array.isArray(warnings) ? warnings.filter(Boolean) : [warnings].filter(Boolean)
);

const uniqueWarnings = (...groups) => Array.from(new Set(groups.flat().filter(Boolean).map((warning) => String(warning))));

const toNumber = (value, fallback = 0) => {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(String(value).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(parsed) ? parsed : fallback;
};

const pick = (row = {}, keys = [], fallback = null) => {
  for (const key of keys) {
    const value = row?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return fallback;
};

const normalizeArray = (value) => (Array.isArray(value) ? value : []);

const hasHistoricalValue = (row = {}, keys = []) => keys.some((key) => (
  row?.[key] !== undefined && row?.[key] !== null && row?.[key] !== ''
));

const firstHistoricalValue = (row = {}, keys = []) => {
  for (const key of keys) {
    if (row?.[key] !== undefined && row?.[key] !== null && row?.[key] !== '') {
      return { field: key, value: row[key] };
    }
  }
  return null;
};

const historicalReceiptRawValues = (row = {}, items = []) => {
  const fields = {
    sourceModeKnown: ['sourceMode', 'source_mode'],
    statusKnown: ['status', 'sale_status'],
    soldAtKnown: ['soldAt', 'sold_at', 'timestamp', 'created_at'],
    totalKnown: ['total', 'net_total', 'net_sales_total'],
    currencyKnown: ['currency', 'currency_code'],
    businessNameSnapshotKnown: ['businessNameSnapshot', 'business_name_snapshot', 'companyNameSnapshot', 'company_name_snapshot'],
    financialFolioKnown: ['folio', 'cloud_folio', 'cloudFolio', 'local_folio', 'localFolio'],
    operationalFolioKnown: ['posFolio', 'pos_folio', 'operationalFolio', 'operational_folio'],
    ecommerceOrderCodeKnown: ['ecommerceOrderCode', 'ecommerce_order_code', 'ecommerceOrderId', 'ecommerce_order_id'],
    itemCountKnown: ['itemsCount', 'items_count'],
    paymentMethodKnown: ['paymentMethod', 'payment_method'],
    initialPaidKnown: ['initialAmountPaid', 'initial_amount_paid', 'amountPaid', 'amount_paid', 'abono', 'paid_total'],
    initialCreditKnown: ['initialCreditAmount', 'initial_credit_amount', 'originalBalanceDue', 'original_balance_due'],
    receivedAmountKnown: ['receivedAmount', 'received_amount'],
    changeAmountKnown: ['changeAmount', 'change_amount'],
    subtotalKnown: ['subtotal', 'grossSubtotal', 'gross_subtotal'],
    discountKnown: ['discount', 'discountTotal', 'discount_total'],
    taxKnown: ['taxTotal', 'tax_total'],
    loyaltyEarnedAmountKnown: ['loyaltyEarnedAmount', 'loyalty_earned_amount'],
    paymentsKnown: ['payments', 'sale_payments', 'paymentBreakdown', 'payment_breakdown']
  };
  const rawValues = {};
  Object.entries(fields).forEach(([evidenceKey, keys]) => {
    const original = firstHistoricalValue(row, keys);
    if (original) rawValues[evidenceKey] = original;
    else if (evidenceKey === 'paymentsKnown' && Array.isArray(row.paymentDetails?.payments)) {
      rawValues[evidenceKey] = { field: 'paymentDetails.payments', value: row.paymentDetails.payments };
    } else if (evidenceKey === 'paymentsKnown' && Array.isArray(row.payment_details?.payments)) {
      rawValues[evidenceKey] = { field: 'payment_details.payments', value: row.payment_details.payments };
    }
  });
  const originalItems = firstHistoricalValue(row, ['items', 'sale_items']);
  if (originalItems) rawValues.itemsKnown = { field: originalItems.field, value: items };
  return rawValues;
};

const buildHistoricalReceiptItemEvidence = (item = {}) => ({
  nameKnown: hasHistoricalValue(item, ['name', 'product_name', 'productName', 'description']),
  quantityKnown: hasHistoricalValue(item, ['quantity', 'qty']),
  unitPriceKnown: hasHistoricalValue(item, ['appliedUnitPrice', 'applied_unit_price', 'unitPrice', 'unit_price', 'price', 'priceSnapshot', 'price_snapshot']),
  lineSubtotalKnown: hasHistoricalValue(item, ['lineSubtotal', 'line_subtotal', 'exactTotal', 'exact_total']),
  lineTotalKnown: hasHistoricalValue(item, ['lineTotal', 'line_total', 'total', 'subtotal']),
  discountKnown: hasHistoricalValue(item, ['discountAmount', 'discount_amount', 'discount']),
  taxKnown: hasHistoricalValue(item, ['taxAmount', 'tax_amount', 'tax']),
  unitKnown: hasHistoricalValue(item, ['unitSnapshot', 'unit_snapshot', 'unitLabel', 'unit_label', 'unit', 'unitName', 'unit_name']),
  variantKnown: hasHistoricalValue(item, ['variantName', 'variant_name', 'selectedVariantName', 'selected_variant_name', 'variantSnapshot', 'variant_snapshot']),
  modifiersKnown: hasHistoricalValue(item, ['modifiers', 'modifierSnapshots', 'modifier_snapshots']),
  historicalReceiptRawValues: Object.fromEntries(Object.entries({
    nameKnown: ['name', 'product_name', 'productName', 'description'],
    quantityKnown: ['quantity', 'qty'],
    unitPriceKnown: ['appliedUnitPrice', 'applied_unit_price', 'unitPrice', 'unit_price', 'price', 'priceSnapshot', 'price_snapshot'],
    lineSubtotalKnown: ['lineSubtotal', 'line_subtotal', 'exactTotal', 'exact_total'],
    lineTotalKnown: ['lineTotal', 'line_total', 'total', 'subtotal'],
    discountKnown: ['discountAmount', 'discount_amount', 'discount'],
    taxKnown: ['taxAmount', 'tax_amount', 'tax'],
    unitKnown: ['unitSnapshot', 'unit_snapshot', 'unitLabel', 'unit_label', 'unit', 'unitName', 'unit_name'],
    variantKnown: ['variantName', 'variant_name', 'selectedVariantName', 'selected_variant_name', 'variantSnapshot', 'variant_snapshot'],
    modifiersKnown: ['modifiers', 'modifierSnapshots', 'modifier_snapshots']
  }).flatMap(([evidenceKey, keys]) => {
    const original = firstHistoricalValue(item, keys);
    return original ? [[evidenceKey, original]] : [];
  }))
});

const buildHistoricalReceiptEvidence = (row = {}, items = []) => ({
  sourceModeKnown: hasHistoricalValue(row, ['sourceMode', 'source_mode']),
  statusKnown: hasHistoricalValue(row, ['status', 'sale_status']),
  soldAtKnown: hasHistoricalValue(row, ['soldAt', 'sold_at', 'timestamp', 'createdAt', 'created_at']),
  totalKnown: hasHistoricalValue(row, ['total', 'net_total', 'net_sales_total']),
  currencyKnown: hasHistoricalValue(row, ['currency', 'currency_code']),
  businessNameSnapshotKnown: hasHistoricalValue(row, [
    'businessNameSnapshot', 'business_name_snapshot', 'companyNameSnapshot', 'company_name_snapshot'
  ]),
  financialFolioKnown: hasHistoricalValue(row, ['folio', 'cloud_folio', 'cloudFolio', 'local_folio', 'localFolio']),
  operationalFolioKnown: hasHistoricalValue(row, ['posFolio', 'pos_folio', 'operationalFolio', 'operational_folio']),
  ecommerceOrderCodeKnown: hasHistoricalValue(row, [
    'ecommerceOrderCode', 'ecommerce_order_code', 'ecommerceOrderId', 'ecommerce_order_id'
  ]),
  itemsKnown: Array.isArray(row.items) || Array.isArray(row.sale_items),
  itemCountKnown: hasHistoricalValue(row, ['itemsCount', 'items_count']),
  paymentsKnown: Array.isArray(row.payments) || Array.isArray(row.sale_payments)
    || Array.isArray(row.paymentBreakdown) || Array.isArray(row.payment_breakdown)
    || Array.isArray(row.paymentDetails?.payments) || Array.isArray(row.payment_details?.payments),
  paymentMethodKnown: hasHistoricalValue(row, ['paymentMethod', 'payment_method']),
  initialPaidKnown: hasHistoricalValue(row, [
    'initialAmountPaid', 'initial_amount_paid', 'amountPaid', 'amount_paid', 'abono', 'paid_total'
  ]),
  initialCreditKnown: hasHistoricalValue(row, [
    'initialCreditAmount', 'initial_credit_amount', 'originalBalanceDue', 'original_balance_due'
  ]),
  receivedAmountKnown: hasHistoricalValue(row, ['receivedAmount', 'received_amount']),
  changeAmountKnown: hasHistoricalValue(row, ['changeAmount', 'change_amount']),
  subtotalKnown: hasHistoricalValue(row, ['subtotal', 'grossSubtotal', 'gross_subtotal']),
  discountKnown: hasHistoricalValue(row, ['discount', 'discountTotal', 'discount_total']),
  taxKnown: hasHistoricalValue(row, ['taxTotal', 'tax_total']),
  loyaltyEarnedAmountKnown: hasHistoricalValue(row, ['loyaltyEarnedAmount', 'loyalty_earned_amount']),
  historicalReceiptRawValues: historicalReceiptRawValues(row, items),
  items: items.map((item) => item.historicalReceiptEvidence || buildHistoricalReceiptItemEvidence(item))
});

const normalizeSalesProfitRows = (rows = []) => normalizeArray(rows).map((row = {}) => {
  if (!Object.hasOwn(row, 'discount_allocation_status')) return row;
  const allocationUnknown = String(row.discount_allocation_status || '').toLowerCase() === 'unknown';
  if (!allocationUnknown) return row;

  // Keep the stored receipt amount unchanged. Only the derived amount and its
  // dependent profitability fields are unknown when the discount cannot be
  // assigned to this product line.
  return {
    ...row,
    attributed_line_total: null,
    gross_profit: null,
    gross_margin_percent: null,
    profit_status: 'incomplete'
  };
});

const normalizeSource = (payload = {}, modeOverride = null, { stale = false } = {}) => {
  const rawSource = payload.source || payload.data_sources || {};
  const mode = modeOverride || rawSource.mode || REPORT_SOURCE_MODES.LOCAL;
  const final = Boolean(
    rawSource.final === true ||
    payload.final === true ||
    mode === REPORT_SOURCE_MODES.CLOUD_FINAL ||
    (mode === REPORT_SOURCE_MODES.CACHE && rawSource.final === true)
  );

  const official = rawSource.official || (
    final
      ? CLOUD_FINAL_OFFICIAL_MODULES
      : (mode === REPORT_SOURCE_MODES.LOCAL ? [] : CLOUD_OFFICIAL_MODULES)
  );
  const local = rawSource.local || (
    mode === REPORT_SOURCE_MODES.LOCAL
      ? ['all']
      : LOCAL_ONLY_MODULES
  );
  const warnings = uniqueWarnings(
    final ? DEFAULT_CLOUD_FINAL_WARNINGS : [],
    normalizeWarnings(rawSource.warnings || payload.warnings || [])
  );

  return {
    ...buildReportSource({
      mode,
      official,
      local,
      warnings,
      stale,
      generatedAt: payload.generated_at || payload.generatedAt || null
    }),
    final
  };
};

const normalizeSalesFinalHistoryRow = (row = {}, mode = REPORT_SOURCE_MODES.CLOUD_FINAL) => {
  const cloudSaleId = pick(row, ['cloudSaleId', 'cloud_sale_id', 'sale_id', 'id']);
  const localSaleId = pick(row, ['localSaleId', 'local_sale_id', 'local_id']);
  const explicitSourceMode = pick(row, ['sourceMode', 'source_mode'], null);
  const sourceModeKnown = explicitSourceMode !== null && explicitSourceMode !== undefined && String(explicitSourceMode).trim() !== '';
  const sourceMode = sourceModeKnown
    ? explicitSourceMode
    : (row.status === 'shadow'
      ? 'shadow'
      : (mode === REPORT_SOURCE_MODES.LOCAL ? 'local' : 'cloud_committed'));
  const status = String(pick(row, ['status', 'sale_status'], 'closed') || 'closed').toLowerCase();
  const soldAt = pick(row, ['soldAt', 'sold_at', 'timestamp', 'created_at']);
  const cancelledAt = pick(row, ['cancelledAt', 'cancelled_at']);
  const rawItems = normalizeArray(row.items || row.sale_items);
  const items = rawItems.map((item = {}) => ({
    ...item,
    id: pick(item, ['id', 'sale_item_id', 'product_id', 'lineId'], undefined),
    name: pick(item, ['name', 'product_name', 'productName', 'description'], 'Producto'),
    quantity: toNumber(pick(item, ['quantity', 'qty'], 0), 0),
    cost: pick(item, ['cost', 'unit_cost', 'cost_snapshot'], null),
    total: toNumber(pick(item, ['total', 'line_total', 'subtotal'], null), null),
    historicalReceiptEvidence: item.historicalReceiptEvidence || buildHistoricalReceiptItemEvidence(item),
    ...(sourceMode === 'cloud_committed' ? projectCloudPharmacyCostAuthority(item) : {})
  }));

  const cashEffectStatus = pick(row, ['cashEffectStatus', 'cash_effect_status'], 'not_required');
  const inventoryEffectStatus = pick(row, ['inventoryEffectStatus', 'inventory_effect_status'], 'not_required');
  const creditEffectStatus = pick(row, ['creditEffectStatus', 'credit_effect_status'], 'not_required');
  const cashReversalStatus = pick(row, ['cashReversalStatus', 'cash_reversal_status'], null);
  const inventoryReversalStatus = pick(row, ['inventoryReversalStatus', 'inventory_reversal_status'], null);
  const creditReversalStatus = pick(row, ['creditReversalStatus', 'credit_reversal_status'], null);
  const traceability = normalizeSaleTraceability(row);

  return {
    ...row,
    id: localSaleId || cloudSaleId || pick(row, ['id'], undefined),
    cloudSaleId,
    cloud_sale_id: cloudSaleId,
    localSaleId,
    folio: pick(row, ['folio', 'cloud_folio', 'cloudFolio'], cloudSaleId),
    posFolio: pick(row, ['posFolio', 'pos_folio', 'operationalFolio', 'operational_folio'], null),
    cloudFolio: pick(row, ['cloudFolio', 'cloud_folio', 'folio'], null),
    salesChannel: traceability.salesChannel,
    ecommerceOrderId: traceability.ecommerceOrderId,
    ecommerceOrderCode: traceability.ecommerceOrderCode,
    timestamp: soldAt || cancelledAt || null,
    soldAt,
    sourceMode,
    source_mode: sourceMode,
    sourceModeKnown,
    source_mode_known: sourceModeKnown,
    status,
    customerName: pick(row, ['customerName', 'customer_name', 'customer_snapshot_name'], 'Publico general'),
    paymentMethod: pick(row, ['paymentMethod', 'payment_method'], ''),
    paymentStatus: pick(row, ['paymentStatus', 'payment_status'], ''),
    total: toNumber(pick(row, ['total', 'net_total', 'net_sales_total'], null), null),
    amountPaid: toNumber(pick(row, ['amountPaid', 'amount_paid'], null), null),
    balanceDue: toNumber(pick(row, ['balanceDue', 'balance_due'], null), null),
    actorName: pick(row, ['actorName', 'actor_name', 'staff_name', 'device_name'], ''),
    staffUserId: pick(row, ['staffUserId', 'staff_user_id'], null),
    deviceId: pick(row, ['deviceId', 'device_id'], null),
    cashSessionId: pick(row, ['cashSessionId', 'cash_session_id'], null),
    cashEffectStatus,
    inventoryEffectStatus,
    creditEffectStatus,
    cashReversalStatus,
    inventoryReversalStatus,
    creditReversalStatus,
    cancellationId: pick(row, ['cancellationId', 'cancellation_id'], null),
    cancelledAt,
    cancelReason: pick(row, ['cancelReason', 'cancel_reason'], ''),
    itemsCount: toNumber(pick(row, ['itemsCount', 'items_count'], items.length), items.length),
    itemsQuantity: toNumber(pick(row, ['itemsQuantity', 'items_quantity'], items.reduce((sum, item) => sum + toNumber(item.quantity, 0), 0)), 0),
    historicalReceiptEvidence: row.historicalReceiptEvidence || buildHistoricalReceiptEvidence(row, rawItems),
    payments: normalizeArray(row.payments || row.sale_payments),
    items,
    effects: {
      ...(row.effects || {}),
      cash: cashEffectStatus,
      inventory: inventoryEffectStatus,
      credit: creditEffectStatus,
      cashReversal: cashReversalStatus,
      inventoryReversal: inventoryReversalStatus,
      creditReversal: creditReversalStatus
    },
    badges: normalizeArray(row.badges)
  };
};

export const reportsMapper = {
  normalizeOverview(payload, { mode = null, stale = false } = {}) {
    const data = parsePayload(payload);
    const sourceMode = mode || data.source?.mode || REPORT_SOURCE_MODES.LOCAL;
    return {
      success: data.success !== false,
      generatedAt: data.generated_at || data.generatedAt || null,
      dateRange: data.date_range || data.dateRange || null,
      overview: data.overview || {},
      cash: data.cash || null,
      customerCredit: data.customer_credit || data.customerCredit || null,
      products: data.products || null,
      warnings: normalizeWarnings(data.warnings || data.source?.warnings || []),
      source: normalizeSource(data, sourceMode, { stale }),
      raw: data
    };
  },

  normalizeCloudOverviewAsMixed(payload, { stale = false } = {}) {
    const mapped = this.normalizeOverview(payload, { mode: stale ? REPORT_SOURCE_MODES.CACHE : REPORT_SOURCE_MODES.MIXED, stale });
    mapped.source.official = CLOUD_OFFICIAL_MODULES;
    mapped.source.local = LOCAL_ONLY_MODULES;
    mapped.source.warnings = Array.from(new Set([
      ...DEFAULT_MIXED_WARNINGS,
      ...mapped.source.warnings
    ]));
    return mapped;
  },

  normalizeReportPayload(payload, { mode = REPORT_SOURCE_MODES.CLOUD, stale = false } = {}) {
    const data = parsePayload(payload);
    return {
      ...data,
      ...(Array.isArray(data.rows) ? { rows: normalizeSalesProfitRows(data.rows) } : {}),
      success: data.success !== false,
      generatedAt: data.generated_at || data.generatedAt || null,
      source: normalizeSource(data, mode, { stale })
    };
  },

  normalizeSalesFinalHistoryPayload(payload, { mode = REPORT_SOURCE_MODES.CLOUD_FINAL, stale = false } = {}) {
    const data = parsePayload(payload);
    const rows = normalizeArray(data.rows || data.sales || data.history || data.data)
      .map((row) => normalizeSalesFinalHistoryRow(row, mode));
    const offset = Math.max(Number(data.offset || data.page_offset || 0) || 0, 0);
    const limit = Math.max(Number(data.limit || data.page_limit || rows.length || 50) || 50, 1);
    const rawTotalCount = data.total_count ?? data.totalCount;
    const parsedTotalCount = rawTotalCount === null || rawTotalCount === undefined || rawTotalCount === ''
      ? Number.NaN
      : Number(rawTotalCount);
    const totalCount = Number.isFinite(parsedTotalCount) && parsedTotalCount >= rows.length
      ? parsedTotalCount
      : null;
    const hasMore = data.has_more !== undefined
      ? Boolean(data.has_more)
      : (totalCount === null ? false : offset + rows.length < totalCount);

    return {
      ...data,
      success: data.success !== false,
      generatedAt: data.generated_at || data.generatedAt || new Date().toISOString(),
      dateRange: data.date_range || data.dateRange || null,
      rows,
      sales: rows,
      totalCount,
      total_count: totalCount,
      limit,
      offset,
      hasMore,
      has_more: hasMore,
      warnings: normalizeWarnings(data.warnings || data.source?.warnings || []),
      source: normalizeSource({
        ...data,
        source: {
          ...(data.source || {}),
          final: mode === REPORT_SOURCE_MODES.CLOUD_FINAL || data.source?.final === true
        }
      }, mode, { stale }),
      raw: data
    };
  },

  normalizeLocalOverview(payload = {}) {
    return {
      success: true,
      generatedAt: new Date().toISOString(),
      overview: payload.overview || {},
      sales: payload.sales || [],
      wasteLogs: payload.wasteLogs || [],
      menu: payload.menu || [],
      customers: payload.customers || [],
      layawayFinancial: payload.layawayFinancial || {},
      warnings: [],
      source: buildReportSource({
        mode: REPORT_SOURCE_MODES.LOCAL,
        official: [],
        local: ['all'],
        warnings: ['Reporte local de este dispositivo.'],
        generatedAt: new Date().toISOString()
      }),
      raw: payload
    };
  }
};

export default reportsMapper;
