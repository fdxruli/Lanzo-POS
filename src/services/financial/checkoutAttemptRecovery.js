import Dexie from 'dexie';
import { createActorKey } from '../auth/actorRuntimeController';
import { classifyCheckoutLease, isCheckoutSaleIntent } from './checkoutLease';
import { isCashierRollbackCode } from './checkoutRollbackEvidence';

export { classifyCheckoutLease, isCheckoutSaleIntent };

// Checkout recovery coordinates the existing local order and FIN01 stores.
export const CHECKOUT_RECOVERY_VERSION = 1;
export const CHECKOUT_PROJECTION_APPLIED_EVENT = 'lanzo:checkout-projection-applied';
export const CHECKOUT_RECOVERY_RESULT_EVENT = 'lanzo:checkout-recovery-result';
const present = value => typeof value === 'string' && value.trim().length > 0;
const defined = value => value !== null && value !== undefined;
const samePresent = (value, ...references) => present(value) && references.every(reference => reference === value);
const ATTEMPT_KEY_SEPARATOR = ':attempt:';
const CLOUD_SALE_KEY_PREFIX = 'sales.cloud_';
const CLOUD_SALE_OPERATION_PREFIX = Object.freeze({
  'sale.cashier': 'sales.cloud_commit',
  'sale.cashier_inventory': 'sales.cloud_commit.inventory',
  'sale.credit': 'sales.cloud_credit'
});
const CLOUD_SALE_PREFIXES = Object.values(CLOUD_SALE_OPERATION_PREFIX);
export const CHECKOUT_SALE_REFERENCE_FIELDS = 'saleId sale_id orderId order_id localSaleId local_sale_id'.split(' ');
const RELEASE_MISMATCH = 'release_mismatch';
const CHECKOUT_PROJECTION_STATUSES = ['PENDING', 'NOT_REQUIRED'];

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
  && consistentCheckoutReferences(intent, order.id, order.checkoutAttemptId)
  && Number.isInteger(order.checkoutActorGeneration)
  && intent.originActorGeneration === order.checkoutActorGeneration
  && present(intent.originActorSessionId)
  && ['DISPATCHING', 'PENDING_RECEIPT', 'BLOCKED', 'CONFLICT', 'COMPLETED'].includes(intent.status)
  && Number.isInteger(intent.dispatchAttemptCount) && intent.dispatchAttemptCount > 0
  && intent.firstDispatchAt && intent.lastDispatchAt
  && intent.lastReceiptStatus !== 'SERVER_ROLLBACK'
  && (intent.status === 'COMPLETED' ? present(intent.responsePayload?.sale?.id) : !intent.responsePayload)
);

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

// Dispatch and release must agree on every spelling, including partially
// migrated rows that have no operationType index entry.
export const checkoutDispatchSaleIds = intent => [...new Set(
  [intent?.requestPayload?.sale, intent?.canonicalRequest?.sale]
    .flatMap(sale => [sale?.local_sale_id, sale?.localSaleId, sale?.id]).filter(present)
)];

const checkoutSaleReferenceEvidence = intent => {
  const references = [
    ...CHECKOUT_SALE_REFERENCE_FIELDS.map(field => ({ value: intent?.[field], kind: 'local' })),
    ...CHECKOUT_SALE_REFERENCE_FIELDS.map(field => ({ value: intent?.checkoutBinding?.[field], kind: 'local' })),
    ...[intent?.requestPayload?.sale, intent?.canonicalRequest?.sale]
      .flatMap(sale => [...CHECKOUT_SALE_REFERENCE_FIELDS, 'id'].map(field => ({ value: sale?.[field], kind: 'local' }))),
    ...CHECKOUT_SALE_REFERENCE_FIELDS.map(field => ({ value: intent?.responsePayload?.sale?.[field], kind: 'local' })),
    { value: intent?.responsePayload?.sale?.id, kind: 'cloud' }
  ];
  return references.filter(reference => present(reference.value));
};

// A Cloud receipt's sale.id identifies the remote sale. Its local_sale_id and
// the intent/request aliases identify the local checkout order. Keep relation
// discovery conservative while exposing only role-aware local refs as proof.
export const checkoutIntentLocalSaleReferences = intent => checkoutSaleReferenceEvidence(intent)
  .filter(reference => reference.kind === 'local')
  .map(reference => reference.value);

const checkoutSaleReferenceIds = intent => [...new Set(
  checkoutSaleReferenceEvidence(intent).map(reference => reference.value)
)];

const isDispatchTime = value => present(value) && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
export const hasSingleCheckoutDispatch = row => row.dispatchAttemptCount === 1
  && isDispatchTime(row.firstDispatchAt) && isDispatchTime(row.lastDispatchAt)
  && row.firstDispatchAt <= row.lastDispatchAt;

const hasReleaseFields = intent => intent?.status === 'ABORTED'
  && isCheckoutSaleIntent(intent) && present(intent.id) && present(intent.idempotencyKey)
  && intent.ledgerVersion === 1 && intent.requestContractVersion === 1
  && [intent.originActorKey, intent.originDeviceRef, intent.originTenantOpaqueId,
    intent.originTenantDatabaseName, intent.originActorSessionId].every(present)
  && /^sha256:[a-f0-9]{64}$/.test(intent.requestHash) && present(intent.requestPayload?.sale?.local_sale_id)
  && CHECKOUT_PROJECTION_STATUSES.includes(intent.projectionStatus)
  && checkoutDispatchSaleIds(intent).length === 1 && intent.responsePayload === null
  && intent.completedAt === null && classifyCheckoutLease(intent) === 'ABSENT' && (
    (intent.lastRecoveryCode === 'FINANCIAL_CHECKOUT_RELEASED_UNSENT'
      && intent.lastProtocolCode === 'CHECKOUT_ABORTED_BEFORE_DISPATCH'
      && intent.lastReceiptStatus === 'NOT_DISPATCHED' && intent.dispatchAttemptCount === 0
      && intent.firstDispatchAt === null && intent.lastDispatchAt === null)
    || (intent.lastRecoveryCode === 'FINANCIAL_CHECKOUT_RELEASED_REJECTED'
      && intent.lastReceiptStatus === 'SERVER_ROLLBACK'
      && isCashierRollbackCode(intent.lastProtocolCode) && hasSingleCheckoutDispatch(intent)
      && intent.operationType !== 'sale.credit')
  );

const matchesCheckoutKey = (row, id, attempt) => {
  const key = row.idempotencyKey;
  if (!present(key)) return false;
  if (!key.startsWith(CLOUD_SALE_KEY_PREFIX)) return !key.includes(ATTEMPT_KEY_SEPARATOR) || key.endsWith(ATTEMPT_KEY_SEPARATOR + attempt);
  const prefix = CLOUD_SALE_OPERATION_PREFIX[row.operationType];
  const base = prefix + ':' + id;
  // Cashier appends the stable device ID (distinct from actor.deviceRef)
  // and, after an accredited abort, the exact new attempt.
  const [deviceKey, suffix, extra] = key.split(ATTEMPT_KEY_SEPARATOR);
  if (defined(extra) || (defined(suffix) && (!present(suffix) || (attempt && suffix !== attempt)))) return false;
  return deviceKey === base || (deviceKey.startsWith(base + ':') && present(deviceKey.slice(base.length + 1)));
};

export const CHECKOUT_ATTEMPT_FIELDS = [
  'checkoutAttemptId', 'localCheckoutAttemptId', 'attemptId', 'checkout_attempt_id', 'checkoutParkedAttemptId'
];
export const CHECKOUT_INTENT_FIELDS = ['checkoutFinancialIntentId', 'intentId', 'financialIntentId'];
export const CHECKOUT_KEY_FIELDS = [
  'checkoutFinancialIdempotencyKey', 'financialIdempotencyKey', 'idempotencyKey', 'idempotency_key'
];

const references = (row, fields) => [row, row?.checkoutBinding]
  .flatMap(source => fields.map(field => source?.[field])).filter(defined);

const referencesSale = (intent, orderId, cloudId = null) => (cloudId
  ? checkoutIntentLocalSaleReferences(intent) : checkoutSaleReferenceIds(intent)).includes(orderId)
  || references(intent, CHECKOUT_KEY_FIELDS).some(value => CLOUD_SALE_PREFIXES.some(prefix => {
    const key = prefix + ':' + orderId;
    return value === key || value?.startsWith?.(key + ':');
  }));

const referencesCheckoutOrder = (intent, orderId, order = null, cloudId = null) => {
  if (referencesSale(intent, orderId, cloudId)) return true;
  if (!order) return false;
  const { checkoutFinancialIntentId: id, checkoutFinancialIdempotencyKey: key, checkoutAttemptId: attempt } = order;
  return (present(id) && (intent.id === id || references(intent, CHECKOUT_INTENT_FIELDS).includes(id)))
    || (present(attempt) && references(intent, CHECKOUT_ATTEMPT_FIELDS).includes(attempt))
    || references(intent, CHECKOUT_KEY_FIELDS).some(value => (present(key) && value === key)
      || (present(attempt) && value?.endsWith?.(ATTEMPT_KEY_SEPARATOR + attempt)));
};

// Historical attempts can differ from the current cart, but their own aliases
// and the optional successor suffix must agree with one another.
const consistentCheckoutReferences = (row, orderId, attempt) => {
  const attempts = references(row, CHECKOUT_ATTEMPT_FIELDS);
  const suffix = row.idempotencyKey?.split?.(ATTEMPT_KEY_SEPARATOR)[1];
  const expected = attempt ?? suffix ?? attempts[0];
  return (!defined(suffix) || suffix === expected)
    && attempts.every(value => present(value) && value === expected)
    && references(row, CHECKOUT_INTENT_FIELDS).every(value => value === row.id)
    && references(row, CHECKOUT_KEY_FIELDS).every(value => value === row.idempotencyKey)
    && checkoutIntentLocalSaleReferences(row).every(value => value === orderId);
};

const checkoutOwner = (order, fallback) => {
  const { checkoutActorKey: actorKey, checkoutDeviceRef: deviceRef,
    checkoutTenantOpaqueId: opaqueId, checkoutTenantDatabaseName: databaseName } = order || {};
  const identity = [actorKey, deviceRef, opaqueId, databaseName].every(present)
    ? { actorKey, deviceRef, tenant: { opaqueId, databaseName } }
    : fallback;
  return [identity?.actorKey, identity?.deviceRef, identity?.tenant?.opaqueId,
    identity?.tenant?.databaseName].every(present) ? identity : null;
};

// Structural markers alone never authorize a successor. Keep the transaction
// alive during WebCrypto and compare the original request, not a rebuilt sale.
export const verifyCheckoutAbort = async (row, orderId, owner, expectedKey) => {
  const {
    originActorType, originActorId, originActorKey, originDeviceRef,
    originTenantOpaqueId, originTenantDatabaseName, originActorGeneration,
    idempotencyKey, checkoutBinding, requestPayload, requestHash,
    canonicalRequest, operationType, cashSessionId, cashStationId
  } = row || {};
  let actorKey;
  try { actorKey = createActorKey(originActorType, originActorId); } catch { return false; }
  if (!hasReleaseFields(row) || requestPayload.sale.local_sale_id !== orderId
      || checkoutSaleReferenceIds(row).some(reference => reference !== orderId)
      || !consistentCheckoutReferences(row, orderId)
      || actorKey !== originActorKey
      || !idempotencyKey.startsWith(CLOUD_SALE_KEY_PREFIX)
      || idempotencyKey.endsWith(':') || idempotencyKey.split(ATTEMPT_KEY_SEPARATOR).length > 2
      || (checkoutBinding && checkoutBinding.orderId !== orderId)
      || !Number.isInteger(originActorGeneration)
      || !matchesCheckoutKey(row, orderId) || (expectedKey && idempotencyKey !== expectedKey)
      || (owner && (originActorKey !== owner.actorKey || originDeviceRef !== owner.deviceRef
        || originTenantOpaqueId !== owner.tenant.opaqueId
        || originTenantDatabaseName !== owner.tenant.databaseName))) return false;
  return Dexie.waitFor(async () => {
    const { financialRequestHashV1, canonicalJsonV1 } = await import('./financialCanonicalV1');
    const proof = await financialRequestHashV1({ operationType, request: requestPayload,
      actorKey: originActorKey, cashSessionId, cashStationId });
    return proof.requestHash === requestHash && canonicalJsonV1(proof.canonicalRequest) === canonicalJsonV1(canonicalRequest);
  });
};

export const CHECKOUT_CLOUD_FIELDS = ['cloudSaleId', 'cloud_sale_id', 'responseSaleId'];

export const claimsCheckoutCloudSale = (row, cloudId) => present(cloudId) && (
  row.responsePayload?.sale?.id === cloudId
  || [row, row.checkoutBinding, row.responsePayload, row.responsePayload?.sale,
    row.requestPayload?.sale, row.canonicalRequest?.sale].some(source =>
    source && CHECKOUT_CLOUD_FIELDS.some(field => source[field] === cloudId))
);

const activeCheckoutIntents = async (rows, order, fallbackOwner, cloudId) => {
  const owner = checkoutOwner(order, fallbackOwner);
  const active = [];
  for (const row of rows) {
    // Only the final APPLIED proof supplies a verified remote identity.
    // An abort claiming that receipt cannot be an unrelated historical release.
    if (cloudId && claimsCheckoutCloudSale(row, cloudId)) {
      active.push(row);
      continue;
    }
    if (!referencesCheckoutOrder(row, order.id, order, cloudId)) continue;
    if (row.status !== 'ABORTED' || !owner
        || references(row, CHECKOUT_ATTEMPT_FIELDS).includes(order.checkoutAttemptId)
        || (present(order.checkoutAttemptId) && row.idempotencyKey?.endsWith?.(ATTEMPT_KEY_SEPARATOR + order.checkoutAttemptId))
        || !await verifyCheckoutAbort(row, order.id, owner)) active.push(row);
  }
  return active;
};

export const checkoutIntentsForOrders = async (table, orders = [], fallbackOwner = null) => {
  const rows = await table.toArray();
  const relatedByOrder = new Map();
  for (const order of orders) {
    if (!present(order?.id)) continue;
    relatedByOrder.set(order.id, await activeCheckoutIntents(rows, order, fallbackOwner));
  }
  return relatedByOrder;
};

export const checkoutIntentsForOrder = async (table, orderId, order = null, owner = null, cloudId = null) => (
  present(orderId) ? activeCheckoutIntents(await table.toArray(), { ...order, id: orderId }, owner, cloudId) : []
);

// Only called inside the SALES + FINANCIAL_INTENTS + TRANSACTION_LOG write
// transaction. Do not infer absence from an indexed query or UI diagnostics.
export const checkoutReleaseConflict = async ({ sales, intents, logs, order, bound, successor, predecessor }) => {
  const {
    id, checkoutAttemptId: attempt, localCommitBinding, localCheckoutAttemptId, cloudSaleId,
    localReceiptId, folio, posFolio, sourceMode, checkoutParkedAttemptId,
    checkoutDirectReviewHashV1, ecommerceFinancialReviewFence,
    ecommerceFinancialReviewPersistencePending, ecommerceCloudAuthorityGeneration,
    checkoutActorKey, checkoutDeviceRef, checkoutTenantOpaqueId,
    checkoutTenantDatabaseName, checkoutActorGeneration
  } = order;
  if (localCommitBinding || localCheckoutAttemptId || cloudSaleId
      || localReceiptId || folio || posFolio || sourceMode === 'cloud_committed'
      || defined(checkoutParkedAttemptId) || defined(checkoutDirectReviewHashV1)
      || ecommerceFinancialReviewFence || ecommerceFinancialReviewPersistencePending
      || ecommerceCloudAuthorityGeneration) return 'sale_evidence';
  if (await logs.filter(log => [log.saleId, log.sale_id, log.localSaleId, log.local_sale_id, log.cloudSaleId].includes(id)
      || log.checkoutAttemptId === attempt || log.localCheckoutAttemptId === attempt
      || referencesCheckoutOrder(log, id, order)
      || (bound && (log.financialIntentId === bound.id || log.idempotencyKey === bound.idempotencyKey))).first()) return 'transaction_evidence';
  if (await sales.filter(other => other.id !== id && (other.checkoutAttemptId === attempt
      || other.localCheckoutAttemptId === attempt || [other.cloudSaleId, other.localSaleId, other.local_sale_id].includes(id)
      || other.checkoutParkedAttemptId === attempt
      || referencesSale({ idempotencyKey: other.checkoutFinancialIdempotencyKey }, id)
      || (bound && (other.checkoutFinancialIntentId === bound.id
        || other.checkoutFinancialIdempotencyKey === bound.idempotencyKey)))).first()) return 'duplicate_binding';
  const related = await intents.filter(row => referencesCheckoutOrder(row, id, order)
    || (bound && (row.id === bound.id || row.idempotencyKey === bound.idempotencyKey))).toArray();
  const active = [];
  const owner = { actorKey: checkoutActorKey, deviceRef: checkoutDeviceRef,
    tenant: { opaqueId: checkoutTenantOpaqueId, databaseName: checkoutTenantDatabaseName } };
  let foundPredecessor = false;
  for (const row of related) {
    if (!hasReleaseFields(row)) {
      active.push(row);
      continue;
    }
    if (references(row, CHECKOUT_ATTEMPT_FIELDS).includes(attempt)
        || !await verifyCheckoutAbort(row, id, owner) || row.idempotencyKey.endsWith(ATTEMPT_KEY_SEPARATOR + attempt)) {
      return RELEASE_MISMATCH;
    }
    if (successor && row.operationType === successor.operationType) {
      // Changing the key on an old abort must not make the original key
      // look unused. Every retry in this chain has the same device key.
      if (!predecessor || row.idempotencyKey.split(ATTEMPT_KEY_SEPARATOR)[0] !== predecessor.idempotencyKey) {
        return RELEASE_MISMATCH;
      }
      if (row.id === predecessor.id && row.idempotencyKey === predecessor.idempotencyKey
          && row.requestHash === predecessor.requestHash && row.lastReceiptStatus === predecessor.lastReceiptStatus
          && row.lastProtocolCode === predecessor.lastProtocolCode) foundPredecessor = true;
    }
  }
  if (successor && (predecessor
    ? !foundPredecessor || successor.idempotencyKey !== predecessor.idempotencyKey + ATTEMPT_KEY_SEPARATOR + attempt
    : successor.idempotencyKey.includes(ATTEMPT_KEY_SEPARATOR))) return RELEASE_MISMATCH;
  if (!bound) return active.length ? 'financial_evidence' : null;
  if (active.length !== 1 || active[0].id !== bound.id || checkoutDispatchSaleIds(bound).length !== 1
      || bound.ledgerVersion !== 1 || bound.requestContractVersion !== 1
      || !CHECKOUT_PROJECTION_STATUSES.includes(bound.projectionStatus)
      || (bound.checkoutBinding && (bound.checkoutBinding.attemptId !== attempt || bound.checkoutBinding.orderId !== id))
      || !consistentCheckoutReferences(bound, id, attempt)
      || !matchesCheckoutKey(bound, id, attempt)
      || bound.responsePayload !== null || bound.completedAt !== null
      || (defined(bound.checkoutAttemptId) && bound.checkoutAttemptId !== attempt)
      || (defined(checkoutActorGeneration) && checkoutActorGeneration !== bound.originActorGeneration)) {
    return 'financial_mismatch';
  }
  return null;
};

// Same SALES + FINANCIAL_INTENTS transaction as the allocator. If this
// wins, a late allocator must reject the old attempt; a late Local sale
// must reject the old checkoutAttemptId in the existing sale transaction.
export const releaseCheckoutWithoutIntent = async ({ db, stores, orderId, attemptId, actorHandle }) => {
  actorHandle.assertCurrent('pos');
  const sales = db.table(stores.SALES);
  const intents = db.table(stores.FINANCIAL_INTENTS);
  const logs = db.table(stores.TRANSACTION_LOG);
  return db.transaction('rw', sales, intents, logs, async () => {
    actorHandle.assertCurrent('pos');
    const order = await sales.get(orderId);
    if (!ownsDurableCheckout(order, attemptId, actorHandle)) return { outcome: 'unresolved' };
    if (defined(order.checkoutFinancialIntentId) || defined(order.checkoutFinancialIdempotencyKey)) {
      return { outcome: 'pending', reason: 'financial_binding' };
    }
    const reason = await checkoutReleaseConflict({ sales, intents, logs, order });
    if (reason) return { outcome: 'pending', reason };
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
