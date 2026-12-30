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
  projectionArgs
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
      const currentOrder = await transactionSales.get(currentOrderId);
      actorHandle.assertCurrent('pos');
      assertOperationalAdmissions(operationalAdmissions);
      if (!currentOrder) return { admitted: false };
      // The sale service also projects local ids that are not direct POS
      // checkouts. Only a durable active checkout lock needs cross-window
      // admission; unrelated sale projections retain their existing path.
      const activeDirectCheckout = currentOrder.status === 'open'
        && currentOrder.isLockedForCheckout === true;
      if (!activeDirectCheckout) return { admitted: false };
      if (!ownsDurableCheckout(currentOrder, currentOrder.checkoutAttemptId, actorHandle)
          || (currentOrder.checkoutFinancialIntentId
            && currentOrder.checkoutFinancialIntentId !== intent.id)
          || (currentOrder.checkoutFinancialIdempotencyKey
            && currentOrder.checkoutFinancialIdempotencyKey !== intent.idempotencyKey)) {
        throw Object.assign(new Error(CHECKOUT_PROJECTION_DEFERRED_STORAGE), {
          code: CHECKOUT_PROJECTION_DEFERRED_STORAGE
        });
      }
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
      projectionStarted = true;
      const result = await project(projectionArgs);
      actorHandle.assertCurrent('pos');
      assertOperationalAdmissions(operationalAdmissions);
      return { admitted: true, result };
    });
  } catch (error) {
    if (String(error?.code || '').startsWith('ACTOR_')) throw error;
    if (String(error?.code || '').startsWith(CHECKOUT_PROJECTION_DEFERRED_PREFIX)) throw error;
    if (projectionStarted) throw error;
    throw Object.assign(new Error(CHECKOUT_PROJECTION_DEFERRED_STORAGE), {
      code: CHECKOUT_PROJECTION_DEFERRED_STORAGE
    });
  }
  if (!admission?.admitted) {
    actorHandle?.assertCurrent?.('pos');
    return project(projectionArgs);
  }
  return admission.result;
};
