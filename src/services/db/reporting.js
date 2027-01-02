import { db, STORES } from './dexie';
import { handleDexieError } from './utils';
import { buildLayawayFinancialProjection } from '../layawayFinancialProjection';
import { resolveInitialPaidAmount } from '../sales/dashboardFinancialSummary';
import { reconcileCancellationCreditLedgerEvidence } from '../sales/cancellationEvidence';

const toIsoOrNull = (value) => {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
};

const normalizeDateRange = (rangoFechas = null) => {
  if (!rangoFechas) return { startIso: null, endIso: null };

  return {
    startIso: toIsoOrNull(rangoFechas.start || rangoFechas.from || rangoFechas.inicio),
    endIso: toIsoOrNull(rangoFechas.end || rangoFechas.to || rangoFechas.fin)
  };
};

const normalizeRubros = (rubros = []) => {
  const list = Array.isArray(rubros) ? rubros : [rubros];
  const normalized = [];

  for (const rubro of list) {
    const value = String(rubro || '').trim().toLowerCase();
    if (value) normalized.push(value);
  }

  return normalized;
};

const collectComparableRubros = (record = {}) => {
  const values = [
    record.rubro,
    record.rubros,
    record.businessType,
    record.businessTypes,
    record.business_type,
    record.activeRubro
  ];

  if (Array.isArray(record.items)) {
    record.items.forEach((item) => {
      values.push(item.rubro, item.rubros, item.businessType, item.business_type);
    });
  }

  const comparable = [];

  for (const value of values.flat()) {
    const normalized = String(value || '').trim().toLowerCase();
    if (normalized) comparable.push(normalized);
  }

  return comparable;
};

const matchesRubros = (record, rubros) => {
  if (!rubros.length) return true;

  const comparable = collectComparableRubros(record);
  if (!comparable.length) return true;

  return comparable.some((value) => rubros.includes(value));
};

const isOpenSale = (sale = {}) => {
  const status = String(sale.status || '').toLowerCase();
  const fulfillmentStatus = String(sale.fulfillmentStatus || '').toLowerCase();
  return status === 'open' || fulfillmentStatus === 'open';
};

const isFinanciallyClosedSale = (sale = {}) => (
  ['closed', 'completed'].includes(String(sale.status || '').toLowerCase())
);

const isCancelledSale = (sale = {}) => {
  const status = String(sale.status || '').toLowerCase();
  const fulfillmentStatus = String(sale.fulfillmentStatus || '').toLowerCase();
  return status === 'cancelled' || fulfillmentStatus === 'cancelled';
};

const ledgerType = (row = {}) => String(row.type || row.tipo || '').trim().toUpperCase();
const ledgerReferenceType = (row = {}) => String(row.referenceType || row.reference_type || '').trim().toLowerCase();
const ledgerReference = (row = {}) => row.reference || row.referenceId || row.reference_id || null;
const ledgerRelatedToSale = (row = {}, saleId) => {
  if ([row.saleId, row.sale_id, row.metadata?.original_sale_id, row.metadata?.originalSaleId]
    .some(value => value !== null && value !== undefined && String(value) === String(saleId))) return true;
  const referenceType = ledgerReferenceType(row);
  const type = ledgerType(row);
  if ((referenceType === 'sale' || (!referenceType && ['CHARGE', 'CANCEL_CHARGE'].includes(type)))
      && String(ledgerReference(row) || '') === String(saleId)) return true;
  const allocations = row.allocationPayload || row.allocation_payload || row.allocations;
  return Array.isArray(allocations) && allocations.some(entry => (
    String(entry?.saleId || entry?.sale_id || '') === String(saleId)
  ));
};

const ledgerSaleIds = (row = {}) => {
  const values = new Set();
  [row.saleId, row.sale_id, row.metadata?.original_sale_id, row.metadata?.originalSaleId].forEach(value => {
    if (value !== null && value !== undefined && String(value).trim()) values.add(String(value).trim());
  });
  const referenceType = ledgerReferenceType(row);
  const type = ledgerType(row);
  if (referenceType === 'sale' || (!referenceType && ['CHARGE', 'CANCEL_CHARGE'].includes(type))) {
    const reference = ledgerReference(row);
    if (reference) values.add(String(reference).trim());
  }
  const allocations = row.allocationPayload || row.allocation_payload || row.allocations;
  if (Array.isArray(allocations)) allocations.forEach(entry => {
    const id = entry?.saleId || entry?.sale_id;
    if (id) values.add(String(id).trim());
  });
  return values;
};

const isDashboardPaymentEvent = (row = {}) => (
  ['CHARGE', 'PAYMENT', 'CANCEL_PAYMENT', 'PAYMENT_REVERSAL', 'REFUND', 'CANCEL_CHARGE'].includes(
    String(row.type || '').trim().toUpperCase()
  )
);

const getEventTimestamp = (row = {}) => (
  row.timestamp || row.createdAt || row.created_at || row.fecha || null
);

const isTimestampInRange = (value, range = {}) => {
  if (!range.startIso && !range.endIso) return true;
  const timestamp = Date.parse(value || '');
  if (!Number.isFinite(timestamp)) return false;
  return (!range.startIso || timestamp >= Date.parse(range.startIso))
    && (!range.endIso || timestamp <= Date.parse(range.endIso));
};

const isCashReversalMovement = (movement = {}) => [
  'cancelacion', 'cancelacion_venta', 'cancelacion_abono_inicial',
  'sale_refund', 'cash_refund', 'refund'
].includes(String(movement.type || movement.tipo || '').trim().toLowerCase())
  || ['sale_cancellation_refund', 'sale_refund'].includes(
    String(movement.source || movement.origen || movement.metadata?.source || '').trim().toLowerCase()
  )
  || String(movement.source || movement.origen || movement.metadata?.source || '').trim().toLowerCase()
    === 'credit_allocation_refund';

const hasUnresolvedCreditCancellation = (cancelledSales = [], customerLedger = [], cashMovements = []) => {
  const ledgerRows = Array.isArray(customerLedger) ? customerLedger : [];

  return (cancelledSales || []).some((sale) => {
    const payment = resolveInitialPaidAmount(sale);
    if (!payment.paymentComplete || !payment.creditComplete) return true;
    if (!(payment.creditAmount > 0)) return false;
    return !reconcileCancellationCreditLedgerEvidence(sale, ledgerRows, {
      creditAmount: payment.creditAmount, cashReversalMovements: cashMovements
    }).complete;
  });
};

const queryByTimestampRange = async (storeName, { startIso, endIso }, timestampIndex = 'timestamp') => {
  const table = db.table(storeName);

  if (startIso && endIso) {
    return table.where(timestampIndex).between(startIso, endIso, true, true).toArray();
  }

  if (startIso) {
    return table.where(timestampIndex).aboveOrEqual(startIso).toArray();
  }

  if (endIso) {
    return table.where(timestampIndex).belowOrEqual(endIso).toArray();
  }

  return table.toArray();
};

const cloudIdentity = sale => {
  const id = sale.cloudSaleId || sale.cloud_sale_id;
  const authority = sale.sourceMode || sale.source_mode;
  return id && authority ? JSON.stringify([authority, id]) : null;
};

const readReportSales = range => db.transaction('r', [STORES.SALES, STORES.DELETED_SALES], async () => {
  const live = db.table(STORES.SALES);
  const [dated, cancelled, archived] = await Promise.all([
    queryByTimestampRange(STORES.SALES, range),
    live.filter(isCancelledSale).toArray(),
    db.table(STORES.DELETED_SALES).filter(isCancelledSale).toArray()
  ]);
  const byId = new Map([...dated, ...cancelled].map(sale => [sale.id, sale]));
  const byCloud = new Map([...byId.values()]
    .filter(sale => cloudIdentity(sale))
    .map(sale => [cloudIdentity(sale), sale]));
  for (const sale of archived) {
    const identity = cloudIdentity(sale);
    const existing = byId.get(sale.id) || byCloud.get(identity);
    if (existing) {
      const sameAuthority = (existing.sourceMode || existing.source_mode)
        === (sale.sourceMode || sale.source_mode);
      if (!sameAuthority || (identity && cloudIdentity(existing) !== identity)
        || Number(existing.cloudServerVersion || 0) > Number(sale.cloudServerVersion || 0)
        || (isCancelledSale(existing)
          && Number(existing.cloudServerVersion || 0) === Number(sale.cloudServerVersion || 0))) continue;
      byId.delete(existing.id);
    }
    byId.set(sale.id, sale);
    if (identity) byCloud.set(identity, sale);
  }
  const rows = [...byId.values()];
  return [rows.filter(sale => isTimestampInRange(sale.timestamp, range)), rows.filter(isCancelledSale)];
});

const sortNewestFirst = (rows = [], field = 'timestamp') => (
  [...rows].sort((a, b) => Date.parse(b?.[field] || 0) - Date.parse(a?.[field] || 0))
);

export const reportingService = {
  async getDashboardReport({
    rangoFechas = null,
    rubros = [],
    incluirCanceladas = false,
    incluirMermas = true,
    incluirProductos = true,
    incluirClientes = false
  } = {}) {
    try {
      if (!db.isOpen()) await db.open();

      const range = normalizeDateRange(rangoFechas);
      const normalizedRubros = normalizeRubros(rubros);

      const [[rawSales, allCancelledSales], rawWasteLogs, menu, customers, layaways, rawCashMovements, rawCustomerLedger] = await Promise.all([
        readReportSales(range),
        incluirMermas ? queryByTimestampRange(STORES.WASTE, range) : Promise.resolve([]),
        incluirProductos ? db.table(STORES.MENU).toArray() : Promise.resolve([]),
        incluirClientes ? db.table(STORES.CUSTOMERS).toArray() : Promise.resolve([]),
        db.table(STORES.LAYAWAYS).filter((layaway) => !layaway.cloudDeleted).toArray().catch(() => []),
        db.table(STORES.MOVIMIENTOS_CAJA).toArray(),
        db.table(STORES.CUSTOMER_LEDGER).toArray()
      ]);

      const sales = rawSales.filter((sale) => (
        !isOpenSale(sale)
        && (isFinanciallyClosedSale(sale) || (incluirCanceladas && isCancelledSale(sale)))
        && (incluirCanceladas || !isCancelledSale(sale))
        && matchesRubros(sale, normalizedRubros)
      ));

      const wasteLogs = rawWasteLogs
        .filter((log) => matchesRubros(log, normalizedRubros));
      const cashMovements = rawCashMovements.filter((movement) => {
        const timestamp = movement.fecha || movement.createdAt;
        if (range.startIso && (!timestamp || Date.parse(timestamp) < Date.parse(range.startIso))) return false;
        if (range.endIso && (!timestamp || Date.parse(timestamp) > Date.parse(range.endIso))) return false;
        return true;
      });
      const inPeriodCustomerLedger = rawCustomerLedger.filter((row) => (
        isDashboardPaymentEvent(row) && isTimestampInRange(getEventTimestamp(row), range)
      ));
      const ledgerLinkedSaleIds = new Set(inPeriodCustomerLedger.flatMap(row => [...ledgerSaleIds(row)]));
      const cancelledSales = allCancelledSales.filter((sale) => (
        !sale.cancelledAt && !sale.cancelled_at
        || isTimestampInRange(sale.timestamp, range)
        || isTimestampInRange(sale.cancelledAt || sale.cancelled_at, range)
        || ledgerLinkedSaleIds.has(String(sale?.id || ''))
      ));
      const relevantCancelledSaleIds = new Set(cancelledSales.map(sale => String(sale?.id || '')).filter(Boolean));
      const customerLedger = rawCustomerLedger.filter((row) => {
        if (!isDashboardPaymentEvent(row)) return false;
        if (isTimestampInRange(getEventTimestamp(row), range)) return true;
        return [...relevantCancelledSaleIds].some(saleId => ledgerRelatedToSale(row, saleId));
      });
      const relatedCreditRefundIds = new Set(customerLedger.filter(row => (
        ledgerType(row) === 'CANCEL_PAYMENT' && ledgerReferenceType(row) === 'credit_allocation_refund_v1'
      )).map(row => String(row?.id || '')).filter(Boolean));
      const cashReversalMovements = rawCashMovements.filter((movement) => {
        if (!isCashReversalMovement(movement)) return false;
        if (isTimestampInRange(getEventTimestamp(movement), range)) return true;
        const linkedSale = movement.saleId || movement.sale_id || movement.metadata?.original_sale_id
          || movement.metadata?.originalSaleId;
        if (linkedSale && relevantCancelledSaleIds.has(String(linkedSale))) return true;
        const linkedLedgerId = movement.customerLedgerId || movement.customer_ledger_id
          || (ledgerReferenceType(movement) === 'customer_ledger' ? ledgerReference(movement) : null);
        return linkedLedgerId && relatedCreditRefundIds.has(String(linkedLedgerId));
      });
      const layawayFinancial = buildLayawayFinancialProjection({
        layaways,
        sales,
        cashMovements,
        range: { start: range.startIso, end: range.endIso }
      });

      return {
        sales: sortNewestFirst(sales),
        wasteLogs: sortNewestFirst(wasteLogs),
        menu,
        customers,
        customerLedger,
        cancelledSales,
        cashReversalMovements,
        hasUnresolvedCreditCancellation: hasUnresolvedCreditCancellation(
          allCancelledSales, rawCustomerLedger, rawCashMovements
        ),
        layawayFinancial,
        meta: {
          rangoFechas: {
            start: range.startIso,
            end: range.endIso
          },
          incluirCanceladas,
          incluirMermas,
          rubros: normalizedRubros,
          counts: {
            sales: sales.length,
            wasteLogs: wasteLogs.length,
            menu: menu.length,
            customers: customers.length
          }
        }
      };
    } catch (error) {
      throw handleDexieError(error, 'Get Dashboard Report');
    }
  }
};

export default reportingService;
