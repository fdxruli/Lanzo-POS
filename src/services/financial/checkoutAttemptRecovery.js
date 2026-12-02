import { isCashierRollbackCode } from './checkoutRollbackEvidence';

// Checkout recovery coordinates the existing local order and FIN01 stores.
export const CHECKOUT_RECOVERY_VERSION = 1;
export const CHECKOUT_PROJECTION_APPLIED_EVENT = 'lanzo:checkout-projection-applied';
const saleTypes = ['sale.cashier', 'sale.cashier_inventory', 'sale.credit'];
export const isCheckoutSaleIntent = intent => saleTypes.includes(intent?.operationType);
const present = value => typeof value === 'string' && value.trim().length > 0;

export const isDirectCheckoutDraft = order => Boolean(order
  && (order.checkoutDraft === true || order.isSaved === false)
  && !order.tableData && order.orderType !== 'table'
  && order.origin !== 'ecommerce' && !order.ecommerceOrderId && !order.ecommerce_order_id
  && !order.cloudRestaurantOrderUpdatedAt && !order.restaurantCloudExpectedVersion
  && !order.cloudRestaurantOrderServerVersion && !order.restaurantOrderId
  && !order.cloudRestaurantOrderId && !order.restaurantCloudHydrated
  && order.reservationAuthority !== 'cloud'
  && !(order.items || []).some(item => item?.inventoryReservation?.source === 'table'));

// Only the verified, dispatched direct checkout can vacate a cart slot.
export const isCheckoutPendingReview = order => Boolean(
  order?.isLockedForCheckout === true && isDirectCheckoutDraft(order)
  && present(order.checkoutAttemptId) && order.checkoutParkedAttemptId === order.checkoutAttemptId
  && present(order.checkoutFinancialIntentId) && present(order.checkoutFinancialIdempotencyKey)
);

export const checkoutAttemptFields = (order, attemptId, handle, at) => {
  if (!present(attemptId)) return {};
  const fields = { checkoutAttemptId: attemptId, checkoutSaleTimestamp: null };
  if (!handle || !present(handle.actorKey) || !present(handle.deviceRef)
      || !present(handle.tenant?.opaqueId) || !present(handle.tenant?.databaseName)
      || !isDirectCheckoutDraft(order)) return fields;
  return {
    ...fields, checkoutRecoveryVersion: CHECKOUT_RECOVERY_VERSION,
    checkoutActorKey: handle.actorKey, checkoutActorGeneration: handle.generation,
    checkoutLockedAt: at, checkoutDeviceRef: handle.deviceRef,
    checkoutTenantOpaqueId: handle.tenant.opaqueId,
    checkoutTenantDatabaseName: handle.tenant.databaseName,
    checkoutFinancialIntentId: null, checkoutFinancialIdempotencyKey: null, checkoutParkedAttemptId: null
  };
};

export const clearedCheckoutAttempt = Object.freeze({
  isLockedForCheckout: false, lockedAt: null, checkoutAttemptId: null,
  checkoutSaleTimestamp: null, checkoutActorKey: null, checkoutActorGeneration: null,
  checkoutLockedAt: null, checkoutRecoveryVersion: null, checkoutDeviceRef: null,
  checkoutTenantOpaqueId: null, checkoutTenantDatabaseName: null,
  checkoutFinancialIntentId: null, checkoutFinancialIdempotencyKey: null, checkoutParkedAttemptId: null
});

export const ownsDurableCheckout = (order, attemptId, handle) => Boolean(
  order?.status === 'open' && order.isLockedForCheckout === true
  && order.checkoutRecoveryVersion === CHECKOUT_RECOVERY_VERSION
  && present(attemptId) && order.checkoutAttemptId === attemptId
  && present(handle?.actorKey) && order.checkoutActorKey === handle.actorKey
  && present(handle?.deviceRef) && order.checkoutDeviceRef === handle.deviceRef
  && order.checkoutTenantOpaqueId === handle.tenant?.opaqueId
  && order.checkoutTenantDatabaseName === handle.tenant?.databaseName
  && isDirectCheckoutDraft(order)
);

// Aborted rows retain their original key as evidence. Only terminal rows
// produced by the atomic checkout release can be ignored for a later attempt.
export const isReleasedCheckoutIntent = intent => intent?.status === 'ABORTED' && (
  (intent.lastRecoveryCode === 'FINANCIAL_CHECKOUT_RELEASED_UNSENT'
    && intent.lastReceiptStatus === 'NOT_DISPATCHED' && intent.dispatchAttemptCount === 0)
  || (intent.lastRecoveryCode === 'FINANCIAL_CHECKOUT_RELEASED_REJECTED'
    && intent.lastReceiptStatus === 'SERVER_ROLLBACK'
    && isCashierRollbackCode(intent.lastProtocolCode) && intent.dispatchAttemptCount === 1)
);

export const checkoutIntentsForOrder = (table, orderId) => table
  .where('operationType').anyOf(saleTypes)
  .filter(intent => intent.requestPayload?.sale?.local_sale_id === orderId && !isReleasedCheckoutIntent(intent))
  .toArray();

// Same SALES + FINANCIAL_INTENTS transaction as the allocator. If this
// wins, a late allocator must reject the old attempt; a late Local sale
// must reject the old checkoutAttemptId in the existing sale transaction.
export const releaseCheckoutWithoutIntent = async ({ db, stores, orderId, attemptId, actorHandle }) => {
  actorHandle.assertCurrent('pos');
  const sales = db.table(stores.SALES);
  const intents = db.table(stores.FINANCIAL_INTENTS);
  return db.transaction('rw', sales, intents, async () => {
    actorHandle.assertCurrent('pos');
    const order = await sales.get(orderId);
    if (!ownsDurableCheckout(order, attemptId, actorHandle)) return { outcome: 'unresolved' };
    if (order.checkoutFinancialIntentId || order.checkoutFinancialIdempotencyKey) return { outcome: 'pending' };
    if ((await checkoutIntentsForOrder(intents, orderId)).length) return { outcome: 'pending' };
    actorHandle.assertCurrent('pos');
    await sales.update(orderId, clearedCheckoutAttempt);
    actorHandle.assertCurrent('pos');
    return { outcome: 'released' };
  });
};

// Must run inside the transaction that inserts the durable FIN01 intent.
export const bindCheckoutFinancialIntent = async ({ sales, intent, binding, actorHandle }) => {
  actorHandle.assertCurrent('pos');
  const order = await sales.get(binding.orderId);
  if (!ownsDurableCheckout(order, binding.attemptId, actorHandle)
      || intent.requestPayload?.sale?.local_sale_id !== binding.orderId
      || order.checkoutFinancialIntentId || order.checkoutFinancialIdempotencyKey) {
    throw new Error('CHECKOUT_FINANCIAL_BINDING_STALE');
  }
  await sales.update(binding.orderId, {
    checkoutFinancialIntentId: intent.id,
    checkoutFinancialIdempotencyKey: intent.idempotencyKey
  });
  actorHandle.assertCurrent('pos');
};
