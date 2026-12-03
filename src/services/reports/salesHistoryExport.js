import { formatCurrencyMXN } from '../../utils/formatCurrencyMXN';
import { normalizeFinancialNumber } from '../sales/financialPolicy';
import {
  getExplicitSalePaymentRows,
  getExplicitSalePaymentSource,
  normalizeRestaurantSplitPaymentMethod
} from '../sales/paymentMethodContract';
import { formatBusinessDateKey, formatBusinessInstant } from '../../utils/businessTime';
import {
  getSaleEcommerceOrderCode,
  getSaleFinancialFolio,
  getSaleOperationalFolio,
  getSaleOriginLabel
} from '../sales/saleReference';

const PAYMENT_STATUS_LABELS = Object.freeze({
  paid: 'Pagada',
  credit: 'Fiada',
  mixed_credit: 'Pago mixto con crédito',
  partial: 'Parcialmente pagada',
  cancelled: 'Cancelada',
  unknown: 'Estado desconocido'
});

const PAID_PAYMENT_STATUSES = new Set(['paid', 'complete', 'completed', 'settled', 'fully_paid', 'fully-paid']);
const CREDIT_PAYMENT_STATUSES = new Set(['credit_pending', 'unpaid_credit', 'fiado', 'credit_due', 'credit']);
const PARTIAL_PAYMENT_STATUSES = new Set(['partial', 'partially_paid', 'partially-paid']);
const MIXED_CREDIT_METHODS = new Set(['mixed_credit', 'mixed-credit', 'partial_credit', 'partial-credit', 'credito_parcial', 'crédito_parcial']);

const firstValue = (record, keys) => {
  for (const key of keys) {
    const value = record?.[key];
    if (value !== null && value !== undefined && String(value).trim() !== '') return value;
  }
  return null;
};

const normalized = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, '_');

const isCancelledSale = (sale = {}) => (
  ['cancelled', 'canceled'].includes(normalized(sale.status || sale.sale_status))
  || ['cancelled', 'canceled'].includes(normalized(sale.fulfillmentStatus || sale.fulfillment_status))
);

const isClosedSale = (sale = {}) => ['closed', 'completed'].includes(normalized(sale.status || sale.sale_status));
const saleTotal = (sale = {}) => normalizeFinancialNumber(
  firstValue(sale, ['total', 'net_total', 'net_sales_total']), Number.NaN
);
const initialPaidAmount = (sale = {}) => normalizeFinancialNumber(firstValue(sale, [
  'initialAmountPaid', 'initial_amount_paid', 'amountPaid', 'amount_paid', 'abono', 'paid_total'
]), Number.NaN);

const getPaymentBreakdownEvidence = (sale = {}) => {
  const source = getExplicitSalePaymentSource(sale);
  if (!source) return null;
  const rows = getExplicitSalePaymentRows(sale) || [];
  if (!rows.length || rows.length !== source.length) return { valid: false };

  let paid = 0;
  let credit = 0;
  for (const row of rows) {
    const status = normalized(row.status || row.paymentStatus || row.payment_status);
    if (['pending', 'failed', 'rejected', 'cancelled'].includes(status)) return { valid: false };
    const amount = normalizeFinancialNumber(row.amount ?? row.total, Number.NaN);
    const method = normalizeRestaurantSplitPaymentMethod(row.method || row.paymentMethod || row.payment_method);
    if (!Number.isFinite(amount) || amount <= 0 || !method) return { valid: false };
    if (method === 'credit') credit += amount;
    else if (['cash', 'card', 'transfer'].includes(method)) paid += amount;
    else return { valid: false };
  }
  return { valid: true, paid, credit, total: paid + credit };
};

const hasExplicitCreditBalance = (sale = {}) => {
  const amount = normalizeFinancialNumber(firstValue(sale, [
    'initialCreditAmount', 'initial_credit_amount', 'originalBalanceDue', 'original_balance_due'
  ]), Number.NaN);
  return Number.isFinite(amount) && amount > 0;
};

export const getSalePaymentStatusCategory = (sale = {}) => {
  if (isCancelledSale(sale)) return 'cancelled';

  const status = normalized(sale.paymentStatus || sale.payment_status);
  const method = normalized(sale.paymentMethod || sale.payment_method);

  if (PAID_PAYMENT_STATUSES.has(status)) return 'paid';
  if (CREDIT_PAYMENT_STATUSES.has(status)) return 'credit';
  if (PARTIAL_PAYMENT_STATUSES.has(status)) {
    const paidInitially = initialPaidAmount(sale);
    if (Number.isFinite(paidInitially) && paidInitially <= 0.01 && hasExplicitCreditBalance(sale)) return 'credit';
    if ((Number.isFinite(paidInitially) && paidInitially > 0
      && (normalizeRestaurantSplitPaymentMethod(method) === 'credit' || hasExplicitCreditBalance(sale)))
      || MIXED_CREDIT_METHODS.has(method)) return 'mixed_credit';
    return 'partial';
  }
  if (status === 'unpaid' && ['credit', 'fiado'].includes(method)) return 'credit';

  if (!isClosedSale(sale)) return 'unknown';

  const total = saleTotal(sale);
  const breakdown = getPaymentBreakdownEvidence(sale);
  if (breakdown?.valid && Number.isFinite(total) && Math.abs(breakdown.total - total) <= 0.01) {
    if (breakdown.credit <= 0.01 && Math.abs(breakdown.paid - total) <= 0.01) return 'paid';
    if (breakdown.credit > 0.01 && breakdown.paid > 0.01) return 'mixed_credit';
    if (breakdown.credit > 0.01 && breakdown.paid <= 0.01) return 'credit';
  }

  const paidInitially = initialPaidAmount(sale);
  const canonicalMethod = normalizeRestaurantSplitPaymentMethod(method);
  const explicitCreditStatus = normalized(sale.creditStatus || sale.credit_status);
  const explicitCredit = hasExplicitCreditBalance(sale)
    || ['vigente', 'pending', 'credit_pending', 'unpaid'].includes(explicitCreditStatus);
  if (Number.isFinite(total) && Number.isFinite(paidInitially) && paidInitially >= 0
    && paidInitially <= total + 0.01 && canonicalMethod) {
    if (Math.abs(paidInitially - total) <= 0.01 && !explicitCredit) return 'paid';
    if (paidInitially <= 0.01 && canonicalMethod === 'credit' && explicitCredit) return 'credit';
    if (paidInitially > 0.01 && paidInitially < total - 0.01
      && canonicalMethod === 'credit' && explicitCredit) return 'mixed_credit';
  }

  return 'unknown';
};

export const getSalePaymentStatusLabel = (sale = {}) => (
  PAYMENT_STATUS_LABELS[getSalePaymentStatusCategory(sale)]
);

export const getSaleInitialFinancialAmounts = (sale = {}) => {
  const explicitSource = getExplicitSalePaymentSource(sale);
  const breakdown = getPaymentBreakdownEvidence(sale);
  const paidInitially = initialPaidAmount(sale);
  const explicitPaid = Number.isFinite(paidInitially) && paidInitially >= 0
    ? paidInitially
    : explicitSource && breakdown?.valid ? breakdown.paid : Number.NaN;
  const normalizedPaidInitially = Number.isFinite(explicitPaid) && explicitPaid >= 0
    ? explicitPaid
    : null;

  const explicitInitialCredit = normalizeFinancialNumber(firstValue(sale, [
    'initialCreditAmount', 'initial_credit_amount', 'originalBalanceDue', 'original_balance_due'
  ]), Number.NaN);
  const method = normalizeRestaurantSplitPaymentMethod(sale.paymentMethod || sale.payment_method);
  const total = saleTotal(sale);
  const derivedCredit = isClosedSale(sale) && method === 'credit' && Number.isFinite(total)
    && normalizedPaidInitially !== null
      ? Math.max(total - normalizedPaidInitially, 0)
      : isClosedSale(sale) && breakdown?.valid && breakdown.credit > 0 ? breakdown.credit : Number.NaN;
  const initialCredit = Number.isFinite(explicitInitialCredit)
    ? explicitInitialCredit
    : derivedCredit;

  return {
    paidInitially: normalizedPaidInitially,
    initialCredit: Number.isFinite(initialCredit) && initialCredit >= 0 ? initialCredit : null
  };
};

export const dedupeSalesByStableId = (sales = []) => {
  const seen = new Set();
  return (Array.isArray(sales) ? sales : []).filter((sale) => {
    const id = firstValue(sale, ['cloudSaleId', 'cloud_sale_id', 'id']);
    if (!id) return true;
    const key = String(id);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const formatSaleDate = (value, timeZone = null) => {
  if (!value) return '';
  const formatted = formatBusinessInstant(value, timeZone, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
  return formatted || String(value);
};

export const formatSalesHistoryDateRange = (range = {}, timeZone = null) => {
  const normalizedRange = range && typeof range === 'object' ? range : {};
  const from = normalizedRange.date_from || normalizedRange.start || normalizedRange.from || normalizedRange.dateFrom || null;
  const to = normalizedRange.date_to || normalizedRange.end || normalizedRange.to || normalizedRange.dateTo || null;
  if (!from && !to) return `Rango de consulta no informado${timeZone ? ` · ${timeZone}` : ''}`;
  const options = { year: 'numeric', month: '2-digit', day: '2-digit' };
  const toIsDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(String(to || ''));
  const toInclusive = to && !toIsDateOnly && Number.isFinite(Date.parse(to))
    ? new Date(Date.parse(to) - 1)
    : to;
  const formatEndpoint = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))
    ? formatBusinessDateKey(value, timeZone, options)
    : formatBusinessInstant(value, timeZone, options);
  const fromLabel = from ? formatEndpoint(from) : 'sin inicio';
  const toLabel = toInclusive ? formatEndpoint(toInclusive) : 'sin fin';
  const zoneLabel = timeZone ? ` · ${timeZone}` : '';
  return `Desde ${fromLabel || 'sin inicio'} hasta ${toLabel || 'sin fin'}${zoneLabel}`;
};

const escapeCsvCell = (value) => {
  let text = String(value ?? '');
  if (/^[\s\uFEFF]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
};

const getSaleValue = (sale = {}, keys = []) => firstValue(sale, keys);

const getSaleTotal = (sale = {}) => {
  const total = normalizeFinancialNumber(getSaleValue(sale, ['total', 'net_total', 'net_sales_total']), Number.NaN);
  return Number.isFinite(total) ? formatCurrencyMXN(total) : '';
};

const getProductSummary = (sale = {}, isPharmacyBusiness = false) => {
  const items = Array.isArray(sale.items) ? sale.items : (Array.isArray(sale.sale_items) ? sale.sale_items : []);
  return items.map((item = {}) => {
    const name = firstValue(item, ['name', 'productName', 'product_name', 'description']);
    if (!name) return null;
    const quantity = firstValue(item, ['quantity', 'qty']);
    const productLabel = quantity === null ? String(name) : `${quantity} × ${name}`;
    if (!isPharmacyBusiness) return productLabel;
    const labId = firstValue(item, ['laboratoryIdSnapshot', 'laboratory_id_snapshot', 'laboratoryId', 'laboratory_id']);
    const labName = firstValue(item, ['laboratoryNameSnapshot', 'laboratory_name_snapshot', 'laboratoryName', 'laboratory_name']);
    const labLabel = labId ? (labName || 'Laboratorio con identidad histórica')
      : (labName ? `Sin identidad verificada · ${labName}` : 'Laboratorio no verificable');
    return `${labLabel}: ${productLabel}`;
  }).filter(Boolean).join('; ');
};

const getLaboratorySummary = (sale = {}) => {
  const items = Array.isArray(sale.items) ? sale.items : (Array.isArray(sale.sale_items) ? sale.sale_items : []);
  const labels = new Set(items.map((item = {}) => {
    const id = firstValue(item, ['laboratoryIdSnapshot', 'laboratory_id_snapshot', 'laboratoryId', 'laboratory_id']);
    const name = firstValue(item, ['laboratoryNameSnapshot', 'laboratory_name_snapshot', 'laboratoryName', 'laboratory_name']);
    return id ? (name || 'Laboratorio con identidad histórica')
      : (name ? `Sin identidad verificada · ${name}` : 'Laboratorio no verificable');
  }));
  return Array.from(labels).join('; ');
};

const getInitialAmountLabel = (value) => (
  value === null ? '' : formatCurrencyMXN(value)
);

const formatFilters = (filters = []) => (
  filters.length ? filters.join('; ') : 'Sin filtros locales'
);

const CSV_COLUMNS = Object.freeze([
  'venta_id',
  'venta_cloud_id',
  'folio_operativo',
  'folio_financiero',
  'pedido_ecommerce',
  'canal',
  'fecha',
  'cliente',
  'laboratorios_históricos',
  'productos',
  'total_comercial_mxn',
  'metodo_pago',
  'estado_pago',
  'estado_venta',
  'origen_venta',
  'pagado_inicialmente_mxn',
  'credito_inicial_historico_mxn',
  'periodo_consulta',
  'filtros_aplicados',
  'alcance',
  'origen_datos',
  'cobertura',
  'pagina',
  'registros_cargados_en_pagina',
  'registros_exportados',
  'total_disponible_en_consulta'
]);

const saleRowValues = (sale = {}, metadata = {}) => {
  const initialAmounts = getSaleInitialFinancialAmounts(sale);
  const totalCount = Number.isFinite(Number(metadata.totalCount)) && metadata.totalCount !== null
    ? String(metadata.totalCount)
    : 'No informado';

  return [
    getSaleValue(sale, ['id', 'localSaleId', 'local_sale_id']) || '',
    getSaleValue(sale, ['cloudSaleId', 'cloud_sale_id']) || '',
    getSaleOperationalFolio(sale) || '',
    getSaleFinancialFolio(sale) || '',
    getSaleEcommerceOrderCode(sale) || '',
    getSaleOriginLabel(sale) || '',
    formatSaleDate(getSaleValue(sale, ['timestamp', 'soldAt', 'sold_at', 'createdAt', 'created_at']), metadata.businessTimezone),
    getSaleValue(sale, ['customerName', 'customer_name']) || sale.customer?.name || sale.customerSnapshot?.name || '',
    ...(metadata.isPharmacyBusiness === true ? [getLaboratorySummary(sale)] : []),
    getProductSummary(sale, metadata.isPharmacyBusiness === true),
    getSaleTotal(sale),
    getSaleValue(sale, ['paymentMethod', 'payment_method']) || '',
    getSalePaymentStatusLabel(sale),
    isCancelledSale(sale) ? 'Cancelada' : (getSaleValue(sale, ['status', 'sale_status']) || 'Desconocida'),
    getSaleValue(sale, ['sourceMode', 'source_mode']) || 'Desconocido',
    getInitialAmountLabel(initialAmounts.paidInitially),
    getInitialAmountLabel(initialAmounts.initialCredit),
    metadata.period || formatSalesHistoryDateRange(metadata.dateRange, metadata.businessTimezone),
    formatFilters(metadata.activeFilters),
    metadata.scopeLabel || 'Alcance no informado',
    metadata.sourceLabel || 'Origen no informado',
    metadata.coverageLabel || 'Página visible',
    String((Number(metadata.pageIndex) || 0) + 1),
    String(Number(metadata.pageLoadedCount) || 0),
    String(Number(metadata.exportedCount) || 0),
    totalCount
  ];
};

export const buildSalesHistoryCsv = (sales = [], metadata = {}) => {
  const uniqueSales = dedupeSalesByStableId(sales);
  const rows = uniqueSales.map((sale) => saleRowValues(sale, {
    ...metadata,
    exportedCount: uniqueSales.length
  }));
  const columns = metadata.isPharmacyBusiness === true
    ? CSV_COLUMNS
    : CSV_COLUMNS.filter((column) => column !== 'laboratorios_históricos');
  return [columns, ...rows]
    .map((row) => row.map(escapeCsvCell).join(','))
    .join('\r\n');
};

export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
})[character]);

const printRow = (sale = {}, metadata = {}) => {
  const initialAmounts = getSaleInitialFinancialAmounts(sale);
  const fields = [
    getSaleFinancialFolio(sale) || getSaleOperationalFolio(sale) || getSaleValue(sale, ['id']) || '',
    formatSaleDate(getSaleValue(sale, ['timestamp', 'soldAt', 'sold_at', 'createdAt', 'created_at']), metadata.businessTimezone),
    getSaleValue(sale, ['customerName', 'customer_name']) || sale.customer?.name || sale.customerSnapshot?.name || '',
    ...(metadata.isPharmacyBusiness === true ? [getLaboratorySummary(sale)] : []),
    getProductSummary(sale, metadata.isPharmacyBusiness === true),
    getSaleTotal(sale),
    getSaleValue(sale, ['paymentMethod', 'payment_method']) || '',
    getSalePaymentStatusLabel(sale),
    isCancelledSale(sale) ? 'Cancelada' : (getSaleValue(sale, ['status', 'sale_status']) || 'Desconocida'),
    initialAmounts.paidInitially === null ? '' : `Pagado inicialmente: ${formatCurrencyMXN(initialAmounts.paidInitially)}`,
    initialAmounts.initialCredit === null ? '' : `Crédito inicial (histórico): ${formatCurrencyMXN(initialAmounts.initialCredit)}`
  ];
  return `<tr>${fields.map((field) => `<td>${escapeHtml(field)}</td>`).join('')}</tr>`;
};

export const buildSalesHistoryPrintHtml = (sales = [], metadata = {}) => {
  const uniqueSales = dedupeSalesByStableId(sales);
  const pageNumber = (Number(metadata.pageIndex) || 0) + 1;
  const coverage = metadata.coverageLabel || `Solo página ${pageNumber}: ${uniqueSales.length} registro(s) filtrado(s)`;
  const range = metadata.period || formatSalesHistoryDateRange(metadata.dateRange, metadata.businessTimezone);
  const filters = formatFilters(metadata.activeFilters);
  const rows = uniqueSales.map((sale) => printRow(sale, metadata)).join('');

  return `<!doctype html>
<html lang="es-MX">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Historial de ventas · Página ${pageNumber}</title>
    <style>
      @page { size: landscape; margin: 9mm; }
      * { box-sizing: border-box; }
      body { color: #171717; font: 10px Arial, sans-serif; margin: 0; }
      h1 { font-size: 18px; margin: 0 0 6px; }
      .meta { margin: 2px 0; overflow-wrap: anywhere; }
      .notice { background: #fff4d6; border: 1px solid #d8a500; font-weight: 700; margin: 8px 0 12px; padding: 6px; }
      table { border-collapse: collapse; table-layout: fixed; width: 100%; }
      th, td { border: 1px solid #aeb4bd; overflow-wrap: anywhere; padding: 4px; text-align: left; vertical-align: top; }
      th { background: #edf0f4; }
      ${metadata.isPharmacyBusiness === true ? `th:nth-child(1) { width: 8%; }
      th:nth-child(2) { width: 11%; }
      th:nth-child(3) { width: 11%; }
      th:nth-child(4) { width: 14%; }
      th:nth-child(5) { width: 14%; }
      th:nth-child(6) { width: 8%; }
      th:nth-child(7) { width: 7%; }
      th:nth-child(8) { width: 8%; }
      th:nth-child(9), th:nth-child(10), th:nth-child(11) { width: 7%; }` : `th:nth-child(1) { width: 8%; }
      th:nth-child(2) { width: 11%; }
      th:nth-child(3) { width: 12%; }
      th:nth-child(4) { width: 19%; }
      th:nth-child(5) { width: 9%; }
      th:nth-child(6) { width: 8%; }
      th:nth-child(7) { width: 9%; }
      th:nth-child(8), th:nth-child(9), th:nth-child(10) { width: 8%; }`}
      .money { text-align: right; white-space: normal; }
      tr { break-inside: avoid; }
      thead { display: table-header-group; }
    </style>
  </head>
  <body>
    <h1>${escapeHtml(metadata.businessName || 'LANZO POS')} · Historial de ventas</h1>
    <p class="meta"><strong>Período:</strong> ${escapeHtml(range)}</p>
    <p class="meta"><strong>Filtros locales:</strong> ${escapeHtml(filters)}</p>
    <p class="meta"><strong>Alcance:</strong> ${escapeHtml(metadata.scopeLabel || 'Alcance no informado')}</p>
    <p class="meta"><strong>Origen de datos:</strong> ${escapeHtml(metadata.sourceLabel || 'Origen no informado')}</p>
    <p class="notice">${escapeHtml(coverage)}. Este documento contiene únicamente la página visible; no representa todo el historial.</p>
    <table>
      <thead><tr><th>Folio</th><th>Fecha</th><th>Cliente</th>${metadata.isPharmacyBusiness === true ? '<th>Laboratorios históricos</th><th>Productos por laboratorio</th>' : '<th>Productos (si están disponibles)</th>'}<th>Total comercial</th><th>Método</th><th>Estado de pago</th><th>Estado de venta</th><th>Pagado inicialmente</th><th>Crédito inicial (histórico)</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </body>
</html>`;
};
