import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import {
  detachProtectedEcommerceReviewCheckoutOwnership,
  getPendingActorOperations
} from '../auth/actorOperationalHandoff';
import { db, STORES } from '../db/dexie';
import {
  countCommercialOrders,
  isCommerciallyParkedCheckout,
  isParkedEcommerceFinancialReview,
  preferredCommercialOrderId
} from '../financial/checkoutAttemptRecovery';
import { SALE_STATUS } from '../sales/financialStats';
import { normalizeCartItems } from '../../utils/cartLineIdentity';
import {
  getEcommercePosConversionRemoteState,
  protectEcommercePosFinancialReview
} from './ecommercePosConversionServiceBase';
import { getEcommercePosContextIdentity } from './ecommercePosDraftServiceBase';

const REVIEW_GATE_MESSAGE = 'El resultado financiero anterior sigue incierto. El pedido permanece protegido y no se iniciará otro cobro.';

const hasCheckoutWriterInFlight = (actorHandle) => getPendingActorOperations().some(operation => (
  operation.tenantOpaqueId === actorHandle.tenant?.opaqueId
  && ['sales.processSale', 'activeOrders.lockOrderForCheckout'].includes(operation.label)
));

const matchesReviewOrder = (row, order, licenseIdentity = order.ecommerceLicenseIdentity) => row?.id === order.id
  && row.origin === 'ecommerce'
  && row.ecommerceOrderId === order.ecommerceOrderId
  && row.ecommerceLicenseIdentity === licenseIdentity;

const buildReviewMarker = ({ order, result, actorHandle, licenseIdentity, protectedAt }) => ({
  version: 1,
  kind: 'historical_protection',
  orderId: order.id,
  ecommerceOrderId: order.ecommerceOrderId,
  licenseIdentity,
  generation: result.generation,
  state: 'review_protected',
  financialMode: 'unknown',
  terminalResolution: null,
  protectedAt: result.protectedAt || protectedAt,
  protectedByActorKey: result.protectedByActorKey || actorHandle.actorKey,
  protectedByDeviceRef: result.protectedByDeviceRef || actorHandle.deviceRef,
  originalConversionAttemptId: result.originalConversionAttemptId || null,
  originalConversionSaleId: result.originalConversionSaleId || null,
  originalConversionKey: result.originalConversionKey || null,
  originalDraftId: result.originalDraftId || null,
  tenantOpaqueId: actorHandle.tenant?.opaqueId || null,
  tenantDatabaseName: actorHandle.tenant?.databaseName || null
});

const findOpenCommercialOrderId = (orders, reviewOrderId) => {
  const candidates = new Map(Array.from(orders.entries()).filter(([id]) => id !== reviewOrderId));
  return preferredCommercialOrderId(candidates);
};

/**
 * Protect an uncertain legacy ecommerce order on the server, then persist the
 * unknown financial review locally. This never releases a claim/reservation,
 * creates a FIN01 identity, resolves the review, or dispatches a sale.
 */
export async function protectHistoricalEcommerceFinancialReview({ orderId } = {}) {
  let actorHandle;
  try {
    actorHandle = actorRuntimeController.capture('pos');
    const initial = useActiveOrders.getState().activeOrders.get(orderId);
    if (!initial || initial.origin !== 'ecommerce' || !initial.ecommerceOrderId
      || initial.ecommerceCloudAuthorityGeneration) {
      return { success: false, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' };
    }
    const licenseIdentity = getEcommercePosContextIdentity();
    if (!licenseIdentity || (initial.ecommerceLicenseIdentity && initial.ecommerceLicenseIdentity !== licenseIdentity)) {
      return { success: false, code: 'ECOMMERCE_REVIEW_TENANT_MISMATCH' };
    }
    const existingMarker = isParkedEcommerceFinancialReview(initial)
      ? initial.ecommerceFinancialReview : null;
    if (!existingMarker && (initial.ecommerceRemoteConvertedSaleId || initial.ecommerceConvertedSaleId
      || initial.ecommerceConversionStatus === 'completed'
      || initial.ecommerceRemoteConversionStatus === 'completed')) {
      return { success: false, code: 'ECOMMERCE_SALE_VERIFICATION_PENDING' };
    }
    if (hasCheckoutWriterInFlight(actorHandle)) return { success: false, code: 'CHECKOUT_PROCESSING' };

    const sales = db.table(STORES.SALES);
    const durableBefore = await sales.get(orderId);
    actorHandle.assertCurrent('pos');
    if (durableBefore && (!matchesReviewOrder(durableBefore, initial, licenseIdentity)
      || durableBefore.status !== SALE_STATUS.OPEN
      || durableBefore.ecommerceCloudAuthorityGeneration)) {
      return { success: false, code: 'ECOMMERCE_SALE_VERIFICATION_PENDING' };
    }

    actorHandle.assertCurrent('pos');
    let protectedState = await protectEcommercePosFinancialReview({ order: initial });
    // An explicit release clears the old claim token and device reference.
    // Retry with a null token only after the original claim failed; PostgreSQL
    // still requires admin authority and verifies that no newer claim exists.
    if (protectedState.code === 'ECOMMERCE_POS_DRAFT_TOKEN_INVALID') {
      const remoteState = await getEcommercePosConversionRemoteState({ order: initial });
      actorHandle.assertCurrent('pos');
      const adminCanProtectWithoutClaim = useActiveOrders.getState().activeOrders.get(orderId)
        && actorHandle.actorType === 'admin'
        && remoteState.success === true && remoteState.claimOwned === false
        && (remoteState.draftStatus === 'released'
          || (['claimed', 'prepared'].includes(remoteState.draftStatus)
            && remoteState.claimValid === false
            && Number.isFinite(Date.parse(remoteState.claimExpiresAt))
            && Date.parse(remoteState.claimExpiresAt) <= Date.now()));
      if (adminCanProtectWithoutClaim) {
        protectedState = await protectEcommercePosFinancialReview({ order: initial, claimTokenOverride: null });
      }
    }
    actorHandle.assertCurrent('pos');
    if (!protectedState.success) return protectedState;
    if (existingMarker && existingMarker.generation !== protectedState.generation) {
      return { success: false, protected: true, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' };
    }

    const protectedAt = new Date().toISOString();
    const marker = existingMarker || buildReviewMarker({ order: initial, result: protectedState, actorHandle, licenseIdentity, protectedAt });
    let protectedInMemory = false;
    useActiveOrders.setState(state => {
      const current = state.activeOrders.get(orderId);
      if (!current || current.origin !== 'ecommerce'
        || current.ecommerceOrderId !== initial.ecommerceOrderId
        || (current.ecommerceLicenseIdentity && current.ecommerceLicenseIdentity !== licenseIdentity)
        || current.ecommerceClaimToken !== initial.ecommerceClaimToken) return state;
      const activeOrders = new Map(state.activeOrders);
      activeOrders.set(orderId, {
        ...current,
        ecommerceLicenseIdentity: licenseIdentity,
        isLockedForCheckout: true,
        lockedAt: current.lockedAt || protectedAt,
        ecommerceFinancialReviewGeneration: protectedState.generation,
        ecommerceFinancialReviewState: 'review_protected',
        ecommerceFinancialReview: marker,
        ecommerceFinancialReviewPersistencePending: true,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED',
        ecommerceCheckoutGateMessage: REVIEW_GATE_MESSAGE
      });
      protectedInMemory = true;
      return { activeOrders };
    });
    if (!protectedInMemory) {
      return {
        success: false,
        protected: true,
        code: 'ECOMMERCE_REVIEW_LOCAL_PERSIST_PENDING',
        generation: protectedState.generation
      };
    }

    const persisted = await db.transaction('rw', sales, async () => {
      actorHandle.assertCurrent('pos');
      if (hasCheckoutWriterInFlight(actorHandle)) return false;
      const row = await sales.get(orderId);
      actorHandle.assertCurrent('pos');
      if (row && (!matchesReviewOrder(row, initial, licenseIdentity)
        || row.status !== SALE_STATUS.OPEN
        || row.ecommerceCloudAuthorityGeneration
        || (row.ecommerceFinancialReviewGeneration
          && row.ecommerceFinancialReviewGeneration !== protectedState.generation))) return false;

      const lockAt = row?.lockedAt || row?.checkoutLockedAt || protectedAt;
      const updates = {
        isLockedForCheckout: true,
        lockedAt: lockAt,
        checkoutDraft: row?.checkoutDraft ?? true,
        ecommerceFinancialReviewGeneration: protectedState.generation,
        ecommerceFinancialReviewState: 'review_protected',
        ecommerceFinancialReview: marker,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED',
        ecommerceCheckoutGateMessage: REVIEW_GATE_MESSAGE,
        updatedAt: protectedAt
      };
      if (row) {
        if (await sales.update(orderId, updates) !== 1) return false;
      } else {
        const safeInitial = { ...initial };
        delete safeInitial.ecommerceFinancialReviewPersistencePending;
        await sales.put({
          ...safeInitial,
          id: orderId,
          origin: 'ecommerce',
          ecommerceLicenseIdentity: licenseIdentity,
          status: SALE_STATUS.OPEN,
          items: normalizeCartItems(initial.items),
          timestamp: initial.createdAt || protectedAt,
          createdAt: initial.createdAt || protectedAt,
          total: initial.expectedTotal ?? initial.total ?? 0,
          ...updates
        });
      }
      actorHandle.assertCurrent('pos');
      return true;
    });

    if (!persisted) {
      return {
        success: false,
        protected: true,
        code: 'ECOMMERCE_REVIEW_LOCAL_PERSIST_PENDING',
        generation: protectedState.generation
      };
    }

    actorHandle.assertCurrent('pos');
    const checkoutOwnershipDetached = await detachProtectedEcommerceReviewCheckoutOwnership({
      orderId,
      generation: protectedState.generation,
      actorHandle
    });
    if (!checkoutOwnershipDetached) {
      return {
        success: false,
        protected: true,
        code: 'ECOMMERCE_REVIEW_OPERATION_STILL_ACTIVE',
        generation: protectedState.generation
      };
    }

    let nextCurrentOrderId = null;
    useActiveOrders.setState(state => {
      const current = state.activeOrders.get(orderId);
      if (!current) return state;
      const activeOrders = new Map(state.activeOrders);
      const target = current;
      if (target.ecommerceOrderId !== initial.ecommerceOrderId
        || (target.ecommerceLicenseIdentity && target.ecommerceLicenseIdentity !== licenseIdentity)
        || target.ecommerceClaimToken !== initial.ecommerceClaimToken) return state;
      activeOrders.set(orderId, {
        ...target,
        ecommerceLicenseIdentity: licenseIdentity,
        isLockedForCheckout: true,
        lockedAt: target.lockedAt || protectedAt,
        ecommerceFinancialReviewGeneration: protectedState.generation,
        ecommerceFinancialReviewState: 'review_protected',
        ecommerceFinancialReview: marker,
        ecommerceFinancialReviewPersistencePending: false,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED',
        ecommerceCheckoutGateMessage: REVIEW_GATE_MESSAGE
      });
      const selectedOrder = activeOrders.get(state.currentOrderId);
      const currentOrderId = selectedOrder && !isCommerciallyParkedCheckout(selectedOrder)
        ? state.currentOrderId
        : findOpenCommercialOrderId(activeOrders, orderId);
      nextCurrentOrderId = currentOrderId;
      return {
        activeOrders,
        currentOrderId,
        isCurrentOrderLocked: currentOrderId
          ? Boolean(activeOrders.get(currentOrderId)?.isLockedForCheckout) : false
      };
    });
    actorHandle.assertCurrent('pos');
    let selectedCommercialOrderId = nextCurrentOrderId;
    const liveState = useActiveOrders.getState();
    if (liveState.currentOrderId === null && countCommercialOrders(liveState.activeOrders) === 0) {
      selectedCommercialOrderId = liveState.createOrder() || null;
      selectedCommercialOrderId = useActiveOrders.getState().currentOrderId || selectedCommercialOrderId;
    }
    return {
      success: true,
      idempotent: protectedState.idempotent === true,
      generation: protectedState.generation,
      currentOrderId: selectedCommercialOrderId
    };
  } catch (error) {
    return { success: false, code: error?.code || 'ECOMMERCE_REVIEW_PROTECTION_UNAVAILABLE' };
  }
}

/**
 * Rehydrate an existing server-side unknown hold after reload or actor change.
 * The read is license-scoped by PostgreSQL. It restores only the historical
 * review marker locally; it cannot dispatch, resolve, release, or unpark it.
 */
export async function restoreProtectedEcommerceFinancialReview({ orderId, financialReview } = {}) {
  let actorHandle;
  try {
    actorHandle = actorRuntimeController.capture('pos');
    const initial = useActiveOrders.getState().activeOrders.get(orderId);
    const licenseIdentity = getEcommercePosContextIdentity();
    if (!initial || initial.origin !== 'ecommerce' || !initial.ecommerceOrderId
      || initial.ecommerceCloudAuthorityGeneration || !licenseIdentity
      || !financialReview || financialReview.orderId !== initial.ecommerceOrderId
      || financialReview.ecommerceOrderId !== initial.ecommerceOrderId
      || !financialReview.generation || financialReview.state !== 'review_protected'
      || financialReview.financialMode !== 'unknown'
      || financialReview.dispatchAuthorized !== false
      || financialReview.terminalResolutionAuthorized !== false) {
      return { success: false, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' };
    }
    if (initial.ecommerceFinancialReviewGeneration
      && initial.ecommerceFinancialReviewGeneration !== financialReview.generation) {
      return { success: false, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' };
    }
    actorHandle.assertCurrent('pos');

    const protectedAt = financialReview.protectedAt || new Date().toISOString();
    const marker = buildReviewMarker({
      order: initial,
      result: financialReview,
      actorHandle,
      licenseIdentity,
      protectedAt
    });
    let markedInMemory = false;
    useActiveOrders.setState(state => {
      const current = state.activeOrders.get(orderId);
      if (!current || current.origin !== 'ecommerce'
        || current.ecommerceOrderId !== initial.ecommerceOrderId
        || current.ecommerceCloudAuthorityGeneration
        || (current.ecommerceFinancialReviewGeneration
          && current.ecommerceFinancialReviewGeneration !== financialReview.generation)) return state;
      const activeOrders = new Map(state.activeOrders);
      activeOrders.set(orderId, {
        ...current,
        ecommerceLicenseIdentity: licenseIdentity,
        isLockedForCheckout: true,
        lockedAt: current.lockedAt || protectedAt,
        ecommerceFinancialReviewGeneration: financialReview.generation,
        ecommerceFinancialReviewState: 'review_protected',
        ecommerceFinancialReview: marker,
        ecommerceFinancialReviewPersistencePending: true,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED',
        ecommerceCheckoutGateMessage: REVIEW_GATE_MESSAGE
      });
      markedInMemory = true;
      return { activeOrders };
    });
    if (!markedInMemory) return { success: false, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' };

    const sales = db.table(STORES.SALES);
    const persisted = await db.transaction('rw', sales, async () => {
      actorHandle.assertCurrent('pos');
      if (hasCheckoutWriterInFlight(actorHandle)) return false;
      const row = await sales.get(orderId);
      actorHandle.assertCurrent('pos');
      if (row && (row.origin !== 'ecommerce' || row.ecommerceOrderId !== initial.ecommerceOrderId
        || row.status !== SALE_STATUS.OPEN || row.ecommerceCloudAuthorityGeneration
        || (row.ecommerceFinancialReviewGeneration
          && row.ecommerceFinancialReviewGeneration !== financialReview.generation))) return false;
      const updates = {
        ecommerceLicenseIdentity: licenseIdentity,
        isLockedForCheckout: true,
        lockedAt: row?.lockedAt || row?.checkoutLockedAt || protectedAt,
        checkoutDraft: row?.checkoutDraft ?? true,
        ecommerceFinancialReviewGeneration: financialReview.generation,
        ecommerceFinancialReviewState: 'review_protected',
        ecommerceFinancialReview: marker,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED',
        ecommerceCheckoutGateMessage: REVIEW_GATE_MESSAGE,
        updatedAt: protectedAt
      };
      if (row) {
        if (await sales.update(orderId, updates) !== 1) return false;
      } else {
        await sales.put({
          ...initial,
          id: orderId,
          origin: 'ecommerce',
          status: SALE_STATUS.OPEN,
          ecommerceLicenseIdentity: licenseIdentity,
          items: normalizeCartItems(initial.items),
          timestamp: initial.createdAt || protectedAt,
          createdAt: initial.createdAt || protectedAt,
          total: initial.expectedTotal ?? initial.total ?? 0,
          ...updates
        });
      }
      actorHandle.assertCurrent('pos');
      return true;
    });
    if (!persisted) return { success: false, protected: true, code: 'ECOMMERCE_REVIEW_LOCAL_PERSIST_PENDING' };

    actorHandle.assertCurrent('pos');
    const checkoutOwnershipDetached = await detachProtectedEcommerceReviewCheckoutOwnership({
      orderId,
      generation: financialReview.generation,
      actorHandle
    });
    if (!checkoutOwnershipDetached) {
      return {
        success: false,
        protected: true,
        code: 'ECOMMERCE_REVIEW_OPERATION_STILL_ACTIVE',
        generation: financialReview.generation
      };
    }

    let selectedOrderId = null;
    useActiveOrders.setState(state => {
      const current = state.activeOrders.get(orderId);
      if (!current || current.ecommerceOrderId !== initial.ecommerceOrderId
        || current.ecommerceFinancialReviewGeneration !== financialReview.generation) return state;
      const activeOrders = new Map(state.activeOrders);
      activeOrders.set(orderId, { ...current, ecommerceFinancialReviewPersistencePending: false });
      const selected = activeOrders.get(state.currentOrderId);
      selectedOrderId = selected && !isCommerciallyParkedCheckout(selected)
        ? state.currentOrderId : findOpenCommercialOrderId(activeOrders, orderId);
      return {
        activeOrders,
        currentOrderId: selectedOrderId,
        isCurrentOrderLocked: selectedOrderId
          ? Boolean(activeOrders.get(selectedOrderId)?.isLockedForCheckout) : false
      };
    });
    actorHandle.assertCurrent('pos');
    const liveState = useActiveOrders.getState();
    if (liveState.currentOrderId === null && countCommercialOrders(liveState.activeOrders) === 0) {
      const createdId = liveState.createOrder() || null;
      selectedOrderId = useActiveOrders.getState().currentOrderId || createdId;
    }
    return { success: true, generation: financialReview.generation, currentOrderId: selectedOrderId };
  } catch (error) {
    return { success: false, protected: true, code: error?.code || 'ECOMMERCE_REVIEW_LOCAL_PERSIST_PENDING' };
  }
}
