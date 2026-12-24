import { isCheckoutPendingReview, isCheckoutSaleIntent, ownsDurableCheckout } from './checkoutAttemptRecovery';

// Dispatch classification only. Never evidence of remote authority, a
// rollback, or permission to close a financial attempt.
const normalized = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const present = value => value !== null && value !== undefined && value !== false && value !== '';
const identity = value => typeof value === 'string' && value.trim() ? value : null;
const ecommerceId = value => normalized(value).startsWith('ecom-');
const ecommerceKey = value => normalized(value).startsWith('ecommerce:');
const hasEcommerceEvidence = value => Boolean(value && (
  [value.origin, value.sales_channel, value.salesChannel].some(entry => normalized(entry) === 'ecommerce')
  || [
    value.ecommerceOrderId, value.ecommerce_order_id,
    value.ecommerceOrderCode, value.ecommerce_order_code,
    value.ecommerceConversionKey, value.ecommerce_conversion_key,
    value.ecommerceAttemptId, value.ecommerce_attempt_id,
    value.ecommerceConversionAttemptId, value.ecommerceRemoteConversionAttemptId,
    value.ecommerceCanonicalCheckoutAttemptId, value.ecommerceCheckoutLockAttemptId,
    value.ecommerceRemoteConversionKey, value.ecommerceCheckoutSnapshot
  ].some(present)
  || [value.id, value.local_sale_id, value.localSaleId].some(ecommerceId)
  || [value.idempotencyKey, value.idempotency_key, value.checkoutFinancialIdempotencyKey].some(ecommerceKey)
));

export const checkoutDispatchSaleIds = intent => [...new Set([
  intent?.requestPayload?.sale?.local_sale_id, intent?.requestPayload?.sale?.localSaleId,
  intent?.requestPayload?.sale?.id, intent?.canonicalRequest?.sale?.local_sale_id,
  intent?.canonicalRequest?.sale?.id
].map(identity).filter(Boolean))];

const evidence = record => hasEcommerceEvidence(record) || hasEcommerceEvidence(record?.metadata);

// A missing channel is not ecommerce by definition. An original, explicitly
// bound direct checkout can supply affirmative evidence instead. Never use a
// generic open row, an unbound cart, or another actor's row as that proof.
const hasBoundDirectCheckout = (intent, order) => Boolean(
  order?.checkoutFinancialIntentId === intent.id
  && order?.checkoutFinancialIdempotencyKey === intent.idempotencyKey
  && ownsDurableCheckout(order, order.checkoutAttemptId, {
    actorKey: intent.originActorKey, deviceRef: intent.originDeviceRef,
    tenant: { opaqueId: intent.originTenantOpaqueId, databaseName: intent.originTenantDatabaseName }
  })
);

export const requiresCheckoutDispatchReview = (intent, durableOrders = []) => {
  if (!isCheckoutSaleIntent(intent)) return false;
  const request = intent.requestPayload;
  const sale = request?.sale;
  const canonical = intent.canonicalRequest;
  if (!sale || ecommerceKey(intent.idempotencyKey)
      || [request, sale, canonical, canonical?.sale].some(evidence)) return true;

  const ids = checkoutDispatchSaleIds(intent);
  if (!ids.length) return true;
  const rows = durableOrders.filter(Boolean);
  if (rows.some(order => (order.checkoutContinuityVersion === 1 && isCheckoutPendingReview(order))
      || evidence(order)
      || (present(order.checkoutFinancialIntentId) && order.checkoutFinancialIntentId !== intent.id)
      || (present(order.checkoutFinancialIdempotencyKey) && order.checkoutFinancialIdempotencyKey !== intent.idempotencyKey)
      || (present(order.checkoutActorKey) && order.checkoutActorKey !== intent.originActorKey)
      || (present(order.checkoutDeviceRef) && order.checkoutDeviceRef !== intent.originDeviceRef)
      || (present(order.checkoutTenantOpaqueId) && order.checkoutTenantOpaqueId !== intent.originTenantOpaqueId)
      || (present(order.checkoutTenantDatabaseName) && order.checkoutTenantDatabaseName !== intent.originTenantDatabaseName))) {
    return true;
  }

  // Explicit unknown/unsupported channels are not silently repaired by
  // looking at an otherwise direct draft. Only a genuinely absent channel
  // may be supplied by its original durable binding.
  const channels = [sale.sales_channel, sale.salesChannel, canonical?.sale?.sales_channel, canonical?.sale?.salesChannel]
    .map(normalized).filter(Boolean);
  if (channels.some(channel => channel !== 'local')) return true;
  if (channels.length > 0) return false;
  return !rows.some(order => ids.includes(order.id) && hasBoundDirectCheckout(intent, order));
};
