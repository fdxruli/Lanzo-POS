import { db, STORES } from '../db/dexie';
import { isDirectCheckoutDraft, ownsDurableCheckout } from './checkoutAttemptRecovery';
import { isCheckoutSaleIntent } from './checkoutLease';

export const CHECKOUT_PROJECTION_DEFERRED_PREFIX = 'CHECKOUT_PROJECTION_DEFERRED_';
export const CHECKOUT_PROJECTION_DEFERRED_ACTIVE_ORDER = `${CHECKOUT_PROJECTION_DEFERRED_PREFIX}ACTIVE_ORDER`;
export const CHECKOUT_PROJECTION_DEFERRED_STORAGE = `${CHECKOUT_PROJECTION_DEFERRED_PREFIX}STORAGE_UNAVAILABLE`;

const operationalAdmissionGuards = new Set();

export const registerCheckoutProjectionAdmissionGuard = guard => {
  if (!guard || typeof guard.capture !== 'function' || typeof guard.isCurrent !== 'function') {
    throw new Error('CHECKOUT_PROJECTION_GUARD_INVALID');
  }
  operationalAdmissionGuards.add(guard);
  return () => operationalAdmissionGuards.delete(guard);
};

const captureOperationalAdmissions = (intent, actorHandle) => Array.from(operationalAdmissionGuards, guard => ({
  guard,
  token: guard.capture({ intent, actorHandle })
})).filter(entry => entry.token !== null && entry.token !== undefined);

const assertOperationalAdmissions = admissions => {
  for (const { guard, token } of admissions) {
    if (guard.isCurrent(token) === false) {
      throw Object.assign(new Error(CHECKOUT_PROJECTION_DEFERRED_ACTIVE_ORDER), {
        code: CHECKOUT_PROJECTION_DEFERRED_ACTIVE_ORDER
      });
    }
  }
};

const isSameCheckoutContext = (order, actorHandle) => (
  order?.checkoutActorKey === actorHandle?.actorKey
  && order?.checkoutDeviceRef === actorHandle?.deviceRef
  && order?.checkoutTenantOpaqueId === actorHandle?.tenant?.opaqueId
  && order?.checkoutTenantDatabaseName === actorHandle?.tenant?.databaseName
);

const isOtherActiveCheckout = (order, currentOrderId, actorHandle) => (
  order?.id !== currentOrderId
  && order?.status === 'open'
  && order?.isLockedForCheckout === true
  && typeof order?.checkoutAttemptId === 'string'
  && order.checkoutAttemptId.length > 0
  && order.checkoutParkedAttemptId !== order.checkoutAttemptId
  && (order.checkoutRecoveryVersion === 1 || isDirectCheckoutDraft(order))
  && isSameCheckoutContext(order, actorHandle)
);

// A live, unparked SALES checkout lock is the existing durable signal that a
// second payment presentation owns a different draft. Read only open sales and
// stop at the first matching lock; historical and unrelated actor/device rows
// do not participate in this admission check.
export const runCheckoutProjectionWithAdmission = async ({
  intent,
  actorHandle,
  project,
  projectionArgs,
  projectionLease = null
} = {}) => {
  if (typeof project !== 'function') return undefined;
  if (!isCheckoutSaleIntent(intent)) return project(projectionArgs);
  // Ecommerce and legacy/non-checkout sale intents do not carry the durable
  // local direct-checkout identity that lockOrderForCheckout serializes.
  const localSaleId = intent?.requestPayload?.sale?.local_sale_id;
  if (intent?.requestPayload?.sale?.metadata?.ecommerceConversionKey
      || intent?.canonicalRequest?.sale?.metadata?.ecommerceConversionKey
      || localSaleId === null || localSaleId === undefined) return project(projectionArgs);
  actorHandle?.assertCurrent?.('pos');
  const currentOrderId = intent?.requestPayload?.sale?.local_sale_id;
  if (typeof currentOrderId !== 'string' || !currentOrderId.trim()
      || !actorHandle?.actorKey || !actorHandle?.deviceRef
      || !actorHandle?.tenant?.opaqueId || !actorHandle?.tenant?.databaseName) {
    throw Object.assign(new Error(CHECKOUT_PROJECTION_DEFERRED_STORAGE), {
      code: CHECKOUT_PROJECTION_DEFERRED_STORAGE
    });
  }

  // The durable SALES transaction below serializes cross-window lock writes.
  // A mounted POS also supplies an in-memory operational fence so a checkout
  // action that has started but has not committed its durable lock cannot race
  // a receipt projection in this window.
  const operationalAdmissions = captureOperationalAdmissions(intent, actorHandle);
  assertOperationalAdmissions(operationalAdmissions);

  const leaseLost = () => Object.assign(new Error('FINANCIAL_RECOVERY_LEASE_LOST'), {
    code: 'FINANCIAL_RECOVERY_LEASE_LOST'
  });
  const assertLeaseInTransaction = async transaction => {
    if (typeof projectionLease?.assertIntentCurrent !== 'function'
        || projectionLease.intentId !== intent.id
        || projectionLease.orderId !== currentOrderId) throw leaseLost();
    const durableIntent = await transaction.table(STORES.FINANCIAL_INTENTS).get(intent.id);
    projectionLease.assertIntentCurrent(durableIntent);
    actorHandle.assertCurrent('pos');
    return durableIntent;
  };
  const assertProjectionAdmissionCurrent = (order, durableIntent) => {
    projectionLease.assertIntentCurrent(durableIntent);
    actorHandle.assertCurrent('pos');
    assertOperationalAdmissions(operationalAdmissions);
    if (projectionLease.assertOrderCurrent(order, durableIntent) !== true) throw leaseLost();
  };
  const isBoundOrder = (order, durableIntent) => {
    const sameOwner = order?.checkoutActorKey === actorHandle.actorKey
      && order?.checkoutDeviceRef === actorHandle.deviceRef
      && order?.checkoutTenantOpaqueId === actorHandle.tenant?.opaqueId
      && order?.checkoutTenantDatabaseName === actorHandle.tenant?.databaseName;
    const sameFinancialBinding = order?.id === currentOrderId
      && order?.checkoutFinancialIntentId === durableIntent?.id
      && order?.checkoutFinancialIdempotencyKey === durableIntent?.idempotencyKey
      && order?.checkoutActorGeneration === durableIntent?.originActorGeneration
      && typeof order?.checkoutAttemptId === 'string' && order.checkoutAttemptId.length > 0
      && sameOwner;
    // A parked review still owns this same durable checkout and can receive
    // its already-confirmed receipt projection. Parking blocks a new payment;
    // it must not strand the original receipt after its exact lease is held.
    const durablyOwned = ownsDurableCheckout(order, order?.checkoutAttemptId, actorHandle);
    const committed = order?.status === 'closed'
      && order?.sourceMode === 'cloud_committed'
      && order?.cloudSaleId === durableIntent?.responsePayload?.sale?.id;
    return sameFinancialBinding && (durablyOwned || committed);
  };
  projectionLease.assertOrderCurrent = (order, durableIntent) => isBoundOrder(order, durableIntent);

  let projectionStarted = false;
  let admission;
  try {
    const sales = db.table(STORES.SALES);
    // Keep the SALES write lock for the whole local projection. Checkout
    // admission also writes SALES, so IndexedDB serializes the two operations:
    // either the projection finishes before another payment presentation can
    // acquire its durable lock, or this cursor sees that lock and defers.
    // The additional stores are the complete local projection scope used by
    // applySalesFinancialResponseProjection and its nested repository writes.
    admission = await db.transaction('rw', [
      sales,
      db.table(STORES.TRANSACTION_LOG),
      db.table(STORES.SYNC_CACHE),
      db.table(STORES.FINANCIAL_INTENTS)
    ], async transaction => {
      const transactionSales = transaction.table(STORES.SALES);
      const durableIntent = await assertLeaseInTransaction(transaction);
      const currentOrder = await transactionSales.get(currentOrderId);
      actorHandle.assertCurrent('pos');
      assertOperationalAdmissions(operationalAdmissions);
      const requestSale = intent?.requestPayload?.sale || intent?.canonicalRequest?.sale || {};
      const directEvidence = currentOrder
        ? currentOrder.checkoutRecoveryVersion === 1 || isDirectCheckoutDraft(currentOrder)
          || currentOrder.isLockedForCheckout === true || Boolean(currentOrder.checkoutAttemptId
            || currentOrder.checkoutFinancialIntentId || currentOrder.checkoutFinancialIdempotencyKey)
        : requestSale.checkoutRecoveryVersion === 1 || isDirectCheckoutDraft(requestSale)
          || requestSale.isLockedForCheckout === true || Boolean(requestSale.checkoutAttemptId
            || requestSale.checkoutFinancialIntentId || requestSale.checkoutFinancialIdempotencyKey);
      // Legacy and non-checkout sale projections never carried this direct
      // checkout identity. Preserve their existing projection contract while
      // keeping every row with a durable checkout marker behind the lease.
      if (!directEvidence) return { admitted: false, directEvidence: false };
      if (!currentOrder || !isBoundOrder(currentOrder, durableIntent)) {
        throw Object.assign(new Error(CHECKOUT_PROJECTION_DEFERRED_STORAGE), {
          code: CHECKOUT_PROJECTION_DEFERRED_STORAGE
        });
      }
      if (projectionLease.assertOrderCurrent(currentOrder, durableIntent) !== true) throw leaseLost();
      let found = false;
      await transactionSales.where('status').equals('open').each(order => {
        if (isOtherActiveCheckout(order, currentOrderId, actorHandle)) {
          found = true;
          return false;
        }
        return undefined;
      });
      actorHandle.assertCurrent('pos');
      assertOperationalAdmissions(operationalAdmissions);
      if (found) {
        throw Object.assign(new Error(CHECKOUT_PROJECTION_DEFERRED_ACTIVE_ORDER), {
          code: CHECKOUT_PROJECTION_DEFERRED_ACTIVE_ORDER
        });
      }
      // An IndexedDB readwrite transaction may not take an exclusive lock
      // until its first write. Persisting the exact current snapshot unchanged
      // makes the admission read and the nested projection indivisible with
      // respect to lockOrderForCheckout's SALES write transaction.
      await transactionSales.put(currentOrder);
      await assertLeaseInTransaction(transaction);
      const orderBeforeProjection = await transactionSales.get(currentOrderId);
      assertProjectionAdmissionCurrent(orderBeforeProjection, durableIntent);
      projectionStarted = true;
      const result = await project({ ...(projectionArgs || {}), projectionLease });
      await assertLeaseInTransaction(transaction);
      const orderBeforeCommit = await transactionSales.get(currentOrderId);
      assertProjectionAdmissionCurrent(orderBeforeCommit, durableIntent);
      return { admitted: true, result };
    });
  } catch (error) {
    if (String(error?.code || '').startsWith('ACTOR_')) throw error;
    if (String(error?.code || '').startsWith('FINANCIAL_RECOVERY_LEASE_')) throw error;
    if (String(error?.code || '').startsWith(CHECKOUT_PROJECTION_DEFERRED_PREFIX)) throw error;
    if (projectionStarted) throw error;
    throw Object.assign(new Error(CHECKOUT_PROJECTION_DEFERRED_STORAGE), {
      code: CHECKOUT_PROJECTION_DEFERRED_STORAGE
    });
  }
  if (!admission?.admitted) {
    actorHandle?.assertCurrent?.('pos');
    return admission?.directEvidence === false
      ? project(projectionArgs)
      : project({ ...(projectionArgs || {}), projectionLease });
  }
  return admission.result;
};
