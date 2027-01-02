import { Money } from '../../utils/moneyMath';
import { normalizeRestaurantSplitPaymentMethod } from './paymentMethodContract';
import { getSalePaymentCollections, getSalePaymentSources } from './saleRefunds';

const incomplete = (reason) => ({ complete: false, reason });
const executionWithoutEvidence = (state = 'unknown', lineQuantities = []) => ({
  state, evidence: false, lineQuantities
});

const ACTION_ALIASES = Object.freeze({
  restock: 'RESTOCK', restore: 'RESTOCK', returned_to_stock: 'RESTOCK',
  no_return: 'NO_RETURN', noreturn: 'NO_RETURN', disposed: 'NO_RETURN',
  waste: 'WASTE', merma: 'WASTE'
});

const cleanAction = (value) => String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
export const normalizeCancellationAction = (value) => ACTION_ALIASES[cleanAction(value)] || null;
const present = (value) => value !== null && value !== undefined && String(value).trim() !== '';
const aliasValues = (record, keys) => keys.filter((key) => present(record?.[key])).map((key) => ({ key, value: record[key] }));
const sameIdentity = (left, right) => String(left ?? '').trim() === String(right ?? '').trim();
const parseInstant = (value) => {
  if (!present(value)) return null;
  try {
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : null;
  } catch {
    return null;
  }
};
const sameInstant = (left, right) => {
  const a = parseInstant(left);
  const b = parseInstant(right);
  return a !== null && b !== null && a === b;
};
const getConsistentIdentity = (record, keys, { required = false } = {}) => {
  const values = aliasValues(record, keys);
  if (!values.length) return required ? { ok: false, value: null } : { ok: true, value: null };
  if (values.some(({ value }) => !sameIdentity(value, values[0].value))) return { ok: false, value: null };
  return { ok: true, value: String(values[0].value).trim() };
};
const getConsistentInstant = (record, keys, { required = false } = {}) => {
  const values = aliasValues(record, keys);
  if (!values.length) return required ? { ok: false, value: null } : { ok: true, value: null };
  const instant = parseInstant(values[0].value);
  if (instant === null || values.some(({ value }) => parseInstant(value) !== instant)) return { ok: false, value: null };
  return { ok: true, value: values[0].value };
};
const getConsistentMoney = (record, keys, { required = false } = {}) => {
  const values = aliasValues(record, keys);
  if (!values.length) return required ? { ok: false, value: null } : { ok: true, value: null };
  try {
    const parsed = values.map(({ value }) => Money.init(value));
    if (parsed.some((value) => !value.eq(parsed[0]))) return { ok: false, value: null };
    return { ok: true, value: parsed[0] };
  } catch {
    return { ok: false, value: null };
  }
};

const readRefundSourceId = (source) => getConsistentIdentity(source, ['paymentId', 'payment_id'], { required: true });
const readRefundSourceAmount = (source) => getConsistentMoney(source, ['amount', 'monto'], { required: true });
const stableValue = (value) => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, stableValue(value[key])])
  );
  return value;
};
const structurallyEqual = (left, right) => {
  try { return JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right)); } catch { return false; }
};

const FINANCIAL_LEDGER_TYPES = new Set([
  'CHARGE', 'PAYMENT', 'CANCEL_PAYMENT', 'PAYMENT_REVERSAL', 'REFUND', 'CANCEL_CHARGE'
]);

/** Canonical ledger event readers shared by reporting and dashboard consumers. */
export const readCancellationLedgerType = (row = {}) => {
  const values = aliasValues(row, ['type', 'tipo']).map(({ value }) => String(value).trim().toUpperCase());
  if (!values.length || values.some((value) => value !== values[0])) return null;
  return values[0];
};

export const readCancellationLedgerTimestamp = (row = {}) => {
  const result = getConsistentInstant(row, ['timestamp', 'createdAt', 'created_at', 'fecha'], { required: true });
  return result.ok && parseInstant(result.value) !== null
    ? { ok: true, value: result.value, reason: null }
    : { ok: false, value: null, reason: result.ok ? 'ledger_timestamp_invalid' : 'ledger_timestamp_missing_or_conflicting' };
};

export const isCancellationLedgerEvent = (row = {}) => aliasValues(row, ['type', 'tipo'])
  .some(({ value }) => FINANCIAL_LEDGER_TYPES.has(String(value).trim().toUpperCase()));

export const isCancellationCollectionLedgerEvent = (row = {}) => aliasValues(row, ['type', 'tipo'])
  .some(({ value }) => ['PAYMENT', 'CANCEL_CHARGE', 'CANCEL_PAYMENT', 'PAYMENT_REVERSAL', 'REFUND']
    .includes(String(value).trim().toUpperCase()));

export const isInitialSaleLedgerPayment = (row = {}) => {
  if (readCancellationLedgerType(row) !== 'PAYMENT') return false;
  const metadata = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata) ? row.metadata : {};
  const referenceType = String(row.referenceType || row.reference_type || '').trim().toLowerCase();
  const source = String(metadata.source || '').trim().toLowerCase();
  return Boolean(row.saleId || row.sale_id || referenceType === 'sale'
    || metadata.initial_payment_amount !== undefined || source === 'pos_create_cloud_sale_credit');
};

export const readCancellationLedgerSaleIds = (row = {}) => {
  const values = new Set();
  [row.saleId, row.sale_id, row.metadata?.original_sale_id, row.metadata?.originalSaleId].forEach((value) => {
    if (present(value)) values.add(String(value).trim());
  });
  const type = readCancellationLedgerType(row);
  const referenceTypes = aliasValues(row, ['referenceType', 'reference_type'])
    .map(({ value }) => String(value).trim().toLowerCase());
  const reference = aliasValues(row, ['reference', 'referenceId', 'reference_id']);
  if (referenceTypes.length && referenceTypes.every((value) => value === 'sale')
      && reference.length && reference.every(({ value }) => sameIdentity(value, reference[0].value))) {
    values.add(String(reference[0].value).trim());
  } else if (!referenceTypes.length && ['CHARGE', 'CANCEL_CHARGE'].includes(type)
      && reference.length && reference.every(({ value }) => sameIdentity(value, reference[0].value))) {
    values.add(String(reference[0].value).trim());
  }
  const allocations = row.allocationPayload || row.allocation_payload || row.allocations;
  if (Array.isArray(allocations)) allocations.forEach((entry) => {
    if (present(entry?.saleId || entry?.sale_id)) values.add(String(entry.saleId || entry.sale_id).trim());
  });
  return values;
};

/**
 * Reads the durable local/Cloud cancellation snapshot without deriving missing
 * identities, dates, amounts, tender sources, or reversals from current state.
 */
const readCancellationFinancialEvidenceUnsafe = (sale = {}) => {
  const camelRecord = sale.cancellationFinancials;
  const snakeRecord = sale.cancellation_financials;
  if (camelRecord && snakeRecord && camelRecord !== snakeRecord
      && !structurallyEqual(camelRecord, snakeRecord)) {
    return incomplete('cancellation_snapshot_alias_conflict');
  }
  const record = camelRecord || snakeRecord;
  if (!record || Number(record.version) !== 1) return incomplete('snapshot_missing');

  const localSaleId = getConsistentIdentity(sale, ['id', 'localSaleId', 'local_sale_id']);
  const cloudSaleId = getConsistentIdentity(sale, ['cloudSaleId', 'cloud_sale_id']);
  const localSaleIdentityPresent = aliasValues(sale, ['id', 'localSaleId', 'local_sale_id']).length > 0;
  if (localSaleIdentityPresent && !localSaleId.ok) {
    return incomplete('sale_identity_missing_or_ambiguous');
  }
  const saleId = localSaleId.value ? localSaleId : cloudSaleId;
  const cancellationId = getConsistentIdentity(record, ['cancellationId', 'cancellation_id'], { required: true });
  const saleCancellationId = getConsistentIdentity(sale, ['cancellationId', 'cancellation_id'], { required: true });
  if (!saleId.ok || !saleId.value) return incomplete('sale_identity_missing_or_ambiguous');
  if (!cancellationId.ok) return incomplete(aliasValues(record, ['cancellationId', 'cancellation_id']).length
    ? 'cancellation_identity_conflict' : 'cancellation_identity_missing');
  if (!saleCancellationId.ok) return incomplete(aliasValues(sale, ['cancellationId', 'cancellation_id']).length
    ? 'cancellation_identity_conflict' : 'cancellation_identity_missing');
  if (!sameIdentity(cancellationId.value, saleCancellationId.value)) {
    return incomplete('cancellation_identity_conflict');
  }

  const recordDate = getConsistentInstant(record, ['cancelledAt', 'cancelled_at'], { required: true });
  const saleDate = getConsistentInstant(sale, ['cancelledAt', 'cancelled_at'], { required: true });
  if (!recordDate.ok || !saleDate.ok || parseInstant(recordDate.value) === null || parseInstant(saleDate.value) === null) {
    return incomplete('cancellation_date_missing_or_invalid');
  }
  if (!sameInstant(recordDate.value, saleDate.value)) return incomplete('cancellation_date_conflict');

  const totalField = getConsistentMoney(record, ['refundTotal', 'refund_total'], { required: true });
  const cashField = getConsistentMoney(record, ['cashRefundTotal', 'cash_refund_total'], { required: true });
  if (!totalField.ok || !cashField.ok) return incomplete('refund_total_invalid_or_ambiguous');
  if (totalField.value.lt(0) || cashField.value.lt(0) || cashField.value.gt(totalField.value)) {
    return incomplete('refund_total_invalid');
  }
  const refunds = record.refunds;
  if (!Array.isArray(refunds)) return incomplete('refund_rows_missing');

  const sourceRows = [...getSalePaymentSources(sale), ...getSalePaymentCollections(sale)];
  const sourcesById = new Map();
  for (const source of sourceRows) {
    if (!present(source?.id)) return incomplete('payment_source_identity_missing');
    const key = String(source.id).trim();
    if (sourcesById.has(key)) return incomplete('payment_source_identity_ambiguous');
    let amount;
    try { amount = Money.init(source.amount); } catch { return incomplete('payment_source_invalid'); }
    if (amount.lte(0)) return incomplete('payment_source_invalid');
    sourcesById.set(key, { ...source, amount });
  }

  const sourceTotals = new Map();
  const usedSources = new Set();
  const refundIds = new Set();
  const legacyRefundSignatures = new Set();
  const rows = [];
  for (const refund of refunds) {
    if (!refund || typeof refund !== 'object' || Array.isArray(refund)) return incomplete('refund_row_invalid');
    const refundId = getConsistentIdentity(refund, ['refundId', 'refund_id']);
    if (!refundId.ok) return incomplete('refund_identity_missing_or_ambiguous');
    const methodFields = aliasValues(refund, ['method', 'paymentMethod', 'payment_method']);
    const method = normalizeRestaurantSplitPaymentMethod(methodFields[0]?.value);
    if (!method || !['cash', 'card', 'transfer'].includes(method)
        || methodFields.some(({ value }) => normalizeRestaurantSplitPaymentMethod(value) !== method)) {
      return incomplete('refund_method_invalid_or_ambiguous');
    }
    const amountField = getConsistentMoney(refund, ['amount', 'monto'], { required: true });
    if (!amountField.ok || amountField.value.lte(0)) return incomplete('refund_amount_invalid');
    const returnedAt = getConsistentInstant(refund, ['returnedAt', 'returned_at'], { required: true });
    if (!returnedAt.ok || parseInstant(returnedAt.value) === null || !sameInstant(returnedAt.value, recordDate.value)) {
      return incomplete('refund_date_missing_or_conflicting');
    }

    const sourcePaymentAliases = aliasValues(refund, ['sourcePayments', 'source_payments']);
    if (!sourcePaymentAliases.length || sourcePaymentAliases.some(({ value }) => !Array.isArray(value))
        || sourcePaymentAliases.some(({ value }) => !structurallyEqual(value, sourcePaymentAliases[0].value))) {
      return incomplete('refund_sources_missing_or_ambiguous');
    }
    const sourcePayments = sourcePaymentAliases[0].value;
    if (!Array.isArray(sourcePayments) || sourcePayments.length === 0) return incomplete('refund_sources_missing');
    const allocations = [];
    for (const allocation of sourcePayments) {
      const sourceId = readRefundSourceId(allocation);
      const sourceAmount = readRefundSourceAmount(allocation);
      if (!sourceId.ok || !sourceAmount.ok || sourceAmount.value.lte(0)) {
        return incomplete('refund_source_invalid');
      }
      const key = sourceId.value;
      if (usedSources.has(key)) return incomplete('refund_source_reused');
      const known = sourcesById.get(key);
      if (!known || known.method !== method) return incomplete('refund_source_unmatched');
      usedSources.add(key);
      sourceTotals.set(key, Money.add(sourceTotals.get(key) || 0, sourceAmount.value));
      allocations.push({ paymentId: key, amount: sourceAmount.value, source: known });
    }
    const allocated = allocations.reduce((sum, entry) => Money.add(sum, entry.amount), Money.init(0));
    if (!allocated.eq(amountField.value)) return incomplete('refund_source_total_conflict');

    let identitySource = 'persisted';
    let stableRefundId = refundId.value;
    if (!stableRefundId) {
      const signature = JSON.stringify({
        method,
        amount: amountField.value.toString(),
        returnedAt: new Date(parseInstant(returnedAt.value)).toISOString(),
        sources: allocations.map(({ paymentId, amount }) => ({ paymentId, amount: amount.toString() }))
          .sort((left, right) => left.paymentId.localeCompare(right.paymentId))
      });
      stableRefundId = `legacy:${cancellationId.value}:${signature}`;
      identitySource = 'legacy_source_signature';
      if (legacyRefundSignatures.has(stableRefundId)) return incomplete('refund_identity_duplicate');
      legacyRefundSignatures.add(stableRefundId);
    }
    if (refundIds.has(stableRefundId)) return incomplete('refund_identity_duplicate');
    refundIds.add(stableRefundId);

    const movementId = getConsistentIdentity(refund, ['cashMovementId', 'cash_movement_id'], { required: method === 'cash' });
    const sessionId = getConsistentIdentity(refund, ['cashSessionId', 'cash_session_id'], { required: method === 'cash' });
    if (!movementId.ok || !sessionId.ok) return incomplete('cash_refund_identity_missing_or_ambiguous');
    if (method !== 'cash' && (movementId.value || sessionId.value)) {
      return incomplete('non_cash_refund_has_cash_identity');
    }
    rows.push({
      id: stableRefundId,
      identitySource,
      method,
      amount: amountField.value,
      returnedAt: returnedAt.value,
      cashMovementId: movementId.value,
      cashSessionId: sessionId.value,
      sourcePayments: allocations,
      refund
    });
  }

  for (const [id, refunded] of sourceTotals) {
    const source = sourcesById.get(id);
    if (!source || refunded.gt(source.amount)) return incomplete('refund_exceeds_payment_source');
  }
  const sum = rows.reduce((value, row) => Money.add(value, row.amount), Money.init(0));
  const cash = rows.filter((row) => row.method === 'cash')
    .reduce((value, row) => Money.add(value, row.amount), Money.init(0));
  if (!sum.eq(totalField.value) || !cash.eq(cashField.value)) return incomplete('refund_total_conflict');

  const cashRows = rows.filter((row) => row.method === 'cash');
  const movementId = getConsistentIdentity(record, ['cashRefundMovementId', 'cash_refund_movement_id'], { required: cash.gt(0) });
  const sessionId = getConsistentIdentity(record, ['cashRefundSessionId', 'cash_refund_session_id'], { required: cash.gt(0) });
  if (!movementId.ok || !sessionId.ok) return incomplete('cash_refund_identity_missing_or_ambiguous');
  if (cashRows.length > 1) return incomplete('cash_refund_rows_ambiguous');
  if (cashRows.length === 1 && (cashRows[0].cashMovementId !== movementId.value || cashRows[0].cashSessionId !== sessionId.value)) {
    return incomplete('cash_refund_identity_conflict');
  }
  if (cashRows.length === 0 && (movementId.value || sessionId.value)) return incomplete('unexpected_cash_refund_identity');

  return {
    complete: true,
    record,
    saleId: saleId.value,
    cancellationId: cancellationId.value,
    cancelledAt: recordDate.value,
    refunds: rows,
    refundTotal: sum,
    cashRefundTotal: cash,
    cashRefundMovementId: movementId.value,
    cashRefundSessionId: sessionId.value
  };
};

export const readCancellationFinancialEvidence = (sale = {}) => {
  try {
    return readCancellationFinancialEvidenceUnsafe(sale);
  } catch {
    return incomplete('cancellation_snapshot_invalid');
  }
};

const movementInstant = (row = {}) => {
  const values = ['fecha', 'timestamp', 'createdAt', 'created_at']
    .flatMap((key) => [row?.[key], row?.metadata?.[key]])
    .filter(present).map((value, index) => ({ key: `date-${index}`, value }));
  if (!values.length || values.some(({ value }) => !sameInstant(value, values[0].value))) return null;
  return values[0].value;
};
const movementAliasValues = (row = {}, keys = []) => keys.flatMap((key) => [row?.[key], row?.metadata?.[key]])
  .filter(present).map((value, index) => ({ key: `alias-${index}`, value }));
const movementIdentity = (row = {}, keys = []) => {
  const values = movementAliasValues(row, keys);
  if (!values.length || values.some(({ value }) => !sameIdentity(value, values[0].value))) return { ok: false, value: null };
  return { ok: true, value: String(values[0].value).trim() };
};
const movementHasIdentity = (row = {}, keys = [], expected) => present(expected)
  && movementAliasValues(row, keys).some(({ value }) => sameIdentity(value, expected));
const movementSource = (row = {}) => {
  const values = movementAliasValues(row, ['source', 'origen']);
  if (!values.length) return '';
  const normalized = values.map(({ value }) => String(value).trim().toLowerCase());
  return normalized.every((value) => value === normalized[0]) ? normalized[0] : null;
};
const movementType = (row = {}) => {
  const values = movementAliasValues(row, ['tipo', 'type']);
  if (!values.length) return '';
  const normalized = values.map(({ value }) => String(value).trim().toLowerCase());
  return normalized.every((value) => value === normalized[0]) ? normalized[0] : null;
};
const movementAmount = (row = {}) => getConsistentMoney(row, ['monto', 'amount'], { required: true });

/** Broad event admission is centralized; detailed identity/amount checks stay in the reconciler. */
export const isCancellationCashMovement = (movement = {}) => {
  const sources = movementAliasValues(movement, ['source', 'origen'])
    .map(({ value }) => String(value).trim().toLowerCase());
  const types = movementAliasValues(movement, ['tipo', 'type'])
    .map(({ value }) => String(value).trim().toLowerCase());
  return sources.some((source) => ['sale_cancellation', 'sale_cancellation_refund', 'sale_refund', 'credit_allocation_refund'].includes(source))
    || types.some((type) => ['cancelacion', 'cancelacion_venta', 'cancelacion_abono_inicial', 'sale_refund', 'cash_refund', 'refund'].includes(type));
};

/** Verifies the actual cash writer row against each recorded cash refund effect. */
const reconcileCancellationCashRefundEvidenceUnsafe = (sale = {}, movements = []) => {
  const financial = readCancellationFinancialEvidence(sale);
  if (!financial.complete) return incomplete(financial.reason);
  const cashRefunds = financial.refunds.filter((refund) => refund.method === 'cash');
  const rows = Array.isArray(movements) ? movements : [];
  const relatedRows = rows.filter((row) => (
    movementHasIdentity(row, ['cancellationId', 'cancellation_id'], financial.cancellationId)
    || movementHasIdentity(row, ['id', 'movementId', 'movement_id'], financial.cashRefundMovementId)
    || (movementSource(row) === 'sale_cancellation'
      && movementHasIdentity(row, ['saleId', 'sale_id', 'referenceId', 'reference_id'], financial.saleId))
  ));
  if (cashRefunds.length === 0) return relatedRows.length === 0
    ? { complete: true, reason: null, movementIds: [] }
    : incomplete('unexpected_cash_refund_movement');

  if (cashRefunds.length !== 1) return incomplete('cash_refund_rows_ambiguous');
  const refund = cashRefunds[0];
  const movementMatches = rows.filter((row) => {
    const id = movementIdentity(row, ['id', 'movementId', 'movement_id']);
    return id.ok && sameIdentity(id.value, refund.cashMovementId);
  });
  if (relatedRows.length !== 1 || movementMatches.length !== 1) {
    return incomplete(relatedRows.length > 1 || movementMatches.length > 1
      ? 'cash_refund_movement_duplicate' : 'cash_refund_movement_missing');
  }
  const [movement] = movementMatches;
  const directSaleReference = movementIdentity(movement, ['saleId', 'sale_id']);
  const typedSaleReference = movementIdentity(movement, ['referenceId', 'reference_id']);
  const cancellationReference = movementIdentity(movement, ['cancellationId', 'cancellation_id']);
  const session = movementIdentity(movement, ['cash_session_id', 'cashSessionId', 'caja_id', 'cajaId']);
  const amount = movementAmount(movement);
  const date = movementInstant(movement);
  const referenceTypes = movementAliasValues(movement, ['referenceType', 'reference_type'])
    .map(({ value }) => String(value).toLowerCase());
  const referenceTypeValid = referenceTypes.length > 0
    && referenceTypes.every((value) => value === 'sale');
  const saleReferenceValid = directSaleReference.ok && typedSaleReference.ok
    && sameIdentity(directSaleReference.value, financial.saleId)
    && sameIdentity(typedSaleReference.value, financial.saleId);
  if (!saleReferenceValid
      || !cancellationReference.ok || !sameIdentity(cancellationReference.value, financial.cancellationId)
      || !session.ok || !sameIdentity(session.value, refund.cashSessionId)
      || !amount.ok || amount.value.lte(0) || !amount.value.eq(refund.amount)
      || movementType(movement) !== 'salida' || movementSource(movement) !== 'sale_cancellation'
      || !referenceTypeValid || !date || !sameInstant(date, refund.returnedAt)) {
    return incomplete('cash_refund_movement_conflict');
  }
  if (!sameIdentity(financial.cashRefundMovementId, movementIdentity(movement, ['id', 'movementId', 'movement_id']).value)) {
    return incomplete('cash_refund_movement_identity_conflict');
  }
  return { complete: true, reason: null, movementIds: [String(movement.id || movement.movementId || movement.movement_id)] };
};

export const reconcileCancellationCashRefundEvidence = (sale = {}, movements = []) => {
  try { return reconcileCancellationCashRefundEvidenceUnsafe(sale, movements); }
  catch { return incomplete('cash_refund_evidence_invalid'); }
};

const ledgerType = readCancellationLedgerType;
const ledgerAmount = (row = {}) => getConsistentMoney(row, ['amount', 'monto'], { required: true });
const ledgerInstant = (row = {}) => {
  const values = aliasValues(row, ['timestamp', 'createdAt', 'created_at', 'fecha']);
  if (!values.length || values.some(({ value }) => !sameInstant(value, values[0].value))) return null;
  return values[0].value;
};
const ledgerReferenceType = (row = {}) => {
  const values = aliasValues(row, ['referenceType', 'reference_type'])
    .map(({ value }) => String(value).trim().toLowerCase());
  if (values.some((value) => value !== values[0])) return { ok: false, value: null };
  return { ok: true, value: values[0] || '' };
};
const ledgerReferenceIdentity = (row = {}) => getConsistentIdentity(row, ['reference', 'referenceId', 'reference_id']);
const ledgerMetadata = (row = {}) => row?.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
  ? row.metadata : {};
const ledgerSaleReference = (row = {}) => {
  const direct = getConsistentIdentity(row, ['saleId', 'sale_id']);
  const typeResult = ledgerReferenceType(row);
  const referenceType = typeResult.value;
  const reference = ledgerReferenceIdentity(row);
  if (!direct.ok || !reference.ok) return { ok: false, value: null };
  if (!typeResult.ok) return { ok: false, value: null };
  const referenceIdentifiesSale = referenceType === 'sale'
    || (!referenceType && ['CHARGE', 'CANCEL_CHARGE'].includes(ledgerType(row)));
  if (direct.value && reference.value && referenceIdentifiesSale
      && !sameIdentity(direct.value, reference.value)) return { ok: false, value: null };
  if (direct.value) return { ok: true, value: direct.value };
  if (referenceIdentifiesSale) {
    return { ok: true, value: reference.value };
  }
  return { ok: true, value: null };
};
const ledgerAllocations = (row = {}) => {
  const aliases = ['allocations', 'allocationPayload', 'allocation_payload']
    .filter((key) => Object.hasOwn(row || {}, key) && row[key] !== null && row[key] !== undefined)
    .map((key) => row[key]);
  if (!aliases.length) return { ok: true, value: null };
  if (aliases.some((value) => !Array.isArray(value))
      || aliases.some((value) => !structurallyEqual(value, aliases[0]))) return { ok: false, value: null };
  return { ok: true, value: aliases[0] };
};
const ledgerAllocationIdentity = (allocation = {}) => getConsistentIdentity(allocation, ['saleId', 'sale_id'], { required: true });
const ledgerAllocationAmount = (allocation = {}) => getConsistentMoney(allocation,
  ['amountApplied', 'amount_applied', 'amount'], { required: true });

const ledgerRowsForSale = (rows, type, saleId, cancellationId) => rows.filter((row) => {
  if (ledgerType(row) !== type) return false;
  const directAliases = aliasValues(row, ['saleId', 'sale_id']);
  if (directAliases.some(({ value }) => sameIdentity(value, saleId))) return true;
  const saleReference = ledgerSaleReference(row);
  if (saleReference.ok && sameIdentity(saleReference.value, saleId)) return true;
  const referenceType = ledgerReferenceType(row);
  const reference = ledgerReferenceIdentity(row);
  return referenceType.ok && reference.ok && referenceType.value === 'sale_cancellation'
    && sameIdentity(reference.value, cancellationId);
});

const validateCloudCancellationReversal = (row, {
  saleId, cancellationId, cancelledAt, originalId, amount
} = {}) => {
  const id = getConsistentIdentity(row, ['id'], { required: true });
  const sale = getConsistentIdentity(row, ['saleId', 'sale_id'], { required: true });
  const referenceType = ledgerReferenceType(row);
  const reference = ledgerReferenceIdentity(row);
  const at = ledgerInstant(row);
  const rowAmount = ledgerAmount(row);
  const metadata = ledgerMetadata(row);
  const reversalOf = getConsistentIdentity(metadata, ['reversalOf', 'reversal_of'], { required: true });
  const metadataSale = getConsistentIdentity(metadata, ['originalSaleId', 'original_sale_id'], { required: true });
  const metadataCancellation = getConsistentIdentity(metadata, ['saleCancellationId', 'sale_cancellation_id'], { required: true });
  const allocations = ledgerAllocations(row);
  if (!id.ok || !sale.ok || !sameIdentity(sale.value, saleId)
      || !referenceType.ok || referenceType.value !== 'sale_cancellation'
      || !reference.ok || !sameIdentity(reference.value, cancellationId)
      || !at || !sameInstant(at, cancelledAt) || !rowAmount.ok || !rowAmount.value.eq(amount)
      || metadata.reversal !== true || !reversalOf.ok || !sameIdentity(reversalOf.value, originalId)
      || !metadataSale.ok || !sameIdentity(metadataSale.value, saleId)
      || !metadataCancellation.ok || !sameIdentity(metadataCancellation.value, cancellationId)
      || !allocations.ok || !Array.isArray(allocations.value) || allocations.value.length !== 1) return false;
  const allocation = allocations.value[0];
  const allocationReversal = getConsistentIdentity(allocation, ['reversalOf', 'reversal_of'], { required: true });
  const allocationAmount = getConsistentMoney(allocation, ['amount', 'monto'], { required: true });
  return allocationReversal.ok && sameIdentity(allocationReversal.value, originalId)
    && allocationAmount.ok && allocationAmount.value.eq(amount);
};

/** Reconciles the Free net-charge writer and the Cloud gross-charge/reversal writer. */
const reconcileCancellationCreditLedgerEvidenceUnsafe = (sale = {}, ledgerRows = [], {
  creditAmount, cashReversalMovements = []
} = {}) => {
  const financial = readCancellationFinancialEvidence(sale);
  if (!financial.complete) return incomplete(financial.reason);
  let expectedCredit;
  try { expectedCredit = Money.init(creditAmount); } catch { return incomplete('credit_origin_missing'); }
  if (expectedCredit.lt(0)) return incomplete('credit_origin_invalid');
  const saleTotalField = getConsistentMoney(sale, ['total', 'totalAmount', 'total_amount'], { required: true });
  if (!saleTotalField.ok || saleTotalField.value.lt(expectedCredit)) return incomplete('credit_origin_invalid');
  const initialPaid = Money.subtract(saleTotalField.value, expectedCredit);

  const rows = Array.isArray(ledgerRows) ? ledgerRows : [];
  const charges = rows.filter((row) => ledgerType(row) === 'CHARGE'
    && ledgerSaleReference(row).ok && sameIdentity(ledgerSaleReference(row).value, financial.saleId));
  if (charges.length !== 1) return incomplete('credit_charge_missing_or_duplicate');
  const charge = ledgerAmount(charges[0]);
  const chargeAt = ledgerInstant(charges[0]);
  const chargeIsNet = charge.ok && charge.value.eq(expectedCredit);
  const chargeIsGross = charge.ok && charge.value.eq(saleTotalField.value);
  const chargeId = getConsistentIdentity(charges[0], ['id'], { required: true });
  const chargeReferenceType = ledgerReferenceType(charges[0]);
  const chargeMetadata = ledgerMetadata(charges[0]);
  const cloudGrossWriter = chargeReferenceType.ok && chargeReferenceType.value === 'sale'
    || chargeMetadata.source === 'pos_create_cloud_sale_credit';
  if (!charge.ok || !chargeId.ok || !chargeReferenceType.ok
      || (cloudGrossWriter ? !chargeIsGross : !chargeIsNet) || !chargeAt
      || Date.parse(chargeAt) > Date.parse(financial.cancelledAt)) {
    return incomplete('credit_charge_conflict');
  }

  const cloudMode = Boolean(cloudGrossWriter);
  let paidBeforeCancellation = Money.init(0);
  let initialPaymentTotal = Money.init(0);
  let initialPaymentCount = 0;
  let initialPaymentId = null;
  const laterPayments = new Map();
  const usedLedgerIds = new Set([chargeId.value]);
  const paymentRows = rows.filter((row) => ledgerType(row) === 'PAYMENT');
  for (const row of paymentRows) {
    const metadata = ledgerMetadata(row);
    const typeResult = ledgerReferenceType(row);
    if (!typeResult.ok) return incomplete('credit_payment_reference_ambiguous');
    const referenceType = typeResult.value;
    const initialPayment = metadata.source === 'pos_create_cloud_sale_credit'
      || metadata.initial_payment_amount !== undefined || referenceType === 'sale';
    const allocationResult = ledgerAllocations(row);
    if (!allocationResult.ok) return incomplete('credit_payment_allocations_ambiguous');
    const allocations = allocationResult.value;
    if (!allocations) {
      const direct = ledgerSaleReference(row);
      if (!direct.ok || sameIdentity(direct.value, financial.saleId)) return incomplete('credit_payment_allocations_missing');
      continue;
    }
    const saleAllocations = [];
    for (const allocation of allocations) {
      const id = ledgerAllocationIdentity(allocation);
      const amount = ledgerAllocationAmount(allocation);
      if (!id.ok || !amount.ok || amount.value.lte(0)) return incomplete('credit_payment_allocation_invalid');
      if (sameIdentity(id.value, financial.saleId)) saleAllocations.push(amount.value);
    }
    if (!saleAllocations.length) continue;
    if (saleAllocations.length !== 1) return incomplete('credit_payment_allocation_duplicate');
    const paymentAmount = ledgerAmount(row);
    const paymentAt = ledgerInstant(row);
    if (!paymentAmount.ok || paymentAmount.value.gte(0) || !paymentAt
        || Date.parse(paymentAt) > Date.parse(financial.cancelledAt)) {
      return incomplete('credit_payment_conflict');
    }
    const allocated = saleAllocations[0];
    const paymentId = getConsistentIdentity(row, ['id'], { required: true });
    if (!paymentId.ok || usedLedgerIds.has(paymentId.value)) return incomplete('credit_payment_identity_missing_or_duplicate');
    usedLedgerIds.add(paymentId.value);
    if (allocated.gt(Money.multiply(paymentAmount.value, -1))) return incomplete('credit_payment_overallocated');
    if (initialPayment) {
      const direct = ledgerSaleReference(row);
      if (!cloudMode || !direct.ok || !sameIdentity(direct.value, financial.saleId)
          || !Money.multiply(paymentAmount.value, -1).eq(allocated)) {
        return incomplete('credit_initial_payment_missing_or_conflicting');
      }
      initialPaymentCount += 1;
      initialPaymentId = paymentId.value;
      initialPaymentTotal = Money.add(initialPaymentTotal, allocated);
    } else {
      paidBeforeCancellation = Money.add(paidBeforeCancellation, allocated);
      laterPayments.set(paymentId.value, {
        id: paymentId.value,
        amount: allocated,
        timestamp: paymentAt,
        method: normalizeRestaurantSplitPaymentMethod(row.paymentMethod || row.payment_method)
      });
    }
  }
  if ((cloudMode && (!initialPaymentTotal.eq(initialPaid) || initialPaymentCount !== (initialPaid.gt(0) ? 1 : 0)))
      || (!cloudMode && initialPaymentCount !== 0)) {
    return incomplete('credit_initial_payment_missing_or_conflicting');
  }

  const saleCancelCharges = ledgerRowsForSale(rows, 'CANCEL_CHARGE', financial.saleId, financial.cancellationId);
  if (saleCancelCharges.some((row) => !ledgerSaleReference(row).ok
      || !sameIdentity(ledgerSaleReference(row).value, financial.saleId))) {
    return incomplete('credit_cancellation_charge_conflict');
  }
  const saleCancelPayments = ledgerRowsForSale(rows, 'CANCEL_PAYMENT', financial.saleId, financial.cancellationId);
  if (saleCancelPayments.some((row) => !ledgerSaleReference(row).ok
      || !sameIdentity(ledgerSaleReference(row).value, financial.saleId))) {
    return incomplete('credit_payment_reversal_conflict');
  }

  const initialPaymentReversals = saleCancelPayments.filter((row) => ledgerReferenceType(row).value === 'sale_cancellation');
  const customerPaymentReversals = saleCancelPayments.filter((row) => ledgerReferenceType(row).value === 'credit_allocation_refund_v1');
  if (saleCancelPayments.length !== initialPaymentReversals.length + customerPaymentReversals.length) {
    return incomplete('credit_payment_reversal_unrecognized');
  }
  if (cloudMode) {
    const expectedInitialReversals = initialPaid.gt(0) ? 1 : 0;
    if (initialPaymentReversals.length !== expectedInitialReversals || saleCancelCharges.length !== 1) {
      return incomplete('credit_cloud_reversal_missing_or_duplicate');
    }
    if (!validateCloudCancellationReversal(saleCancelCharges[0], {
      saleId: financial.saleId, cancellationId: financial.cancellationId, cancelledAt: financial.cancelledAt,
      originalId: chargeId.value, amount: Money.multiply(saleTotalField.value, -1)
    })) return incomplete('credit_cancellation_charge_conflict');
    const chargeReversalId = getConsistentIdentity(saleCancelCharges[0], ['id'], { required: true });
    if (!chargeReversalId.ok || usedLedgerIds.has(chargeReversalId.value)) {
      return incomplete('credit_cancellation_charge_identity_conflict');
    }
    usedLedgerIds.add(chargeReversalId.value);
    if (initialPaid.gt(0) && !validateCloudCancellationReversal(initialPaymentReversals[0], {
      saleId: financial.saleId, cancellationId: financial.cancellationId, cancelledAt: financial.cancelledAt,
      originalId: initialPaymentId, amount: initialPaid
    })) return incomplete('credit_initial_payment_reversal_conflict');
    if (initialPaid.gt(0)) {
      const initialReversalId = getConsistentIdentity(initialPaymentReversals[0], ['id'], { required: true });
      if (!initialReversalId.ok || usedLedgerIds.has(initialReversalId.value)) {
        return incomplete('credit_initial_payment_reversal_conflict');
      }
      usedLedgerIds.add(initialReversalId.value);
    }
  } else {
    const outstandingBeforeCancellation = Money.subtract(expectedCredit, paidBeforeCancellation);
    const expectedRows = outstandingBeforeCancellation.gt(0) ? 1 : 0;
    if (saleCancelCharges.length !== expectedRows || initialPaymentReversals.length > 0) {
      return incomplete('credit_cancellation_charge_missing_or_duplicate');
    }
    if (outstandingBeforeCancellation.gt(0)) {
      const reversal = saleCancelCharges[0];
      const amount = ledgerAmount(reversal);
      const cancellationId = getConsistentIdentity(reversal, ['cancellationId', 'cancellation_id'], { required: true });
      const at = ledgerInstant(reversal);
      if (!amount.ok || !amount.value.eq(Money.multiply(outstandingBeforeCancellation, -1))
          || !cancellationId.ok || !sameIdentity(cancellationId.value, financial.cancellationId)
          || !at || !sameInstant(at, financial.cancelledAt)) {
        return incomplete('credit_cancellation_charge_conflict');
      }
    }
  }

  const paymentRefundTotals = new Map();
  const paymentRefundRows = [];
  for (const reversal of customerPaymentReversals) {
    const id = getConsistentIdentity(reversal, ['id'], { required: true });
    const paymentId = ledgerReferenceIdentity(reversal);
    const amount = ledgerAmount(reversal);
    const at = ledgerInstant(reversal);
    const metadata = ledgerMetadata(reversal);
    const original = paymentId.ok ? laterPayments.get(paymentId.value) : null;
    const method = normalizeRestaurantSplitPaymentMethod(reversal.paymentMethod || reversal.payment_method);
    if (!id.ok || usedLedgerIds.has(id.value) || !paymentId.ok || !original || !amount.ok || amount.value.lte(0)
        || !at || Date.parse(at) < Date.parse(original.timestamp) || Date.parse(at) > Date.parse(financial.cancelledAt)
        || metadata.reversal !== true || (method && original.method && method !== original.method)) {
      return incomplete('credit_payment_refund_conflict');
    }
    usedLedgerIds.add(id.value);
    const total = Money.add(paymentRefundTotals.get(paymentId.value) || 0, amount.value);
    if (total.gt(original.amount)) return incomplete('credit_payment_refund_overallocated');
    paymentRefundTotals.set(paymentId.value, total);
    const cashMovementId = getConsistentIdentity(reversal, ['cashMovementId', 'cash_movement_id']);
    const cashSessionId = getConsistentIdentity(reversal, ['cashSessionId', 'cash_session_id']);
    if (!cashMovementId.ok || !cashSessionId.ok
        || (method === 'cash' && (!cashMovementId.value || !cashSessionId.value))
        || (method && method !== 'cash' && (cashMovementId.value || cashSessionId.value))) {
      return incomplete('credit_payment_refund_cash_identity_conflict');
    }
    if (method === 'cash') {
      const movements = Array.isArray(cashReversalMovements) ? cashReversalMovements : [];
      const movementMatches = movements.filter((movement) => {
        const movementId = movementIdentity(movement, ['id', 'movementId', 'movement_id']);
        return movementId.ok && sameIdentity(movementId.value, cashMovementId.value);
      });
      if (movementMatches.length !== 1) return incomplete('credit_payment_refund_cash_movement_missing_or_duplicate');
      const movement = movementMatches[0];
      const movementLedgerId = movementIdentity(movement, ['customerLedgerId', 'customer_ledger_id', 'referenceId', 'reference_id']);
      const movementSaleId = movementIdentity(movement, ['originalSaleId', 'original_sale_id']);
      const movementSessionId = movementIdentity(movement, ['cashSessionId', 'cash_session_id', 'cajaId', 'caja_id']);
      const movementAt = movementInstant(movement);
      const movementAmountValue = movementAmount(movement);
      const movementReferenceTypes = movementAliasValues(movement, ['referenceType', 'reference_type'])
        .map(({ value }) => String(value).trim().toLowerCase());
      if (!movementLedgerId.ok || !sameIdentity(movementLedgerId.value, id.value)
          || !movementSaleId.ok || !sameIdentity(movementSaleId.value, financial.saleId)
          || !movementSessionId.ok || !sameIdentity(movementSessionId.value, cashSessionId.value)
          || movementType(movement) !== 'salida' || movementSource(movement) !== 'credit_allocation_refund'
          || movementReferenceTypes.length === 0 || movementReferenceTypes.some((value) => value !== 'customer_ledger')
          || !movementAt || !sameInstant(movementAt, at)
          || !movementAmountValue.ok || !movementAmountValue.value.eq(amount.value)) {
        return incomplete('credit_payment_refund_cash_movement_conflict');
      }
    }
    paymentRefundRows.push({
      id: id.value, paymentId: paymentId.value, amount: amount.value, timestamp: at,
      method, cashMovementId: cashMovementId.value, cashSessionId: cashSessionId.value
    });
  }
  for (const [paymentId, payment] of laterPayments) {
    const refunded = paymentRefundTotals.get(paymentId) || Money.init(0);
    if (cloudMode && !refunded.eq(payment.amount)) return incomplete('credit_payment_refund_missing_or_incomplete');
  }
  const refundedLaterPayments = Array.from(paymentRefundTotals.values())
    .reduce((sum, value) => Money.add(sum, value), Money.init(0));
  const outstanding = Money.subtract(Money.subtract(expectedCredit, paidBeforeCancellation), Money.multiply(refundedLaterPayments, -1));
  if (outstanding.lt(0)) return incomplete('credit_payment_overallocated');

  const collections = Array.isArray(sale.paymentCollections) ? sale.paymentCollections : [];
  const usedCollectionIds = new Set();
  for (const refund of financial.refunds) {
    for (const source of refund.sourcePayments) {
      if (source.source?.source !== 'customer_payment') continue;
      const collectionId = source.paymentId;
      if (usedCollectionIds.has(collectionId)) return incomplete('credit_refund_collection_reused');
      usedCollectionIds.add(collectionId);
      const matches = collections.filter((row) => sameIdentity(row?.id, collectionId));
      if (matches.length !== 1) return incomplete('credit_refund_collection_missing_or_duplicate');
      const collection = matches[0];
      const paymentId = getConsistentIdentity(collection, ['paymentId', 'payment_id'], { required: true });
      const amount = getConsistentMoney(collection, ['amount', 'monto'], { required: true });
      const method = normalizeRestaurantSplitPaymentMethod(collection.method || collection.paymentMethod || collection.payment_method);
      const methodAliases = aliasValues(collection, ['method', 'paymentMethod', 'payment_method']);
      const at = ledgerInstant(collection);
      if (!paymentId.ok || !amount.ok || !method || methodAliases.some(({ value }) => normalizeRestaurantSplitPaymentMethod(value) !== method)
          || amount.value.lt(source.amount) || !at || Date.parse(at) > Date.parse(refund.returnedAt)) {
        return incomplete('credit_refund_collection_conflict');
      }
      const paymentMatches = paymentRows.filter((row) => sameIdentity(row?.id, paymentId.value));
      if (paymentMatches.length !== 1) return incomplete('credit_refund_payment_missing_or_duplicate');
      const payment = paymentMatches[0];
      const allocationResult = ledgerAllocations(payment);
      if (!allocationResult.ok || !allocationResult.value) {
        return incomplete('credit_refund_payment_allocation_conflict');
      }
      const allocations = allocationResult.value;
      const saleAllocation = allocations.filter((entry) => ledgerAllocationIdentity(entry).ok
        && sameIdentity(ledgerAllocationIdentity(entry).value, financial.saleId));
      const allocated = saleAllocation.reduce((sum, entry) => {
        const value = ledgerAllocationAmount(entry);
        return value.ok ? Money.add(sum, value.value) : sum;
      }, Money.init(0));
      const paymentAt = ledgerInstant(payment);
      const ledgerMethod = normalizeRestaurantSplitPaymentMethod(payment.paymentMethod || payment.payment_method);
      if (saleAllocation.length === 0 || !allocated.eq(amount.value) || !paymentAt
          || !sameInstant(paymentAt, at) || ledgerMethod !== method
          || Date.parse(paymentAt) > Date.parse(refund.returnedAt)) {
        return incomplete('credit_refund_payment_allocation_conflict');
      }
      if (method === 'cash') {
        const collectionSession = getConsistentIdentity(collection, ['cashSessionId', 'cash_session_id'], { required: true });
        const collectionMovement = getConsistentIdentity(collection, ['cashMovementId', 'cash_movement_id'], { required: true });
        const paymentSession = getConsistentIdentity(payment, ['cashSessionId', 'cash_session_id'], { required: true });
        const paymentMovement = getConsistentIdentity(payment, ['cashMovementId', 'cash_movement_id'], { required: true });
        if (!collectionSession.ok || !collectionMovement.ok || !paymentSession.ok || !paymentMovement.ok
            || !sameIdentity(collectionSession.value, paymentSession.value)
            || !sameIdentity(collectionMovement.value, paymentMovement.value)) {
          return incomplete('credit_refund_cash_payment_conflict');
        }
      }
    }
  }
  return paymentRefundRows.length
    ? { complete: true, reason: null, outstanding, customerPaymentRefunds: paymentRefundRows }
    : { complete: true, reason: null, outstanding };
};

export const reconcileCancellationCreditLedgerEvidence = (sale = {}, ledgerRows = [], options = {}) => {
  try { return reconcileCancellationCreditLedgerEvidenceUnsafe(sale, ledgerRows, options); }
  catch { return incomplete('credit_cancellation_evidence_invalid'); }
};

const finiteQuantity = (value) => {
  try {
    const quantity = Number(value);
    return Number.isFinite(quantity) && quantity > 0 ? quantity : null;
  } catch { return null; }
};

const originalSaleItems = (sale = {}) => (Array.isArray(sale.items) ? sale.items : []).map((item, index) => ({
  lineId: String(item?.lineId || item?.cartItemId || item?.orderItemId || `${item?.id || 'item'}:${index}`),
  itemId: item?.id || null,
  productId: item?.parentId || item?.id || null,
  quantity: finiteQuantity(item?.stockDeducted ?? item?.quantity),
  saleQuantity: finiteQuantity(item?.quantity),
  item
}));

const getLineTargets = (item = {}) => {
  const targets = [];
  const batchUses = Array.isArray(item.batchesUsed) ? item.batchesUsed : [];
  for (const use of batchUses) {
    if (!present(use?.batchId)) return null;
    const quantity = finiteQuantity(use?.quantity);
    if (quantity === null) return null;
    targets.push({ type: 'batch', id: String(use.batchId), productId: use.ingredientId || use.productId || item.parentId || item.id || null, quantity });
  }
  const nonBatchUses = Array.isArray(item.nonBatchIngredientsUsed) ? item.nonBatchIngredientsUsed : [];
  for (const use of nonBatchUses) {
    const id = use?.ingredientId || use?.productId;
    const quantity = finiteQuantity(use?.quantity);
    if (!present(id) || quantity === null) return null;
    targets.push({ type: 'product', id: String(id), productId: String(id), quantity });
  }
  if (!targets.length) {
    const id = item.parentId || item.id;
    const quantity = finiteQuantity(item.stockDeducted ?? item.quantity);
    if (!present(id) || quantity === null) return null;
    targets.push({ type: 'product', id: String(id), productId: String(id), quantity });
  }
  return targets;
};

const buildLegacyInventoryExecution = (sale, plan, restock, inventoryEvents = []) => {
  if (!restock.length) return { state: 'not_required', evidence: false, lineQuantities: [] };
  const cancellationId = getConsistentIdentity(sale, ['cancellationId', 'cancellation_id'], { required: true });
  const cancelledAt = getConsistentInstant(sale, ['cancelledAt', 'cancelled_at'], { required: true });
  const eventIdAliases = aliasValues(sale, ['inventoryReversalEventIds', 'inventory_reversal_event_ids']);
  if (!cancellationId.ok || !cancelledAt.ok || parseInstant(cancelledAt.value) === null
      || eventIdAliases.length > 1
      && eventIdAliases.some(({ value }) => !structurallyEqual(value, eventIdAliases[0].value))) {
    return executionWithoutEvidence();
  }
  const eventIds = eventIdAliases[0]?.value;
  if (!Array.isArray(eventIds) || !eventIds.length || eventIds.some((id) => !present(id))
      || new Set(eventIds.map(String)).size !== eventIds.length) return executionWithoutEvidence();
  const rows = Array.isArray(inventoryEvents) ? inventoryEvents : [];
  const matches = eventIds.map((id) => rows.filter((row) => sameIdentity(row?.id, id)));
  if (matches.some((found) => found.length !== 1)) return executionWithoutEvidence();
  const events = matches.map(([event]) => event);
  if (events.length !== rows.length) return executionWithoutEvidence();

  const originals = originalSaleItems(sale);
  const salePlan = Array.isArray(sale.items) ? sale.items : [];
  if (!originals.length || plan.length !== originals.length || salePlan.length !== plan.length) {
    return executionWithoutEvidence('plan_incomplete');
  }
  for (let index = 0; index < originals.length; index += 1) {
    const original = originals[index];
    const planned = plan[index];
    const expectedLineId = String(original.item?.lineId || original.item?.cartItemId
      || original.item?.orderItemId || `${original.itemId || 'item'}:${index}`);
    if (planned.lineId !== expectedLineId || planned.entry.itemIndex !== index
        || !sameIdentity(planned.entry.itemId || '', original.itemId || '')
        || !sameIdentity(planned.entry.productId || '', original.productId || '')
        || planned.quantity === null || original.quantity === null
        || planned.quantity !== original.quantity) return executionWithoutEvidence('plan_incomplete');
  }

  const expectedByProduct = new Map();
  for (const entry of restock) {
    const original = originals.find((row) => row.lineId === entry.lineId);
    const targets = original && getLineTargets(original.item);
    if (!targets) return executionWithoutEvidence();
    for (const target of targets) {
      const productId = String(target.productId || '');
      if (!productId) return executionWithoutEvidence();
      const expected = expectedByProduct.get(productId) || { quantity: Money.init(0), batches: new Set() };
      expected.quantity = Money.add(expected.quantity, target.quantity);
      if (target.type === 'batch') expected.batches.add(String(target.id));
      expectedByProduct.set(productId, expected);
    }
  }
  if (events.length !== expectedByProduct.size) return executionWithoutEvidence();
  const seenProducts = new Set();
  for (const event of events) {
    const id = getConsistentIdentity(event, ['id'], { required: true });
    const eventSaleId = getConsistentIdentity(event, ['saleId', 'sale_id'], { required: true });
    const operationId = getConsistentIdentity(event, ['operationId', 'operation_id'], { required: true });
    const productId = getConsistentIdentity(event, ['productId', 'product_id'], { required: true });
    const at = getConsistentInstant(event, ['timestamp', 'createdAt', 'created_at', 'fecha'], { required: true });
    const delta = getConsistentMoney(event, ['delta'], { required: true });
    const expected = productId.ok ? expectedByProduct.get(productId.value) : null;
    const sourceBatchIds = event.sourceBatchIds;
    if (!id.ok || !eventIds.some((candidate) => sameIdentity(candidate, id.value))
        || event.type !== 'INVENTORY_REVERSAL'
        || !eventSaleId.ok || !sameIdentity(eventSaleId.value, saleIdForInventoryEvent(sale))
        || !operationId.ok || !sameIdentity(operationId.value, cancellationId.value)
        || event.reversesType !== 'INVENTORY_DEDUCTION'
        || !productId.ok || !expected || seenProducts.has(productId.value)
        || !at.ok || !sameInstant(at.value, cancelledAt.value)
        || !delta.ok || !delta.value.eq(expected.quantity)
        || !Array.isArray(sourceBatchIds)) return executionWithoutEvidence();
    const recordedBatches = sourceBatchIds.map(String);
    if (expected.batches.size > 1 || new Set(recordedBatches).size !== recordedBatches.length
        || recordedBatches.length !== expected.batches.size
        || [...expected.batches].some((batchId) => !recordedBatches.includes(batchId))) {
      return executionWithoutEvidence();
    }
    seenProducts.add(productId.value);
  }
  if (seenProducts.size !== expectedByProduct.size) return executionWithoutEvidence();
  return {
    state: 'complete',
    evidence: true,
    evidenceSource: 'legacy_inventory_events',
    lineQuantities: restock.map((entry) => ({ lineId: entry.lineId, quantity: entry.quantity }))
  };
};

const compareExecution = (sale, plan, restock, inventoryEvents) => {
  if (restock.length === 0) return { state: 'not_required', evidence: false, lineQuantities: [] };
  const executionAliases = aliasValues(sale, ['inventoryDispositionExecution', 'inventory_disposition_execution']);
  if (executionAliases.length > 1 && executionAliases.some(({ value }) => !structurallyEqual(value, executionAliases[0].value))) {
    return executionWithoutEvidence();
  }
  const execution = executionAliases[0]?.value;
  if (!execution) {
    return buildLegacyInventoryExecution(sale, plan, restock, inventoryEvents);
  }
  if (Number(execution.version) !== 1 || !Array.isArray(execution.originalItems)
      || !Array.isArray(execution.eventIds) || !Array.isArray(execution.events)) {
    return executionWithoutEvidence();
  }
  const cancellationId = getConsistentIdentity(sale, ['cancellationId', 'cancellation_id'], { required: true });
  const executionCancellationId = getConsistentIdentity(execution, ['cancellationId', 'cancellation_id'], { required: true });
  const executionAppliedAt = getConsistentInstant(execution, ['appliedAt', 'applied_at'], { required: true });
  if (!cancellationId.ok || !executionCancellationId.ok || !executionAppliedAt.ok || parseInstant(executionAppliedAt.value) === null
      || !sameIdentity(executionCancellationId.value, cancellationId.value)) {
    return executionWithoutEvidence();
  }
  const saleEventIdAliases = aliasValues(sale, ['inventoryReversalEventIds', 'inventory_reversal_event_ids']);
  if (saleEventIdAliases.length > 1
      && saleEventIdAliases.some(({ value }) => !structurallyEqual(value, saleEventIdAliases[0].value))) {
    return executionWithoutEvidence();
  }
  const saleEventIds = saleEventIdAliases[0]?.value;
  if (!Array.isArray(saleEventIds) || !saleEventIds.length
      || new Set(saleEventIds.map(String)).size !== saleEventIds.length
      || execution.eventIds.length !== saleEventIds.length
      || execution.eventIds.some((id, index) => !sameIdentity(id, saleEventIds[index]))) {
    return executionWithoutEvidence();
  }
  if (inventoryEvents !== undefined) {
    const durableRows = Array.isArray(inventoryEvents) ? inventoryEvents : [];
    if (durableRows.length !== saleEventIds.length) return executionWithoutEvidence();
    for (const expectedEvent of execution.events) {
      const rows = durableRows.filter((row) => sameIdentity(row?.id, expectedEvent?.id));
      if (rows.length !== 1) return executionWithoutEvidence();
      const [durable] = rows;
      const durableSaleId = getConsistentIdentity(durable, ['saleId', 'sale_id'], { required: true });
      const durableOperationId = getConsistentIdentity(durable, ['operationId', 'operation_id'], { required: true });
      const durableProductId = getConsistentIdentity(durable, ['productId', 'product_id'], { required: true });
      const durableAt = getConsistentInstant(durable, ['timestamp', 'createdAt', 'created_at', 'fecha'], { required: true });
      const durableDelta = getConsistentMoney(durable, ['delta'], { required: true });
      let snapshotDelta;
      try { snapshotDelta = Money.init(expectedEvent.delta); } catch { return executionWithoutEvidence(); }
      if (durable.type !== 'INVENTORY_REVERSAL'
          || durable.reversesType !== 'INVENTORY_DEDUCTION'
          || !durableSaleId.ok || !sameIdentity(durableSaleId.value, saleIdForInventoryEvent(sale))
          || !durableOperationId.ok || !sameIdentity(durableOperationId.value, cancellationId.value)
          || !durableProductId.ok || !sameIdentity(durableProductId.value, expectedEvent.productId)
          || !durableAt.ok || !sameInstant(durableAt.value, executionAppliedAt.value)
          || !durableDelta.ok || !durableDelta.value.eq(snapshotDelta)
          || !structurallyEqual(durable.restoredTargets, expectedEvent.restoredTargets)) {
        return executionWithoutEvidence();
      }
    }
  }
  const eventIds = new Set();
  const restoredTargets = [];
  for (const event of execution.events) {
    if (!event || !present(event.id) || eventIds.has(String(event.id))
        || !saleEventIds.some((id) => sameIdentity(id, event.id))
        || event.type !== 'INVENTORY_REVERSAL'
        || !sameIdentity(event.saleId, saleIdForInventoryEvent(sale))
        || !sameIdentity(event.operationId, cancellationId.value)
        || !Array.isArray(event.restoredTargets)) return executionWithoutEvidence();
    eventIds.add(String(event.id));
    let eventDelta;
    try { eventDelta = Money.init(event.delta); } catch { return executionWithoutEvidence(); }
    if (eventDelta.lte(0)) return executionWithoutEvidence();
    let targetSum = Money.init(0);
    for (const target of event.restoredTargets) {
      if (!sameIdentity(target?.productId || '', event.productId || '')) return executionWithoutEvidence();
      targetSum = Money.add(targetSum, target?.restoredQuantity);
      restoredTargets.push(target);
    }
    if (!targetSum.eq(eventDelta)) return executionWithoutEvidence();
  }
  if (eventIds.size !== saleEventIds.length) return executionWithoutEvidence();
  const originals = originalSaleItems(sale);
  if (originals.length !== plan.length || execution.originalItems.length !== originals.length) {
    return executionWithoutEvidence('plan_incomplete');
  }
  for (let index = 0; index < originals.length; index += 1) {
    const original = originals[index];
    const planEntry = plan[index]?.entry || {};
    const snapshot = execution.originalItems[index] || {};
    if (plan[index]?.lineId !== original.lineId || planEntry.lineId !== original.lineId
        || !sameIdentity(planEntry.itemId || '', original.itemId || '')
        || !sameIdentity(planEntry.productId || '', original.productId || '')
        || plan[index]?.quantity === null || original.quantity === null
        || plan[index].quantity !== original.quantity
        || !sameIdentity(snapshot.lineId, original.lineId)
        || !sameIdentity(snapshot.itemId || '', original.itemId || '')
        || !sameIdentity(snapshot.productId || '', original.productId || '')
        || finiteQuantity(snapshot.quantity) !== original.quantity
        || (original.saleQuantity !== null && finiteQuantity(snapshot.saleQuantity) !== original.saleQuantity)) {
      return executionWithoutEvidence('plan_incomplete');
    }
  }

  const targetTotals = new Map();
  for (const target of restoredTargets) {
    const id = getConsistentIdentity(target, ['id'], { required: true });
    const type = String(target?.type || '').toLowerCase();
    const quantity = finiteQuantity(target?.restoredQuantity ?? target?.quantity);
    if (!id.ok || !['batch', 'product'].includes(type) || quantity === null) {
      return executionWithoutEvidence();
    }
    const key = `${type}:${id.value}`;
    targetTotals.set(key, (targetTotals.get(key) || 0) + quantity);
  }
  const expectedTotals = new Map();
  const lineTargets = [];
  for (const entry of restock) {
    const original = originals.find((row) => row.lineId === entry.lineId);
    if (!original) return executionWithoutEvidence('plan_incomplete');
    const targets = getLineTargets(original.item);
    if (!targets) return executionWithoutEvidence();
    for (const target of targets) {
      const key = `${target.type}:${target.id}`;
      expectedTotals.set(key, (expectedTotals.get(key) || 0) + target.quantity);
    }
    lineTargets.push({ entry, targets });
  }
  const keys = new Set([...expectedTotals.keys(), ...targetTotals.keys()]);
  for (const key of keys) {
    const actual = targetTotals.get(key) || 0;
    const expected = expectedTotals.get(key) || 0;
    if (actual > expected + 1e-8) return executionWithoutEvidence();
  }
  const lineQuantities = lineTargets.map(({ entry, targets }) => {
    const ratios = targets.map((target) => Math.min(1, (targetTotals.get(`${target.type}:${target.id}`) || 0)
      / (expectedTotals.get(`${target.type}:${target.id}`) || target.quantity)));
    const ratio = ratios.length ? Math.min(...ratios) : 0;
    return { lineId: entry.lineId, quantity: Number((entry.quantity * ratio).toFixed(6)) };
  });
  const actualTotal = [...targetTotals.values()].reduce((sum, value) => sum + value, 0);
  if (actualTotal <= 0) return executionWithoutEvidence('unknown', lineQuantities);
  const state = [...expectedTotals.keys()].every((key) => Math.abs((targetTotals.get(key) || 0) - expectedTotals.get(key)) < 1e-8)
    ? 'complete' : 'partial';
  return { state, evidence: true, lineQuantities };
};

const saleIdForInventoryEvent = (sale) => sale?.id || sale?.localSaleId || sale?.local_sale_id
  || sale?.cloudSaleId || sale?.cloud_sale_id || null;

/** Summarizes a persisted plan only when it agrees with the original sale and execution evidence. */
const summarizeCancellationDispositionUnsafe = (sale = {}, inventoryEvents) => {
  const planAliases = aliasValues(sale, ['cancellationDisposition', 'cancellation_disposition']);
  const planAmbiguous = planAliases.length > 1
    && planAliases.some(({ value }) => !structurallyEqual(value, planAliases[0].value));
  const rawPlan = Array.isArray(planAliases[0]?.value) ? planAliases[0].value : [];
  const plan = rawPlan.map((entry) => ({
    lineId: String(entry?.lineId || ''),
    action: normalizeCancellationAction(entry?.action),
    quantity: finiteQuantity(entry?.quantity),
    entry
  }));
  const completePlan = !planAmbiguous && plan.length > 0
    && plan.every((entry) => entry.action !== null && entry.lineId && entry.quantity !== null)
    && new Set(plan.map((entry) => entry.lineId)).size === plan.length;
  const lines = (action) => plan.filter((entry) => entry.action === action);
  const restock = lines('RESTOCK');
  const waste = lines('WASTE');
  const noReturn = lines('NO_RETURN');
  const execution = planAmbiguous
    ? executionWithoutEvidence('plan_incomplete')
    : compareExecution(sale, plan, restock, inventoryEvents);
  const inventoryStatusValues = aliasValues(sale, ['inventoryReversalStatus', 'inventory_reversal_status'])
    .map(({ value }) => String(value).trim().toLowerCase());
  const inventoryStatusConflict = inventoryStatusValues.some((value) => value !== inventoryStatusValues[0]);
  const inventoryStatus = inventoryStatusConflict ? 'conflicting_aliases' : (inventoryStatusValues[0] || null);
  const cloudAuthority = String(sale.sourceMode || sale.source_mode || '').toLowerCase() === 'cloud_committed';
  const durableRestoration = execution.evidence;
  const statusContradiction = cloudAuthority && (inventoryStatusConflict
    || (['not_required', 'none'].includes(inventoryStatus) && restock.length > 0)
    || (['not_applied', 'failed', 'pending', 'pending_cloud'].includes(inventoryStatus) && durableRestoration)
    || (inventoryStatus === 'applied' && restock.length === 0 && (noReturn.length > 0 || waste.length > 0)));
  const restored = execution.evidence;
  const allReturned = completePlan && restock.length > 0 && execution.state === 'complete';
  const someReturned = execution.evidence && execution.state === 'partial';
  const units = (entries) => entries.reduce((sum, entry) => sum + (entry.quantity || 0), 0);
  const restoredLines = execution.lineQuantities.filter((entry) => entry.quantity > 0);
  const restoredUnits = restoredLines.reduce((sum, entry) => sum + entry.quantity, 0);
  const quantityLabel = (count, amount) => `${count} ${count === 1 ? 'línea' : 'líneas'}${amount === null
    ? '' : `, ${Number.isInteger(amount) ? amount : Number(amount.toFixed(3))} ${amount === 1 ? 'pieza' : 'piezas'}`}`;

  let inventoryText = 'Stock no devuelto';
  if (allReturned) inventoryText = `Stock devuelto completamente (${quantityLabel(restock.length, units(restock))})`;
  else if (someReturned) inventoryText = `Stock devuelto parcialmente (${quantityLabel(restoredLines.length, restoredUnits)})`;
  else if (restock.length && execution.state === 'plan_incomplete') inventoryText = 'Plan de restitución incompleto; ejecución no acreditada';
  else if (restock.length) inventoryText = 'Restitución indicada, pero la ejecución es desconocida';
  if (cloudAuthority && inventoryStatus === 'applied' && !durableRestoration) {
    inventoryText = 'Reversión de inventario aplicada en Cloud; detalle de partidas no disponible';
  }

  const dispositionText = [
    restock.length ? `Restitución ${execution.state === 'complete' ? 'aplicada' : execution.state === 'partial' ? 'parcialmente aplicada' : 'sin acreditar'}: ${quantityLabel(restock.length, units(restock))}` : null,
    waste.length ? `Merma: ${quantityLabel(waste.length, units(waste))}` : null,
    noReturn.length ? `Sin retorno: ${quantityLabel(noReturn.length, units(noReturn))}` : null,
    plan.length && !completePlan ? 'Plan incompleto' : null
  ].filter(Boolean).join(' · ') || 'Sin detalle de disposición';

  return {
    plan,
    restock,
    waste,
    noReturn,
    restored,
    restorationEvidence: execution.evidence,
    executionState: completePlan ? execution.state : 'plan_incomplete',
    allReturned,
    inventoryStatus,
    statusContradiction,
    inventoryText,
    dispositionText
  };
};

export const summarizeCancellationDisposition = (sale = {}, inventoryEvents) => {
  try { return summarizeCancellationDispositionUnsafe(sale, inventoryEvents); }
  catch {
    return {
      plan: [], restock: [], waste: [], noReturn: [], restored: false, restorationEvidence: false,
      executionState: 'unknown', allReturned: false, inventoryText: 'Estado de inventario no disponible',
      dispositionText: 'No se pudo validar la evidencia de disposición', reason: 'inventory_evidence_invalid'
    };
  }
};
