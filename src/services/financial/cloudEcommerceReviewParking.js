import { isParkedCloudEcommerceReview, matchesCloudEcommerceIntentIdentity } from './checkoutAttemptRecovery';

const present = value => typeof value === 'string' && value.trim().length > 0;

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
