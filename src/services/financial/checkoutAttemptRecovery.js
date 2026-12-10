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

// Cloud preparation has independent remote, conversion and local checkout
// identities. Do not classify it as a direct cart or permit direct release.
export const cloudEcommerceFinancialKey = order => order?.ecommerceCloudAuthorityGeneration
  && order.ecommerceOrderId ? `ecommerce:${order.ecommerceOrderId}:${order.ecommerceCloudAuthorityGeneration}` : null;

export const ownsCloudEcommercePreparation = (order, handle) => Boolean(
  order?.origin === 'ecommerce' && order.checkoutDraft === true
  && order.id === `ecom-${order.ecommerceOrderId}`
  && present(order.ecommerceCloudAuthorityGeneration) && present(order.ecommerceConversionAttemptId)
  && present(order.ecommerceLicenseIdentity) && present(order.ecommerceClaimToken)
  && present(order.ecommerceCloudAuthorityDeviceRef)
  && ['cloud_preparing', 'cloud_active'].includes(order.ecommerceCloudAuthorityState)
  && present(handle?.actorKey) && order.ecommerceConversionActorIdentity === handle.actorKey
  && present(handle?.deviceRef) && order.ecommerceCloudLocalDeviceRef === handle.deviceRef
  && present(handle?.tenant?.opaqueId) && present(handle?.tenant?.databaseName)
  && order.ecommerceCloudTenantOpaqueId === handle.tenant.opaqueId
  && order.ecommerceCloudTenantDatabaseName === handle.tenant.databaseName
  && !order.ecommerceConvertedSaleId
);

export const ownsDurableCloudEcommerceCheckout = (order, attemptId, handle) => Boolean(
  ownsCloudEcommercePreparation(order, handle)
  && order.status === 'open' && order.isLockedForCheckout === true
  && order.checkoutCloudAuthorityVersion === 1
  && present(attemptId) && order.checkoutAttemptId === attemptId
  && order.ecommerceCanonicalCheckoutAttemptId === attemptId
  && order.ecommerceCheckoutLockAttemptId === order.ecommerceConversionAttemptId
  && order.ecommerceCheckoutLockActorIdentity === handle.actorKey
  && order.checkoutActorKey === handle.actorKey && order.checkoutActorGeneration === handle.generation
  && order.checkoutDeviceRef === handle.deviceRef
  && order.checkoutTenantOpaqueId === handle.tenant.opaqueId
  && order.checkoutTenantDatabaseName === handle.tenant.databaseName
  && order.ecommerceCheckoutSnapshot?.ecommerceOrderId === order.ecommerceOrderId
  && order.ecommerceCheckoutSnapshot?.ecommerceConversionKey === `ecommerce:${order.ecommerceOrderId}`
  && order.ecommerceCheckoutSnapshot?.ecommerceActorIdentity === handle.actorKey
  && order.ecommerceCheckoutSnapshot?.ecommerceLicenseIdentity === order.ecommerceLicenseIdentity
);

const matchesCloudEcommerceIntentIdentity = (order, intent, handle) => Boolean(
  ownsDurableCloudEcommerceCheckout(order, order?.checkoutAttemptId, handle)
  && present(order.ecommercePaymentConfirmedAt)
  && intent?.operationType === 'sale.cashier_inventory'
  && intent.idempotencyKey === cloudEcommerceFinancialKey(order)
  && intent.requestPayload?.sale?.id === order.id
  && intent.requestPayload?.sale?.local_sale_id === order.id
  && intent.requestPayload?.sale?.sales_channel === 'ecommerce'
  && intent.requestPayload?.sale?.ecommerce_order_id === order.ecommerceOrderId
  && intent.requestPayload?.sale?.metadata?.ecommerceConversionKey === `ecommerce:${order.ecommerceOrderId}`
  && !Object.hasOwn(intent.requestPayload?.sale?.metadata || {}, 'cloudAuthorityGeneration')
  && !intent.requestPayload?.restaurant_settlement
  && intent.originActorKey === handle.actorKey && intent.originDeviceRef === handle.deviceRef
  && intent.originTenantOpaqueId === handle.tenant.opaqueId
  && intent.originTenantDatabaseName === handle.tenant.databaseName
);

export const matchesCloudEcommerceIntent = (order, intent, handle) => Boolean(
  order?.ecommerceConversionStatus === 'processing_sale'
  && matchesCloudEcommerceIntentIdentity(order, intent, handle)
);

// This is a commercial marker, not financial closure or dispatch authority.
// It is written only after a fresh owner-scoped server read and the atomic
// SALES + FINANCIAL_INTENTS check below. Never restore it from cart storage.
export const isParkedCloudEcommerceReview = order => {
  const m = order?.checkoutEcommerceReview;
  return Boolean(m?.version === 1 && order.origin === 'ecommerce'
    && order.ecommerceCloudAuthorityState === 'cloud_active'
    && (order.isLockedForCheckout === true || (order.status === 'closed' && order.sourceMode === 'cloud_committed'))
    && present(m.parkedAt) && present(m.checkoutAttemptId)
    && m.orderId === order.id && order.id === `ecom-${order.ecommerceOrderId}`
    && m.generation === order.ecommerceCloudAuthorityGeneration && present(m.generation)
    && m.conversionAttemptId === order.ecommerceConversionAttemptId && present(m.conversionAttemptId)
    && m.checkoutAttemptId === order.checkoutAttemptId
    && m.checkoutAttemptId === order.ecommerceCanonicalCheckoutAttemptId
    && m.actorKey === order.checkoutActorKey && m.actorKey === order.ecommerceConversionActorIdentity
    && m.deviceRef === order.checkoutDeviceRef && m.deviceRef === order.ecommerceCloudLocalDeviceRef
    && m.tenantOpaqueId === order.checkoutTenantOpaqueId && m.tenantOpaqueId === order.ecommerceCloudTenantOpaqueId
    && m.tenantDatabaseName === order.checkoutTenantDatabaseName && m.tenantDatabaseName === order.ecommerceCloudTenantDatabaseName
    && present(m.actorKey) && present(m.deviceRef) && present(m.tenantOpaqueId) && present(m.tenantDatabaseName)
    && m.intentId === order.checkoutFinancialIntentId && present(m.intentId)
    && m.financialKey === order.checkoutFinancialIdempotencyKey && m.financialKey === cloudEcommerceFinancialKey(order)
    && present(m.requestHash) && m.requestHash === order.ecommerceCloudBoundRequestHash);
};

export const isCommerciallyParkedCheckout = order => isCheckoutPendingReview(order) || isParkedCloudEcommerceReview(order);
export const countCommercialOrders = orders => Array.from(orders.values()).filter(order => !isCommerciallyParkedCheckout(order)).length;
export const preferredCommercialOrderId = orders => Array.from(orders.values()).find(order => !isCommerciallyParkedCheckout(order))?.id
  || orders.keys().next().value || null;

export const canParkCloudEcommerceReview = ({ order, intent, remote, actorHandle }) => Boolean(
  matchesCloudEcommerceIntentIdentity(order, intent, actorHandle)
  && ['processing_sale', 'error'].includes(order.ecommerceConversionStatus)
  && order.ecommerceCloudAuthorityState === 'cloud_active'
  && intent.status === 'PENDING_RECEIPT' && intent.dispatchAttemptCount === 1
  && !intent.recoveryLeaseId && !intent.recoveryLeaseUntil
  && order.checkoutFinancialIntentId === intent.id
  && order.checkoutFinancialIdempotencyKey === intent.idempotencyKey
  && present(intent.requestHash) && order.ecommerceCloudBoundRequestHash === intent.requestHash
  && remote?.success === true && remote.cloudAuthorityState === 'cloud_active'
  && remote.cloudAuthorityGeneration === order.ecommerceCloudAuthorityGeneration
  && remote.orderId === order.ecommerceOrderId && remote.draftId === order.id
  && remote.reservedSaleId === order.id && remote.conversionAttemptId === order.ecommerceConversionAttemptId
  && remote.conversionKey === order.ecommerceCheckoutSnapshot.ecommerceConversionKey
  && remote.financialKey === intent.idempotencyKey && remote.requestHash === intent.requestHash
  && !remote.convertedSaleId
);

export const parkCloudEcommerceReview = async ({ db, stores, orderId, attemptId, actorHandle, remote, assertIdle, inspectOnly = false }) => {
  const denied = { success: false, code: 'ECOMMERCE_REVIEW_PARK_AUTHORITY_REQUIRED' };
  actorHandle.assertCurrent('pos');
  const sales = db.table(stores.SALES), intents = db.table(stores.FINANCIAL_INTENTS);
  return db.transaction(inspectOnly ? 'r' : 'rw', sales, intents, async () => {
    actorHandle.assertCurrent('pos');
    if (!assertIdle()) return { success: false, code: 'CHECKOUT_PROCESSING' };
    const order = await sales.get(orderId);
    if (!order || order.checkoutAttemptId !== attemptId || !order.checkoutFinancialIntentId) return denied;
    const intent = await intents.get(order.checkoutFinancialIntentId);
    actorHandle.assertCurrent('pos');
    if (!assertIdle()) return { success: false, code: 'CHECKOUT_PROCESSING' };
    if (!canParkCloudEcommerceReview({ order, intent, remote, actorHandle })) return denied;
    if (inspectOnly) return { success: true };
    if (isParkedCloudEcommerceReview(order)) return { success: true, order };
    const marker = {
      version: 1, orderId, checkoutAttemptId: attemptId,
      generation: order.ecommerceCloudAuthorityGeneration,
      conversionAttemptId: order.ecommerceConversionAttemptId,
      actorKey: actorHandle.actorKey, deviceRef: actorHandle.deviceRef,
      tenantOpaqueId: actorHandle.tenant.opaqueId, tenantDatabaseName: actorHandle.tenant.databaseName,
      intentId: intent.id, financialKey: intent.idempotencyKey, requestHash: intent.requestHash,
      parkedAt: new Date().toISOString()
    };
    if (await sales.update(orderId, { checkoutEcommerceReview: marker }) !== 1) return denied;
    actorHandle.assertCurrent('pos');
    return { success: true, order: { ...order, checkoutEcommerceReview: marker } };
  });
};

export const checkoutAttemptFields = (order, attemptId, handle, at) => {
  if (!present(attemptId)) return {};
  const fields = { checkoutAttemptId: attemptId, checkoutSaleTimestamp: null };
  if (ownsCloudEcommercePreparation(order, handle) && order.ecommerceCloudAuthorityState === 'cloud_preparing') return {
    ...fields, checkoutCloudAuthorityVersion: 1,
    ecommerceCanonicalCheckoutAttemptId: attemptId,
    ecommerceCheckoutLockAttemptId: order.ecommerceConversionAttemptId,
    ecommerceCheckoutLockActorIdentity: handle.actorKey,
    checkoutActorKey: handle.actorKey, checkoutActorGeneration: handle.generation,
    checkoutLockedAt: at, checkoutDeviceRef: handle.deviceRef,
    checkoutTenantOpaqueId: handle.tenant.opaqueId, checkoutTenantDatabaseName: handle.tenant.databaseName,
    checkoutFinancialIntentId: null, checkoutFinancialIdempotencyKey: null, checkoutParkedAttemptId: null
  };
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
  checkoutSaleTimestamp: null, checkoutActorKey: null, checkoutActorGeneration: null, checkoutCloudAuthorityVersion: null,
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

// Called only by the dedicated FIN01 allocator in the SALES + FINANCIAL_INTENTS
// transaction. Generic allocation remains strictly direct.
export const bindCloudEcommerceFinancialIntent = async ({ sales, intent, binding, actorHandle }) => {
  actorHandle.assertCurrent('pos');
  const order = await sales.get(binding.orderId);
  if (!matchesCloudEcommerceIntent(order, intent, actorHandle)
    || binding.attemptId !== order.checkoutAttemptId
    || order.ecommerceCloudAuthorityState !== 'cloud_preparing'
    || order.checkoutFinancialIntentId || order.checkoutFinancialIdempotencyKey) {
    throw new Error('CHECKOUT_FINANCIAL_BINDING_STALE');
  }
  await sales.update(binding.orderId, {
    checkoutFinancialIntentId: intent.id,
    checkoutFinancialIdempotencyKey: intent.idempotencyKey
  });
  actorHandle.assertCurrent('pos');
};
