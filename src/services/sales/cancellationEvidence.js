import { Money } from '../../utils/moneyMath';
import { normalizeRestaurantSplitPaymentMethod } from './paymentMethodContract';
import { getSalePaymentCollections, getSalePaymentSources } from './saleRefunds';

const ACTION_ALIASES = Object.freeze({
  restock: 'RESTOCK', restore: 'RESTOCK', returned_to_stock: 'RESTOCK',
  no_return: 'NO_RETURN', noreturn: 'NO_RETURN', disposed: 'NO_RETURN',
  waste: 'WASTE', merma: 'WASTE'
});

const cleanAction = (value) => String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
export const normalizeCancellationAction = (value) => ACTION_ALIASES[cleanAction(value)] || null;

export const readCancellationFinancialEvidence = (sale = {}) => {
  const record = sale.cancellationFinancials || sale.cancellation_financials;
  if (!record || Number(record.version) !== 1) return { complete: false, reason: 'snapshot_missing' };
  if ((record.refundTotal ?? record.refund_total) === undefined
    || (record.cashRefundTotal ?? record.cash_refund_total) === undefined) {
    return { complete: false, reason: 'refund_total_missing' };
  }
  const refunds = record.refunds;
  if (!Array.isArray(refunds)) return { complete: false, reason: 'refund_rows_missing' };
  const paymentSources = [...getSalePaymentSources(sale), ...getSalePaymentCollections(sale)];
  const paymentSourceTotals = new Map();
  const rows = refunds.map((refund) => {
    const method = normalizeRestaurantSplitPaymentMethod(refund?.method || refund?.paymentMethod || refund?.payment_method);
    if (refund?.amount === undefined || refund?.amount === null || refund.amount === '') return null;
    let amount;
    try { amount = Money.init(refund?.amount); } catch { return null; }
    if (!['cash', 'card', 'transfer'].includes(method) || amount.lt(0)) return null;
    if (amount.gt(0)) {
      if (!Array.isArray(refund.sourcePayments) || refund.sourcePayments.length === 0) return null;
      const sources = refund.sourcePayments.map((source) => {
        const known = paymentSources.find((entry) => String(entry.id) === String(source?.paymentId));
        if (!known || known.method !== method) return null;
        try {
          const amount = Money.init(source.amount);
          paymentSourceTotals.set(String(known.id), Money.add(paymentSourceTotals.get(String(known.id)) || 0, amount));
          return amount;
        } catch { return null; }
      });
      if (sources.some((source) => !source)
        || !sources.reduce((value, source) => Money.add(value, source), Money.init(0)).eq(amount)) return null;
    }
    return { method, amount, refund };
  });
  if (rows.some((row) => !row)) return { complete: false, reason: 'refund_row_invalid' };
  for (const [id, refunded] of paymentSourceTotals) {
    const source = paymentSources.find((entry) => String(entry.id) === id);
    if (!source || refunded.gt(source.amount)) return { complete: false, reason: 'refund_exceeds_payment_source' };
  }
  const sum = rows.reduce((value, row) => Money.add(value, row.amount), Money.init(0));
  const cash = rows.filter((row) => row.method === 'cash')
    .reduce((value, row) => Money.add(value, row.amount), Money.init(0));
  let expectedTotal;
  let expectedCash;
  try {
    expectedTotal = Money.init(record.refundTotal ?? record.refund_total);
    expectedCash = Money.init(record.cashRefundTotal ?? record.cash_refund_total);
  } catch { return { complete: false, reason: 'refund_total_invalid' }; }
  if (!sum.eq(expectedTotal) || !cash.eq(expectedCash)) return { complete: false, reason: 'refund_total_conflict' };
  if (cash.gt(0) && !(record.cashRefundMovementId || record.cash_refund_movement_id)) {
    return { complete: false, reason: 'cash_refund_movement_missing' };
  }
  const cancellationId = sale.cancellationId || sale.cancellation_id;
  const snapshotId = record.cancellationId || record.cancellation_id;
  if (cancellationId && snapshotId && String(cancellationId) !== String(snapshotId)) {
    return { complete: false, reason: 'cancellation_identity_conflict' };
  }
  return { complete: true, record, refunds: rows, refundTotal: sum, cashRefundTotal: cash };
};

const finiteQuantity = (value) => {
  const quantity = Number(value);
  return Number.isFinite(quantity) && quantity > 0 ? quantity : null;
};

/** Summarizes the durable disposition plan without treating a plan as proof of execution. */
export const summarizeCancellationDisposition = (sale = {}) => {
  const rawPlan = Array.isArray(sale.cancellationDisposition)
    ? sale.cancellationDisposition
    : (Array.isArray(sale.cancellation_disposition) ? sale.cancellation_disposition : []);
  const plan = rawPlan.map((entry) => ({
    action: normalizeCancellationAction(entry?.action),
    quantity: finiteQuantity(entry?.quantity),
    entry
  }));
  const lines = (action) => plan.filter((entry) => entry.action === action);
  const units = (entries) => entries.every((entry) => entry.quantity !== null)
    ? entries.reduce((sum, entry) => sum + entry.quantity, 0)
    : null;
  const restock = lines('RESTOCK');
  const waste = lines('WASTE');
  const noReturn = lines('NO_RETURN');
  const reversalIds = sale.inventoryReversalEventIds || sale.inventory_reversal_event_ids || [];
  const reversalStatus = String(sale.inventoryReversalStatus || sale.inventory_reversal_status || '').toLowerCase();
  const restored = sale.inventoryRestored === true || sale.inventory_restored === true || reversalStatus === 'applied';
  const restorationEvidence = (Array.isArray(reversalIds) && reversalIds.length > 0) || reversalStatus === 'applied';
  const completePlan = plan.length > 0 && plan.every((entry) => entry.action !== null);
  const allReturned = completePlan && restock.length === plan.length && restored && restorationEvidence;
  const someReturned = restock.length > 0 && restored && restorationEvidence;
  const quantityLabel = (count, amount) => `${count} ${count === 1 ? 'línea' : 'líneas'}${amount === null
    ? '' : `, ${amount} ${amount === 1 ? 'pieza' : 'piezas'}`}`;

  let inventoryText = 'Stock no devuelto';
  if (restored && restorationEvidence) {
    if (allReturned) inventoryText = `Stock devuelto completamente (${quantityLabel(restock.length, units(restock))})`;
    else if (someReturned) inventoryText = `Stock devuelto parcialmente (${quantityLabel(restock.length, units(restock))})`;
    else inventoryText = 'Stock devuelto; el detalle del plan no está disponible';
  } else if (restock.length > 0) {
    inventoryText = 'Restitución indicada, pero sin evidencia durable de aplicación';
  }

  const dispositionText = [
    restock.length ? `Restitución ${restored && restorationEvidence ? 'aplicada' : 'sin acreditar'}: ${quantityLabel(restock.length, units(restock))}` : null,
    waste.length ? `Merma: ${quantityLabel(waste.length, units(waste))}` : null,
    noReturn.length ? `Sin retorno: ${quantityLabel(noReturn.length, units(noReturn))}` : null,
    plan.length && !completePlan ? 'Plan incompleto' : null
  ].filter(Boolean).join(' · ') || 'Sin detalle de disposición';

  return { plan, restock, waste, noReturn, restored, restorationEvidence, allReturned, inventoryText, dispositionText };
};
