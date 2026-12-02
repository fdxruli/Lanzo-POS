import { actorRuntimeController } from '../auth/actorRuntimeController';
import { bindActorTransaction } from '../auth/bindActorTransaction';
import { db, STORES } from '../db/dexie';
import { getTenantRuntimeReadiness } from '../db/tenantRuntimeRouter';
import { customerCreditLocalRepository } from './customerCreditLocalRepository';

const PREFIX = 'local-payment-confirmation:v1:';
const keyFor = customerId => PREFIX + customerId;
const ledgerIdFor = requestId => 'ldg:local-payment:' + requestId;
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

export async function confirmLocalPayment(scope, payload) {
  const key = keyFor(payload.customerId);
  const requestId = await withConfirmation(scope, [], async cache => {
    if (await cache.get(key)) return null;
    const requestId = crypto.randomUUID();
    await cache.add({ key, owner: scope.owner, requestId, payload });
    return requestId;
  });
  if (!requestId) return pendingFailure;

  try {
    return await withConfirmation(scope, [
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
}

export async function listLocalPaymentConfirmations(scope) {
  scope.assertCurrent();
  const rows = await db.table(STORES.SYNC_CACHE).where('key').startsWith(PREFIX).toArray();
  scope.assertCurrent();
  return rows.map(row => row.payload.customerId);
}

export async function getLocalPaymentConfirmation(scope, customerId) {
  scope.assertCurrent();
  const row = await db.table(STORES.SYNC_CACHE).get(keyFor(customerId));
  scope.assertCurrent();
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
    // Seal the attempt under the same locks as the writer before reporting that
    // it never applied. A suspended tab can no longer start its financial effect.
    await cache.update(key, { sealed: true });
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
    if (!row || row.owner !== scope.owner || row.requestId !== requestId) return;
    if (row.sealed || await tx.table(STORES.CUSTOMER_LEDGER).get(ledgerIdFor(requestId))) {
      await cache.delete(key);
    }
  });
}
