import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { db, STORES } from '../db/dexie';
import {
  detachProtectedEcommerceReviewCheckoutOwnership,
  getPendingActorOperations
} from '../auth/actorOperationalHandoff';
import { countCommercialOrders, preferredCommercialOrderId } from '../financial/checkoutAttemptRecovery';
import { parkCloudEcommerceReview } from '../financial/cloudEcommerceReviewParking';
import { getEcommercePosConversionRemoteState } from './ecommercePosConversionServiceBase';
import { getEcommercePosContextIdentity } from './ecommercePosDraftServiceBase';

// Explicit commercial parking of a bound Cloud attempt only. No financial
// writer, cancellation, reservation release or generation admission here.
export async function reviewCloudEcommerceParking({ orderId, attemptId, inspectOnly = true } = {}) {
  const denied = { success: false, code: 'ECOMMERCE_REVIEW_PARK_AUTHORITY_REQUIRED' };
  try {
    const handle = actorRuntimeController.capture('pos');
    const assertIdle = () => !getPendingActorOperations().some(operation =>
      operation.actorKey === handle.actorKey && operation.tenantOpaqueId === handle.tenant?.opaqueId
      && ['sales.processSale', 'activeOrders.lockOrderForCheckout'].includes(operation.label));
    const active = useActiveOrders.getState().activeOrders.get(orderId);
    if (!active?.ecommerceCloudAuthorityGeneration || active.checkoutAttemptId !== attemptId) return denied;
    if (!assertIdle()) return { success: false, code: 'CHECKOUT_PROCESSING' };
    const order = await db.table(STORES.SALES).get(orderId);
    handle.assertCurrent('pos');
    if (!order || order.checkoutAttemptId !== attemptId
      || order.ecommerceCloudAuthorityGeneration !== active.ecommerceCloudAuthorityGeneration
      || order.ecommerceConversionAttemptId !== active.ecommerceConversionAttemptId) return denied;
    const remote = await getEcommercePosConversionRemoteState({ order });
    handle.assertCurrent('pos');
    const result = await parkCloudEcommerceReview({ db, stores: STORES, orderId, attemptId,
      actorHandle: handle, remote, assertIdle, inspectOnly });
    if (!result.success || inspectOnly) return result;
    handle.assertCurrent('pos');
    const row = result.order;
    const checkoutOwnershipDetached = await detachProtectedEcommerceReviewCheckoutOwnership({
      orderId,
      generation: active.ecommerceCloudAuthorityGeneration,
      checkoutAttemptId: attemptId,
      licenseIdentity: getEcommercePosContextIdentity(),
      actorHandle: handle
    });
    if (!checkoutOwnershipDetached) {
      return { success: false, protected: true, code: 'ECOMMERCE_REVIEW_OPERATION_STILL_ACTIVE' };
    }
    useActiveOrders.setState(state => {
      const current = state.activeOrders.get(orderId);
      if (!current || current.checkoutAttemptId !== attemptId
        || current.ecommerceCloudAuthorityGeneration !== row.ecommerceCloudAuthorityGeneration
        || current.ecommerceConversionAttemptId !== row.ecommerceConversionAttemptId
        || current.ecommerceConversionActorIdentity !== handle.actorKey) return state;
      const activeOrders = new Map(state.activeOrders);
      activeOrders.set(orderId, { ...current, status: row.status,
        checkoutEcommerceReview: row.checkoutEcommerceReview,
        checkoutFinancialIntentId: row.checkoutFinancialIntentId,
        checkoutFinancialIdempotencyKey: row.checkoutFinancialIdempotencyKey,
        ecommerceCloudAuthorityState: row.ecommerceCloudAuthorityState,
        ecommerceCloudBoundRequestHash: row.ecommerceCloudBoundRequestHash });
      return { activeOrders };
    });
    handle.assertCurrent('pos');
    const state = useActiveOrders.getState();
    // The durable marker wins even if the UI changed. Never replace a
    // different cart or assume a failed UI update invalidates the review.
    if (state.activeOrders.get(orderId)?.checkoutEcommerceReview?.checkoutAttemptId === attemptId
      && state.currentOrderId === orderId) {
      if (countCommercialOrders(state.activeOrders) === 0) state.createOrder();
      else state.switchOrder(preferredCommercialOrderId(state.activeOrders));
    }
    return { success: true };
  } catch (error) {
    return { success: false, code: error?.code || 'ECOMMERCE_REVIEW_PARK_UNAVAILABLE' };
  }
}
