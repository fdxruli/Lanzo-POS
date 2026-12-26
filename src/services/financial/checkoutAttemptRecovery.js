import { isCashierRollbackCode } from './checkoutRollbackEvidence';

// Checkout recovery coordinates the existing local order and FIN01 stores.
export const CHECKOUT_RECOVERY_VERSION = 1;
export const CHECKOUT_PROJECTION_APPLIED_EVENT = 'lanzo:checkout-projection-applied';
const saleTypes = ['sale.cashier', 'sale.cashier_inventory', 'sale.credit'];
export const isCheckoutSaleIntent = intent => saleTypes.includes(intent?.operationType);
const present = value => typeof value === 'string' && value.trim().length > 0;
const samePresent = (value, ...references) => present(value) && references.every(reference => reference === value);

export const isDirectCheckoutDraft = order => Boolean(order
  && (order.checkoutDraft === true || order.isSaved === false)
  && !order.tableData && order.orderType !== 'table'
  && order.origin !== 'ecommerce' && !order.ecommerceOrderId && !order.ecommerce_order_id
  && !order.cloudRestaurantOrderUpdatedAt && !order.restaurantCloudExpectedVersion
  && !order.cloudRestaurantOrderServerVersion && !order.restaurantOrderId
  && !order.cloudRestaurantOrderId && !order.restaurantCloudHydrated
  && order.reservationAuthority !== 'cloud'
  && !(order.items || []).some(item => item?.inventoryReservation?.source === 'table'));

// Session snapshots redact the parked marker. Treat a linked locked draft
// as private even before the authoritative SALES row has been read.
export const isLinkedDirectDraft = order => isDirectCheckoutDraft(order)
  && Boolean(order.checkoutFinancialIntentId || order.checkoutFinancialIdempotencyKey
    || order.checkoutParkedAttemptId || order.checkoutDirectReviewHashV1);

// Only the verified, dispatched direct checkout can vacate a cart slot.
export const isCheckoutPendingReview = order => Boolean(
  order?.isLockedForCheckout === true && isDirectCheckoutDraft(order)
  && present(order.checkoutAttemptId) && order.checkoutParkedAttemptId === order.checkoutAttemptId
  && present(order.checkoutFinancialIntentId) && present(order.checkoutFinancialIdempotencyKey)
);

// Keep another cashier's protected draft out of the editable/visible session,
// without deleting the durable row or its provisional inventory claims.
export const isForeignDirectCheckoutReview = (order, actorKey) => (
  isCheckoutPendingReview(order)
  && (!present(actorKey) || order.checkoutActorKey !== actorKey)
);

// One durable identity/status classifier shared by parking and handoff.
// A dispatched review is not evidence of successful payment or rollback.
export const hasBoundDispatchedDirectReview = (order, intent) => Boolean(
  isCheckoutSaleIntent(intent) && intent.ledgerVersion === 1 && intent.requestContractVersion === 1
  && ownsDurableCheckout(order, order?.checkoutAttemptId, {
    actorKey: intent.originActorKey, deviceRef: intent.originDeviceRef,
    tenant: { opaqueId: intent.originTenantOpaqueId, databaseName: intent.originTenantDatabaseName }
  })
  && samePresent(intent.id, order.checkoutFinancialIntentId)
  && samePresent(intent.idempotencyKey, order.checkoutFinancialIdempotencyKey)
  && intent.requestPayload?.sale?.local_sale_id === order.id
  && Number.isInteger(order.checkoutActorGeneration)
  && intent.originActorGeneration === order.checkoutActorGeneration
  && present(intent.originActorSessionId)
  && ['DISPATCHING', 'PENDING_RECEIPT', 'BLOCKED', 'CONFLICT', 'COMPLETED'].includes(intent.status)
  && Number.isInteger(intent.dispatchAttemptCount) && intent.dispatchAttemptCount > 0
  && intent.firstDispatchAt && intent.lastDispatchAt
  && intent.lastReceiptStatus !== 'SERVER_ROLLBACK'
  && (intent.status === 'COMPLETED' ? present(intent.responsePayload?.sale?.id) : !intent.responsePayload)
);

// A valid expired lease is no longer an owner; it says nothing about payment.
export const classifyCheckoutLease = ({ recoveryLeaseId: id, recoveryLeaseUntil: until }, now = Date.now()) => {
  if (!Number.isFinite(now) || Math.abs(now) > 8.64e15) return 'INVALID';
  // eslint-disable-next-line eqeqeq
  if (id == null && until == null) return 'ABSENT';
  if (!present(id) || typeof until !== 'string') return 'INVALID';
  const expiry = new Date(until);
  if (!Number.isFinite(expiry.getTime()) || expiry.toISOString() !== until) return 'INVALID';
  return expiry.getTime() <= now ? 'EXPIRED' : 'ACTIVE';
};

export const checkoutLeaseAllowsParking = intent => ['ABSENT', 'EXPIRED'].includes(classifyCheckoutLease(intent));

// Live work is separately fenced by the actor operational activity registry.
// Only a new, hash-bound, quiescent review can vacate actor ownership.
export const isQuiescentDirectCheckoutReview = (order, intent, tenant) => Boolean(
  isCheckoutPendingReview(order) && order.checkoutContinuityVersion === 1
  && /^sha256:[a-f0-9]{64}$/.test(order.checkoutDirectReviewHashV1 || '')
  && order.checkoutTenantOpaqueId === tenant?.opaqueId
  && order.checkoutTenantDatabaseName === tenant?.databaseName
  && intent?.requestHash === order.checkoutDirectReviewHashV1
  && hasBoundDispatchedDirectReview(order, intent)
  && checkoutLeaseAllowsParking(intent)
);

// Pre-R1 parking stored only the attempt marker. Never downgrade a partial
// modern marker to legacy. This proves inactivity only, never a rollback.
export const matchesParkedDirectEvidence = (order, intent, tenant) => (
  isQuiescentDirectCheckoutReview(order, intent, tenant)
  || (isCheckoutPendingReview(order)
    && [undefined, null].includes(order.checkoutContinuityVersion)
    && [undefined, null].includes(order.checkoutDirectReviewHashV1)
    && order.checkoutTenantOpaqueId === tenant?.opaqueId
    && order.checkoutTenantDatabaseName === tenant?.databaseName
    && intent?.status === 'BLOCKED' && intent.lastReceiptStatus === 'BLOCKED'
    && hasBoundDispatchedDirectReview(order, intent)
    && checkoutLeaseAllowsParking(intent))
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
  && samePresent(handle?.actorKey, order.ecommerceConversionActorIdentity)
  && samePresent(handle?.deviceRef, order.ecommerceCloudLocalDeviceRef)
  && samePresent(handle?.tenant?.opaqueId, order.ecommerceCloudTenantOpaqueId)
  && samePresent(handle?.tenant?.databaseName, order.ecommerceCloudTenantDatabaseName)
  && !order.ecommerceConvertedSaleId
);

export const ownsDurableCloudEcommerceCheckout = (order, attemptId, handle) => Boolean(
  ownsCloudEcommercePreparation(order, handle)
  && order.status === 'open' && order.isLockedForCheckout === true
  && order.checkoutCloudAuthorityVersion === 1
  && samePresent(attemptId, order.checkoutAttemptId, order.ecommerceCanonicalCheckoutAttemptId)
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

export const matchesCloudEcommerceIntentIdentity = (order, intent, handle) => Boolean(
  (() => {
    const request = intent?.requestPayload || {};
    const sale = request.sale || {};
    const metadata = sale.metadata && typeof sale.metadata === 'object' ? sale.metadata : {};
    const validInventoryCash = intent?.operationType === 'sale.cashier_inventory'
      && metadata.cloudInventoryEffects === true;
    const total = Number(sale.total);
    const amountPaid = Number(sale.amount_paid);
    const balanceDue = Number(sale.balance_due);
    const customerId = String(request.customer_id || '').trim();
    const validCredit = intent?.operationType === 'sale.credit'
      && metadata.cloudInventoryEffects === true
      && customerId.length > 0
      && String(sale.customer_id || '').trim() === customerId
      && ['credit', 'mixed_credit'].includes(sale.payment_method)
      && Number.isFinite(total) && total > 0
      && Number.isFinite(amountPaid) && amountPaid >= 0
      && Number.isFinite(balanceDue) && balanceDue > 0
      && Math.abs((amountPaid + balanceDue) - total) <= 0.005;
    return ownsDurableCloudEcommerceCheckout(order, order?.checkoutAttemptId, handle)
      && present(order.ecommercePaymentConfirmedAt)
      && (validInventoryCash || validCredit)
      && intent.idempotencyKey === cloudEcommerceFinancialKey(order)
      && sale.id === order.id
      && sale.local_sale_id === order.id
      && sale.sales_channel === 'ecommerce'
      && sale.ecommerce_order_id === order.ecommerceOrderId
      && metadata.ecommerceConversionKey === `ecommerce:${order.ecommerceOrderId}`
      && !Object.hasOwn(metadata, 'cloudAuthorityGeneration')
      && !request.restaurant_settlement
      && intent.originActorKey === handle.actorKey && intent.originDeviceRef === handle.deviceRef
      && intent.originTenantOpaqueId === handle.tenant.opaqueId
      && intent.originTenantDatabaseName === handle.tenant.databaseName;
  })()
);

export const matchesCloudEcommerceIntent = (order, intent, handle) => Boolean(
  (order?.ecommerceConversionStatus === 'processing_sale'
    || (order?.ecommerceConversionStatus === 'error'
      && intent?.status === 'PREPARED'
      && Number(intent?.dispatchAttemptCount || 0) === 0))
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
    && present(m.parkedAt)
    && samePresent(m.orderId, order.id, `ecom-${order.ecommerceOrderId}`)
    && samePresent(m.generation, order.ecommerceCloudAuthorityGeneration)
    && samePresent(m.conversionAttemptId, order.ecommerceConversionAttemptId)
    && samePresent(m.checkoutAttemptId, order.checkoutAttemptId, order.ecommerceCanonicalCheckoutAttemptId)
    && samePresent(m.actorKey, order.checkoutActorKey, order.ecommerceConversionActorIdentity)
    && samePresent(m.deviceRef, order.checkoutDeviceRef, order.ecommerceCloudLocalDeviceRef)
    && samePresent(m.tenantOpaqueId, order.checkoutTenantOpaqueId, order.ecommerceCloudTenantOpaqueId)
    && samePresent(m.tenantDatabaseName, order.checkoutTenantDatabaseName, order.ecommerceCloudTenantDatabaseName)
    && samePresent(m.intentId, order.checkoutFinancialIntentId)
    && samePresent(m.financialKey, order.checkoutFinancialIdempotencyKey, cloudEcommerceFinancialKey(order))
    && samePresent(m.requestHash, order.ecommerceCloudBoundRequestHash));
};

// Historical ecommerce holds have no Cloud generation or FIN01 identity to
// bind. Their marker is written only after the server has protected the
// original row as financialMode=unknown. It is a commercial parking signal,
// never authority to charge, release, or resolve that review.
export const isParkedEcommerceFinancialReview = order => {
  const review = order?.ecommerceFinancialReview;
  return Boolean(order?.origin === 'ecommerce'
    && review?.version === 1
    && review.kind === 'historical_protection'
    && review.state === 'review_protected'
    && review.financialMode === 'unknown'
    && review.terminalResolution === null
    && samePresent(review.orderId, order.id, `ecom-${order.ecommerceOrderId}`)
    && samePresent(review.ecommerceOrderId, order.ecommerceOrderId)
    && samePresent(review.generation, order.ecommerceFinancialReviewGeneration)
    && samePresent(review.licenseIdentity, order.ecommerceLicenseIdentity)
    && present(review.protectedAt)
    && present(review.protectedByActorKey)
    && present(review.protectedByDeviceRef)
    && order.ecommerceFinancialReviewState === 'review_protected');
};

// Local acquisition fence written before asking the server to protect an
// uncertain legacy order. It is durable in SALES and blocks this client from
// creating a Local sale while the remote result is pending or its local
// projection is being repaired. It is not evidence that PostgreSQL protected
// the order and never authorizes a checkout or a terminal resolution.
export const isPendingEcommerceFinancialReviewFence = order => {
  const fence = order?.ecommerceFinancialReviewFence;
  return Boolean(order?.origin === 'ecommerce'
    && fence?.version === 1
    && fence.kind === 'historical_review_protection_pending'
    && fence.state === 'server_protection_pending'
    && samePresent(fence.orderId, order.id, `ecom-${order.ecommerceOrderId}`)
    && samePresent(fence.ecommerceOrderId, order.ecommerceOrderId)
    && samePresent(fence.licenseIdentity, order.ecommerceLicenseIdentity)
    && present(fence.tenantOpaqueId) && present(fence.tenantDatabaseName)
    && present(fence.actorKey) && present(fence.deviceRef)
    && present(fence.createdAt)
    && order.status === 'open'
    && !order.ecommerceCloudAuthorityGeneration
    && !order.ecommerceFinancialReviewGeneration);
};

export const ECOMMERCE_CHECKOUT_RECOVERY_STATE = Object.freeze({
  IDLE: 'idle',
  ACTIVE_CHECKOUT: 'active_checkout',
  PREPARED_NO_DISPATCH: 'prepared_no_dispatch',
  FINANCIAL_RESULT_UNCERTAIN: 'financial_result_uncertain',
  RECEIPT_CONFIRMED_PROJECTION_PENDING: 'receipt_confirmed_projection_pending',
  SALE_CONFIRMED_CONVERSION_PENDING: 'sale_confirmed_conversion_pending',
  REVIEW_PROTECTION_PENDING: 'review_protection_pending',
  DURABLE_REVIEW: 'durable_review',
  TERMINAL: 'terminal'
});

// One conservative reading for POS, diagnostics and restart gates. Local
// payment confirmation is never promoted to a confirmed FIN01 receipt; that
// classification requires the matching persisted intent to be supplied.
export const getEcommerceCheckoutRecoveryState = (order, { financialIntent = null, liveCheckout = false } = {}) => {
  if (order?.origin !== 'ecommerce') return null;
  if (isParkedCloudEcommerceReview(order) || isParkedEcommerceFinancialReview(order)) {
    return ECOMMERCE_CHECKOUT_RECOVERY_STATE.DURABLE_REVIEW;
  }
  if (isPendingEcommerceFinancialReviewFence(order)) {
    return ECOMMERCE_CHECKOUT_RECOVERY_STATE.REVIEW_PROTECTION_PENDING;
  }

  const conversionStatus = String(order.ecommerceConversionStatus || '').toLowerCase();
  const intentStatus = String(financialIntent?.status || '').toUpperCase();
  const dispatchAttemptCount = Number(financialIntent?.dispatchAttemptCount || 0);
  if (intentStatus === 'COMPLETED' && financialIntent?.projectionStatus !== 'APPLIED') {
    return ECOMMERCE_CHECKOUT_RECOVERY_STATE.RECEIPT_CONFIRMED_PROJECTION_PENDING;
  }

  if (order.ecommerceCloudAuthorityState === 'cloud_sale_confirmed'
    || (conversionStatus === 'completed'
      && order.ecommerceRemoteConversionStatus === 'completed'
      && Boolean(order.ecommerceConvertedSaleId || order.ecommerceRemoteConvertedSaleId))) {
    return ECOMMERCE_CHECKOUT_RECOVERY_STATE.TERMINAL;
  }

  if (order.ecommerceConvertedSaleId || order.ecommerceRemoteConvertedSaleId
    || ['sale_created', 'confirmation_pending'].includes(conversionStatus)) {
    return ECOMMERCE_CHECKOUT_RECOVERY_STATE.SALE_CONFIRMED_CONVERSION_PENDING;
  }

  if (['DISPATCHING', 'PENDING_RECEIPT', 'CONFLICT', 'BLOCKED'].includes(intentStatus)
    || dispatchAttemptCount > 0) {
    return ECOMMERCE_CHECKOUT_RECOVERY_STATE.FINANCIAL_RESULT_UNCERTAIN;
  }
  if (intentStatus === 'PREPARED' && dispatchAttemptCount === 0) {
    return ECOMMERCE_CHECKOUT_RECOVERY_STATE.PREPARED_NO_DISPATCH;
  }

  if (order.ecommercePaymentConfirmedAt || order.checkoutFinancialIntentId
    || order.checkoutFinancialIdempotencyKey
    || conversionStatus === 'processing_sale'
    || (conversionStatus === 'error'
      && (order.ecommerceConversionRecoveryFromStatus === 'processing_sale'
        || (typeof order.ecommerceConversionError?.code === 'string'
          && order.ecommerceConversionError.code.startsWith('ECOMMERCE_FINANCIAL_'))))) {
    return ECOMMERCE_CHECKOUT_RECOVERY_STATE.FINANCIAL_RESULT_UNCERTAIN;
  }

  if (liveCheckout) return ECOMMERCE_CHECKOUT_RECOVERY_STATE.ACTIVE_CHECKOUT;
  if (order.ecommerceCheckoutLifecycleVersion === 1
    && !order.ecommercePaymentConfirmedAt
    && ['validating', 'payment_pending'].includes(conversionStatus)) {
    return ECOMMERCE_CHECKOUT_RECOVERY_STATE.PREPARED_NO_DISPATCH;
  }
  return ECOMMERCE_CHECKOUT_RECOVERY_STATE.IDLE;
};

// `createOrder()` keeps an empty, unsaved POS placeholder in the session.
// It is usable as the next cart, but it must not consume the single
// commercial-order slot while an ecommerce order is being prepared or a
// protected review is parked. Require the generated local ID and the full
// empty/unlocked shape so saved, customer-bound, table, or in-flight carts
// continue to count.
export const isEmptyUncommittedCommercialCart = order => Boolean(
  typeof order?.id === 'string' && order.id.startsWith('sal_')
  && (order.origin === undefined || order.origin === null || order.origin === 'local')
  && order.isSaved === false
  && Array.isArray(order.items) && order.items.length === 0
  && Number(order.total || 0) === 0
  && !order.customer?.id && !order.tableData && order.orderType !== 'table'
  && !order.folio && !order.checkoutDraft
  && order.isLockedForCheckout !== true
  && !order.checkoutAttemptId && !order.checkoutFinancialIntentId
  && !order.checkoutFinancialIdempotencyKey && !order.checkoutParkedAttemptId
  && !order.ecommerceOrderId && !order.ecommerce_order_id
  && !order.ecommerceCloudAuthorityGeneration
  && !order.ecommerceFinancialReviewState
  && (!order.status || order.status === 'open')
);

export const isCommerciallyParkedCheckout = order => isCheckoutPendingReview(order)
  || isParkedCloudEcommerceReview(order)
  || isParkedEcommerceFinancialReview(order)
  || isPendingEcommerceFinancialReviewFence(order);
export const countCommercialOrders = orders => Array.from(orders.values()).filter(order => (
  !isCommerciallyParkedCheckout(order) && !isEmptyUncommittedCommercialCart(order)
)).length;
export const preferredCommercialOrderId = orders => Array.from(orders.values()).find(order => !isCommerciallyParkedCheckout(order))?.id
  || null;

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
    checkoutFinancialIntentId: null, checkoutFinancialIdempotencyKey: null, checkoutParkedAttemptId: null, checkoutDirectReviewHashV1: null, checkoutContinuityVersion: 1
  };
};

export const clearedCheckoutAttempt = Object.freeze({
  isLockedForCheckout: false, lockedAt: null, checkoutAttemptId: null,
  checkoutSaleTimestamp: null, checkoutActorKey: null, checkoutActorGeneration: null, checkoutCloudAuthorityVersion: null,
  checkoutLockedAt: null, checkoutRecoveryVersion: null, checkoutDeviceRef: null,
  checkoutTenantOpaqueId: null, checkoutTenantDatabaseName: null,
  checkoutFinancialIntentId: null, checkoutFinancialIdempotencyKey: null, checkoutParkedAttemptId: null, checkoutDirectReviewHashV1: null, checkoutContinuityVersion: null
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
    if (order.checkoutParkedAttemptId || order.checkoutDirectReviewHashV1
      || order.checkoutFinancialIntentId || order.checkoutFinancialIdempotencyKey) return { outcome: 'pending' };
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
  if (order?.ecommerceFinancialReviewFence || order?.ecommerceFinancialReviewPersistencePending === true
      || !ownsDurableCheckout(order, binding.attemptId, actorHandle)
      || intent.requestPayload?.sale?.local_sale_id !== binding.orderId
      || order.checkoutParkedAttemptId || order.checkoutDirectReviewHashV1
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
  if (order?.ecommerceFinancialReviewFence || order?.ecommerceFinancialReviewPersistencePending === true
      || !matchesCloudEcommerceIntent(order, intent, actorHandle)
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
