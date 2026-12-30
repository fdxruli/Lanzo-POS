import { Money } from '../../utils/moneyMath';
import { normalizeRestaurantSplitPaymentMethod } from '../sales/paymentMethodContract';

const positiveMoney = (value) => {
  const amount = Money.init(value);
  return amount.gt(0) && amount.eq(amount.round(2));
};

export const buildShadowCollectionEvidence = async ({
  sale, refunds, original, dependency, ledger, cashMovements
}) => {
  const invalid = () => Object.assign(new Error(
    'La réplica Shadow requiere conciliar las referencias de los abonos antes de confirmar la devolución.'
  ), { code: 'SHADOW_CANCELLATION_REQUIRES_RECONCILIATION' });
  if (refunds.length === 0) return [];

  const initialAmount = original.result.sale.amount_paid;
  const totalRefund = refunds.reduce((sum, refund) => Money.add(sum, refund.amount), Money.init(0));
  const ids = new Set(refunds.flatMap(refund => refund.sourcePayments
    .filter(source => source.source === 'customer_payment').map(source => source.paymentId)));
  if (ids.size === 0) {
    if (initialAmount === null || initialAmount === undefined || totalRefund.gt(initialAmount)
      || refunds.some(refund => Money.init(refund.amount).gt(refund.sourcePayments
        .reduce((sum, source) => Money.add(sum, source.amount), Money.init(0))))) throw invalid();
    return [];
  }

  if (dependency?.collection_evidence_version !== 1 || !sale.customerId
    || sale.customerId !== original.payload.sale.customer_id
    || sale.cancellationFinancials || initialAmount === null || initialAmount === undefined
    || !Array.isArray(original.payload.payments)) throw invalid();

  if (ids.size > 500) throw invalid();
  const evidence = [];
  for (const assignmentId of [...ids].sort()) {
    const matches = (sale.paymentCollections || []).filter(row => row.id === assignmentId);
    const collection = matches[0];
    if (matches.length !== 1 || !collection.paymentId || assignmentId !== `${collection.paymentId}:${sale.id}`) throw invalid();

    const entry = await ledger.get(collection.paymentId);
    const method = normalizeRestaurantSplitPaymentMethod(collection.method);
    if (!entry || entry.id !== collection.paymentId || entry.type !== 'PAYMENT' || entry.customerId !== sale.customerId
      || [entry.sourceMode, entry.source_mode, entry.financialSource].some(mode => ['cloud', 'cloud_committed'].includes(mode))
      || entry.reversedAt || entry.reversedBy || entry.status === 'reversed'
      || !Array.isArray(entry.allocations) || !['cash', 'card', 'transfer'].includes(method)
      || method !== normalizeRestaurantSplitPaymentMethod(entry.paymentMethod)
      || entry.timestamp !== collection.timestamp || !positiveMoney(collection.amount)) throw invalid();

    const total = Money.init(entry.amount).neg();
    const sales = new Set();
    let allocated = Money.init(0);
    for (const assignment of entry.allocations) {
      if (!assignment.saleId || sales.has(assignment.saleId) || !positiveMoney(assignment.amountApplied)) throw invalid();
      sales.add(assignment.saleId);
      allocated = allocated.plus(assignment.amountApplied);
      if (assignment.saleId === sale.id && !Money.init(assignment.amountApplied).eq(collection.amount)) throw invalid();
    }

    if (!sales.has(sale.id) || !positiveMoney(total) || allocated.gt(total)
      || (entry.cashSessionId || null) !== (collection.cashSessionId || null)
      || (entry.cashMovementId || null) !== (collection.cashMovementId || null)) throw invalid();

    if (method === 'cash') {
      if (!entry.cashMovementId || !entry.cashSessionId) throw invalid();
      const movement = await cashMovements.get(entry.cashMovementId);
      if (!movement || movement.tipo !== 'entrada' || movement.caja_id !== entry.cashSessionId
        || !Money.init(movement.monto).eq(total)
        || movement.referenceId !== entry.id || movement.customerId !== sale.customerId) throw invalid();
    } else if (entry.cashMovementId || entry.cashSessionId) throw invalid();

    evidence.push({
      assignment_id: assignmentId,
      payment_id: entry.id,
      sale_id: sale.id,
      customer_id: sale.customerId,
      method,
      amount: Money.toExactString(collection.amount),
      payment_total: Money.toExactString(total),
      cash_session_id: entry.cashSessionId || null,
      cash_movement_id: entry.cashMovementId || null
    });
  }

  const initialByMethod = new Map();
  for (const payment of original.payload.payments) {
    const { method } = payment;
    if (['cash', 'card', 'transfer'].includes(method)) {
      initialByMethod.set(method, Money.add(initialByMethod.get(method) || 0, payment.amount));
    }
  }
  const initialTender = [...initialByMethod.values()].reduce((sum, amount) => sum.plus(amount), Money.init(0));
  const subsequent = evidence.reduce((sum, row) => sum.plus(row.amount), Money.init(0));
  if (initialTender.gt(initialAmount) || totalRefund.gt(initialTender.plus(subsequent))
    || Money.init(initialAmount).plus(subsequent).gt(original.result.sale.total)
    || refunds.some(refund => Money.init(refund.amount).gt(evidence
      .filter(row => row.method === refund.method)
      .reduce((sum, row) => sum.plus(row.amount), initialByMethod.get(refund.method) || Money.init(0))))) throw invalid();
  return evidence;
};
