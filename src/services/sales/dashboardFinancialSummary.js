import { Money } from '../../utils/moneyMath';
import {
  getExplicitSalePaymentRows,
  getExplicitSalePaymentSource,
  normalizeRestaurantSplitPaymentMethod
} from './paymentMethodContract';
import { normalizeCustomerDebtCents } from '../db/customerDebtIndex';
import { normalizeFinancialNumber, summarizeFinancialSales } from './financialPolicy';
import {
  isCancellationCashMovement,
  isCancellationCollectionLedgerEvent,
  isInitialSaleLedgerPayment,
  readCancellationLedgerTimestamp,
  readCancellationLedgerType,
  readCancellationFinancialEvidence,
  reconcileCancellationCashRefundEvidence,
  reconcileCancellationCreditLedgerEvidence
} from './cancellationEvidence';

const CLOSED_STATUSES = new Set(['closed', 'completed']);
const PAYMENT_REVERSAL_TYPES = new Set(['CANCEL_PAYMENT', 'PAYMENT_REVERSAL', 'REFUND']);
const BLOCKED_PAYMENT_STATUSES = new Set(['pending', 'failed', 'rejected', 'cancelled']);
const INCOMPLETE = (reason) => ({ value: null, status: 'incomplete', reason });
const COMPLETE = (value) => ({ value: Money.toNumber(Money.init(value)), status: 'complete', reason: null });

const hasOwnValue = (record, keys) => keys.some((key) => (
  Object.prototype.hasOwnProperty.call(record || {}, key)
  && record[key] !== null
  && record[key] !== undefined
  && record[key] !== ''
));

const readOwnedNumber = (record, keys) => {
  for (const key of keys) {
    if (!hasOwnValue(record, [key])) continue;
    return normalizeFinancialNumber(record[key], Number.NaN);
  }
  return Number.NaN;
};

const saleTotal = (sale = {}) => {
  const explicitTotal = normalizeFinancialNumber(sale.total, Number.NaN);
  if (Number.isFinite(explicitTotal)) return explicitTotal;
  const summary = summarizeFinancialSales([sale]);
  return summary.hasUnknownSaleRevenue ? Number.NaN : summary.totalRevenue;
};

export const resolveInitialPaidAmount = (sale = {}) => {
  const total = saleTotal(sale);
  const unavailable = (reason) => ({
    paymentComplete: false,
    creditComplete: false,
    amount: null,
    creditAmount: null,
    reason
  });
  if (!Number.isFinite(total) || total < 0) return unavailable('invalid_sale_total');
  if (total === 0) return { paymentComplete: true, creditComplete: true, amount: 0, creditAmount: 0 };

  const paymentStatus = String(sale.paymentStatus || sale.payment_status || '').trim().toLowerCase();
  if (BLOCKED_PAYMENT_STATUSES.has(paymentStatus)) {
    return unavailable('payment_not_confirmed');
  }

  const explicitSource = getExplicitSalePaymentSource(sale);
  if (explicitSource) {
    const rows = getExplicitSalePaymentRows(sale) || [];
    if (rows.length !== explicitSource.length) {
      return unavailable('invalid_explicit_payment_rows');
    }

    let paid = Money.init(0);
    let breakdownTotal = Money.init(0);
    let hasCreditRow = false;

    for (const row of rows) {
      const rowStatus = String(row.status || row.paymentStatus || row.payment_status || '').trim().toLowerCase();
      if (BLOCKED_PAYMENT_STATUSES.has(rowStatus)) {
        return unavailable('payment_not_confirmed');
      }
      const method = normalizeRestaurantSplitPaymentMethod(
        row.method || row.paymentMethod || row.payment_method
      );
      const amount = normalizeFinancialNumber(row.amount ?? row.total, Number.NaN);
      if (!Number.isFinite(amount) || amount <= 0 || !method) {
        return unavailable('invalid_explicit_payment_rows');
      }

      breakdownTotal = Money.add(breakdownTotal, amount);
      if (method === 'credit') {
        hasCreditRow = true;
        continue;
      }
      if (!['cash', 'card', 'transfer'].includes(method)) {
        return unavailable('unknown_payment_method');
      }
      paid = Money.add(paid, amount);
    }

    const paidAmount = Money.toNumber(paid);
    const totalCents = Money.toCents(total);
    const paidCents = Money.toCents(paid);
    const breakdownCents = Money.toCents(breakdownTotal);
    if (paidCents > totalCents || (hasCreditRow && breakdownCents !== totalCents)) {
      return unavailable('payment_breakdown_does_not_match_sale');
    }
    const creditCents = Math.max(totalCents - paidCents, 0);
    const creditAmount = Money.toNumber(Money.fromCents(creditCents));
    const saleMethod = normalizeRestaurantSplitPaymentMethod(
      sale.paymentMethod || sale.payment_method || ''
    );
    return {
      paymentComplete: true,
      creditComplete: creditCents === 0 || hasCreditRow || saleMethod === 'credit',
      amount: paidAmount,
      creditAmount
    };
  }

  const paid = readOwnedNumber(sale, ['abono', 'amountPaid', 'amount_paid']);
  if (!Number.isFinite(paid) || paid < 0 || Money.toCents(paid) > Money.toCents(total)) {
    return unavailable('initial_payment_not_recorded');
  }

  const amount = Math.min(paid, total);
  const creditCents = Math.max(Money.toCents(total) - Money.toCents(amount), 0);
  const creditAmount = Money.toNumber(Money.fromCents(creditCents));
  const saleMethod = normalizeRestaurantSplitPaymentMethod(
    sale.paymentMethod || sale.payment_method || ''
  );
  return {
    paymentComplete: true,
    creditComplete: creditCents === 0 || saleMethod === 'credit',
    amount,
    creditAmount
  };
};

const eventTimestamp = (row = {}) => readCancellationLedgerTimestamp(row).value;
const sameInstant = (left, right) => {
  try {
    const a = Date.parse(left || '');
    const b = Date.parse(right || '');
    return Number.isFinite(a) && Number.isFinite(b) && a === b;
  } catch { return false; }
};

const rangeBound = (range, side) => {
  const keys = side === 'start'
    ? ['start', 'startIso', 'from', 'inicio']
    : ['end', 'endIso', 'to', 'fin'];
  for (const key of keys) {
    if (range?.[key] !== null && range?.[key] !== undefined && range[key] !== '') return range[key];
  }
  return null;
};

const isInRange = (value, range = null) => {
  const startValue = rangeBound(range, 'start');
  const endValue = rangeBound(range, 'end');
  if (!startValue && !endValue) return true;
  const time = Date.parse(value || '');
  if (!Number.isFinite(time)) return false;
  const start = startValue ? Date.parse(startValue) : null;
  const end = endValue ? Date.parse(endValue) : null;
  return (!Number.isFinite(start) || time >= start) && (!Number.isFinite(end) || time <= end);
};

const ledgerType = readCancellationLedgerType;
const ledgerAmount = (row = {}) => normalizeFinancialNumber(row.amount ?? row.monto, Number.NaN);
const ledgerStatus = (row = {}) => String(row.status || row.paymentStatus || row.payment_status || '').trim().toLowerCase();
const ledgerReferenceType = (row = {}) => String(row.referenceType || row.reference_type || '').trim().toLowerCase();
const ledgerSaleId = (row = {}) => String(row.saleId || row.sale_id || row.metadata?.original_sale_id || '').trim();

const isClosedSale = (sale = {}) => CLOSED_STATUSES.has(String(sale.status || '').toLowerCase());
const isCancelledSale = (sale = {}) => (
  String(sale.status || '').toLowerCase() === 'cancelled'
  || String(sale.fulfillmentStatus || sale.fulfillment_status || '').toLowerCase() === 'cancelled'
);

const UNKNOWN_DEBT_PROJECTION_STATUSES = new Set(['historical_pending', 'conflict', 'not_included', 'unknown']);

export const summarizeLocalCustomerDebt = (customers, { authoritative = false } = {}) => {
  if (!authoritative || !Array.isArray(customers)) return INCOMPLETE('current_debt_not_available');

  let total = Money.init(0);
  for (const customer of customers) {
    const projectionStatus = String(customer?.financialProjectionStatus || '').toLowerCase();
    const syncStatus = String(customer?.syncStatus || '').toLowerCase();
    if (
      UNKNOWN_DEBT_PROJECTION_STATUSES.has(projectionStatus)
      || ['conflict', 'error'].includes(syncStatus)
      || (customer?.financialSource && customer.financialSource !== 'local')
    ) {
      return INCOMPLETE('current_debt_not_available');
    }

    const rawDebt = customer?.debt ?? (
      customer?.debtCents !== null && customer?.debtCents !== undefined
        ? Number(customer.debtCents) / 100
        : null
    );
    const debt = normalizeFinancialNumber(rawDebt, Number.NaN);
    if (!Number.isFinite(debt) || debt < 0) return INCOMPLETE('current_debt_not_available');
    const debtCents = customer?.debtCents ?? customer?.debt_cents;
    if (debtCents !== null && debtCents !== undefined
      && normalizeCustomerDebtCents(debt) !== Number(debtCents)) {
      return INCOMPLETE('current_debt_not_available');
    }
    total = Money.add(total, debt);
  }

  return COMPLETE(total);
};

export const summarizeLocalDashboardFinance = ({
  sales = [],
  customerLedger = [],
  cancelledSales = [],
  cashReversalMovements = [],
  hasUnresolvedCreditCancellation = false,
  currentDebt = undefined,
  range = null
} = {}) => {
  const validSales = (sales || []).filter((sale) => isClosedSale(sale) && !isCancelledSale(sale));
  const salesSummary = summarizeFinancialSales(validSales);
  let creditGenerated = Money.init(0);
  let initialCollections = Money.init(0);
  let hasIncompleteInitialPayment = false;
  let hasIncompleteCreditEvidence = false;

  for (const sale of validSales) {
    const payment = resolveInitialPaidAmount(sale);
    if (!payment.paymentComplete) {
      hasIncompleteInitialPayment = true;
      hasIncompleteCreditEvidence = true;
      continue;
    }

    initialCollections = Money.add(initialCollections, payment.amount);
    if (payment.creditComplete) creditGenerated = Money.add(creditGenerated, payment.creditAmount);
    else hasIncompleteCreditEvidence = true;
  }

  const rawPaymentLedger = (customerLedger || []).filter(isCancellationCollectionLedgerEvent);
  const finiteRange = Boolean(rangeBound(range, 'start') || rangeBound(range, 'end'));
  const unlocatedPayment = rawPaymentLedger.some((row) => !readCancellationLedgerTimestamp(row).ok);
  const inPeriodLedger = rawPaymentLedger.filter((row) => (
    !readCancellationLedgerTimestamp(row).ok ? !finiteRange : isInRange(eventTimestamp(row), range)
  ));
  const relevantLedger = inPeriodLedger;
  const unconfirmedPayment = relevantLedger.some((row) => BLOCKED_PAYMENT_STATUSES.has(ledgerStatus(row)));
  const hasPaymentReversal = relevantLedger.some((row) => PAYMENT_REVERSAL_TYPES.has(ledgerType(row)));
  const paymentReversals = inPeriodLedger.filter((row) => PAYMENT_REVERSAL_TYPES.has(ledgerType(row)));
  const ledgerCollections = relevantLedger.reduce((sum, row) => {
    const type = ledgerType(row);
    if (type !== 'PAYMENT' || isInitialSaleLedgerPayment(row)) return sum;
    const amount = ledgerAmount(row);
    return Number.isFinite(amount) ? Money.add(sum, Math.abs(amount)) : sum;
  }, Money.init(0));

  const seenCancelledSales = new Set();
  let duplicateCancellationEvidence = false;
  const uniqueCancelledSales = [];
  for (const sale of Array.isArray(cancelledSales) ? cancelledSales : []) {
    const saleId = String(sale?.cloudSaleId || sale?.cloud_sale_id || sale?.id
      || sale?.localSaleId || sale?.local_sale_id || '').trim();
    const tenantId = String(sale?.licenseKey || sale?.license_key || sale?.tenantId || sale?.tenant_id
      || sale?.businessId || sale?.business_id || '').trim();
    const cancellationId = String(sale?.cancellationId || sale?.cancellation_id
      || sale?.cancellationFinancials?.cancellationId || sale?.cancellation_financials?.cancellation_id || '').trim();
    const key = saleId && cancellationId
      ? JSON.stringify([String(sale?.sourceMode || sale?.source_mode || 'local'), tenantId, saleId, cancellationId])
      : null;
    if (key && seenCancelledSales.has(key)) {
      duplicateCancellationEvidence = true;
      continue;
    }
    if (key) seenCancelledSales.add(key);
    uniqueCancelledSales.push(sale);
  }
  const cancellationRows = uniqueCancelledSales.map((sale) => {
    const payment = resolveInitialPaidAmount(sale);
    const financial = readCancellationFinancialEvidence(sale);
    const cash = reconcileCancellationCashRefundEvidence(sale, cashReversalMovements);
    const creditLedger = payment.creditComplete && payment.creditAmount > 0
      ? reconcileCancellationCreditLedgerEvidence(sale, customerLedger || [], {
        creditAmount: payment.creditAmount, cashReversalMovements
      })
      : null;
    const cancellationAt = sale.cancelledAt || sale.cancelled_at
      || financial.record?.cancelledAt || financial.record?.cancelled_at || null;
    const soldAt = eventTimestamp(sale);
    const saleInPeriod = !finiteRange || (soldAt ? isInRange(soldAt, range) : false);
    const cancellationInPeriod = !finiteRange || (cancellationAt ? isInRange(cancellationAt, range) : false);
    const cancellationDateMissing = finiteRange && !cancellationAt;
    const creditPaymentRefundInPeriod = (customerLedger || []).some((row) => ledgerType(row) === 'CANCEL_PAYMENT'
      && ledgerReferenceType(row) === 'credit_allocation_refund_v1'
      && ledgerSaleId(row) === String(sale?.id || '')
      && isInRange(eventTimestamp(row), range));
    const relevant = saleInPeriod || cancellationInPeriod || cancellationDateMissing || creditPaymentRefundInPeriod;
    const paymentRelevant = saleInPeriod && !payment.paymentComplete;
    const refundRelevant = cancellationInPeriod && (!financial.complete || !payment.paymentComplete);
    return { sale, payment, financial, cash, creditLedger, saleInPeriod, cancellationInPeriod,
      cancellationDateMissing, creditPaymentRefundInPeriod, relevant, paymentRelevant, refundRelevant };
  });
  const cancellationOrRefundInPeriod = cancellationRows.some((row) => row.relevant)
    || (cashReversalMovements || []).some(isCancellationCashMovement)
    || inPeriodLedger.some((row) => ['CANCEL_CHARGE', ...PAYMENT_REVERSAL_TYPES].includes(ledgerType(row)));
  const cancelledInitialCollections = cancellationRows.reduce((sum, row) => (
    row.saleInPeriod && row.payment.paymentComplete ? Money.add(sum, row.payment.amount) : sum
  ), Money.init(0));
  const cancellationRefunds = cancellationRows.reduce((sum, row) => (
    row.cancellationInPeriod && row.financial.complete ? Money.add(sum, row.financial.refundTotal) : sum
  ), Money.init(0));
  const cancellationEvidenceIncomplete = cancellationRows.some((row) => (
    row.paymentRelevant || row.refundRelevant || row.cancellationDateMissing
      || (row.cancellationInPeriod && !row.cash.complete)
  ));
  const cancellationRefundMovementIds = new Set(cancellationRows.flatMap((row) => (
    row.cash.complete && row.financial.complete && row.financial.cashRefundTotal.gt(0)
      ? row.cash.movementIds : []
  )));
  const creditPaymentRefundMovementIds = new Set(cancellationRows.flatMap((row) => (
    row.creditLedger?.complete
      ? (row.creditLedger.customerPaymentRefunds || []).map((refund) => refund.cashMovementId).filter(Boolean)
      : []
  )));
  const reversalMovementIds = (cashReversalMovements || []).filter(isCancellationCashMovement)
    .map((movement) => String(movement.id || movement.movementId || '')).filter(Boolean);
  const hasDuplicateCashReversal = new Set(reversalMovementIds).size !== reversalMovementIds.length;
  const unmatchedCashReversal = (cashReversalMovements || []).some((movement) => (
    isCancellationCashMovement(movement)
      && !cancellationRefundMovementIds.has(String(movement.id || movement.movementId || ''))
      && !creditPaymentRefundMovementIds.has(String(movement.id || movement.movementId || ''))
  ));
  const paymentReversalsWithoutCancellationEvidence = paymentReversals.some((row) => {
    if (ledgerType(row) === 'CANCEL_CHARGE') return false;
    const referenceType = String(row?.referenceType || row?.reference_type || '').toLowerCase();
    const reference = String(row?.saleId || row?.sale_id
      || (referenceType === 'sale' ? row?.reference : null) || '');
    return !cancellationRows.some((entry) => String(entry.sale?.id || '') === reference && entry.financial.complete);
  });

  const cancellationPaymentSourceIncomplete = cancellationRows.some((entry) => {
    if (!entry.cancellationInPeriod || !entry.financial.complete || !entry.payment.creditComplete
        || !(entry.payment.creditAmount > 0)) return false;
    const usesCustomerPayment = entry.financial.refunds.some((refund) => refund.sourcePayments
      .some((source) => source.source?.source === 'customer_payment'));
    if (!usesCustomerPayment) return false;
    return !entry.creditLedger?.complete;
  });

  const creditPaymentRefundEvidenceIncomplete = cancellationRows.some((entry) => (
    entry.creditPaymentRefundInPeriod && !entry.creditLedger?.complete
  ));
  const customerPaymentRefunds = cancellationRows.flatMap((entry) => {
    if (!entry.creditLedger?.complete) return [];
    const snapshotRefunds = entry.financial.complete ? entry.financial.refunds.flatMap((refund) => (
      refund.sourcePayments.filter((source) => source.source?.source === 'customer_payment').map((source) => {
        const collection = (entry.sale.paymentCollections || []).find((row) => String(row?.id || '') === source.paymentId);
        return { paymentId: collection?.paymentId || collection?.payment_id || null,
          amount: source.amount, timestamp: refund.returnedAt };
      })
    )) : [];
    return (entry.creditLedger.customerPaymentRefunds || []).filter((reversal) => (
      isInRange(reversal.timestamp, range)
      && !snapshotRefunds.some((snapshot) => snapshot.paymentId
        && String(snapshot.paymentId) === reversal.paymentId
        && snapshot.amount.eq(reversal.amount)
        && sameInstant(snapshot.timestamp, reversal.timestamp))
    ));
  });
  const customerPaymentRefundTotal = customerPaymentRefunds.reduce((sum, refund) => Money.add(sum, refund.amount), Money.init(0));

  const collectionsBlocked = duplicateCancellationEvidence || cancellationEvidenceIncomplete
    || unmatchedCashReversal || hasDuplicateCashReversal
    || paymentReversalsWithoutCancellationEvidence || hasIncompleteInitialPayment
    || cancellationPaymentSourceIncomplete || creditPaymentRefundEvidenceIncomplete || unlocatedPayment || unconfirmedPayment
    || relevantLedger.some((row) => !ledgerType(row) || !Number.isFinite(ledgerAmount(row)));

  const cancelledCreditEvidenceIncomplete = cancellationRows.some((row) => {
    if (!row.saleInPeriod || !row.payment.creditComplete) return row.saleInPeriod;
    if (!(row.payment.creditAmount > 0)) return false;
    return !row.creditLedger?.complete;
  });
  const creditBlocked = hasIncompleteCreditEvidence || hasUnresolvedCreditCancellation || cancelledCreditEvidenceIncomplete;

  const collectedTotal = Money.subtract(
    Money.add(Money.add(initialCollections, ledgerCollections), cancelledInitialCollections),
    Money.add(cancellationRefunds, customerPaymentRefundTotal)
  );

  let currentDebtMetric;
  const parsedCurrentDebt = normalizeFinancialNumber(currentDebt, Number.NaN);
  if (!Number.isFinite(parsedCurrentDebt) || parsedCurrentDebt < 0) {
    currentDebtMetric = INCOMPLETE('current_debt_not_available');
  } else if (hasUnresolvedCreditCancellation) {
    currentDebtMetric = INCOMPLETE('credit_cancellation_not_reconciled');
  } else {
    currentDebtMetric = COMPLETE(parsedCurrentDebt);
  }

  return {
    totalSales: salesSummary.totalRevenue,
    salesCount: salesSummary.totalSales,
    collected: collectionsBlocked
      ? INCOMPLETE(cancellationOrRefundInPeriod ? 'cancellation_financial_evidence_incomplete' : 'payment_evidence_incomplete')
      : COMPLETE(collectedTotal),
    creditGenerated: creditBlocked
      ? INCOMPLETE(hasUnresolvedCreditCancellation || cancelledCreditEvidenceIncomplete
        ? 'credit_cancellation_not_reconciled'
        : 'initial_payment_evidence_incomplete')
      : COMPLETE(creditGenerated),
    currentDebt: currentDebtMetric,
    hasIncompleteSalePayment: hasIncompleteInitialPayment || hasIncompleteCreditEvidence,
    hasIncompleteInitialPayment,
    hasIncompleteCreditEvidence,
    hasPaymentReversal,
    hasUnlocatedPayment: unlocatedPayment,
    hasUnconfirmedPayment: unconfirmedPayment,
    hasCancellationOrRefund: cancellationOrRefundInPeriod
  };
};

export default summarizeLocalDashboardFinance;
