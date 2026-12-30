import { actorRuntimeController } from '../auth/actorRuntimeController';
import { bindActorTransaction } from '../auth/bindActorTransaction';
import { db, STORES } from '../db/dexie';
import { getTenantRuntimeReadiness } from '../db/tenantRuntimeRouter';
import { customerCreditLocalRepository } from './customerCreditLocalRepository';
import { Money } from '../../utils/moneyMath';

const PREFIX = 'local-payment-confirmation:v1:';
const keyFor = customerId => PREFIX + customerId;
const ledgerIdFor = requestId => 'ldg:local-payment:' + requestId;
const isCashPaymentMethod = paymentMethod => ['efectivo', 'cash'].includes(
  String(paymentMethod || '').trim().toLowerCase()
);
const pendingFailure = {
  success: false,
  code: 'CUSTOMER_PAYMENT_RESULT_PENDING',
  message: 'Verifica el resultado del abono original antes de registrar otro pago.'
};

export async function getLocalPaymentScope(actorHandle) {
  const tenant = getTenantRuntimeReadiness();
  const actorGeneration = actorRuntimeController.getState().generation;
  const device = actorHandle?.deviceRef || await (await import('../cash/cashStation')).getLocalStationKey();
  const assertCurrent = () => {
    actorHandle?.assertCurrent('customer_payments');
    const current = getTenantRuntimeReadiness();
    if ((!actorHandle && actorGeneration !== actorRuntimeController.getState().generation)
      || !tenant.ready || !current.ready
      || current.runtime?.opaqueId !== tenant.runtime?.opaqueId
      || current.runtime?.generation !== tenant.runtime?.generation) {
      throw new Error('CUSTOMER_PAYMENT_CONTEXT_CHANGED');
    }
  };
  assertCurrent();
  return {
    actorHandle,
    assertCurrent,
    owner: JSON.stringify([tenant.runtime?.opaqueId, actorHandle?.actorKey || 'local-admin', device])
  };
}

const withConfirmation = (scope, stores, operation) => {
  scope.assertCurrent();
  return db.transaction('rw', [STORES.SYNC_CACHE, ...stores], async tx => {
    bindActorTransaction(tx, scope.actorHandle);
    scope.assertCurrent();
    const result = await operation(tx.table(STORES.SYNC_CACHE), tx);
    scope.assertCurrent();
    return result;
  });
};

const verifiedLedgerEntry = (entry, row, scope) => {
  if (!entry || !row?.payload || row.key !== keyFor(row.payload.customerId)
    || entry.id !== ledgerIdFor(row.requestId)
    || entry.type !== 'PAYMENT' || entry.customerId !== row.payload.customerId) return false;

  try {
    const payload = row.payload;
    const request = entry.localPaymentRequest;
    const amount = Money.toExactString(Money.init(payload.amount));
    const expectedAllocations = (payload.allocations || []).map(allocation => [
      allocation.saleId, Money.toExactString(Money.init(allocation.amountApplied))
    ]);
    return Boolean(request)
      && request.actorKey === (scope.actorHandle?.actorKey || null)
      && request.customerId === payload.customerId
      && request.amount === amount
      && request.paymentMethod === payload.paymentMethod
      && request.cajaId === (isCashPaymentMethod(payload.paymentMethod) ? payload.cashSessionId : null)
      && request.note === (payload.note || '')
      && JSON.stringify(request.allocations) === JSON.stringify(expectedAllocations)
      && Money.toExactString(Money.init(entry.amount)) === Money.toExactString(Money.multiply(amount, -1))
      && entry.localPaymentDebtAfter !== null && entry.localPaymentDebtAfter !== undefined
      && Money.toExactString(Money.init(entry.localPaymentDebtAfter)) === entry.localPaymentDebtAfter;
  } catch {
    return false;
  }
};

const releaseVerifiedPayment = async (cache, ledger, scope, customerId, row) => {
  if (row?.owner !== scope.owner || row.payload?.customerId !== customerId) return false;
  const entry = await ledger.get(ledgerIdFor(row.requestId));
  if (!verifiedLedgerEntry(entry, row, scope)) return false;
  await cache.delete(keyFor(customerId));
  return true;
};

export async function confirmLocalPayment(scope, payload) {
  const key = keyFor(payload.customerId);
  const requestId = await withConfirmation(scope, [], async cache => {
    if (await cache.get(key)) return null;
    const requestId = crypto.randomUUID();
    await cache.add({ key, owner: scope.owner, requestId, payload });
    return requestId;
  });
  if (!requestId) return pendingFailure;

  let result;
  try {
    result = await withConfirmation(scope, [
      STORES.CUSTOMERS, STORES.CUSTOMER_LEDGER, STORES.CAJAS, STORES.MOVIMIENTOS_CAJA, STORES.SALES
    ], async cache => {
      const row = await cache.get(key);
      if (row?.requestId !== requestId || row.sealed) return pendingFailure;
      const { customerId, amount, paymentMethod, cashSessionId, note, allocations } = row.payload;
      const result = await customerCreditLocalRepository.processPayment(
        customerId, amount, paymentMethod, cashSessionId, note, allocations, scope.actorHandle, { requestId }
      );
      return { ...result, requestId };
    });
  } catch {
    return pendingFailure;
  }

  if (result?.success !== true) return result;
  let confirmationCleared = false;
  try {
    confirmationCleared = await acknowledgeLocalPayment(scope, payload.customerId, requestId);
  } catch {
    // The payment is already committed. Keep the marker so recovery can verify
    // the exact ledger entry without risking another payment.
  }
  return { ...result, confirmationCleared };
}

export async function listLocalPaymentConfirmations(scope) {
  return withConfirmation(scope, [STORES.CUSTOMER_LEDGER], async (cache, tx) => {
    const rows = await cache.where('key').startsWith(PREFIX).toArray();
    const ledger = tx.table(STORES.CUSTOMER_LEDGER);
    const pending = [];
    for (const row of rows) {
      if (row.owner === scope.owner) {
        const released = await releaseVerifiedPayment(cache, ledger, scope, row.payload?.customerId, row);
        if (!released) pending.push(row);
      } else {
        pending.push(row);
      }
    }
    return pending.map(row => row.payload?.customerId).filter(Boolean);
  });
}

export async function getLocalPaymentConfirmation(scope, customerId) {
  return withConfirmation(scope, [STORES.CUSTOMER_LEDGER], async (cache, tx) => {
    const row = await cache.get(keyFor(customerId));
    if (row?.owner === scope.owner
      && await releaseVerifiedPayment(cache, tx.table(STORES.CUSTOMER_LEDGER), scope, customerId, row)) return null;
    return localPaymentConfirmationView(row, scope);
  });
}

const localPaymentConfirmationView = (row, scope) => {
  if (!row) return null;
  if (row.owner !== scope.owner) return { blocked: true, canRecover: false };
  return {
    local: true, intentId: row.requestId, amount: row.payload.amount,
    cashSessionId: row.payload.cashSessionId, canRecover: true
  };
}

export function recoverLocalPayment(scope, customerId, requestId) {
  return withConfirmation(scope, [STORES.CUSTOMER_LEDGER], async (cache, tx) => {
    const key = keyFor(customerId);
    const row = await cache.get(key);
    if (!row || row.owner !== scope.owner || row.requestId !== requestId) return pendingFailure;
    const entry = await tx.table(STORES.CUSTOMER_LEDGER).get(ledgerIdFor(requestId));
    if (entry && !verifiedLedgerEntry(entry, row, scope)) return pendingFailure;
    // Seal the attempt under the same locks as the writer before reporting that
    // it never applied. A suspended tab can no longer start its financial effect.
    await cache.update(key, { sealed: true });
    await cache.delete(key);
    return {
      success: true, requestId, duplicate: Boolean(entry),
      applied: Boolean(entry), ledgerId: entry?.id, newDebt: entry?.localPaymentDebtAfter
    };
  });
}

export function acknowledgeLocalPayment(scope, customerId, requestId) {
  return withConfirmation(scope, [STORES.CUSTOMER_LEDGER], async (cache, tx) => {
    const key = keyFor(customerId);
    const row = await cache.get(key);
    if (!row || row.owner !== scope.owner || row.requestId !== requestId) return false;
    return releaseVerifiedPayment(cache, tx.table(STORES.CUSTOMER_LEDGER), scope, customerId, row);
  });
}
